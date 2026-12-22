package relay

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/i18n"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
)

func TestChannelInputLimitBoundaryAndRetry(t *testing.T) {
	require.NoError(t, i18n.Init())
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	info := &relaycommon.RelayInfo{OriginModelName: "alias", Request: &dto.GeneralOpenAIRequest{Model: "real"}}
	info.SetEstimatePromptTokens(300001)
	require.Nil(t, CheckChannelInputLimit(c, info, true))
	limits := &dto.InputTokenLimits{Default: 300000, Models: []dto.ModelInputLimit{{Model: "real", Limit: 0}}}
	common.SetContextKey(c, constant.ContextKeyChannelSetting, dto.ChannelSettings{InputTokenLimits: limits})
	err := CheckChannelInputLimit(c, info, true)
	require.NotNil(t, err)
	require.Contains(t, err.Error(), "300,001")
	require.Contains(t, err.Error(), "300,000")
	require.Equal(t, "LOCAL_INTERCEPT_INPUT_TOO_LARGE", string(err.GetErrorCode()))
	require.Equal(t, "invalid_request_error", err.ToOpenAIError().Type)
	require.Contains(t, err.ToOpenAIError().Message, "超出 1。")
	require.Contains(t, err.ToClaudeError().Message, "Input too large")
	require.Equal(t, map[string]int{"estimated": 300001, "limit": 300000}, c.MustGet("input_token_rejection"))
	require.Equal(t, 400, err.StatusCode)
	require.True(t, types.IsSkipRetryError(err))
	info.SetEstimatePromptTokens(300000)
	require.Nil(t, CheckChannelInputLimit(c, info, true))
	info.OriginModelName = "real"
	info.SetEstimatePromptTokens(900000)
	require.Nil(t, CheckChannelInputLimit(c, info, true))
}

func TestChannelInputLimitRejectsBeforeBilling(t *testing.T) {
	require.NoError(t, i18n.Init())
	previous := constant.CountToken
	t.Cleanup(func() { constant.CountToken = previous })
	for _, enabled := range []bool{true, false} {
		constant.CountToken = enabled
		for _, req := range []dto.Request{
			&dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "system", Content: strings.Repeat("test ", 500)}, {Role: "user", Content: "Hi"}}},
			&dto.OpenAIResponsesRequest{Input: []byte(`"Hi"`), Instructions: []byte(`"` + strings.Repeat("test ", 500) + `"`)},
		} {
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/responses", nil)
			common.SetContextKey(c, constant.ContextKeyOriginalModel, "gemini-helium")
			common.SetContextKey(c, constant.ContextKeyChannelSetting, dto.ChannelSettings{
				PassThroughBodyEnabled: true, InputTokenLimits: &dto.InputTokenLimits{Models: []dto.ModelInputLimit{{Model: "gemini-helium", Limit: 100}}},
			})
			info := &relaycommon.RelayInfo{OriginModelName: "gemini-helium", Request: req, IsStream: true}
			err := PrepareRequestBilling(c, info)
			require.NotNil(t, err)
			require.Equal(t, "LOCAL_INTERCEPT_INPUT_TOO_LARGE", string(err.GetErrorCode()))
			require.Nil(t, info.Billing)
		}
	}
}
