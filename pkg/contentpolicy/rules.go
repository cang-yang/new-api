// Package contentpolicy evaluates complete response samples without making
// routing, billing or network decisions. Preview uses the same compiled rules.
package contentpolicy

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/dlclark/regexp2/v2"
)

const Option = "ContentFailoverConfig"
const Limit = 1 << 20
const stageRegexBudget = 400 * time.Millisecond

type Config struct {
	Enabled bool   `json:"enabled"`
	Rules   []Rule `json:"rules"`
}
type Rule struct {
	Name           string   `json:"name"`
	Enabled        bool     `json:"enabled"`
	Scope          string   `json:"scope"`
	Models         []string `json:"models"`
	Stages         []string `json:"stages"`
	Kind           string   `json:"kind"`
	Target         string   `json:"target"`
	Pattern        string   `json:"pattern"`
	Action         string   `json:"action"`
	StructuredOnly bool     `json:"structured_only,omitempty"`
	FieldType      string   `json:"field_type,omitempty"`
	re             *regexp.Regexp
	preset         *regexp2.Regexp
}
type Rules []Rule
type Policy struct{ rules Rules }

func Compile(c Config) (*Policy, error) {
	p := &Policy{}
	if len(c.Rules) > 64 {
		return nil, fmt.Errorf("最多支持 64 条规则")
	}
	names := map[string]bool{}
	for i, r := range c.Rules {
		if strings.TrimSpace(r.Name) == "" || len(r.Name) > 150 || names[r.Name] {
			return nil, fmt.Errorf("第 %d 条规则需要一个不重复的名称", i+1)
		}
		names[r.Name] = true
		if !slices.Contains([]string{"include", "exclude", "all"}, r.Scope) || (r.Scope == "include" && len(r.Models) == 0) || len(r.Models) > 256 {
			return nil, fmt.Errorf("%s：请选择有效的模型范围", r.Name)
		}
		for _, m := range r.Models {
			if strings.TrimSpace(m) != m || m == "" || len(m) > 256 {
				return nil, fmt.Errorf("%s：模型名称无效", r.Name)
			}
		}
		if len(r.Stages) == 0 || len(r.Stages) > 2 {
			return nil, fmt.Errorf("%s：请选择检查位置", r.Name)
		}
		for _, s := range r.Stages {
			if s != "upstream" && s != "final" {
				return nil, fmt.Errorf("%s：未知检查位置", r.Name)
			}
		}
		if r.Action != "observe" && r.Action != "retry" && r.Action != "cooldown" {
			return nil, fmt.Errorf("%s：未知命中动作", r.Name)
		}
		if r.Target != "body" && r.Target != "answer" {
			return nil, fmt.Errorf("%s：未知检查对象", r.Name)
		}
		switch r.Kind {
		case "preset_regex":
			// g is accepted like in a preset; one match is one decision,
			// regardless of the number of occurrences.
			re, _, err := dto.CompileTextRegex(r.Pattern)
			if err != nil {
				return nil, fmt.Errorf("%s：%w", r.Name, err)
			}
			r.preset = re
		case "field":
			if strings.TrimSpace(r.Pattern) == "" || len(r.Pattern) > 256 || !slices.Contains([]string{"any", "string", "number", "boolean", "array", "object"}, r.FieldType) {
				return nil, fmt.Errorf("%s：请指定顶层字段名和字段类型", r.Name)
			}
		case "regex", "contains":
			if r.Pattern == "" || len(r.Pattern) > 2048 {
				return nil, fmt.Errorf("%s：请输入不超过 2048 字节的匹配式", r.Name)
			}
			if r.Kind == "regex" {
				re, err := regexp.Compile(r.Pattern)
				if err != nil {
					// Preserve literal slashes in existing rules, but let lookarounds
					// and backreferences use the bounded preset matcher.
					r.preset, _, err = dto.CompileTextRegex("(?:" + r.Pattern + ")")
					if err != nil {
						return nil, fmt.Errorf("%s：%w", r.Name, err)
					}
				}
				r.re = re
			}
		case "invalid_json":
		case "empty":
			if r.Target != "answer" {
				return nil, fmt.Errorf("%s：空回复规则需要选择回复正文", r.Name)
			}
		default:
			return nil, fmt.Errorf("%s：未知判断方式", r.Name)
		}
		if c.Enabled && r.Enabled {
			p.rules = append(p.rules, r)
		}
	}
	return p, nil
}
func (p *Policy) Select(model string) (out Rules) {
	if p == nil {
		return
	}
	for _, r := range p.rules {
		if r.Scope == "all" || (r.Scope == "include") == slices.Contains(r.Models, model) {
			out = append(out, r)
		}
	}
	return
}
func (rs Rules) Needs(stage string, enforceOnly bool) bool {
	for _, r := range rs {
		if (stage == "" || slices.Contains(r.Stages, stage)) && (!enforceOnly || r.Action != "observe") {
			return true
		}
	}
	return false
}

func (rs Rules) ForRequest(structured bool) Rules {
	if structured {
		return rs
	}
	var out Rules
	for i, r := range rs {
		if r.StructuredOnly {
			if out == nil {
				out = append(make(Rules, 0, len(rs)), rs[:i]...)
			}
			continue
		}
		if out != nil {
			out = append(out, r)
		}
	}
	if out == nil {
		return rs
	}
	return out
}
func validField(b []byte, name, kind string) bool {
	var obj map[string]json.RawMessage
	if json.Unmarshal(b, &obj) != nil {
		return false
	}
	v := bytes.TrimSpace(obj[name])
	if len(v) == 0 {
		return false
	}
	switch kind {
	case "any":
		return true
	case "string":
		return v[0] == '"'
	case "number":
		return v[0] == '-' || (v[0] >= '0' && v[0] <= '9')
	case "boolean":
		return v[0] == 't' || v[0] == 'f'
	case "array":
		return v[0] == '['
	case "object":
		return v[0] == '{'
	}
	return false
}

// Only Chat Completions envelopes are eligible for answer extraction.
// Missing or unrecognised envelopes aren't evidence of an empty answer.
func answers(body []byte) ([][]byte, bool) {
	var v struct {
		Choices []struct {
			Message *struct {
				Content   json.RawMessage
				ToolCalls []struct{ Function struct{ Name string } } `json:"tool_calls"`
			}
		}
	}
	if json.Unmarshal(body, &v) != nil || len(v.Choices) == 0 {
		return nil, false
	}
	var out [][]byte
	for _, c := range v.Choices {
		if c.Message == nil {
			return nil, false
		}
		tool := false
		for _, tc := range c.Message.ToolCalls {
			if tc.Function.Name != "" {
				tool = true
			}
		}
		var text string
		if len(c.Message.Content) > 0 && json.Unmarshal(c.Message.Content, &text) != nil {
			var parts []struct {
				Type string
				Text string
			}
			if json.Unmarshal(c.Message.Content, &parts) != nil {
				continue
			}
			var s strings.Builder
			for _, p := range parts {
				if p.Type == "text" {
					s.WriteString(p.Text)
				}
			}
			text = s.String()
		}
		if tool && strings.TrimSpace(text) == "" {
			continue
		}
		out = append(out, []byte(text))
	}
	return out, true
}

type Finding struct {
	Rule
	Incomplete bool
	Excerpt    *string // Only set for explicit previews. Never recorded in relay logs.
}

// AnswerSampleIssue distinguishes unreadable samples from evaluated non-matches
// in the interactive preview. It never influences live failover.
func AnswerSampleIssue(body []byte) string {
	texts, ok := answers(body)
	if !ok {
		return "not_chat_response"
	}
	if len(texts) == 0 {
		return "no_answer_text"
	}
	return ""
}

func (rs Rules) Match(stage string, body []byte) []Finding {
	return rs.inspect(stage, body, false, time.Now().Add(stageRegexBudget))
}

func (rs Rules) Preview(stage string, body []byte) []Finding {
	return rs.inspect(stage, body, true, time.Now().Add(stageRegexBudget))
}

func (rs Rules) inspect(stage string, body []byte, preview bool, deadline time.Time) (hits []Finding) {
	var texts [][]byte
	var decoded bool
	for _, r := range rs {
		if !slices.Contains(r.Stages, stage) {
			continue
		}
		targets := [][]byte{body}
		if r.Target == "answer" {
			if !decoded {
				texts, _ = answers(body)
				decoded = true
			}
			targets = texts
		}
	targetLoop:
		for _, b := range targets {
			match := false
			start, end := -1, 0
			switch r.Kind {
			case "field":
				match = !validField(b, r.Pattern, r.FieldType)
			case "regex":
				if r.re != nil {
					if !preview {
						match = r.re.Match(b)
					} else if loc := r.re.FindIndex(b); loc != nil {
						start, end, match = loc[0], loc[1], true
					}
					break
				}
				fallthrough
			case "preset_regex":
				// In addition to the shared preset compiler's per-match timeout,
				// do not start more expensive searches after the stage budget.
				if !time.Now().Before(deadline) {
					hits = append(hits, Finding{Rule: r, Incomplete: true})
					break targetLoop
				}
				var err error
				if preview {
					var m *regexp2.Match
					m, err = r.preset.FindStringMatch(string(b))
					if m != nil && err == nil {
						i, n := m.ByteRange()
						start, end, match = i, i+n, true
					}
				} else {
					match, err = r.preset.MatchString(string(b))
				}
				if err != nil {
					hits = append(hits, Finding{Rule: r, Incomplete: true})
					break targetLoop
				}
			case "contains":
				start = bytes.Index(b, []byte(r.Pattern))
				match, end = start >= 0, start+len(r.Pattern)
			case "invalid_json":
				match = !json.Valid(b)
			case "empty":
				match = len(bytes.TrimSpace(b)) == 0
			}
			if match {
				finding := Finding{Rule: r}
				if preview && start >= 0 {
					part := b[start:end]
					if len(part) > 512 {
						n := 512
						for n > 0 && !utf8.RuneStart(part[n]) {
							n--
						}
						excerpt := string(part[:n]) + "…"
						finding.Excerpt = &excerpt
					} else {
						excerpt := string(part)
						finding.Excerpt = &excerpt
					}
				}
				hits = append(hits, finding)
				if r.Action != "observe" {
					return
				}
				break
			}
		}
	}
	return
}
