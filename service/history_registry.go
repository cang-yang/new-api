package service

import (
	_ "embed"
	"slices"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
)

//go:embed history_registry.js
var registryHistorySource string

const registryMode = "world_registry"
const registryLastMessage = "<<<|catgodml|setLastMessage:"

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
