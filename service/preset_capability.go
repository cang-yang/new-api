package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
)

type PresetCapabilityEntry struct {
	Identifier string `json:"identifier"`
	Name       string `json:"name,omitempty"`
	Role       string `json:"role,omitempty"`
	Kind       string `json:"kind"`
	Status     string `json:"status"`
	Detail     string `json:"detail,omitempty"`
}

type PresetCapabilityNotice struct {
	Code     string `json:"code"`
	Severity string `json:"severity"`
	Detail   string `json:"detail,omitempty"`
}

type PresetCapabilityReport struct {
	SampleResult        string                   `json:"sample_result,omitempty"`
	SampleContext       bool                     `json:"sample_context,omitempty"`
	RequestProbe        map[string]any           `json:"request_probe,omitempty"`
	ReplyProbe          string                   `json:"reply_probe,omitempty"`
	ScriptDiagnostics   []presetTavernDiagnostic `json:"script_diagnostics,omitempty"`
	HistoryProbe        *HistoryIntegrity        `json:"history_probe,omitempty"`
	HistoryProbeFailure FailureStage             `json:"history_probe_failure,omitempty"`
	Name                string                   `json:"name"`
	Mode                string                   `json:"mode"`
	Model               string                   `json:"model"`
	HasScriptRuntime    bool                     `json:"has_script_runtime"`
	ScriptRuntime       string                   `json:"script_runtime,omitempty"`
	ToolNames           []string                 `json:"tool_names"`
	Capabilities        []string                 `json:"capabilities"`
	Warnings            []string                 `json:"warnings"`
	Notices             []PresetCapabilityNotice `json:"notices"`
	Entries             []PresetCapabilityEntry  `json:"entries"`
	ProbeStatus         string                   `json:"probe_status"`
	ReplySourceIssue    string                   `json:"reply_source_issue,omitempty"`
	ReplySources        []dto.ReplyContainer     `json:"reply_sources,omitempty"`
	HistoryTools        []string                 `json:"history_tools,omitempty"`
}

// The editor may identify a configured script, but a dynamic import path
// can contain request data. Never return the module or exception to this UI.
func PresetEditorScriptFailure(err error) []presetTavernDiagnostic {
	var d presetTavernDiagnostic
	if !errors.As(err, &d) {
		return nil
	}
	d.Module = ""
	return []presetTavernDiagnostic{d}
}

// The management UI can exercise real compilation separately from source
// discovery. A discovery probe must never bless its own unapproved tool.
func (report *PresetCapabilityReport) CheckHistory(config *dto.SillyTavernPresetConfig) {
	report.CheckHistoryContext(context.Background(), config)
}

// Only local capability checks supply sample identities and empty marker slots.
// Real compilations must still receive explicit context from the client.
func presetInspectionContext(config *dto.SillyTavernPresetConfig, preset *dto.SillyTavernPreset, sample *dto.GeneralOpenAIRequest) SillyTavernContext {
	if config.ContextMode != "exact" {
		return SillyTavernContext{}
	}
	c := SillyTavernContext{
		User: config.User, Char: config.Char, Markers: map[string]string{},
		ChatHistory: sample.Messages, DialogueExamples: [][]dto.Message{},
	}
	if c.User == "" {
		c.User = "Sample user"
	}
	if c.Char == "" {
		c.Char = "Sample assistant"
	}
	for _, p := range preset.Prompts {
		if p.Marker {
			c.Markers[p.Identifier] = ""
		}
	}
	return c
}

func (report *PresetCapabilityReport) CheckHistoryContext(ctx context.Context, config *dto.SillyTavernPresetConfig) {
	report.SampleResult = ""
	defer func() {
		if config == nil || report.ProbeStatus != "completed" || ctx.Err() != nil {
			return
		}
		report.SampleResult = "ready"
		switch {
		case report.ReplySourceIssue != "" || report.HistoryProbeFailure != "":
			report.SampleResult = "blocked"
		case report.ReplyProbe == "failed" || report.ReplyProbe == "empty":
			// A sample is not an upstream response. Explicit preservation permits
			// saving with a warning, not a guarantee that delivery is possible.
			report.SampleResult = "blocked"
			if AdaptationFailureMode(config, FailureStageOutputProcessing) == FailurePreserve {
				report.SampleResult = "warning"
			}
		case report.ReplyProbe == "limited" || len(report.ScriptDiagnostics) > 0:
			report.SampleResult = "warning"
		}
	}()
	report.HistoryProbe, report.HistoryProbeFailure, report.ReplyProbe, report.ScriptDiagnostics = nil, "", "", nil
	report.RequestProbe = nil
	if config == nil || report.ProbeStatus != "completed" || report.ReplySourceIssue != "" {
		return
	}
	sample := &dto.GeneralOpenAIRequest{Model: report.Model, Messages: []dto.Message{
		{Role: "user", Content: "Name the first item."},
		{Role: "assistant", Content: strings.Repeat("Sample text. ", 18) + "First item: A."},
		{Role: "user", Content: "And the second item?"},
		{Role: "assistant", Content: "Second item: B."},
		{Role: "user", Content: "List both items."},
	}}
	var probeContext SillyTavernContext
	if config.ContextMode == "exact" {
		preset, err := config.ParseAndValidate()
		if err != nil || preset == nil {
			report.HistoryProbeFailure = FailureStagePreflight
			return
		}
		probeContext = presetInspectionContext(config, preset, sample)
	}
	probeContext.RequestContext = ctx
	got, err := CompileChatAdaptation(NewAdaptationProfile(config, nil, nil, nil), sample, probeContext, false)
	if err != nil {
		report.HistoryProbeFailure = AdaptationErrorStage(err)
		report.ScriptDiagnostics = PresetEditorScriptFailure(err)
		return
	}
	report.HistoryProbe = got.Trace.History
	report.HistoryProbeFailure = got.Trace.CancelledAt
	response := got.Trace.ScriptResponse
	if !got.Cancelled {
		report.RequestProbe = response.requestEffect()
	}
	if response == nil {
		return
	}
	var requestIssues []presetTavernDiagnostic
	if response.tavern != nil {
		defer response.tavern.Close()
		requestIssues = response.tavern.diagnostics
		response.tavern.diagnostics = nil
		response.tavern.replyListenerRan = false
	}
	spreset := response.settings != nil && response.settings.OutputPreprocessing.Enabled
	if got.Cancelled || (!spreset && response.tavern == nil) {
		return
	}
	// Only exercise text hooks on the same isolated realm, not tool selection,
	// provider transport, client validation, or the configured recovery policy.
	const reply = "Sample reply: A and B."
	output, err := response.processText(reply, time.Now().Add(time.Second))
	// Prioritize a terminal error, then caught reply issues. A noisy import
	// must not exhaust the diagnostics budget before the reply is exercised.
	report.ScriptDiagnostics = PresetEditorScriptFailure(err)
	if response.tavern != nil {
		for _, issues := range [][]presetTavernDiagnostic{response.tavern.diagnostics, requestIssues} {
			for _, issue := range issues {
				if len(report.ScriptDiagnostics) == 16 {
					break
				}
				if !slices.Contains(report.ScriptDiagnostics, issue) {
					report.ScriptDiagnostics = append(report.ScriptDiagnostics, issue)
				}
			}
		}
	}
	switch {
	case err != nil:
		report.ReplyProbe = "failed"
	case strings.TrimSpace(output) == "":
		report.ReplyProbe = "empty"
	case !spreset && !response.tavern.replyListenerRan:
		report.ReplyProbe = "no_listener"
	case response.tavern != nil && len(response.tavern.diagnostics) > 0:
		report.ReplyProbe = "limited"
	case output != reply:
		report.ReplyProbe = "changed"
	default:
		report.ReplyProbe = "unchanged"
	}
}

type AdaptationScenario struct {
	Kind   string `json:"kind"`
	Status string `json:"status"`
	Reason string `json:"reason"`
}

type AdaptationScopeReport struct {
	Fingerprint string                      `json:"fingerprint"`
	Model       string                      `json:"model"`
	Scenarios   []AdaptationScenario        `json:"scenarios"`
	Buffered    bool                        `json:"buffered"`
	FailurePlan []AdaptationFailureDecision `json:"failure_plan"`
}

type AdaptationFailureDecision struct {
	Stage      FailureStage `json:"stage"`
	Configured FailureMode  `json:"configured"`
	Effective  FailureMode  `json:"effective"`
	Reason     string       `json:"reason,omitempty"`
}

// Uses the same policy resolution and cancellation guard as the relay. This
// reports constraints without executing scripts or claiming model verification.
func effectiveAdaptationFailurePlan(preset *dto.SillyTavernPresetConfig, worldbook *dto.WorldbookConfig, filter *dto.ResponseTextFilter, model string) []AdaptationFailureDecision {
	profile := NewAdaptationProfile(preset, worldbook, filter, filter)
	configured := profile.FailurePolicy()
	resolved := responseFailurePolicy(preset, filter, model, false)
	var result []AdaptationFailureDecision
	for _, stage := range []FailureStage{FailureStageWorldbook, FailureStagePreset, FailureStageScript, FailureStageResponseRestore, FailureStageOutputProcessing, FailureStageRegex, FailureStageResponseValidation} {
		decision := AdaptationFailureDecision{Stage: stage, Configured: configured.Mode(stage), Effective: resolved.Mode(stage)}
		if stage == FailureStageWorldbook && worldbookHasRequiredContent(worldbook) {
			decision.Effective, decision.Reason = FailureFail, "required_cleanup"
		}
		if (stage == FailureStagePreset || stage == FailureStageScript) &&
			decision.Effective == FailureRequestPassthrough && !profile.CanCancelBeforeProvider(model) {
			decision.Effective, decision.Reason = FailureFail, "required_reply_pipeline"
		}
		if stage == FailureStageRegex {
			writer := &ResponseTextFilterWriter{policy: resolved, hasFilter: filter != nil}
			if filter != nil {
				writer.config = *filter
			}
			if writer.mandatoryRegex() {
				decision.Effective, decision.Reason = FailureFail, "required_cleanup"
			}
		}
		if decision.Effective == FailurePreserve || decision.Effective == FailureSafeRaw {
			decision.Reason = "validated_checkpoint"
		}
		result = append(result, decision)
	}
	return result
}

// Candidate-only validation. Existing live configurations retain their runtime
// semantics, but a newly activated version must not promise a fallback that the
// runtime will override. Unspecified policies use the existing safe defaults.
func ValidateAdaptationFailureChoices(report *AdaptationScopeReport, preset *dto.SillyTavernPresetConfig) error {
	if report == nil || preset == nil || preset.FailurePolicy == nil {
		return nil
	}
	if len(preset.Models) > 0 && !slices.Contains(preset.Models, report.Model) {
		return nil
	}
	policy := preset.FailurePolicy
	explicit := map[FailureStage]string{
		FailureStageWorldbook: policy.Worldbook, FailureStagePreset: policy.Preset,
		FailureStageScript: policy.Script, FailureStageOutputProcessing: policy.OutputProcessing,
		FailureStageRegex: policy.Regex, FailureStageResponseRestore: policy.ResponseRestore,
		FailureStageResponseValidation: policy.ResponseValidation,
	}
	for _, decision := range report.FailurePlan {
		if choice := explicit[decision.Stage]; choice != "" && FailureMode(choice) != decision.Effective {
			return common.NewMessage("The selected fallback cannot be used for {{stage}} because required processing must complete. Change that stage's failure handling before activating.", map[string]any{"stage": string(decision.Stage)})
		}
	}
	return nil
}

// InspectAdaptationScope uses the relay's protocol classifier, not a model or
// script probe. "adapted_unverified" deliberately does not certify model output.
func InspectAdaptationScope(scope, model string, preset *dto.SillyTavernPresetConfig, worldbook *dto.WorldbookConfig, filter *dto.ResponseTextFilter) (*AdaptationScopeReport, error) {
	if scope != "" && scope != "plain_chat_only" && scope != "all_supported" {
		return nil, fmt.Errorf("invalid adaptation scope")
	}
	if preset != nil {
		if _, err := preset.ParseAndValidate(); err != nil {
			return nil, err
		}
	}
	if err := worldbook.Validate(); err != nil {
		return nil, err
	}
	if err := filter.Validate(); err != nil {
		return nil, err
	}
	profile := NewAdaptationProfile(preset, worldbook, filter, filter)
	fingerprint, err := AdaptationProfileFingerprint(profile)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256([]byte(scope + "\000" + model + "\000" + fingerprint))
	report := &AdaptationScopeReport{Model: model, Fingerprint: hex.EncodeToString(sum[:])}
	activePreset := profile.ActivePreset(model)
	filter = activeFilter(filter, model)
	report.FailurePlan = effectiveAdaptationFailurePlan(activePreset, worldbook, filter, model)
	internal := activePreset != nil && (activePreset.ToolText != nil && activePreset.ToolText.Enabled ||
		activePreset.ReplyAdapter != nil && len(activePreset.ReplyAdapter.Containers) > 0)
	if activePreset != nil && activePreset.ScriptRuntime == "spreset-v1" {
		settings, err := parseSPresetSettings(activePreset)
		if err != nil {
			return nil, err
		}
		internal = internal || settings != nil && settings.OutputPreprocessing.ConsumeToolCalls && settings.OutputPreprocessing.ToolCallFormatter.Enabled && len(settings.ToolBindings) > 0
	}
	receiveRules, err := compileChannelTextRegex(filter, model, "receive")
	if err != nil {
		return nil, err
	}
	embedded, warnings := compileEffectivePresetTextRegex(activePreset, filter, model, false)
	tool := dto.ToolCallRequest{Type: "function", Function: dto.FunctionRequest{Name: "example", Parameters: []byte(`{"type":"object"}`)}}
	for _, kind := range []string{"text", "tools", "tool_history", "json", "schema", "stream", "other_protocol"} {
		request := &dto.GeneralOpenAIRequest{Model: model, Messages: []dto.Message{{Role: "user", Content: "Example"}}}
		switch kind {
		case "tools":
			request.Tools = []dto.ToolCallRequest{tool}
			request.ToolChoice = "auto"
		case "tool_history":
			request.Messages = append(request.Messages,
				dto.Message{Role: "assistant", ToolCalls: []byte(`[{"id":"example_call","type":"function","function":{"name":"example","arguments":"{}"}}]`)},
				dto.Message{Role: "tool", ToolCallId: "example_call", Content: "Example result"})
		case "json":
			request.ResponseFormat = &dto.ResponseFormat{Type: "json_object"}
		case "schema":
			request.ResponseFormat = &dto.ResponseFormat{Type: "json_schema"}
		case "stream":
			request.Stream = common.GetPointer(true)
		}
		var input dto.Request = request
		if kind == "other_protocol" {
			input = nil
		}
		applies, reason := AdaptationApplies(scope, input)
		scenario := AdaptationScenario{Kind: kind, Status: "native", Reason: reason}
		active := activePreset != nil || worldbook != nil && worldbook.Enabled || filter != nil && (len(filter.Models) == 0 || slices.Contains(filter.Models, model))
		if applies && active {
			scenario.Status, scenario.Reason = "adapted_unverified", "model_output_not_checked"
			convertedFormat := presetSupportsClientDelivery(activePreset) && activePreset.ReplyAdapter.StructuredOutput
			switch {
			case kind == "other_protocol":
				scenario.Status, scenario.Reason = "conflict", "chat_completions_only"
			case kind == "schema" && (!convertedFormat && internal || filter != nil && len(filter.JSONTextPointers) > 0):
				scenario.Status, scenario.Reason = "conflict", "schema_transformation"
			case !convertedFormat && kind == "json" && internal:
				scenario.Status, scenario.Reason = "conflict", "text_transport_with_json"
			}
			if kind == "stream" {
				report.Buffered = activePreset != nil && activePreset.ScriptRuntime != "" ||
					internal || len(receiveRules) > 0 || len(embedded) > 0 || len(warnings) > 0 ||
					filter != nil && filter.Mode != "rules" && (len(filter.Models) == 0 || slices.Contains(filter.Models, model))
			}
		}
		report.Scenarios = append(report.Scenarios, scenario)
	}
	return report, nil
}

const (
	presetCapabilityCacheLimit = 64
	presetCapabilityCacheTTL   = 10 * time.Minute
)

type presetCapabilityCacheEntry struct {
	expiresAt time.Time
	report    *PresetCapabilityReport
}

type presetCapabilityCacheStore struct {
	sync.Mutex
	entries map[string]presetCapabilityCacheEntry
	order   []string
}

var presetCapabilityCache = presetCapabilityCacheStore{
	entries: make(map[string]presetCapabilityCacheEntry),
}

// BuildPresetCapabilityReport parses the preset and runs one bounded probe so
// the UI can show static prompts plus tools that the server-side script
// actually observed for the supplied request shape.
func BuildPresetCapabilityReport(config *dto.SillyTavernPresetConfig, request *dto.GeneralOpenAIRequest) (*PresetCapabilityReport, error) {
	if config == nil {
		return buildPresetCapabilityReport(config, request)
	}
	key, err := presetCapabilityCacheKey(config, request)
	if err != nil {
		return nil, err
	}
	if report, ok := presetCapabilityCache.get(key); ok {
		return clonePresetCapabilityReport(report)
	}
	report, err := buildPresetCapabilityReport(config, request)
	if err != nil {
		return nil, err
	}
	presetCapabilityCache.put(key, report)
	return clonePresetCapabilityReport(report)
}

// ValidatePresetChange runs only outside write transactions. It never changes
// a saved configuration or uses a capability report supplied by the caller.
func ValidatePresetChange(ctx context.Context, config, previous *dto.SillyTavernPresetConfig) error {
	if config == nil || config.ScriptRuntime == "" {
		return nil
	}
	if previous != nil {
		// The channel form fills omitted defaults on unrelated edits.
		normalized := func(c dto.SillyTavernPresetConfig) dto.SillyTavernPresetConfig {
			if c.ParameterPolicy == "" {
				c.ParameterPolicy = "preset"
			}
			if c.PostProcessing == "" {
				c.PostProcessing = "none"
			}
			if c.ContextMode == "" {
				c.ContextMode = "compatibility"
			}
			if c.ReferenceSource == "" {
				c.ReferenceSource = "newapi"
			}
			return c
		}
		if samePresetValue(normalized(*config), normalized(*previous)) {
			return nil
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	report, err := BuildPresetCapabilityReport(config, nil)
	if err != nil {
		if len(PresetEditorScriptFailure(err)) > 0 {
			return common.NewMessage("Preset check did not finish successfully.")
		}
		return err
	}
	if report.ReplySourceIssue != "" {
		return report.validateConfiguredSources(config)
	}
	report.CheckHistoryContext(ctx, config)
	if err := ctx.Err(); err != nil {
		return err
	}
	switch report.SampleResult {
	case "ready", "warning":
		return nil
	case "blocked":
		if report.HistoryProbeFailure != "" {
			return common.NewMessage("Multi-turn check failed")
		}
		if report.ReplyProbe == "empty" {
			return common.NewMessage("The script returned an empty sample reply.")
		}
		return common.NewMessage("The reply script failed on the sample.")
	default:
		return common.NewMessage("Preset check incomplete. Retry before saving.")
	}
}

// ValidatePresetReplySources runs the existing bounded, cached discovery before
// a management write. It must not be called while holding a database write lock.
// Runtime compilation still validates request-dependent tools independently.
func ValidatePresetReplySources(config *dto.SillyTavernPresetConfig) error {
	if config == nil || config.ScriptRuntime == "" || config.ReplyAdapter == nil || len(config.ReplyAdapter.Containers) == 0 {
		return nil
	}
	report, err := BuildPresetCapabilityReport(config, nil)
	if err != nil {
		return err
	}
	return report.validateConfiguredSources(config)
}

func (report *PresetCapabilityReport) validateConfiguredSources(config *dto.SillyTavernPresetConfig) error {
	if config.ScriptRuntime == "" || config.ReplyAdapter == nil {
		return nil
	}
	current := make([]string, 0, len(report.ToolNames))
	for _, name := range report.ToolNames {
		if !slices.Contains(report.HistoryTools, name) {
			current = append(current, name)
		}
	}
	sources := make(map[string]dto.ReplyContainer, len(report.ReplySources))
	for _, source := range report.ReplySources {
		sources[source.Name] = source
	}
	return validatePresetReplySources(config.ReplyAdapter.Containers, current, sources)
}

func buildPresetCapabilityReport(config *dto.SillyTavernPresetConfig, request *dto.GeneralOpenAIRequest) (*PresetCapabilityReport, error) {
	if config == nil {
		return &PresetCapabilityReport{
			Name:         "No preset",
			Capabilities: []string{"passthrough"},
			ToolNames:    []string{},
			Warnings:     []string{},
			Notices:      []PresetCapabilityNotice{},
			Entries:      []PresetCapabilityEntry{},
		}, nil
	}
	preset, err := config.ParseAndValidate()
	if err != nil {
		return nil, err
	}
	if preset == nil {
		return nil, fmt.Errorf("preset is empty")
	}
	if request == nil {
		model := "capability-probe"
		if len(config.Models) > 0 {
			model = config.Models[0]
		}
		request = &dto.GeneralOpenAIRequest{
			Model:    model,
			Messages: []dto.Message{{Role: "user", Content: "capability probe"}},
		}
	}
	probe, err := common.DeepCopy(request)
	if err != nil {
		return nil, err
	}
	// Discover the candidate's actual sources without validating old approvals.
	// Live compilation still checks the pinned fingerprint and delivery contract.
	probeContext := presetInspectionContext(config, preset, probe)
	probeContext.discoverSources = true
	compiled, trace, err := CompileSillyTavernPreset(config, probe, probeContext)
	if err != nil {
		return nil, err
	}
	if trace.ScriptResponse != nil && trace.ScriptResponse.tavern != nil {
		trace.ScriptResponse.tavern.Close()
	}
	report := &PresetCapabilityReport{
		SampleContext:    trace.Mode == "exact",
		Name:             preset.Name,
		Mode:             trace.Mode,
		Model:            probe.Model,
		HasScriptRuntime: config.ScriptRuntime != "",
		ScriptRuntime:    config.ScriptRuntime,
		ToolNames:        []string{},
		Capabilities:     []string{},
		Warnings:         append([]string(nil), trace.Warnings...),
		Notices:          classifyPresetCapabilityNotices(trace.Warnings),
		Entries:          []PresetCapabilityEntry{},
		ProbeStatus:      "completed",
	}
	if report.Name == "" {
		report.Name = "SillyTavern preset"
	}
	applicable := len(config.Models) == 0 || slices.Contains(config.Models, probe.Model)
	if !applicable {
		report.ProbeStatus = "skipped_model"
		report.Warnings = append(report.Warnings, "Sample model is outside the preset model scope; scripts were not run")
		report.Notices = append(report.Notices, PresetCapabilityNotice{Code: "model_scope_skipped", Severity: "warning"})
	} else {
		report.Capabilities = append(report.Capabilities, "prompt assembly")
	}
	if applicable && report.HasScriptRuntime {
		report.Capabilities = append(report.Capabilities, "script runtime")
	}
	if applicable && config.ToolText != nil && config.ToolText.Enabled {
		report.Capabilities = append(report.Capabilities, "tool text transport")
	}
	if applicable && config.ReplyAdapter != nil && len(config.ReplyAdapter.Containers) > 0 {
		report.Capabilities = append(report.Capabilities, "reply transport")
	}
	if trace.ScriptResponse != nil {
		response := trace.ScriptResponse
		report.RequestProbe = response.requestEffect()
		if response.tavern != nil {
			report.ScriptDiagnostics = slices.Clone(response.tavern.diagnostics)
		}
		for name := range response.historyTools {
			report.HistoryTools = append(report.HistoryTools, name)
		}
		sort.Strings(report.HistoryTools)
		for _, name := range orderedOwnedToolNames(compiled, response.ownedTools) {
			if source, ok := response.replySources[name]; ok && !response.historyTools[name] {
				report.ReplySources = append(report.ReplySources, source)
			}
		}
		for name := range trace.ScriptResponse.ownedTools {
			report.ToolNames = append(report.ToolNames, name)
		}
		if trace.ScriptResponse.settings != nil {
			if trace.ScriptResponse.settings.OutputPreprocessing.Enabled {
				report.Capabilities = append(report.Capabilities, "output preprocessing")
			}
			if trace.ScriptResponse.settings.OutputPreprocessing.ToolCallFormatter.Enabled {
				report.Capabilities = append(report.Capabilities, "tool call formatter")
			}
		}
	}
	sort.Strings(report.ToolNames)
	report.ToolNames = slices.Compact(report.ToolNames)
	report.Capabilities = slices.Compact(report.Capabilities)

	order := preset.PromptOrder[0].Order
	for _, candidate := range preset.PromptOrder {
		if candidate.CharacterID == 100001 {
			order = candidate.Order
			break
		}
	}
	enabled := make(map[string]bool, len(order))
	for _, entry := range order {
		enabled[entry.Identifier] = entry.Enabled
	}
	for identifier, value := range config.EntryOverrides {
		enabled[identifier] = value
	}
	byID := make(map[string]dto.SillyTavernPrompt, len(preset.Prompts))
	for _, prompt := range preset.Prompts {
		byID[prompt.Identifier] = prompt
	}
	for _, entry := range order {
		prompt, ok := byID[entry.Identifier]
		if !ok {
			report.Entries = append(report.Entries, PresetCapabilityEntry{
				Identifier: entry.Identifier,
				Status:     "missing",
				Kind:       "prompt",
				Detail:     "prompt_order references a missing prompt",
			})
			continue
		}
		status := "disabled"
		if enabled[prompt.Identifier] {
			status = "enabled"
			if !applicable {
				status = "not_probed"
			}
		}
		kind := "prompt"
		detail := ""
		if prompt.Marker {
			kind = "marker"
			detail = "preset slot marker"
		}
		report.Entries = append(report.Entries, PresetCapabilityEntry{
			Identifier: prompt.Identifier,
			Name:       prompt.Name,
			Role:       prompt.Role,
			Kind:       kind,
			Status:     status,
			Detail:     detail,
		})
	}
	if applicable {
		if err := report.validateConfiguredSources(config); err != nil {
			report.ReplySourceIssue = err.Error()
		}
	}
	return report, nil
}

func classifyPresetCapabilityNotices(warnings []string) []PresetCapabilityNotice {
	notices := make([]PresetCapabilityNotice, 0, len(warnings))
	seen := map[string]bool{}
	for _, warning := range warnings {
		code := "preset_warning"
		severity := "warning"
		switch {
		case strings.Contains(warning, "SPreset data hooks run"), strings.Contains(warning, "Tavern data scripts use request-local"):
			code, severity = "request_local_scripts", "info"
		case strings.Contains(warning, "SPreset feature LogUpload"):
			code, severity = "log_upload_skipped", "info"
		case strings.Contains(warning, "Browser scripts"):
			code = "browser_scripts_unavailable"
		case strings.Contains(warning, "unsupported macro"), strings.Contains(warning, "not mapped"):
			code = "unsupported_macro_or_parameter"
		case strings.Contains(warning, "exact SillyTavern mode"):
			code = "exact_mode_unresolved"
		case strings.Contains(warning, "worldbook"), strings.Contains(warning, "worldInfo"):
			code = "worldbook_slot_unavailable"
		case strings.Contains(warning, "chatHistory"):
			code = "chat_history_slot_missing"
		case strings.Contains(warning, "incoming system"):
			code = "incoming_system_history"
		case strings.Contains(warning, "not applicable"):
			code = "prompt_not_applicable"
		case strings.Contains(warning, "regex"):
			code = "receive_regex_compatibility"
		}
		key := code + "\x00" + warning
		if seen[key] {
			continue
		}
		seen[key] = true
		notices = append(notices, PresetCapabilityNotice{
			Code:     code,
			Severity: severity,
			Detail:   warning,
		})
	}
	return notices
}

func presetCapabilityCacheKey(config *dto.SillyTavernPresetConfig, request *dto.GeneralOpenAIRequest) (string, error) {
	payload, err := common.Marshal(struct {
		Config  *dto.SillyTavernPresetConfig
		Request *dto.GeneralOpenAIRequest
	}{Config: config, Request: request})
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:]), nil
}

func clonePresetCapabilityReport(report *PresetCapabilityReport) (*PresetCapabilityReport, error) {
	if report == nil {
		return nil, nil
	}
	copy, err := common.DeepCopy(report)
	if err != nil {
		return nil, err
	}
	return copy, nil
}

func (c *presetCapabilityCacheStore) get(key string) (*PresetCapabilityReport, bool) {
	c.Lock()
	defer c.Unlock()
	entry, ok := c.entries[key]
	if !ok {
		return nil, false
	}
	if time.Now().After(entry.expiresAt) {
		delete(c.entries, key)
		return nil, false
	}
	return entry.report, true
}

func (c *presetCapabilityCacheStore) put(key string, report *PresetCapabilityReport) {
	if report == nil {
		return
	}
	c.Lock()
	defer c.Unlock()
	if _, exists := c.entries[key]; !exists {
		c.order = append(c.order, key)
	}
	c.entries[key] = presetCapabilityCacheEntry{
		expiresAt: time.Now().Add(presetCapabilityCacheTTL),
		report:    report,
	}
	for len(c.order) > presetCapabilityCacheLimit {
		oldest := c.order[0]
		c.order = c.order[1:]
		delete(c.entries, oldest)
	}
}

func clearPresetCapabilityCache() {
	presetCapabilityCache.Lock()
	defer presetCapabilityCache.Unlock()
	presetCapabilityCache.entries = make(map[string]presetCapabilityCacheEntry)
	presetCapabilityCache.order = nil
}
