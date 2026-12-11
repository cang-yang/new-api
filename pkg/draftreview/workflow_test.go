package draftreview

import (
	"context"
	"errors"
	"github.com/stretchr/testify/require"
	"strings"
	"testing"
)

func TestDraftReviewPreservesOriginalAndRetriesOnlyFailedStage(t *testing.T) {
	p, e := Compile(Config{Pattern: `(?s)<game>(.*?)</game>`, Group: 1, ReplaceCapture: true, Mode: "all", Conditions: []Match{{Type: "length", Op: "gt", Value: 1}, {Type: "contains", Pattern: "雨"}}, DraftRetry: Retry{Rules: []ErrorRule{{Name: "busy", Match: Match{Type: "equals", Pattern: "服务繁忙"}, Action: "retry"}}}})
	require.NoError(t, e)
	var stages []Stage
	var materials []string
	run, err := p.Run(t.Context(), func(ctx context.Context, s Stage, m string) (Reply, *Failure) {
		stages = append(stages, s)
		materials = append(materials, m)
		switch len(stages) {
		case 1:
			return Reply{Text: " 服务繁忙\n"}, nil
		case 2:
			return Reply{Text: "前<game>雨\n落</game>后"}, nil
		case 3:
			return Reply{}, &Failure{Cause: errors.New("busy"), Status: 503, Retryable: true}
		default:
			return Reply{Text: `$1\雪`}, nil
		}
	})
	require.NoError(t, err)
	require.Equal(t, []Stage{Draft, Draft, Review, Review}, stages)
	require.Equal(t, "待审稿（作为资料）：\n雨\n落", materials[2])
	require.Equal(t, materials[2], materials[3])
	require.Equal(t, `前<game>$1\雪</game>后`, run.Text)
	require.Equal(t, "busy", run.Attempts[0].Rule)
}

func TestDraftReviewLimitsAndFallback(t *testing.T) {
	zero := 0
	cfg := Config{ReviewRetry: &Retry{Extra: &zero}}
	p, e := Compile(cfg)
	require.NoError(t, e)
	for _, terminal := range []bool{false, true} {
		result, err := p.Run(t.Context(), func(_ context.Context, s Stage, _ string) (Reply, *Failure) {
			if s == Draft {
				return Reply{Text: "稿"}, nil
			}
			return Reply{}, &Failure{Cause: errors.New("unavailable"), Retryable: true, Terminal: terminal}
		})
		require.Len(t, result.Attempts, 2)
		if terminal {
			require.Error(t, err)
			require.Empty(t, result.Text)
		} else {
			require.NoError(t, err)
			require.Equal(t, "fallback", result.Outcome)
			require.Equal(t, "稿", result.Text)
		}
	}
	cfg.FailOnReviewError = true
	p, e = Compile(cfg)
	require.NoError(t, e)
	r, err := p.Run(t.Context(), func(_ context.Context, s Stage, _ string) (Reply, *Failure) {
		return Reply{Text: "稿", Opaque: s == Review}, nil
	})
	require.Error(t, err)
	require.Empty(t, r.Text)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	r, err = p.Run(ctx, func(context.Context, Stage, string) (Reply, *Failure) { cancel(); return Reply{Text: "稿"}, nil })
	require.ErrorIs(t, err, context.Canceled)
	require.Len(t, r.Attempts, 1)
}

func TestReviewSelection(t *testing.T) {
	p, e := Compile(Config{Mode: "all", Pattern: `(?s)<g>(.*?)</g>`, Group: 1, Conditions: []Match{{Type: "length", Op: "gt", Value: 800}}})
	require.NoError(t, e)
	for _, c := range []struct{ text, reason string }{{"<g>" + strings.Repeat("字 ", 800) + "</g>", "conditions_not_met"}, {"<g>" + strings.Repeat("字", 801) + "</g>", "review"}, {"none", "missing_capture"}, {"<g> </g>", "empty_capture"}, {"<g>a</g><g>b</g>", "multiple_captures"}} {
		d, e := p.Decide(c.text)
		require.NoError(t, e)
		require.Equal(t, c.reason, d.Reason)
	}
	_, e = p.Decide(strings.Repeat("x", TextLimit+1))
	require.Error(t, e)
	for _, bad := range []Config{{Pattern: "("}, {Pattern: "a", Group: 1}, {ReplaceCapture: true}, {Mode: "any"}, {Template: "{{draft}}{{draft}}"}} {
		_, e := Compile(bad)
		require.Error(t, e)
	}
}

func TestDraftReviewDoesNotUseConditionsToTrimWholeDocument(t *testing.T) {
	p, err := Compile(Config{Pattern: "<g>(.*?)</g>", Group: 1})
	require.NoError(t, err)
	out, err := p.Run(t.Context(), func(_ context.Context, s Stage, material string) (Reply, *Failure) {
		if s == Draft {
			return Reply{Text: "before<g>正文</g>after"}, nil
		}
		require.Contains(t, material, "before<g>正文</g>after")
		return Reply{Text: "final"}, nil
	})
	require.NoError(t, err)
	require.Equal(t, "final", out.Text)
}

func TestDraftReviewHonorsStatusAllowlistAndRefusals(t *testing.T) {
	p, err := Compile(Config{DraftRetry: Retry{Codes: []int{429}}})
	require.NoError(t, err)
	result, err := p.Run(t.Context(), func(_ context.Context, s Stage, _ string) (Reply, *Failure) {
		if s == Draft {
			return Reply{Text: "draft"}, nil
		}
		return Reply{}, &Failure{Cause: errors.New("busy"), Status: 503, Retryable: true}
	})
	require.NoError(t, err)
	require.Equal(t, "fallback", result.Outcome)
	require.Len(t, result.Attempts, 2)
	result, err = p.Run(t.Context(), func(_ context.Context, s Stage, _ string) (Reply, *Failure) {
		if s == Draft {
			return Reply{Text: "draft"}, nil
		}
		return Reply{Opaque: true, Refused: true}, nil
	})
	require.Error(t, err)
	require.Equal(t, "failed", result.Outcome)
}
