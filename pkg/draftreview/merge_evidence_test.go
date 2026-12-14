package draftreview

import (
	"context"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestMergeEvidenceDistinguishesSourceFromClientDraft(t *testing.T) {
	for _, strict := range []bool{false, true} {
		plan, err := Compile(Config{Pattern: `<g>(.*?)</g>`, Group: 1, ReplaceCapture: true, FailOnReviewError: strict})
		require.NoError(t, err)
		draft := "头部<g>净稿</g>尾"
		source := "<g>原稿</g>"
		for _, oversized := range []bool{false, true} {
			run, err := plan.Run(t.Context(), func(_ context.Context, s Stage, material string) (Reply, *Failure) {
				if s == Draft {
					return Reply{Text: draft, BeforeRegex: &source}, nil
				}
				require.Contains(t, material, "原稿")
				if oversized {
					return Reply{Text: strings.Repeat("x", TextLimit)}, nil
				}
				return Reply{Text: "修改"}, nil
			})
			if oversized && strict {
				require.Error(t, err)
				require.Equal(t, "failed", run.Outcome)
			} else {
				require.NoError(t, err)
			}
			d := run.Decision
			require.Equal(t, "原稿", source[d.Start:d.End])
			require.NotNil(t, d.MergeTarget)
			require.Equal(t, "净稿", draft[d.MergeTarget.Start:d.MergeTarget.End])
			require.Equal(t, "accepted", run.Attempts[1].Outcome)
			if oversized {
				require.Equal(t, "merge_limit", d.MergeError)
				if !strict {
					require.Equal(t, "fallback", run.Outcome)
					require.Equal(t, draft, run.Text)
				}
			} else {
				require.Empty(t, d.MergeError)
				require.Equal(t, "头部<g>修改</g>尾", run.Text)
			}
		}
	}
}
