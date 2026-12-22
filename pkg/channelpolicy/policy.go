// Package channelpolicy compiles the same bounded predicates for dry runs and live attempts.
package channelpolicy

import (
	"fmt"
	"slices"
	"strings"

	"github.com/QuantumNous/new-api/pkg/contentpolicy"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/setting/operation_setting"
)

type Policy struct {
	Config   *dto.ChannelRecovery
	content  *contentpolicy.Policy
	messages *contentpolicy.Policy
	ranges   map[int][]operation_setting.StatusCodeRange
}

func Compile(cfg *dto.ChannelRecovery, id int) (*Policy, error) {
	if cfg == nil {
		return nil, nil
	}
	if !slices.Contains([]string{"inherit", "off", "custom"}, cfg.Mode) || cfg.MaxRetries < 1 || cfg.MaxRetries > 8 || cfg.MaxWait < 0 || cfg.MaxWait > 120 || len(cfg.Rules) > 32 || cfg.Rules == nil {
		return nil, fmt.Errorf("invalid channel retry limits")
	}
	p := &Policy{Config: cfg, ranges: map[int][]operation_setting.StatusCodeRange{}}
	var content, messages []contentpolicy.Rule
	names := map[string]bool{}
	for i, r := range cfg.Rules {
		if err := validate(r, cfg, id); err != nil {
			return nil, fmt.Errorf("rule %d: %w", i+1, err)
		}
		if names[r.Name] {
			return nil, fmt.Errorf("duplicate recovery rule %d", i+1)
		}
		names[r.Name] = true
		scope := "all"
		if len(r.Models) > 0 {
			scope = "include"
			if r.Exclude {
				scope = "exclude"
			}
		}
		item := contentpolicy.Rule{Name: r.Name, Enabled: r.Enabled, Kind: r.Kind, Scope: scope, Models: r.Models, Target: "answer", Pattern: r.Pattern, Stages: []string{"final"}, Action: "retry", StructuredOnly: r.StructuredOnly, FieldType: r.FieldType}
		if r.Body {
			item.Target = "body"
		}
		if r.Upstream {
			item.Stages = []string{"upstream"}
		}
		if r.Effect == "observe" {
			item.Action = "observe"
		}
		switch r.Kind {
		case "transport":
		case "error", "status":
			ranges, err := operation_setting.ParseHTTPStatusCodeRanges(r.Statuses)
			if err != nil || len(ranges) == 0 && r.Kind == "status" || len(ranges) > 0 && ranges[0].Start < 400 {
				return nil, fmt.Errorf("invalid HTTP errors in rule %d", i+1)
			}
			p.ranges[i] = ranges
			if r.Kind == "error" && r.Pattern != "" {
				item.Kind = "preset_regex"
				item.Target = "body"
				item.Stages = []string{"upstream"}
				item.Action = "observe"
				messages = append(messages, item)
			}
		default:
			content = append(content, item)
		}
	}
	var err error
	p.content, err = contentpolicy.Compile(contentpolicy.Config{Enabled: true, Rules: content})
	if err != nil {
		return nil, err
	}
	p.messages, err = contentpolicy.Compile(contentpolicy.Config{Enabled: true, Rules: messages})
	return p, err
}

func validate(r dto.RecoveryRule, cfg *dto.ChannelRecovery, id int) error {
	if r.Name == "" || strings.TrimSpace(r.Name) != r.Name || len(r.Name) > 150 || len(r.Pattern) > 2048 || len(r.Code) > 128 || len(r.Statuses) > 256 || len(r.Models) > 256 || r.Models == nil || len(r.Steps) > 6 || r.Steps == nil || !slices.Contains([]string{"observe", "stop", "retry"}, r.Effect) {
		return fmt.Errorf("invalid rule")
	}
	for _, m := range r.Models {
		if m == "" || strings.TrimSpace(m) != m || len(m) > 256 {
			return fmt.Errorf("invalid client model")
		}
	}
	if r.Kind == "error" && strings.TrimSpace(r.Code) == "" && r.Pattern == "" {
		return fmt.Errorf("enter an error code or message expression")
	}
	var attempts, wait int
	seen := map[int]bool{id: true}
	switched := false
	for _, step := range r.Steps {
		if step.Attempts < 1 || step.Attempts > 5 || step.Delay < 0 || step.Delay > 60 || step.Cooldown < 0 || step.Cooldown > 3600 {
			return fmt.Errorf("invalid retry interval or attempts")
		}
		switch step.Action {
		case "same":
			if switched || step.Rebuild {
				return fmt.Errorf("retry the original channel before switching")
			}
		case "target":
			if step.Channel <= 0 || seen[step.Channel] {
				return fmt.Errorf("select a different backup channel")
			}
			seen[step.Channel] = true
			switched = true
		case "auto":
			switched = true
		default:
			return fmt.Errorf("invalid retry action")
		}
		attempts += step.Attempts
		for j := range step.Attempts {
			wait += step.Wait(j)
		}
	}
	if r.Effect == "retry" && (attempts == 0 || attempts > cfg.MaxRetries || wait > cfg.MaxWait) {
		return fmt.Errorf("retry plan exceeds limits or has no steps")
	}
	return nil
}

func (p *Policy) Content(model string, structured bool) contentpolicy.Rules {
	if p == nil || p.Config.Mode != "custom" {
		return nil
	}
	return p.content.Select(model).ForRequest(structured)
}
func (p *Policy) Index(name string) int {
	return slices.IndexFunc(p.Config.Rules, func(r dto.RecoveryRule) bool { return r.Name == name })
}

func (p *Policy) Failure(model string, status int, code, message string, transport bool) int {
	var matches []contentpolicy.Finding
	if len(message) > contentpolicy.Limit {
		return -1
	}
	if message != "" {
		matches = p.messages.Select(model).Match("upstream", []byte(message))
	}
	for i, r := range p.Config.Rules {
		if !r.Enabled || len(r.Models) > 0 && slices.Contains(r.Models, model) == r.Exclude {
			continue
		}
		if transport && r.Kind == "transport" {
			return i
		}
		ranges, ok := p.ranges[i]
		if transport || !ok || len(ranges) > 0 && !slices.ContainsFunc(ranges, func(s operation_setting.StatusCodeRange) bool { return s.Start <= status && status <= s.End }) {
			continue
		}
		if r.Kind == "error" && (r.Code != "" && r.Code != code || r.Pattern != "" && !slices.ContainsFunc(matches, func(f contentpolicy.Finding) bool { return f.Name == r.Name && !f.Incomplete })) {
			continue
		}
		return i
	}
	return -1
}

func Blocked(status int, code string) bool {
	if status == 401 || status == 403 || status == 402 || operation_setting.IsAlwaysSkipRetryStatusCode(status) {
		return true
	}
	switch strings.ToLower(code) {
	case "content_policy_violation", "content_filter", "safety", "cyber_policy", "session_blocked_by_cyber_policy", "insufficient_quota", "invalid_api_key", "local_intercept_input_too_large", "context_length_exceeded", "permission_denied", "moderation_blocked":
		return true
	}
	return false
}
