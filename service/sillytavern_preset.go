package service

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"math"
	"math/big"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
)

// SillyTavernContext is optional request-local data. It is supplied as the
// top-level _sillytavern_context field and is never forwarded to a provider.
// A plain OpenAI client can omit it: incoming system messages remain generic
// chat history and are never guessed to be a particular SillyTavern marker.
type SillyTavernContext struct {
	TraceText         string `json:"-"`
	AuditSendRules    bool   `json:"-"`
	sendReport        *RuleReport
	RequestContext    context.Context `json:"-"`
	ReviewMaterial    string          `json:"-"` // workflow-owned; never a user turn or script input
	internalReplyOnly bool            // compiler-owned; never decoded from client context
	discoverSources   bool            // inspection only; never grants runtime approval
	scriptClient      *dto.GeneralOpenAIRequest
	worldbookConfig   *dto.WorldbookConfig
	worldbookPreview  *WorldbookPreview
	worldbookSource   *dto.GeneralOpenAIRequest
	User              string            `json:"user,omitempty"`
	Char              string            `json:"char,omitempty"`
	LastUserMessage   string            `json:"last_user_message,omitempty"`
	Markers           map[string]string `json:"markers,omitempty"`
	ChatHistory       []dto.Message     `json:"chat_history,omitempty"`
	DialogueExamples  [][]dto.Message   `json:"dialogue_examples,omitempty"`
	Variables         map[string]string `json:"variables,omitempty"`
	GlobalVariables   map[string]string `json:"global_variables,omitempty"`
	MacroValues       map[string]string `json:"macro_values,omitempty"`
	ChatID            string            `json:"chat_id,omitempty"`
	Input             *string           `json:"input,omitempty"`
	Now               time.Time         `json:"-"`
}

type PresetMessageSource struct {
	Index      int    `json:"index"`
	Role       string `json:"role"`
	Source     string `json:"source"`
	Identifier string `json:"identifier,omitempty"`
}

type PresetCompileTrace struct {
	sendReport               *RuleReport
	presetLastUserExpansions int
	preHookChange            string
	SendFallback             bool                    `json:"send_fallback,omitempty"`
	History                  *HistoryIntegrity       `json:"-"`
	CancelledAt              FailureStage            `json:"cancelled_at,omitempty"`
	ReviewPlacement          string                  `json:"review_placement,omitempty"`
	Worldbook                *WorldbookPreview       `json:"worldbook,omitempty"`
	Protocol                 *PresetProtocolAudit    `json:"protocol,omitempty"`
	Plan                     *AdaptationResolvedPlan `json:"-"`
	Summary                  *AdaptationSummary      `json:"plan,omitempty"`
	Diagnostics              *AdaptationDiagnostic   `json:"diagnostics,omitempty"`
	Name                     string                  `json:"name"`
	Mode                     string                  `json:"mode"`
	Messages                 []PresetMessageSource   `json:"messages"`
	Warnings                 []string                `json:"warnings,omitempty"`
	ScriptResponse           *PresetScriptResponse   `json:"-"`
}

// MarshalJSON keeps execution evidence separate from audited request bodies.
// A preview may contain expanded worldbook text or the final request; neither
// belongs in the immutable configuration/diagnostic snapshot.
func (trace PresetCompileTrace) MarshalJSON() ([]byte, error) {
	type auditTrace PresetCompileTrace
	snapshot := auditTrace(trace)
	snapshot.Messages = snapshot.Messages[:min(len(snapshot.Messages), 64)]
	snapshot.Warnings = snapshot.Warnings[:min(len(snapshot.Warnings), 32)]
	if trace.Worldbook != nil {
		preview := *trace.Worldbook
		preview.Text = ""
		preview.SendRules = nil
		preview.FinalRequest = nil
		preview.Entries = preview.Entries[:min(len(preview.Entries), 64)]
		preview.Warnings = preview.Warnings[:min(len(preview.Warnings), 32)]
		snapshot.Worldbook = &preview
	}
	return common.Marshal(snapshot)
}

type presetMessage struct {
	message          dto.Message
	source           string
	id               string
	historyID        string
	worldbookEntries []int
}

type presetMacroContext struct {
	lastUserExpansions int
	requestContext     context.Context
	historyTail        []int
	registrySync       []int
	registrySystems    []int
	chatOffsets        []int
	user               string
	char               string
	model              string
	chatID             string
	input              string
	lastMessage        string
	lastUserMessage    string
	lastCharMessage    string
	chatCount          int
	rollsRemaining     int64
	markers            map[string]string
	vars               map[string]string
	globalVars         map[string]string
	values             map[string]string
	warnings           map[string]bool
	manual             map[string]string
	now                time.Time
}

var sillyTavernTrimMacro = regexp.MustCompile(`(?i)(?:\r?\n)*\{\{trim\}\}(?:\r?\n)*`)
var sillyTavernDice = regexp.MustCompile(`(?i)^(?:(\d+)?d(\d+)([+-]\d+)?|(\d+))$`)
var sillyTavernUTCTime = regexp.MustCompile(`(?i)^time_utc([+-]\d{1,2})$`)
var sillyTavernLegacyMacro = regexp.MustCompile(`(?i)<(USER|BOT|CHAR|CHARIFNOTGROUP|GROUP)>`)

const maxSillyTavernExpansionBytes = 8 << 20

func hasUnselectedTavernScripts(entries []dto.SillyTavernHelperEntry, companions map[string]string) bool {
	for _, entry := range entries {
		if !entry.Enabled {
			continue
		}
		if entry.Type == "folder" {
			if hasUnselectedTavernScripts(entry.Scripts, companions) {
				return true
			}
			continue
		}
		if _, ok := companions[entry.ID]; entry.Type != "script" || !ok {
			return true
		}
	}
	return false
}

// CompileSillyTavernPreset transforms a typed chat request before provider
// conversion. Original message objects (including multimodal and tool fields)
// are retained as whole objects; only preset-created messages contain strings.
func CompileSillyTavernPreset(config *dto.SillyTavernPresetConfig, request *dto.GeneralOpenAIRequest, context SillyTavernContext) (*dto.GeneralOpenAIRequest, PresetCompileTrace, error) {
	if !context.discoverSources && request != nil && presetSupportsClientDelivery(config) && (clientForbidsToolCalls(request) ||
		len(request.Tools) == 0 && len(request.Functions) == 0 && clientDeclaresToolContract(request) ||
		request.ResponseFormat != nil && request.ResponseFormat.Type != "" && request.ResponseFormat.Type != "text") &&
		(len(config.Models) == 0 || slices.Contains(config.Models, request.Model)) {
		return compilePresetWithInternalReply(config, request, context)
	}
	compiled, trace, err := compileSillyTavernPreset(config, request, context)
	if err != nil || trace.ScriptResponse == nil {
		return compiled, trace, err
	}
	if response := trace.ScriptResponse; response.protocol != nil && response.protocol.audit.Activated {
		if err := response.freezeGenerationContract(request, compiled); err != nil {
			if response.tavern != nil {
				response.tavern.Close()
			}
			return nil, trace, err
		}
	}
	return compiled, trace, nil
}

func compileSillyTavernPreset(config *dto.SillyTavernPresetConfig, request *dto.GeneralOpenAIRequest, context SillyTavernContext) (*dto.GeneralOpenAIRequest, PresetCompileTrace, error) {
	var trace PresetCompileTrace
	if config == nil {
		return request, trace, nil
	}
	if len(config.Models) > 0 && !slices.Contains(config.Models, request.Model) {
		return request, trace, nil
	}
	preset, err := config.ParseAndValidate()
	if err != nil {
		return nil, trace, newResponseStageError(FailureStagePreflight, err)
	}
	if protocol := config.ToolProtocol; protocol != nil && protocol.Enabled && (protocol.ClientFinal != "" || len(protocol.Auxiliary) > 0 || len(protocol.Action) > 0 || protocol.PhasePolicy != "" && protocol.PhasePolicy != "disabled") {
		return nil, trace, newResponseStageError(FailureStageToolResolution, fmt.Errorf("legacy tool orchestration requires review; declare reply transports instead"))
	}
	compiled, err := cloneGeneralRequest(request)
	if err != nil {
		return nil, trace, err
	}
	trace.Name = preset.Name
	trace.Mode = "compatibility"
	if config.ScriptRuntime != "tavern-v1" && hasUnselectedTavernScripts(preset.Extensions.TavernHelper.Scripts, config.CompanionScripts) {
		trace.Warnings = append(trace.Warnings, "Browser scripts are preserved but not executed; use native declarative features for server-side compatibility")
	}
	_, regexWarnings := compilePresetResponseRegex(config, request.Model)
	trace.Warnings = append(trace.Warnings, regexWarnings...)
	if config.ContextMode == "exact" {
		trace.Mode = "exact"
		if config.ReferenceSource == "" || config.ReferenceSource == "newapi" {
			return nil, trace, fmt.Errorf("exact SillyTavern mode requires an explicit reference_source")
		}
		if context.User == "" || context.Char == "" || context.Markers == nil || context.ChatHistory == nil || context.DialogueExamples == nil {
			return nil, trace, fmt.Errorf("exact SillyTavern mode requires user, char, markers, chat_history and dialogue_examples in _sillytavern_context")
		}
	}
	if trace.Name == "" {
		trace.Name = "SillyTavern preset"
	}
	if topA := strings.TrimSpace(string(preset.TopA)); topA != "" && topA != "0" && topA != "0.0" && topA != "null" {
		trace.Warnings = append(trace.Warnings, "top_a is not mapped by the generic preset compiler")
	}
	if context.Markers == nil {
		context.Markers = make(map[string]string)
	}
	if context.User == "" {
		context.User = config.User
	}
	if context.Char == "" {
		context.Char = config.Char
	}
	chat := context.ChatHistory
	if chat == nil {
		chat = compiled.Messages
	}
	macro, err := newPresetMacroContext(config, preset, request, context, chat)
	if err != nil {
		return nil, trace, err
	}
	prompts := make(map[string]dto.SillyTavernPrompt, len(preset.Prompts))
	for _, prompt := range preset.Prompts {
		prompts[prompt.Identifier] = prompt
	}
	order := preset.PromptOrder[0].Order
	for _, candidate := range preset.PromptOrder {
		if candidate.CharacterID == 100001 {
			order = candidate.Order
			break
		}
	}
	chatMarkerEnabled := false
	ordered := make(map[string]bool, len(order))
	for _, entry := range order {
		ordered[entry.Identifier] = true
	}
	for _, prompt := range preset.Prompts {
		if !ordered[prompt.Identifier] && config.EntryOverrides[prompt.Identifier] {
			order = append(order, dto.SillyTavernPromptOrderEntry{Identifier: prompt.Identifier, Enabled: true})
		}
	}
	chatMarkerPresent := false
	for _, entry := range order {
		if entry.Identifier == "chatHistory" {
			chatMarkerPresent = true
		}
		prompt, exists := prompts[entry.Identifier]
		enabled := entry.Enabled
		if override, ok := config.EntryOverrides[entry.Identifier]; ok {
			enabled = override
		}
		if enabled && !exists {
			warning := fmt.Sprintf("enabled prompt_order identifier %q has no matching prompt", entry.Identifier)
			if trace.Mode == "exact" {
				return nil, trace, fmt.Errorf("%s", warning)
			}
			trace.Warnings = append(trace.Warnings, warning)
		}
		if !exists || !enabled {
			continue
		}
		if trace.Mode == "exact" && prompt.Marker && entry.Identifier != "chatHistory" && entry.Identifier != "dialogueExamples" {
			if _, exists := context.Markers[entry.Identifier]; !exists {
				return nil, trace, fmt.Errorf("exact SillyTavern mode is missing marker %q", entry.Identifier)
			}
		}
		if entry.Identifier == "chatHistory" {
			// Normal API requests cannot honor continue-only history. Reject
			// this configuration instead of silently sending only the preset.
			if len(prompt.InjectionTrigger) > 0 && !slices.Contains(prompt.InjectionTrigger, "normal") {
				return nil, trace, fmt.Errorf("chatHistory injection_trigger must include normal for API requests")
			}
			chatMarkerEnabled = true
		}
	}
	if trace.Mode == "compatibility" && context.ChatHistory == nil {
		for _, message := range chat {
			if message.Role == "system" {
				trace.Warnings = append(trace.Warnings, "incoming system messages remain generic chat history; they are not inferred as SillyTavern markers")
				break
			}
		}
	}
	var output []presetMessage
	var inChat []dto.SillyTavernPrompt
	const maxCompiledPresetTextBytes = 16 << 20
	compiledPresetTextBytes := 0
	worldbookMarker := ""
	for _, entry := range order {
		prompt, exists := prompts[entry.Identifier]
		enabled := entry.Enabled
		if override, ok := config.EntryOverrides[entry.Identifier]; ok {
			enabled = override
		}
		if !exists || !enabled {
			continue
		}
		if len(prompt.InjectionTrigger) > 0 && !slices.Contains(prompt.InjectionTrigger, "normal") {
			trace.Warnings = append(trace.Warnings, fmt.Sprintf("preset prompt %q is not applicable to normal generation", entry.Identifier))
			continue
		}
		if prompt.Identifier == "chatHistory" {
			output = append(output, presetMessage{source: "marker", id: "chatHistory"})
			continue
		}
		if prompt.Identifier == "dialogueExamples" {
			output = append(output, presetMessage{source: "marker", id: "dialogueExamples"})
			continue
		}
		content := prompt.Content
		if prompt.Marker {
			content = context.Markers[prompt.Identifier]
			if (prompt.Identifier == "worldInfoBefore" || prompt.Identifier == "worldInfoAfter") && context.worldbookPreview != nil && context.worldbookConfig != nil && context.worldbookConfig.SemanticsVersion < 2 {
				for _, group := range context.worldbookPreview.groups {
					if group.mode == dto.WorldbookInjectionInherit && worldbookMarker == "" {
						content = strings.TrimSpace(content + "\n\n" + group.text)
						worldbookMarker = prompt.Identifier
					}
				}
			}
			switch prompt.Identifier {
			case "scenario":
				if content != "" && preset.ScenarioFormat != "" {
					content = preset.ScenarioFormat
				}
			case "charPersonality":
				if content != "" && preset.PersonalityFormat != "" {
					content = preset.PersonalityFormat
				}
			case "worldInfoBefore", "worldInfoAfter":
				if content != "" && strings.TrimSpace(preset.WorldInfoFormat) != "" && (context.worldbookConfig == nil || context.worldbookConfig.SemanticsVersion < 2) {
					content = strings.ReplaceAll(preset.WorldInfoFormat, "{0}", content)
				}
			}
		}
		for _, patch := range config.Patches {
			if patch.Identifier == "" || patch.Identifier == prompt.Identifier {
				growth := len(patch.Replace) - len(patch.Find)
				if len(content) > maxSillyTavernExpansionBytes || (growth > 0 && strings.Count(content, patch.Find) > (maxSillyTavernExpansionBytes-len(content))/growth) {
					return nil, trace, fmt.Errorf("sillytavern_preset patch expansion exceeded its limit")
				}
				content = strings.ReplaceAll(content, patch.Find, patch.Replace)
			}
		}
		before := macro.lastUserExpansions
		content = macro.expand(content, 0)
		// Keep author macro evaluations separate from user turns, dynamic
		// context markers and the later script/transport projection.
		if !prompt.Marker {
			trace.presetLastUserExpansions += macro.lastUserExpansions - before
		}
		if macro.warnings["macro expansion limit reached"] {
			return nil, trace, fmt.Errorf("sillytavern_preset macro expansion exceeded its limit")
		}
		compiledPresetTextBytes += len(content)
		if compiledPresetTextBytes > maxCompiledPresetTextBytes {
			return nil, trace, fmt.Errorf("sillytavern_preset compiled text exceeds 16 MiB")
		}
		if strings.TrimSpace(content) == "" && !(prompt.Marker && (prompt.Identifier == "worldInfoBefore" || prompt.Identifier == "worldInfoAfter") && context.worldbookConfig != nil && context.worldbookConfig.SemanticsVersion >= 2) {
			continue
		}
		prompt.Content = content
		if prompt.InjectionPosition == 1 {
			inChat = append(inChat, prompt)
			continue
		}
		role := prompt.Role
		if role == "" {
			role = "system"
		}
		output = append(output, presetMessage{message: dto.Message{Role: role, Content: content}, source: "preset", id: prompt.Identifier})
	}
	processedChat := make([]dto.Message, len(chat))
	copy(processedChat, chat)
	for index := len(processedChat) - 1; index >= 0; index-- {
		if content, ok := processedChat[index].Content.(string); ok && processedChat[index].Role != "tool" && processedChat[index].ToolCallId == "" && len(processedChat[index].ToolCalls) == 0 {
			content = macro.expand(content, 0)
			processedChat[index].Content = content
			if macro.warnings["macro expansion limit reached"] || len(processedChat[index].Content.(string)) > maxCompiledPresetTextBytes {
				return nil, trace, fmt.Errorf("sillytavern_preset chat macro expansion exceeded its limit")
			}
		}
	}
	chat = processedChat
	// SillyTavern groups equal depth/order/role injections and reverses their
	// priority while rebuilding chronological chat history.
	byDepth := make(map[int][]dto.SillyTavernPrompt)
	for _, prompt := range inChat {
		depth := min(prompt.InjectionDepth, len(chat))
		byDepth[depth] = append(byDepth[depth], prompt)
	}
	var history []presetMessage
	for boundary := 0; boundary <= len(chat); boundary++ {
		depth := len(chat) - boundary
		group := byDepth[depth]
		slices.SortStableFunc(group, func(a, b dto.SillyTavernPrompt) int {
			if a.InjectionOrder != b.InjectionOrder {
				return cmp.Compare(a.InjectionOrder, b.InjectionOrder)
			}
			roleOrder := func(role string) int {
				switch role {
				case "assistant":
					return 0
				case "user":
					return 1
				default:
					return 2
				}
			}
			return roleOrder(a.Role) - roleOrder(b.Role)
		})
		lastOrder := 0
		lastRole := ""
		for index, prompt := range group {
			role := prompt.Role
			if role == "" {
				role = "system"
			}
			if index > 0 && prompt.InjectionOrder == lastOrder && role == lastRole {
				previous := &history[len(history)-1]
				previous.message.Content = previous.message.Content.(string) + "\n" + prompt.Content
				previous.id += "," + prompt.Identifier
				continue
			}
			history = append(history, presetMessage{message: dto.Message{Role: role, Content: prompt.Content}, source: "in_chat", id: prompt.Identifier})
			lastOrder = prompt.InjectionOrder
			lastRole = role
		}
		if boundary < len(chat) {
			history = append(history, presetMessage{message: chat[boundary], source: "chat_history", historyID: strconv.Itoa(boundary)})
		}
	}
	if newChat := macro.expand(preset.NewChatPrompt, 0); strings.TrimSpace(newChat) != "" {
		history = append([]presetMessage{{message: dto.Message{Role: "system", Content: newChat}, source: "preset", id: "newMainChat"}}, history...)
	}
	var final []presetMessage
	for _, item := range output {
		if item.source != "marker" {
			final = append(final, item)
			continue
		}
		if item.id == "chatHistory" {
			final = append(final, history...)
		} else {
			for _, example := range context.DialogueExamples {
				if delimiter := macro.expand(preset.NewExampleChatPrompt, 0); strings.TrimSpace(delimiter) != "" {
					final = append(final, presetMessage{message: dto.Message{Role: "system", Content: delimiter}, source: "preset", id: "newExampleChat"})
				}
				for _, message := range example {
					if _, ok := message.Content.(string); ok {
						message.Role = "system"
					}
					final = append(final, presetMessage{message: message, source: "dialogue_example", id: "dialogueExamples"})
				}
			}
		}
	}
	if !chatMarkerEnabled && !chatMarkerPresent {
		final = append(final, history...)
		trace.Warnings = append(trace.Warnings, "chatHistory marker absent; client history appended for compatibility")
	}
	if context.worldbookConfig != nil {
		checkpoint := macro
		checkpoint.vars = maps.Clone(macro.vars)
		checkpoint.globalVars = maps.Clone(macro.globalVars)
		checkpoint.values = maps.Clone(macro.values)
		checkpoint.warnings = maps.Clone(macro.warnings)
		checkpoint.manual = maps.Clone(macro.manual)
		assembled, preview, worldbookErr := assemblePresetWorldbook(context, preset, final, worldbookMarker, &checkpoint)
		if worldbookErr != nil {
			if !CanSkipWorldbook(context.worldbookConfig, config) {
				return nil, trace, newResponseStageError(FailureStageWorldbook, worldbookErr)
			}
			trace.Warnings = append(trace.Warnings, "worldbook skipped by the configured failure policy")
			trace.Worldbook = &WorldbookPreview{Phase: "skipped", BypassReason: "failure_policy", Entries: []WorldbookDecision{}, Warnings: []string{}}
			final = slices.DeleteFunc(final, func(item presetMessage) bool {
				return (item.id == "worldInfoBefore" || item.id == "worldInfoAfter") && item.message.Content == ""
			})
		} else {
			final, macro, trace.Worldbook = assembled, checkpoint, preview
		}
	}
	// Text-only processing can collapse the entire history into one message.
	// Place the draft while the original chat boundaries still exist.
	if context.ReviewMaterial != "" && config.ScriptRuntime == "" {
		if len(final) >= 4096 {
			return nil, trace, fmt.Errorf("review material exceeded the message limit")
		}
		final = insertPresetReviewHistory(final, context.ReviewMaterial, config.PostProcessing)
		trace.ReviewPlacement = "chat_history"
	}
	if preset.SquashSystemMessages {
		var squashed []presetMessage
		for _, item := range final {
			content, text := item.message.Content.(string)
			if len(squashed) > 0 && text && item.message.Role == "system" && item.message.Name == nil &&
				item.source != "dialogue_example" && item.id != "newMainChat" && item.id != "newExampleChat" &&
				squashed[len(squashed)-1].source != "dialogue_example" && squashed[len(squashed)-1].id != "newMainChat" && squashed[len(squashed)-1].id != "newExampleChat" &&
				squashed[len(squashed)-1].message.Role == "system" && squashed[len(squashed)-1].message.Name == nil {
				if previous, ok := squashed[len(squashed)-1].message.Content.(string); ok {
					squashed[len(squashed)-1].message.Content = previous + "\n" + content
					squashed[len(squashed)-1].id += "," + item.id
					squashed[len(squashed)-1].worldbookEntries = append(squashed[len(squashed)-1].worldbookEntries, item.worldbookEntries...)
					continue
				}
			}
			squashed = append(squashed, item)
		}
		final = squashed
	}
	switch normalizeSillyTavernPostProcessing(config.PostProcessing) {
	case "merge":
		err = validateSillyTavernTextMessages(final, "merge")
		if err == nil {
			final = mergeAdjacentSillyTavernRoles(final)
		}
	case "semi_strict":
		final, err = semiStrictSillyTavernPostProcess(final)
	case "strict":
		final, err = strictSillyTavernPostProcess(final)
	case "single_user":
		final, err = singleUserSillyTavernPostProcess(final, context.User, context.Char)
	}
	if err != nil {
		return nil, trace, err
	}
	if trace.Worldbook != nil && trace.Worldbook.Phase != "skipped" {
		trace.Worldbook.PlacementPhase = "final_request"
		globalIndex := -1
		if trace.Worldbook.Placement != nil {
			globalIndex = trace.Worldbook.Placement.Index
		}
		var finalGlobal *dto.WorldbookPlacement
		for index, item := range final {
			for _, entry := range item.worldbookEntries {
				if placement := trace.Worldbook.Entries[entry].Placement; placement != nil {
					if placement.Index == globalIndex && finalGlobal == nil {
						copy := *trace.Worldbook.Placement
						copy.Index, copy.Role = index, item.message.Role
						finalGlobal = &copy
					}
					placement.Index, placement.Role = index, item.message.Role
				}
			}
		}
		trace.Worldbook.Placement = finalGlobal
	}
	compiled.Messages = make([]dto.Message, 0, len(final))
	createdTextBytes := 0
	for index, item := range final {
		if item.source == "preset" || item.source == "in_chat" {
			if content, ok := item.message.Content.(string); ok {
				createdTextBytes += len(content)
				if createdTextBytes > maxCompiledPresetTextBytes {
					return nil, trace, fmt.Errorf("sillytavern_preset compiled text exceeds 16 MiB")
				}
			}
		}
		compiled.Messages = append(compiled.Messages, item.message)
		if config.ScriptRuntime == "spreset-v1" && item.source == "chat_history" && item.message.Role == "system" {
			// A merged prompt can inherit its first item's source. Only mark
			// intact client messages, never mixed lore or preset instructions.
			id, parseErr := strconv.Atoi(item.historyID)
			if parseErr == nil && id >= 0 && id < len(chat) && reflect.DeepEqual(item.message.Content, chat[id].Content) {
				macro.registrySystems = append(macro.registrySystems, index)
			}
		}
		trace.Messages = append(trace.Messages, PresetMessageSource{Index: index, Role: item.message.Role, Source: item.source, Identifier: item.id})
	}
	if len(compiled.Messages) == 0 {
		return nil, trace, fmt.Errorf("sillytavern_preset compiled an empty message list")
	}
	applySillyTavernParameters(config, preset, compiled)
	clientFormat := request.ResponseFormat
	if context.scriptClient != nil {
		clientFormat = context.scriptClient.ResponseFormat
	}
	if clientFormat == nil && config.DefaultOutput != nil {
		instruction := ""
		switch config.DefaultOutput.Format {
		case "json_object":
			instruction = "The final answer must be exactly one JSON object, without Markdown fences or extra text. Preserve the current task and any required client business tool calls."
		case "tagged_text":
			instruction = "The final answer must be one <" + config.DefaultOutput.Tag + ">...</" + config.DefaultOutput.Tag + "> block and nothing outside it. Follow the current task's rules inside the block. Preserve any required client business tool calls."
		}
		if instruction != "" {
			trace.Messages = append(trace.Messages, PresetMessageSource{Index: len(compiled.Messages), Role: "system", Source: "delivery_contract"})
			compiled.Messages = append(compiled.Messages, dto.Message{Role: "system", Content: instruction})
		}
	}
	if context.sendReport != nil && context.sendReport.Text != nil {
		context.sendReport.Text.Assembled = countPreviewText(compiled.Messages, context.TraceText)
	}
	delivered := false
	defer func() {
		if !delivered && trace.ScriptResponse != nil && trace.ScriptResponse.tavern != nil {
			trace.ScriptResponse.tavern.Close()
		}
	}()
	if config.ScriptRuntime != "" {
		if start := slices.IndexFunc(chat, clientToolConversationMessage); start >= 0 {
			for i, item := range final {
				if context.LastUserMessage == "" && item.source == "preset" &&
					prompts[item.id].Content == registryLastMessage+"{{lastUserMessage}}>>>" {
					macro.registrySync = append(macro.registrySync, i)
				}
				id, parseErr := strconv.Atoi(item.historyID)
				if parseErr == nil && item.source == "chat_history" && id >= start {
					macro.historyTail = append(macro.historyTail, i)
				}
			}
		}
		if config.ScriptRuntime == "tavern-v1" || len(config.CompanionScripts) > 0 {
			for i, item := range final {
				if item.source == "chat_history" && (item.message.Role == "user" || item.message.Role == "assistant") {
					macro.chatOffsets = append(macro.chatOffsets, i)
				}
			}
		}
		sourceTurns, _ := historyText(chat, nil)
		assembledTurns, _ := historyText(compiled.Messages, trace.Messages)
		if !slices.Equal(sourceTurns, assembledTurns) {
			trace.preHookChange = "assembly"
		} else if !slices.EqualFunc(request.Messages, chat, func(a, b dto.Message) bool {
			return a.Role == b.Role && a.StringContent() == b.StringContent()
		}) {
			trace.preHookChange = "macro"
		}
		clientView := *request
		if context.scriptClient != nil {
			clientView = *context.scriptClient
		}
		clientView.Messages = chat
		// An explicitly disabled history marker must not be undone by a
		// script's fallback to the host's conversation view. The actual client
		// contract is still validated against the original request below.
		if chatMarkerPresent && !chatMarkerEnabled {
			clientView.Messages = []dto.Message{}
		}
		response, warnings, err := preparePresetScripts(config, preset, compiled, &macro, &clientView)
		if err != nil {
			return nil, trace, newResponseStageError(FailureStageScript, err)
		}
		trace.ScriptResponse = response
		trace.Warnings = append(trace.Warnings, warnings...)
		if response != nil && response.requestMessagesChanged {
			if trace.Worldbook != nil && trace.Worldbook.Phase != "skipped" {
				trace.Worldbook.PlacementPhase = "before_scripts"
			}
			trace.Messages = nil
			for index, message := range compiled.Messages {
				trace.Messages = append(trace.Messages, PresetMessageSource{Index: index, Role: message.Role, Source: "preset_script"})
			}
		}
	}
	if config.ToolText != nil && config.ToolText.Enabled {
		if clientDeclaresToolContract(request) {
			return nil, trace, fmt.Errorf("preset tool_text cannot override an explicit client tool_choice")
		}
		for _, tool := range compiled.Tools {
			if tool.Function.Name == config.ToolText.Name {
				return nil, trace, fmt.Errorf("preset tool_text tool name conflicts with a client tool")
			}
		}
		parameters, err := common.Marshal(map[string]any{
			"type": "object",
			"properties": map[string]any{config.ToolText.Argument: map[string]any{
				"type": "string", "description": "The complete user-visible response text.",
			}},
			"required": []string{config.ToolText.Argument},
		})
		if err != nil {
			return nil, trace, fmt.Errorf("encode preset tool parameters: %w", err)
		}
		compiled.Tools = append(compiled.Tools, dto.ToolCallRequest{
			Type: "function",
			Function: dto.FunctionRequest{
				Name:        config.ToolText.Name,
				Description: "Return the assistant's user-visible response text. This transport does not execute an external action.",
				Parameters:  parameters,
			},
		})
	}
	validationMode := 0
	var protocolPlan *presetProtocolPlan
	if config.ScriptRuntime != "" && trace.ScriptResponse != nil && !context.discoverSources {
		protocolRequest := request
		if context.ChatHistory != nil {
			explicit := *request
			explicit.Messages = context.ChatHistory
			protocolRequest = &explicit
		}
		plan, mode, err := buildPresetProtocolPlan(protocolRequest, compiled, config, trace.ScriptResponse, context.internalReplyOnly)
		if err != nil {
			return nil, trace, newResponseStageError(FailureStageToolResolution, err)
		} else if plan != nil {
			protocolPlan = plan
			trace.Protocol = &plan.audit
			trace.ScriptResponse.protocol = plan
			validationMode = mode
		}
	}
	if err := validatePresetClientToolContractWithMode(request, compiled, validationMode); err != nil {
		return nil, trace, err
	}
	if context.ChatHistory != nil {
		explicit := *request
		explicit.Messages = context.ChatHistory
		if err := validatePresetClientToolContractWithMode(&explicit, compiled, validationMode); err != nil {
			return nil, trace, err
		}
	}
	if protocolPlan != nil {
		before := len(compiled.Messages)
		if err := protocolPlan.applyRequest(compiled); err != nil {
			return nil, trace, err
		}
		if len(compiled.Messages) > before {
			for index := range trace.Messages {
				trace.Messages[index].Index++
			}
			trace.Messages = slices.Insert(trace.Messages, 0, PresetMessageSource{Index: 0, Role: "system", Source: "preset_history_context"})
		}
		trace.Protocol = &protocolPlan.audit
	}
	for warning := range macro.warnings {
		trace.Warnings = append(trace.Warnings, warning)
	}
	slices.Sort(trace.Warnings)
	if trace.Mode == "exact" && len(macro.warnings) > 0 {
		return nil, trace, fmt.Errorf("exact SillyTavern mode cannot resolve every preset macro: %s", strings.Join(trace.Warnings, "; "))
	}
	if context.ReviewMaterial != "" && trace.ReviewPlacement == "" {
		if err := InsertReviewHistory(compiled, &trace, context.ReviewMaterial); err != nil {
			return nil, trace, err
		}
	}
	delivered = true
	return compiled, trace, nil
}

func normalizeSillyTavernPostProcessing(mode string) string {
	switch mode {
	case "claude":
		return "merge"
	case "semi":
		return "semi_strict"
	case "single":
		return "single_user"
	default:
		return mode
	}
}

func validateSillyTavernTextMessages(items []presetMessage, mode string) error {
	for index, item := range items {
		if _, ok := item.message.Content.(string); !ok || item.message.Name != nil ||
			len(item.message.ToolCalls) > 0 || item.message.ToolCallId != "" || len(item.message.Tools) > 0 ||
			(item.message.Role != "system" && item.message.Role != "user" && item.message.Role != "assistant") {
			return fmt.Errorf("SillyTavern %s post-processing cannot safely reproduce structured content, named messages, or tools at message[%d]", mode, index)
		}
	}
	return nil
}

// mergeAdjacentSillyTavernRoles merges adjacent text messages with the same
// role. Callers validate structured messages before using this helper when the
// selected mode requires a text-only representation.
func mergeAdjacentSillyTavernRoles(items []presetMessage) []presetMessage {
	merged := make([]presetMessage, 0, len(items))
	for _, item := range items {
		content, ok := item.message.Content.(string)
		if len(merged) > 0 && ok && content != "" && merged[len(merged)-1].message.Role == item.message.Role {
			previous := &merged[len(merged)-1]
			if previousContent, previousOK := previous.message.Content.(string); previousOK {
				previous.message.Content = previousContent + "\n\n" + content
				previous.id += "," + item.id
				previous.source = "post_processing"
				previous.worldbookEntries = append(previous.worldbookEntries, item.worldbookEntries...)
				continue
			}
		}
		merged = append(merged, item)
	}
	return merged
}

// strictSillyTavernPostProcess mirrors SillyTavern's strict, no-tools
// postProcessPrompt: merge identical adjacent roles with two newlines, turn
// non-leading system messages into user messages, insert a user placeholder
// when needed, and merge again. Structured media and tools are rejected until
// their exact SillyTavern flatten/restore behavior can be reproduced.
func strictSillyTavernPostProcess(items []presetMessage) ([]presetMessage, error) {
	if err := validateSillyTavernTextMessages(items, "strict"); err != nil {
		return nil, err
	}
	merged := mergeAdjacentSillyTavernRoles(items)
	if len(merged) == 0 {
		merged = []presetMessage{{message: dto.Message{Role: "user", Content: "[Start a new chat]"}, source: "post_processing"}}
	}
	for index := 1; index < len(merged); index++ {
		if merged[index].message.Role == "system" {
			merged[index].message.Role = "user"
		}
	}
	if merged[0].message.Role == "system" {
		if len(merged) == 1 || merged[1].message.Role != "user" {
			merged = slices.Insert(merged, 1, presetMessage{message: dto.Message{Role: "user", Content: "[Start a new chat]"}, source: "post_processing"})
		}
	} else if merged[0].message.Role != "user" {
		merged = slices.Insert(merged, 0, presetMessage{message: dto.Message{Role: "user", Content: "[Start a new chat]"}, source: "post_processing"})
	}
	return mergeAdjacentSillyTavernRoles(merged), nil
}

// semiStrictSillyTavernPostProcess keeps an optional leading system message,
// merges adjacent roles, and normalizes later system messages to user messages.
// It intentionally does not insert a placeholder or force the first role.
func semiStrictSillyTavernPostProcess(items []presetMessage) ([]presetMessage, error) {
	if err := validateSillyTavernTextMessages(items, "semi_strict"); err != nil {
		return nil, err
	}
	merged := mergeAdjacentSillyTavernRoles(items)
	for index := 1; index < len(merged); index++ {
		if merged[index].message.Role == "system" {
			merged[index].message.Role = "user"
		}
	}
	return mergeAdjacentSillyTavernRoles(merged), nil
}

// singleUserSillyTavernPostProcess flattens all textual messages into one
// user message. Structured content and tools fail closed instead of being
// silently stringified and losing semantics.
func singleUserSillyTavernPostProcess(items []presetMessage, user, char string) ([]presetMessage, error) {
	if err := validateSillyTavernTextMessages(items, "single_user"); err != nil {
		return nil, err
	}
	parts := make([]string, 0, len(items))
	var worldbookEntries []int
	for _, item := range items {
		worldbookEntries = append(worldbookEntries, item.worldbookEntries...)
		if content := item.message.Content.(string); content != "" {
			name := ""
			if item.message.Role == "user" {
				name = user
			} else if item.message.Role == "assistant" {
				name = char
			}
			if name != "" && !strings.HasPrefix(content, name+": ") {
				content = name + ": " + content
			}
			parts = append(parts, content)
		}
	}
	if len(parts) == 0 {
		parts = append(parts, "[Start a new chat]")
	}
	return []presetMessage{{
		message:          dto.Message{Role: "user", Content: strings.Join(parts, "\n\n")},
		source:           "post_processing",
		id:               "single_user",
		worldbookEntries: worldbookEntries,
	}}, nil
}

func applySillyTavernParameters(config *dto.SillyTavernPresetConfig, preset *dto.SillyTavernPreset, request *dto.GeneralOpenAIRequest) {
	preferClient := config.ParameterPolicy == "client"
	// SillyTavern's Custom and OpenAI sources never add these sampler fields
	// to their generated request. They are source-specific fields, not generic
	// Chat Completion preset parameters (openai.js createGenerationParameters).
	allowExtendedSamplers := config.ReferenceSource != "custom" && config.ReferenceSource != "openai"
	if preset.Temperature != nil && (!preferClient || request.Temperature == nil) {
		request.Temperature = preset.Temperature
	}
	if preset.TopP != nil && (!preferClient || request.TopP == nil) {
		request.TopP = preset.TopP
	}
	if allowExtendedSamplers && preset.TopK != nil && *preset.TopK > 0 && (!preferClient || request.TopK == nil) {
		request.TopK = preset.TopK
	}
	if raw := strings.TrimSpace(string(preset.MinP)); allowExtendedSamplers && raw != "" && raw != "0" && raw != "0.0" && raw != "null" && (!preferClient || len(request.MinP) == 0) {
		request.MinP = preset.MinP
	}
	if raw := strings.TrimSpace(string(preset.RepetitionPenalty)); allowExtendedSamplers && raw != "" && raw != "1" && raw != "1.0" && raw != "null" && (!preferClient || len(request.RepetitionPenalty) == 0) {
		request.RepetitionPenalty = preset.RepetitionPenalty
	}
	if preset.FrequencyPenalty != nil && (!preferClient || request.FrequencyPenalty == nil) {
		request.FrequencyPenalty = preset.FrequencyPenalty
	}
	if preset.PresencePenalty != nil && (!preferClient || request.PresencePenalty == nil) {
		request.PresencePenalty = preset.PresencePenalty
	}
	if preset.Seed != nil && *preset.Seed >= 0 && (!preferClient || request.Seed == nil) {
		request.Seed = preset.Seed
	}
	if preset.MaxTokens != nil && (!preferClient || (request.MaxTokens == nil && request.MaxCompletionTokens == nil)) {
		request.MaxTokens = preset.MaxTokens
		if !preferClient {
			request.MaxCompletionTokens = nil
		}
	}
	// Preserve SillyTavern's omission of the default n=1 when no client n
	// exists, but do not let a client multi-candidate value survive preset
	// priority when the preset explicitly selects a single candidate.
	if preset.N != nil && (*preset.N > 1 || request.N != nil) && (!preferClient || request.N == nil) {
		request.N = preset.N
	}
	allowReasoning := config.ReferenceSource != "custom" || strings.HasPrefix(request.Model, "gpt-5") || strings.HasPrefix(request.Model, "o1") || strings.HasPrefix(request.Model, "o3") || strings.HasPrefix(request.Model, "o4") || strings.HasPrefix(request.Model, "koboldcpp/")
	if allowReasoning && preset.ReasoningEffort != "" && preset.ReasoningEffort != "auto" && (!preferClient || request.ReasoningEffort == "") {
		request.ReasoningEffort = preset.ReasoningEffort
	}
	allowVerbosity := config.ReferenceSource != "custom" || strings.HasPrefix(request.Model, "gpt-5")
	if allowVerbosity && len(preset.Verbosity) > 0 && strings.TrimSpace(string(preset.Verbosity)) != `"auto"` && (!preferClient || len(request.Verbosity) == 0) {
		request.Verbosity = preset.Verbosity
	}
}

func (m *presetMacroContext) expand(input string, depth int) string {
	if depth > 16 || len(input) > 8<<20 {
		m.warnings["macro expansion limit reached"] = true
		return input
	}
	if !strings.Contains(input, "{{") && !strings.Contains(input, "<") {
		return input
	}
	group := m.char
	if value, ok := m.markers["group"]; ok {
		group = value
	}
	legacyValues := map[string]string{"<USER>": m.user, "<BOT>": m.char, "<CHAR>": m.char, "<GROUP>": group, "<CHARIFNOTGROUP>": group}
	expandedBytes := len(input)
	for _, index := range sillyTavernLegacyMacro.FindAllStringIndex(input, -1) {
		expandedBytes += len(legacyValues[strings.ToUpper(input[index[0]:index[1]])]) - (index[1] - index[0])
		if expandedBytes > maxSillyTavernExpansionBytes {
			m.warnings["macro expansion limit reached"] = true
			return input
		}
	}
	input = sillyTavernLegacyMacro.ReplaceAllStringFunc(input, func(token string) string {
		return legacyValues[strings.ToUpper(token)]
	})
	rawInput := input
	var result strings.Builder
	write := func(value string) {
		if len(value) > maxSillyTavernExpansionBytes-result.Len() {
			m.warnings["macro expansion limit reached"] = true
			return
		}
		result.WriteString(value)
	}
	for len(input) > 0 {
		if result.Len() > 8<<20 {
			m.warnings["macro expansion limit reached"] = true
			return result.String()
		}
		start := strings.Index(input, "{{")
		if start < 0 {
			write(input)
			break
		}
		write(input[:start])
		offset := len(rawInput) - len(input) + start
		input = input[start+2:]
		level := 1
		end := -1
		for i := 0; i+1 < len(input); i++ {
			if input[i:i+2] == "{{" {
				level++
				i++
			} else if input[i:i+2] == "}}" {
				level--
				if level == 0 {
					end = i
					break
				}
				i++
			}
		}
		if end < 0 {
			write("{{")
			write(input)
			break
		}
		body := input[:end]
		input = input[end+2:]
		name, args := strings.TrimLeft(body, " \t\r\n"), ""
		// Parse only the header: an argument's nested macro may itself contain
		// "::", which must not be mistaken for the outer macro separator.
		if separator := strings.IndexAny(name, ": \t\r\n"); separator >= 0 {
			name, args = name[:separator], strings.TrimLeft(name[separator:], " \t\r\n")
			if rest, ok := strings.CutPrefix(args, "::"); ok {
				args = rest
			} else if rest, ok := strings.CutPrefix(args, ":"); ok {
				args = rest
			}
		}
		if value, ok := m.manual[strings.TrimSpace(name)]; ok && args == "" {
			write(value)
			continue
		}
		macroName := strings.ToLower(strings.TrimSpace(name))
		if value, ok := m.values[macroName]; ok && args == "" {
			write(value)
			continue
		}
		if utcMatch := sillyTavernUTCTime.FindStringSubmatch(macroName); len(utcMatch) == 2 {
			offset, err := strconv.Atoi(utcMatch[1])
			if err == nil && offset >= -23 && offset <= 23 {
				location := time.FixedZone("UTC", offset*60*60)
				write(m.now.In(location).Format("15:04"))
				continue
			}
		}
		variables := m.vars
		switch macroName {
		case "setglobalvar", "addglobalvar", "incglobalvar", "decglobalvar":
			// Global means visible to every hook in this request, never a
			// process-wide or cross-conversation store.
			if m.globalVars == nil {
				m.globalVars = make(map[string]string)
			}
			variables = m.globalVars
			macroName = strings.Replace(macroName, "global", "", 1)
		}
		switch macroName {
		case "user":
			if m.user == "" {
				m.warnings["{{user}} has no value; set the channel user or request context"] = true
			}
			write(m.user)
		case "char":
			if m.char == "" {
				m.warnings["{{char}} has no value; set the channel character or request context"] = true
			}
			write(m.char)
		case "lastusermessage":
			if m.lastUserMessage == "" {
				m.warnings["{{lastUserMessage}} has no plain-text user message in the request context"] = true
			} else {
				m.lastUserExpansions++
			}
			write(m.lastUserMessage)
		case "lastmessage":
			write(m.lastMessage)
		case "lastcharmessage":
			write(m.lastCharMessage)
		case "input":
			write(m.input)
		case "model":
			write(m.model)
		case "group", "charifnotgroup":
			if group, ok := m.markers["group"]; ok {
				write(group)
			} else {
				write(m.char)
			}
		case "lastgenerationtype":
			write("normal") // This compiler only handles normal chat generation.
		case "allchatrange":
			if m.chatCount > 0 {
				write(fmt.Sprintf("0-%d", m.chatCount-1))
			}
		case "isodate", "date":
			write(m.now.Format("2006-01-02"))
		case "isotime", "time":
			write(m.now.Format("15:04"))
		case "datetimeformat":
			if format := strings.TrimSpace(args); format != "" {
				write(formatSillyTavernDate(m.now, format))
			}
		case "timediff":
			first, second, ok := strings.Cut(m.expand(args, depth+1), "::")
			time1, ok1 := parseSillyTavernDate(first, m.now.Location())
			time2, ok2 := parseSillyTavernDate(second, m.now.Location())
			if ok && ok1 && ok2 {
				write(humanizeSillyTavernDuration(time1.Sub(time2)))
			} else {
				m.warnings["timeDiff requires two valid ISO dates or date/time values"] = true
				write("{{" + body + "}}")
			}
		case "weekday":
			write(m.now.Weekday().String())
		case "newline":
			write("\n")
		case "noop":
			// Intentionally expands to an empty string.
		case "uuid":
			var id [16]byte
			if _, err := rand.Read(id[:]); err != nil {
				m.warnings["random number source unavailable"] = true
				write("{{" + body + "}}")
				break
			}
			id[6] = (id[6] & 0x0f) | 0x40
			id[8] = (id[8] & 0x3f) | 0x80
			write(fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:]))
		case "reverse":
			write(reverseSillyTavernString(m.expand(args, depth+1)))
		case "scenario", "description", "personality", "persona", "charprompt", "charjailbreak", "charinstruction", "charversion", "char_version", "chardepthprompt", "creatornotes", "mesexamples", "mesexamplesraw":
			key := map[string]string{
				"scenario": "scenario", "description": "charDescription", "personality": "charPersonality",
				"persona": "personaDescription", "charprompt": "charPrompt", "charjailbreak": "charJailbreak",
				"charinstruction": "charJailbreak", "charversion": "charVersion", "char_version": "charVersion",
				"chardepthprompt": "charDepthPrompt", "creatornotes": "creatorNotes",
				"mesexamples": "mesExamples", "mesexamplesraw": "mesExamplesRaw",
			}[macroName]
			if value, ok := m.markers[key]; ok {
				write(value)
			} else {
				m.warnings["macro requires request context marker: "+key] = true
				write("{{" + body + "}}")
			}
		case "setvar":
			key, value, ok := strings.Cut(args, "::")
			if ok {
				variables[strings.TrimSpace(key)] = m.expand(value, depth+1)
			}
		case "addvar":
			key, value, ok := strings.Cut(args, "::")
			if ok {
				value = m.expand(value, depth+1)
				key = strings.TrimSpace(key)
				current := variables[key]
				var array []any
				if common.Unmarshal([]byte(current), &array) == nil && array != nil {
					array = append(array, value)
					encoded, err := common.Marshal(array)
					if err != nil || len(encoded) > maxSillyTavernExpansionBytes {
						m.warnings["macro expansion limit reached"] = true
						return result.String()
					}
					variables[key] = string(encoded)
					break
				}
				currentNumber, currentError := strconv.ParseFloat(current, 64)
				valueNumber, valueError := strconv.ParseFloat(value, 64)
				if current == "" {
					currentNumber, currentError = 0, nil
				}
				if currentError == nil && valueError == nil && !math.IsNaN(currentNumber+valueNumber) && !math.IsInf(currentNumber+valueNumber, 0) {
					variables[key] = strconv.FormatFloat(currentNumber+valueNumber, 'f', -1, 64)
				} else {
					if len(current) > maxSillyTavernExpansionBytes || len(value) > maxSillyTavernExpansionBytes-len(current) {
						m.warnings["macro expansion limit reached"] = true
						return result.String()
					}
					variables[key] = current + value
				}
			}
		case "getvar":
			write(m.vars[strings.TrimSpace(args)])
		case "incvar", "decvar":
			key := strings.TrimSpace(args)
			current := float64(0)
			if value := variables[key]; value != "" {
				var err error
				current, err = strconv.ParseFloat(value, 64)
				if err != nil || math.IsNaN(current) || math.IsInf(current, 0) {
					m.warnings["increment/decrement requires a numeric variable: "+key] = true
					write("{{" + body + "}}")
					break
				}
			}
			if macroName == "incvar" {
				current++
			} else {
				current--
			}
			variables[key] = strconv.FormatFloat(current, 'f', -1, 64)
			write(variables[key])
		case "getglobalvar":
			if value, ok := m.globalVars[strings.TrimSpace(args)]; ok {
				write(value)
			} else {
				m.warnings["global variable requires explicit request context: "+strings.TrimSpace(args)] = true
				write("{{" + body + "}}")
			}
		case "random":
			choices := splitSillyTavernMacroList(m.expand(args, depth+1))
			if len(choices) > 0 {
				index, err := rand.Int(rand.Reader, big.NewInt(int64(len(choices))))
				if err == nil {
					write(choices[index.Int64()])
				} else {
					m.warnings["random number source unavailable"] = true
					write("{{" + body + "}}")
				}
			}
		case "pick":
			choices := splitSillyTavernMacroList(m.expand(args, depth+1))
			if len(choices) > 0 {
				// Stable choices are supported, but the gateway cannot reproduce
				// a browser's cached seedrandom chat hash or its PRNG sequence.
				m.warnings["pick is deterministic in New API but does not reproduce SillyTavern's seedrandom sequence"] = true
				if m.chatID == "" {
					m.warnings["pick uses content-only seed; supply chat_id for chat-scoped stable choices"] = true
				}
				seed := sha256.Sum256([]byte(fmt.Sprintf("%s\x00%s\x00%d", m.chatID, rawInput, offset)))
				index := binary.BigEndian.Uint64(seed[:8]) % uint64(len(choices))
				write(choices[index])
			}
		case "roll", "dice":
			if value, ok := rollSillyTavernDice(m.expand(strings.TrimSpace(args), depth+1), &m.rollsRemaining); ok {
				write(strconv.FormatInt(value, 10))
			} else {
				if m.rollsRemaining == 0 {
					m.warnings["dice macro execution budget exceeded"] = true
				}
				m.warnings["unsupported dice macro: "+strings.TrimSpace(args)] = true
				write("{{")
				write(body)
				write("}}")
			}
		case "trim":
			write("{{trim}}")
		case "//":
		default:
			if strings.HasPrefix(body, "//") {
				break
			}
			// Explicit context markers also support extension/instruct macros,
			// without exposing server-global state or executing preset code.
			if args == "" {
				found := false
				for key, value := range m.markers {
					if strings.EqualFold(key, macroName) {
						write(value)
						found = true
						break
					}
				}
				if found {
					break
				}
			}
			m.warnings["unsupported macro: "+name] = true
			write("{{")
			write(body)
			write("}}")
		}
	}
	return sillyTavernTrimMacro.ReplaceAllString(result.String(), "")
}

func rollSillyTavernDice(formula string, remaining *int64) (int64, bool) {
	match := sillyTavernDice.FindStringSubmatch(strings.ReplaceAll(formula, " ", ""))
	if match == nil {
		return 0, false
	}
	count := int64(1)
	if match[1] != "" {
		parsed, err := strconv.ParseInt(match[1], 10, 64)
		if err != nil || parsed < 1 || parsed > 1000 {
			return 0, false
		}
		count = parsed
	}
	sideText := match[2]
	if match[4] != "" {
		sideText = match[4] // {{roll N}} is shorthand for 1dN.
	}
	sides, err := strconv.ParseInt(sideText, 10, 64)
	if err != nil || sides < 1 || sides > 100_000_000 {
		return 0, false
	}
	modifier := int64(0)
	if match[3] != "" {
		modifier, err = strconv.ParseInt(match[3], 10, 64)
		if err != nil || (modifier > 0 && count*sides > math.MaxInt64-modifier) {
			return 0, false
		}
	}
	if remaining != nil {
		if count > *remaining {
			*remaining = 0
			return 0, false
		}
		*remaining -= count
	}
	total := modifier
	for range count {
		roll, err := rand.Int(rand.Reader, big.NewInt(sides))
		if err != nil {
			return 0, false
		}
		total += roll.Int64() + 1
	}
	return total, true
}

func splitSillyTavernMacroList(value string) []string {
	if strings.Contains(value, "::") {
		return strings.Split(value, "::")
	}
	value = strings.ReplaceAll(value, `\,`, "\x00")
	parts := strings.Split(value, ",")
	for index := range parts {
		parts[index] = strings.TrimSpace(strings.ReplaceAll(parts[index], "\x00", ","))
	}
	return parts
}

func reverseSillyTavernString(value string) string {
	runes := []rune(value)
	for left, right := 0, len(runes)-1; left < right; left, right = left+1, right-1 {
		runes[left], runes[right] = runes[right], runes[left]
	}
	return string(runes)
}

// Format the common Moment tokens individually: converting a whole format to
// a Go layout would also reinterpret literal digits and bracketed text.
func formatSillyTavernDate(now time.Time, format string) string {
	tokens := []struct{ token, layout string }{
		{"YYYY", "2006"}, {"MMMM", "January"}, {"dddd", "Monday"},
		{"MMM", "Jan"}, {"ddd", "Mon"}, {"SSS", "000"},
		{"YY", "06"}, {"MM", "01"}, {"DD", "02"}, {"HH", "15"}, {"hh", "03"},
		{"mm", "04"}, {"ss", "05"}, {"ZZ", "-0700"}, {"SS", "00"},
		{"M", "1"}, {"D", "2"}, {"H", "15"}, {"h", "3"}, {"m", "4"},
		{"s", "5"}, {"A", "PM"}, {"a", "pm"}, {"Z", "-07:00"}, {"S", "0"},
	}
	var output strings.Builder
	for len(format) > 0 {
		if strings.HasPrefix(format, "[") {
			if literal, rest, ok := strings.Cut(format[1:], "]"); ok {
				output.WriteString(literal)
				format = rest
				continue
			}
		}
		if strings.HasPrefix(format, "X") {
			output.WriteString(strconv.FormatInt(now.Unix(), 10))
			format = format[1:]
			continue
		}
		if strings.HasPrefix(format, "x") {
			output.WriteString(strconv.FormatInt(now.UnixMilli(), 10))
			format = format[1:]
			continue
		}
		if strings.HasPrefix(format, "d") && !strings.HasPrefix(format, "ddd") {
			if strings.HasPrefix(format, "dd") {
				output.WriteString(now.Weekday().String()[:2])
				format = format[2:]
			} else {
				output.WriteString(strconv.Itoa(int(now.Weekday())))
				format = format[1:]
			}
			continue
		}
		matched := false
		for _, token := range tokens {
			if rest, ok := strings.CutPrefix(format, token.token); ok {
				if token.token == "H" {
					output.WriteString(strconv.Itoa(now.Hour()))
				} else if strings.HasPrefix(token.token, "S") {
					milliseconds := fmt.Sprintf("%03d", now.Nanosecond()/1_000_000)
					output.WriteString(milliseconds[:len(token.token)])
				} else {
					output.WriteString(now.Format(token.layout))
				}
				format = rest
				matched = true
				break
			}
		}
		if !matched {
			output.WriteByte(format[0])
			format = format[1:]
		}
	}
	return output.String()
}

func parseSillyTavernDate(value string, location *time.Location) (time.Time, bool) {
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02 15:04:05", "2006-01-02 15:04", "2006-01-02", "2006-01-02T15:04:05", "2006-01-02T15:04"} {
		if parsed, err := time.ParseInLocation(layout, strings.TrimSpace(value), location); err == nil {
			return parsed, true
		}
	}
	return time.Time{}, false
}

// Moment's default English relative-time thresholds. The gateway deliberately
// uses a stable language instead of depending on the administrator's locale.
func humanizeSillyTavernDuration(duration time.Duration) string {
	seconds := math.Round(math.Abs(duration.Seconds()))
	minutes := math.Round(seconds / 60)
	hours := math.Round(seconds / 3600)
	days := math.Round(seconds / 86400)
	months := math.Round(days * 4800 / 146097)
	years := math.Round(days * 400 / 146097)
	var text string
	switch {
	case seconds < 45:
		text = "a few seconds"
	case minutes <= 1:
		text = "a minute"
	case minutes < 45:
		text = fmt.Sprintf("%.0f minutes", minutes)
	case hours <= 1:
		text = "an hour"
	case hours < 22:
		text = fmt.Sprintf("%.0f hours", hours)
	case days <= 1:
		text = "a day"
	case days < 26:
		text = fmt.Sprintf("%.0f days", days)
	case months <= 1:
		text = "a month"
	case months < 11:
		text = fmt.Sprintf("%.0f months", months)
	case years <= 1:
		text = "a year"
	default:
		text = fmt.Sprintf("%.0f years", years)
	}
	if duration > 0 {
		return "in " + text
	}
	return text + " ago"
}

// DecodeSillyTavernContext reads an optional structured context without
// adding it to an upstream DTO. Unknown client fields remain untouched.
func DecodeSillyTavernContext(reader io.Reader) (SillyTavernContext, error) {
	var envelope struct {
		Context json.RawMessage `json:"_sillytavern_context"`
	}
	var context SillyTavernContext
	if err := common.DecodeJson(reader, &envelope); err != nil {
		return context, err
	}
	if len(envelope.Context) > 0 {
		if err := common.Unmarshal(envelope.Context, &context); err != nil {
			return context, err
		}
	}
	return context, nil
}
func newPresetMacroContext(config *dto.SillyTavernPresetConfig, preset *dto.SillyTavernPreset, request *dto.GeneralOpenAIRequest, context SillyTavernContext, chat []dto.Message) (presetMacroContext, error) {
	if config == nil {
		config = &dto.SillyTavernPresetConfig{}
	}
	if preset == nil {
		preset = &dto.SillyTavernPreset{}
	}
	if context.User == "" {
		context.User = config.User
	}
	if context.Char == "" {
		context.Char = config.Char
	}
	lastUserMessage := context.LastUserMessage
	if lastUserMessage == "" {
		for index := len(chat) - 1; index >= 0; index-- {
			if chat[index].Role == "user" {
				if content, ok := chat[index].Content.(string); ok {
					lastUserMessage = content
				}
				break
			}
		}
	}
	now := context.Now
	if now.IsZero() {
		now = time.Now()
	}
	if config.TimeZone != "" {
		location, _ := time.LoadLocation(config.TimeZone) // validated by ParseAndValidate
		now = now.In(location)
	}
	lastMessage, lastCharMessage := "", ""
	foundLastMessage, foundLastCharMessage := false, false
	lastMessageID := ""
	for index := len(chat) - 1; index >= 0; index-- {
		content, ok := chat[index].Content.(string)
		if !ok {
			continue
		}
		if !foundLastMessage {
			lastMessage = content
			lastMessageID = strconv.Itoa(index)
			foundLastMessage = true
		}
		if !foundLastCharMessage && chat[index].Role == "assistant" {
			lastCharMessage = content
			foundLastCharMessage = true
		}
		if foundLastMessage && foundLastCharMessage {
			break
		}
	}
	macro := presetMacroContext{
		requestContext: context.RequestContext,
		user:           context.User, char: context.Char, model: request.Model, chatID: context.ChatID,
		input: lastUserMessage, lastMessage: lastMessage, lastUserMessage: lastUserMessage,
		lastCharMessage: lastCharMessage, chatCount: len(chat), markers: context.Markers,
		rollsRemaining: 10_000,
		vars:           make(map[string]string), globalVars: maps.Clone(context.GlobalVariables),
		values: make(map[string]string), warnings: make(map[string]bool), manual: config.MacroValues, now: now,
	}
	if context.Input != nil {
		macro.input = *context.Input
	}
	macro.values["lastmessageid"] = lastMessageID
	// These are request-local limits, not inferred provider capacities.
	var limits struct {
		Context *int64 `json:"openai_max_context"`
	}
	if err := common.Unmarshal(config.Preset, &limits); len(config.Preset) > 0 && err != nil {
		return presetMacroContext{}, err
	}
	responseLimit := request.MaxTokens
	if request.MaxCompletionTokens != nil {
		responseLimit = request.MaxCompletionTokens
	}
	if preset.MaxTokens != nil && (config.ParameterPolicy != "client" || responseLimit == nil) {
		responseLimit = preset.MaxTokens
	}
	if responseLimit != nil {
		macro.values["maxresponse"] = strconv.FormatUint(uint64(*responseLimit), 10)
		macro.values["maxresponsetokens"] = macro.values["maxresponse"]
	}
	if limits.Context != nil && *limits.Context > 0 {
		macro.values["maxcontext"] = strconv.FormatInt(*limits.Context, 10)
		macro.values["maxcontexttokens"] = macro.values["maxcontext"]
		if responseLimit != nil && uint64(*responseLimit) <= uint64(*limits.Context) {
			macro.values["maxprompt"] = strconv.FormatInt(*limits.Context-int64(*responseLimit), 10)
			macro.values["maxprompttokens"] = macro.values["maxprompt"]
		}
	}
	for key, value := range context.MacroValues {
		macro.values[strings.ToLower(key)] = value
	}
	for key, value := range context.Variables {
		macro.vars[key] = value
	}

	return macro, nil
}
