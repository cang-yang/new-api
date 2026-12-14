package service

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/QuantumNous/new-api/pkg/textregex"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/dlclark/regexp2/v2"
)

// presetResponseRegex is the shared bounded executor for both channel rules and
// preset scripts. Callers select explicit text slots and direction.
type presetResponseRegex struct {
	evidence     *RuleResult
	id           string
	name         string
	pattern      *regexp2.Regexp
	global       bool
	replaceBy    string
	trimStrings  []string
	extract      bool
	missingEmpty bool
	missingError bool
	trimCapture  bool
	roles        []string
	minDepth     *int
	maxDepth     *int
}

var presetRegexMatchMacro = regexp.MustCompile(`(?i)\{\{match\}\}`)

// A strict active source must not be weakened by another source's fallback.
// Absent policies preserve legacy behavior instead of silently changing it.
func textRegexRequiresStrictFailure(config *dto.ResponseTextFilter, preset *dto.SillyTavernPresetConfig, model string, send bool) bool {
	if config != nil && (len(config.Models) == 0 || slices.Contains(config.Models, model)) {
		active := !send && config.Mode != "rules"
		for _, rule := range config.Rules {
			if !rule.Disabled && ((send && config.EnableSend && rule.Stage == "send") || (!send && rule.Stage == "receive" && (rule.MinDepth == nil || *rule.MinDepth <= 0))) {
				active = true
			}
		}
		if active && (config.FailurePolicy == "error" || config.FailurePolicy == "" && (config.Mode == "rules" || config.MissingMatch == "empty")) {
			return true
		}
	}
	if preset != nil && (len(preset.Models) == 0 || slices.Contains(preset.Models, model)) && ((send && preset.EnableSendRegex) || (!send && preset.EnableEmbeddedRegex)) {
		rules, warnings := compileEffectivePresetTextRegex(preset, config, model, send)
		return (len(rules) > 0 || len(warnings) > 0) && preset.RegexFailurePolicy != "passthrough"
	}
	return false
}

func compilePresetResponseRegex(config *dto.SillyTavernPresetConfig, model string) ([]presetResponseRegex, []string) {
	return compilePresetTextRegex(config, model, false)
}

func compilePresetTextRegex(config *dto.SillyTavernPresetConfig, model string, send bool) ([]presetResponseRegex, []string) {
	return compileEffectivePresetTextRegex(config, nil, model, send)
}

// Imported copies are explicit references, not name/pattern guesses. Ownership
// is local to this channel and direction, including disabled copies. Never
// mutate either configuration or keep cross-request deduplication state.
func compileEffectivePresetTextRegex(config *dto.SillyTavernPresetConfig, channel *dto.ResponseTextFilter, model string, send bool) ([]presetResponseRegex, []string) {
	rules, warnings, _ := compilePresetRules(config, channel, model, send, nil)
	return rules, warnings
}

func sendPlacement(script dto.SillyTavernRegexScript) bool {
	return (!script.MarkdownOnly || script.PromptOnly) && (slices.Contains(script.Placement, 1) || slices.Contains(script.Placement, 2))
}

// Unsupported macros can follow an explicit optional-stage policy. Invalid
// configuration is never a compatibility fallback, even in a mixed chain.
func compilePresetRules(config *dto.SillyTavernPresetConfig, channel *dto.ResponseTextFilter, model string, send bool, report *RuleReport) ([]presetResponseRegex, []string, bool) {
	if config == nil || (send && !config.EnableSendRegex) || (!send && !config.EnableEmbeddedRegex) || (len(config.Models) > 0 && !slices.Contains(config.Models, model)) {
		return nil, nil, false
	}
	preset, err := config.ParseAndValidate()
	if err != nil {
		return nil, []string{err.Error()}, true
	}
	var compiled []presetResponseRegex
	var warnings []string
	invalid := false
	owned := make(map[string]bool)
	if channel != nil && channel.Mode == "rules" && (len(channel.Models) == 0 || slices.Contains(channel.Models, model)) {
		stage := "receive"
		if send {
			stage = "send"
		}
		for _, rule := range channel.Rules {
			if rule.Stage == stage && rule.SourceScriptID != "" && rule.SourcePresetID == config.SourcePresetID {
				owned[rule.SourceScriptID] = true
			}
		}
	}
	for i, script := range preset.Extensions.RegexScripts {
		if send && !sendPlacement(script) || !send && (!slices.Contains(script.Placement, 2) || script.PromptOnly != script.MarkdownOnly) {
			continue
		}
		step := report.add("preset", i+1, script.ScriptName, script.ID, "not_run")
		if owned[script.CopyID()] {
			if step != nil {
				step.Status = "owned"
			}
			continue
		}
		enabled := !script.Disabled
		if override, ok := config.RegexOverrides[script.ID]; ok {
			enabled = override
		}
		if !enabled || script.FindRegex == "" {
			if step != nil {
				step.Status = "disabled"
			}
			continue
		}
		roles := []string{"assistant"}
		if send {
			roles = nil
			if slices.Contains(script.Placement, 1) {
				roles = append(roles, "user")
			}
			if slices.Contains(script.Placement, 2) {
				roles = append(roles, "assistant")
			}
		}
		if !send && script.MinDepth != nil && *script.MinDepth > 0 {
			if step != nil {
				step.Status = "depth"
			}
			continue
		}
		re, global, err := dto.CompileTextRegex(script.FindRegex)
		if err != nil {
			invalid = true
			if step != nil {
				step.Status = "invalid"
			}
			warnings = append(warnings, fmt.Sprintf("embedded regex %q cannot be compiled; the entire chain follows the failure policy", script.ID))
			continue
		}
		if script.SubstituteRegex != 0 {
			if step != nil {
				step.Status = "unsupported"
			}
			warnings = append(warnings, fmt.Sprintf("embedded regex %q requires unsupported find-pattern macro substitution; the entire chain follows the failure policy", script.ID))
			continue
		}
		replacement := presetRegexMatchMacro.ReplaceAllLiteralString(script.ReplaceString, "$0")
		unsupportedMacro := strings.Contains(replacement, "{{")
		for _, trim := range script.TrimStrings {
			unsupportedMacro = unsupportedMacro || strings.Contains(trim, "{{")
		}
		if unsupportedMacro {
			if step != nil {
				step.Status = "unsupported"
			}
			warnings = append(warnings, fmt.Sprintf("embedded regex %q requires unsupported replacement/trim macros; the entire chain follows the failure policy", script.ID))
			continue
		}
		compiled = append(compiled, presetResponseRegex{evidence: step, id: script.ID, name: script.ScriptName, pattern: re, global: global, replaceBy: replacement, trimStrings: script.TrimStrings, roles: roles, minDepth: script.MinDepth, maxDepth: script.MaxDepth})
	}
	return compiled, warnings, invalid
}

func compileChannelTextRegex(config *dto.ResponseTextFilter, model, stage string) ([]presetResponseRegex, error) {
	return compileChannelRules(config, model, stage, nil)
}

func compileChannelRules(config *dto.ResponseTextFilter, model, stage string, report *RuleReport) ([]presetResponseRegex, error) {
	if config == nil || config.Mode != "rules" || stage == "send" && !config.EnableSend || len(config.Models) > 0 && !slices.Contains(config.Models, model) {
		return nil, nil
	}
	if err := config.Validate(); err != nil {
		report.invalidChannel(config, stage)
		return nil, err
	}
	var rules []presetResponseRegex
	for i, rule := range config.Rules {
		if rule.Stage != stage {
			continue
		}
		if rule.Disabled {
			report.add("channel", i+1, rule.Name, rule.ID, "disabled")
			continue
		}
		if stage == "receive" && rule.MinDepth != nil && *rule.MinDepth > 0 {
			report.add("channel", i+1, rule.Name, rule.ID, "depth")
			continue
		}
		re, global, err := dto.CompileTextRegex(rule.Pattern)
		if err != nil {
			return nil, err
		}
		roles := rule.Roles
		if len(roles) == 0 {
			roles = []string{"user", "assistant"}
		}
		rules = append(rules, presetResponseRegex{evidence: report.add("channel", i+1, rule.Name, rule.ID, "not_run"), id: rule.ID, name: rule.Name, pattern: re, global: global, replaceBy: presetRegexMatchMacro.ReplaceAllLiteralString(rule.Replacement, "$0"), extract: rule.Action == "extract", missingEmpty: rule.MissingMatch == "empty", missingError: rule.MissingMatch == "error", trimCapture: rule.TrimCapture, trimStrings: rule.TrimStrings, roles: roles, minDepth: rule.MinDepth, maxDepth: rule.MaxDepth})
	}
	return rules, nil
}

func (r presetResponseRegex) replace(value string) (string, error) {
	var matches *int
	if r.evidence != nil {
		r.evidence.Checked++
		matches = &r.evidence.Matches
	}
	output, err := (textregex.Rule{Pattern: r.pattern, Global: r.global, ReplaceBy: r.replaceBy, TrimStrings: r.trimStrings, Extract: r.extract, MissingEmpty: r.missingEmpty, MissingError: r.missingError, TrimCapture: r.trimCapture}).ReplaceCounting(value, maxFilteredResponseBytes, matches)
	if r.evidence != nil {
		if errors.Is(err, textregex.ErrRequiredMatch) {
			r.evidence.Status = "required"
		} else if err != nil {
			r.evidence.Status = "failed"
		} else if output != value {
			r.evidence.Changed++
		}
	}
	return output, err
}

func (r presetResponseRegex) accepts(role string, depth int) bool {
	if !slices.Contains(r.roles, role) {
		if r.evidence != nil {
			r.evidence.RoleSkipped++
		}
		return false
	}
	if r.minDepth != nil && *r.minDepth >= 0 && depth < *r.minDepth || r.maxDepth != nil && *r.maxDepth >= 0 && depth > *r.maxDepth {
		if r.evidence != nil {
			r.evidence.DepthSkipped++
		}
		return false
	}
	return true
}
