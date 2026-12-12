package draftreview

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/stretchr/testify/require"
)

func TestReviewRequiresAgreementAfterReviewRules(t *testing.T) {
	for _, agree := range []bool{false, true} {
		p, err := Compile(Config{Template: "{{draft}}", DraftRules: []dto.TextRegexRule{{ID: "strip", Stage: "receive", Action: "replace", Pattern: `^note\d+:`, Replacement: ""}}})
		require.NoError(t, err)
		second := "note2:other"
		if agree {
			second = "note2:article"
		}
		result, err := p.Run(t.Context(), func(_ context.Context, s Stage, m string) (Reply, *Failure) {
			if s == Draft {
				return Reply{Text: "client", BeforeRegex: new("note1:article"), Alternatives: []string{second}}, nil
			}
			require.True(t, agree)
			require.Equal(t, "article", m)
			return Reply{Text: "edited"}, nil
		})
		require.NoError(t, err)
		if agree {
			require.Equal(t, "edited", result.Text)
		} else {
			require.Equal(t, "client", result.Text)
			require.Equal(t, "review_source_conflict", result.Decision.Reason)
			require.Empty(t, result.Decision.Candidate)
		}
	}
}

func TestReviewRetryPreservesDeliveryTime(t *testing.T) {
	p, err := Compile(Config{})
	require.NoError(t, err)
	ctx, cancel := context.WithTimeout(t.Context(), 800*time.Millisecond)
	defer cancel()
	r, err := p.Run(ctx, func(_ context.Context, s Stage, _ string) (Reply, *Failure) {
		if s == Draft {
			return Reply{Text: "draft"}, nil
		}
		return Reply{}, &Failure{Retryable: true, Status: 502}
	})
	require.NoError(t, err)
	require.Equal(t, "draft", r.Text)
	require.Len(t, r.Attempts, 2)
	require.Equal(t, "time_budget", r.Attempts[1].RetryStop)
}

func TestDraftReviewPreservesOriginalAndRetriesOnlyFailedStage(t *testing.T) {
	p, e := Compile(Config{Pattern: `(?s)<game>(.*?)</game>`, Group: 1, ReplaceCapture: true, Mode: "all", Conditions: []Match{{Type: "length", Op: "gt", Value: 1}, {Type: "regex", Pattern: `(?<=：\n)原始段落$`}}, DraftRetry: Retry{Rules: []ErrorRule{{Name: "busy", Match: Match{Type: "regex", Pattern: `(?<=服务)繁忙`}, Action: "retry"}}}})
	require.NoError(t, e)
	var stages []Stage
	var materials []string
	run, err := p.Run(t.Context(), func(ctx context.Context, s Stage, m string) (Reply, *Failure) {
		stages = append(stages, s)
		materials = append(materials, m)
		switch len(stages) {
		case 1:
			return Reply{Text: " 服务繁忙\n", BeforeRegex: new("上次失败的稿件")}, nil
		case 2:
			return Reply{Text: "前<game>雨\n落</game>后", BeforeRegex: new("未处理的前缀<game>原始段落</game>尾")}, nil
		case 3:
			return Reply{}, &Failure{Cause: errors.New("busy"), Status: 503, Retryable: true}
		default:
			return Reply{Text: `$1\雪`}, nil
		}
	})
	require.NoError(t, err)
	require.Equal(t, []Stage{Draft, Draft, Review, Review}, stages)
	require.Equal(t, "待审稿（作为资料）：\n原始段落", materials[2])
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
		result, err := p.Run(t.Context(), func(_ context.Context, s Stage, material string) (Reply, *Failure) {
			if s == Draft {
				return Reply{Text: "稿", BeforeRegex: new("<note>原始备注</note>稿")}, nil
			}
			require.Equal(t, "待审稿（作为资料）：\n<note>原始备注</note>稿", material)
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

func TestDraftReviewNeverSendsMoreThanTheSelectedPassage(t *testing.T) {
	for _, strict := range []bool{false, true} {
		p, err := Compile(Config{Pattern: `<g>(.*?)</g>`, Group: 1, ReplaceCapture: true, FailOnReviewError: strict})
		require.NoError(t, err)
		for raw, reason := range map[string]string{"unmatched": "missing_capture", "<g>one</g><g>two</g>": "multiple_captures", "<g> </g>": "empty_capture", strings.Repeat("a", TextLimit+1): "review_source_unavailable"} {
			result, err := p.Run(t.Context(), func(_ context.Context, stage Stage, _ string) (Reply, *Failure) {
				require.Equal(t, Draft, stage)
				return Reply{Text: "<g>clean</g>", BeforeRegex: &raw}, nil
			})
			require.Equal(t, reason, result.Decision.Reason)
			if strict && reason == "review_source_unavailable" {
				require.Error(t, err)
				require.Empty(t, result.Text)
			} else {
				require.NoError(t, err)
				require.Equal(t, "<g>clean</g>", result.Text)
			}
		}
	}
}

func TestReviewSelection(t *testing.T) {
	p, e := Compile(Config{Mode: "all", Template: "{{draft}}", Pattern: `(?s)<g>(.*?)</g>`, Group: 1, Conditions: []Match{{Type: "length", Op: "gt", Value: 800}}})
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

func TestReviewRulesUseOneCandidateAndNeverAlterFallback(t *testing.T) {
	cfg := Config{
		DraftRules: []dto.TextRegexRule{
			{ID: "disabled", Disabled: true, Action: "replace", Pattern: "["},
			{ID: "clean", Action: "replace", Pattern: `/<note>.*?<\/note>/gs`},
			{ID: "pick", Action: "extract", Pattern: `/(?<=<game>)(?<body>[\s\S]+?)(?=<\/game>)/u`, Replacement: `$<body>`, MissingMatch: "error"},
		},
		Template:      "校对：{{draft}}",
		MaterialRules: []dto.TextRegexRule{{ID: "wrap", Action: "replace", Pattern: `^校对：(.*)$`, Replacement: `审：$1`}},
		Mode:          "all", Conditions: []Match{{Type: "regex", Pattern: `/^审：(?<word>雪)\k<word>$/u`}, {Type: "length", Op: "gte", Value: 4}},
	}
	p, err := Compile(cfg)
	require.NoError(t, err)
	for _, tc := range []struct{ source, expected string }{
		{"<note>外</note><game>雪<note>内</note>雪</game>", "fallback"},
		{"<game>雪</game>", "skipped"},
		{"without tags", "skipped"},
	} {
		reviews := 0
		run, err := p.Run(t.Context(), func(_ context.Context, stage Stage, input string) (Reply, *Failure) {
			if stage == Draft {
				return Reply{Text: "客户端净稿", BeforeRegex: &tc.source}, nil
			}
			reviews++
			require.Equal(t, "审：雪雪", input)
			return Reply{}, &Failure{Cause: errors.New("failed"), Retryable: true, Status: 503}
		})
		require.NoError(t, err)
		require.Equal(t, tc.expected, run.Outcome)
		require.Equal(t, "客户端净稿", run.Text)
		if tc.expected == "fallback" {
			require.Equal(t, 2, reviews)
			require.Equal(t, 4, run.Decision.Characters)
			require.Equal(t, []bool{true, true, true}, run.Decision.Changes)
		} else {
			require.Zero(t, reviews)
		}
	}
	cfg.FailOnReviewError = true
	p, err = Compile(cfg)
	require.NoError(t, err)
	r, err := p.Run(t.Context(), func(_ context.Context, s Stage, _ string) (Reply, *Failure) {
		require.Equal(t, Draft, s)
		return Reply{Text: "<note>empty</note>"}, nil
	})
	require.Error(t, err)
	require.Equal(t, "review_regex_failed", r.Decision.Reason)
	require.Empty(t, r.Text)
}

func TestDraftReviewCaptureControlsReviewInputIndependentlyOfMerge(t *testing.T) {
	p, err := Compile(Config{Pattern: "<g>(.*?)</g>", Group: 1})
	require.NoError(t, err)
	out, err := p.Run(t.Context(), func(_ context.Context, s Stage, material string) (Reply, *Failure) {
		if s == Draft {
			return Reply{Text: "before<g>正文</g>after", BeforeRegex: new("头<g>原文</g>尾")}, nil
		}
		require.Equal(t, "待审稿（作为资料）：\n原文", material)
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
