package controller

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	taskdto "github.com/QuantumNous/new-api/dto"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/channelpolicy"
	"github.com/QuantumNous/new-api/pkg/contentpolicy"
	"github.com/QuantumNous/new-api/relay/channel/openai"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
)

func TestChannelRecoveryRequiredToolStream(t *testing.T) {
	cfg := recoveryFixture()
	cfg.Rules[0].Kind = "error"
	cfg.Rules[0].Statuses = "502"
	cfg.Rules[0].Code = "upstream_error"
	cfg.Rules[0].Pattern = "/^Internal server error: Upstream did not return required tool call$/i"
	p, err := channelpolicy.Compile(cfg, 1)
	require.NoError(t, err)
	r := &recoveryRun{Policy: p, model: "alias", rule: -1}
	request := &dto.GeneralOpenAIRequest{Tools: []dto.ToolCallRequest{{Type: "function", Function: dto.FunctionRequest{Name: "lookup"}}}, ToolChoice: "required"}
	require.False(t, r.guardToolStream(request))
	cfg.BufferRequiredTools = true
	require.True(t, r.guardToolStream(request))
	request.ToolChoice = map[string]any{"type": "function", "function": map[string]any{"name": "lookup"}}
	require.True(t, r.guardToolStream(request))
	request.ToolChoice = "auto"
	require.False(t, r.guardToolStream(request))
	request.ToolChoice = "required"
	request.Tools = append(request.Tools, dto.ToolCallRequest{Type: "web_search"})
	require.False(t, r.guardToolStream(request))
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest("POST", "/v1/chat/completions", nil)
	c.Set("channel_recovery_active", true)
	a, e := service.BeginChatAttempt(c, nil, true)
	require.Nil(t, e)
	defer a.Close()
	previous := constant.StreamingTimeout
	constant.StreamingTimeout = 60
	t.Cleanup(func() { constant.StreamingTimeout = previous })
	body := `data: {"choices":[{"delta":{"role":"assistant"}}]}

data: {"choices":[{"delta":{"content":"discard"}}]}

data: {"choices":[{"delta":{"content":"discard too"}}]}

data: {"error":{"type":"server_error","code":"upstream_error","message":"Internal server error: Upstream did not return required tool call"}}

`
	resp := &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"text/event-stream"}}, Body: io.NopCloser(strings.NewReader(body))}
	resp.Header.Set(service.ToolRetryHeader, "supported-v1")
	service.CaptureContentUpstream(c, resp)
	require.Empty(t, resp.Header.Get(service.ToolRetryHeader))
	c.Writer.Header().Set("X-First", "discard")
	info := &relaycommon.RelayInfo{DisablePing: true, IsStream: true, RelayFormat: types.RelayFormatOpenAI, ChannelMeta: &relaycommon.ChannelMeta{UpstreamModelName: "alias"}}
	_, failure := openai.OaiStreamHandler(c, info, resp)
	require.NotNil(t, failure)
	require.True(t, a.Written())
	require.Empty(t, rec.Body.String())
	failure = a.Finish(failure)
	decision := r.decide(c, failure, a)
	require.Equal(t, "recovery_same", decision.Reason)
	require.False(t, c.Writer.Written())
	require.Empty(t, rec.Header().Get("X-First"))
	b, e := service.BeginChatAttempt(c, nil, true)
	require.Nil(t, e)
	defer b.Close()
	headers := http.Header{}
	for _, tc := range []struct{ reason, want string }{
		{"recovery_auto", ""}, {"recovery_same", "missing-v1"}, {"recovery_target", ""},
	} {
		decision.Reason = tc.reason
		a.PrepareToolRetry(c, failure, decision)
		service.SetToolRetryHeader(c, headers)
		require.Equal(t, tc.want, headers.Get(service.ToolRetryHeader))
	}
	decision.Reason = "recovery_same"
	b.PrepareToolRetry(c, failure, decision)
	service.SetToolRetryHeader(c, headers)
	require.Empty(t, headers.Get(service.ToolRetryHeader))
	service.CaptureContentUpstream(c, resp)
	const reply = "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"function\":{\"name\":\"lookup\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n"
	_, err = c.Writer.WriteString(reply)
	require.NoError(t, err)
	require.Nil(t, b.Finish(nil))
	require.Equal(t, reply, rec.Body.String())
}

func TestChannelRecoveryToolDeadlines(t *testing.T) {
	for _, kind := range []string{"slow", "timeout", "parent"} {
		t.Run(kind, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				rec := httptest.NewRecorder()
				c, _ := gin.CreateTestContext(rec)
				c.Set("channel_recovery_active", true)
				parent := context.Background()
				if kind == "parent" {
					ctx, cancel := context.WithTimeout(parent, time.Minute)
					defer cancel()
					parent = ctx
				}
				c.Request = httptest.NewRequestWithContext(parent, "POST", "/v1/chat/completions", nil)
				a, e := service.BeginChatAttempt(c, nil, true)
				require.Nil(t, e)
				defer a.Close()
				_, err := c.Writer.WriteString(": ping\n\n")
				require.NoError(t, err)
				if kind == "slow" {
					time.Sleep(342 * time.Second) // virtual time
					const reply = "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"function\":{\"name\":\"lookup\",\"arguments\":\"{}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n"
					_, err = c.Writer.WriteString(reply)
					require.NoError(t, err)
					require.Nil(t, a.Finish(nil))
					require.Equal(t, ": ping\n\n"+reply, rec.Body.String())
					return
				}
				<-c.Request.Context().Done()
				failure := a.Finish(nil)
				require.NotNil(t, failure)
				require.Empty(t, rec.Body.String())
				require.True(t, types.IsSkipRetryError(failure))
				if kind == "parent" {
					require.Equal(t, 499, failure.StatusCode)
				} else {
					require.Equal(t, 504, failure.StatusCode)
					require.Contains(t, failure.Error(), "required tool stream")
					require.NoError(t, c.Request.Context().Err())
				}
			})
		})
	}
}

func TestChannelRecoveryRequiredToolGuardDoesNotRetryPolicyOrOverflow(t *testing.T) {
	cfg := recoveryFixture()
	cfg.BufferRequiredTools = true
	p, err := channelpolicy.Compile(cfg, 1)
	require.NoError(t, err)
	for _, kind := range []string{"safety", "overflow", "canceled"} {
		t.Run(kind, func(t *testing.T) {
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Request = httptest.NewRequest("POST", "/v1/chat/completions", nil)
			c.Set("channel_recovery_active", true)
			parent, cancel := context.WithCancel(c.Request.Context())
			defer cancel()
			c.Request = c.Request.WithContext(parent)
			a, e := service.BeginChatAttempt(c, nil, true)
			require.Nil(t, e)
			defer a.Close()
			switch kind {
			case "safety":
				e = service.OpenAIEnvelopeError(&types.OpenAIError{Code: "upstream_error", Message: "AI Studio ended generation for content policy"}, 200)
			case "overflow":
				_, writeErr := c.Writer.WriteString(strings.Repeat("x", contentpolicy.Limit+1))
				require.NoError(t, writeErr)
			case "canceled":
				cancel()
			}
			failure := a.Finish(e)
			require.NotNil(t, failure)
			require.Empty(t, rec.Body.String())
			r := recoveryRun{Policy: p, model: "alias", rule: -1}
			require.Equal(t, "stop", r.decide(c, failure, a).Action)
		})
	}
}

func recoveryFixture() *dto.ChannelRecovery {
	return &dto.ChannelRecovery{Mode: "custom", MaxRetries: 2, MaxWait: 6, Rules: []dto.RecoveryRule{{
		Name: "temporary", Enabled: true, Models: []string{"alias"}, Kind: "status", Statuses: "429, 500-599", Effect: "retry",
		Steps: []dto.RecoveryStep{{Action: "same", Attempts: 2, Delay: 2, Backoff: true}},
	}}}
}

func TestChannelRecoveryGuards(t *testing.T) {
	policy, err := channelpolicy.Compile(recoveryFixture(), 1)
	require.NoError(t, err)
	for _, reason := range []string{"client_canceled", "downstream_started", "system_retry_exclusion", "pinned_channel", "recovery_wait_limit", "recovery_unmatched", "attempt_budget_exhausted"} {
		t.Run(reason, func(t *testing.T) {
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest("POST", "/v1/chat/completions", nil)
			r := recoveryRun{Policy: policy, model: "alias", rule: -1}
			e := types.NewOpenAIError(errors.New("busy"), types.ErrorCodeBadResponseStatusCode, 503)
			switch reason {
			case "client_canceled":
				ctx, cancel := context.WithCancel(c.Request.Context())
				cancel()
				c.Request = c.Request.WithContext(ctx)
			case "downstream_started":
				c.Writer.WriteHeaderNow()
			case "system_retry_exclusion":
				c.Set("recovery_status", 504)
			case "pinned_channel":
				service.GetChannelConstraints(c).AddPin(taskdto.ChannelPin{ChannelId: 1, Source: taskdto.PinSourceToken, RetryMode: taskdto.PinRetrySingleAttempt})
			case "recovery_wait_limit":
				c.Set("recovery_retry_after", "7")
			case "recovery_unmatched":
				r.model = "upstream-name"
			case "attempt_budget_exhausted":
				require.EqualValues(t, 2000, r.decide(c, e, nil).WaitMS)
				require.EqualValues(t, 4000, r.decide(c, e, nil).WaitMS)
			}
			got := r.decide(c, e, nil)
			require.Equal(t, "stop", got.Action)
			require.Equal(t, reason, got.Reason)
		})
	}
}

func TestRecoveryChannelDatabases(t *testing.T) {
	for _, tc := range []struct{ kind, env string }{{"sqlite", ""}, {"mysql", "TEST_MYSQL_DSN"}, {"postgres", "TEST_POSTGRES_DSN"}} {
		t.Run(tc.kind, func(t *testing.T) {
			dsn := ""
			if tc.env != "" {
				dsn = os.Getenv(tc.env)
			}
			if tc.env != "" && dsn == "" {
				t.Skip("isolated database unavailable")
			}
			db := modelManagementDB(t, tc.kind, dsn)
			ch := model.Channel{Name: "test", Type: constant.ChannelTypeGemini, Models: "alias", Group: "default", Key: "test", Status: common.ChannelStatusEnabled}
			ch.SetSetting(dto.ChannelSettings{Recovery: recoveryFixture()})
			require.NoError(t, db.Create(&ch).Error)
			require.NoError(t, ch.AddAbilities(db))
			saved, err := model.CacheGetChannel(ch.Id)
			require.NoError(t, err)
			require.Equal(t, recoveryFixture(), saved.GetSetting().Recovery)
			require.True(t, model.IsChannelEnabledForGroupModel("default", "alias", ch.Id))
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			RecoveryCandidates(c)
			require.Equal(t, 200, c.Writer.Status())
			require.Contains(t, rec.Body.String(), `"models":"alias"`)
			require.NotContains(t, rec.Body.String(), `"key":`)
		})
	}
}
