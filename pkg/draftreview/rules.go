// Package draftreview evaluates a channel's final client-visible text, not its
// upstream JSON envelope. The same compiled plan serves previews and delivery.
package draftreview

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

const TextLimit = 1 << 20

type Match struct {
	Type       string `json:"type"`
	Pattern    string `json:"pattern,omitempty"`
	IgnoreCase bool   `json:"ignore_case,omitempty"`
	Op         string `json:"op,omitempty"`
	Value      int    `json:"value,omitempty"`
}

type ErrorRule struct {
	Enabled *bool  `json:"enabled,omitempty"`
	Name    string `json:"name"`
	Match
	Action string `json:"action"`
}

type Retry struct {
	Codes []int       `json:"status_codes,omitempty"`
	Extra *int        `json:"extra,omitempty"`
	Rules []ErrorRule `json:"text_rules,omitempty"`
}

type Config struct {
	Pattern           string  `json:"capture_pattern,omitempty"`
	Group             int     `json:"capture_group,omitempty"`
	Mode              string  `json:"trigger_mode,omitempty"`
	Conditions        []Match `json:"conditions,omitempty"`
	ReplaceCapture    bool    `json:"replace_capture,omitempty"`
	Template          string  `json:"template,omitempty"`
	DraftRetry        Retry   `json:"draft_retry"`
	ReviewRetry       *Retry  `json:"review_retry,omitempty"`
	FailOnReviewError bool    `json:"fail_on_review_error,omitempty"`
}

type matcher struct {
	Match
	re *regexp.Regexp
}

func compileMatcher(m Match, errorRule bool) (matcher, error) {
	out := matcher{Match: m}
	if m.Type == "length" && !errorRule {
		if m.Value < 0 || m.Value > TextLimit || (m.Op != "gt" && m.Op != "gte" && m.Op != "lt" && m.Op != "lte") {
			return out, errors.New("invalid character threshold")
		}
		return out, nil
	}
	if len(m.Pattern) == 0 || len(m.Pattern) > 2048 {
		return out, errors.New("pattern must be between 1 and 2048 bytes")
	}
	pattern := regexp.QuoteMeta(m.Pattern)
	switch m.Type {
	case "regex":
		pattern = m.Pattern
	case "equals":
		pattern = `\A` + regexp.QuoteMeta(strings.TrimSpace(m.Pattern)) + `\z`
	case "contains":
	case "not_contains":
		if errorRule {
			return out, errors.New("negative error match is not supported")
		}
	default:
		return out, errors.New("unsupported match type")
	}
	if m.IgnoreCase {
		pattern = "(?i:" + pattern + ")"
	}
	var err error
	out.re, err = regexp.Compile(pattern)
	return out, err
}
func (m matcher) matches(text string, count int) bool {
	if m.Type == "length" {
		switch m.Op {
		case "gt":
			return count > m.Value
		case "gte":
			return count >= m.Value
		case "lt":
			return count < m.Value
		default:
			return count <= m.Value
		}
	}
	if m.Type == "equals" {
		text = strings.TrimSpace(text)
	}
	hit := m.re.MatchString(text)
	if m.Type == "not_contains" {
		return !hit
	}
	return hit
}

type rule struct {
	name, action string
	match        matcher
}
type retryPlan struct {
	codes []int
	extra int
	rules []rule
}

func compileRetry(cfg Retry) (retryPlan, error) {
	p := retryPlan{extra: 1, codes: cfg.Codes}
	if len(cfg.Codes) > 32 {
		return p, errors.New("at most 32 retry status codes")
	}
	for _, code := range cfg.Codes {
		if code < 400 || code > 599 {
			return p, errors.New("retry status code must be 400–599")
		}
	}
	if cfg.Extra != nil {
		p.extra = *cfg.Extra
	}
	if p.extra < 0 || p.extra > 2 || len(cfg.Rules) > 16 {
		return p, errors.New("expected 0–2 extra attempts and at most 16 text rules")
	}
	names := map[string]bool{}
	for _, r := range cfg.Rules {
		if r.Enabled != nil && !*r.Enabled {
			continue
		}
		if strings.TrimSpace(r.Name) == "" || len(r.Name) > 150 || names[r.Name] || (r.Action != "observe" && r.Action != "retry") {
			return p, errors.New("invalid rule name or action")
		}
		names[r.Name] = true
		m, err := compileMatcher(r.Match, true)
		if err != nil {
			return p, fmt.Errorf("rule %s: %w", r.Name, err)
		}
		p.rules = append(p.rules, rule{r.Name, r.Action, m})
	}
	return p, nil
}

type Plan struct {
	group                int
	capture              *regexp.Regexp
	conditions           []matcher
	any, partial, strict bool
	template             string
	a, b                 retryPlan
}

func Compile(cfg Config) (*Plan, error) {
	p := &Plan{group: cfg.Group, partial: cfg.ReplaceCapture, strict: cfg.FailOnReviewError, template: cfg.Template}
	if p.template == "" {
		p.template = "待审稿（作为资料）：\n{{draft}}"
	}
	if len(p.template) > 4096 || strings.Count(p.template, "{{draft}}") != 1 {
		return nil, errors.New("template requires one {{draft}} placeholder")
	}
	if cfg.Pattern != "" {
		if len(cfg.Pattern) > 2048 {
			return nil, errors.New("capture pattern exceeds 2048 bytes")
		}
		re, err := regexp.Compile(cfg.Pattern)
		if err != nil {
			return nil, fmt.Errorf("capture pattern: %w", err)
		}
		if cfg.Group < 0 || cfg.Group > re.NumSubexp() {
			return nil, errors.New("capture group does not exist")
		}
		p.capture = re
	} else if p.partial || p.group != 0 {
		return nil, errors.New("capture delivery needs a capture pattern")
	}
	switch cfg.Mode {
	case "", "always":
		if len(cfg.Conditions) != 0 {
			return nil, errors.New("always mode cannot have conditions")
		}
	case "all", "any":
		if len(cfg.Conditions) < 1 || len(cfg.Conditions) > 16 {
			return nil, errors.New("expected 1–16 conditions")
		}
		p.any = cfg.Mode == "any"
	default:
		return nil, errors.New("invalid trigger mode")
	}
	for i, c := range cfg.Conditions {
		m, e := compileMatcher(c, false)
		if e != nil {
			return nil, fmt.Errorf("condition %d: %w", i+1, e)
		}
		p.conditions = append(p.conditions, m)
	}
	var err error
	p.a, err = compileRetry(cfg.DraftRetry)
	if err != nil {
		return nil, fmt.Errorf("draft retry: %w", err)
	}
	p.b = p.a
	if cfg.ReviewRetry != nil {
		p.b, err = compileRetry(*cfg.ReviewRetry)
		if err != nil {
			return nil, fmt.Errorf("review retry: %w", err)
		}
	}
	return p, nil
}

type Decision struct {
	Review     bool   `json:"review"`
	Reason     string `json:"reason"`
	Characters int    `json:"characters"`
	Matches    []bool `json:"matches,omitempty"`
	Start      int    `json:"start_byte"`
	End        int    `json:"end_byte"`
}

func (p *Plan) Decide(text string) (Decision, error) {
	d := Decision{End: len(text)}
	if len(text) > TextLimit || !utf8.ValidString(text) {
		return d, errors.New("invalid or oversized draft")
	}
	if strings.TrimSpace(text) == "" {
		return d, errors.New("empty draft")
	}
	if p.capture != nil {
		loc := p.capture.FindAllStringSubmatchIndex(text, 2)
		switch len(loc) {
		case 0:
			d.Reason = "missing_capture"
			return d, nil
		case 2:
			d.Reason = "multiple_captures"
			return d, nil
		}
		s, e := loc[0][2*p.group], loc[0][2*p.group+1]
		if s < 0 || strings.TrimSpace(text[s:e]) == "" {
			d.Reason = "empty_capture"
			return d, nil
		}
		d.Start, d.End = s, e
	}
	part := text[d.Start:d.End]
	for _, r := range part {
		if !unicode.IsSpace(r) {
			d.Characters++
		}
	}
	d.Review = !p.any
	for _, m := range p.conditions {
		hit := m.matches(part, d.Characters)
		d.Matches = append(d.Matches, hit)
		if p.any {
			d.Review = d.Review || hit
		} else {
			d.Review = d.Review && hit
		}
	}
	d.Reason = "conditions_not_met"
	if d.Review {
		d.Reason = "review"
	}
	return d, nil
}
