package service

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
)

func (p *PresetScriptResponse) freezeGenerationContract(original, compiled *dto.GeneralOpenAIRequest) error {
	request, err := cloneGeneralRequest(compiled)
	if err != nil {
		return err
	}
	controls, err := clientProtocolControls(original)
	if err != nil {
		return err
	}
	p.generationRequest, p.generationClientControls = request, controls
	return nil
}

func (p *PresetScriptResponse) restoreTools(body []byte, stream bool, deadline time.Time) ([]byte, error) {
	if p.protocol != nil && p.protocol.audit.Activated {
		return p.protocol.restoreTerminal(p, body, stream, deadline)
	}
	if p.settings == nil {
		return body, nil
	}
	settings := p.settings.OutputPreprocessing
	if !settings.ConsumeToolCalls || len(p.ownedTools) == 0 {
		return body, nil
	}
	return restorePresetToolCalls(body, stream, p.ownedTools, true, func(calls []*presetToolTextCall) (string, error) {
		return p.formatOwnedCalls(calls, stream, deadline)
	}, deadline)
}

func (p *PresetScriptResponse) formatOwnedCalls(calls []*presetToolTextCall, stream bool, deadline time.Time) (string, error) {
	if p == nil || p.settings == nil {
		return "", fmt.Errorf("preset script response settings are unavailable")
	}
	settings := p.settings.OutputPreprocessing
	arguments := make([]any, 0, len(calls))
	texts := make([]string, 0, len(calls))
	for _, call := range calls {
		var value any
		if err := common.UnmarshalPreservingNumbers([]byte(call.arguments.String()), &value); err != nil || common.GetJsonType([]byte(call.arguments.String())) != "object" {
			return "", fmt.Errorf("toolCallFormatter requires complete JSON arguments")
		}
		arguments = append(arguments, map[string]any{
			"id": call.id, "name": call.name.String(), "arguments": value,
		})
		text := call.arguments.String()
		if object, ok := value.(map[string]any); ok && len(object) == 1 {
			for _, field := range object {
				if single, ok := field.(string); ok {
					text = single
				}
			}
		} else if single, ok := value.(string); ok {
			text = single
		}
		texts = append(texts, text)
	}
	defaultText := strings.Join(texts, "\n")
	if !settings.ToolCallFormatter.Enabled {
		return defaultText, nil
	}
	var result any
	var client json.RawMessage
	if p.dataHost != nil {
		client = p.dataHost.Client
	}
	if err := runPresetScriptWithHost(settings.ToolCallFormatter.Script, map[string]any{
		"calls": arguments, "defaultText": defaultText, "stream": stream, "final": true, "channel": "main",
		"client": client,
	}, &result, deadline, p.dataHost); err != nil {
		return "", presetScriptHookError("toolCallFormatter", err)
	}
	text, ok := result.(string)
	if !ok {
		return "", fmt.Errorf("toolCallFormatter must return text")
	}
	return text, nil
}

func (p *PresetScriptResponse) processText(text string, deadline time.Time) (string, error) {
	if p.settings != nil && p.settings.OutputPreprocessing.Enabled {
		var err error
		text, err = p.processSPresetText(text, deadline)
		if err != nil {
			return "", err
		}
	}
	if p.tavern != nil {
		var output string
		if !deadline.IsZero() && time.Now().After(deadline) {
			return "", fmt.Errorf("Tavern response processing deadline exceeded")
		}
		err := p.tavern.call("finish", text, &output)
		if err != nil {
			// A shared realm cannot be rolled back. Discard it immediately;
			// only independent host rules may continue from the input checkpoint.
			p.tavern.Close()
		}
		return output, err
	}
	return text, nil
}

func (p *PresetScriptResponse) processSPresetText(text string, deadline time.Time) (string, error) {
	settings := p.settings.OutputPreprocessing
	var result struct {
		Output *string `json:"output"`
		Hold   string  `json:"hold"`
		State  struct {
			Rejected bool `json:"rejected"`
		} `json:"state"`
	}
	if err := runPresetScriptWithHost(settings.Script, map[string]any{
		"buffer": text, "final": true, "state": map[string]any{},
	}, &result, deadline, p.dataHost); err != nil {
		return "", presetScriptHookError("OutputPreprocessing", err)
	}
	// A gateway does not autonomously regenerate rejected responses.
	if result.Output == nil || result.Hold != "" || result.State.Rejected {
		return "", fmt.Errorf("OutputPreprocessing must accept a complete final response without held text")
	}
	return *result.Output, nil
}
