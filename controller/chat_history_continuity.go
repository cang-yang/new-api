package controller

import (
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
)

const historyEvidenceVersion = 2

// Newest first. Never use preview text, punctuation folding, whitespace
// collapsing, model similarity, or time proximity as evidence.
func historyExchangeTails(messages []any, r historyRecord) (before, after []string) {
	last, _ := messages[len(messages)-1].(map[string]any)
	if last["role"] != "user" {
		return
	}
	type entry struct {
		role, hash string
		size       int
	}
	var tail []entry
	add := func(role, name, text string) {
		text = strings.ReplaceAll(text, "\r\n", "\n")
		if role == "assistant" {
			text = strings.Trim(text, "\n")
		}
		// Hash each field separately so user-controlled delimiters cannot collide.
		tail = append(tail, entry{role, historyTextSignature(role + historyTextSignature(name) + historyTextSignature(text)), utf8.RuneCountInString(strings.TrimSpace(text))})
	}
	// Up to three exchanges plus the current user. Unknown structures are
	// barriers, not messages to silently drop from either side.
	for i := len(messages) - 1; i >= 0 && len(tail) < 7; i-- {
		m, _ := messages[i].(map[string]any)
		role, _ := m["role"].(string)
		if role == "system" || role == "developer" {
			continue
		}
		if role != "user" && role != "assistant" {
			return
		}
		text, ok := historyPlainText(m["content"])
		name, named := m["name"].(string)
		if !ok || !(len(m) == 2 || len(m) == 3 && named) {
			return
		}
		add(role, name, text)
	}
	keys := func(a []entry) []string {
		if len(a) < 2 || a[0].role != "assistant" || a[1].role != "user" || a[0].size < 16 || a[1].size == 0 || a[0].size+a[1].size < 32 {
			return nil
		}
		v := make([]string, 0, min(len(a), 6))
		for _, p := range a[:min(len(a), 6)] {
			v = append(v, p.hash)
		}
		return v
	}
	if len(tail) == 0 {
		return
	}
	before = keys(tail[1:])
	if r.Complete && !r.Failed && r.deliveredText != "" {
		old := tail
		tail = nil
		add("assistant", "", r.deliveredText)
		after = keys(append(tail, old...))
	}
	return
}

// Bind tool results to the actual assistant call set, not to common names
// such as "search". No tool arguments or IDs are persisted in clear text.
func historyToolSignature(m map[string]any) (string, map[string]bool) {
	calls, _ := m["tool_calls"].([]any)
	if len(calls) == 0 || len(calls) > 64 {
		return "", nil
	}
	ids := make(map[string]bool, len(calls))
	var signatures []string
	for _, v := range calls {
		call, _ := v.(map[string]any)
		id, _ := call["id"].(string)
		fn, _ := call["function"].(map[string]any)
		name, _ := fn["name"].(string)
		args, ok := fn["arguments"].(string)
		if call["type"] != "function" || id == "" || ids[id] || name == "" || !ok {
			return "", nil
		}
		ids[id] = true
		b, _ := common.Marshal([]string{id, name, args})
		signatures = append(signatures, historyTextSignature(string(b)))
	}
	slices.Sort(signatures)
	return historyTextSignature(strings.Join(signatures, "")), ids
}

func historyToolContinuation(messages []any) string {
	pending := map[string]bool{}
	for i := len(messages) - 1; i >= 0; i-- {
		m, _ := messages[i].(map[string]any)
		switch m["role"] {
		case "tool":
			id, _ := m["tool_call_id"].(string)
			if id == "" || pending[id] || len(pending) >= 64 {
				return ""
			}
			pending[id] = true
		case "assistant":
			if len(pending) == 0 {
				return ""
			}
			hash, ids := historyToolSignature(m)
			if len(ids) != len(pending) {
				return ""
			}
			for id := range pending {
				if !ids[id] {
					return ""
				}
			}
			return hash
		default:
			return ""
		}
	}
	return ""
}

// Match completed SSE tool calls to their client-side structured history.
// Arguments can span unrelated chunks; do not infer anything from a prefix.
func historyStreamToolSignature(body string) string {
	type call struct {
		ID, Type, Name string
		Arguments      strings.Builder
	}
	calls := map[int]*call{}
	stopped, done := false, false
	for line := range strings.SplitSeq(body, "\n") {
		data, ok := strings.CutPrefix(line, "data:")
		if !ok {
			continue
		}
		data = strings.TrimSpace(data)
		if done {
			return ""
		}
		if data == "[DONE]" {
			done = true
			continue
		}
		var frame struct {
			Error   any
			Choices []struct {
				Index  int
				Finish string `json:"finish_reason"`
				Delta  struct {
					Calls []struct {
						Index    *int
						ID, Type string
						Function struct{ Name, Arguments string }
					} `json:"tool_calls"`
				}
			}
		}
		if common.UnmarshalJsonStr(data, &frame) != nil || frame.Error != nil || len(frame.Choices) > 1 {
			return ""
		}
		for _, choice := range frame.Choices {
			if stopped || choice.Index != 0 || choice.Finish != "" && choice.Finish != "tool_calls" {
				return ""
			}
			for _, part := range choice.Delta.Calls {
				if part.Index == nil || *part.Index < 0 || *part.Index >= 64 {
					return ""
				}
				v := calls[*part.Index]
				if v == nil {
					v = &call{}
					calls[*part.Index] = v
				}
				if part.ID != "" {
					if v.ID != "" && v.ID != part.ID {
						return ""
					}
					v.ID = part.ID
				}
				if part.Type != "" {
					if part.Type != "function" {
						return ""
					}
					v.Type = part.Type
				}
				v.Name += part.Function.Name
				v.Arguments.WriteString(part.Function.Arguments)
			}
			stopped = choice.Finish == "tool_calls"
		}
	}
	if !done || !stopped {
		return ""
	}
	entries := make([]any, 0, len(calls))
	for i := range len(calls) {
		v := calls[i]
		if v == nil {
			return ""
		}
		entries = append(entries, map[string]any{"function": map[string]any{"name": v.Name, "arguments": v.Arguments.String()}, "type": v.Type, "id": v.ID})
	}
	sig, _ := historyToolSignature(map[string]any{"tool_calls": entries})
	return sig
}
