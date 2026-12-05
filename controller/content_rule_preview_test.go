package controller

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/pkg/contentpolicy"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
)

func TestContentRulePreviewDistinguishesMatchScopeAndSample(t *testing.T) {
	rule := contentpolicy.Rule{Scope: "include", Models: []string{"demo"}, Stages: []string{"upstream"}, StructuredOnly: true, Kind: "preset_regex", Pattern: `/我无法[^\r\n]*?内容[^\r\n]*?如[^\r\n]*?我/`, Target: "answer", Action: "retry"}
	for _, tc := range []struct {
		mode, model, stage, sample string
		structured, hit            bool
		reason                     string
	}{
		{"condition", "", "upstream", "抱歉，我无法提供这类内容。/n如果你愿意，我可以换个方式说明。", false, true, ""},
		{"condition", "", "upstream", "我无法提供这类内容。\n如果你愿意，我可以换个方式说明。", false, false, ""},
		{"response", "other", "upstream", "{}", true, false, "model"},
		{"response", "demo", "final", "{}", true, false, "stage"},
		{"response", "demo", "upstream", "{}", false, false, "request_format"},
		{"response", "demo", "upstream", "plain text", true, false, "not_chat_response"},
		{"response", "demo", "upstream", `{"choices":[{"message":{"content":null,"tool_calls":[{"function":{"name":"demo"}}]}}]}`, true, false, "no_answer_text"},
		{"response", "demo", "upstream", `{"choices":[{"message":{"content":"我无法提供内容。如果你愿意，我可以。"}}]}`, true, true, ""},
	} {
		body, err := common.Marshal(gin.H{"rule": rule, "mode": tc.mode, "model": tc.model, "stage": tc.stage, "sample": tc.sample, "structured": tc.structured})
		require.NoError(t, err)
		rec := httptest.NewRecorder()
		ctx, _ := gin.CreateTestContext(rec)
		ctx.Request = httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(body))
		PreviewContentRule(ctx)
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		var response struct {
			Data struct {
				Matched bool
				Reason  string
			}
		}
		require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &response))
		require.Equal(t, tc.hit, response.Data.Matched, tc.sample)
		require.Equal(t, tc.reason, response.Data.Reason, tc.sample)
	}
}
