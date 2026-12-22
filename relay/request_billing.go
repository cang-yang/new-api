package relay

import (
	"net/http"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/logger"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relay/helper"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	"github.com/samber/lo"
	"golang.org/x/text/language"
	"golang.org/x/text/message"
)

// PrepareRequestBilling estimates and reserves one request's charge. Transports
// provide the current request body through BodyStorage or BillingRequestInput;
// channel retries retain the resulting billing session and pricing snapshot.
func PrepareRequestBilling(c *gin.Context, info *relaycommon.RelayInfo) *types.NewAPIError {
	meta := &types.TokenCountMeta{TokenType: types.TokenTypeTokenizer}
	if info.Request != nil && constant.CountToken {
		meta = info.Request.GetTokenCountMeta()
	} else {
		// Avoid building CombineText when only the pricing quantities are needed.
		switch request := info.Request.(type) {
		case *dto.GeneralOpenAIRequest:
			meta.MaxTokens = int(max(lo.FromPtr(request.MaxTokens), lo.FromPtr(request.MaxCompletionTokens)))
		case *dto.OpenAIResponsesRequest:
			meta.MaxTokens = int(lo.FromPtr(request.MaxOutputTokens))
		case *dto.ClaudeRequest:
			meta.MaxTokens = int(lo.FromPtr(request.MaxTokens))
		case *dto.ImageRequest:
			meta = request.GetTokenCountMeta()
		}
	}

	tokens, err := service.EstimateRequestToken(c, meta, info)
	if err != nil {
		return types.NewError(err, types.ErrorCodeCountTokenFailed)
	}
	info.SetEstimatePromptTokens(tokens)
	if limitErr := CheckChannelInputLimit(c, info, constant.CountToken); limitErr != nil {
		return limitErr
	}

	priceData, err := helper.ModelPriceHelper(c, info, tokens, meta)
	if err != nil {
		return types.NewError(err, types.ErrorCodeModelPriceError, types.ErrOptionWithStatusCode(http.StatusBadRequest))
	}
	if priceData.FreeModel {
		logger.LogInfo(c, common.LogText("model %s is free, skipping pre-consume", info.OriginModelName))
		return nil
	}
	return service.PreConsumeBilling(c, priceData.QuotaToPreConsume, info)
}

// CheckChannelInputLimit uses the selected channel, not the previous attempt's
// metadata. A limit still applies when billing estimates are disabled.
func CheckChannelInputLimit(c *gin.Context, info *relaycommon.RelayInfo, estimated bool) *types.NewAPIError {
	settings, _ := common.GetContextKeyType[dto.ChannelSettings](c, constant.ContextKeyChannelSetting)
	limit := settings.InputTokenLimits.ForModel(info.OriginModelName)
	if limit == 0 || info.Request == nil {
		return nil
	}
	tokens := info.GetEstimatePromptTokens()
	if !estimated {
		count, err := service.CountRequestToken(c, info.Request.GetTokenCountMeta(), info)
		if err != nil {
			return types.NewError(err, types.ErrorCodeCountTokenFailed, types.ErrOptionWithSkipRetry())
		}
		tokens = count
	}
	if tokens <= limit {
		return nil
	}
	// Marketplaces may forward only error.message, without error.code or
	// the caller's language. Keep both explanations self-contained.
	printer := message.NewPrinter(language.English)
	args := map[string]any{"Count": printer.Sprintf("%d", tokens), "Limit": printer.Sprintf("%d", limit), "Excess": printer.Sprintf("%d", tokens-limit)}
	zh := i18n.LangZhCN
	if i18n.StatedLang(c) == i18n.LangZhTW {
		zh = i18n.LangZhTW
	}
	c.Set("input_token_rejection", map[string]int{"estimated": tokens, "limit": limit})
	return types.WithOpenAIError(types.OpenAIError{
		Message: i18n.Translate(zh, i18n.MsgRelayInputTooLong, args) + " " + i18n.Translate(i18n.LangEn, i18n.MsgRelayInputTooLong, args),
		Type:    "invalid_request_error",
		Code:    "LOCAL_INTERCEPT_INPUT_TOO_LARGE",
	}, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
}

// RefundFailedRequestBilling applies the common final-failure policy after all
// eligible attempts have ended. A settled BillingSession never refunds again.
func RefundFailedRequestBilling(c *gin.Context, info *relaycommon.RelayInfo, apiErr *types.NewAPIError) *types.NewAPIError {
	if apiErr == nil {
		return nil
	}
	apiErr = service.NormalizeViolationFeeError(apiErr)
	if info.Billing != nil {
		info.Billing.Refund(c)
	}
	service.ChargeViolationFeeIfNeeded(c, info, apiErr)
	return apiErr
}
