package controller

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	relayconstant "github.com/QuantumNous/new-api/relay/constant"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/tidwall/gjson"
)

func TestSendRuleAuditAttemptIsolation(t *testing.T) {
	previous := constant.BodyAuditEnabled
	t.Cleanup(func() { constant.BodyAuditEnabled = previous })
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "PRIVATE_TEXT PRIVATE_TEXT"}}}
	for _, tc := range []struct {
		policy, pattern, status string
		audit                   bool
	}{
		{"error", "PRIVATE_TEXT", "completed", true},
		{"passthrough", "PRIVATE_MISSING", "fallback", true},
		{"error", "PRIVATE_MISSING", "failed", true},
		{"error", "PRIVATE_TEXT", "", false},
	} {
		t.Run(tc.status, func(t *testing.T) {
			constant.BodyAuditEnabled = tc.audit
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest("POST", "/v1/chat/completions", nil)
			filter := &dto.ResponseTextFilter{Mode: "rules", EnableSend: true, FailurePolicy: tc.policy, Rules: []dto.TextRegexRule{
				{ID: "PRIVATE_ID", Name: "PRIVATE_NAME", Stage: "send", Action: "replace", Pattern: "/PRIVATE_TEXT/g", Replacement: "PRIVATE_TEXT"},
				{ID: "PRIVATE_EXTRACT", Stage: "send", Action: "extract", Pattern: tc.pattern, MissingMatch: "error", Replacement: "PRIVATE_REPLACE"},
			}}
			common.SetContextKey(c, constant.ContextKeyChannelOtherSetting, dto.ChannelOtherSettings{ResponseTextFilter: filter})
			info := &relaycommon.RelayInfo{RelayMode: relayconstant.RelayModeChatCompletions, OriginModelName: "m"}
			_, err := prepareChannelAdaptation(c, info, req)
			if tc.status == "failed" {
				require.Error(t, err)
			} else {
				require.NoError(t, err)
			}
			raw, err := common.Marshal(info.PresetAudit)
			require.NoError(t, err)
			assert.NotContains(t, string(raw), "PRIVATE_")
			stages := gjson.GetBytes(raw, `diagnostics.stages.#(stage=="precompile")#`).Array()
			if !tc.audit {
				assert.Empty(t, stages)
				return
			}
			require.Len(t, stages, 1)
			assert.Equal(t, tc.status, stages[0].Get("status").Str)
			assert.Equal(t, int64(2), stages[0].Get("details.rules.0.matches").Int())
			assert.Equal(t, "matched", stages[0].Get("details.rules.0.status").Str)
			if tc.status != "completed" {
				assert.Equal(t, "required", stages[0].Get("details.rules.1.status").Str)
			}
		})
	}
}

func TestSendRuleAuditKeepsLateFailure(t *testing.T) {
	cfg := &dto.ResponseTextFilter{Mode: "rules", EnableSend: true}
	for i := range 67 {
		cfg.Rules = append(cfg.Rules, dto.TextRegexRule{ID: "off" + strconv.Itoa(i), Stage: "send", Action: "replace", Disabled: true})
	}
	cfg.Rules = append(cfg.Rules, dto.TextRegexRule{ID: "last", Stage: "send", Action: "extract", Pattern: "missing", MissingMatch: "error"})
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	result, err := service.CompileChatAdaptation(service.NewAdaptationProfile(nil, nil, cfg, nil), req, service.SillyTavernContext{AuditSendRules: true}, false)
	require.Error(t, err)
	raw, err := common.Marshal(result.Trace.Diagnostics)
	require.NoError(t, err)
	details := gjson.GetBytes(raw, "stages.0.details")
	assert.Equal(t, int64(68), details.Get("total").Int())
	assert.Equal(t, int64(64), details.Get("rules.#").Int())
	assert.Equal(t, int64(68), details.Get("rules.63.order").Int())
	assert.Equal(t, "required", details.Get("rules.63.status").Str)
}

func TestPresetScriptEndpointScope(t *testing.T) {
	preset := &dto.SillyTavernPresetConfig{ScriptRuntime: "spreset-v1", Models: []string{"selected"}}
	require.ErrorContains(t, validatePresetScriptEndpoint(preset, "selected", relayconstant.RelayModeResponses), "chat completions")
	require.NoError(t, validatePresetScriptEndpoint(preset, "other", relayconstant.RelayModeResponses))
	require.NoError(t, validatePresetScriptEndpoint(preset, "selected", relayconstant.RelayModeChatCompletions))
	preset.ToolProtocol = &dto.SillyTavernToolProtocol{ClientFinal: "reply"}
	require.ErrorContains(t, validatePresetScriptEndpoint(preset, "selected", relayconstant.RelayModeResponses), "chat completions")
	preset.ScriptRuntime = ""
	require.NoError(t, validatePresetScriptEndpoint(preset, "selected", relayconstant.RelayModeResponses))
}

func TestAdaptationRetryFingerprintIgnoresReceiveOnlyDifferences(t *testing.T) {
	first := &dto.ResponseTextFilter{Mode: "rules", EnableSend: true, FailurePolicy: "passthrough", Rules: []dto.TextRegexRule{
		{ID: "send", Stage: "send", Action: "replace", Pattern: "a", Replacement: "b"},
		{ID: "receive", Stage: "receive", Action: "replace", Pattern: "x"},
	}}
	second := *first
	second.Rules = append([]dto.TextRegexRule(nil), first.Rules...)
	second.Rules[1].Pattern = "other"
	firstFingerprint, err := service.AdaptationRequestFingerprint(service.NewAdaptationProfile(nil, nil, first, first), "m")
	require.NoError(t, err)
	secondFingerprint, err := service.AdaptationRequestFingerprint(service.NewAdaptationProfile(nil, nil, &second, &second), "m")
	require.NoError(t, err)
	assert.Equal(t, firstFingerprint, secondFingerprint)
	second.Rules[0].Replacement = "different"
	secondFingerprint, err = service.AdaptationRequestFingerprint(service.NewAdaptationProfile(nil, nil, &second, &second), "m")
	require.NoError(t, err)
	assert.NotEqual(t, firstFingerprint, secondFingerprint)
	assert.Equal(t, "b", first.Rules[0].Replacement)

	preset := &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[]}`), EnableEmbeddedRegex: true}
	other := *preset
	other.EnableEmbeddedRegex = false
	other.RegexFailurePolicy = "passthrough"
	firstFingerprint, err = service.AdaptationRequestFingerprint(service.NewAdaptationProfile(preset, nil, nil, nil), "m")
	require.NoError(t, err)
	secondFingerprint, err = service.AdaptationRequestFingerprint(service.NewAdaptationProfile(&other, nil, nil, nil), "m")
	require.NoError(t, err)
	assert.Equal(t, firstFingerprint, secondFingerprint)
	assert.True(t, preset.EnableEmbeddedRegex)
	other.User = "different"
	secondFingerprint, err = service.AdaptationRequestFingerprint(service.NewAdaptationProfile(&other, nil, nil, nil), "m")
	require.NoError(t, err)
	assert.NotEqual(t, firstFingerprint, secondFingerprint)
	other.Models = []string{"another-model"}
	secondFingerprint, err = service.AdaptationRequestFingerprint(service.NewAdaptationProfile(&other, nil, nil, nil), "m")
	require.NoError(t, err)
	assert.Empty(t, secondFingerprint, "inactive presets must not interfere with ordinary failover")
	firstProtocol := *preset
	firstProtocol.ToolProtocol = &dto.SillyTavernToolProtocol{ClientFinal: "reply"}
	secondProtocol := firstProtocol
	secondProtocol.ToolProtocol = &dto.SillyTavernToolProtocol{ClientFinal: "other_reply"}
	firstFingerprint, err = service.AdaptationRequestFingerprint(service.NewAdaptationProfile(&firstProtocol, nil, nil, nil), "m")
	require.NoError(t, err)
	secondFingerprint, err = service.AdaptationRequestFingerprint(service.NewAdaptationProfile(&secondProtocol, nil, nil, nil), "m")
	require.NoError(t, err)
	assert.NotEqual(t, firstFingerprint, secondFingerprint)
}

func TestAdaptationRetryMismatchRejectsCrossChannelPlanChanges(t *testing.T) {
	base := dto.ChannelOtherSettings{
		SillyTavernPreset: &dto.SillyTavernPresetConfig{
			Preset: []byte(`{"prompts":[]}`),
			ToolProtocol: &dto.SillyTavernToolProtocol{
				Enabled: true,
			},
		},
	}
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	initialProfile := service.NewAdaptationProfile(base.SillyTavernPreset, base.Worldbook, base.ResponseTextFilter, base.ResponseTextFilter)
	initialPlan, err := service.BuildBasePlan(initialProfile, request, request)
	require.NoError(t, err)
	receiveOnly := base
	receiveOnly.ResponseTextFilter = &dto.ResponseTextFilter{Mode: "rules", Rules: []dto.TextRegexRule{
		{ID: "receive", Stage: "receive", Action: "replace", Pattern: "x", Replacement: "y"},
	}}
	assert.NotEmpty(t, adaptationRetryMismatch(initialPlan, receiveOnly, "m", true), "retry must preserve the complete frozen delivery plan")

	changedProtocol := base
	changedProtocol.SillyTavernPreset = &dto.SillyTavernPresetConfig{
		Preset: []byte(`{"prompts":[]}`),
		ToolProtocol: &dto.SillyTavernToolProtocol{
			Enabled:     true,
			ClientFinal: "reply",
		},
	}
	assert.NotEmpty(t, adaptationRetryMismatch(initialPlan, changedProtocol, "m", true))

	changedWorldbook := base
	changedWorldbook.SillyTavernPreset = nil
	changedWorldbook.Worldbook = &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true}}}
	assert.NotEmpty(t, adaptationRetryMismatch(initialPlan, changedWorldbook, "m", true))

	changedSend := base
	changedSend.SillyTavernPreset = nil
	changedSend.ResponseTextFilter = &dto.ResponseTextFilter{Mode: "rules", EnableSend: true, Rules: []dto.TextRegexRule{
		{ID: "send", Stage: "send", Action: "replace", Pattern: "a", Replacement: "b"},
	}}
	assert.NotEmpty(t, adaptationRetryMismatch(initialPlan, changedSend, "m", true))
}

func TestSelectedChannelResponseRegexUsesContextSettings(t *testing.T) {
	filter := &dto.ResponseTextFilter{Mode: "rules", Rules: []dto.TextRegexRule{
		{ID: "remove-wrapper", Stage: "receive", Action: "replace", Pattern: `/<\/?Interleaving\s*>/gi`},
		{ID: "remove-thinking", Stage: "receive", Action: "replace", Pattern: `/<thinking>[\s\S]*?<\/thinking>/g`},
		{ID: "remove-inner-tag", Stage: "receive", Action: "replace", Pattern: `/<(?!\/?(?:think|thinking)\b)([^<>]*?)>(?=(?:(?!<(?:think|thinking)\b)[\s\S])*?<\/(?:think|thinking)>)/gi`, Replacement: "$1"},
	}}
	for _, streamed := range []bool{false, true} {
		name := "json"
		if streamed {
			name = "stream"
		}
		t.Run(name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			common.SetContextKey(c, constant.ContextKeyChannelOtherSetting, dto.ChannelOtherSettings{ResponseTextFilter: filter})
			writer := beginSelectedResponseTextFilter(c, "model")
			require.NotNil(t, writer, "the initial routing stub has no settings; the selected context must supply them")
			if streamed {
				c.Writer.Header().Set("Content-Type", "text/event-stream")
				_, err := c.Writer.WriteString("data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"<Interleaving><thinking>hidden\"}}]}\n\n" +
					"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"</thinking>body</Interleaving><state:+1>\"}}]}\n\n" +
					"data: [DONE]\n\n")
				require.NoError(t, err)
			} else {
				_, err := c.Writer.WriteString(`{"choices":[{"message":{"content":"<Interleaving><thinking>hidden</thinking>body</Interleaving><state:+1>","reasoning":"keep"}}]}`)
				require.NoError(t, err)
			}
			require.NoError(t, writer.Finish(c, true))
			content := ""
			if streamed {
				for line := range strings.SplitSeq(recorder.Body.String(), "\n") {
					if data, ok := strings.CutPrefix(line, "data: {"); ok {
						content += gjson.Get("{"+data, "choices.0.delta.content").String()
					}
				}
			} else {
				content = gjson.Get(recorder.Body.String(), "choices.0.message.content").String()
				assert.Equal(t, "keep", gjson.Get(recorder.Body.String(), "choices.0.message.reasoning").String())
			}
			assert.Equal(t, "body<state:+1>", content)
		})
	}

	preset := &dto.SillyTavernPresetConfig{EnableEmbeddedRegex: true, Preset: []byte(`{"prompts":[{"identifier":"main","content":"hi"}],"prompt_order":[{"character_id":100001,"order":[{"identifier":"main","enabled":true}]}],"extensions":{"regex_scripts":[{"id":"receiver","findRegex":"/<thinking>[\\s\\S]*?<\\/thinking>/g","replaceString":"","placement":[2]}]}}`)}
	presetRecorder := httptest.NewRecorder()
	presetContext, _ := gin.CreateTestContext(presetRecorder)
	common.SetContextKey(presetContext, constant.ContextKeyChannelOtherSetting, dto.ChannelOtherSettings{SillyTavernPreset: preset})
	presetWriter := beginSelectedResponseTextFilter(presetContext, "model")
	require.NotNil(t, presetWriter)
	_, err := presetContext.Writer.WriteString(`{"choices":[{"message":{"content":"<thinking>hidden</thinking>body"}}]}`)
	require.NoError(t, err)
	require.NoError(t, presetWriter.Finish(presetContext, true))
	assert.Equal(t, "body", gjson.Get(presetRecorder.Body.String(), "choices.0.message.content").String())

	preset.Preset = []byte(strings.Replace(string(preset.Preset), `"placement":[2]`, `"placement":[2],"markdownOnly":true`, 1))
	displayContext, _ := gin.CreateTestContext(httptest.NewRecorder())
	common.SetContextKey(displayContext, constant.ContextKeyChannelOtherSetting, dto.ChannelOtherSettings{SillyTavernPreset: preset})
	assert.Nil(t, beginSelectedResponseTextFilter(displayContext, "model"), "display-only rules must not change API replies or trigger buffering")

	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	common.SetContextKey(c, constant.ContextKeyChannelOtherSetting, dto.ChannelOtherSettings{})
	assert.Nil(t, beginSelectedResponseTextFilter(c, "model"), "ordinary channels must not buffer or transform responses")
	_, err = c.Writer.WriteString("data: passthrough\n\n")
	require.NoError(t, err)
	assert.Equal(t, "data: passthrough\n\n", recorder.Body.String())
}

func compileTestChat(c *gin.Context, request *dto.GeneralOpenAIRequest) (dto.Request, service.PresetCompileTrace, error) {
	settings, _ := common.GetContextKeyType[dto.ChannelOtherSettings](c, constant.ContextKeyChannelOtherSetting)
	result, err := compileSelectedChat(c, request, settings)
	return result.Request, result.Trace, err
}

func TestSillyTavernRejectsRoutePassthrough(t *testing.T) {
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"messages":[{"role":"user","content":"hi"}]}`))
	common.SetContextKey(c, constant.ContextKeyChannelType, constant.ChannelTypeAdvancedCustom)
	common.SetContextKey(c, constant.ContextKeyChannelOtherSetting, dto.ChannelOtherSettings{
		SillyTavernPreset: &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"main","content":"Hi"}],"prompt_order":[{"order":[{"identifier":"main","enabled":true}]}]}`)},
		AdvancedCustom:    &dto.AdvancedCustomConfig{Routes: []dto.AdvancedCustomRoute{{IncomingPath: "/v1/chat/completions", PassThroughBodyEnabled: true}}},
	})
	_, _, err := compileTestChat(c, &dto.GeneralOpenAIRequest{Model: "test", Messages: []dto.Message{{Role: "user", Content: "hi"}}})
	require.ErrorContains(t, err, "disable body passthrough")
}

func TestWorldbookCompilationDoesNotMutateClientRequest(t *testing.T) {
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader("{}"))
	config := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "e", Enabled: true, Keys: []string{"moon"}, Content: "first lore"}}}}}
	settings := dto.ChannelOtherSettings{Worldbook: config, SillyTavernPreset: &dto.SillyTavernPresetConfig{Models: []string{"other"}, Preset: []byte("inactive")}}
	common.SetContextKey(c, constant.ContextKeyChannelOtherSetting, settings)
	source := &dto.GeneralOpenAIRequest{Model: "model", Messages: []dto.Message{{Role: "user", Content: "moon"}}}
	compiled, _, err := compileTestChat(c, source)
	require.NoError(t, err)
	assert.Equal(t, "first lore", compiled.(*dto.GeneralOpenAIRequest).Messages[0].Content)
	compiled.(*dto.GeneralOpenAIRequest).Messages[0].Content = "mutated upstream"
	assert.Equal(t, "moon", source.Messages[0].Content)
	assert.Len(t, source.Messages, 1)
}

func TestWorldbookKeywordsUseEffectiveHistoryBeforePreset(t *testing.T) {
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader("{}"))
	config := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{
		ID: "e", Enabled: true, Keys: []string{"moon"}, Content: "lore",
	}}}}}
	common.SetContextKey(c, constant.ContextKeyChannelOtherSetting, dto.ChannelOtherSettings{Worldbook: config,
		ResponseTextFilter: &dto.ResponseTextFilter{Mode: "rules", EnableSend: true, Rules: []dto.TextRegexRule{{ID: "replace", Stage: "send", Action: "replace", Pattern: "moon", Replacement: "transformed text"}}}})
	clientScanRequest := &dto.GeneralOpenAIRequest{Model: "model", Messages: []dto.Message{{Role: "user", Content: "moon"}}}

	compiled, trace, err := compileTestChat(c, clientScanRequest)
	require.NoError(t, err)
	require.NotNil(t, trace.Worldbook)
	assert.Equal(t, "no_match", trace.Worldbook.Entries[0].Reason)
	assert.Equal(t, "transformed text", compiled.(*dto.GeneralOpenAIRequest).Messages[0].Content)
	assert.Len(t, compiled.(*dto.GeneralOpenAIRequest).Messages, 1)
	assert.Equal(t, "moon", clientScanRequest.Messages[0].Content)
}

func TestWorldbookFailureHonorsSkipPolicy(t *testing.T) {
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader("{}"))
	config := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{
		ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{
			ID: "e", Enabled: true, Keys: []string{"/(?=moon/"}, Content: "lore",
		}},
	}}}
	common.SetContextKey(c, constant.ContextKeyChannelOtherSetting, dto.ChannelOtherSettings{
		Worldbook: config,
		SillyTavernPreset: &dto.SillyTavernPresetConfig{
			Preset:        []byte(`{"prompts":[{"identifier":"main","content":"x"}],"prompt_order":[{"order":[{"identifier":"main","enabled":true}]}]}`),
			Models:        []string{"other"},
			FailurePolicy: &dto.SillyTavernFailurePolicy{Worldbook: "skip"},
		},
	})
	request := &dto.GeneralOpenAIRequest{Model: "model", Messages: []dto.Message{{Role: "user", Content: "moon"}}}

	compiled, trace, err := compileTestChat(c, request)
	require.NoError(t, err)
	assert.Equal(t, request, compiled)
	assert.NotEmpty(t, trace.Warnings)

	config.Books[0].Required = true
	_, _, err = compileTestChat(c, request)
	require.Error(t, err, "required background must not silently disappear under the skip policy")
}

func TestInvalidPresetCannotBeBypassedByRequestPassthroughPolicy(t *testing.T) {
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader("{}"))
	common.SetContextKey(c, constant.ContextKeyChannelOtherSetting, dto.ChannelOtherSettings{
		SillyTavernPreset: &dto.SillyTavernPresetConfig{
			Preset: []byte(`{"prompts":[}`),
			FailurePolicy: &dto.SillyTavernFailurePolicy{
				Preset: "request_passthrough",
			},
		},
	})
	request := &dto.GeneralOpenAIRequest{Model: "model", Messages: []dto.Message{{Role: "user", Content: "hello"}}}

	_, _, err := compileTestChat(c, request)
	require.ErrorContains(t, err, "invalid sillytavern_preset")
	assert.Equal(t, service.FailureStagePreflight, service.AdaptationErrorStage(err))
	assert.Equal(t, "hello", request.Messages[0].Content)
}

func TestWorldbookPreviewIdentifiesInvalidSendRuleWithoutText(t *testing.T) {
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/channel/worldbook/preview", strings.NewReader(`{
	"config":{},"request":{"messages":[{"role":"user","content":"private text"}]},
	"trace_text":"private","send_rules":{"mode":"rules","enable_send":true,"rules":[
	{"id":"broken","name":"Clean","stage":"send","action":"replace","pattern":"[private"}]}}`))
	PreviewChannelWorldbook(c)
	require.Equal(t, http.StatusBadRequest, recorder.Code)
	body := recorder.Body.String()
	require.NotContains(t, body, "private")
	assert.Equal(t, "Clean", gjson.Get(body, "send_rules.rules.0.name").String())
	assert.Equal(t, "invalid", gjson.Get(body, "send_rules.rules.0.status").String())
	assert.False(t, gjson.Get(body, "send_rules.text").Exists())
}

func TestWorldbookPreviewCombinedLimit(t *testing.T) {
	preset := map[string]any{
		"prompts":      []any{map[string]any{"identifier": "chatHistory", "marker": true}},
		"prompt_order": []any{map[string]any{"order": []any{map[string]any{"identifier": "chatHistory", "enabled": true}}}},
		"extensions":   map[string]any{"author": strings.Repeat("a", 5<<20)},
	}
	source, err := common.Marshal(map[string]string{"archive": strings.Repeat("b", 4<<20)})
	require.NoError(t, err)
	book := dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "book", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "test", Enabled: true, Constant: true, Content: "matched", Source: source}}}}}
	require.NoError(t, book.Validate())
	payload, err := common.Marshal(map[string]any{
		"config": book, "sillytavern_preset": map[string]any{"preset": preset},
		"request":        map[string]any{"model": "m", "messages": []dto.Message{{Role: "user", Content: "hello"}}},
		"draft_revision": "check", "final_request": true,
	})
	require.NoError(t, err)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/channel/worldbook/preview", strings.NewReader(string(payload)))
	PreviewChannelWorldbook(c)
	require.Equal(t, http.StatusOK, recorder.Code)
	require.Equal(t, "matched", gjson.Get(recorder.Body.String(), "data.text").String())
	require.Equal(t, "check", gjson.Get(recorder.Body.String(), "data.draft_revision").String())
}

func TestWorldbookPreviewRejectsMalformedAndOversizedRequests(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		status     int
	}{
		{"malformed", `{"config":`, http.StatusBadRequest},
		{"multiple", `{"config":{},"request":{}} {}`, http.StatusBadRequest},
		{"too large", `{"config":{},"request":{},"extra":"` + strings.Repeat("a", 16<<20) + `"}`, http.StatusRequestEntityTooLarge},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodPost, "/api/channel/worldbook/preview", strings.NewReader(tc.body))
			c.Request.ContentLength = -1
			PreviewChannelWorldbook(c)
			require.Equal(t, tc.status, recorder.Code)
			require.False(t, gjson.Get(recorder.Body.String(), "success").Bool())
			require.NotEmpty(t, gjson.Get(recorder.Body.String(), "message_key").String())
		})
	}
}

func TestWorldbookAPIContract(t *testing.T) {
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/channel/worldbook/import", strings.NewReader(`{"name":"Lore","book":{"entries":[{"key":["moon"],"content":"lore"}]}}`))
	ImportChannelWorldbook(c)
	require.Equal(t, http.StatusOK, recorder.Code)
	assert.True(t, gjson.Get(recorder.Body.String(), "success").Bool())
	var book dto.Worldbook
	require.NoError(t, common.Unmarshal([]byte(gjson.Get(recorder.Body.String(), "data").Raw), &book))
	payload, err := common.Marshal(map[string]any{"config": dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{book}}, "request": map[string]any{"messages": []dto.Message{{Role: "user", Content: "moon"}}}})
	require.NoError(t, err)
	recorder = httptest.NewRecorder()
	c, _ = gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/channel/worldbook/preview", strings.NewReader(string(payload)))
	PreviewChannelWorldbook(c)
	require.Equal(t, http.StatusOK, recorder.Code)
	assert.True(t, gjson.Get(recorder.Body.String(), "success").Bool())
	assert.Equal(t, "lore", gjson.Get(recorder.Body.String(), "data.text").String())
	assert.Equal(t, "included", gjson.Get(recorder.Body.String(), "data.entries.0.status").String())
	assert.Equal(t, "included", gjson.Get(recorder.Body.String(), "data.entries.0.reason").String())
	assert.True(t, gjson.Get(recorder.Body.String(), "data.warnings").IsArray())
	assert.Equal(t, "system_prelude", gjson.Get(recorder.Body.String(), "data.placement.mode").String())
	assert.Equal(t, int64(0), gjson.Get(recorder.Body.String(), "data.placement.index").Int())
}

func TestPresetCheckAndChannelWriteAgreeOnReplyFailure(t *testing.T) {
	for _, tc := range []struct {
		name, script, policy, reply, decision string
	}{
		{"request only", `eventOn(tavern_events.GENERATION_STARTED,()=>{})`, "", "no_listener", "ready"},
		{"reply throws", `eventOn(tavern_events.MESSAGE_RECEIVED,()=>{throw Error("private value")})`, "", "failed", "blocked"},
		{"reply emptied", `eventOn(tavern_events.GENERATION_ENDED,id=>setChatMessages([{message_id:id,message:" "}]))`, "", "empty", "blocked"},
		{"preserve explicitly selected", `eventOn(tavern_events.MESSAGE_RECEIVED,()=>{throw Error("private value")})`, "preserve", "failed", "warning"},
		{"caught browser dependency", `eventOn(tavern_events.MESSAGE_RECEIVED,()=>{try{document.title}catch{}})`, "", "limited", "warning"},
		{"multi turn only", `eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY,({chat})=>{if(chat.length>3)throw Error("private value")})`, "", "", "blocked"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := map[string]any{"script_runtime": "tavern-v1", "failure_policy": map[string]any{"output_processing": tc.policy}, "preset": map[string]any{
				"prompts":      []any{map[string]any{"identifier": "chatHistory", "marker": true}},
				"prompt_order": []any{map[string]any{"order": []any{map[string]any{"identifier": "chatHistory", "enabled": true}}}},
				"extensions":   map[string]any{"tavern_helper": map[string]any{"scripts": []any{map[string]any{"type": "script", "id": "hook", "enabled": true, "content": tc.script}}}},
			}}
			body, err := common.Marshal(map[string]any{"sillytavern_preset": cfg, "check_history": true})
			require.NoError(t, err)
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Request = httptest.NewRequest(http.MethodPost, "/api/channel/sillytavern/inspect", strings.NewReader(string(body)))
			InspectChannelSillyTavernPreset(c)
			require.Equal(t, http.StatusOK, rec.Code)
			assert.NotContains(t, rec.Body.String(), "private value")
			report := gjson.GetBytes(rec.Body.Bytes(), "data")
			assert.Equal(t, tc.reply, report.Get("reply_probe").String())
			assert.Equal(t, tc.decision, report.Get("sample_result").String())
			settings, err := common.Marshal(map[string]any{"sillytavern_preset": cfg})
			require.NoError(t, err)
			channel := &model.Channel{Type: 1, Models: "m", OtherSettings: string(settings)}
			err = validateChannel(channel, false)
			draft, decodeErr := model.DecodeAdaptationBundle(channel.OtherSettings)
			require.NoError(t, decodeErr)
			state := &model.ChannelAdaptationState{Revision: 1, BaseDigest: "test", Checked: true, Draft: draft}
			change := model.ChannelAdaptationChange{Revision: 1, BaseDigest: "test", Action: "activate"}
			draftErr := validateDraftPreset(t.Context(), state, change)
			change.Revision++
			require.ErrorIs(t, validateDraftPreset(t.Context(), state, change), model.ErrAdaptationConflict)
			if tc.decision == "blocked" {
				require.Error(t, err)
				require.EqualError(t, draftErr, err.Error())
				assert.NotContains(t, err.Error(), "private value")
			} else {
				require.NoError(t, err)
				require.NoError(t, draftErr)
			}
		})
	}
}

func TestTavernEditorProbeReportsSafeDiagnostics(t *testing.T) {
	for _, tc := range []struct {
		name, script, capability string
		status                   int
	}{
		{"import", `document.querySelector("confidential sample")`, "browser-dom", 400},
		{"reply", `eventOn(tavern_events.MESSAGE_RECEIVED,()=>fetch("confidential sample"))`, "external-io", 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			payload, err := common.Marshal(map[string]any{
				"check_history": true,
				"sillytavern_preset": map[string]any{"script_runtime": "tavern-v1", "preset": map[string]any{
					"prompts":      []any{map[string]any{"identifier": "chatHistory", "marker": true}},
					"prompt_order": []any{map[string]any{"order": []any{map[string]any{"identifier": "chatHistory", "enabled": true}}}},
					"extensions":   map[string]any{"tavern_helper": map[string]any{"scripts": []any{map[string]any{"type": "script", "id": "demo", "name": "Widget", "enabled": true, "content": tc.script}}}},
				}},
			})
			require.NoError(t, err)
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodPost, "/api/channel/sillytavern/inspect", strings.NewReader(string(payload)))
			InspectChannelSillyTavernPreset(c)
			require.Equal(t, tc.status, recorder.Code)
			body := recorder.Body.String()
			assert.NotContains(t, body, "confidential")
			result := gjson.Parse(body)
			if tc.status == 200 {
				result = result.Get("data")
				assert.Equal(t, "failed", result.Get("reply_probe").String())
			}
			assert.Equal(t, "Widget", result.Get("script_diagnostics.0.script_name").String())
			assert.Equal(t, tc.capability, result.Get("script_diagnostics.0.capability").String())
		})
	}
}

func TestSillyTavernCapabilityAPIContract(t *testing.T) {
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/channel/sillytavern/inspect", strings.NewReader(`{
		"sillytavern_preset": {
			"preset": {
				"prompts": [{"identifier":"main","content":"hello"}],
				"prompt_order": [{"order":[{"identifier":"main","enabled":true}]}]
			},
			"tool_protocol": {"enabled": true}
		},
		"request": {"model":"m","messages":[{"role":"user","content":"probe"}]}
	}`))
	InspectChannelSillyTavernPreset(c)
	require.Equal(t, http.StatusOK, recorder.Code)
	assert.True(t, gjson.Get(recorder.Body.String(), "success").Bool())
	assert.Equal(t, "m", gjson.Get(recorder.Body.String(), "data.model").String())
	assert.True(t, gjson.Get(recorder.Body.String(), "data.entries.0.status").String() == "enabled")
}

func TestSillyTavernInactivePresetPreservesGatewayRequest(t *testing.T) {
	for _, name := range []string{"no preset", "different model"} {
		t.Run(name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader("opaque passthrough body"))
			settings := dto.ChannelOtherSettings{}
			if name == "different model" {
				settings.SillyTavernPreset = &dto.SillyTavernPresetConfig{Models: []string{"other"}, Preset: []byte("invalid inactive preset")}
			}
			common.SetContextKey(c, constant.ContextKeyChannelOtherSetting, settings)
			common.SetContextKey(c, constant.ContextKeyChannelSetting, dto.ChannelSettings{PassThroughBodyEnabled: true})
			request := &dto.GeneralOpenAIRequest{Model: "ordinary", Messages: []dto.Message{
				{Role: "system", Content: "{{user}} must remain literal"},
				{Role: "user", Content: []any{map[string]any{"type": "text", "text": "hello"}, map[string]any{"type": "image_url", "image_url": map[string]any{"url": "https://example.com/image.png"}}}},
			}}
			before, err := common.Marshal(request)
			require.NoError(t, err)
			got, trace, err := compileTestChat(c, request)
			require.NoError(t, err)
			assert.Same(t, request, got)
			assert.Empty(t, trace.Messages)
			assert.Nil(t, trace.ScriptResponse)
			after, err := common.Marshal(request)
			require.NoError(t, err)
			assert.Equal(t, before, after)
			body, err := io.ReadAll(c.Request.Body)
			require.NoError(t, err)
			assert.Equal(t, "opaque passthrough body", string(body))
			writer := c.Writer
			assert.Nil(t, service.BeginResponseTextFilterWithPreset(c, nil, settings.SillyTavernPreset, request.Model))
			assert.Same(t, writer, c.Writer)
			c.Writer.Header().Set("Content-Type", "text/event-stream")
			firstChunk := "data: {\"choices\":[{\"delta\":{\"content\":\"first\"}}]}\n\n"
			_, err = c.Writer.WriteString(firstChunk)
			require.NoError(t, err)
			c.Writer.Flush()
			assert.Equal(t, firstChunk, recorder.Body.String(), "first chunk must reach the client without waiting for completion")
		})
	}
}

func TestSendRegexRejectsRoutePassthrough(t *testing.T) {
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	common.SetContextKey(c, constant.ContextKeyChannelType, constant.ChannelTypeAdvancedCustom)
	common.SetContextKey(c, constant.ContextKeyChannelOtherSetting, dto.ChannelOtherSettings{
		ResponseTextFilter: &dto.ResponseTextFilter{Mode: "rules", EnableSend: true, Rules: []dto.TextRegexRule{{ID: "x", Stage: "send", Action: "replace", Pattern: "x", Replacement: "y"}}},
		AdvancedCustom:     &dto.AdvancedCustomConfig{Routes: []dto.AdvancedCustomRoute{{IncomingPath: "/v1/chat/completions", PassThroughBodyEnabled: true}}},
	})
	_, err := applySelectedRequestTextRegex(c, &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "x"}}}, "m")
	require.ErrorContains(t, err, "disable body passthrough")
	original := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "no match"}}}
	got, err := applySelectedRequestTextRegex(c, original, "m")
	require.NoError(t, err)
	assert.Same(t, original, got)
}

func TestShouldRetryNeverSwitchesChannelAfterDownstreamBodyStarted(t *testing.T) {
	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	context.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	_, err := context.Writer.Write([]byte("data: partial\n\n"))
	require.NoError(t, err)
	apiErr := types.NewOpenAIError(assert.AnError, types.ErrorCodeBadResponse, http.StatusBadGateway)

	assert.False(t, shouldRetry(context, apiErr, 2))
}
