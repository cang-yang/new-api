package service

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/dto"
	"github.com/QuantumNous/new-api/pkg/contentpolicy"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
)

func TestContentAttemptDiscardACommitB(t *testing.T) {
	for _, stage := range []string{"upstream", "final"} {
		t.Run(stage, func(t *testing.T) {
			r := contentpolicy.Rule{Name: "maintenance", Enabled: true, Scope: "all", Stages: []string{stage}, Target: "body", Kind: "contains", Pattern: "BAD", Action: "retry"}
			p, e := contentpolicy.Compile(contentpolicy.Config{Enabled: true, Rules: []contentpolicy.Rule{r}})
			require.NoError(t, e)
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Request = httptest.NewRequest("POST", "/v1/chat/completions", nil)
			billed := []string{}
			for _, id := range []string{"A", "B"} {
				a, err := BeginContentAttempt(c, p.Select("m"))
				require.Nil(t, err)
				raw, final := "upstream", "delivered"
				if id == "A" {
					if stage == "upstream" {
						raw = "BAD"
					} else {
						final = "BAD"
					}
				}
				up := &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(raw))}
				CaptureContentUpstream(c, up)
				_, e = io.ReadAll(up.Body)
				require.NoError(t, e)
				c.Header("X-Attempt", id)
				_, e = c.Writer.WriteString(fmt.Sprintf(`{"choices":[{"finish_reason":"stop","message":{"content":"%s"}}]}`, final))
				require.NoError(t, e)
				require.True(t, deferContentSettlement(c, func() { billed = append(billed, id) }))
				err = a.Finish(nil)
				if id == "A" {
					require.NotNil(t, err)
					require.Equal(t, ContentMatch, err.GetErrorCode())
					require.Equal(t, "retry", DecideRelayRetry(c, err, 1).Action)
					require.Empty(t, rec.Body.Bytes())
					require.Empty(t, rec.Header().Get("X-Attempt"))
					require.Empty(t, billed)
					GetChannelConstraints(c).AddPin(dto.ChannelPin{ChannelId: 1, RetryMode: dto.PinRetrySameChannel})
					require.Equal(t, "stop", DecideRelayRetry(c, err, 1).Action)
					GetChannelConstraints(c).Pins = nil
				} else {
					require.Nil(t, err)
					require.Equal(t, "B", rec.Header().Get("X-Attempt"))
					require.Contains(t, rec.Body.String(), "delivered")
					require.Equal(t, []string{"B"}, billed)
				}
			}
		})
	}
}
func TestContentObserveDoesNotHoldAndLimitsDontRetry(t *testing.T) {
	for _, act := range []string{"observe", "retry"} {
		p, e := contentpolicy.Compile(contentpolicy.Config{Enabled: true, Rules: []contentpolicy.Rule{{Name: "large", Enabled: true, Scope: "all", Stages: []string{"final"}, Target: "body", Kind: "contains", Pattern: "x", Action: act}}})
		require.NoError(t, e)
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		a, err := BeginContentAttempt(c, p.Select("m"))
		require.Nil(t, err)
		_, e = c.Writer.WriteString(strings.Repeat("x", contentpolicy.Limit+1))
		require.NoError(t, e)
		if act == "observe" {
			require.NotEmpty(t, rec.Body.Bytes())
			require.Nil(t, a.Finish(nil))
		} else {
			require.Empty(t, rec.Body.Bytes())
			err = a.Finish(nil)
			require.NotNil(t, err)
			require.Equal(t, ContentUnavailable, err.GetErrorCode())
			require.Empty(t, rec.Body.Bytes())
		}
	}
}
