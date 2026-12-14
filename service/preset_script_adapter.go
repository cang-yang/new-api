package service

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/gin-gonic/gin"
)

type presetScriptHook struct {
	Enabled bool   `json:"enabled"`
	Script  string `json:"script"`
}

// A preset may choose its reply transport, but not replace client business
// controls. Keep this authority on the host, outside the script's JSON data.
type presetScriptToolSelection struct {
	ClientTools  bool
	ClientChoice any
	ReplySources map[string]dto.ReplyContainer
}

// SPreset is an adapter for a plugin configuration contract, not a preset name.
// Browser script bodies are retained in the original JSON and never evaluated.
type spresetSettings struct {
	ChatSquash             presetChatSquash `json:"ChatSquash"`
	FinalRequestProcessing presetScriptHook `json:"FinalRequestProcessing"`
	OutputPreprocessing    struct {
		presetScriptHook
		ConsumeToolCalls  bool             `json:"consumeToolCalls"`
		ToolCallFormatter presetScriptHook `json:"toolCallFormatter"`
	} `json:"OutputPreprocessing"`
	ToolBindings map[string]struct {
		Enabled bool   `json:"enabled"`
		Code    string `json:"code"`
	} `json:"ToolBindings"`
}

// The response side receives only this request's registered tool ownership.
// It must never infer ownership from the provider's response.
type PresetScriptResponse struct {
	historyMode              string
	generationRequest        *dto.GeneralOpenAIRequest
	generationClientControls []byte
	textToClientFormat       bool
	usedDirectText           bool
	requestHookExecuted      bool
	requestMessagesChanged   bool
	stageMessagesChanged     bool
	requestOptionsChanged    bool
	requestLimited           bool
	requestInputMessages     int
	requestOutputMessages    int
	settings                 *spresetSettings
	ownedTools               map[string]bool
	fingerprint              [32]byte
	tavern                   *presetTavernSession
	protocol                 *presetProtocolPlan
	resolvedPlan             *AdaptationResolvedPlan
	dataHost                 *presetDataHost
	boundTools               map[string]bool
	historyTools             map[string]bool
	replySources             map[string]dto.ReplyContainer
}

func AttachPresetScriptResponse(c *gin.Context, trace PresetCompileTrace) {
	c.Set("preset_script_response", trace.ScriptResponse)
}

func presetScriptFingerprint(config *dto.SillyTavernPresetConfig) [32]byte {
	// Receive regex switches/model scopes may legitimately differ on a retry.
	// The controller independently checks whether outbound settings are reusable.
	// Ownership here belongs to the exact script definition and active entries.
	data, _ := common.Marshal(struct {
		Preset       json.RawMessage
		Runtime      string
		Entries      map[string]bool
		Modules      map[string]string
		Companions   map[string]string   `json:",omitempty"`
		Controls     *dto.PresetControls `json:",omitempty"`
		ToolProtocol *dto.SillyTavernToolProtocol
		ReplyAdapter *dto.ReplyAdapter
		DeliveryMode string
	}{config.Preset, config.ScriptRuntime, config.EntryOverrides, config.ScriptModules, config.CompanionScripts, config.Controls, config.ToolProtocol, config.ReplyAdapter, config.DeliveryMode})
	return sha256.Sum256(data)
}

func parseSPresetSettings(config *dto.SillyTavernPresetConfig) (*spresetSettings, error) {
	if config == nil || config.ScriptRuntime == "" {
		return nil, nil
	}
	var envelope struct {
		Extensions struct {
			SPreset *spresetSettings `json:"SPreset"`
		} `json:"extensions"`
	}
	if err := common.Unmarshal(config.Preset, &envelope); err != nil {
		return nil, fmt.Errorf("invalid preset script settings")
	}
	if envelope.Extensions.SPreset == nil {
		return nil, fmt.Errorf("spreset-v1 requires extensions.SPreset; browser scripts are not executable hooks")
	}
	return envelope.Extensions.SPreset, nil
}

func (p *PresetScriptResponse) requestEffect() map[string]any {
	if p == nil || (p.settings == nil && p.tavern == nil) {
		return nil
	}
	return map[string]any{
		"hook_ran": p.requestHookExecuted, "messages_changed": p.stageMessagesChanged,
		"options_changed": p.requestOptionsChanged, "limited": p.requestLimited,
	}
}

// Compare only the fields writable by applyPresetRequestChanges. The stage
// may include declarative ChatSquash and companion edits which cancel out.
// Keep history provenance independent of this net before/after comparison.
func preparePresetScripts(config *dto.SillyTavernPresetConfig, preset *dto.SillyTavernPreset, request *dto.GeneralOpenAIRequest, macro *presetMacroContext, clientRequest *dto.GeneralOpenAIRequest) (*PresetScriptResponse, []string, error) {
	options := func() []any {
		return []any{request.Tools, request.ToolChoice, request.ResponseFormat, request.Stop, request.ReasoningEffort}
	}
	before, messages := options(), request.Messages
	response, warnings, err := runPresetRequestHooks(config, preset, request, macro, clientRequest)
	if err != nil || response == nil {
		return response, warnings, err
	}
	after := options()
	response.requestOptionsChanged = !reflect.DeepEqual(before, after) && !samePresetValue(before, after)
	response.stageMessagesChanged = response.requestMessagesChanged
	if response.settings != nil && (response.settings.ChatSquash.Enabled || response.tavern != nil) {
		response.stageMessagesChanged = !reflect.DeepEqual(messages, request.Messages) && !samePresetValue(messages, request.Messages)
	}
	response.requestLimited = response.tavern != nil && len(response.tavern.diagnostics) > 0
	return response, warnings, nil
}

func runPresetRequestHooks(config *dto.SillyTavernPresetConfig, preset *dto.SillyTavernPreset, request *dto.GeneralOpenAIRequest, macro *presetMacroContext, clientRequest *dto.GeneralOpenAIRequest) (*PresetScriptResponse, []string, error) {
	if len(config.CompanionScripts) > 0 {
		// A companion may edit prose, not change roles, move history offsets,
		// introduce tools or take ownership of the SPreset transport.
		input := *request
		helper, warnings, err := prepareTavernScripts(config, &input, macro, clientRequest)
		if err != nil {
			return nil, nil, err
		}
		delivered := false
		defer func() {
			if !delivered {
				helper.tavern.Close()
			}
		}()
		if len(input.Messages) != len(request.Messages) {
			return nil, nil, fmt.Errorf("companion scripts must preserve message boundaries")
		}
		allowed := *request
		allowed.Messages = slices.Clone(request.Messages)
		for i, m := range input.Messages {
			original := &allowed.Messages[i]
			if original.IsStringContent() && m.IsStringContent() && !clientToolConversationMessage(*original) &&
				slices.Contains([]string{"system", "user", "assistant"}, original.Role) {
				original.SetStringContent(m.StringContent())
			}
		}
		if !samePresetValue(&allowed, &input) {
			return nil, nil, fmt.Errorf("companion scripts may edit plain message text only")
		}
		request.Messages = allowed.Messages
		response, notes, err := prepareSPreset(config, preset, request, macro, clientRequest)
		if err != nil {
			return nil, nil, err
		}
		response.tavern = helper.tavern
		response.requestMessagesChanged = response.requestMessagesChanged || helper.requestMessagesChanged
		response.requestHookExecuted = response.requestHookExecuted || helper.requestHookExecuted
		delivered = true
		return response, append(warnings, notes...), nil
	}
	if config.ScriptRuntime == "tavern-v1" {
		clientTools := append([]dto.ToolCallRequest(nil), request.Tools...)
		response, warnings, err := prepareTavernScripts(config, request, macro, clientRequest)
		if err != nil {
			return nil, nil, err
		}
		response.ownedTools = map[string]bool{}
		if err := validatePresetScriptTools(request.Tools, clientTools, response.ownedTools); err != nil {
			response.tavern.Close()
			return nil, nil, err
		}
		return response, warnings, nil
	}
	return prepareSPreset(config, preset, request, macro, clientRequest)
}

func prepareSPreset(config *dto.SillyTavernPresetConfig, preset *dto.SillyTavernPreset, request *dto.GeneralOpenAIRequest, macro *presetMacroContext, clientRequest *dto.GeneralOpenAIRequest) (*PresetScriptResponse, []string, error) {
	settings, err := parseSPresetSettings(config)
	if err != nil || settings == nil {
		return nil, nil, err
	}
	host, err := newPresetDataHost(config)
	if err != nil {
		return nil, nil, err
	}
	if macro != nil {
		host.requestContext = macro.requestContext
	}
	// The compiler supplies the effective client history before preset assembly.
	// Keep an immutable view for cooperating hooks and protocol reconciliation;
	// script mutations must not also change the original client contract.
	if clientRequest == nil {
		clientRequest, err = cloneGeneralRequest(request)
		if err != nil {
			return nil, nil, err
		}
	}
	response := &PresetScriptResponse{settings: settings, ownedTools: map[string]bool{}, boundTools: map[string]bool{}, historyTools: map[string]bool{}, replySources: map[string]dto.ReplyContainer{}, dataHost: host, fingerprint: presetScriptFingerprint(config)}
	clientTools := append([]dto.ToolCallRequest(nil), request.Tools...)
	order := preset.PromptOrder[0].Order
	for _, group := range preset.PromptOrder {
		if group.CharacterID == 100001 {
			order = group.Order
			break
		}
	}
	enabled := map[string]bool{}
	for _, entry := range order {
		enabled[entry.Identifier] = entry.Enabled
	}
	for identifier, value := range config.EntryOverrides {
		enabled[identifier] = value
	}
	deadline := time.Now().Add(time.Second)
	if err := applyPresetChatSquash(settings.ChatSquash, request, macro, deadline, response); err != nil {
		return nil, nil, err
	}
	for _, prompt := range preset.Prompts {
		binding, exists := settings.ToolBindings[prompt.Identifier]
		if !exists || !binding.Enabled || !enabled[prompt.Identifier] ||
			len(prompt.InjectionTrigger) > 0 && !slices.Contains(prompt.InjectionTrigger, "normal") {
			continue
		}
		var definition dto.FunctionRequest
		if err := runWrappedPresetHook(binding.Code, "() => {\n", "\n}", nil, &definition, deadline, host); err != nil {
			return nil, nil, presetScriptHookError("ToolBindings", err)
		}
		for _, tool := range request.Tools {
			if tool.Function.Name == definition.Name {
				return nil, nil, fmt.Errorf("ToolBindings has a duplicate or conflicting tool name")
			}
		}
		request.Tools = append(request.Tools, dto.ToolCallRequest{Type: "function", Function: definition})
		response.boundTools[definition.Name] = true
		response.requestHookExecuted = true
		if settings.OutputPreprocessing.ConsumeToolCalls && settings.OutputPreprocessing.ToolCallFormatter.Enabled {
			response.replySources[definition.Name] = dto.ReplyContainer{Name: definition.Name, Formatter: true, OutputKind: "text", SourcePromptID: prompt.Identifier}
		}
	}
	// The hook receives serialized data, and applyPresetRequestChanges
	// replaces slices instead of mutating their elements. Preserve only
	// the pre-hook message slice needed for ownership and change checks.
	beforeScript := &dto.GeneralOpenAIRequest{Messages: request.Messages}
	hasReplyTransport := len(response.replySources) > 0 || config.ReplyAdapter != nil && len(config.ReplyAdapter.Containers) > 0
	if hasReplyTransport && (config.ToolText == nil || !config.ToolText.Enabled) {
		host.ToolSelection = &presetScriptToolSelection{
			ClientTools:  len(clientRequest.Tools) > 0 && !clientForbidsToolCalls(clientRequest),
			ClientChoice: clientRequest.ToolChoice,
			ReplySources: maps.Clone(response.replySources),
		}
		if config.ReplyAdapter != nil {
			for _, source := range config.ReplyAdapter.Containers {
				host.ToolSelection.ReplySources[source.Name] = source
			}
		}
	}
	if settings.FinalRequestProcessing.Enabled {
		script := settings.FinalRequestProcessing.Script
		// Only the final request hook needs the chat view. Detect the bound
		// transport and history protocol, not a channel ID or script hash.
		requestHost := *host
		hookMessages := clientRequest.Messages
		response.historyMode = detectHistoryMode(script, response.boundTools)
		if response.historyMode == registryMode && config.Controls != nil && config.Controls.Registry != nil {
			requestHost.RegistryControls, err = common.Marshal(config.Controls.Registry)
			if err != nil {
				return nil, nil, err
			}
		}
		if response.historyMode == registryMode && host.ToolSelection != nil && macro != nil {
			requestHost.HistoryEnd = isolateRegistryToolTail(request, hookMessages, macro)
		}
		requestHost.Client, err = common.Marshal(map[string]any{
			"messages": hookMessages, "tools": clientRequest.Tools, "tool_choice": clientRequest.ToolChoice,
			"functions": clientRequest.Functions, "function_call": clientRequest.FunctionCall,
			"parallel_tool_calls": clientRequest.ParallelTooCalls, "response_format": clientRequest.ResponseFormat,
			"default_output": config.DefaultOutput,
		})
		if err != nil {
			return nil, nil, err
		}
		view := hookMessages
		if requestHost.HistoryEnd > 0 {
			view = view[:requestHost.HistoryEnd]
		}
		if !slices.ContainsFunc(view, clientToolConversationMessage) {
			if slices.ContainsFunc(view, func(m dto.Message) bool { return m.Role == "assistant" }) {
				requestHost.HistoryMode = response.historyMode
			}
			if macro != nil {
				requestHost.User, requestHost.Char = macro.user, macro.char
			}
		}
		var registrySystems []int
		if response.historyMode == registryMode && macro != nil && !settings.ChatSquash.Enabled && strings.Contains(script, "isValidWiChunk") {
			registrySystems = macro.registrySystems
			if requestHost.HistoryEnd > 0 {
				// Only the prefix retained its offsets after isolating native tools.
				end, _ := slices.BinarySearch(registrySystems, macro.historyTail[0])
				registrySystems = registrySystems[:end]
			}
		}
		if err := applyPresetRequestScriptWithHost(script, request, deadline, &requestHost, registrySystems); err != nil {
			return nil, nil, err
		}
		host.Metadata, host.MetadataLimit = requestHost.Metadata, requestHost.MetadataLimit
		response.requestHookExecuted = true
	}
	response.requestInputMessages = len(beforeScript.Messages)
	var warnings []string
	if host.ToolSelection != nil {
		// A reply formatter authorizes a private transport, not ownership of
		// the client's business-tool selection or native call/result records.
		// Reconcile before ownership classification and contract validation.
		restored, err := reconcilePresetClientTools(clientRequest, request)
		if err != nil {
			return nil, nil, err
		}
		if restored {
			encoded, err := common.Marshal(request)
			if err != nil || len(encoded) > maxFilteredResponseBytes || len(request.Messages) > 4096 {
				return nil, nil, fmt.Errorf("retaining client tool conversation exceeded the request limit")
			}
			warnings = append(warnings, "Client tool controls and native conversation were retained after preset processing")
		}
	}
	response.requestOutputMessages = len(request.Messages)
	response.requestMessagesChanged = !reflect.DeepEqual(beforeScript.Messages, request.Messages) && !samePresetValue(beforeScript.Messages, request.Messages)
	if err := validatePresetScriptTools(request.Tools, clientTools, response.ownedTools); err != nil {
		return nil, nil, err
	}
	if err := classifyPresetHistoryTools(beforeScript, request, response); err != nil {
		return nil, nil, err
	}
	for name, source := range response.replySources {
		definition, _ := findToolByName(request.Tools, name)
		data, err := common.Marshal([]any{source.SourcePromptID, settings.ToolBindings[source.SourcePromptID].Code, definition, settings.OutputPreprocessing.ToolCallFormatter})
		if err != nil {
			return nil, nil, err
		}
		sum := sha256.Sum256(data)
		source.LegacySourceFingerprint = hex.EncodeToString(sum[:])
		// Approve the implementation and pinned dependencies, not the generated
		// schema: its descriptions/enums may legitimately depend on this request.
		// The configuration exporter omits empty maps. An import, a cache hit
		// and a reload after saving must identify the same implementation.
		modules, overrides, macros := config.ScriptModules, config.EntryOverrides, config.MacroValues
		if len(modules) == 0 {
			modules = nil
		}
		if len(overrides) == 0 {
			overrides = nil
		}
		if len(macros) == 0 {
			macros = nil
		}
		data, err = common.Marshal([]any{"reply-source-v2", source.SourcePromptID, source.Name,
			source.OutputKind, settings, modules, overrides, macros, config.DefaultOutput})
		if err != nil {
			return nil, nil, err
		}
		sum = sha256.Sum256(data)
		source.SourceFingerprint = hex.EncodeToString(sum[:])
		source.SourceFingerprintVersion = 2
		response.replySources[name] = source
	}
	warnings = append(warnings, "SPreset data hooks run in an isolated server runtime; browser APIs, remote scripts, tool actions and log uploads are not executed")
	// Do not pretend that other enabled plugin features are supported.
	var raw struct {
		Extensions struct {
			SPreset map[string]json.RawMessage `json:"SPreset"`
		} `json:"extensions"`
	}
	if err := common.Unmarshal(config.Preset, &raw); err != nil {
		return nil, nil, err
	}
	for key, value := range raw.Extensions.SPreset {
		if slices.Contains([]string{"ToolBindings", "FinalRequestProcessing", "OutputPreprocessing", "RegexBinding", "ChatSquash"}, key) {
			continue
		}
		var feature struct {
			Enabled bool `json:"enabled"`
		}
		_ = common.Unmarshal(value, &feature)
		if key == "ForcedPostProcessing" && feature.Enabled {
			var processing struct {
				Mode string `json:"mode"`
			}
			_ = common.Unmarshal(value, &processing)
			if processing.Mode == "" || processing.Mode == "none" {
				continue
			}
		}
		if feature.Enabled || string(value) == "true" {
			warnings = append(warnings, fmt.Sprintf("SPreset feature %s is preserved but not executed by spreset-v1", key))
		}
		if key == "MessageInjections" {
			var entries map[string]struct {
				Enabled bool `json:"enabled"`
			}
			_ = common.Unmarshal(value, &entries)
			for _, entry := range entries {
				if entry.Enabled {
					warnings = append(warnings, "SPreset MessageInjections are preserved but not executed by spreset-v1")
					break
				}
			}
		}
	}
	return response, warnings, nil
}

// reconcilePresetClientTools keeps client-owned protocol data out of the
// preset's delivery policy. It uses only this request, never stored chat state,
// inferred tool results, or a second generation that bypasses the preset.
func reconcilePresetClientTools(client, compiled *dto.GeneralOpenAIRequest) (bool, error) {
	if client == nil {
		return false, nil
	}
	changed := false
	if len(client.Tools) > 0 && !clientForbidsToolCalls(client) {
		changed = true
		compiled.ToolChoice = client.ToolChoice
		tools := make([]dto.ToolCallRequest, 0, len(compiled.Tools)+len(client.Tools))
		present := map[string]bool{}
		for _, tool := range compiled.Tools {
			original, exists := findToolByName(client.Tools, tool.Function.Name)
			if exists {
				tool = original
				if present[tool.Function.Name] {
					return false, fmt.Errorf("preset returned duplicate client tool definitions")
				}
				present[tool.Function.Name] = true
			}
			tools = append(tools, tool)
		}
		for _, tool := range client.Tools {
			if !present[tool.Function.Name] {
				tools = append(tools, tool)
			}
		}
		compiled.Tools = tools
		choice := client.ToolChoice
		if choice == nil {
			choice = "auto"
		}
		selection, err := common.Marshal(choice)
		if err != nil {
			return false, err
		}
		compiled.Messages = append(compiled.Messages, dto.Message{Role: "system", Content: "The client's business tool selection takes precedence over the preset's private reply selection. Client tool_choice: " + string(selection) + ". Required or named selection must call a client business tool, never the preset reply transport. Auto selection may call a business tool or deliver a completed answer through the preset reply transport. Do not invent business tool results."})
	}

	first := slices.IndexFunc(client.Messages, clientToolConversationMessage)
	if first < 0 {
		return changed, nil
	}
	// Cooperative hooks retain the transcript in place. A hook that rebuilds
	// all messages can encode it as plain text, but that is not native history.
	// Retain the exact client suffix once, with its chronological text and IDs.
	tail := client.Messages[first:]
	remaining := compiled.Messages
	intact := true
	for _, message := range tail {
		if !clientToolConversationMessage(message) {
			continue
		}
		index := slices.IndexFunc(remaining, func(candidate dto.Message) bool {
			return samePresetValue(message, candidate)
		})
		if index < 0 {
			intact = false
			break
		}
		remaining = remaining[index+1:]
	}
	if intact {
		return changed, nil
	}
	ids := map[string]bool{}
	for _, message := range tail {
		if message.ToolCallId != "" {
			ids[message.ToolCallId] = true
		}
		for _, call := range parsePresetProtocolToolCalls(message.ToolCalls) {
			ids[call.ID] = true
		}
	}
	kept := make([]dto.Message, 0, len(compiled.Messages)+len(tail)+1)
	for _, message := range compiled.Messages {
		claimsID := message.ToolCallId != "" && ids[message.ToolCallId]
		for _, call := range parsePresetProtocolToolCalls(message.ToolCalls) {
			claimsID = claimsID || ids[call.ID]
		}
		if !claimsID {
			kept = append(kept, message)
		}
	}
	kept = append(kept, dto.Message{Role: "system", Content: "The following is the client's native tool conversation for the current request. Preserve its tool results and follow the latest client task. The preset's private reply transport is for completed answers only; it must not replace a required client business tool call."})
	kept = append(kept, tail...)
	if len(kept) > 4096 {
		return false, fmt.Errorf("retaining client tool conversation exceeded the message limit")
	}
	compiled.Messages = kept
	return true, nil
}

func validatePresetScriptTools(tools, clientTools []dto.ToolCallRequest, owned map[string]bool) error {
	if len(tools) > 128 {
		return fmt.Errorf("preset scripts allow at most 128 tools")
	}
	seen := map[string]bool{}
	for _, tool := range tools {
		original := slices.IndexFunc(clientTools, func(client dto.ToolCallRequest) bool {
			return client.Function.Name == tool.Function.Name && client.Type == tool.Type
		})
		if original >= 0 {
			left, _ := common.Marshal(clientTools[original])
			right, _ := common.Marshal(tool)
			if !samePresetJSON(left, right) {
				return fmt.Errorf("preset scripts cannot modify client tools")
			}
		} else {
			if tool.Type != "function" || !presetScriptToolName.MatchString(tool.Function.Name) ||
				len(tool.Function.Parameters) == 0 || common.GetJsonType(tool.Function.Parameters) != "object" {
				return fmt.Errorf("preset scripts must declare named function tools with object parameters")
			}
			owned[tool.Function.Name] = true
		}
		key := tool.Type + ":" + tool.Function.Name
		if seen[key] {
			return fmt.Errorf("preset scripts returned duplicate tools")
		}
		seen[key] = true
	}
	for _, client := range clientTools {
		if !seen[client.Type+":"+client.Function.Name] {
			return fmt.Errorf("preset scripts cannot remove client tools")
		}
	}
	return nil
}

var presetScriptToolName = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// validatePresetClientToolContract checks only the current request. It never
// reconstructs a conversation or executes tools on behalf of the client.
func validatePresetClientToolContract(original, compiled *dto.GeneralOpenAIRequest) error {
	return validatePresetClientToolContractWithMode(original, compiled, 0)
}

// validatePresetClientToolContractWithMode validates the client-visible
// contract before an active gateway protocol plan is allowed to project the
// provider-visible tools and tool_choice. Mode 1 permits internal reply
// selection, but still protects history, legacy controls and tool definitions.
func validatePresetClientToolContractWithMode(original, compiled *dto.GeneralOpenAIRequest, mode int) error {
	if original.ResponseFormat != nil {
		before, _ := common.Marshal(original.ResponseFormat)
		after, _ := common.Marshal(compiled.ResponseFormat)
		if !samePresetJSON(before, after) {
			return fmt.Errorf("preset conflicts with the client response_format")
		}
	}
	if !samePresetValue(original.ParallelTooCalls, compiled.ParallelTooCalls) {
		return fmt.Errorf("preset conflicts with client parallel_tool_calls")
	}
	protected := len(original.Tools) > 0 || len(original.Functions) > 0 || original.ToolChoice != nil || len(original.FunctionCall) > 0
	var history []dto.Message
	for _, message := range original.Messages {
		if clientToolConversationMessage(message) {
			history = append(history, message)
		}
	}
	if !protected && len(history) == 0 {
		return nil
	}
	beforeChoice, afterChoice := original.ToolChoice, compiled.ToolChoice
	if beforeChoice == nil {
		beforeChoice = "auto"
	}
	if afterChoice == nil {
		afterChoice = "auto"
	}
	if mode == 0 {
		before, _ := common.Marshal(beforeChoice)
		after, _ := common.Marshal(afterChoice)
		if !samePresetJSON(before, after) {
			return fmt.Errorf("preset conflicts with client tools: tool_choice was changed")
		}
	}
	for _, pair := range [][2]any{{original.Functions, compiled.Functions}, {original.FunctionCall, compiled.FunctionCall}} {
		before, _ := common.Marshal(pair[0])
		after, _ := common.Marshal(pair[1])
		if !samePresetJSON(before, after) {
			return fmt.Errorf("preset conflicts with client tools: legacy function controls were changed")
		}
	}
	owned := map[string]bool{}
	for _, tool := range original.Tools {
		before, _ := common.Marshal(tool)
		if !slices.ContainsFunc(compiled.Tools, func(candidate dto.ToolCallRequest) bool {
			after, _ := common.Marshal(candidate)
			return samePresetJSON(before, after)
		}) {
			return fmt.Errorf("preset conflicts with client tools: tool definition was removed or modified")
		}
	}
	for _, tool := range compiled.Tools {
		if !slices.ContainsFunc(original.Tools, func(candidate dto.ToolCallRequest) bool {
			return candidate.Type == tool.Type && candidate.Function.Name == tool.Function.Name
		}) {
			owned[tool.Function.Name] = true
		}
	}
	if mode == 0 {
		if protected && len(owned) > 0 {
			return fmt.Errorf("preset conflicts with client tools: required tool selection was expanded")
		}
	}
	// Preserve complete tool messages and their order, including opaque result
	// strings and provider metadata. Extra preset demonstrations may not reuse IDs.
	callCounts, resultCounts := map[string]int{}, map[string]int{}
	for _, message := range compiled.Messages {
		if message.ToolCallId != "" {
			resultCounts[message.ToolCallId]++
		}
		var calls []struct {
			ID string `json:"id"`
		}
		if len(message.ToolCalls) > 0 {
			if err := common.Unmarshal(message.ToolCalls, &calls); err != nil {
				return fmt.Errorf("preset returned invalid tool history")
			}
		}
		for _, call := range calls {
			callCounts[call.ID]++
		}
	}
	remaining := compiled.Messages
	for _, message := range history {
		encoded, _ := common.Marshal(message)
		index := slices.IndexFunc(remaining, func(candidate dto.Message) bool {
			value, _ := common.Marshal(candidate)
			return samePresetJSON(encoded, value)
		})
		if index < 0 {
			return fmt.Errorf("preset conflicts with client tools: tool history was removed, reordered or modified")
		}
		remaining = remaining[index+1:]
		if message.ToolCallId != "" && resultCounts[message.ToolCallId] != 1 {
			return fmt.Errorf("preset conflicts with client tools: tool result ID was reused")
		}
		var calls []struct {
			ID       string `json:"id"`
			Function struct {
				Name string `json:"name"`
			} `json:"function"`
		}
		if len(message.ToolCalls) > 0 {
			if err := common.Unmarshal(message.ToolCalls, &calls); err != nil {
				return fmt.Errorf("client tool history is invalid")
			}
		}
		for _, call := range calls {
			if owned[call.Function.Name] && mode == 0 {
				return fmt.Errorf("preset conflicts with client tools: tool history name was claimed by the preset")
			}
			if callCounts[call.ID] != 1 {
				return fmt.Errorf("preset conflicts with client tools: tool call ID was reused")
			}
		}
	}
	return nil
}

func applyPresetRequestScript(script string, request *dto.GeneralOpenAIRequest, deadline time.Time) error {
	return applyPresetRequestScriptWithHost(script, request, deadline, nil, nil)
}

func applyPresetRequestScriptWithHost(script string, request *dto.GeneralOpenAIRequest, deadline time.Time, host *presetDataHost, registrySystems []int) error {
	hookRequest := *request
	marker := protectRegistrySystems(&hookRequest, registrySystems)
	encoded, err := common.Marshal(&hookRequest)
	if err != nil {
		return err
	}
	var after map[string]json.RawMessage
	const prefix = "input => { if (input.client) freezePresetDataView(input.client); if (input.preset) freezePresetDataView(input.preset); const result = ("
	const suffix = ")(input); const requestResult = value => value === undefined ? input.request : value; return result && typeof result.then === 'function' ? Promise.resolve(result).then(requestResult) : requestResult(result); }"
	var client, preset json.RawMessage
	if host != nil {
		client = host.Client
		preset = host.Settings
	}
	err = runWrappedPresetHook(script, prefix, suffix, map[string]any{
		"request": json.RawMessage(encoded), "model": request.Model,
		"client": client,
		"preset": preset,
		"source": "openai", "stream": request.Stream != nil && *request.Stream, "preview": false,
		"provider": map[string]string{"adapter": "openai", "model": request.Model},
	}, &after, deadline, host)
	if err != nil {
		return presetScriptHookError("FinalRequestProcessing", err)
	}
	if marker != "" {
		// Both strings are JSON-safe, including inside nested tool transcripts.
		// Restore before comparing fields and enforcing normal tool ownership.
		for key, value := range after {
			after[key] = bytes.ReplaceAll(value, []byte(marker), []byte("<"))
		}
		if host != nil {
			host.Metadata = bytes.ReplaceAll(host.Metadata, []byte(marker), []byte("<"))
		}
	}
	var selection *presetScriptToolSelection
	if host != nil {
		selection = host.ToolSelection
	}
	return applyPresetRequestChanges(encoded, after, request, selection)
}

func applyPresetRequestChanges(encoded []byte, after map[string]json.RawMessage, request *dto.GeneralOpenAIRequest, selection *presetScriptToolSelection) error {
	var before map[string]json.RawMessage
	if err := common.Unmarshal(encoded, &before); err != nil {
		return err
	}
	if after == nil {
		return fmt.Errorf("FinalRequestProcessing must return a request object")
	}
	// ST's final-fetch hook can contain provider transport settings. Accept
	// only configurations exactly represented by the normalized OpenAI fields.
	if value, exists := after["toolConfig"]; exists {
		var config struct {
			FunctionCallingConfig struct {
				Mode    string   `json:"mode"`
				Allowed []string `json:"allowedFunctionNames"`
			} `json:"functionCallingConfig"`
		}
		var tools []dto.ToolCallRequest
		var choice string
		if common.Unmarshal(value, &config) != nil || common.Unmarshal(after["tools"], &tools) != nil ||
			common.Unmarshal(after["tool_choice"], &choice) != nil {
			return fmt.Errorf("FinalRequestProcessing toolConfig cannot be represented by tool_choice")
		}
		normalizedConfig, err := common.Marshal(config)
		if err != nil || !presetScriptJSONPreserved(value, normalizedConfig) {
			return fmt.Errorf("FinalRequestProcessing toolConfig contains unsupported options")
		}
		mode := config.FunctionCallingConfig.Mode
		if !(mode == "ANY" && choice == "required" || mode == "AUTO" && choice == "auto" || mode == "NONE" && choice == "none") {
			return fmt.Errorf("FinalRequestProcessing toolConfig conflicts with tool_choice")
		}
		if len(config.FunctionCallingConfig.Allowed) > 0 {
			names := config.FunctionCallingConfig.Allowed
			seen := map[string]bool{}
			for _, name := range names {
				if _, exists := findToolByName(tools, name); !exists || seen[name] {
					return fmt.Errorf("FinalRequestProcessing toolConfig references an unknown or duplicate tool")
				}
				seen[name] = true
			}
			if selection != nil && selection.ClientTools {
				// The client owns current business selection. The checked
				// provider hint may not restrict it to private preset tools.
				if selection.ClientChoice == nil {
					delete(after, "tool_choice")
				} else {
					after["tool_choice"], err = common.Marshal(selection.ClientChoice)
					if err != nil {
						return err
					}
				}
			} else if mode == "ANY" && len(names) == 1 {
				after["tool_choice"], _ = common.Marshal(map[string]any{"type": "function", "function": map[string]string{"name": names[0]}})
			} else if mode == "ANY" && selection != nil && len(selection.ReplySources) == 1 {
				// A provider hint can allow both a reply source and synthetic
				// history tools. History is context, not an executable action.
				// Narrow to the single registered reply only when every other
				// allowed name is used in the script's history. Full history
				// and ownership validation still follows before admission.
				var messages []dto.Message
				if common.Unmarshal(after["messages"], &messages) != nil {
					return fmt.Errorf("FinalRequestProcessing returned invalid request fields")
				}
				historyNames := map[string]bool{}
				for _, message := range messages {
					for _, call := range parsePresetProtocolToolCalls(message.ToolCalls) {
						historyNames[call.Function.Name] = true
					}
				}
				for name := range selection.ReplySources {
					if !seen[name] {
						return fmt.Errorf("FinalRequestProcessing toolConfig excludes the preset reply source")
					}
					for _, allowed := range names {
						if allowed != name && !historyNames[allowed] {
							return fmt.Errorf("FinalRequestProcessing restricted toolConfig contains an unsupported action")
						}
					}
					after["tool_choice"], _ = common.Marshal(map[string]any{"type": "function", "function": map[string]string{"name": name}})
				}
			} else if mode != "NONE" && len(names) != len(tools) {
				return fmt.Errorf("FinalRequestProcessing restricted toolConfig cannot be represented without changing tool selection")
			}
		}
		delete(after, "toolConfig")
	}
	if value, exists := after["custom_include_body"]; exists {
		var body, effort string
		if common.Unmarshal(value, &body) != nil || common.Unmarshal(after["reasoning_effort"], &effort) != nil ||
			strings.TrimSpace(body) != "reasoning_effort: "+effort {
			return fmt.Errorf("FinalRequestProcessing custom_include_body only supports a matching reasoning_effort")
		}
		delete(after, "custom_include_body")
	}
	// A preset is not allowed to change routing, streaming, billing limits, or
	// inject arbitrary provider fields after the gateway's request validation.
	allowed := []string{"messages", "tools", "tool_choice", "response_format", "stop", "reasoning_effort"}
	for key := range before {
		if !slices.Contains(allowed, key) && !samePresetJSON(before[key], after[key]) {
			return fmt.Errorf("FinalRequestProcessing cannot change request field %q", key)
		}
	}
	for key := range after {
		if !slices.Contains(allowed, key) && !samePresetJSON(before[key], after[key]) {
			return fmt.Errorf("FinalRequestProcessing returned unsupported request field %q", key)
		}
	}
	encoded, err := common.Marshal(after)
	if err != nil {
		return err
	}
	var changed dto.GeneralOpenAIRequest
	if err := common.Unmarshal(encoded, &changed); err != nil {
		return fmt.Errorf("FinalRequestProcessing returned invalid request fields")
	}
	// A successful unmarshal is not proof of compatibility: typed DTOs ignore
	// unknown nested properties. Reject data loss before sending upstream.
	normalized, err := common.Marshal(changed)
	if err != nil {
		return fmt.Errorf("FinalRequestProcessing returned invalid request fields")
	}
	var represented map[string]json.RawMessage
	if err := common.Unmarshal(normalized, &represented); err != nil {
		return err
	}
	for _, field := range allowed {
		if value, exists := after[field]; exists && !presetScriptJSONPreserved(value, represented[field]) {
			return fmt.Errorf("FinalRequestProcessing contains unsupported nested data in %q", field)
		}
	}
	if len(changed.Messages) == 0 || len(changed.Messages) > 4096 {
		return fmt.Errorf("FinalRequestProcessing requires 1 to 4096 messages")
	}
	for _, message := range changed.Messages {
		if !slices.Contains([]string{"system", "developer", "user", "assistant", "tool", "function"}, message.Role) {
			return fmt.Errorf("FinalRequestProcessing returned an unsupported message role")
		}
	}
	// Apply only the permitted fields; round-tripping the complete request would
	// discard provider metadata in DTO fields marked json:\"-\".
	request.Messages, request.Tools, request.ToolChoice = changed.Messages, changed.Tools, changed.ToolChoice
	request.ResponseFormat, request.Stop, request.ReasoningEffort = changed.ResponseFormat, changed.Stop, changed.ReasoningEffort
	return nil
}

func presetScriptJSONPreserved(input, output json.RawMessage) bool {
	// Both values are fields of already decoded JSON objects.
	if len(input) > 0 && bytes.Equal(input, output) {
		return true
	}
	var source, result any
	if common.UnmarshalPreservingNumbers(input, &source) != nil {
		return false
	}
	if len(output) == 0 {
		// Known optional top-level fields may normalize an explicit empty value.
		return source == nil || source == ""
	}
	if common.UnmarshalPreservingNumbers(output, &result) != nil {
		return false
	}
	var contains func(any, any) bool
	contains = func(a, b any) bool {
		switch value := a.(type) {
		case map[string]any:
			target, ok := b.(map[string]any)
			if !ok {
				return false
			}
			for key, item := range value {
				other, exists := target[key]
				if !exists || !contains(item, other) {
					return false
				}
			}
			return true
		case []any:
			target, ok := b.([]any)
			if !ok || len(value) != len(target) {
				return false
			}
			for i, item := range value {
				if !contains(item, target[i]) {
					return false
				}
			}
			return true
		default:
			return reflect.DeepEqual(a, b)
		}
	}
	return contains(source, result)
}

func samePresetJSON(a, b json.RawMessage) bool {
	if len(a) == 0 || len(b) == 0 {
		return len(a) == len(b)
	}
	var left, right any
	return common.UnmarshalPreservingNumbers(a, &left) == nil &&
		common.UnmarshalPreservingNumbers(b, &right) == nil && reflect.DeepEqual(left, right)
}
