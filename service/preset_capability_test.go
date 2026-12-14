package service

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// These third-party files are untrusted. Validate the raw structure only,
// without fetching modules or running any preset or model code.
func TestLocalPublicPresetStructure(t *testing.T) {
	dir := os.Getenv("NEW_API_PUBLIC_PRESETS")
	if dir == "" {
		t.Skip("set NEW_API_PUBLIC_PRESETS for isolated public fixtures")
	}
	for _, tc := range []struct {
		name, hash string
		prompts    int
		warning    bool
	}{
		{"default", "a2b1bdcfd190d69b91452baff91281480c32020950092589e692ad6e2c1523bd", 12, false},
		{"stockholm-2.0", "bab16ffd957d58700bf3156e21201c2c3029546a297d312439d06213561aa718", 67, true},
		{"stockholm-2.11", "bf8114522394274a179782b7b96a6812d964c71d8cacf4f24bbca5f4d4d299f1", 59, false},
		{"sudachi", "c6776da291908696ccaf5263f1aaf0112c44e40d55027de2b56dd9b6ddc82702", 181, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(dir, tc.name+".json"))
			require.NoError(t, err)
			require.Equal(t, tc.hash, fmt.Sprintf("%x", sha256.Sum256(raw)))
			cfg := &dto.SillyTavernPresetConfig{Preset: raw}
			parsed, err := cfg.ParseAndValidate()
			require.NoError(t, err)
			require.Len(t, parsed.Prompts, tc.prompts)
			assert.Equal(t, tc.warning, hasUnselectedTavernScripts(parsed.Extensions.TavernHelper.Scripts, nil))
			if tc.warning {
				report, err := preparePresetDependencyGraph(context.Background(), cfg, func(_ context.Context, _ string) (string, string, error) {
					t.Fatal("unexpected dependency download")
					return "", "", nil
				})
				require.NoError(t, err)
				require.Len(t, report.Scripts, 1)
				require.Equal(t, "failed", report.Scripts[0].Status)
				require.NotEmpty(t, report.Scripts[0].Issues)
				assert.Equal(t, "source_limit", report.Scripts[0].Issues[0].Code)
			}
		})
	}
}

func TestPresetReportNestedBrowserScriptsRespectParentState(t *testing.T) {
	for _, tc := range []struct {
		name    string
		enabled bool
		kind    string
		want    bool
	}{
		{"enabled folder", true, "script", true},
		{"disabled folder", false, "script", false},
		{"unsupported entry", true, "widget", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := tavernRuntimeConfig(t, []any{
				map[string]any{"type": "folder", "enabled": tc.enabled, "scripts": []any{
					map[string]any{"type": tc.kind, "id": "nested", "enabled": true, "content": `throw Error('should not run')`},
				}},
			}, nil)
			cfg.ScriptRuntime = ""
			report, err := BuildPresetCapabilityReport(cfg, nil)
			require.NoError(t, err)
			warnings := 0
			for _, notice := range report.Notices {
				if notice.Code == "browser_scripts_unavailable" {
					warnings++
				}
			}
			if tc.want {
				assert.Equal(t, 1, warnings)
			} else {
				assert.Zero(t, warnings)
			}
			assert.False(t, report.HasScriptRuntime)
		})
	}
}

func TestAdaptationHealthRequiresDeliveryEvidence(t *testing.T) {
	for _, test := range []struct {
		name    string
		attempt model.AuditAttempt
		stages  []AdaptationDiagnosticStage
		want    string
	}{
		{"upstream success alone is not delivery", model.AuditAttempt{HTTPStatus: 200}, nil, "unknown"},
		{"missing upstream status is not proof of upstream failure", model.AuditAttempt{State: "failed"}, nil, "unknown"},
		{"explicit upstream failure", model.AuditAttempt{HTTPStatus: 502}, nil, "upstream_failed"},
		{"writer completed", model.AuditAttempt{HTTPStatus: 200}, []AdaptationDiagnosticStage{{Stage: "writeback", Status: "completed"}}, "completed"},
		{"optional skip is distinct", model.AuditAttempt{HTTPStatus: 200}, []AdaptationDiagnosticStage{{Stage: "worldbook", Status: "fallback"}, {Stage: "writeback", Status: "completed"}}, "degraded"},
		{"core processing failed after upstream success", model.AuditAttempt{HTTPStatus: 200}, []AdaptationDiagnosticStage{{Stage: "writeback", Status: "failed"}}, "failed_before_delivery"},
		{"interruption takes precedence", model.AuditAttempt{HTTPStatus: 200}, []AdaptationDiagnosticStage{{Stage: "response_started", Status: "failed"}, {Stage: "writeback", Status: "failed"}}, "interrupted"},
		{"capacity is not a provider failure", model.AuditAttempt{ErrorCode: "reply_processing_busy", HTTPStatus: 503}, nil, "overloaded"},
	} {
		t.Run(test.name, func(t *testing.T) {
			require.Equal(t, test.want, adaptationAttemptOutcome(test.attempt, &AdaptationDiagnostic{Stages: test.stages}))
		})
	}
}

func TestEffectiveFailurePlanMatchesRequiredPipelineAndOptionalCleanup(t *testing.T) {
	preset := &dto.SillyTavernPresetConfig{
		ToolText:      &dto.SillyTavernToolText{Enabled: true, Name: "reply", Argument: "text"},
		FailurePolicy: &dto.SillyTavernFailurePolicy{Preset: "request_passthrough", Script: "request_passthrough", OutputProcessing: "preserve", Regex: "preserve"},
	}
	filter := &dto.ResponseTextFilter{Mode: "regex_extract", Pattern: "(.*)", MissingMatch: "error"}
	plan := effectiveAdaptationFailurePlan(preset, nil, filter, "m")
	for _, item := range plan {
		switch item.Stage {
		case FailureStagePreset, FailureStageScript:
			require.Equal(t, FailureRequestPassthrough, item.Configured)
			require.Equal(t, FailureFail, item.Effective)
			require.Equal(t, "required_reply_pipeline", item.Reason)
		case FailureStageRegex:
			require.Equal(t, FailureFail, item.Effective)
			require.Equal(t, "required_cleanup", item.Reason)
		case FailureStageOutputProcessing:
			require.Equal(t, FailurePreserve, item.Effective, "mandatory host cleanup must not disable optional output rollback")
		}
	}
	require.NotEmpty(t, effectiveAdaptationFailurePlan(nil, nil, nil, "m"), "empty profiles must remain inspectable")
}

func TestBuildPresetCapabilityReportIncludesStaticAndObservedTools(t *testing.T) {
	config := protocolScriptPresetConfig(t, map[string]any{
		"ToolBindings": map[string]any{
			"context": map[string]any{
				"enabled": true,
				"code":    `return {name:"context", parameters:{type:"object",properties:{}}, action:async()=>({ok:true})};`,
			},
		},
	})
	config.ToolProtocol = nil
	config.ReplyAdapter = &dto.ReplyAdapter{Version: 2, Containers: []dto.ReplyContainer{{Name: "context", ArgumentPointer: new("/query"), OutputKind: "text"}}}
	request := &dto.GeneralOpenAIRequest{
		Model:    "m",
		Messages: []dto.Message{{Role: "user", Content: "probe"}},
	}

	report, err := BuildPresetCapabilityReport(config, request)
	require.NoError(t, err)
	require.NotNil(t, report)
	assert.Equal(t, "m", report.Model)
	assert.Contains(t, report.ToolNames, "context")
	assert.True(t, report.HasScriptRuntime)
	assert.NotEmpty(t, report.Entries)
	assert.Contains(t, report.Capabilities, "script runtime")
}

func TestExactCapabilityProbeSuppliesSampleContextOnlyForInspection(t *testing.T) {
	cfg := &dto.SillyTavernPresetConfig{ContextMode: "exact", ReferenceSource: "openai", ScriptRuntime: "spreset-v1"}
	cfg.Preset = []byte(`{"prompts":[{"identifier":"charDescription","marker":true},{"identifier":"dialogueExamples","marker":true},{"identifier":"chatHistory","marker":true}],"prompt_order":[{"character_id":100001,"order":[{"identifier":"charDescription","enabled":true},{"identifier":"dialogueExamples","enabled":true},{"identifier":"chatHistory","enabled":true}]}],"extensions":{"SPreset":{"FinalRequestProcessing":{"enabled":true,"script":"({request})=>request"}}}}`)
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "input"}}}
	report, err := BuildPresetCapabilityReport(cfg, req)
	require.NoError(t, err)
	assert.Equal(t, "exact", report.Mode)
	assert.True(t, report.SampleContext)
	assert.Equal(t, true, report.RequestProbe["hook_ran"])
	report.CheckHistory(cfg)
	require.Empty(t, report.HistoryProbeFailure)
	require.NotNil(t, report.HistoryProbe)
	assert.True(t, report.HistoryProbe.Explicit)
	assert.Equal(t, 3, report.HistoryProbe.ExactInputs)
	assert.Equal(t, 2, report.HistoryProbe.Exact)
	_, _, err = CompileSillyTavernPreset(cfg, req, SillyTavernContext{})
	require.ErrorContains(t, err, "_sillytavern_context")
	cfg.ReferenceSource = "newapi"
	_, err = BuildPresetCapabilityReport(cfg, nil)
	require.ErrorContains(t, err, "reference_source")
}

func TestHistoryProbeDoesNotApproveOrCacheMultiTurnBehavior(t *testing.T) {
	cfg := scriptPresetConfig(t, map[string]any{"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request})=>{if(request.messages.length>4) request.messages[2].content="short";return request}`}})
	report, err := BuildPresetCapabilityReport(cfg, nil)
	require.NoError(t, err)
	report.CheckHistory(cfg)
	require.NotNil(t, report.HistoryProbe)
	require.Equal(t, "changed", report.HistoryProbe.Status)
	require.Equal(t, true, report.RequestProbe["hook_ran"])
	require.Equal(t, true, report.RequestProbe["messages_changed"])
	require.Equal(t, 3, report.HistoryProbe.ExactInputs)
	require.Equal(t, 1, report.HistoryProbe.Exact)
	require.Equal(t, "script", report.HistoryProbe.ChangeStage)
	fresh, err := BuildPresetCapabilityReport(cfg, nil)
	require.NoError(t, err)
	require.Nil(t, fresh.HistoryProbe)
	require.Equal(t, false, fresh.RequestProbe["messages_changed"])
}

func TestRequestScriptEvidenceTracksHostCallbacksAndEffectiveChanges(t *testing.T) {
	for _, tc := range []struct {
		name, script                     string
		hook, messages, options, limited bool
	}{
		{"loaded only", `const initialized = true`, false, false, false, false},
		{"reply only", `eventOn(tavern_events.MESSAGE_RECEIVED,()=>{})`, false, false, false, false},
		{"self emitted", `eventOnce(tavern_events.GENERATION_STARTED,()=>{}); await eventEmit(tavern_events.GENERATION_STARTED)`, false, false, false, false},
		{"removed", `eventOn(tavern_events.GENERATION_STARTED,()=>{}).stop()`, false, false, false, false},
		{"unchanged", `eventOn(tavern_events.GENERATION_AFTER_COMMANDS,()=>{})`, true, false, false, false},
		{"setup edit", `await setChatMessages([{message_id:0,message:"private edit"}])`, false, true, false, false},
		{"options only", `eventOn(tavern_events.CHAT_COMPLETION_SETTINGS_READY,r=>{r.stop="private stop"})`, true, false, true, false},
		{"messages and options", `eventOn(tavern_events.CHAT_COMPLETION_SETTINGS_READY,r=>{r.messages[0].content="private edit";r.stop="private stop"})`, true, true, true, false},
		{"caught browser call", `eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY,()=>{try{document.title}catch{}})`, true, false, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := tavernRuntimeConfig(t, []any{map[string]any{"type": "script", "id": "helper", "enabled": true, "content": tc.script}}, nil)
			report, err := BuildPresetCapabilityReport(cfg, nil)
			require.NoError(t, err)
			report.CheckHistory(cfg)
			raw, err := common.Marshal(report)
			require.NoError(t, err)
			assert.NotContains(t, string(raw), "private")
			var view map[string]any
			require.NoError(t, common.Unmarshal(raw, &view))
			want := map[string]any{"hook_ran": tc.hook, "messages_changed": tc.messages, "options_changed": tc.options, "limited": tc.limited}
			assert.Equal(t, want, view["request_probe"])
			req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "private request"}}}
			_, trace, err := CompileSillyTavernPreset(cfg, req, SillyTavernContext{})
			require.NoError(t, err)
			defer trace.ScriptResponse.tavern.Close()
			var details map[string]any
			for _, stage := range BuildAdaptationDiagnostic(&trace).Stages {
				if stage.Stage == "preset" {
					details = stage.Details
				}
			}
			require.NotNil(t, details)
			assert.Equal(t, tc.hook, details["request_script_executed"])
			assert.Equal(t, want, details["request_effect"])
		})
	}
}

func TestHistoryProbeExercisesReplyListenersWithoutLeakingContent(t *testing.T) {
	for _, tc := range []struct{ name, script, status, capability string }{
		{"request only", `eventOn(tavern_events.GENERATION_STARTED,()=>{})`, "no_listener", ""},
		{"unchanged", `eventOn(tavern_events.MESSAGE_RECEIVED,()=>{})`, "unchanged", ""},
		{"changed", `eventOn(tavern_events.GENERATION_ENDED,id=>setChatMessages([{message_id:id,message:"private result"}]))`, "changed", ""},
		{"caught", `eventOn(tavern_events.MESSAGE_RECEIVED,()=>{try{document.querySelector('private text')}catch{}})`, "limited", "browser-dom"},
		{"thrown", `eventOn(tavern_events.MESSAGE_RECEIVED,()=>{throw Error("private text")})`, "failed", "script-failed"},
		{"empty", `eventOn(tavern_events.MESSAGE_RECEIVED,id=>setChatMessages([{message_id:id,message:"  "}]))`, "empty", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			before := len(presetTavernSessions)
			cfg := tavernRuntimeConfig(t, []any{map[string]any{"type": "script", "id": "test", "name": "Listener", "enabled": true, "content": tc.script}}, nil)
			report, err := BuildPresetCapabilityReport(cfg, nil)
			require.NoError(t, err)
			report.CheckHistory(cfg)
			require.NotNil(t, report.HistoryProbe)
			require.Equal(t, tc.status, report.ReplyProbe)
			if tc.capability != "" {
				require.Len(t, report.ScriptDiagnostics, 1)
				assert.Equal(t, "Listener", report.ScriptDiagnostics[0].ScriptName)
				assert.Equal(t, "message_received", report.ScriptDiagnostics[0].Phase)
				assert.Equal(t, tc.capability, report.ScriptDiagnostics[0].Capability)
			}
			raw, err := common.Marshal(report)
			require.NoError(t, err)
			assert.NotContains(t, string(raw), "private")
			assert.Equal(t, before, len(presetTavernSessions))
			next, err := BuildPresetCapabilityReport(cfg, nil)
			require.NoError(t, err)
			assert.Empty(t, next.ReplyProbe)
			assert.Empty(t, next.ScriptDiagnostics)
		})
	}
}

func TestPresetChangeValidatesNewScriptsWithoutRequiringAnUnrelatedEditToRepairOldOnes(t *testing.T) {
	bad := scriptPresetConfig(t, map[string]any{"OutputPreprocessing": map[string]any{"enabled": true, "script": `()=>{throw Error("private body")}`}})
	require.ErrorContains(t, ValidatePresetChange(t.Context(), bad, nil), "reply script failed")
	copy := *bad
	copy.ParameterPolicy, copy.ReferenceSource, copy.PostProcessing, copy.ContextMode = "preset", "newapi", "none", "compatibility"
	require.NoError(t, ValidatePresetChange(t.Context(), &copy, bad))
	copy.User = "Different"
	require.ErrorContains(t, ValidatePresetChange(t.Context(), &copy, bad), "reply script failed")
	copy.FailurePolicy = &dto.SillyTavernFailurePolicy{OutputProcessing: "preserve"}
	require.NoError(t, ValidatePresetChange(t.Context(), &copy, bad))
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	require.ErrorIs(t, ValidatePresetChange(ctx, &copy, nil), context.Canceled)
	copy.ScriptRuntime = ""
	require.NoError(t, ValidatePresetChange(t.Context(), &copy, bad))
}

func TestHistoryProbeSPresetReplyAndCancellation(t *testing.T) {
	for _, tc := range []struct{ script, status string }{
		{`({buffer})=>({output:buffer+"!"})`, "changed"},
		{`({buffer})=>({output:buffer})`, "unchanged"},
		{`()=>{throw Error("do not publish")}`, "failed"},
	} {
		cfg := scriptPresetConfig(t, map[string]any{"OutputPreprocessing": map[string]any{"enabled": true, "script": tc.script}})
		report, err := BuildPresetCapabilityReport(cfg, nil)
		require.NoError(t, err)
		require.Empty(t, report.ReplyProbe)
		report.CheckHistory(cfg)
		require.Equal(t, tc.status, report.ReplyProbe)
		raw, err := common.Marshal(report)
		require.NoError(t, err)
		assert.NotContains(t, string(raw), "do not publish")
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		report.CheckHistoryContext(ctx, cfg)
		require.Empty(t, report.SampleResult)
		require.NotEmpty(t, report.HistoryProbeFailure)
		require.Nil(t, report.RequestProbe)
		require.Nil(t, report.HistoryProbe)
		require.Empty(t, report.ReplyProbe)
		require.Empty(t, report.ScriptDiagnostics)
	}
}

func TestHistoryProbeReportsReplyIssueAfterRequestWarningLimit(t *testing.T) {
	var scripts []any
	for i := range 16 {
		scripts = append(scripts, map[string]any{"type": "script", "enabled": true, "id": string(rune('a' + i)), "content": `try{document.querySelector("x")}catch{}`})
	}
	scripts = append(scripts, map[string]any{"type": "script", "enabled": true, "id": "reply", "content": `eventOn(tavern_events.MESSAGE_RECEIVED,()=>{try{fetch("private")}catch{}})`})
	cfg := tavernRuntimeConfig(t, scripts, nil)
	report, err := BuildPresetCapabilityReport(cfg, nil)
	require.NoError(t, err)
	report.CheckHistory(cfg)
	require.Equal(t, "limited", report.ReplyProbe)
	require.NotEmpty(t, report.ScriptDiagnostics)
	assert.Equal(t, "reply", report.ScriptDiagnostics[0].ScriptID)
	assert.LessOrEqual(t, len(report.ScriptDiagnostics), 16)
}

func TestBuildPresetCapabilityReportRejectsMalformedPreset(t *testing.T) {
	_, err := BuildPresetCapabilityReport(&dto.SillyTavernPresetConfig{
		Preset: json.RawMessage(`{"prompts":[}`),
	}, &dto.GeneralOpenAIRequest{Model: "m"})
	require.Error(t, err)
}

func TestPresetCapabilityDiscoveryDoesNotApproveOrRejectStaleReplySource(t *testing.T) {
	config := protocolScriptPresetConfig(t, map[string]any{
		"ToolBindings": map[string]any{
			"context": map[string]any{
				"enabled": true,
				"code":    `return {name:"new_reply",parameters:{type:"object",properties:{text:{type:"string"}}}};`,
			},
		},
		"OutputPreprocessing": map[string]any{
			"consumeToolCalls":  true,
			"toolCallFormatter": map[string]any{"enabled": true, "script": `(name,args)=>args.text`},
		},
	})
	config.ToolProtocol = nil
	config.ReplyAdapter = &dto.ReplyAdapter{Version: 2, Containers: []dto.ReplyContainer{{
		Name: "old_reply", Formatter: true, OutputKind: "text", SourcePromptID: "context",
		SourceFingerprint: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
	}}}
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "probe"}}}
	report, err := BuildPresetCapabilityReport(config, request)
	require.NoError(t, err)
	require.Len(t, report.ReplySources, 1)
	require.Contains(t, report.ReplySourceIssue, "reply source has changed")
	assert.Equal(t, "new_reply", report.ReplySources[0].Name)
	assert.NotEmpty(t, report.ReplySources[0].SourceFingerprint)
	assert.Equal(t, "old_reply", config.ReplyAdapter.Containers[0].Name)
	_, _, err = CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.Error(t, err, "discovery must not authorize a changed source for live requests")
}

func TestPresetCapabilitySourceApprovalTracksCodeNotRequestGeneratedSchema(t *testing.T) {
	settings := map[string]any{
		"ToolBindings": map[string]any{"context": map[string]any{
			"enabled": true, "code": `return {name:"reply",parameters:{type:"object",properties:{text:{type:"string"}}}};`,
		}},
		"FinalRequestProcessing": map[string]any{
			"enabled": true, "script": `({request}) => { request.tools[0].function.description=request.model; return request; }`,
		},
		"OutputPreprocessing": map[string]any{
			"consumeToolCalls": true, "toolCallFormatter": map[string]any{"enabled": true, "script": `(name,args)=>args.text`},
		},
	}
	config := protocolScriptPresetConfig(t, settings)
	config.ToolProtocol = nil
	config.ReplyAdapter = nil
	first := &dto.GeneralOpenAIRequest{Model: "first", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	second := &dto.GeneralOpenAIRequest{Model: "second", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	report, err := BuildPresetCapabilityReport(config, first)
	require.NoError(t, err)
	require.Len(t, report.ReplySources, 1)
	source := report.ReplySources[0]
	require.Equal(t, 2, source.SourceFingerprintVersion)
	other, err := BuildPresetCapabilityReport(config, second)
	require.NoError(t, err)
	require.Len(t, other.ReplySources, 1)
	require.Equal(t, source.SourceFingerprint, other.ReplySources[0].SourceFingerprint)
	require.NotEqual(t, source.LegacySourceFingerprint, other.ReplySources[0].LegacySourceFingerprint)
	config.ReplyAdapter = &dto.ReplyAdapter{Version: 2, Containers: []dto.ReplyContainer{source}}
	config.ScriptModules = map[string]string{}
	config.EntryOverrides = map[string]bool{}
	config.MacroValues = map[string]string{}
	_, _, err = CompileSillyTavernPreset(config, second, SillyTavernContext{})
	require.NoError(t, err, "changing dynamic descriptions must not revoke approval")

	legacy := source
	legacy.SourceFingerprintVersion = 0
	legacy.SourceFingerprint = source.LegacySourceFingerprint
	config.ReplyAdapter.Containers = []dto.ReplyContainer{legacy}
	_, _, err = CompileSillyTavernPreset(config, first, SillyTavernContext{})
	require.NoError(t, err, "existing approved fingerprints must retain their previous meaning")
	_, _, err = CompileSillyTavernPreset(config, second, SillyTavernContext{})
	require.ErrorContains(t, err, "reply source has changed", "legacy approval must not silently become broader")

	settings["OutputPreprocessing"] = map[string]any{
		"consumeToolCalls": true, "toolCallFormatter": map[string]any{"enabled": true, "script": `(name,args)=>args.text+"changed"`},
	}
	changed := protocolScriptPresetConfig(t, settings)
	changed.ToolProtocol = nil
	changed.ReplyAdapter = &dto.ReplyAdapter{Version: 2, Containers: []dto.ReplyContainer{source}}
	_, _, err = CompileSillyTavernPreset(changed, first, SillyTavernContext{})
	require.ErrorContains(t, err, "reply source has changed")
}

func TestPresetCapabilityHookSourceBudget(t *testing.T) {
	var out string
	code := `return "ok";`
	source := strings.Repeat(" ", maxPresetHookBytes-len(code)) + code
	require.NoError(t, runWrappedPresetHook(source, "()=>{", "}", nil, &out, time.Time{}, nil))
	require.Equal(t, "ok", out)
	err := runWrappedPresetHook(source+"界", "()=>{", "}", nil, &out, time.Time{}, nil)
	err = newResponseStageError(FailureStageScript, presetScriptHookError("ToolBindings", err))
	require.ErrorContains(t, err, "ToolBindings: preset hook source is 524291 bytes; maximum is 524288 bytes")
}

// Optional operator fixture: exercise an actual export without checking private
// preset content into the repository or sending it to any model.
func TestPresetCapabilityExportRoundTrip(t *testing.T) {
	file := os.Getenv("NEW_API_TEST_EXPORTED_PRESET")
	if file == "" {
		t.Skip("set NEW_API_TEST_EXPORTED_PRESET to test a single-source SPreset export")
	}
	raw, err := os.ReadFile(file)
	require.NoError(t, err)
	var cfg dto.SillyTavernPresetConfig
	require.NoError(t, common.Unmarshal(raw, &cfg))
	report, err := BuildPresetCapabilityReport(&cfg, nil)
	require.NoError(t, err)
	require.Len(t, report.ReplySources, 1)
	require.NotNil(t, cfg.ReplyAdapter)
	require.Len(t, cfg.ReplyAdapter.Containers, 1)
	old, current := &cfg.ReplyAdapter.Containers[0], report.ReplySources[0]
	require.Equal(t, old.Name, current.Name)
	require.Equal(t, old.SourcePromptID, current.SourcePromptID)
	require.Equal(t, old.Formatter, current.Formatter)
	require.Equal(t, old.OutputKind, current.OutputKind)
	old.SourceFingerprint, old.SourceFingerprintVersion = current.SourceFingerprint, current.SourceFingerprintVersion
	require.NoError(t, ValidatePresetReplySources(&cfg))
	saved, err := common.DeepCopy(&cfg)
	require.NoError(t, err)
	request := &dto.GeneralOpenAIRequest{Model: "test-model", Messages: []dto.Message{{Role: "user", Content: "Reply with the word library."}}}
	compiled, trace, err := CompileSillyTavernPreset(saved, request, SillyTavernContext{})
	require.NoError(t, err)
	require.NotNil(t, trace.ScriptResponse)
	require.True(t, trace.ScriptResponse.requestHookExecuted)
	_, exists := findToolByName(compiled.Tools, current.Name)
	require.True(t, exists)
	requirements, err := SnapshotClientRequirements(request)
	require.NoError(t, err)
	require.NoError(t, SealClientRequirements(requirements, compiled, nil, trace.ScriptResponse))
	ctx, _ := gin.CreateTestContext(httptest.NewRecorder())
	ctx.Set(ClientRequirementsKey, requirements)
	AttachPresetScriptResponse(ctx, trace)
	writer := BeginResponseTextFilterWithPreset(ctx, nil, saved, request.Model)
	require.NotNil(t, writer)
	body, err := common.Marshal(map[string]any{"choices": []any{map[string]any{"index": 0, "finish_reason": "tool_calls", "message": map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"type": "function", "id": "fixture_call", "function": map[string]string{"name": current.Name, "arguments": `{"content":"library","game_content":"library"}`}}}}}}})
	require.NoError(t, err)
	result, err := writer.processResponse(body, false)
	require.NoError(t, err)
	choices, err := responseChoices(result, false)
	require.NoError(t, err)
	require.Contains(t, choices["0"].text.String(), "library")
	require.Empty(t, choices["0"].tools)
}

func TestBuildPresetCapabilityReportCacheReturnsIndependentCopies(t *testing.T) {
	clearPresetCapabilityCache()
	config := &dto.SillyTavernPresetConfig{
		Preset: json.RawMessage(`{"prompts":[{"identifier":"main","name":"Main","role":"system","content":"hello"}],"prompt_order":[{"character_id":100001,"order":[{"identifier":"main","enabled":true}]}]}`),
	}
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "probe"}}}

	first, err := BuildPresetCapabilityReport(config, request)
	require.NoError(t, err)
	require.NotNil(t, first)
	first.ToolNames = append(first.ToolNames, "mutated")

	second, err := BuildPresetCapabilityReport(config, request)
	require.NoError(t, err)
	require.NotNil(t, second)
	assert.NotContains(t, second.ToolNames, "mutated")
}

func TestBuildPresetCapabilityReportCacheInvalidatesOnConfigChange(t *testing.T) {
	clearPresetCapabilityCache()
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "probe"}}}
	enabled := true
	first, err := BuildPresetCapabilityReport(&dto.SillyTavernPresetConfig{
		Preset:         json.RawMessage(`{"prompts":[{"identifier":"main","name":"Main","role":"system","content":"hello"}],"prompt_order":[{"character_id":100001,"order":[{"identifier":"main","enabled":true}]}]}`),
		EntryOverrides: map[string]bool{"main": enabled},
	}, request)
	require.NoError(t, err)
	require.NotNil(t, first)

	second, err := BuildPresetCapabilityReport(&dto.SillyTavernPresetConfig{
		Preset:         json.RawMessage(`{"prompts":[{"identifier":"main","name":"Changed","role":"system","content":"hello"}],"prompt_order":[{"character_id":100001,"order":[{"identifier":"main","enabled":true}]}]}`),
		EntryOverrides: map[string]bool{"main": enabled},
	}, request)
	require.NoError(t, err)
	require.NotNil(t, second)
	assert.Equal(t, "Changed", second.Entries[0].Name)
}

func TestClassifyPresetCapabilityNoticesUsesStableCodes(t *testing.T) {
	notices := classifyPresetCapabilityNotices([]string{
		"Browser scripts are not executed",
		"worldbook marker is not available",
		"embedded regex cannot be compiled",
		"embedded regex cannot be compiled",
	})

	require.Len(t, notices, 3)
	assert.Equal(t, "browser_scripts_unavailable", notices[0].Code)
	assert.Equal(t, "worldbook_slot_unavailable", notices[1].Code)
	assert.Equal(t, "receive_regex_compatibility", notices[2].Code)
	assert.Equal(t, "embedded regex cannot be compiled", notices[2].Detail)
}

func TestCapabilityModelScopeDoesNotClaimUnexecutedScripts(t *testing.T) {
	config := &dto.SillyTavernPresetConfig{
		Models: []string{"allowed"},
		Preset: json.RawMessage(`{"prompts":[{"identifier":"main","content":"hello"}],"prompt_order":[{"order":[{"identifier":"main","enabled":true}]}]}`),
	}
	report, err := BuildPresetCapabilityReport(config, &dto.GeneralOpenAIRequest{Model: "other"})
	require.NoError(t, err)
	assert.Equal(t, "skipped_model", report.ProbeStatus)
	assert.Nil(t, report.RequestProbe)
	assert.Empty(t, report.Capabilities)
	assert.Equal(t, "not_probed", report.Entries[0].Status)
	report, err = BuildPresetCapabilityReport(config, nil)
	require.NoError(t, err)
	assert.Equal(t, "allowed", report.Model)
	assert.Equal(t, "completed", report.ProbeStatus)
}

func TestAdaptationScopeReportDoesNotRunScriptsOrClaimModelCompatibility(t *testing.T) {
	config := protocolScriptPresetConfig(t, map[string]any{
		"FinalRequest": map[string]any{"enabled": true, "code": `throw new Error("scope check must not execute scripts")`},
	})
	config.ToolProtocol = nil
	config.ReplyAdapter = &dto.ReplyAdapter{Version: 2, Containers: []dto.ReplyContainer{{Name: "reply", ArgumentPointer: new("/content"), OutputKind: "text"}}}
	report, err := InspectAdaptationScope("plain_chat_only", "m", config, nil, nil)
	require.NoError(t, err)
	require.Len(t, report.Scenarios, 7)
	for _, scenario := range report.Scenarios {
		if scenario.Kind == "text" || scenario.Kind == "stream" {
			assert.Equal(t, "adapted_unverified", scenario.Status)
		} else {
			assert.Equal(t, "native", scenario.Status)
		}
	}
	strict, err := InspectAdaptationScope("all_supported", "m", config, nil, nil)
	require.NoError(t, err)
	assert.NotEqual(t, report.Fingerprint, strict.Fingerprint)
	for _, scenario := range strict.Scenarios {
		if scenario.Kind == "other_protocol" || scenario.Kind == "json" || scenario.Kind == "schema" {
			assert.Equal(t, "conflict", scenario.Status, scenario.Kind)
		} else {
			assert.Equal(t, "adapted_unverified", scenario.Status, scenario.Kind)
		}
	}
	assert.True(t, strict.Buffered)
	config.ReplyAdapter.StructuredOutput = true
	converted, err := InspectAdaptationScope("all_supported", "m", config, nil, nil)
	require.NoError(t, err)
	for _, scenario := range converted.Scenarios {
		if scenario.Kind == "json" || scenario.Kind == "schema" {
			assert.Equal(t, "adapted_unverified", scenario.Status, scenario.Kind)
		}
	}
}

func TestCandidateFailureChoicesRejectImpossibleContinueWithoutChangingLiveConfiguration(t *testing.T) {
	config := protocolScriptPresetConfig(t, nil)
	config.ToolProtocol = nil
	config.ReplyAdapter = &dto.ReplyAdapter{Version: 2, Containers: []dto.ReplyContainer{{Name: "reply", Formatter: true, OutputKind: "text"}}}
	config.FailurePolicy = &dto.SillyTavernFailurePolicy{Preset: "request_passthrough", Script: "request_passthrough"}
	report := &AdaptationScopeReport{FailurePlan: effectiveAdaptationFailurePlan(config, nil, nil, "m")}
	require.ErrorContains(t, ValidateAdaptationFailureChoices(report, config), "selected fallback")
	require.Equal(t, "request_passthrough", config.FailurePolicy.Preset, "checking must not mutate the live config")
	config.FailurePolicy.Preset, config.FailurePolicy.Script = "fail", "fail"
	report.FailurePlan = effectiveAdaptationFailurePlan(config, nil, nil, "m")
	require.NoError(t, ValidateAdaptationFailureChoices(report, config))
}
