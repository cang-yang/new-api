package controller

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"github.com/QuantumNous/new-api/common"
)

// These transient events describe what the client actually exchanged. An
// unrecognised item interrupts continuity; never join its neighbours together.
type historyEvent struct{ Role, Name, Text, Media, ID, Args string }
type historyEvents struct {
	Messages, Reply []historyEvent
	ResponseID      string
	Complete        bool
}

func historyIndex(item map[string]any) int {
	n, ok := item["index"].(json.Number)
	if !ok {
		if f, ok := item["index"].(float64); ok && float64(int(f)) == f {
			return int(f)
		}
		return -1
	}
	i, err := strconv.Atoi(string(n))
	if err != nil {
		return -1
	}
	return i
}

// Reassemble a single client stream into the same structure as a non-stream
// reply. A transport-level complete capture alone does not imply success.
func historyStreamOutput(body string) map[string]any {
	var protocol, id string
	var done bool
	var output map[string]any
	var chat historyChatStream
	var claude historyClaudeStream
	var parts []any
	for line := range strings.SplitSeq(body, "\n") {
		data, ok := strings.CutPrefix(line, "data:")
		if !ok {
			continue
		}
		data = strings.TrimSpace(data)
		if done {
			return nil
		}
		if data == "[DONE]" {
			done = true
			continue
		}
		var frame map[string]any
		if common.UnmarshalPreservingNumbers([]byte(data), &frame) != nil || frame["error"] != nil {
			return nil
		}
		kind := historyString(frame["type"])
		var current, currentID string
		switch {
		case kind == "codex.response.metadata" || kind == "responsesapi.websocket_timing":
			// Responses clients may include transport metadata before creation
			// and timing events before completion. Neither delivers an answer.
			if output != nil || protocol != "" && protocol != "responses" || frame["response"] != nil || frame["choices"] != nil || frame["delta"] != nil {
				return nil
			}
			protocol = "responses"
			continue
		case strings.HasPrefix(kind, "response."):
			response, _ := frame["response"].(map[string]any)
			current, currentID = "responses", historyString(response["id"])
			if output != nil || kind == "response.failed" || kind == "response.incomplete" || kind == "response.cancelled" || response["error"] != nil {
				return nil
			}
			if kind == "response.done" && response["status"] != "completed" {
				return nil
			}
			if kind == "response.completed" || kind == "response.done" {
				if response["output"] == nil {
					return nil
				}
				output = response
			}
		case frame["choices"] != nil:
			current, currentID = "chat", historyString(frame["id"])
			if !chat.add(frame) {
				return nil
			}
		case frame["candidates"] != nil:
			current, currentID = "gemini", historyString(frame["responseId"])
			choice := historySingleChoice(frame["candidates"])
			if choice == nil || output != nil {
				return nil
			}
			if choice["content"] != nil {
				content, _ := choice["content"].(map[string]any)
				chunk, ok := content["parts"].([]any)
				if !ok || content["role"] != nil && content["role"] != "model" {
					return nil
				}
				parts = append(parts, chunk...)
			}
			if choice["finishReason"] != nil {
				choice["content"] = map[string]any{"role": "model", "parts": parts}
				output = frame
			}
		case frame["usageMetadata"] != nil && protocol == "gemini":
			continue
		default:
			current = "claude"
			if output != nil || !claude.add(frame) {
				return nil
			}
			if kind == "message_start" {
				message, _ := frame["message"].(map[string]any)
				currentID = historyString(message["id"])
			}
			if kind == "message_stop" {
				output = map[string]any{"content": claude.blocks, "stop_reason": claude.stop}
			}
		}
		if protocol != "" && current != protocol || currentID != "" && id != "" && currentID != id {
			return nil
		}
		protocol = current
		if currentID != "" {
			id = currentID
		}
	}
	if protocol == "chat" && done {
		output = chat.output()
	}
	// Only carry the protocol's validated response ID, never a transport
	// event ID. An earlier frame may be the only one containing the ID.
	if output != nil && id != "" {
		output["id"] = id
	}
	return output
}

type historyChatStream struct {
	parts []any
	calls map[int]*historyChatCall
	stop  string
}

type historyChatCall struct {
	id, kind   string
	name, args strings.Builder
	hasArgs    bool
}

func (s *historyChatStream) add(frame map[string]any) bool {
	if choices, ok := frame["choices"].([]any); ok && len(choices) == 0 {
		return true // usage only
	}
	choice := historySingleChoice(frame["choices"])
	if choice == nil || s.stop != "" {
		return false
	}
	s.stop = historyString(choice["finish_reason"])
	delta, _ := choice["delta"].(map[string]any)
	// JSON object key order is immaterial. As with a buffered message,
	// always place a frame's images after its content.
	var images []any
	for key, val := range delta {
		if val == nil {
			continue
		}
		switch key {
		case "role":
			if val != "assistant" {
				return false
			}
		case "content", "images":
			switch v := val.(type) {
			case string:
				if key == "images" {
					return false
				}
				s.parts = append(s.parts, map[string]any{"text": v})
			case []any:
				if key == "images" {
					images = v
				} else {
					s.parts = append(s.parts, v...)
				}
			default:
				return false
			}
		case "reasoning", "reasoning_content", "reasoning_details", "annotations":
		case "tool_calls":
			calls, ok := val.([]any)
			if !ok {
				return false
			}
			for _, raw := range calls {
				c, _ := raw.(map[string]any)
				index := historyIndex(c)
				if index < 0 || index >= 64 {
					return false
				}
				if s.calls == nil {
					s.calls = make(map[int]*historyChatCall)
				}
				call := s.calls[index]
				if call == nil {
					call = &historyChatCall{}
					s.calls[index] = call
				}
				if id := historyString(c["id"]); id != "" {
					if call.id != "" && call.id != id {
						return false
					}
					call.id = id
				}
				if kind := historyString(c["type"]); kind != "" {
					if call.kind != "" && call.kind != kind {
						return false
					}
					call.kind = kind
				}
				fn, _ := c[call.kind].(map[string]any)
				if fn == nil && (c["function"] != nil || c["custom"] != nil) {
					return false
				}
				call.name.WriteString(historyString(fn["name"]))
				key := "arguments"
				if call.kind == "custom" {
					key = "input"
				}
				if fn[key] != nil {
					fragment, ok := fn[key].(string)
					if !ok {
						return false
					}
					call.args.WriteString(fragment)
					call.hasArgs = true
				}
			}
		default:
			return false
		}
	}
	s.parts = append(s.parts, images...)
	return true
}

func (s *historyChatStream) output() map[string]any {
	calls := make([]any, len(s.calls))
	for i := range calls {
		call := s.calls[i]
		if call == nil || !call.hasArgs || call.kind != "function" && call.kind != "custom" {
			return nil
		}
		key := "arguments"
		if call.kind == "custom" {
			key = "input"
		} else if arg := strings.TrimSpace(call.args.String()); strings.HasPrefix(arg, "{") || strings.HasPrefix(arg, "[") {
			var raw common.RawMessage
			if common.UnmarshalJsonStr(arg, &raw) != nil {
				return nil
			}
		}
		calls[i] = map[string]any{"id": call.id, "type": call.kind,
			call.kind: map[string]any{"name": call.name.String(), key: call.args.String()}}
	}
	msg := map[string]any{"content": s.parts, "tool_calls": calls}
	return map[string]any{"choices": []any{map[string]any{"message": msg, "finish_reason": s.stop}}}
}

type historyClaudeStream struct {
	started  bool
	blocks   []any
	block    map[string]any
	fragment strings.Builder
	stop     string
}

func (s *historyClaudeStream) add(frame map[string]any) bool {
	delta, _ := frame["delta"].(map[string]any)
	switch frame["type"] {
	case "ping":
		return true
	case "message_start":
		m, _ := frame["message"].(map[string]any)
		if s.started || m["role"] != nil && m["role"] != "assistant" || m["error"] != nil {
			return false
		}
		s.started = true
	case "content_block_start":
		if !s.started || s.block != nil || historyIndex(frame) != len(s.blocks) || s.stop != "" {
			return false
		}
		s.block, _ = frame["content_block"].(map[string]any)
		if s.block == nil {
			return false
		}
		s.fragment.Reset()
		s.fragment.WriteString(historyString(s.block["text"]))
	case "content_block_delta":
		if s.block == nil || historyIndex(frame) != len(s.blocks) {
			return false
		}
		switch delta["type"] {
		case "text_delta":
			if s.block["type"] != "text" {
				return false
			}
			s.fragment.WriteString(historyString(delta["text"]))
		case "input_json_delta":
			if s.block["type"] != "tool_use" {
				return false
			}
			s.fragment.WriteString(historyString(delta["partial_json"]))
		case "thinking_delta", "signature_delta":
			return s.block["type"] == "thinking"
		case "citations_delta":
			return s.block["type"] == "text"
		default:
			return false
		}
	case "content_block_stop":
		if s.block == nil || historyIndex(frame) != len(s.blocks) {
			return false
		}
		switch s.block["type"] {
		case "text":
			s.block["text"] = s.fragment.String()
		case "tool_use":
			if s.fragment.Len() != 0 {
				var input map[string]any
				if common.UnmarshalPreservingNumbers([]byte(s.fragment.String()), &input) != nil || input == nil {
					return false
				}
				s.block["input"] = input
			}
		}
		s.blocks = append(s.blocks, s.block)
		s.block = nil
	case "message_delta":
		if !s.started || s.block != nil || s.stop != "" {
			return false
		}
		s.stop = historyString(delta["stop_reason"])
	case "message_stop":
		return s.stop != "" && s.block == nil
	default:
		return false
	}
	return true
}

func historyProtocol(r historyRecord, in, out map[string]any) historyEvents {
	var events historyEvents
	if !r.InputComplete || r.Preview {
		return events
	}
	for _, key := range []string{"messages", "input", "contents"} {
		if raw, ok := in[key]; ok {
			if text, ok := raw.(string); ok && key == "input" {
				raw = []any{map[string]any{"role": "user", "content": text}}
			}
			items, _ := raw.([]any)
			events.Messages = historyItems(items, false)
			break
		}
	}
	if !r.Complete || r.Failed || r.NotSent {
		return events
	}
	if out == nil && strings.Contains(r.Output, "data:") {
		out = historyStreamOutput(r.Output)
	}
	if out == nil || out["error"] != nil || out["incomplete_details"] != nil || out["status"] != nil && out["status"] != "completed" {
		return events
	}
	var items []any
	var expectCall bool
	switch {
	case out["choices"] != nil:
		choice := historySingleChoice(out["choices"])
		if choice["finish_reason"] != "stop" && choice["finish_reason"] != "tool_calls" {
			return events
		}
		expectCall = choice["finish_reason"] == "tool_calls"
		items = []any{choice["message"]}
	case out["output"] != nil:
		items, _ = out["output"].([]any)
	case out["candidates"] != nil:
		choice := historySingleChoice(out["candidates"])
		if choice["finishReason"] != "STOP" {
			return events
		}
		items = []any{choice["content"]}
	case out["content"] != nil:
		switch out["stop_reason"] {
		case "tool_use":
			expectCall = true
		case "end_turn", "stop_sequence":
		default:
			return events
		}
		items = []any{out}
	}
	reply := historyItems(items, true)
	hasCall := false
	for _, e := range reply {
		switch e.Role {
		case "call":
			hasCall = true
		case "assistant":
		default:
			return events
		}
	}
	if len(reply) == 0 || (out["choices"] != nil || out["stop_reason"] != nil) && expectCall != hasCall {
		return events
	}
	events.Reply, events.Complete = reply, true
	events.ResponseID = historyString(out["id"])
	if events.ResponseID == "" {
		events.ResponseID = historyString(out["responseId"])
	}
	return events
}

func historySingleChoice(raw any) map[string]any {
	choices, _ := raw.([]any)
	if len(choices) != 1 {
		return nil
	}
	choice, _ := choices[0].(map[string]any)
	if choice["index"] != nil && historyIndex(choice) != 0 {
		return nil
	}
	return choice
}

func historyString(v any) string {
	s, _ := v.(string)
	return s
}

func historyItems(items []any, reply bool) []historyEvent {
	var events []historyEvent
	seen := make(map[[2]string]bool)
	for _, raw := range items {
		m, _ := raw.(map[string]any)
		if !reply && (m["role"] == "system" || m["role"] == "developer") || m["type"] == "reasoning" {
			continue
		}
		part := historyMessage(m, reply)
		if len(part) == 0 || m["status"] != nil && m["status"] != "completed" {
			events = append(events, historyEvent{Role: "barrier"})
			continue
		}
		for _, e := range part {
			if e.Role == "call" || e.Role == "result" {
				key := [2]string{e.Role, e.ID}
				if seen[key] && !strings.HasPrefix(e.ID, historyUnnamedCall) || strings.TrimSpace(e.ID) == "" || e.Role == "call" && strings.TrimSpace(e.Name) == "" {
					e = historyEvent{Role: "barrier"}
				}
				seen[key] = true
			}
			events = append(events, e)
		}
	}
	return events
}

func historyCall(id, name, args any, custom bool) historyEvent {
	e := historyEvent{Role: "call", ID: historyString(id), Name: historyString(name)}
	if args == nil {
		return historyEvent{Role: "barrier"}
	}
	if s, ok := args.(string); ok {
		// Custom tools accept literal programs, patches, etc. Even if their
		// input happens to parse as JSON, whitespace may be significant.
		if custom || common.UnmarshalPreservingNumbers([]byte(s), &args) != nil {
			e.Args = s
			return e
		}
	} else if custom {
		return historyEvent{Role: "barrier"}
	}
	b, err := common.Marshal(args)
	if err != nil {
		return historyEvent{Role: "barrier"}
	}
	e.Args = string(b)
	return e
}

func historyResult(id, content any) historyEvent {
	e := historyEvent{Role: "result", ID: historyString(id)}
	if text, ok := content.(string); ok {
		e.Text = strings.ReplaceAll(text, "\r\n", "\n")
	} else if content != nil {
		b, _ := common.Marshal(content)
		e.Media = historyTextSignature(string(b))
	} else {
		return historyEvent{Role: "barrier"}
	}
	return e
}

const historyUnnamedCall = "\x00gemini:"

func historyGeminiID(fn map[string]any) string {
	if id := historyString(fn["id"]); id != "" {
		return id
	}
	if name := historyString(fn["name"]); name != "" {
		return historyUnnamedCall + name
	}
	return ""
}

func historyMessage(m map[string]any, reply bool) []historyEvent {
	role := historyString(m["role"])
	if role == "model" || reply && m["role"] == nil {
		role = "assistant"
	}
	switch m["type"] {
	case "image_generation_call":
		if result := historyString(m["result"]); result != "" && m["status"] == "completed" {
			return []historyEvent{{Role: "assistant", Media: historyTextSignature(result)}}
		}
		return nil
	case "function_call":
		return []historyEvent{historyCall(m["call_id"], m["name"], m["arguments"], false)}
	case "custom_tool_call":
		return []historyEvent{historyCall(m["call_id"], m["name"], m["input"], true)}
	case "function_call_output", "custom_tool_call_output":
		return []historyEvent{historyResult(m["call_id"], m["output"])}
	case "message", nil:
	default:
		return nil
	}
	if role == "tool" {
		return []historyEvent{historyResult(m["tool_call_id"], m["content"])}
	}
	if role != "assistant" && role != "user" {
		return nil
	}
	for k, v := range m {
		switch k {
		case "role", "type", "name", "content", "parts", "images", "tool_calls",
			"id", "status", "phase", "cache_control", "metadata", "internal_chat_message_metadata_passthrough", "reasoning", "reasoning_content",
			"reasoning_details", "thinking", "annotations", "model", "usage", "stop_reason", "stop_sequence":
		default:
			if v != nil {
				return nil
			}
		}
	}
	var parts []any
	switch content := m["content"].(type) {
	case string:
		parts = []any{map[string]any{"text": content}}
	case []any:
		parts = content
	case nil:
		parts, _ = m["parts"].([]any)
	default:
		return nil
	}
	if m["content"] != nil && m["parts"] != nil {
		return nil
	}
	if m["images"] != nil {
		images, ok := m["images"].([]any)
		if !ok {
			return nil
		}
		parts = append(slices.Clip(parts), images...)
	}
	var events []historyEvent
	var text strings.Builder
	var media []string
	flush := func() {
		s := strings.ReplaceAll(text.String(), "\r\n", "\n")
		if role == "assistant" {
			s = strings.Trim(s, "\n")
		}
		if s != "" || len(media) != 0 {
			e := historyEvent{Role: role, Name: historyString(m["name"]), Text: s}
			if len(media) != 0 {
				e.Media = historyTextSignature(strings.Join(media, ""))
			}
			events = append(events, e)
		}
		text.Reset()
		media = nil
	}
	for _, raw := range parts {
		p, _ := raw.(map[string]any)
		kind := p["type"]
		var tool historyEvent
		switch {
		case kind == "thinking" || kind == "redacted_thinking" || kind == "reasoning" || p["thought"] == true:
			if role != "assistant" {
				return nil
			}
			continue
		case kind == "tool_use":
			tool = historyCall(p["id"], p["name"], p["input"], false)
		case kind == "tool_result":
			tool = historyResult(p["tool_use_id"], p["content"])
			if p["is_error"] == true {
				tool.Args = "error"
			}
		case p["functionCall"] != nil || p["function_call"] != nil:
			fn, _ := p["functionCall"].(map[string]any)
			if fn == nil {
				fn, _ = p["function_call"].(map[string]any)
			}
			if fn["willContinue"] == true || fn["will_continue"] == true || fn["partialArgs"] != nil || fn["partial_args"] != nil {
				return nil
			}
			tool = historyCall(historyGeminiID(fn), fn["name"], fn["args"], false)
		case p["functionResponse"] != nil || p["function_response"] != nil:
			fn, _ := p["functionResponse"].(map[string]any)
			if fn == nil {
				fn, _ = p["function_response"].(map[string]any)
			}
			tool = historyResult(historyGeminiID(fn), fn["response"])
			tool.Name = historyString(fn["name"])
		case kind == "image_url" || kind == "input_image" || kind == "image" || kind == "document" ||
			kind == "input_file" || kind == "file" || kind == "input_audio" || kind == "output_image" || p["inlineData"] != nil || p["fileData"] != nil || p["inline_data"] != nil || p["file_data"] != nil:
			// Include the attachment position: [A, image, B] differs from [AB, image].
			b, _ := common.Marshal([]any{text.Len(), p})
			media = append(media, historyTextSignature(string(b)))
			continue
		case kind == "text" || kind == "input_text" || kind == "output_text" || kind == nil:
			s, ok := p["text"].(string)
			if !ok {
				return nil
			}
			for k := range p {
				switch k {
				case "type", "text", "annotations", "logprobs", "cache_control", "citations", "thought", "thoughtSignature":
				default:
					return nil
				}
			}
			text.WriteString(s)
			continue
		default:
			return nil
		}
		if tool.Role == "call" && role != "assistant" || tool.Role == "result" && role != "user" {
			return nil
		}
		flush()
		events = append(events, tool)
	}
	flush()
	if m["tool_calls"] != nil {
		calls, ok := m["tool_calls"].([]any)
		if !ok || role != "assistant" {
			return nil
		}
		for _, raw := range calls {
			c, _ := raw.(map[string]any)
			switch c["type"] {
			case "function":
				fn, _ := c["function"].(map[string]any)
				events = append(events, historyCall(c["id"], fn["name"], fn["arguments"], false))
			case "custom":
				fn, _ := c["custom"].(map[string]any)
				events = append(events, historyCall(c["id"], fn["name"], fn["input"], true))
			default:
				return nil
			}
		}
	}
	return events
}
