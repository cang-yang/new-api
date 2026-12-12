package draftreview

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

type Stage string

const (
	Draft  Stage = "draft"
	Review Stage = "review"
)

// The stage adapter must make at most one dispatch. Text is decoded after all
// channel transforms. Opaque marks results (e.g. tool calls) that cannot be edited.
type Reply struct {
	Text    string
	Opaque  bool
	Refused bool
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
	Status    int    `json:"status,omitempty"`
	ElapsedMS int64  `json:"elapsed_ms"`
}
type Result struct {
	Outcome  string    `json:"outcome"`
	Text     string    `json:"text"`
	Decision *Decision `json:"decision,omitempty"`
	Attempts []Attempt `json:"attempts"`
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
	d, err := p.Decide(a.Text)
	if err != nil {
		return result, err
	}
	result.Decision = &d
	if !d.Review {
		result.Outcome = "skipped"
		result.Text = a.Text
		return result, nil
	}
	part := a.Text
	if p.partial {
		part = part[d.Start:d.End]
	}
	material := strings.Replace(p.template, "{{draft}}", part, 1)
	b, f := p.runStage(ctx, Review, material, p.b, send, &result)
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
		if len(a.Text)-(d.End-d.Start)+len(b.Text) > TextLimit {
			if p.strict {
				return result, errors.New("merged draft exceeds limit")
			}
			result.Outcome = "fallback"
			result.Text = a.Text
			return result, nil
		}
		result.Text = a.Text[:d.Start] + b.Text + a.Text[d.End:]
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
					if rule.match.matches(r.Text, 0) {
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
		retry := f.Retryable && !f.Terminal && i < cfg.extra && (len(cfg.codes) == 0 || f.Status == 200 || slices.Contains(cfg.codes, f.Status))
		if retry && f.RetryAfter > 0 {
			if end, ok := ctx.Deadline(); ok && time.Until(end) <= f.RetryAfter {
				retry = false
			}
		}
		if retry {
			entry.Outcome = "retry"
		}
		out.Attempts = append(out.Attempts, entry)
		if !retry {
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
