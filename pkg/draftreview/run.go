package draftreview

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/pkg/textregex"
)

type Stage string

const (
	Draft  Stage = "draft"
	Review Stage = "review"
)

// Text is the client-ready reply used for retries, merging and fallback.
// BeforeRegex is the review source; nil means Text is unchanged.
type Reply struct {
	Text         string
	BeforeRegex  *string  `json:"-"`
	Alternatives []string `json:"-"` // distinct sources with the same client delivery
	Opaque       bool
	Refused      bool
}
type Failure struct {
	Reason     string // host-defined diagnostic only, never provider text
	Cause      error
	Retryable  bool
	Terminal   bool // A request-wide restriction must not fall back to the draft.
	RetryAfter time.Duration
	Status     int
}
type Dispatch func(ctx context.Context, stage Stage, material string) (Reply, *Failure)
type Attempt struct {
	Reason    string `json:"reason,omitempty"`
	Stage     Stage  `json:"stage"`
	Number    int    `json:"attempt"`
	Rule      string `json:"rule,omitempty"`
	Outcome   string `json:"outcome"`
	RetryStop string `json:"retry_stop,omitempty"`
	Status    int    `json:"status,omitempty"`
	ElapsedMS int64  `json:"elapsed_ms"`
}
type Result struct {
	Outcome  string    `json:"outcome"`
	Text     string    `json:"text"`
	Decision *Decision `json:"decision,omitempty"`
	Attempts []Attempt `json:"attempts"`
}

func pendingRules(rules []textregex.Rule) []RuleStep {
	steps := make([]RuleStep, len(rules))
	for i, rule := range rules {
		steps[i] = RuleStep{Order: i + 1, Status: "not_run"}
		if rule.Pattern == nil {
			steps[i].Status = "disabled"
		}
	}
	return steps
}

func applyReviewRules(text string, rules []textregex.Rule, steps []RuleStep, d *Decision, deadline time.Time) (string, error) {
	for i, rule := range rules {
		step := &steps[i]
		if step.Status == "disabled" {
			continue
		}
		if time.Now().After(deadline) {
			step.Status = "failed"
			return "", errors.New("review regex execution limit exceeded")
		}
		next, err := rule.ReplaceCounting(text, TextLimit, &step.Matches)
		if err != nil {
			step.Status = "failed"
			if errors.Is(err, textregex.ErrRequiredMatch) {
				step.Status = "required"
			}
			return "", fmt.Errorf("review rule %d: %w", i+1, err)
		}
		changed := next != text
		switch {
		case changed:
			step.Status = "changed"
		case step.Matches > 0:
			step.Status = "matched"
		default:
			step.Status = "no_match"
		}
		d.Changes = append(d.Changes, changed)
		text = next
	}
	if len(text) > TextLimit || !utf8.ValidString(text) {
		return "", errors.New("empty or oversized review input")
	}
	if strings.TrimSpace(text) == "" {
		d.Preparation.Empty = true
		return "", errors.New("empty or oversized review input")
	}
	return text, nil
}

func (p *Plan) prepareReview(a Reply) (Decision, error) {
	source := a.Text
	if a.BeforeRegex != nil {
		source = *a.BeforeRegex
	}
	deadline := time.Now().Add(2 * time.Second)
	first, err := p.prepareSource(source, deadline)
	if err != nil {
		return first, err
	}
	for _, other := range a.Alternatives {
		next, err := p.prepareSource(other, deadline)
		if err != nil {
			return next, err
		}
		// Compare what B will actually receive. For a partial rewrite the
		// passage identifying the replacement must agree as well.
		if first.Review != next.Review || first.Reason != next.Reason || first.Candidate != next.Candidate ||
			p.partial && first.Review && first.Source[first.Start:first.End] != next.Source[next.Start:next.End] {
			return Decision{Reason: "review_source_conflict"}, errors.New("multiple distinct review manuscripts")
		}
	}
	return first, nil
}

func (p *Plan) prepareSource(source string, deadline time.Time) (Decision, error) {
	if len(source) > TextLimit || !utf8.ValidString(source) || strings.TrimSpace(source) == "" {
		return Decision{Reason: "review_source_unavailable"}, errors.New("could not read the original draft")
	}
	trace := &Preparation{Draft: pendingRules(p.draftRules), Material: pendingRules(p.materialRules), Mode: "always", Conditions: len(p.conditions)}
	if p.any {
		trace.Mode = "any"
	} else if len(p.conditions) > 0 {
		trace.Mode = "all"
	}
	d := Decision{Preparation: trace}
	source, err := applyReviewRules(source, p.draftRules, trace.Draft, &d, deadline)
	if err != nil {
		trace.StoppedAt = "draft"
		d.Reason = "review_regex_failed"
		return d, err
	}
	selection := p.selectPassage(source)
	d.Start, d.End, d.Source = selection.Start, selection.End, source
	if selection.Reason != "" {
		trace.StoppedAt = "capture"
		d.Reason = selection.Reason
		if selection.Reason == "review_regex_failed" {
			return d, errors.New("review capture failed")
		}
		return d, nil
	}
	material := strings.Replace(p.template, "{{draft}}", source[d.Start:d.End], 1)
	material, err = applyReviewRules(material, p.materialRules, trace.Material, &d, deadline)
	if err != nil {
		trace.StoppedAt = "material"
		d.Reason = "review_regex_failed"
		return d, err
	}
	decision, err := p.evaluateCandidate(material)
	decision.Preparation = trace
	if err != nil {
		trace.StoppedAt = "conditions"
	}
	decision.Start, decision.End = d.Start, d.End
	decision.Source, decision.Candidate, decision.Changes = source, material, d.Changes
	return decision, err
}

func (p *Plan) Run(ctx context.Context, send Dispatch) (Result, error) {
	result := Result{Outcome: "failed"}
	a, f := p.runStage(ctx, Draft, "", p.a, send, &result)
	if f != nil {
		return result, f.Cause
	}
	if a.Opaque {
		result.Outcome = "draft_only"
		result.Text = a.Text
		return result, nil
	}
	d, err := p.prepareReview(a)
	result.Decision = &d
	if err != nil && p.strict {
		return result, err
	}
	if !d.Review {
		result.Outcome = "skipped"
		result.Text = a.Text
		return result, nil
	}
	// Only the merge target belongs to the client-ready copy. Never apply
	// review-source offsets to a different string.
	target := d
	if p.partial && d.Source != a.Text {
		target = p.selectPassage(a.Text)
		if target.Reason == "missing_capture" && strings.TrimSpace(a.Text) == strings.TrimSpace(d.Source[d.Start:d.End]) {
			target = Decision{End: len(a.Text)}
		}
		if target.Reason != "" {
			d.Preparation.StoppedAt = "target"
			d.Review, d.Reason = false, "review_source_unavailable"
			if p.strict {
				return result, errors.New("could not locate the replacement in the client draft")
			}
			result.Outcome, result.Text = "skipped", a.Text
			return result, nil
		}
	}
	if p.partial {
		d.MergeTarget = &MergeRange{Start: target.Start, End: target.End}
	}
	b, f := p.runStage(ctx, Review, d.Candidate, p.b, send, &result)
	if f != nil {
		if e := ctx.Err(); e != nil {
			return result, e
		}
		if f.Terminal || p.strict {
			return result, f.Cause
		}
		result.Outcome = "fallback"
		result.Text = a.Text
		return result, nil
	}
	result.Text = b.Text
	if p.partial {
		if len(a.Text)-(target.End-target.Start)+len(b.Text) > TextLimit {
			d.MergeError = "merge_limit"
			if p.strict {
				return result, errors.New("merged draft exceeds limit")
			}
			result.Outcome = "fallback"
			result.Text = a.Text
			return result, nil
		}
		result.Text = a.Text[:target.Start] + b.Text + a.Text[target.End:]
	}
	result.Outcome = "reviewed"
	return result, nil
}
func (p *Plan) runStage(ctx context.Context, s Stage, material string, cfg retryPlan, send Dispatch, out *Result) (Reply, *Failure) {
	for i := 0; ; i++ {
		if err := ctx.Err(); err != nil {
			return Reply{}, &Failure{Cause: err, Terminal: true}
		}
		started := time.Now()
		r, f := send(ctx, s, material)
		entry := Attempt{Stage: s, Number: i + 1, Outcome: "accepted", ElapsedMS: time.Since(started).Milliseconds()}
		if err := ctx.Err(); err != nil {
			f = &Failure{Cause: err, Terminal: true}
		}
		if f == nil {
			switch {
			case r.Refused && s == Review:
				f = &Failure{Cause: errors.New("review was refused"), Reason: "review_refused", Terminal: true}
			case r.Opaque && s == Review:
				f = &Failure{Cause: errors.New("review did not return editable text"), Reason: "non_text_reply"}
			case !r.Opaque && (len(r.Text) > TextLimit || !utf8.ValidString(r.Text) || strings.TrimSpace(r.Text) == ""):
				f = &Failure{Cause: errors.New("invalid final text"), Reason: "invalid_text"}
			case !r.Opaque:
				for _, rule := range cfg.rules {
					hit, matchErr := rule.match.matches(r.Text, 0)
					if matchErr != nil {
						f = &Failure{Cause: matchErr, Reason: "review_regex_failed"}
						break
					}
					if hit {
						entry.Rule = rule.name
						if rule.action == "retry" {
							f = &Failure{Cause: errors.New("final text matched an error rule"), Reason: "content_rule", Retryable: true, Status: 200}
						}
						break
					}
				}
			}
		}
		if f == nil {
			entry.Status = 200
			out.Attempts = append(out.Attempts, entry)
			return r, nil
		}
		if f.Cause == nil {
			f.Cause = errors.New("stage failed")
		}
		entry.Status = f.Status
		entry.Reason = f.Reason
		if entry.Reason == "" && ctx.Err() != nil {
			entry.Reason = "request_cancelled"
		}
		entry.Outcome = "failed"
		end, bounded := ctx.Deadline()
		switch {
		case f.Terminal || !f.Retryable:
			entry.RetryStop = "not_retryable"
		case len(cfg.codes) != 0 && f.Status != 200 && !slices.Contains(cfg.codes, f.Status):
			entry.RetryStop = "status_filter"
		case i >= cfg.extra:
			entry.RetryStop = "attempt_limit"
		case bounded && time.Until(end)-f.RetryAfter <= time.Since(started)+time.Second:
			// Reserve one observed attempt plus time to deliver a valid fallback.
			entry.RetryStop = "time_budget"
		default:
			entry.Outcome = "retry"
		}
		out.Attempts = append(out.Attempts, entry)
		if entry.RetryStop != "" {
			return Reply{}, f
		}
		if f.RetryAfter > 0 {
			timer := time.NewTimer(f.RetryAfter)
			select {
			case <-timer.C:
			case <-ctx.Done():
				timer.Stop()
				return Reply{}, &Failure{Cause: ctx.Err(), Terminal: true}
			}
		}
	}
}
