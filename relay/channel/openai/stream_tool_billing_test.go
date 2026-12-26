package openai

import (
	"context"
	"io"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/constant"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	relayconstant "github.com/QuantumNous/new-api/relay/constant"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// End the budget only once the scanner has delivered every complete frame.
type deadlineReader struct {
	io.Reader
	expire func()
}

func (r deadlineReader) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	if err == io.EOF {
		r.expire()
		return 0, context.DeadlineExceeded
	}
	return n, err
}

func TestChannelStreamDeadline(t *testing.T) {
	old := constant.StreamingTimeout
	constant.StreamingTimeout = 60
	t.Cleanup(func() { constant.StreamingTimeout = old })
	const first = `data: {"id":"c1","model":"m","choices":[{"delta":{"content":"first"}}]}` + "\n\n"
	const last = `data: {"id":"c1","model":"m","choices":[{"delta":{"content":"last"}}]}` + "\n\n"
	t.Run("client disconnect is not a protected terminal", func(t *testing.T) {
		c, recorder, resp, info := newResponsesChatTestContext(t, first, true)
		info.RelayMode = relayconstant.RelayModeChatCompletions
		parent, disconnect := context.WithCancel(c.Request.Context())
		defer disconnect()
		c.Request = c.Request.WithContext(parent)
		guard, cancel := context.WithCancelCause(parent)
		defer cancel(nil)
		info.StreamGuardContext = guard
		resp.Body = io.NopCloser(deadlineReader{resp.Body, disconnect})
		usage, failure := OaiStreamHandler(c, info, resp)
		require.NotNil(t, failure)
		assert.Nil(t, usage)
		assert.Equal(t, relaycommon.StreamEndReasonClientGone, info.StreamStatus.EndReason)
		assert.NotContains(t, recorder.Body.String(), "[DONE]")
	})
	for _, tt := range []struct {
		name, data, finish string
	}{
		{"text", first + last, "length"},
		{"single delta", last, "length"},
		{"real finish wins", first + `data: {"choices":[{"delta":{},"finish_reason":"stop"}]}` + "\n", "stop"},
		{"no frames", "", ""},
		{"reasoning only", `data: {"choices":[{"delta":{"reasoning_content":"working"}}]}` + "\n", ""},
		{"unexpected tool", first + `data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"{"}}]}}]}` + "\n", ""},
		{"legacy function", first + `data: {"choices":[{"delta":{"function_call":{"arguments":"{"}}}]}` + "\n", ""},
		{"bad frame", first + "data: {invalid}\n", ""},
		{"multiple choices", first + `data: {"choices":[{"index":1,"delta":{"content":"second"}}]}` + "\n", ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			c, recorder, resp, info := newResponsesChatTestContext(t, tt.data, true)
			info.RelayMode = relayconstant.RelayModeChatCompletions
			guard, cancel := context.WithCancelCause(c.Request.Context())
			defer cancel(nil)
			info.StreamGuardContext = guard
			if tt.finish != "length" {
				info.ChannelSetting.StreamGuard = &dto.StreamGuard{Notice: "early stop notice"}
			}
			resp.Body = io.NopCloser(deadlineReader{resp.Body, func() { cancel(relaycommon.ErrStreamDeadline) }})
			usage, failure := OaiStreamHandler(c, info, resp)
			body := recorder.Body.String()
			assert.NotContains(t, body, "early stop notice")
			if tt.finish == "" {
				require.NotNil(t, failure)
				assert.Equal(t, 504, failure.StatusCode)
				assert.True(t, types.IsSkipRetryError(failure))
				assert.NotContains(t, body, "[DONE]")
				assert.Nil(t, usage)
				return
			}
			require.Nil(t, failure)
			require.NotNil(t, usage)
			assert.Positive(t, usage.CompletionTokens)
			assert.True(t, info.StreamStatus.IsNormalEnd())
			assert.Equal(t, 1, strings.Count(body, `"finish_reason":"`))
			assert.Contains(t, body, `"finish_reason":"`+tt.finish+`"`)
			assert.Equal(t, 1, strings.Count(body, "[DONE]"))
			if tt.finish == "length" {
				assert.Equal(t, relaycommon.StreamEndReasonProtected, info.StreamStatus.EndReason)
				assert.Equal(t, 1, strings.Count(body, `"content":"last"`))
				assert.Less(t, strings.Index(body, `"content":"last"`), strings.Index(body, `"finish_reason":"length"`))
				assert.Less(t, strings.Index(body, `"finish_reason":"length"`), strings.Index(body, `"usage":`))
			}
		})
	}
}

func TestObserveStreamChoicesDedupesFunctionCallNames(t *testing.T) {
	info := &relaycommon.RelayInfo{StreamStatus: relaycommon.NewStreamStatus()}
	seen := make(map[string]struct{})
	var names []string

	chunks := []string{
		`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"get_weather","arguments":""}}]}}]}`,
		`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"q\":"}}]}}]}`,
		`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"x\"}"}}]}}]}`,
		`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"c2","type":"function","function":{"name":"get_time","arguments":""}}]}}]}`,
		`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"function":{"arguments":"{}"}}]}}]}`,
	}
	for _, chunk := range chunks {
		observeStreamChoices(info, chunk, seen, &names)
	}

	require.Len(t, names, 2)
	assert.Equal(t, []string{"get_weather", "get_time"}, names)
	assert.Empty(t, info.StreamStatus.ResponseOutcome(), "tool call deltas carry no finish reason")

	observeStreamChoices(info, `{"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`, seen, &names)
	assert.Equal(t, "completed", info.StreamStatus.ResponseOutcome())
	assert.False(t, info.PerformanceBusinessRejection)

	filtered := &relaycommon.RelayInfo{StreamStatus: relaycommon.NewStreamStatus()}
	observeStreamChoices(filtered, `{"choices":[{"index":0,"delta":{},"finish_reason":"content_filter"}]}`, map[string]struct{}{}, &names)
	assert.True(t, filtered.PerformanceBusinessRejection)
}
