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
	require.NoError(t, db.AutoMigrate(&model.Option{}, &model.SystemTask{}, &model.Token{}, &model.Log{}, &model.UserSubscription{}))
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
	var failBackup atomic.Bool
	for i, msg := range []string{"maintenance", "ready"} {
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			counts[i].Add(1)
			w.Header().Set("Content-Type", "application/json")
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
		}
	}
	call := func() *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(`{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}`))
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
}
