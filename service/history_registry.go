package service

import (
	_ "embed"
	"maps"
	"regexp"
	"slices"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
)

//go:embed history_registry.js
var registryHistorySource string

const registryMode = "world_registry"
const registryLastMessage = "<<<|catgodml|setLastMessage:"

// The registry's lore filter treats these delimiters as evidence that a
// whole chunk is stale generated text. In a gateway they may instead be
// literal examples in the client's system instructions. Quote only the
// opening angle in the hook's private view, not the immutable client data.
var registryLoreTag = regexp.MustCompile(`</?game>|<options>|</summary>`)

func protectRegistrySystems(request *dto.GeneralOpenAIRequest, offsets []int) string {
	var marker string
	quote := func(text string) string {
		if !registryLoreTag.MatchString(text) {
			return text
		}
		if marker == "" {
			marker = common.GetUUID()
			request.Messages = slices.Clone(request.Messages)
		}
		return registryLoreTag.ReplaceAllStringFunc(text, func(tag string) string { return marker + tag[1:] })
	}
	for _, i := range offsets {
		if i >= len(request.Messages) || request.Messages[i].Role != "system" {
			continue
		}
		switch content := request.Messages[i].Content.(type) {
		case string:
			if quoted := quote(content); quoted != content {
				request.Messages[i].SetStringContent(quoted)
			}
		case []any:
			var parts []any
			for j, raw := range content {
				part, ok := raw.(map[string]any)
				if !ok || part["type"] != "text" && part["type"] != "input_text" {
					continue
				}
				text, _ := part["text"].(string)
				if quoted := quote(text); quoted != text {
					if parts == nil {
						parts = slices.Clone(content)
					}
					part = maps.Clone(part)
					part["text"] = quoted
					parts[j] = part
				}
			}
			if parts != nil {
				request.Messages[i].Content = parts
			}
		}
	}
	return marker
}

// Registry scripts serialize the conversation into their own tool transcript.
// Leave native business turns to reconcilePresetClientTools. Only remove
// positively mapped client floors, never adjacent instructions or lore.
// Never change the immutable client view: cooperative hooks read it to
// construct native tool continuations themselves.
func isolateRegistryToolTail(request *dto.GeneralOpenAIRequest, chat []dto.Message, macro *presetMacroContext) int {
	start := slices.IndexFunc(chat, clientToolConversationMessage)
	offsets := macro.historyTail
	if start <= 0 || len(offsets) != len(chat)-start {
		return 0
	}
	for i, index := range offsets {
		if index >= len(request.Messages) || !samePresetValue(request.Messages[index], chat[start+i]) {
			return 0
		}
	}
	// The native suffix owns the post-tool task. Let only the preset's
	// dedicated sync marker refer to the last user in the prose prefix.
	// Explicit overrides, other prompts and input.client remain untouched.
	var prefixInput string
	hasUser := false
	for _, m := range slices.Backward(chat[:start]) {
		if m.Role == "user" {
			hasUser = true
			prefixInput, _ = m.Content.(string)
			break
		}
	}
	if !hasUser {
		return 0
	}
	sync := registryLastMessage + macro.lastUserMessage + ">>>"
	kept := make([]dto.Message, 0, len(request.Messages)-len(offsets))
	for index, m := range request.Messages {
		if len(offsets) > 0 && offsets[0] == index {
			offsets = offsets[1:]
			continue
		}
		if prefixInput != "" && m.Role == "system" && slices.Contains(macro.registrySync, index) && m.Content == sync {
			m.Content = registryLastMessage + prefixInput + ">>>"
		}
		kept = append(kept, m)
	}
	request.Messages = kept
	return start
}

// Identification grants no tool authority. Binding, ownership and the
// call/result ID checks remain mandatory on the actual hook output.
func detectHistoryMode(script string, bound map[string]bool) string {
	if strings.Contains(script, "catgod_oracle") && strings.Contains(script, "init_world") &&
		(bound["soliumbra_reply"] || len(bound) == 1 && strings.Contains(script, "SoliUmbra World Context Registry.")) {
		return registryMode
	}
	return "chat"
}

func historyExtension(mode string) string {
	if mode == registryMode {
		return registryHistorySource
	}
	return ""
}

func registryOpening(text, first string) bool {
	if !strings.HasPrefix(text, registryPrefix) || first == "" {
		return false
	}
	// A review can quote the opening, even when the real archive is absent.
	// Never let it prove (or disprove) delivery of the actual first turn.
	history, _, _ := strings.Cut(text, `\n`+reviewHeading+`\n`)
	_, archive, ok := strings.Cut(history, registryArchive)
	if !ok || strings.Contains(archive, registryArchive) {
		return false
	}
	var decoded string
	if common.UnmarshalJsonStr(`"`+archive[:registrySectionEnd(archive)]+`"`, &decoded) != nil {
		return false
	}
	const label = "\n【神域剧场玩家初始行动】："
	_, value, ok := strings.Cut(decoded, label)
	return ok && !strings.Contains(value, label) && strings.HasPrefix(value, first+"\n")
}

func registryReplyField(name string) string {
	if name == "soliumbra_reply" {
		return "game_content"
	}
	return ""
}
