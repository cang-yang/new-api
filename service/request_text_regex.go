package service

import (
	"bytes"
	"cmp"
	"fmt"
	"reflect"
	"slices"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/tidwall/gjson"
)

// ApplyRequestTextRegex processes a private typed request before preset assembly
// and token estimation. It never rewrites tools, images, reasoning, or raw JSON.
func ApplyRequestTextRegex(config *dto.ResponseTextFilter, preset *dto.SillyTavernPresetConfig, request dto.Request, model string) (dto.Request, error) {
	result, _, err := prepareSendText(config, preset, request, model, nil)
	return result, err
}

func prepareSendText(config *dto.ResponseTextFilter, preset *dto.SillyTavernPresetConfig, request dto.Request, model string, report *RuleReport) (dto.Request, bool, error) {
	result, err := applyRequestTextRegex(config, preset, request, model, report)
	if err != nil && !textRegexRequiresStrictFailure(config, preset, model, true) {
		if report != nil {
			report.RolledBack = true
		}
		common.SysError("Send regex bypassed after a processing failure; original request retained, text omitted")
		return request, true, nil
	}
	return result, false, err
}

func applyRequestTextRegex(config *dto.ResponseTextFilter, preset *dto.SillyTavernPresetConfig, request dto.Request, model string, report *RuleReport) (dto.Request, error) {
	rules, err := compileChannelRules(config, model, "send", report)
	if err != nil {
		return nil, err
	}
	imported, warnings, _ := compilePresetRules(preset, config, model, true, report)
	if len(warnings) > 0 {
		return nil, fmt.Errorf("send-side preset regex has unsupported or invalid rules; resolve compatibility warnings before enabling")
	}
	rules = append(rules, imported...)
	if len(rules) == 0 {
		return request, nil
	}
	switch request.(type) {
	case *dto.GeneralOpenAIRequest, *dto.OpenAIResponsesRequest, *dto.ClaudeRequest, *dto.GeminiChatRequest:
	default:
		return nil, fmt.Errorf("send-side regex supports chat, responses, Claude messages and Gemini content requests only")
	}
	raw, err := common.Marshal(request)
	if err != nil {
		return nil, err
	}
	if len(raw) > 16<<20 {
		return nil, fmt.Errorf("send-side regex request exceeds 16 MiB")
	}
	// Edit only the encoded strings selected below. Re-encoding a generic
	// map would reorder property declarations in client tool schemas.
	payload := gjson.ParseBytes(raw)
	var edits []jsonTextEdit
	deadline := time.Now().Add(2 * time.Second)
	remainingText := 16 << 20
	remainingEncoded := 16 << 20
	apply := func(slot gjson.Result, role string, depth int) error {
		text := slot.Str
		if slot.Type != gjson.String || text == "" {
			return nil
		}
		for _, rule := range rules {
			if !rule.accepts(role, depth) {
				continue
			}
			if time.Now().After(deadline) {
				if rule.evidence != nil {
					rule.evidence.Status = "failed"
				}
				return fmt.Errorf("send-side regex execution budget exceeded")
			}
			text, err = rule.replace(text)
			if err != nil {
				return fmt.Errorf("send-side regex failed: %w", err)
			}
		}
		remainingText -= len(text)
		if remainingText < 0 {
			return fmt.Errorf("send-side regex total text exceeds 16 MiB")
		}
		if text != slot.Str {
			encoded, encodeErr := common.Marshal(text)
			if encodeErr != nil {
				return encodeErr
			}
			remainingEncoded -= len(encoded)
			if remainingEncoded < 0 {
				return fmt.Errorf("send-side regex request exceeds 16 MiB")
			}
			edits = append(edits, jsonTextEdit{slot.Index, slot.Index + len(slot.Raw), encoded})
		}
		return nil
	}
	// Only explicitly supported text part types are writable. Tool results and
	// model-internal thinking blocks are excluded even if they contain text keys.
	parts := func(content gjson.Result, role string, depth int, gemini bool) error {
		if !content.IsArray() {
			return apply(content, role, depth)
		}
		var partErr error
		content.ForEach(func(_, part gjson.Result) bool {
			if !part.IsObject() {
				return true
			}
			kind := part.Get("type").Str
			if kind == "text" || kind == "input_text" || kind == "output_text" || gemini && kind == "" && part.Get("thought").Type != gjson.True {
				partErr = apply(part.Get("text"), role, depth)
			}
			return partErr == nil
		})
		return partErr
	}
	for _, field := range []string{"messages", "input", "contents"} {
		list := payload.Get(field)
		if field == "input" {
			if err := apply(list, "user", 0); err != nil {
				return nil, err
			}
		}
		if !list.IsArray() {
			continue
		}
		length := int(list.Get("#").Int())
		var messageErr error
		list.ForEach(func(index, message gjson.Result) bool {
			if !message.IsObject() {
				return true
			}
			if kind := message.Get("type"); kind.Type == gjson.String && kind.Str != "message" {
				return true
			}
			role := message.Get("role").Str
			if field == "contents" && role == "model" {
				role = "assistant"
			}
			if role == "" && (field == "input" || field == "contents") {
				role = "user"
			}
			if !slices.Contains([]string{"user", "assistant", "system", "developer"}, role) {
				return true
			}
			contentField := "content"
			if field == "contents" {
				contentField = "parts"
			}
			messageErr = parts(message.Get(contentField), role, length-1-int(index.Int()), field == "contents")
			return messageErr == nil
		})
		if messageErr != nil {
			return nil, messageErr
		}
	}
	for _, field := range []string{"system", "instructions"} {
		if err := parts(payload.Get(field), "system", 0, false); err != nil {
			return nil, err
		}
	}
	if err := parts(payload.Get("systemInstruction.parts"), "system", 0, true); err != nil {
		return nil, err
	}
	if len(edits) == 0 {
		return request, nil
	}
	rewritten, err := rewriteJSONText(raw, edits, 16<<20)
	if err != nil {
		return nil, err
	}
	copyRequest := reflect.New(reflect.TypeOf(request).Elem()).Interface().(dto.Request)
	if err := common.Unmarshal(rewritten, copyRequest); err != nil {
		return nil, err
	}
	return copyRequest, nil
}

type jsonTextEdit struct {
	start, end int
	encoded    []byte
}

// Only complete JSON string tokens can be replaced. Offsets always refer to
// the original input, even when multiple replacements change its byte length.
func rewriteJSONText(raw []byte, edits []jsonTextEdit, limit int) ([]byte, error) {
	slices.SortFunc(edits, func(a, b jsonTextEdit) int { return cmp.Compare(a.start, b.start) })
	size := len(raw)
	for _, edit := range edits {
		size += len(edit.encoded) - (edit.end - edit.start)
	}
	if size > limit || size < 0 {
		return nil, fmt.Errorf("filtered JSON exceeds size limit")
	}
	var rewritten bytes.Buffer
	rewritten.Grow(size)
	previous := 0
	for _, edit := range edits {
		if edit.start < previous || edit.end > len(raw) || edit.end <= edit.start || raw[edit.start] != '"' || raw[edit.end-1] != '"' {
			return nil, fmt.Errorf("invalid JSON text boundary")
		}
		rewritten.Write(raw[previous:edit.start])
		rewritten.Write(edit.encoded)
		previous = edit.end
	}
	rewritten.Write(raw[previous:])
	return rewritten.Bytes(), nil
}
