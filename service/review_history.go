package service

import (
	"fmt"
	"slices"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
)

const reviewSource = "workflow_review_material"
const registryPrefix = "SoliUmbra World Context Registry.\n"
const registryArchive = "【前情场记状态归档】："
const reviewHeading = "【本轮待复审初稿】"

// Registry sections are JSON.stringify(...).slice(1,-1) inside a text
// transcript. Keep literal tags and protect already escaped backslashes.
var registryEscapes = strings.NewReplacer(`\\`, `\\`, `\u003c`, `<`, `\u003e`, `>`, `\u0026`, `&`)

// Registry sections contain an escaped JSON string fragment, not full JSON.
func registrySectionEnd(text string) int {
	for at := 0; at < len(text); at++ {
		switch text[at] {
		case '"', '\n':
			return at
		case '\\':
			if at+1 < len(text) {
				at++
			}
		default:
			if strings.HasPrefix(text[at:], "【深层指令与设定 (@D0)】：") {
				return at
			}
		}
	}
	return len(text)
}

func insertRegistryReview(text, material string) (string, error) {
	encoded, err := common.Marshal(markedReview(material))
	if err != nil {
		return "", err
	}
	block := registryEscapes.Replace(string(encoded[1 : len(encoded)-1]))
	// On a first turn there may be no archive. Use the last available
	// history section, never the trailing sync result or a new user turn.
	at := len(registryPrefix)
	for _, heading := range []string{registryArchive, "【常驻深层世界书设定 (@D1+)】：", "【初始常驻世界书基线】："} {
		start := strings.Index(text, heading)
		if start < 0 {
			continue
		}
		at = start + len(heading)
		at += registrySectionEnd(text[at:])
		break
	}
	if at == len(registryPrefix) {
		if depth := strings.Index(text, "【深层指令与设定 (@D0)】："); depth >= 0 {
			at = depth
		}
	}
	return text[:at] + `\n` + block + `\n` + text[at:], nil
}

func ReviewHistoryMessage(material string) dto.Message {
	return dto.Message{Role: "assistant", Name: new("review_draft"), Content: material}
}

func markedReview(material string) string {
	return reviewHeading + "\n" + material + "\n【本轮待复审初稿结束】"
}

// Without an explicit history boundary, preserve the final user turn. Never
// split a trailing assistant tool call from its results.
func ReviewHistoryIndex(messages []dto.Message) int {
	for i := len(messages) - 1; i >= 0; i-- {
		if messages[i].Role == "user" {
			return i
		}
	}
	i := max(0, len(messages)-1)
	for i > 0 && messages[i].Role == "tool" {
		i--
	}
	return i
}

func insertPresetReviewHistory(items []presetMessage, material, mode string) []presetMessage {
	at := -1
	for i := len(items) - 1; i >= 0; i-- {
		if items[i].source == "chat_history" {
			if i+1 < len(items) {
				at = i + 1
			}
			break
		}
	}
	if at < 0 {
		messages := make([]dto.Message, len(items))
		for i := range items {
			messages[i] = items[i].message
		}
		at = ReviewHistoryIndex(messages)
	}
	msg := ReviewHistoryMessage(material)
	switch normalizeSillyTavernPostProcessing(mode) {
	case "merge", "semi_strict", "strict", "single_user":
		msg.Name, msg.Content = nil, markedReview(material)
	}
	return slices.Insert(items, at, presetMessage{message: msg, source: reviewSource})
}

// InsertReviewHistory is called after the preset has finished assembling
// synthetic history. No draft text can feed macros, history summaries or sync.
func InsertReviewHistory(req *dto.GeneralOpenAIRequest, trace *PresetCompileTrace, material string) error {
	if material == "" || trace.ReviewPlacement != "" {
		return nil
	}
	if s := trace.ScriptResponse; s != nil && s.historyTools["context"] {
		for i := 1; i < len(req.Messages); i++ {
			result := &req.Messages[i]
			text, ok := result.Content.(string)
			if !ok || result.Role != "tool" || !strings.HasPrefix(text, registryPrefix) {
				continue
			}
			calls := req.Messages[i-1].ParseToolCalls()
			if len(calls) != 1 || calls[0].ID == "" || calls[0].ID != result.ToolCallId || calls[0].Function.Name != "context" {
				continue
			}
			var args struct {
				Query string `json:"query"`
			}
			if common.UnmarshalJsonStr(calls[0].Function.Arguments, &args) != nil || args.Query != "init_world" {
				continue
			}
			updated, err := insertRegistryReview(text, material)
			if err != nil {
				return err
			}
			result.Content = updated
			trace.ReviewPlacement = "init_world"
			if i < len(trace.Messages) {
				trace.Messages[i].Identifier = reviewSource
			}
			return nil
		}
	}
	if len(req.Messages) >= 4096 {
		return fmt.Errorf("review material exceeded the message limit")
	}
	at := ReviewHistoryIndex(req.Messages)
	for i := len(trace.Messages) - 1; i >= 0; i-- {
		if trace.Messages[i].Source == "chat_history" {
			if i+1 < len(req.Messages) {
				at = i + 1
			}
			break
		}
	}
	req.Messages = slices.Insert(req.Messages, at, ReviewHistoryMessage(material))
	trace.ReviewPlacement = "chat_history"
	if len(trace.Messages) == len(req.Messages)-1 {
		trace.Messages = slices.Insert(trace.Messages, at, PresetMessageSource{Role: "assistant", Source: reviewSource})
		for i := at; i < len(trace.Messages); i++ {
			trace.Messages[i].Index = i
		}
	}
	if wb := trace.Worldbook; wb != nil && wb.PlacementPhase != "before_scripts" {
		if wb.Placement != nil && wb.Placement.Index >= at {
			wb.Placement.Index++
		}
		for _, entry := range wb.Entries {
			if p := entry.Placement; p != nil && p.Index >= at {
				p.Index++
			}
		}
	}
	return nil
}
