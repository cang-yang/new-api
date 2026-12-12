package service

import (
	"testing"

	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/stretchr/testify/require"
)

func TestOpenAIEnvelopeErrorsAreNotAnswerText(t *testing.T) {
	for _, tc := range []struct {
		body   string
		status int
		retry  bool
	}{
		{`{"error":{"message":"Upstream violated single tool call constraint"}}`, 502, true},
		{`{"error":{"message":"Upstream did not return required tool call"}}`, 502, true},
		{`{"error":{"type":"authentication_error"}}`, 401, false},
		{`{"error":{"type":"invalid_request_error"}}`, 400, false},
		{`{"error":{"type":"server_error","message":"content policy: PROHIBITED_CONTENT"}}`, 403, false},
		{`{"error":{"code":"rate_limit_exceeded"}}`, 429, true},
		{`{"error":{"code":"insufficient_quota"}}`, 429, false},
		{`{"error":{"message":"unexpected"}}`, 502, false},
		{`{"choices":[{"message":{"content":"Upstream violated single tool call constraint","error":{"type":"server_error"}}}]}`, 0, false},
		{`{"error":null,"choices":[]}`, 0, false},
	} {
		err := OpenAIEnvelopeError(ChatErrorFrame([]byte(tc.body)), 200)
		require.Equal(t, tc.status != 0, auditHasUpstreamError([]byte(": ping\n\ndata: "+tc.body+"\n\ndata: [DONE]\n")))
		if tc.status == 0 {
			require.Nil(t, err)
			continue
		}
		require.NotNil(t, err)
		require.Equal(t, tc.status, err.StatusCode)
		require.Equal(t, !tc.retry, types.IsSkipRetryError(err))
		require.Equal(t, 503, OpenAIEnvelopeError(ChatErrorFrame([]byte(tc.body)), 503).StatusCode)
	}
}
