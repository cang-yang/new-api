package service

import (
	"slices"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
)

// HistoryIntegrity is evidence about text at the compilation boundary, not
// proof of provider delivery. Never attach chat text or reversible identifiers.
type HistoryIntegrity struct {
	PresetLastUserExpansions int    `json:"preset_last_user_expansions,omitempty"`
	Inputs                   int    `json:"inputs"`
	ExactInputs              int    `json:"exact_inputs"`
	ChangedRole              string `json:"changed_role,omitempty"`
	ChangeStage              string `json:"change_stage,omitempty"`
	SendChanges              int    `json:"send_changes"`
	Protocol                 string `json:"protocol,omitempty"`
	OriginalMessages         int    `json:"original_messages"`
	EffectiveMessages        int    `json:"effective_messages"`
	Explicit                 bool   `json:"explicit"`
	Replies                  int    `json:"replies"`
	Exact                    int    `json:"exact"`
	ToolReplies              int    `json:"tool_replies"`
	LatestInput              string `json:"latest_input"`
	Status                   string `json:"status"`
	ChangedTurn              int    `json:"changed_turn,omitempty"`
	SourceChars              int    `json:"source_chars,omitempty"`
	ResultChars              int    `json:"result_chars,omitempty"`
}

type historyTurn struct{ role, text string }

func historyText(messages []dto.Message, sources []PresetMessageSource) ([]historyTurn, bool) {
	turns := make([]historyTurn, 0, len(messages))
	complete := true
	for i := range messages {
		m := &messages[i]
		if i < len(sources) && sources[i].Source != "chat_history" && sources[i].Source != "preset_script" {
			continue
		}
		if clientToolConversationMessage(*m) {
			complete = false
			continue
		}
		if m.Role != "user" && m.Role != "assistant" {
			continue
		}
		if _, ok := m.Content.(string); !ok {
			complete = false
		}
		turns = append(turns, historyTurn{m.Role, m.StringContent()})
	}
	return turns, complete
}

// Only read a declared reply path, or an unambiguous single string field.
// This is a diagnostic projection, never an approval to deliver the field.
func historyReply(fnName, args string, response *PresetScriptResponse) (string, bool) {
	var obj map[string]any
	if common.UnmarshalJsonStr(args, &obj) != nil {
		return "", false
	}
	if response.protocol != nil {
		if src, ok := response.protocol.containers[fnName]; ok && src.ArgumentPointer != nil {
			v, err := replyPointer(obj, *src.ArgumentPointer)
			text, ok := v.(string)
			return text, ok && err == nil
		}
	}
	if response.historyMode == registryMode {
		if field := registryReplyField(fnName); field != "" {
			if s, ok := obj[field].(string); ok {
				return s, true
			}
		}
	}
	if len(obj) == 1 {
		for _, value := range obj {
			s, ok := value.(string)
			return s, ok
		}
	}
	return "", false
}

// Only recognize complete, preset-owned call/result pairs. Never count a
// client's business tool arguments, a draft or an arbitrary prompt substring.
func inspectChatHistory(plan *AdaptationBasePlan, result *dto.GeneralOpenAIRequest, trace *PresetCompileTrace, explicit bool) *HistoryIntegrity {
	source := plan.Matched.Messages
	report := &HistoryIntegrity{OriginalMessages: len(plan.Original.Messages), EffectiveMessages: len(source), Explicit: explicit, LatestInput: "absent", Status: "completed"}
	report.PresetLastUserExpansions = trace.presetLastUserExpansions
	expected, complete := historyText(source, nil)
	var last, delivered, first string
	for i, m := range expected {
		if m.role == "user" {
			if i == 0 {
				first = m.text
			}
			last = m.text
			report.Inputs++
		} else {
			report.Replies++
		}
	}
	response := trace.ScriptResponse
	stage := trace.preHookChange
	if stage == "" {
		stage = "assembly"
		if response != nil && response.requestMessagesChanged {
			stage = "script"
		}
	}
	var observed []historyTurn
	registry := response != nil && response.historyMode == registryMode && response.historyTools["context"]
	proseEnd := len(result.Messages)
	report.Protocol = "chat"
	if registry {
		report.Protocol = registryMode
		// Only a JSON-equivalent native suffix can contribute follow-up text.
		// Keep the overall status conservative for tool/media conversations.
		if start := slices.IndexFunc(source, clientToolConversationMessage); start >= 0 {
			tail := source[start:]
			at := len(result.Messages) - len(tail)
			if at >= 0 && slices.EqualFunc(tail, result.Messages[at:], func(a, b dto.Message) bool {
				return samePresetValue(a, b)
			}) {
				proseEnd = at
			}
		}
	}
	for i := range proseEnd {
		m := &result.Messages[i]
		if i < len(trace.Messages) && trace.Messages[i].Source != "chat_history" && trace.Messages[i].Source != "preset_script" {
			continue
		}
		// In a registry transcript even the opening user role is a script
		// instruction. Only paired history tools carry the real turns.
		if !registry && (m.Role == "user" || m.Role == "assistant") && !clientToolConversationMessage(*m) {
			if _, ok := m.Content.(string); !ok {
				complete = false
			}
			observed = append(observed, historyTurn{m.Role, m.StringContent()})
			continue
		}
		if m.Role != "assistant" || len(m.ToolCalls) == 0 || response == nil || i+1 >= proseEnd {
			continue
		}
		next := result.Messages[i+1]
		if next.Role != "tool" || next.ToolCallId == "" {
			continue
		}
		calls := m.ParseToolCalls()
		if len(calls) != 1 || calls[0].ID != next.ToolCallId {
			continue
		}
		fn := calls[0].Function
		var data struct {
			Input *string `json:"user_input"`
		}
		switch {
		case response.boundTools[fn.Name]:
			text, ok := historyReply(fn.Name, fn.Arguments, response)
			if !ok {
				complete = false
				continue
			}
			observed = append(observed, historyTurn{"assistant", text})
			report.ToolReplies++
			if !registry {
				report.Protocol = "tool_history"
			}
		case registry && fn.Name == "context":
			var query struct {
				Query string `json:"query"`
			}
			if common.UnmarshalJsonStr(fn.Arguments, &query) != nil {
				complete = false
				continue
			}
			if query.Query == "init_world" && report.Replies > 0 && registryOpening(next.StringContent(), first) {
				observed = append(observed, historyTurn{"user", first})
			}
			if query.Query != "sync" {
				continue
			}
		default:
			continue
		}
		if common.UnmarshalJsonStr(next.StringContent(), &data) == nil && data.Input != nil {
			observed = append(observed, historyTurn{"user", *data.Input})
		}
	}
	if proseEnd < len(result.Messages) {
		nativeTurns, _ := historyText(result.Messages[proseEnd:], nil)
		observed = append(observed, nativeTurns...)
	}
	for _, m := range observed {
		if m.role == "user" {
			delivered = m.text
		}
	}
	if !complete {
		report.Status = "unverified"
	}
	if last != "" {
		report.LatestInput = "unverified"
		if delivered == last {
			report.LatestInput = "exact"
		} else {
			report.Status = "unverified"
		}
	} else {
		report.Status = "unverified"
	}
	// A rewritten script may generate extra opening turns or combine turns.
	// Compare ordered replies only when alignment is unambiguous.
	if !slices.EqualFunc(expected, observed, func(a, b historyTurn) bool { return a.role == b.role }) {
		report.Status = "unverified"
		report.ChangeStage = stage
		return report
	}
	counts := map[string]int{}
	for i, turn := range expected {
		counts[turn.role]++
		if turn == observed[i] {
			if turn.role == "user" {
				report.ExactInputs++
			} else {
				report.Exact++
			}
			continue
		}
		if report.ChangedTurn == 0 {
			report.ChangedRole = turn.role
			report.ChangedTurn = counts[turn.role]
			report.ChangeStage = stage
			report.SourceChars = utf8.RuneCountInString(turn.text)
			report.ResultChars = utf8.RuneCountInString(observed[i].text)
		}
		report.Status = "changed"
	}
	return report
}
