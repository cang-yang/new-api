package service

import (
	"strings"

	"github.com/QuantumNous/new-api/relaykit/dto"
)

// Editor reports contain rule names. Live diagnostics only use auditDetails,
// which projects counters, positions and fixed status codes.
type RuleReport struct {
	Checkpoint     string          `json:"checkpoint,omitempty"`
	Rules          []*RuleResult   `json:"rules,omitempty"`
	RolledBack     bool            `json:"rolled_back,omitempty"`
	Explicit       bool            `json:"explicit,omitempty"`
	PresetDisabled bool            `json:"preset_disabled,omitempty"`
	Stopped        bool            `json:"stopped,omitempty"`
	Text           *SendTextCounts `json:"text,omitempty"`
}

type RuleResult struct {
	Order        int    `json:"order"`
	Source       string `json:"source"`
	Name         string `json:"name"`
	Status       string `json:"status"`
	Matches      int    `json:"matches"`
	Changed      int    `json:"changed"`
	Checked      int    `json:"checked"`
	RoleSkipped  int    `json:"role_skipped,omitempty"`
	DepthSkipped int    `json:"depth_skipped,omitempty"`
}

type SendTextCounts struct {
	Input            int  `json:"input"`
	Filtered         int  `json:"filtered"`
	Worldbook        int  `json:"worldbook"`
	Assembled        int  `json:"assembled"`
	Final            *int `json:"final,omitempty"`
	ToolDescriptions int  `json:"tool_descriptions"`
}

// A model mismatch is filtered out before compilation, so record its reason
// against the original settings rather than treating it as a failed match.
func newSendRuleReport(cfg *dto.ResponseTextFilter, preset *dto.SillyTavernPresetConfig, model string) *RuleReport {
	report := &RuleReport{}
	if cfg != nil && cfg.Mode == "rules" && (!cfg.EnableSend || activeFilter(cfg, model) == nil) {
		status := "off"
		if cfg.EnableSend {
			status = "model"
		}
		for i, rule := range cfg.Rules {
			if rule.Stage == "send" {
				report.add("channel", i+1, rule.Name, rule.ID, status)
			}
		}
	}
	if preset != nil && (!preset.EnableSendRegex || (&AdaptationProfile{Preset: preset}).ActivePreset(model) == nil) {
		if parsed, err := preset.ParseAndValidate(); err == nil && parsed != nil {
			for i, script := range parsed.Extensions.RegexScripts {
				if sendPlacement(script) {
					if !preset.EnableSendRegex {
						report.PresetDisabled = true
						break
					}
					report.add("preset", i+1, script.ScriptName, script.ID, "model")
				}
			}
		}
	}
	return report
}

func (r *RuleReport) invalidChannel(cfg *dto.ResponseTextFilter, stage string) {
	if r == nil || cfg == nil || cfg.Mode != "rules" || len(cfg.Rules) > 100 {
		return
	}
	seen := map[string]bool{}
	for i, rule := range cfg.Rules {
		if seen[rule.ID] || rule.Validate() != nil {
			if rule.Stage == stage {
				r.add("channel", i+1, rule.Name, rule.ID, "invalid")
			}
			return
		}
		seen[rule.ID] = true
	}
}

func (r *RuleReport) add(source string, position int, name, id, status string) *RuleResult {
	if r == nil || len(r.Rules) >= 200 {
		return nil
	}
	if name == "" {
		name = id
	}
	if len(name) > 256 {
		name = strings.ToValidUTF8(name[:256], "") + "…"
	}
	step := &RuleResult{Order: position, Source: source, Name: name, Status: status}
	r.Rules = append(r.Rules, step)
	return step
}

func (r *RuleReport) finish() {
	for _, step := range r.Rules {
		if step.Status != "not_run" {
			continue
		}
		switch {
		case step.Changed > 0:
			step.Status = "changed"
		case step.Matches > 0:
			step.Status = "matched"
		case step.Checked > 0:
			step.Status = "no_match"
		case r.Stopped || r.RolledBack:
			continue
		case step.DepthSkipped > 0:
			step.Status = "depth"
		case step.RoleSkipped > 0:
			step.Status = "role"
		default:
			step.Status = "no_text"
		}
	}
}

// Count literal occurrences inside each supported content field separately.
// Do not scan JSON, image URLs, reasoning, tool arguments or tool results.
func countPreviewText(messages []dto.Message, text string) int {
	total := 0
	for _, message := range messages {
		switch message.Role {
		case "system", "user", "assistant", "developer":
		default:
			continue
		}
		switch body := message.Content.(type) {
		case string:
			total += strings.Count(body, text)
		case []any:
			for _, raw := range body {
				part, _ := raw.(map[string]any)
				switch part["type"] {
				case "text", "input_text", "output_text":
					value, _ := part["text"].(string)
					total += strings.Count(value, text)
				}
			}
		case []dto.MediaContent:
			for _, part := range body {
				if part.Type == "text" || part.Type == "input_text" || part.Type == "output_text" {
					total += strings.Count(part.Text, text)
				}
			}
		}
	}
	return total
}
