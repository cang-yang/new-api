// Package draftreview prepares and evaluates the exact review message once.
// The same compiled plan serves previews and delivery.
package draftreview

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/pkg/textregex"
	"github.com/QuantumNous/new-api/relaykit/dto"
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
	Pattern           string              `json:"capture_pattern,omitempty"`
	Group             int                 `json:"capture_group,omitempty"`
	Mode              string              `json:"trigger_mode,omitempty"`
	Conditions        []Match             `json:"conditions,omitempty"`
	ReplaceCapture    bool                `json:"replace_capture,omitempty"`
	Template          string              `json:"template,omitempty"`
	DraftRules        []dto.TextRegexRule `json:"draft_rules,omitempty"`
	MaterialRules     []dto.TextRegexRule `json:"material_rules,omitempty"`
	DraftRetry        Retry               `json:"draft_retry"`
	ReviewRetry       *Retry              `json:"review_retry,omitempty"`
	FailOnReviewError bool                `json:"fail_on_review_error,omitempty"`
}

type matcher struct {
	Match
	re *dto.UserRegex
}

func compileMatcher(m Match, errorRule bool) (matcher, error) {
	out := matcher{Match: m}
	if m.Type == "length" && !errorRule {
		if m.Value < 0 || m.Value > TextLimit || (m.Op != "gt" && m.Op != "gte" && m.Op != "lt" && m.Op != "lte") {
			return out, errors.New("invalid character threshold")
		}
		return out, nil
	}
	if len(m.Pattern) == 0 || len(m.Pattern) > 16<<10 {
		return out, errors.New("pattern must be between 1 and 16384 bytes")
	}
	switch m.Type {
	case "regex":
		var err error
		out.re, err = dto.CompileUserRegex(m.Pattern, m.IgnoreCase)
		return out, err
	case "equals", "contains":
	case "not_contains":
		if errorRule {
			return out, errors.New("negative error match is not supported")
		}
	default:
		return out, errors.New("unsupported match type")
	}
	return out, nil
}
func (m matcher) matches(text string, count int) (bool, error) {
	if m.Type == "length" {
		switch m.Op {
		case "gt":
			return count > m.Value, nil
		case "gte":
			return count >= m.Value, nil
		case "lt":
			return count < m.Value, nil
		default:
			return count <= m.Value, nil
		}
	}
	if m.re != nil {
		return m.re.MatchString(text)
	}
	pattern := m.Pattern
	if m.Type == "equals" {
		text, pattern = strings.TrimSpace(text), strings.TrimSpace(pattern)
		if m.IgnoreCase {
			return strings.EqualFold(text, pattern), nil
		}
		return text == pattern, nil
	}
	if m.IgnoreCase {
		text, pattern = strings.ToLower(text), strings.ToLower(pattern)
	}
	hit := strings.Contains(text, pattern)
	if m.Type == "not_contains" {
		return !hit, nil
	}
	return hit, nil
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
	group                     int
	capture                   *dto.UserRegex
	draftRules, materialRules []textregex.Rule
	conditions                []matcher
	any, partial, strict      bool
	template                  string
	a, b                      retryPlan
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
		if len(cfg.Pattern) > 16<<10 {
			return nil, errors.New("capture pattern exceeds 16384 bytes")
		}
		re, err := dto.CompileUserRegex(cfg.Pattern, false)
		if err != nil {
			return nil, fmt.Errorf("capture pattern: %w", err)
		}
		if !re.HasGroup(cfg.Group) {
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
	p.draftRules, err = compileReviewRules(cfg.DraftRules)
	if err != nil {
		return nil, fmt.Errorf("draft rules: %w", err)
	}
	p.materialRules, err = compileReviewRules(cfg.MaterialRules)
	if err != nil {
		return nil, fmt.Errorf("review message rules: %w", err)
	}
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

var matchMacro = regexp.MustCompile(`(?i)\{\{match\}\}`)

func compileReviewRules(rows []dto.TextRegexRule) ([]textregex.Rule, error) {
	if len(rows) > 16 {
		return nil, errors.New("at most 16 rules per step")
	}
	compiled := make([]textregex.Rule, 0, len(rows))
	ids := map[string]bool{}
	for i, row := range rows {
		if ids[row.ID] {
			return nil, fmt.Errorf("rule %d: duplicate ID", i+1)
		}
		ids[row.ID] = true
		if row.Stage == "" {
			row.Stage = "receive"
		}
		if row.Stage != "receive" || len(row.Roles) > 0 || row.MinDepth != nil || row.MaxDepth != nil || row.SourceScriptID != "" || row.SourcePresetID != "" {
			return nil, fmt.Errorf("rule %d: only review text is available", i+1)
		}
		if err := row.Validate(); err != nil {
			return nil, fmt.Errorf("rule %d: %w", i+1, err)
		}
		if row.Disabled {
			// Keep a placeholder so diagnostics use the editor's original numbering.
			compiled = append(compiled, textregex.Rule{})
			continue
		}
		re, global, err := dto.CompileTextRegex(row.Pattern)
		if err != nil {
			return nil, fmt.Errorf("rule %d: %w", i+1, err)
		}
		compiled = append(compiled, textregex.Rule{Pattern: re, Global: global, ReplaceBy: matchMacro.ReplaceAllLiteralString(row.Replacement, "$0"), Extract: row.Action == "extract", MissingEmpty: row.MissingMatch == "empty", MissingError: row.MissingMatch == "error", TrimCapture: row.TrimCapture, TrimStrings: row.TrimStrings})
	}
	return compiled, nil
}

// MergeRange is relative to the client-ready draft. Decision.Start and End
// address the review source, which may be transformed independently.
type MergeRange struct {
	Start int `json:"start_byte"`
	End   int `json:"end_byte"`
}

type Decision struct {
	Preparation *Preparation `json:"preparation,omitempty"`
	MergeTarget *MergeRange  `json:"merge_target,omitempty"`
	MergeError  string       `json:"merge_error,omitempty"`
	Review      bool         `json:"review"`
	Reason      string       `json:"reason"`
	Characters  int          `json:"characters"`
	Matches     []bool       `json:"matches,omitempty"`
	Start       int          `json:"start_byte"`
	End         int          `json:"end_byte"`
	Candidate   string       `json:"-"`
	Source      string       `json:"-"`
	Changes     []bool       `json:"changes,omitempty"`
}

// Preparation is also serialized into administrator logs. Keep it bounded
// and independent of user-supplied identifiers, names, patterns and prose.
type Preparation struct {
	Empty      bool       `json:"empty,omitempty"`
	Draft      []RuleStep `json:"draft,omitempty"`
	Material   []RuleStep `json:"material,omitempty"`
	Mode       string     `json:"mode"`
	Conditions int        `json:"conditions"`
	StoppedAt  string     `json:"stopped_at,omitempty"`
}

type RuleStep struct {
	Order   int    `json:"order"`
	Status  string `json:"status"`
	Matches int    `json:"matches"`
}

func (p *Plan) selectPassage(text string) Decision {
	d := Decision{End: len(text)}
	if p.capture != nil {
		loc, err := p.capture.Ranges(text, p.group, 2)
		if err != nil {
			d.Reason = "review_regex_failed"
			return d
		}
		switch len(loc) {
		case 0:
			d.Reason = "missing_capture"
			return d
		case 2:
			d.Reason = "multiple_captures"
			return d
		}
		s, e := loc[0][0], loc[0][1]
		if s < 0 || strings.TrimSpace(text[s:e]) == "" {
			d.Reason = "empty_capture"
			return d
		}
		d.Start, d.End = s, e
	}
	return d
}

// Decide previews one raw draft using the same sequence as a live review.
func (p *Plan) Decide(text string) (Decision, error) {
	return p.prepareReview(Reply{Text: text})
}

func (p *Plan) evaluateCandidate(text string) (Decision, error) {
	if len(text) > TextLimit || !utf8.ValidString(text) {
		return Decision{}, errors.New("invalid or oversized draft")
	}
	if strings.TrimSpace(text) == "" {
		return Decision{}, errors.New("empty draft")
	}
	d := Decision{End: len(text)}
	for _, r := range text {
		if !unicode.IsSpace(r) {
			d.Characters++
		}
	}
	d.Review = !p.any
	for _, m := range p.conditions {
		hit, err := m.matches(text, d.Characters)
		if err != nil {
			d.Review, d.Reason = false, "review_regex_failed"
			return d, err
		}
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
