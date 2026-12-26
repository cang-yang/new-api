package relay

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/logger"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	relayconstant "github.com/QuantumNous/new-api/relay/constant"
	"github.com/QuantumNous/new-api/relay/helper"
	"github.com/QuantumNous/new-api/relay/requestplugin"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/model_setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/samber/lo"
	"github.com/tidwall/gjson"
	"github.com/tidwall/sjson"

	"github.com/gin-gonic/gin"
)

func TextHelper(c *gin.Context, info *relaycommon.RelayInfo) (newAPIError *types.NewAPIError) {
	info.InitChannelMeta(c)

	textReq, ok := info.Request.(*dto.GeneralOpenAIRequest)
	if !ok {
		return types.NewErrorWithStatusCode(fmt.Errorf("invalid request type, expected dto.GeneralOpenAIRequest, got %T", info.Request), types.ErrorCodeInvalidRequest, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
	}

	request, err := common.DeepCopy(textReq)
	if err != nil {
		return types.NewError(fmt.Errorf("failed to copy request to GeneralOpenAIRequest: %w", err), types.ErrorCodeInvalidRequest, types.ErrOptionWithSkipRetry())
	}
	generationGuard := service.PresetGenerationGuardFromContext(c)
	if err := generationGuard.ValidateRequest(request); err != nil {
		return types.NewErrorWithStatusCode(err, types.ErrorCodeInvalidRequest, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
	}

	if request.WebSearchOptions != nil {
		c.Set("chat_completion_web_search_context_size", request.WebSearchOptions.SearchContextSize)
	}

	err = helper.ModelMappedHelper(c, info, request)
	if err != nil {
		return types.NewError(err, types.ErrorCodeChannelModelMappedError, types.ErrOptionWithSkipRetry())
	}
	if err := helper.ApplyReasoningModelSuffix(c, info, request); err != nil {
		return newConvertRequestFailedError(c, info, err)
	}

	includeUsage := true
	// 判断用户是否需要返回使用情况
	if request.StreamOptions != nil {
		includeUsage = request.StreamOptions.IncludeUsage
	}

	// 如果不支持StreamOptions，将StreamOptions设置为nil
	if !info.SupportStreamOptions || !lo.FromPtrOr(request.Stream, false) {
		request.StreamOptions = nil
	} else {
		// 如果支持StreamOptions，且请求中没有设置StreamOptions，根据配置文件设置StreamOptions
		if constant.ForceStreamOption {
			request.StreamOptions = &dto.StreamOptions{
				IncludeUsage: true,
			}
		}
	}

	info.ShouldIncludeUsage = includeUsage

	adaptor := GetAdaptor(info.ApiType)
	if adaptor == nil {
		return types.NewError(fmt.Errorf("invalid api type: %d", info.ApiType), types.ErrorCodeInvalidApiType, types.ErrOptionWithSkipRetry())
	}
	adaptor.Init(info)

	passThroughGlobal := model_setting.GetGlobalSettings().PassThroughRequestEnabled
	if info.RelayMode == relayconstant.RelayModeChatCompletions &&
		!passThroughGlobal &&
		!info.ChannelSetting.PassThroughBodyEnabled &&
		service.ShouldChatCompletionsUseResponsesGlobal(info.ChannelId, info.ChannelType, info.OriginModelName) {
		if generationGuard != nil {
			return types.NewErrorWithStatusCode(fmt.Errorf("internal reply generation does not support the Responses bridge yet"), types.ErrorCodeInvalidRequest, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
		}
		applySystemPromptIfNeeded(c, info, request)
		usage, newApiErr := textRequestViaResponses(c, info, adaptor, request)
		if newApiErr != nil {
			return newApiErr
		}

		var containAudioTokens = usage.CompletionTokenDetails.AudioTokens > 0 || usage.PromptTokensDetails.AudioTokens > 0
		var containsAudioRatios = ratio_setting.ContainsAudioRatio(info.OriginModelName) || ratio_setting.ContainsAudioCompletionRatio(info.OriginModelName)

		if containAudioTokens && containsAudioRatios {
			service.PostAudioConsumeQuota(c, info, usage, nil)
		} else {
			service.PostTextConsumeQuota(c, info, usage, nil)
		}
		return nil
	}

	var requestBody io.Reader
	guard := info.ChannelSetting.StreamGuard
	_, buffered := c.Writer.(*service.ResponseTextFilterWriter)
	directChat := info.ApiType == constant.APITypeOpenAI || info.ApiType == constant.APITypeOpenRouter ||
		info.ApiType == constant.APITypeXinference || info.ApiType == constant.APITypeNewAPI
	if guard != nil && info.ApiType == constant.APITypeAdvancedCustom {
		route, matched := info.ChannelOtherSettings.AdvancedCustom.MatchPathForModel(c.Request.URL.Path, info.OriginModelName)
		directChat = matched && route.IsNative()
	}
	protect := guard != nil && guard.Validate() == nil && !buffered && generationGuard == nil &&
		!c.GetBool("composite_stage_log") && !service.HoldsChatStream(c) && info.IsStream && !info.StartTime.IsZero() &&
		info.RelayMode == relayconstant.RelayModeChatCompletions && info.RelayFormat == types.RelayFormatOpenAI &&
		directChat &&
		len(textReq.Tools) == 0 && textReq.ToolChoice == nil && len(textReq.Functions) == 0 && len(textReq.FunctionCall) == 0 &&
		len(textReq.Audio) == 0 && len(textReq.Modalities) == 0 && lo.FromPtrOr(textReq.N, 1) == 1 &&
		(textReq.ResponseFormat == nil || textReq.ResponseFormat.Type == "text")

	if passThroughGlobal || info.ChannelSetting.PassThroughBodyEnabled {
		if generationGuard != nil {
			return types.NewErrorWithStatusCode(fmt.Errorf("internal reply generation cannot use body passthrough"), types.ErrorCodeInvalidRequest, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
		}
		storage, err := common.GetBodyStorage(c)
		if err != nil {
			return types.NewErrorWithStatusCode(err, types.ErrorCodeReadRequestBodyFailed, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
		}
		if newAPIError = requestplugin.PassThrough(c, info, storage); newAPIError != nil {
			return newAPIError
		}
		if common.DebugEnabled {
			if debugBytes, bErr := storage.Bytes(); bErr == nil {
				logger.LogDebug(c, "requestBody: %s", debugBytes)
			}
		}
		requestBody = common.NewReplayableBodyReader(storage)
	} else {
		convertedRequest, err := adaptor.ConvertOpenAIRequest(c, info, request)
		if err != nil {
			return newConvertRequestFailedError(c, info, err)
		}
		relaycommon.AppendRequestConversionFromRequest(info, convertedRequest)

		if req, ok := convertedRequest.(*dto.GeneralOpenAIRequest); ok {
			applySystemPromptIfNeeded(c, info, req)
		}

		jsonData, err := common.Marshal(convertedRequest)
		if err != nil {
			return types.NewError(err, types.ErrorCodeJsonMarshalFailed, types.ErrOptionWithSkipRetry())
		}

		// remove disabled fields for OpenAI API
		jsonData, err = relaycommon.RemoveDisabledFields(jsonData, info.ChannelOtherSettings, info.ChannelSetting.PassThroughBodyEnabled)
		if err != nil {
			return types.NewError(err, types.ErrorCodeConvertRequestFailed, types.ErrOptionWithSkipRetry())
		}

		if jsonData, newAPIError = requestplugin.Outbound(c, info, jsonData); newAPIError != nil {
			return newAPIError
		}
		// apply param override
		if len(info.ParamOverride) > 0 {
			jsonData, err = relaycommon.ApplyParamOverrideWithRelayInfo(jsonData, info)
			if err != nil {
				return newAPIErrorFromParamOverride(err)
			}
		}
		if protect {
			jsonData, protect, err = guardChatOutput(jsonData, textReq, info)
			if err != nil {
				return newConvertRequestFailedError(c, info, err)
			}
		}
		if newAPIError = requestplugin.Egress(c, info, jsonData); newAPIError != nil {
			return newAPIError
		}

		logger.LogDebug(c, "text request body: %s", jsonData)
		if err := generationGuard.ValidateOverrides(convertedRequest, jsonData); err != nil {
			return types.NewErrorWithStatusCode(err, types.ErrorCodeInvalidRequest, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
		}

		body, closer, err := relaycommon.NewOutboundJSONBody(jsonData)
		if err != nil {
			return types.NewError(err, types.ErrorCodeConvertRequestFailed, types.ErrOptionWithSkipRetry())
		}
		defer closer.Close()
		jsonData = nil
		requestBody = body
	}

	var httpResp *http.Response
	if protect {
		// Spending time in admission, routing or a previous attempt must not
		// give an upstream a fresh downstream connection budget.
		deadline := info.StartTime.Add(time.Duration(guard.TimeoutSeconds-guard.ReserveSeconds) * time.Second)
		var cancel context.CancelFunc
		info.StreamGuardContext, cancel = context.WithDeadlineCause(c.Request.Context(), deadline, relaycommon.ErrStreamDeadline)
		defer cancel()
		if errors.Is(context.Cause(info.StreamGuardContext), relaycommon.ErrStreamDeadline) {
			return relaycommon.StreamDeadlineError()
		}
	}
	resp, err := adaptor.DoRequest(c, info, requestBody)
	if err != nil {
		if protect && errors.Is(context.Cause(info.StreamGuardContext), relaycommon.ErrStreamDeadline) && c.Request.Context().Err() == nil {
			return relaycommon.StreamDeadlineError()
		}
		return types.NewOpenAIError(err, types.ErrorCodeDoRequestFailed, http.StatusInternalServerError)
	}

	statusCodeMappingStr := c.GetString("status_code_mapping")

	if resp != nil {
		httpResp = resp.(*http.Response)
		info.IsStream = info.IsStream || strings.HasPrefix(httpResp.Header.Get("Content-Type"), "text/event-stream")
		if httpResp.StatusCode != http.StatusOK {
			newApiErr := service.RelayErrorHandler(c.Request.Context(), httpResp, false)
			// reset status code 重置状态码
			service.ResetStatusCode(newApiErr, statusCodeMappingStr)
			return newApiErr
		}
	}

	if !info.IsStream {
		if policyErr := service.InspectChatBeforeConversion(c, httpResp); policyErr != nil {
			return policyErr
		}
	}
	usage, newApiErr := adaptor.DoResponse(c, httpResp, info)
	if newApiErr != nil {
		if errors.Is(newApiErr, relaycommon.ErrStreamDeadline) {
			return newApiErr
		}
		// reset status code 重置状态码
		service.ResetStatusCode(newApiErr, statusCodeMappingStr)
		return newApiErr
	}

	var containAudioTokens = usage.(*dto.Usage).CompletionTokenDetails.AudioTokens > 0 || usage.(*dto.Usage).PromptTokensDetails.AudioTokens > 0
	var containsAudioRatios = ratio_setting.ContainsAudioRatio(info.OriginModelName) || ratio_setting.ContainsAudioCompletionRatio(info.OriginModelName)

	if containAudioTokens && containsAudioRatios {
		service.PostAudioConsumeQuota(c, info, usage.(*dto.Usage), nil)
	} else {
		service.PostTextConsumeQuota(c, info, usage.(*dto.Usage), nil)
	}
	return nil
}

// Recheck the actual wire contract after plugins and overrides. Never inject a
// second spelling of the token budget or increase an explicit client limit.
func guardChatOutput(body []byte, original *dto.GeneralOpenAIRequest, info *relaycommon.RelayInfo) ([]byte, bool, error) {
	fields := gjson.ParseBytes(body).Map()
	if !fields["stream"].Bool() || fields["n"].Exists() && fields["n"].Int() != 1 ||
		fields["response_format"].Exists() && fields["response_format"].Get("type").String() != "text" {
		return body, false, nil
	}
	for _, key := range []string{"tools", "tool_choice", "functions", "function_call", "modalities", "audio"} {
		if fields[key].Exists() {
			return body, false, nil
		}
	}
	limit := info.ChannelSetting.StreamGuard.MaxTokens
	if limit == 0 {
		return body, true, nil
	}
	for _, v := range []*uint{original.MaxTokens, original.MaxCompletionTokens} {
		if v != nil {
			limit = min(limit, *v)
		}
	}
	var keys []string
	for _, key := range []string{"max_tokens", "max_completion_tokens"} {
		if v := fields[key]; v.Exists() {
			n, err := strconv.ParseUint(v.Raw, 10, 64)
			if err != nil {
				return nil, false, fmt.Errorf("invalid %s", key)
			}
			if n < uint64(limit) {
				limit = uint(n)
			}
			keys = append(keys, key)
		}
	}
	if len(keys) == 0 {
		key := "max_tokens"
		if dto.GetOpenAIChatCapabilities(info.UpstreamModelName, info.ReasoningEffort).UseMaxCompletionTokens {
			key = "max_completion_tokens"
		}
		keys = append(keys, key)
	}
	for _, key := range keys {
		var err error
		body, err = sjson.SetBytes(body, key, limit)
		if err != nil {
			return nil, false, err
		}
	}
	return body, true, nil
}
