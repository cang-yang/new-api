package service

import (
	"fmt"
	"slices"
	"time"

	"github.com/QuantumNous/new-api/relaykit/dto"
)

// TextRegexPreview runs the same bounded regex executor as live traffic, but
// only on the caller-provided sample. It never loads or edits a channel.
type TextRegexPreview struct {
	SendRules    *RuleReport            `json:"send_rules,omitempty"`
	ReceiveRules *RuleReport            `json:"receive_rules,omitempty"`
	Output       string                 `json:"output"`
	Steps        []TextRegexPreviewStep `json:"steps"`
	RolledBack   bool                   `json:"rolled_back,omitempty"`
	Warnings     []string               `json:"warnings,omitempty"`
}

type TextRegexPreviewStep struct {
	Name    string `json:"name"`
	Before  string `json:"before"`
	After   string `json:"after"`
	Changed bool   `json:"changed"`
}

func PreviewTextRegex(config *dto.ResponseTextFilter, preset *dto.SillyTavernPresetConfig, model, stage, role string, depth int, input string) (*TextRegexPreview, error) {
	if stage != "send" && stage != "receive" {
		return nil, fmt.Errorf("regex preview stage must be send or receive")
	}
	if !slices.Contains([]string{"user", "assistant", "system", "developer"}, role) || depth < 0 || depth > 100000 {
		return nil, fmt.Errorf("regex preview role or depth is invalid")
	}
	if len(input) > 16<<10 {
		return nil, fmt.Errorf("regex preview input exceeds 16 KiB")
	}
	result := &TextRegexPreview{Output: input, Steps: []TextRegexPreviewStep{}}
	report := &RuleReport{}
	if stage == "send" {
		report = newSendRuleReport(config, preset, model)
		result.SendRules = report
	} else {
		result.ReceiveRules = report
		if config != nil && activeFilter(config, model) == nil {
			for i, rule := range config.Rules {
				if rule.Stage == "receive" {
					report.add("channel", i+1, rule.Name, rule.ID, "model")
				}
			}
		}
	}
	defer func() {
		report.finish()
		if len(report.Rules) == 0 && !report.PresetDisabled && !report.RolledBack && !report.Stopped {
			result.SendRules, result.ReceiveRules = nil, nil
		}
	}()
	stop := func(err error) (*TextRegexPreview, error) {
		report.Stopped = true
		return &TextRegexPreview{SendRules: result.SendRules, ReceiveRules: result.ReceiveRules}, err
	}
	if config != nil && (len(config.Models) == 0 || slices.Contains(config.Models, model)) {
		normalized, err := config.Normalized()
		if err != nil {
			report.invalidChannel(config, stage)
			if stage == "receive" && config.Mode != "rules" {
				report.add("channel", 1, "extract", "", "invalid")
			}
			return stop(err)
		}
		config = normalized
	} else {
		config = nil
	}
	var writer ResponseTextFilterWriter
	if stage == "receive" {
		preset = (&AdaptationProfile{Preset: preset}).ActivePreset(model)
		writer.policy = responseFailurePolicy(preset, config, model, false)
		if config != nil {
			writer.config = *config
			writer.hasFilter = config.Mode != "rules"
			if writer.hasFilter {
				writer.extractEvidence = report.add("channel", 1, "extract", "", "not_run")
			}
		}
	}
	rules, err := compileChannelRules(config, model, stage, report)
	if err != nil {
		return stop(err)
	}
	imported, warnings, invalid := compilePresetRules(preset, config, model, stage == "send", report)
	rules = append(rules, imported...)
	writer.regexes = rules
	// Match live traffic's atomic failure policy: completed intermediate steps
	// are diagnostic only; passthrough restores the entire original text.
	fail := func(err error) (*TextRegexPreview, error) {
		if stage == "send" && textRegexRequiresStrictFailure(config, preset, model, true) || stage == "receive" && writer.mandatoryRegex() {
			return stop(err)
		}
		if stage == "receive" && writer.stageMode(FailureStageRegex) == FailureEmpty {
			result.Output = ""
			report.Checkpoint = "empty"
		} else {
			result.Output = input
			if stage == "receive" {
				report.Checkpoint = "before_receive"
			}
		}
		result.RolledBack = true
		report.RolledBack = true
		result.Warnings = append(result.Warnings, err.Error())
		return result, nil
	}
	if len(warnings) > 0 {
		result.Warnings = append(result.Warnings, warnings...)
		err := fmt.Errorf("preset regex compatibility failure; the entire rule chain was not applied")
		if stage == "receive" && (invalid || writer.stageMode(FailureStageRegex) != FailurePreserve) {
			return stop(err)
		}
		return fail(err)
	}
	if writer.hasFilter {
		pattern, err := dto.CompileUserRegex(config.Pattern, false)
		if err != nil {
			return stop(err)
		}
		writer.pattern = pattern
		writer.regexes = nil
		before := result.Output
		result.Output, _ = writer.transform(before)
		writer.regexes = rules
		if writer.transformErr != nil {
			return fail(writer.transformErr)
		}
		result.Steps = append(result.Steps, TextRegexPreviewStep{Name: "extract", Before: before, After: result.Output, Changed: before != result.Output})
	}
	deadline := time.Now().Add(2 * time.Second)
	for _, rule := range rules {
		if stage == "send" && (input == "" || !rule.accepts(role, depth)) {
			continue
		}
		if time.Now().After(deadline) {
			return fail(fmt.Errorf("regex preview execution budget exceeded"))
		}
		before := result.Output
		after, err := rule.replace(before)
		if err != nil {
			return fail(fmt.Errorf("regex preview rule %q failed or exceeded execution limits", rule.id))
		}
		name := rule.name
		if name == "" {
			name = rule.id
		}
		result.Steps = append(result.Steps, TextRegexPreviewStep{Name: name, Before: before, After: after, Changed: before != after})
		result.Output = after
	}
	return result, nil
}
