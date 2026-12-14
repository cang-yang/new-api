package controller

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/billingexpr"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/QuantumNous/new-api/types"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/tidwall/gjson"
)

// Replay only the four synthetic editor submissions, never a live chat export.
func TestLocalEditorPreviewRequests(t *testing.T) {
	path := os.Getenv("NEW_API_EDITOR_PREVIEW_FIXTURE")
	if path == "" {
		t.Skip("set NEW_API_EDITOR_PREVIEW_FIXTURE to the synthetic preview recording")
	}
	data, err := os.ReadFile(path)
	require.NoError(t, err)
	requests := gjson.ParseBytes(data).Array()
	require.Len(t, requests, 4)
	for i, req := range requests {
		require.Empty(t, req.Get("sillytavern_preset.script_runtime").String())
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodPost, "/api/channel/worldbook/preview", bytes.NewBufferString(req.Raw))
		PreviewChannelWorldbook(c)
		require.Equal(t, http.StatusOK, recorder.Code, "preview %d", i)
		got := gjson.GetBytes(recorder.Body.Bytes(), "data")
		require.NotEmpty(t, got.Get("draft_revision").String())
		assert.Equal(t, req.Get("draft_revision").String(), got.Get("draft_revision").String())
		assert.Equal(t, i == 0 || i == 3, got.Get("preset_model_mismatch").Bool())
		final := got.Get("final_request")
		if i == 1 {
			assert.False(t, final.Exists())
			assert.Equal(t, "before_scripts", got.Get("phase").String())
			continue
		}
		require.Equal(t, req.Get("request.model").String(), final.Get("model").String())
		if i == 2 {
			assert.Contains(t, final.Get("messages.0.content").String(), "读者")
			assert.JSONEq(t, `["请概括一下上周的讨论。"]`, final.Get(`messages.#(role=="user")#.content`).Raw)
		} else {
			assert.JSONEq(t, req.Get("request.messages").Raw, final.Get("messages").Raw)
		}
	}
}

// Only the synthetic local comparison rehearsal, never production bodies.
func TestLocalEditorComparisonRequests(t *testing.T) {
	path := os.Getenv("NEW_API_EDITOR_COMPARE_FIXTURE")
	if path == "" {
		t.Skip("set NEW_API_EDITOR_COMPARE_FIXTURE to the synthetic comparison recording")
	}
	raw, err := os.ReadFile(path)
	require.NoError(t, err)
	rows := gjson.ParseBytes(raw).Array()
	require.Len(t, rows, 4)
	results := make(map[string][]string)
	for _, req := range rows {
		preset := req.Get("sillytavern_preset")
		require.Empty(t, preset.Get("script_runtime").String())
		require.True(t, req.Get("final_request").Bool())
		require.JSONEq(t, rows[0].Get("request").Raw, req.Get("request").Raw)
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodPost, "/api/channel/worldbook/preview", bytes.NewBufferString(req.Raw))
		PreviewChannelWorldbook(c)
		require.Equal(t, http.StatusOK, rec.Code)
		data := gjson.GetBytes(rec.Body.Bytes(), "data")
		rev := req.Get("draft_revision").String()
		require.NotEmpty(t, rev)
		require.Equal(t, rev, data.Get("draft_revision").String())
		final := data.Get("final_request")
		require.JSONEq(t, `["请概括一下上周的讨论。"]`, final.Get(`messages.#(role=="user")#.content`).Raw)
		first := final.Get("messages.0.content").String()
		user := preset.Get("user").String()
		assert.Contains(t, first, user)
		results[rev] = append(results[rev], first)
	}
	require.Len(t, results, 2)
	for i, priorUser := range []string{"读者", "苍阳"} {
		var sides []string
		for _, first := range results[rows[2*i].Get("draft_revision").String()] {
			if strings.Contains(first, "注重细节") && strings.Contains(first, "读者") {
				sides = append(sides, "current")
			}
			if strings.Contains(first, "善于倾听") && strings.Contains(first, priorUser) {
				sides = append(sides, "baseline")
			}
		}
		assert.ElementsMatch(t, []string{"current", "baseline"}, sides)
	}
}

// Pin the entire synthetic recording before executing the embedded helper.
func TestLocalEditorVariablePreviews(t *testing.T) {
	checkEditorVariablePreviews(t, "NEW_API_EDITOR_VARIABLE_FIXTURE", "a97dd847b22cb7e200b2a0789a6e41c8b56700c2a899447a8a183ad4f3a6e80e", "预设原值|脚本原值|7|true", "预设原值|轻松|-1.25|true")
}

func TestLocalEditorNestedVariablePreviews(t *testing.T) {
	checkEditorVariablePreviews(t, "NEW_API_EDITOR_NESTED_FIXTURE", "46beddba891197d7b3f6b1d49fdbd66185b9569f3fbb33e5953c9695055307fb", "false|摘要\n要点|true|7|1", "true|摘要\n三点|true|-2.5|1")
}

func checkEditorVariablePreviews(t *testing.T, env, digest, before, after string) {
	t.Helper()
	path := os.Getenv(env)
	if path == "" {
		t.Skipf("set %s to the synthetic variable recording", env)
	}
	raw, err := os.ReadFile(path)
	require.NoError(t, err)
	require.Equal(t, digest, fmt.Sprintf("%x", sha256.Sum256(raw)))
	rows := gjson.ParseBytes(raw).Array()
	require.Len(t, rows, 4)
	require.NotEqual(t, rows[0].Get("draft_revision").String(), rows[2].Get("draft_revision").String())
	for i, row := range rows {
		require.JSONEq(t, rows[0].Get("request").Raw, row.Get("request").Raw)
		require.True(t, row.Get("final_request").Bool())
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodPost, "/api/channel/worldbook/preview", bytes.NewBufferString(row.Raw))
		PreviewChannelWorldbook(c)
		require.Equal(t, http.StatusOK, rec.Code, "preview %d: %s", i, rec.Body.String())
		result := gjson.GetBytes(rec.Body.Bytes(), "data")
		require.Equal(t, rows[i-i%2].Get("draft_revision").String(), result.Get("draft_revision").String())
		out := result.Get("final_request.messages")
		require.NotEmpty(t, out.Array())
		assert.JSONEq(t, `["请概括讨论。"]`, out.Get(`#(role=="user")#.content`).Raw)
		expected := before
		if i%2 == 0 {
			expected = after
		}
		assert.Equal(t, expected, out.Array()[len(out.Array())-1].Get("content").String(), "preview %d", i)
	}
}

// Optional offline bridge for trusted, synthetic packages downloaded by the
// browser rehearsal. Exercise normal channel validation without a live store.
func TestLocalAdaptationTransfers(t *testing.T) {
	dir := os.Getenv("NEW_API_TRANSFER_FIXTURES")
	if dir == "" {
		t.Skip("set NEW_API_TRANSFER_FIXTURES to the local synthetic transfer rehearsal directory")
	}
	for _, name := range []string{"source", "before", "undo", "after", "restored"} {
		t.Run(name, func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join(dir, "r5-"+name+".json"))
			require.NoError(t, err)
			var pack struct {
				Format  string                 `json:"format"`
				Version int                    `json:"version"`
				Bundle  model.AdaptationBundle `json:"bundle"`
			}
			require.NoError(t, common.Unmarshal(data, &pack))
			require.Equal(t, "new_api_adaptation", pack.Format)
			require.Equal(t, 1, pack.Version)
			require.NotEmpty(t, pack.Bundle)
			settings, err := pack.Bundle.Apply(`{"destination_extension":true}`)
			require.NoError(t, err)
			require.Contains(t, settings, `"destination_extension":true`)
			target := &model.Channel{Id: 2, Type: constant.ChannelTypeOpenAI, Name: "local", Models: "gpt-4o", OtherSettings: settings}
			require.NoError(t, validateChannel(target, false))
			if name == "source" || name == "after" {
				// Execute only the pinned synthetic fixture's local helper.
				require.Equal(t, "134ef1f3f0b9be3d52469bc5382437c616f2df9d73fa2070f108dea0f6f05eeb", fmt.Sprintf("%x", sha256.Sum256(data)))
				config := target.GetOtherSettings().SillyTavernPreset
				require.NotNil(t, config)
				report, probeErr := service.BuildPresetCapabilityReport(config, nil)
				require.NoError(t, probeErr)
				assert.Equal(t, "exact", report.Mode)
				assert.Equal(t, "tavern-v1", report.ScriptRuntime)
				assert.True(t, report.HasScriptRuntime)
				assert.Equal(t, "completed", report.ProbeStatus)
				assert.Equal(t, map[string]any{"hook_ran": false, "messages_changed": false, "options_changed": false, "limited": false}, report.RequestProbe)
			}
			roundtrip, err := model.DecodeAdaptationBundle(target.OtherSettings)
			require.NoError(t, err)
			got, err := common.Marshal(roundtrip)
			require.NoError(t, err)
			want, err := common.Marshal(pack.Bundle)
			require.NoError(t, err)
			require.JSONEq(t, string(want), string(got))
		})
	}
}

func TestChannelTestStoresBodyAuditUnderConsumeLogRequestID(t *testing.T) {
	db := setupModelListControllerTestDB(t)
	withSelfUseModeEnabled(t)
	require.NoError(t, db.AutoMigrate(
		&model.Log{},
		&model.BodyAudit{},
		&model.AuditTrace{},
		&model.AuditAttempt{},
		&model.AuditWireSend{},
		&model.AuditConfigSnapshot{},
		&model.AuditBlob{},
		&model.AuditReplayGrant{},
	))

	previousAuditEnabled := constant.BodyAuditEnabled
	previousAuditLimit := constant.BodyAuditMaxBodyMB
	previousStreamingTimeout := constant.StreamingTimeout
	previousConsumeLogEnabled := common.LogConsumeEnabled
	constant.BodyAuditEnabled = true
	constant.BodyAuditMaxBodyMB = 1
	constant.StreamingTimeout = 30
	common.LogConsumeEnabled = true
	t.Cleanup(func() {
		constant.BodyAuditEnabled = previousAuditEnabled
		constant.BodyAuditMaxBodyMB = previousAuditLimit
		constant.StreamingTimeout = previousStreamingTimeout
		common.LogConsumeEnabled = previousConsumeLogEnabled
	})

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"id":"chatcmpl-channel-test",
			"object":"chat.completion",
			"created":1,
			"model":"gpt-4o-mini",
			"choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],
			"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}
		}`))
	}))
	t.Cleanup(upstream.Close)

	user := &model.User{
		Username: "channel-audit-user",
		Password: "unused-password",
		Role:     common.RoleRootUser,
		Status:   common.UserStatusEnabled,
		Quota:    1000000,
		Group:    "default",
	}
	require.NoError(t, db.Create(user).Error)

	channel := &model.Channel{
		Id:      321,
		Type:    constant.ChannelTypeOpenAI,
		Key:     "test-key",
		Status:  common.ChannelStatusEnabled,
		Name:    "body-audit-channel",
		BaseURL: common.GetPointer(upstream.URL),
		Models:  "gpt-4o-mini",
		Group:   "default",
	}
	channel.SetOtherSettings(dto.ChannelOtherSettings{SillyTavernPreset: &dto.SillyTavernPresetConfig{
		Preset: []byte(`{
			"prompts":[{"identifier":"main","role":"system","content":"channel-test-preset-marker"},{"identifier":"chatHistory","marker":true}],
			"prompt_order":[{"order":[{"identifier":"main","enabled":true},{"identifier":"chatHistory","enabled":true}]}],
			"extensions":{"SPreset":{
				"ToolBindings":{"main":{"enabled":true,"code":"return {name:'test_reply',parameters:{type:'object',properties:{text:{type:'string',description:'reply'}},required:['text'],propertyOrdering:['text']}};"}},
				"FinalRequestProcessing":{"enabled":true,"script":"({request})=>{request.tool_choice={type:'function',function:{name:'test_reply'}};return request;}"},
				"OutputPreprocessing":{"enabled":true,"consumeToolCalls":true,"script":"({buffer})=>({output:buffer,state:{}})",
					"toolCallFormatter":{"enabled":true,"script":"({calls})=>'formatted: '+calls[0].arguments.text"}}
			}}
		}`),
		ScriptRuntime: "spreset-v1",
		ReplyAdapter: &dto.ReplyAdapter{Version: 2, Containers: []dto.ReplyContainer{
			{Name: "test_reply", Formatter: true, OutputKind: "text"},
		}},
	}})

	result := testChannel(context.Background(), channel, user.Id, "gpt-4o-mini", string(constant.EndpointTypeOpenAI), false)
	require.NoError(t, result.localErr)
	require.Nil(t, result.newAPIError)

	var consumeLog model.Log
	require.NoError(t, db.Where("model_name = ? AND channel_id = ?", "gpt-4o-mini", channel.Id).Order("id desc").First(&consumeLog).Error)
	require.NotEmpty(t, consumeLog.RequestId)

	audit, err := model.GetBodyAuditByRequestId(consumeLog.RequestId)
	require.NoError(t, err)
	assert.Positive(t, audit.RequestBodySize)
	assert.Contains(t, string(audit.RequestBody), "channel-test-preset-marker")
	assert.Contains(t, string(audit.RequestBody), "test_reply")
	assert.Positive(t, audit.ResponseBodySize)
	assert.Equal(t, http.StatusOK, audit.ClientResponseStatus)
	assert.True(t, audit.ClientResponseComplete)
	assert.Contains(t, string(audit.ClientResponseBody), `"content":"formatted: ok"`)

	streamUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte(`data: {"id":"chatcmpl-channel-test","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"content":"stream ok"},"finish_reason":null}]}

data: {"id":"chatcmpl-channel-test","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: [DONE]

`))
	}))
	t.Cleanup(streamUpstream.Close)
	channel.BaseURL = common.GetPointer(streamUpstream.URL)

	streamResult := testChannel(context.Background(), channel, user.Id, "gpt-4o-mini", string(constant.EndpointTypeOpenAI), true)
	require.NoError(t, streamResult.localErr)
	require.Nil(t, streamResult.newAPIError)
	consumeLog = model.Log{}
	require.NoError(t, db.Where("model_name = ? AND channel_id = ?", "gpt-4o-mini", channel.Id).Order("id desc").First(&consumeLog).Error)
	streamAudit, err := model.GetBodyAuditByRequestId(consumeLog.RequestId)
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, streamAudit.ClientResponseStatus)
	assert.True(t, streamAudit.ClientResponseComplete)
	assert.Contains(t, string(streamAudit.ClientResponseBody), `"content":"formatted: stream ok"`)

	// A preparation failure must be searchable using the ID shown by the test dialog.
	channel.ModelMapping = common.GetPointer("{")
	require.NoError(t, db.Create(channel).Error)
	recorder := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(recorder)
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/channel/test/321?model=gpt-4o-mini", nil)
	ctx.Params = gin.Params{{Key: "id", Value: "321"}}
	ctx.Set("id", user.Id)
	TestChannel(ctx)
	var failed struct {
		Success   bool   `json:"success"`
		Message   string `json:"message"`
		RequestID string `json:"request_id"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &failed))
	require.False(t, failed.Success)
	require.NotEmpty(t, failed.RequestID)
	assert.Contains(t, failed.Message, failed.RequestID)
	var failures []model.Log
	require.NoError(t, db.Where("request_id = ?", failed.RequestID).Find(&failures).Error)
	require.Len(t, failures, 1)
	assert.Equal(t, model.LogTypeError, failures[0].Type)
	assert.Equal(t, channel.Id, failures[0].ChannelId)
	assert.Equal(t, "gpt-4o-mini", failures[0].ModelName)
	assert.Contains(t, failures[0].Other, `"channel_test_stage":"prepare_request"`)
}

func TestGetChannelDefaultBaseURLsUsesBuiltInDefaults(t *testing.T) {
	originalBaseURLs := constant.ChannelBaseURLs
	constant.ChannelBaseURLs = append([]string(nil), originalBaseURLs...)
	constant.ChannelBaseURLs[constant.ChannelTypeDeepSeek] = "https://deepseek.server.example"
	t.Cleanup(func() {
		constant.ChannelBaseURLs = originalBaseURLs
	})

	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/channel/default_base_urls", nil)
	GetChannelDefaultBaseURLs(c)

	require.Equal(t, http.StatusOK, recorder.Code)
	var response struct {
		Success bool           `json:"success"`
		Data    map[int]string `json:"data"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	require.True(t, response.Success)
	assert.Equal(t, "https://deepseek.server.example", response.Data[constant.ChannelTypeDeepSeek])
	assert.Equal(t, "https://api.openai.com", response.Data[constant.ChannelTypeOpenAI])
	assert.NotContains(t, response.Data, constant.ChannelTypeAzure)
	assert.NotContains(t, response.Data, constant.ChannelTypeNewAPI)
	assert.NotContains(t, response.Data, constant.ChannelTypeTaskPlugin)
}

func TestValidateChannelProxy(t *testing.T) {
	tests := []struct {
		name    string
		proxy   string
		wantErr bool
	}{
		{name: "empty"},
		{name: "http", proxy: "http://proxy.example:8080"},
		{name: "https", proxy: "https://proxy.example:8443"},
		{name: "socks5", proxy: "socks5://proxy.example"},
		{name: "socks5h", proxy: "socks5h://proxy.example:1080/"},
		{name: "unsupported", proxy: "ftp://proxy.example", wantErr: true},
		{name: "path", proxy: "socks5://proxy.example:1080/path", wantErr: true},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			setting, err := common.Marshal(dto.ChannelSettings{Proxy: test.proxy})
			require.NoError(t, err)
			channel := &model.Channel{
				Type:    constant.ChannelTypeOpenAI,
				Setting: common.GetPointer(string(setting)),
			}

			err = validateChannel(channel, false)

			if test.wantErr {
				require.ErrorContains(t, err, "invalid channel proxy")
				return
			}
			require.NoError(t, err)
		})
	}
}

func TestValidateChannelRequiresNewAPIBaseURL(t *testing.T) {
	tests := []struct {
		name    string
		baseURL *string
		wantErr bool
	}{
		{name: "missing", wantErr: true},
		{name: "blank", baseURL: common.GetPointer("  "), wantErr: true},
		{name: "configured", baseURL: common.GetPointer("https://new-api.example")},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			channel := &model.Channel{
				Type:    constant.ChannelTypeNewAPI,
				BaseURL: test.baseURL,
			}

			err := validateChannel(channel, false)

			if test.wantErr {
				require.ErrorContains(t, err, "New API channel base URL cannot be empty")
				return
			}
			require.NoError(t, err)
		})
	}
}

func TestNewAPIChannelRegistration(t *testing.T) {
	apiType, ok := common.ChannelType2APIType(constant.ChannelTypeNewAPI)

	require.True(t, ok)
	assert.Equal(t, constant.APITypeNewAPI, apiType)
	assert.Equal(t, "New API", constant.GetChannelTypeName(constant.ChannelTypeNewAPI))
	require.Greater(t, len(constant.ChannelBaseURLs), constant.ChannelTypeNewAPI)
	assert.Empty(t, constant.ChannelBaseURLs[constant.ChannelTypeNewAPI])
}

func TestResponsesCompactChannelSupport(t *testing.T) {
	tests := []struct {
		name        string
		channelType int
		apiType     int
		want        bool
	}{
		{name: "OpenAI", channelType: constant.ChannelTypeOpenAI, apiType: constant.APITypeOpenAI, want: true},
		{name: "Azure", channelType: constant.ChannelTypeAzure, apiType: constant.APITypeOpenAI, want: true},
		{name: "Codex", channelType: constant.ChannelTypeCodex, apiType: constant.APITypeCodex, want: true},
		{name: "Advanced Custom", channelType: constant.ChannelTypeAdvancedCustom, apiType: constant.APITypeAdvancedCustom, want: true},
		{name: "Sub2API", channelType: constant.ChannelTypeSub2API, apiType: constant.APITypeSub2API, want: true},
		{name: "New API", channelType: constant.ChannelTypeNewAPI, apiType: constant.APITypeNewAPI, want: true},
		{name: "Anthropic", channelType: constant.ChannelTypeAnthropic, apiType: constant.APITypeAnthropic, want: false},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			assert.Equal(t, test.want, common.SupportsResponsesCompact(test.channelType, test.apiType))
		})
	}
}

func TestMultiprotocolGatewayEndpointTypes(t *testing.T) {
	want := []constant.EndpointType{
		constant.EndpointTypeOpenAI,
		constant.EndpointTypeOpenAIResponse,
		constant.EndpointTypeOpenAIResponseCompact,
		constant.EndpointTypeAnthropic,
		constant.EndpointTypeGemini,
		constant.EndpointTypeOpenAIAlphaSearch,
	}

	assert.Equal(t, want, common.GetEndpointTypesByChannelType(constant.ChannelTypeNewAPI, "gpt-5"))
	assert.Equal(t, want, common.GetEndpointTypesByChannelType(constant.ChannelTypeSub2API, "gpt-5"))
}

func TestCopyChannelRejectsInvalidLegacyProxySettings(t *testing.T) {
	db := setupModelListControllerTestDB(t)
	settingBytes, err := common.Marshal(dto.ChannelSettings{
		Proxy: "socks5://proxy.example/legacy-path",
	})
	require.NoError(t, err)
	setting := string(settingBytes)
	origin := &model.Channel{
		Type:    constant.ChannelTypeOpenAI,
		Name:    "legacy proxy channel",
		Key:     "test-key",
		Models:  "gpt-test",
		Group:   "default",
		Setting: &setting,
	}
	require.NoError(t, db.Create(origin).Error)

	recorder := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(recorder)
	ctx.Params = gin.Params{{Key: "id", Value: fmt.Sprintf("%d", origin.Id)}}
	ctx.Request = httptest.NewRequest(http.MethodPost, "/api/channel/copy", nil)

	CopyChannel(ctx)

	assert.Contains(t, recorder.Body.String(), "invalid channel settings")
	var channelCount int64
	require.NoError(t, db.Model(&model.Channel{}).Count(&channelCount).Error)
	assert.Equal(t, int64(1), channelCount)
}

func TestDeleteChannelResetsProxyCacheWhenPreReadFails(t *testing.T) {
	db := setupModelListControllerTestDB(t)
	require.NoError(t, db.AutoMigrate(&model.Log{}, &model.AuditLog{}))
	service.ResetProxyClientCache()
	t.Cleanup(service.ResetProxyClientCache)

	proxyURL := "http://proxy.example:8080"
	beforeDelete, err := service.GetHttpClientWithProxy(proxyURL)
	require.NoError(t, err)

	recorder := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(recorder)
	ctx.Params = gin.Params{{Key: "id", Value: "999999"}}
	ctx.Request = httptest.NewRequest(http.MethodDelete, "/api/channel/999999", nil)

	DeleteChannel(ctx)

	assert.Contains(t, recorder.Body.String(), `"success":true`)
	afterDelete, err := service.GetHttpClientWithProxy(proxyURL)
	require.NoError(t, err)
	assert.NotSame(t, beforeDelete, afterDelete)
}

func TestDeleteChannelBatchReportsAndAuditsActualDeletedCount(t *testing.T) {
	db := setupModelListControllerTestDB(t)
	require.NoError(t, db.AutoMigrate(&model.Log{}, &model.AuditLog{}))
	channel := &model.Channel{Name: "existing", Key: "test-key"}
	require.NoError(t, db.Create(channel).Error)

	requestBody, err := common.Marshal(ChannelBatch{Ids: []int{channel.Id, 999999}})
	require.NoError(t, err)
	recorder := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(recorder)
	ctx.Request = httptest.NewRequest(http.MethodDelete, "/api/channel/batch", bytes.NewReader(requestBody))
	ctx.Request.Header.Set("Content-Type", "application/json")

	DeleteChannelBatch(ctx)

	var response struct {
		Success bool  `json:"success"`
		Data    int64 `json:"data"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	assert.True(t, response.Success)
	assert.Equal(t, int64(1), response.Data)

	var auditLog model.AuditLog
	require.NoError(t, db.Order("id desc").First(&auditLog).Error)
	var auditData struct {
		Operation struct {
			Params map[string]any `json:"params"`
		} `json:"op"`
	}
	encodedAudit, err := common.Marshal(auditLog.Other)
	require.NoError(t, err)
	require.NoError(t, common.Unmarshal(encodedAudit, &auditData))
	assert.Equal(t, float64(1), auditData.Operation.Params["count"])
}

func TestSettleTestQuotaUsesTieredBilling(t *testing.T) {
	info := &relaycommon.RelayInfo{
		TieredBillingSnapshot: &billingexpr.BillingSnapshot{
			BillingMode:   "tiered_expr",
			ExprString:    `param("stream") == true ? tier("stream", p * 3) : tier("base", p * 2)`,
			ExprHash:      billingexpr.ExprHashString(`param("stream") == true ? tier("stream", p * 3) : tier("base", p * 2)`),
			GroupRatio:    1,
			EstimatedTier: "stream",
			QuotaPerUnit:  common.QuotaPerUnit,
			ExprVersion:   1,
		},
		BillingRequestInput: &billingexpr.RequestInput{
			Body: []byte(`{"stream":true}`),
		},
	}

	quota, result := settleTestQuota(info, types.PriceData{
		ModelRatio:      1,
		CompletionRatio: 2,
	}, &dto.Usage{
		PromptTokens: 1000,
	})

	require.Equal(t, 1500, quota)
	require.NotNil(t, result)
	require.Equal(t, "stream", result.MatchedTier)
}

func TestBuildTestLogOtherInjectsTieredInfo(t *testing.T) {
	gin.SetMode(gin.TestMode)
	ctx, _ := gin.CreateTestContext(httptest.NewRecorder())

	info := &relaycommon.RelayInfo{
		TieredBillingSnapshot: &billingexpr.BillingSnapshot{
			BillingMode: "tiered_expr",
			ExprString:  `tier("base", p * 2)`,
		},
		ChannelMeta: &relaycommon.ChannelMeta{},
	}
	priceData := types.PriceData{
		GroupRatioInfo: types.GroupRatioInfo{GroupRatio: 1},
	}
	usage := &dto.Usage{
		PromptTokensDetails: dto.InputTokenDetails{
			CachedTokens: 12,
		},
	}

	requestRules := []billingexpr.RequestRuleTrace{{
		Cond:       `param("service_tier") == "fast"`,
		Multiplier: 2,
		Matched:    true,
	}}
	other := buildTestLogOther(ctx, info, priceData, usage, &billingexpr.TieredResult{
		MatchedTier:  "base",
		RequestRules: requestRules,
	})

	fields := other.Snapshot()
	require.Equal(t, "tiered_expr", fields["billing_mode"])
	require.Equal(t, "base", fields["matched_tier"])
	require.Equal(t, requestRules, fields["request_rules"])
	require.NotEmpty(t, fields["expr_b64"])
}

func TestResolveChannelTestUserIDUsesRequestUser(t *testing.T) {
	gin.SetMode(gin.TestMode)
	ctx, _ := gin.CreateTestContext(httptest.NewRecorder())
	ctx.Set("id", 2)

	userID, err := resolveChannelTestUserID(ctx)

	require.NoError(t, err)
	require.Equal(t, 2, userID)
}

func TestSelectChannelsForAutomaticTestPassiveRecoveryOnlyUsesAutoDisabled(t *testing.T) {
	channels := []*model.Channel{
		{Id: 1, Status: common.ChannelStatusEnabled},
		{Id: 2, Status: common.ChannelStatusAutoDisabled},
		{Id: 3, Status: common.ChannelStatusManuallyDisabled},
	}

	selected := selectChannelsForAutomaticTest(channels, operation_setting.ChannelTestModePassiveRecovery)

	require.Len(t, selected, 1)
	require.Equal(t, 2, selected[0].Id)
}

func TestSelectChannelsForAutomaticTestScheduledSkipsManualDisabled(t *testing.T) {
	channels := []*model.Channel{
		{Id: 1, Status: common.ChannelStatusEnabled},
		{Id: 2, Status: common.ChannelStatusAutoDisabled},
		{Id: 3, Status: common.ChannelStatusManuallyDisabled},
	}

	selected := selectChannelsForAutomaticTest(channels, operation_setting.ChannelTestModeScheduledAll)

	require.Len(t, selected, 2)
	require.Equal(t, 1, selected[0].Id)
	require.Equal(t, 2, selected[1].Id)
}

func TestSelectChannelsForAutomaticTestAutoBanOnlyUsesEligibleChannels(t *testing.T) {
	autoBanEnabled := 1
	autoBanDisabled := 0
	channels := []*model.Channel{
		{Id: 1, Status: common.ChannelStatusEnabled, AutoBan: &autoBanEnabled},
		{Id: 2, Status: common.ChannelStatusEnabled, AutoBan: &autoBanDisabled},
		{Id: 3, Status: common.ChannelStatusAutoDisabled, AutoBan: &autoBanEnabled},
		{Id: 4, Status: common.ChannelStatusManuallyDisabled, AutoBan: &autoBanEnabled},
		{Id: 5, Status: common.ChannelStatusEnabled},
	}

	selected := selectChannelsForAutomaticTest(channels, operation_setting.ChannelTestModeAutoBanOnly)

	require.Len(t, selected, 2)
	require.Equal(t, 1, selected[0].Id)
	require.Equal(t, 3, selected[1].Id)
}

func TestRunChannelTestWorkersHonorsConfiguredConcurrency(t *testing.T) {
	originalInterval := common.RequestInterval
	common.RequestInterval = 0
	t.Cleanup(func() { common.RequestInterval = originalInterval })

	channels := []*model.Channel{
		{Id: 1, Status: common.ChannelStatusEnabled},
		{Id: 2, Status: common.ChannelStatusEnabled},
		{Id: 3, Status: common.ChannelStatusEnabled},
		{Id: 4, Status: common.ChannelStatusEnabled},
	}
	started := make(chan struct{}, len(channels))
	release := make(chan struct{})
	var active atomic.Int32
	var maxActive atomic.Int32
	progress := make([]int, 0, len(channels)+1)
	summaryResult := make(chan channelTestSummary, 1)

	go func() {
		summaryResult <- runChannelTestWorkers(
			context.Background(),
			channels,
			2,
			func(_ context.Context, _ *model.Channel) channelTestSummary {
				current := active.Add(1)
				defer active.Add(-1)
				for {
					observed := maxActive.Load()
					if current <= observed || maxActive.CompareAndSwap(observed, current) {
						break
					}
				}
				started <- struct{}{}
				<-release
				return channelTestSummary{Tested: 1, Succeeded: 1}
			},
			func(processed, _ int) {
				progress = append(progress, processed)
			},
		)
	}()

	<-started
	<-started
	select {
	case <-started:
		t.Fatal("started more channel tests than the configured concurrency")
	default:
	}
	close(release)

	summary := <-summaryResult

	assert.Equal(t, int32(2), maxActive.Load())
	assert.Equal(t, channelTestSummary{Tested: 4, Succeeded: 4}, summary)
	assert.Equal(t, []int{0, 1, 2, 3, 4}, progress)
}

func TestRunChannelTestWorkersStopsAfterCancellation(t *testing.T) {
	originalInterval := common.RequestInterval
	common.RequestInterval = 0
	t.Cleanup(func() { common.RequestInterval = originalInterval })

	ctx, cancel := context.WithCancel(context.Background())
	channels := []*model.Channel{
		{Id: 1, Status: common.ChannelStatusEnabled},
		{Id: 2, Status: common.ChannelStatusEnabled},
		{Id: 3, Status: common.ChannelStatusEnabled},
		{Id: 4, Status: common.ChannelStatusEnabled},
	}
	started := make(chan struct{}, len(channels))
	progress := make([]int, 0, 1)
	summaryResult := make(chan channelTestSummary, 1)

	go func() {
		summaryResult <- runChannelTestWorkers(
			ctx,
			channels,
			2,
			func(ctx context.Context, _ *model.Channel) channelTestSummary {
				started <- struct{}{}
				<-ctx.Done()
				return channelTestSummary{Tested: 1, Succeeded: 1}
			},
			func(processed, _ int) {
				progress = append(progress, processed)
			},
		)
	}()

	<-started
	<-started
	cancel()

	summary := <-summaryResult

	select {
	case <-started:
		t.Fatal("started another channel test after cancellation")
	default:
	}
	assert.Equal(t, channelTestSummary{Tested: 2, Succeeded: 2}, summary)
	assert.Equal(t, []int{0}, progress)
}

func TestTestAllChannelsRejectsExistingActiveTask(t *testing.T) {
	db := setupModelListControllerTestDB(t)
	require.NoError(t, db.AutoMigrate(&model.SystemTask{}, &model.SystemTaskLock{}))

	existing, err := model.CreateSystemTask(model.SystemTaskTypeChannelTest, nil, nil)
	require.NoError(t, err)

	recorder := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(recorder)
	ctx.Request = httptest.NewRequest(http.MethodPost, "/api/channel/test", nil)

	TestAllChannels(ctx)

	require.Equal(t, http.StatusConflict, recorder.Code)
	require.Contains(t, recorder.Body.String(), existing.TaskID)
	require.Contains(t, recorder.Body.String(), "A channel test task is already running or queued")
}
