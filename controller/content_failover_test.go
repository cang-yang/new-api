package controller

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/contentpolicy"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/config"
	"github.com/QuantumNous/new-api/setting/perf_metrics_setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
)

func TestContentFailoverRelayDeliversOnlyBackup(t *testing.T) {
	// These synthetic attempts must not populate the process-wide live
	// performance buckets read by subsequent model visibility tests.
	metrics := config.GlobalConfig.Get("perf_metrics_setting").(*perf_metrics_setting.PerfMetricsSetting)
	previous := metrics.Enabled
	metrics.Enabled = false
	t.Cleanup(func() { metrics.Enabled = previous })
	require.NoError(t, i18n.Init())
	oldPrices := ratio_setting.ModelPrice2JSONString()
	require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(`{"gpt-4o-mini":0.001}`))
	defer func() { require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(oldPrices)) }()
	db := setupModelListControllerTestDB(t)
	require.NoError(t, db.AutoMigrate(&model.Option{}, &model.SystemTask{}, &model.Token{}, &model.Log{}, &model.UserSubscription{}, &model.ErrorIncident{}))
	prev := model.CurrentRequestPolicy().Options[contentpolicy.Option]
	origMap := common.OptionMap
	if common.OptionMap == nil {
		common.OptionMap = map[string]string{}
	}
	defer func() { common.OptionMap = origMap }()
	require.NoError(t, model.UpdateRequestPolicyOptions(map[string]string{contentpolicy.Option: `{"enabled":true,"rules":[{"name":"maintenance","enabled":true,"scope":"include","models":["gpt-4o-mini"],"stages":["upstream"],"kind":"contains","target":"body","pattern":"maintenance","action":"retry"}]}`}))
	defer func() {
		require.NoError(t, model.UpdateRequestPolicyOptions(map[string]string{contentpolicy.Option: prev}))
	}()
	retries, cache, logs := common.RetryTimes, common.MemoryCacheEnabled, common.LogConsumeEnabled
	common.RetryTimes, common.MemoryCacheEnabled, common.LogConsumeEnabled = 1, false, true
	defer func() { common.RetryTimes, common.MemoryCacheEnabled, common.LogConsumeEnabled = retries, cache, logs }()
	service.InitHttpClient()
	u := model.User{Username: "failover-user", Status: common.UserStatusEnabled, Group: "default", Quota: 1000000}
	require.NoError(t, db.Create(&u).Error)
	token := model.Token{UserId: u.Id, Key: "unit-test-key", UnlimitedQuota: true, Status: common.TokenStatusEnabled}
	require.NoError(t, db.Create(&token).Error)
	counts := [2]atomic.Int32{}
	var first *model.Channel
	var backup *model.Channel
	var failFirst atomic.Bool
	var streaming atomic.Bool
	var failBackup atomic.Bool
	var requiredTool atomic.Bool
	for i, msg := range []string{"maintenance", "ready"} {
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			counts[i].Add(1)
			if requiredTool.Load() {
				w.Header().Set("Content-Type", "text/event-stream")
				if counts[i].Load() == 1 {
					fmt.Fprint(w, `data: {"choices":[{"index":0,"delta":{"content":"discard"}}]}

data: {"choices":[{"index":0,"delta":{"content":"discard too"}}]}

data: {"error":{"type":"server_error","code":"upstream_error","message":"Internal server error: Upstream did not return required tool call"}}

`)
					return
				}
				fmt.Fprint(w, `data: {"id":"ok","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_ok","type":"function","function":{"name":"lookup","arguments":"{}"}}]}}]}

data: {"id":"ok","model":"gpt-4o-mini","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}}

data: [DONE]

`)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			if i == 0 && failFirst.Load() {
				w.WriteHeader(503)
				fmt.Fprint(w, `{"error":{"message":"try later","code":"overloaded"}}`)
				return
			}
			if streaming.Load() {
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprintf(w, "data: {\"id\":\"test\",\"model\":\"gpt-4o-mini\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"%s\"}}]}\n\ndata: {\"id\":\"test\",\"model\":\"gpt-4o-mini\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n", msg)
				return
			}
			text := msg
			if failBackup.Load() {
				text = "maintenance"
			}
			fmt.Fprintf(w, `{"object":"chat.completion","model":"gpt-4o-mini","choices":[{"index":0,"message":{"role":"assistant","content":"%s"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}}`, text)
		}))
		defer up.Close()
		ch := &model.Channel{Name: msg, Key: "fake", Type: constant.ChannelTypeOpenAI, Status: common.ChannelStatusEnabled, Models: "gpt-4o-mini", BaseURL: &up.URL, Group: "default"}
		ch.SetOtherSettings(dto.ChannelOtherSettings{ResponseTextFilter: &dto.ResponseTextFilter{Mode: "rules", Rules: []dto.TextRegexRule{{ID: "transform", Stage: "receive", Action: "replace", Pattern: "maintenance", Replacement: "BROKEN_FINAL"}}}})
		require.NoError(t, db.Create(ch).Error)
		require.NoError(t, ch.AddAbilities(db))
		if i == 0 {
			first = ch
		} else {
			backup = ch
		}
	}
	call := func() *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		tools := ""
		if requiredTool.Load() {
			tools = `,"tools":[{"type":"function","function":{"name":"lookup","parameters":{"type":"object"}}}],"tool_choice":"required"`
		}
		c.Request = httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(fmt.Sprintf(`{"model":"gpt-4o-mini","stream":%t,"messages":[{"role":"user","content":"hi"}]%s}`, streaming.Load(), tools)))
		c.Request.Header.Set("Content-Type", "application/json")
		for k, v := range map[constant.ContextKey]any{constant.ContextKeyUserId: u.Id, constant.ContextKeyUsingGroup: "default", constant.ContextKeyUserGroup: "default", constant.ContextKeyTokenGroup: "default", constant.ContextKeyOriginalModel: "gpt-4o-mini", constant.ContextKeyUserQuota: u.Quota, constant.ContextKeyTokenId: token.Id, constant.ContextKeyTokenKey: token.Key, constant.ContextKeyTokenUnlimited: true} {
			common.SetContextKey(c, k, v)
		}
		require.Nil(t, middleware.SetupContextForSelectedChannel(c, first, "gpt-4o-mini"))
		Relay(c, types.RelayFormatOpenAI)
		return rec
	}
	rec := call()
	require.Equal(t, 200, rec.Code, rec.Body.String())
	require.Contains(t, rec.Body.String(), "ready")
	require.NotContains(t, rec.Body.String(), "maintenance")
	require.EqualValues(t, 1, counts[0].Load())
	require.EqualValues(t, 1, counts[1].Load())
	var rows []model.Log
	require.NoError(t, db.Where("type = ?", model.LogTypeConsume).Find(&rows).Error)
	require.Len(t, rows, 1)
	require.NotEqual(t, first.Id, rows[0].ChannelId)
	finalConfig := strings.NewReplacer(`"upstream"`, `"final"`, `"pattern":"maintenance"`, `"pattern":"BROKEN_FINAL"`).Replace(model.CurrentRequestPolicy().Options[contentpolicy.Option])
	require.NoError(t, model.UpdateRequestPolicyOptions(map[string]string{contentpolicy.Option: finalConfig}))
	rec = call()
	require.Equal(t, 200, rec.Code, rec.Body.String())
	require.NotContains(t, rec.Body.String(), "maintenance")
	require.Contains(t, rec.Body.String(), "ready")
	failBackup.Store(true)
	rec = call()
	require.Equal(t, 502, rec.Code, rec.Body.String())
	require.NotContains(t, rec.Body.String(), "BROKEN_FINAL")
	require.NotContains(t, rec.Body.String(), "maintenance")
	require.EqualValues(t, 3, counts[0].Load())
	require.EqualValues(t, 3, counts[1].Load())
	var count int64
	require.NoError(t, db.Model(&model.Log{}).Where("type = ?", model.LogTypeConsume).Count(&count).Error)
	require.EqualValues(t, 2, count)
	failBackup.Store(false)
	timeout := constant.StreamingTimeout
	constant.StreamingTimeout = 30
	defer func() { constant.StreamingTimeout = timeout }()
	common.RetryTimes = 0
	policy := &dto.ChannelRecovery{Mode: "custom", MaxRetries: 2, MaxWait: 3, Rules: []dto.RecoveryRule{{Enabled: true, Name: "temporary", Models: []string{"gpt-4o-mini"}, Kind: "error", Statuses: "500-503", Code: "overloaded", Pattern: "/try later/i", Effect: "retry", Steps: []dto.RecoveryStep{{Action: "same", Attempts: 1}, {Action: "target", Channel: backup.Id, Attempts: 1, Rebuild: true}}}}}
	for _, tc := range []struct {
		name                          string
		mode                          string
		httpError, stream             bool
		code, firstCalls, backupCalls int
	}{
		{"HTTP error retries once then rebuilds on the selected backup", "custom", true, false, 200, 2, 1},
		{"content matches after receive regex", "custom", false, false, 200, 2, 1},
		{"complete stream is checked before release", "custom", false, true, 200, 2, 1},
		{"disabled mode suppresses automatic retry", "off", true, false, 503, 1, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for i := range counts {
				counts[i].Store(0)
			}
			failFirst.Store(tc.httpError)
			streaming.Store(tc.stream)
			policy.Mode, policy.BufferStream = tc.mode, tc.stream
			if !tc.httpError {
				r := &policy.Rules[0]
				r.Kind, r.Pattern, r.Code, r.Statuses = "contains", "BROKEN_FINAL", "", ""
			} else {
				r := &policy.Rules[0]
				r.Kind, r.Pattern, r.Code, r.Statuses = "error", "/try later/i", "overloaded", "500-503"
			}
			first.SetSetting(dto.ChannelSettings{Recovery: policy})
			require.NoError(t, first.ValidateSettings())
			require.NoError(t, db.Model(first).Update("setting", first.Setting).Error)
			before := count
			res := call()
			require.Equal(t, tc.code, res.Code, res.Body.String())
			require.EqualValues(t, tc.firstCalls, counts[0].Load())
			require.EqualValues(t, tc.backupCalls, counts[1].Load())
			if tc.code == 200 {
				require.Contains(t, res.Body.String(), "ready")
				require.NotContains(t, res.Body.String(), "BROKEN_FINAL")
				require.NotContains(t, res.Body.String(), "maintenance")
			}
			require.NoError(t, db.Model(&model.Log{}).Where("type = ?", model.LogTypeConsume).Count(&count).Error)
			require.EqualValues(t, tc.backupCalls, count-before)
			if tc.stream {
				var delivered model.Log
				require.NoError(t, db.Where("type = ?", model.LogTypeConsume).Last(&delivered).Error)
				require.Contains(t, delivered.Other, `"received_event_count":2`)
			}
		})
	}
	t.Run("missing required tool in a 200 stream is retried and settled once", func(t *testing.T) {
		failFirst.Store(false)
		streaming.Store(true)
		requiredTool.Store(true)
		counts[0].Store(0)
		counts[1].Store(0)
		policy.Mode = "custom"
		policy.BufferRequiredTools = true
		policy.MaxRetries = 1
		policy.Rules = []dto.RecoveryRule{{Enabled: true, Name: "missing", Models: []string{}, Kind: "error", Statuses: "502", Code: "upstream_error", Pattern: "/did not return required tool call/i", Effect: "retry", Steps: []dto.RecoveryStep{{Action: "same", Attempts: 1}}}}
		first.SetOtherSettings(dto.ChannelOtherSettings{})
		first.SetSetting(dto.ChannelSettings{PassThroughBodyEnabled: true, Recovery: policy})
		require.NoError(t, first.ValidateSettings())
		require.NoError(t, db.Model(first).Updates(map[string]any{"setting": first.Setting, "settings": first.OtherSettings}).Error)
		res := call()
		require.Equal(t, 200, res.Code, res.Body.String())
		require.EqualValues(t, 2, counts[0].Load(), res.Body.String())
		require.Zero(t, counts[1].Load())
		require.Contains(t, res.Result().Header.Get("Content-Type"), "text/event-stream")
		require.Equal(t, "no", res.Result().Header.Get("X-Accel-Buffering"))
		require.NotContains(t, res.Body.String(), "discard")
		require.Equal(t, 1, strings.Count(res.Body.String(), "call_ok"))
		require.Equal(t, 1, strings.Count(res.Body.String(), "[DONE]"))
		before := count
		require.NoError(t, db.Model(&model.Log{}).Where("type = ?", model.LogTypeConsume).Count(&count).Error)
		require.EqualValues(t, 1, count-before)
		var delivered model.Log
		require.NoError(t, db.Where("type = ?", model.LogTypeConsume).Last(&delivered).Error)
		require.Contains(t, delivered.Other, "recovery_same")
		require.Contains(t, delivered.Other, "request_completed")
	})
}
