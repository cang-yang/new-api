package controller

import (
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	taskdto "github.com/QuantumNous/new-api/dto"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/contentpolicy"
	pluginruntime "github.com/QuantumNous/new-api/pkg/jsplugin"
	perfmetrics "github.com/QuantumNous/new-api/pkg/perf_metrics"
	"github.com/QuantumNous/new-api/relay"
	"github.com/QuantumNous/new-api/relay/channel/task/taskcommon"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	relayconstant "github.com/QuantumNous/new-api/relay/constant"
	"github.com/QuantumNous/new-api/relay/helper"
	"github.com/QuantumNous/new-api/relay/requestplugin"
	kitdto "github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/model_setting"
	"github.com/QuantumNous/new-api/setting/operation_setting"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
)

func relayHandler(c *gin.Context, info *relaycommon.RelayInfo) *types.NewAPIError {
	var err *types.NewAPIError
	switch info.RelayMode {
	case relayconstant.RelayModeImagesGenerations, relayconstant.RelayModeImagesEdits:
		err = relay.ImageHelper(c, info)
	case relayconstant.RelayModeAudioSpeech:
		fallthrough
	case relayconstant.RelayModeAudioTranslation:
		fallthrough
	case relayconstant.RelayModeAudioTranscription:
		err = relay.AudioHelper(c, info)
	case relayconstant.RelayModeRerank:
		err = relay.RerankHelper(c, info)
	case relayconstant.RelayModeEmbeddings:
		err = relay.EmbeddingHelper(c, info)
	case relayconstant.RelayModeResponses, relayconstant.RelayModeResponsesCompact:
		err = relay.ResponsesHelper(c, info)
	case relayconstant.RelayModeAlphaSearch:
		err = relay.AlphaSearchHelper(c, info)
	case relayconstant.RelayModeToolsSearch, relayconstant.RelayModeToolsFetch:
		err = relay.DeepSeekToolsHelper(c, info)
	default:
		err = relay.TextHelper(c, info)
	}
	return err
}

func geminiRelayHandler(c *gin.Context, info *relaycommon.RelayInfo) *types.NewAPIError {
	var err *types.NewAPIError
	if strings.Contains(c.Request.URL.Path, "embed") {
		err = relay.GeminiEmbeddingHandler(c, info)
	} else {
		err = relay.GeminiHelper(c, info)
	}
	return err
}

func Relay(c *gin.Context, relayFormat types.RelayFormat) {
	c.Set("body_audit_relay_format", string(relayFormat))
	if relayFormat != types.RelayFormatOpenAIRealtime {
		service.BeginBodyAuditClientResponse(c)
		defer service.FinalizeBodyAuditClientResponse(c)
	}

	requestId := c.GetString(common.RequestIdKey)
	//group := common.GetContextKeyString(c, constant.ContextKeyUsingGroup)
	//originalModel := common.GetContextKeyString(c, constant.ContextKeyOriginalModel)

	var (
		newAPIError *types.NewAPIError
		ws          *websocket.Conn
		relayInfo   *relaycommon.RelayInfo
	)

	if relayFormat == types.RelayFormatOpenAIRealtime {
		var err error
		ws, err = upgrader.Upgrade(c.Writer, c.Request, nil)
		if err != nil {
			helper.WssError(c, ws, types.NewError(err, types.ErrorCodeGetChannelFailed, types.ErrOptionWithSkipRetry()).ToOpenAIError())
			return
		}
		defer ws.Close()
	}

	var ingressRecord []relaycommon.RequestPluginRecord
	// Registered first so that it runs last: the request plugins' report
	// hooks receive the request once the client has the whole response and
	// the request has settled.
	defer func() {
		requestplugin.Report(c, relayFormat, relayInfo, ingressRecord, newAPIError)
	}()

	defer func() {
		if newAPIError != nil {
			service.RecordRequestPolicyTermination(c, newAPIError)
			service.RecordRelayFailure(c, newAPIError, relayInfo)
			logger.LogError(c, common.LogText("relay error: %s", common.LocalLogPreview(newAPIError.Error())))
			newAPIError.SetMessage(common.MessageWithRequestId(newAPIError.Error(), requestId))
			upstreamURLs := common.UpstreamAddresses(c)
			if relayFormat != types.RelayFormatOpenAIRealtime && c.Writer.Written() &&
				strings.HasPrefix(c.Writer.Header().Get("Content-Type"), "text/event-stream") {
				writeRelayStreamError(c, relayFormat, newAPIError)
				return
			}
			if relayFormat != types.RelayFormatOpenAIRealtime {
				c.Header("Content-Type", "application/json; charset=utf-8")
			}
			switch relayFormat {
			case types.RelayFormatOpenAIRealtime:
				helper.WssError(c, ws, newAPIError.ToOpenAIError(upstreamURLs...))
			case types.RelayFormatClaude:
				c.JSON(newAPIError.StatusCode, gin.H{
					"type":  "error",
					"error": newAPIError.ToClaudeError(upstreamURLs...),
				})
			default:
				c.JSON(newAPIError.StatusCode, gin.H{
					"error": newAPIError.ToOpenAIError(upstreamURLs...),
				})
			}
		}
	}()

	// Ingress takes the request plugin plan and may patch the stored body
	// before it is parsed. A Realtime session runs its instances on its
	// events instead.
	var ingressSteps []relaycommon.RequestPluginStep
	if relayFormat == types.RelayFormatOpenAIRealtime {
		requestplugin.StartRealtime(c)
	} else if ingressSteps, ingressRecord, newAPIError = requestplugin.Ingress(c, relayFormat); newAPIError != nil {
		// The request reached no channel; its error log shows what the
		// plugins did.
		ingress := &relaycommon.RelayInfo{}
		ingress.SetRequestPluginIngress(ingressSteps, ingressRecord)
		service.RecordRelayErrorLog(c, 0, newAPIError, ingress)
		return
	}

	request, err := helper.GetAndValidateRequest(c, relayFormat)
	if err != nil {
		// Map "request body too large" to 413 so clients can handle it correctly
		if common.IsRequestBodyTooLargeError(err) || errors.Is(err, common.ErrRequestBodyTooLarge) {
			newAPIError = types.NewErrorWithStatusCode(err, types.ErrorCodeReadRequestBodyFailed, http.StatusRequestEntityTooLarge, types.ErrOptionWithSkipRetry())
		} else {
			newAPIError = types.NewError(err, types.ErrorCodeInvalidRequest, types.ErrOptionWithStatusCode(http.StatusBadRequest), types.ErrOptionWithSkipRetry())
		}
		return
	}

	relayInfo, err = relaycommon.GenRelayInfo(c, relayFormat, request, ws)
	if err != nil {
		newAPIError = types.NewError(err, types.ErrorCodeGenRelayInfoFailed)
		return
	}
	relayInfo.SetRequestPluginIngress(ingressSteps, ingressRecord)
	if common.GetContextKeyInt(c, constant.ContextKeyChannelType) == constant.ChannelTypeDraftReview {
		service.BeginCompositeBodyAudit(c, relayInfo)
		chat, ok := request.(*kitdto.GeneralOpenAIRequest)
		if !ok || relayFormat != types.RelayFormatOpenAI || relayInfo.RelayMode != relayconstant.RelayModeChatCompletions || len(ingressSteps) != 0 {
			newAPIError = types.NewErrorWithStatusCode(errors.New("this composite channel requires Chat Completions without request plugins"), types.ErrorCodeInvalidRequest, 400, types.ErrOptionWithSkipRetry())
			return
		}
		newAPIError = relayDraftReview(c, relayInfo, chat)
		return
	}
	defer service.ClosePresetScriptResponse(c)
	initialChannelID := common.GetContextKeyInt(c, constant.ContextKeyChannelId)
	preparation, prepErr := prepareChannelAdaptation(c, relayInfo, request)
	if prepErr != nil {
		newAPIError = types.NewErrorWithStatusCode(prepErr, types.ErrorCodeInvalidRequest, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
		return
	}
	initialOtherSettings, initialBasePlan := preparation.settings, preparation.plan
	originalRequestSnapshot, applies, sendRegexApplied := preparation.original, preparation.applies, preparation.sendRegexApplied
	initialCompiledRequest := relayInfo.Request
	initialPresetAudit := relayInfo.PresetAudit

	defer func() {
		recovered := recover()
		resultErr := newAPIError
		if recovered != nil {
			resultErr = types.NewError(fmt.Errorf("relay panic: %v", recovered), types.ErrorCodeBadResponse)
		}
		if relayFormat != types.RelayFormatOpenAIRealtime {
			perfmetrics.RecordRelayResult(c.Request.Context(), relayInfo, resultErr)
		}
		if recovered != nil {
			panic(recovered)
		}
	}()

	generalSettings := operation_setting.GetGeneralSetting()
	if relayFormat == types.RelayFormatClaude && relayInfo.IsStream && generalSettings.PingIntervalEnabled {
		stopKeepAlive := helper.StartStreamKeepAlive(c, time.Duration(generalSettings.PingIntervalSeconds)*time.Second)
		defer stopKeepAlive()
	}

	if newAPIError = relay.PrepareRequestBilling(c, relayInfo); newAPIError != nil {
		return
	}
	defer func() {
		newAPIError = relay.RefundFailedRequestBilling(c, relayInfo, newAPIError)
	}()

	retryParam := &service.RetryParam{
		Ctx:         c,
		TokenGroup:  relayInfo.TokenGroup,
		ModelName:   relayInfo.OriginModelName,
		RequestPath: c.Request.URL.Path,
		Retry:       common.GetPointer(0),
	}
	relayInfo.RetryIndex = 0
	relayInfo.LastError = nil
	var contentRules contentpolicy.Rules
	if relayFormat == types.RelayFormatOpenAI && relayInfo.RelayMode == relayconstant.RelayModeChatCompletions && !relayInfo.IsStream {
		if req, ok := initialCompiledRequest.(*kitdto.GeneralOpenAIRequest); ok && req.WebSearchOptions == nil && !slices.ContainsFunc(req.Tools, func(t kitdto.ToolCallRequest) bool { return t.Type != "function" }) {
			contentRules = model.ActiveContentRules(relayInfo.OriginModelName)
			if original, ok := request.(*kitdto.GeneralOpenAIRequest); ok {
				format := original.ResponseFormat
				contentRules = contentRules.ForRequest(format != nil && (format.Type == "json_schema" || format.Type == "json_object"))
			}
		}
	}
	contentRetry := false
	if service.AuditReplayChannel(c) == 0 {
		retryParam.ContentCircuit = service.NewContentCircuit(contentRules, relayInfo.OriginModelName, relayInfo.RequestId)
	}
	defer retryParam.ContentCircuit.Release(c)
	var activeAttempt *service.ContentAttempt
	defer func() { activeAttempt.Close() }()

	for ; retryParam.GetRetry() <= common.RetryTimes; retryParam.IncreaseRetry() {
		retryParam.ContentCircuit.Release(c)
		if len(contentRules) > 0 && len(model.ActiveContentRules(relayInfo.OriginModelName)) == 0 {
			contentRules = nil
			retryParam.ContentCircuit = nil
		}
		if contentRetry && (service.RequestPolicy(c).Attempts > common.RetryTimes || c.Request.Context().Err() != nil) {
			break
		}
		relayInfo.StreamStatus = nil
		relayInfo.PerformanceBusinessRejection = false
		relayInfo.PerformanceOutputTokens = 0
		relayInfo.RetryIndex = retryParam.GetRetry()
		channel, channelErr := getChannel(c, relayInfo, retryParam)
		if channelErr != nil {
			logger.LogError(c, channelErr.Error())
			newAPIError = channelErr
			if contentRetry && channelErr.GetErrorCode() == types.ErrorCodeGetChannelFailed {
				service.RequestPolicy(c).AddEvent(service.PolicyEvent{Decision: service.PolicyDecision{Action: "stop", Reason: "no_eligible_backup", Source: "content"}})
				newAPIError = types.NewErrorWithStatusCode(errors.New("no eligible backup channel available"), service.ContentUnavailable, 503, types.ErrOptionWithSkipRetry())
			}
			break
		}
		if channel.Type == constant.ChannelTypeDraftReview {
			newAPIError = types.NewErrorWithStatusCode(errors.New("cannot switch an in-progress request to a draft/review workflow"), types.ErrorCodeGetChannelFailed, 503, types.ErrOptionWithSkipRetry())
			break
		}
		service.AppendUsedChannel(c, channel.Id)
		retryParam.BestRemaining = false
		selectedSettingsForScripts, _ := common.GetContextKeyType[kitdto.ChannelOtherSettings](c, constant.ContextKeyChannelOtherSetting)
		selectedSettingsForScripts.SillyTavernPreset = initialOtherSettings.SillyTavernPreset
		selectedSettingsForScripts.Worldbook = initialOtherSettings.Worldbook
		selectedSettingsForScripts.ResponseTextFilter = initialOtherSettings.ResponseTextFilter
		common.SetContextKey(c, constant.ContextKeyChannelOtherSetting, selectedSettingsForScripts)
		if err := validatePresetScriptEndpoint(selectedSettingsForScripts.SillyTavernPreset, relayInfo.OriginModelName, relayInfo.RelayMode); err != nil {
			newAPIError = types.NewErrorWithStatusCode(err, types.ErrorCodeInvalidRequest, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
			break
		}
		if sendRegexApplied && selectedChannelUsesBodyPassthrough(c, relayInfo.OriginModelName) {
			newAPIError = types.NewErrorWithStatusCode(fmt.Errorf("cannot use body passthrough after send-side regex"), types.ErrorCodeGetChannelFailed, http.StatusServiceUnavailable, types.ErrOptionWithSkipRetry())
			break
		}
		if channel.Id != initialChannelID {
			selected := channel.GetOtherSettings()
			if !applies {
				selectedApplies, _ := service.AdaptationApplies(selected.AdaptationScope, originalRequestSnapshot)
				if !selectedApplies {
					selected.SillyTavernPreset = nil
					selected.Worldbook = nil
					selected.ResponseTextFilter = nil
				}
			}
			if reason := adaptationRetryMismatch(initialBasePlan, selected, relayInfo.OriginModelName, relayInfo.RelayMode == relayconstant.RelayModeChatCompletions); reason != "" {
				initialPlanFingerprint := ""
				if initialBasePlan != nil {
					initialPlanFingerprint = initialBasePlan.RequestFingerprint
				}
				service.RecordAdaptationStage(c, "cross_channel_retry", "failed", reason, map[string]any{
					"initial_plan_fingerprint": initialPlanFingerprint,
				})
				newAPIError = types.NewErrorWithStatusCode(fmt.Errorf("%s", reason), types.ErrorCodeGetChannelFailed, http.StatusServiceUnavailable, types.ErrOptionWithSkipRetry())
				break
			}
		}
		if relayInfo.RelayMode == relayconstant.RelayModeChatCompletions {
			if chat, ok := initialCompiledRequest.(*kitdto.GeneralOpenAIRequest); ok {
				copy, copyErr := common.DeepCopy(chat)
				if copyErr != nil {
					newAPIError = types.NewError(copyErr, types.ErrorCodeInvalidRequest, types.ErrOptionWithSkipRetry())
					break
				}
				relayInfo.Request = copy
			} else {
				relayInfo.Request = initialCompiledRequest
			}
			relayInfo.PresetAudit = initialPresetAudit
		}
		selectedSettingsForScripts.SillyTavernPreset = initialOtherSettings.SillyTavernPreset
		selectedSettingsForScripts.Worldbook = initialOtherSettings.Worldbook
		selectedSettingsForScripts.ResponseTextFilter = initialOtherSettings.ResponseTextFilter
		common.SetContextKey(c, constant.ContextKeyChannelOtherSetting, selectedSettingsForScripts)
		if billingErr := service.PrepareTieredBillingForSelectedGroup(c, relayInfo); billingErr != nil {
			newAPIError = billingErr
			break
		}

		bodyStorage, bodyErr := common.GetBodyStorage(c)
		if bodyErr != nil {
			// Ensure consistent 413 for oversized bodies even when error occurs later (e.g., retry path)
			if common.IsRequestBodyTooLargeError(bodyErr) || errors.Is(bodyErr, common.ErrRequestBodyTooLarge) {
				newAPIError = types.NewErrorWithStatusCode(bodyErr, types.ErrorCodeReadRequestBodyFailed, http.StatusRequestEntityTooLarge, types.ErrOptionWithSkipRetry())
			} else {
				newAPIError = types.NewErrorWithStatusCode(bodyErr, types.ErrorCodeReadRequestBodyFailed, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
			}
			break
		}
		c.Request.Body = io.NopCloser(bodyStorage)

		if len(contentRules) > 0 {
			requestplugin.PrepareContentReport(c, relayInfo)
			activeAttempt, newAPIError = service.BeginContentAttempt(c, contentRules)
			if activeAttempt != nil {
				activeAttempt.Circuit = retryParam.ContentCircuit
			}
			if newAPIError != nil {
				break
			}
		}
		var admitted bool
		newAPIError, admitted = deliverChannelAttempt(c, relayFormat, relayInfo)
		if !admitted {
			activeAttempt.Close()
			break
		}
		newAPIError = activeAttempt.Finish(newAPIError)
		service.RecordAdaptationWriteback(c, newAPIError == nil)
		service.RefreshBodyAuditAdaptationSnapshot(c, relayInfo)

		if newAPIError == nil {
			service.MarkRequestPolicySuccess(c, relayInfo.StreamStatus)
			relayInfo.LastError = nil
			return
		}

		newAPIError = service.NormalizeViolationFeeError(newAPIError)
		relayInfo.LastError = newAPIError

		remaining := common.RetryTimes - retryParam.GetRetry()
		if contentRetry || newAPIError.GetErrorCode() == service.ContentMatch {
			remaining = min(remaining, common.RetryTimes+1-service.RequestPolicy(c).Attempts)
		}
		decision := service.DecideRelayRetry(c, newAPIError, remaining)
		service.RecordPolicyFailure(c, channel.Id, newAPIError, decision)
		if newAPIError.GetErrorCode() == service.ContentMatch || newAPIError.GetErrorCode() == service.ContentUnavailable {
			service.RecordRelayErrorLog(c, channel.Id, newAPIError, relayInfo)
			if decision.Action == "retry" {
				service.GetChannelConstraints(c).AddFilter(taskdto.ChannelFilter{Kind: taskdto.FilterRejectedResponse, RejectedChannelID: channel.Id})
				retryParam.BestRemaining = true
				contentRetry = true
			}
		} else {
			processChannelError(c, *types.NewChannelError(channel.Id, channel.Type, channel.Name, channel.ChannelInfo.IsMultiKey, common.GetContextKeyString(c, constant.ContextKeyChannelKey), channel.GetAutoBan()), newAPIError, relayInfo)
		}

		if decision.Action != "retry" {
			break
		}
	}

	useChannel := c.GetStringSlice("use_channel")
	if len(useChannel) > 1 {
		retryLogStr := common.LogText("retry: %s", strings.Trim(strings.Join(strings.Fields(fmt.Sprint(useChannel)), "->"), "[]"))
		logger.LogInfo(c, retryLogStr)
	}
}

// deliverChannelAttempt sends exactly one adapter request into the caller's
// writer. The caller sees the result after preset transforms and reply plugins.
// Admission failures have never entered the ordinary retry/health path.
func deliverChannelAttempt(c *gin.Context, format types.RelayFormat, info *relaycommon.RelayInfo) (*types.NewAPIError, bool) {
	finishReply := requestplugin.Reply(c, format, info)
	defer finishReply()
	var filter *service.ResponseTextFilterWriter
	if info.RelayMode == relayconstant.RelayModeChatCompletions || info.RelayMode == relayconstant.RelayModeResponses ||
		format == types.RelayFormatClaude || info.RelayMode == relayconstant.RelayModeCompletions ||
		(info.RelayMode == relayconstant.RelayModeGemini && (strings.Contains(c.Request.URL.Path, "generateContent") || strings.Contains(c.Request.URL.Path, "streamGenerateContent"))) {
		filter = beginSelectedResponseTextFilter(c, info.OriginModelName)
	}
	if filter != nil {
		if err := filter.Admit(c); err != nil {
			_ = filter.Finish(c, false)
			code := types.ErrorCodeGetChannelFailed
			if errors.Is(err, service.ErrReplyProcessingBusy) {
				c.Header("Retry-After", "1")
				code = types.ErrorCodeReplyProcessingBusy
			}
			return types.NewErrorWithStatusCode(err, code, http.StatusServiceUnavailable, types.ErrOptionWithSkipRetry()), false
		}
	}
	var apiErr *types.NewAPIError
	switch format {
	case types.RelayFormatOpenAIRealtime:
		apiErr = relay.WssHelper(c, info)
	case types.RelayFormatClaude:
		apiErr = relay.ClaudeHelper(c, info)
	case types.RelayFormatGemini:
		apiErr = geminiRelayHandler(c, info)
	default:
		apiErr = relayHandler(c, info)
	}
	if filter != nil {
		if err := filter.Finish(c, apiErr == nil); err != nil {
			if c.GetBool("composite_stage_log") {
				c.Set("composite_failure_reason", service.ResponseProcessingFailureStage(err))
			}
			apiErr = types.NewError(err, types.ErrorCodeBadResponse, types.ErrOptionWithSkipRetry())
		} else if sink, ok := common.GetContextKeyType[*stageSink](c, draftReviewSourceSink); ok && apiErr == nil {
			sink.beforeRegex = filter.BeforeReceiveRegex()
		}
	}
	return apiErr, true
}

// The selected channel is stored in the request context on both the initial
// attempt and retries. The initial attempt's Channel is only a routing stub
// and does not contain its settings.
func beginSelectedResponseTextFilter(c *gin.Context, model string) *service.ResponseTextFilterWriter {
	settings, _ := common.GetContextKeyType[kitdto.ChannelOtherSettings](c, constant.ContextKeyChannelOtherSetting)
	return service.BeginResponseTextFilterWithPreset(c, settings.ResponseTextFilter, settings.SillyTavernPreset, model)
}

// adaptationRetryMismatch reports a cross-channel retry that would silently
// change the frozen outbound or delivery plan. Both send and receive settings
// must remain equivalent; the original compilation is never rerun on retry.
func adaptationRetryMismatch(initial *service.AdaptationBasePlan, selected kitdto.ChannelOtherSettings, model string, chat bool) string {
	if !chat {
		return ""
	}
	initialFingerprint := ""
	if initial != nil {
		initialFingerprint = initial.ProfileFingerprint
	}
	selectedProfile := service.NewAdaptationProfile(
		selected.SillyTavernPreset,
		selected.Worldbook,
		selected.ResponseTextFilter,
		selected.ResponseTextFilter,
	)
	if initial != nil {
		applies, _ := service.AdaptationApplies(selected.AdaptationScope, initial.Original)
		if !applies {
			selectedProfile = nil
		}
	}
	selectedFingerprint, err := service.AdaptationProfileFingerprint(selectedProfile)
	if err != nil {
		return "cannot verify whether the selected channel preserves the frozen adaptation plan"
	}
	if initialFingerprint == selectedFingerprint {
		return ""
	}
	return "cannot retry a chat request across channels with a different frozen adaptation plan"
}

type preparedChannelAdaptation struct {
	settings         kitdto.ChannelOtherSettings
	original         *kitdto.GeneralOpenAIRequest
	plan             *service.AdaptationBasePlan
	applies          bool
	sendRegexApplied bool
}

// Both ingress paths must freeze the client's contract before scripts can change it.
// Retrying a real request reuses the prepared state, not the scripts.
func prepareChannelAdaptation(c *gin.Context, info *relaycommon.RelayInfo, request kitdto.Request) (preparedChannelAdaptation, error) {
	var state preparedChannelAdaptation
	settings, _ := common.GetContextKeyType[kitdto.ChannelOtherSettings](c, constant.ContextKeyChannelOtherSetting)
	frozen, err := common.DeepCopy(&settings)
	if err != nil {
		return state, err
	}
	applies, reason := service.AdaptationApplies(frozen.AdaptationScope, request)
	if info.RelayMode != relayconstant.RelayModeChatCompletions && frozen.AdaptationScope == "plain_chat_only" {
		applies, reason = false, "other_protocol"
	}
	if !applies {
		frozen.SillyTavernPreset, frozen.Worldbook, frozen.ResponseTextFilter = nil, nil, nil
	}
	state.settings, state.applies = *frozen, applies
	common.SetContextKey(c, constant.ContextKeyChannelOtherSetting, *frozen)
	c.Set("adaptation_scope_reason", reason)
	var requirements *service.ClientRequirements
	if chat, ok := request.(*kitdto.GeneralOpenAIRequest); ok {
		state.original, err = common.DeepCopy(chat)
		if err != nil {
			return state, err
		}
		if frozen.SillyTavernPreset != nil || frozen.Worldbook != nil || frozen.ResponseTextFilter != nil {
			requirements, err = service.SnapshotPresetClientRequirements(state.original, frozen.SillyTavernPreset)
			if err != nil {
				return state, err
			}
			c.Set(service.ClientRequirementsKey, requirements)
		}
	}
	if err := validatePresetScriptEndpoint(frozen.SillyTavernPreset, info.OriginModelName, info.RelayMode); err != nil {
		return state, err
	}
	filtered, err := applySelectedRequestTextRegex(c, request, info.OriginModelName)
	if err != nil {
		return state, err
	}
	state.sendRegexApplied = filtered != request
	info.Request = filtered
	profile := service.NewAdaptationProfile(frozen.SillyTavernPreset, frozen.Worldbook, frozen.ResponseTextFilter, frozen.ResponseTextFilter)
	var matched *kitdto.GeneralOpenAIRequest
	if chat, ok := filtered.(*kitdto.GeneralOpenAIRequest); ok && profile != nil {
		state.plan, err = service.BuildBasePlan(profile, state.original, chat)
		if err != nil {
			return state, err
		}
		matched = state.plan.Matched
	}
	if info.RelayMode != relayconstant.RelayModeChatCompletions {
		return state, nil
	}
	compiled, trace, err := compileSelectedSillyTavernPreset(c, filtered, matched, profile)
	if err != nil {
		logger.LogError(c, fmt.Sprintf("request adaptation stopped before provider (channel=%d, stage=%s): %s",
			common.GetContextKeyInt(c, constant.ContextKeyChannelId), service.AdaptationErrorStage(err), common.LocalLogPreview(err.Error())))
		return state, err
	}
	if c.GetBool("adaptation_cancelled") {
		compiled, state.plan, requirements = state.original, nil, nil
		state.settings.SillyTavernPreset, state.settings.Worldbook, state.settings.ResponseTextFilter = nil, nil, nil
		delete(c.Keys, service.ClientRequirementsKey)
	}
	if chat, ok := compiled.(*kitdto.GeneralOpenAIRequest); ok {
		if requirements != nil {
			if err := service.SealClientRequirements(requirements, chat, state.settings.ResponseTextFilter, trace.ScriptResponse); err != nil {
				return state, err
			}
		}
		if chat.ReasoningEffort != "" {
			info.ReasoningEffort = chat.ReasoningEffort
		}
	}
	service.AttachAdaptationPlan(&trace, state.plan)
	service.AttachAdaptationDiagnostic(c, trace.Diagnostics)
	info.Request, info.PresetAudit = compiled, trace
	return state, nil
}

func applySelectedRequestTextRegex(c *gin.Context, request kitdto.Request, modelName string) (kitdto.Request, error) {
	settings, _ := common.GetContextKeyType[kitdto.ChannelOtherSettings](c, constant.ContextKeyChannelOtherSetting)
	if chat, ok := request.(*kitdto.GeneralOpenAIRequest); ok && (settings.SillyTavernPreset != nil || settings.Worldbook != nil && settings.Worldbook.Enabled) {
		storage, err := common.GetBodyStorage(c)
		if err != nil {
			return nil, err
		}
		if _, err = storage.Seek(0, io.SeekStart); err != nil {
			return nil, err
		}
		context, err := service.DecodeSillyTavernContext(storage)
		_, seekErr := storage.Seek(0, io.SeekStart)
		if err != nil {
			return nil, err
		}
		if seekErr != nil {
			return nil, seekErr
		}
		if context.ChatHistory != nil {
			copied, err := common.DeepCopy(chat)
			if err != nil {
				return nil, err
			}
			copied.Messages = context.ChatHistory
			if c.GetBool("draft_review_has_material") {
				// Explicit history replaces client messages, not our stage-local
				// review task. Retain it separately from the filtered history.
				copied.Messages = append(copied.Messages, chat.Messages[len(chat.Messages)-1])
			}
			request = copied
		}
	}
	// The review message was already rewritten and checked by the composite.
	// Apply B's send rules to history only, preserving the exact tested message.
	var material *kitdto.Message
	if chat, ok := request.(*kitdto.GeneralOpenAIRequest); ok && c.GetBool("draft_review_has_material") {
		n := len(chat.Messages)
		if n == 0 || chat.Messages[n-1].Role != "user" {
			return nil, fmt.Errorf("missing review input")
		}
		material = &chat.Messages[n-1]
		history := *chat
		history.Messages = chat.Messages[: n-1 : n-1]
		request = &history
	}
	compiled, err := service.ApplyRequestTextRegex(settings.ResponseTextFilter, settings.SillyTavernPreset, request, modelName)
	if err == nil && material != nil {
		chat := compiled.(*kitdto.GeneralOpenAIRequest)
		chat.Messages = append(chat.Messages, *material)
	}
	if err != nil || compiled == request {
		return compiled, err
	}
	if selectedChannelUsesBodyPassthrough(c, modelName) {
		return nil, fmt.Errorf("send-side regex requires request conversion; disable body passthrough")
	}
	return compiled, nil
}

func selectedChannelUsesBodyPassthrough(c *gin.Context, modelName string) bool {
	settings, _ := common.GetContextKeyType[kitdto.ChannelOtherSettings](c, constant.ContextKeyChannelOtherSetting)
	channelSetting, _ := common.GetContextKeyType[kitdto.ChannelSettings](c, constant.ContextKeyChannelSetting)
	passThrough := channelSetting.PassThroughBodyEnabled || model_setting.GetGlobalSettings().PassThroughRequestEnabled
	if common.GetContextKeyInt(c, constant.ContextKeyChannelType) == constant.ChannelTypeAdvancedCustom && c.Request != nil && c.Request.URL != nil {
		if route, matched := settings.AdvancedCustom.MatchPathForModel(c.Request.URL.Path, modelName); matched && route.PassThroughBodyEnabled {
			passThrough = true
		}
	}
	return passThrough
}

func validatePresetScriptEndpoint(preset *kitdto.SillyTavernPresetConfig, model string, relayMode int) error {
	if preset != nil && preset.ScriptRuntime != "" &&
		(len(preset.Models) == 0 || slices.Contains(preset.Models, model)) &&
		relayMode != relayconstant.RelayModeChatCompletions {
		return fmt.Errorf("preset script runtime currently requires the chat completions endpoint")
	}
	return nil
}

func compileSelectedSillyTavernPreset(c *gin.Context, request kitdto.Request, worldbookScanRequest *kitdto.GeneralOpenAIRequest, profiles ...*service.AdaptationProfile) (kitdto.Request, service.PresetCompileTrace, error) {
	var zero service.PresetCompileTrace
	settings, ok := common.GetContextKeyType[kitdto.ChannelOtherSettings](c, constant.ContextKeyChannelOtherSetting)
	if !ok || settings.SillyTavernPreset == nil && settings.Worldbook == nil {
		return request, zero, nil
	}
	profile := (*service.AdaptationProfile)(nil)
	if len(profiles) > 0 {
		profile = profiles[0]
	}
	if profile == nil {
		profile = service.NewAdaptationProfile(settings.SillyTavernPreset, settings.Worldbook, settings.ResponseTextFilter, settings.ResponseTextFilter)
	}
	failurePolicy := profile.FailurePolicy()
	chatRequest, ok := request.(*kitdto.GeneralOpenAIRequest)
	if !ok {
		return request, zero, nil
	}
	preset := settings.SillyTavernPreset
	if preset != nil && len(preset.Models) > 0 && !slices.Contains(preset.Models, chatRequest.Model) {
		preset = nil
	}
	if preset == nil && settings.Worldbook == nil {
		return request, zero, nil
	}
	channelSetting, _ := common.GetContextKeyType[kitdto.ChannelSettings](c, constant.ContextKeyChannelSetting)
	if common.GetContextKeyInt(c, constant.ContextKeyChannelType) == constant.ChannelTypeAdvancedCustom && c.Request != nil && c.Request.URL != nil {
		route, matched := settings.AdvancedCustom.MatchPathForModel(c.Request.URL.Path, chatRequest.Model)
		if matched && route.PassThroughBodyEnabled {
			channelSetting.PassThroughBodyEnabled = true
		}
	}
	if channelSetting.PassThroughBodyEnabled || model_setting.GetGlobalSettings().PassThroughRequestEnabled {
		if preset == nil && service.CanSkipWorldbook(settings.Worldbook, settings.SillyTavernPreset) {
			return request, service.PresetCompileTrace{Worldbook: &service.WorldbookPreview{Phase: "skipped", BypassReason: "body_passthrough", Entries: []service.WorldbookDecision{}, Warnings: []string{"Worldbook was skipped because body passthrough is enabled"}}}, nil
		}
		return nil, zero, fmt.Errorf("preset or worldbook requires request conversion; disable body passthrough")
	}
	var context service.SillyTavernContext
	if preset != nil || settings.Worldbook != nil && settings.Worldbook.Enabled {
		storage, err := common.GetBodyStorage(c)
		if err != nil {
			return nil, zero, err
		}
		if _, err := storage.Seek(0, io.SeekStart); err != nil {
			return nil, zero, err
		}
		context, err = service.DecodeSillyTavernContext(storage)
		if _, seekErr := storage.Seek(0, io.SeekStart); seekErr != nil {
			return nil, zero, seekErr
		}
		if err != nil {
			return nil, zero, fmt.Errorf("invalid _sillytavern_context: %w", err)
		}
		if context.ChatHistory != nil {
			context.ChatHistory = chatRequest.Messages
		}
	}
	context.SinglePrivateReply = common.GetContextKeyInt(c, constant.ContextKeyChannelType) == constant.ChannelTypeOpenAI
	if c.GetBool("draft_review_has_material") && preset != nil {
		// Scripts can duplicate their latest user input into generated history.
		// Compile the real conversation, then deliver the review task once as a
		// fresh user message. Cancellation still returns the complete stage input.
		n := len(chatRequest.Messages)
		if n == 0 || chatRequest.Messages[n-1].Role != "user" {
			return nil, zero, fmt.Errorf("review material is missing from the stage request")
		}
		context.ReviewMaterial = &chatRequest.Messages[n-1]
		base := *chatRequest
		base.Messages = base.Messages[: n-1 : n-1]
		chatRequest = &base
		if context.ChatHistory != nil {
			context.ChatHistory = base.Messages
		}
	}
	scanRequest := chatRequest
	if preset == nil && settings.Worldbook != nil && service.CanSkipWorldbook(settings.Worldbook, settings.SillyTavernPreset) {
		if err := settings.Worldbook.Validate(); err != nil {
			return request, service.PresetCompileTrace{Worldbook: &service.WorldbookPreview{Phase: "skipped", BypassReason: "failure_policy", Entries: []service.WorldbookDecision{}, Warnings: []string{}}, Warnings: []string{"worldbook skipped by the configured failure policy"}}, nil
		}
	}

	compiled, trace, err := service.CompileWorldbookFrom(settings.Worldbook, preset, scanRequest, chatRequest, context)
	if err != nil {
		stage := service.AdaptationErrorStage(err)
		if preset == nil && stage == service.FailureStageWorldbook && service.CanSkipWorldbook(settings.Worldbook, settings.SillyTavernPreset) {
			return request, service.PresetCompileTrace{Worldbook: &service.WorldbookPreview{Phase: "skipped", BypassReason: "failure_policy", Entries: []service.WorldbookDecision{}, Warnings: []string{}}, Warnings: []string{"worldbook skipped by the configured failure policy"}}, nil
		}
		if stage != service.FailureStagePreflight && stage != service.FailureStageToolResolution && failurePolicy.Mode(stage) == service.FailureRequestPassthrough && profile.CanCancelBeforeProvider(chatRequest.Model) {
			service.ClosePresetScriptResponse(c)
			settings.SillyTavernPreset = nil
			settings.Worldbook = nil
			settings.ResponseTextFilter = nil
			common.SetContextKey(c, constant.ContextKeyChannelOtherSetting, settings)
			c.Set("adaptation_cancelled", true)
			return request, service.PresetCompileTrace{Warnings: []string{"entire adaptation cancelled by the configured failure policy"}}, nil
		}
		return compiled, trace, err
	}
	service.AttachPresetScriptResponse(c, trace)
	return compiled, trace, nil
}

func writeRelayStreamError(c *gin.Context, format types.RelayFormat, apiError *types.NewAPIError) {
	// 心跳提交响应头后，最终错误继续通过同一个流返回。
	status, _ := common.GetContextKeyType[*relaycommon.StreamStatus](c, constant.ContextKeyResponseStreamStatus)
	if status == nil {
		status = relaycommon.NewStreamStatus()
		common.SetContextKey(c, constant.ContextKeyResponseStreamStatus, status)
	}
	status.MarkFailed(string(apiError.GetErrorCode()), string(apiError.GetErrorType()), apiError.StatusCode)
	upstreamURLs := common.UpstreamAddresses(c)
	if format == types.RelayFormatClaude {
		_ = helper.ClaudeData(c, kitdto.ClaudeResponse{Type: "error", Error: apiError.ToClaudeError(upstreamURLs...)})
		return
	}
	_ = helper.ObjectData(c, gin.H{"error": apiError.ToOpenAIError(upstreamURLs...)})
	helper.Done(c)
}

// CountClaudeTokens implements Anthropic's token-counting utility endpoint.
// It deliberately skips upstream generation and billing; callers use this
// endpoint to size prompts before creating a Message.
func CountClaudeTokens(c *gin.Context) {
	request, err := helper.GetAndValidateClaudeRequest(c)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{
			"type": "error",
			"error": gin.H{
				"type":    "invalid_request_error",
				"message": common.MessageWithRequestId(err.Error(), c.GetString(common.RequestIdKey)),
			},
		})
		return
	}

	info := relaycommon.GenRelayInfoClaude(c, request)
	inputTokens, err := service.CountRequestToken(c, request.GetTokenCountMeta(), info)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{
			"type": "error",
			"error": gin.H{
				"type":    "api_error",
				"message": common.MessageWithRequestId(err.Error(), c.GetString(common.RequestIdKey)),
			},
		})
		return
	}

	c.JSON(http.StatusOK, gin.H{"input_tokens": inputTokens})
}

var upgrader = websocket.Upgrader{
	Subprotocols: []string{"realtime", "responses"}, // WS 握手支持的协议，如果有使用 Sec-WebSocket-Protocol，则必须在此声明对应的 Protocol
	CheckOrigin: func(r *http.Request) bool {
		return true // 允许跨域
	},
}

func getChannel(c *gin.Context, info *relaycommon.RelayInfo, retryParam *service.RetryParam) (*model.Channel, *types.NewAPIError) {
	diagnosticChannel := service.AuditReplayChannel(c)
	if diagnosticChannel != 0 && (retryParam.GetRetry() != 0 || c.GetInt("channel_id") != diagnosticChannel) {
		return nil, types.NewError(errors.New("selected replay channel changed"), types.ErrorCodeGetChannelFailed, types.ErrOptionWithSkipRetry())
	}
	if info.ChannelMeta == nil || diagnosticChannel != 0 {
		autoBan := c.GetBool("auto_ban")
		autoBanInt := 1
		if !autoBan {
			autoBanInt = 0
		}
		channel := &model.Channel{
			Id:      c.GetInt("channel_id"),
			Type:    c.GetInt("channel_type"),
			Name:    c.GetString("channel_name"),
			AutoBan: &autoBanInt,
		}
		if retryParam.ContentCircuit.Allow(c, channel.Id) {
			service.RequestPolicy(c).BeginAttempt(channel, info.UsingGroup)
			return channel, nil
		}
		if err := excludeCoolingChannel(c, retryParam, channel.Id); err != nil {
			return nil, err
		}
	}
	channel, selectGroup, err := service.CacheGetRandomSatisfiedChannel(retryParam)
	for skipped := 0; err == nil && channel != nil && !retryParam.ContentCircuit.Allow(c, channel.Id); skipped++ {
		if e := excludeCoolingChannel(c, retryParam, channel.Id); e != nil {
			return nil, e
		}
		if skipped >= 31 || c.Request.Context().Err() != nil {
			return nil, types.NewErrorWithStatusCode(errors.New("no eligible channel available for this request"), service.ContentUnavailable, 503, types.ErrOptionWithSkipRetry())
		}
		channel, selectGroup, err = service.CacheGetRandomSatisfiedChannel(retryParam)
	}
	if err != nil {
		return nil, types.NewError(errors.New(i18n.T(c, i18n.MsgRelayRetryGetChannelFailed, map[string]any{"Group": selectGroup, "Model": info.OriginModelName, "Error": err.Error()})), types.ErrorCodeGetChannelFailed, types.ErrOptionWithSkipRetry())
	}
	if channel == nil {
		return nil, types.NewError(errors.New(i18n.T(c, i18n.MsgRelayRetryNoAvailableChannel, map[string]any{"Group": selectGroup, "Model": info.OriginModelName})), types.ErrorCodeGetChannelFailed, types.ErrOptionWithSkipRetry())
	}

	info.PriceData.GroupRatioInfo = helper.HandleGroupRatio(c, info)

	service.RequestPolicy(c).BeginAttempt(channel, selectGroup)
	newAPIError := middleware.SetupContextForSelectedChannel(c, channel, info.OriginModelName)
	if newAPIError != nil {
		return nil, newAPIError
	}
	return channel, nil
}

func shouldRetry(c *gin.Context, openaiErr *types.NewAPIError, retryTimes int) bool {
	return service.ShouldRetryRelayError(c, openaiErr, retryTimes)
}

func excludeCoolingChannel(c *gin.Context, param *service.RetryParam, id int) *types.NewAPIError {
	cc := service.GetChannelConstraints(c)
	if _, pin, _ := cc.ResolvedPin(); pin || service.ShouldSkipRetryAfterChannelAffinityFailure(c) {
		return types.NewErrorWithStatusCode(errors.New("the required channel is temporarily unavailable for this model"), service.ContentUnavailable, 503, types.ErrOptionWithSkipRetry())
	}
	cc.AddFilter(taskdto.ChannelFilter{Kind: taskdto.FilterRejectedResponse, RejectedChannelID: id})
	param.BestRemaining = true
	return nil
}

func processChannelError(c *gin.Context, channelError types.ChannelError, err *types.NewAPIError, relayInfo *relaycommon.RelayInfo) {
	service.ProcessChannelError(c, channelError, err, relayInfo)
}

func RelayMidjourney(c *gin.Context) {
	policy := service.RequestPolicy(c)
	defer func() {
		if policy.Attempts > 0 && !policy.Successful {
			service.RecordRequestPolicyTermination(c, types.NewErrorWithStatusCode(errors.New("Midjourney submission failed"), types.ErrorCodeBadResponseStatusCode, http.StatusBadGateway, types.ErrOptionWithSkipRetry()))
		}
	}()
	var relayInfo *relaycommon.RelayInfo
	var reportErr *types.NewAPIError
	// Registered first so that it runs last: the request plugins' report
	// hooks receive a submission once the client has the response.
	defer func() {
		requestplugin.Report(c, types.RelayFormatMjProxy, relayInfo, nil, reportErr)
	}()
	relayInfo, err := relaycommon.GenRelayInfo(c, types.RelayFormatMjProxy, nil, nil)

	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{
			"description": fmt.Sprintf("failed to generate relay info: %s", err.Error()),
			"type":        "upstream_error",
			"code":        4,
		})
		return
	}

	var mjErr *taskdto.MidjourneyResponse
	switch relayInfo.RelayMode {
	case relayconstant.RelayModeMidjourneyNotify:
		mjErr = relay.RelayMidjourneyNotify(c)
	case relayconstant.RelayModeMidjourneyTaskFetch, relayconstant.RelayModeMidjourneyTaskFetchByCondition:
		mjErr = relay.RelayMidjourneyTask(c, relayInfo.RelayMode)
	case relayconstant.RelayModeMidjourneyTaskImageSeed:
		mjErr = relay.RelayMidjourneyTaskImageSeed(c)
	default:
		if reportErr = midjourneyRequestPlugins(c, relayInfo); reportErr != nil {
			code := constant.MjRequestError
			if reportErr.StatusCode >= http.StatusInternalServerError {
				code = constant.MjErrorUnknown
			}
			c.JSON(reportErr.StatusCode, gin.H{
				"description": common.MessageWithRequestId(reportErr.Error(), c.GetString(common.RequestIdKey)),
				"type":        string(reportErr.GetErrorCode()),
				"code":        code,
			})
			return
		}
		if relayInfo.RelayMode == relayconstant.RelayModeSwapFace {
			mjErr = relay.RelaySwapFace(c, relayInfo)
		} else {
			mjErr = relay.RelayMidjourneySubmit(c, relayInfo)
		}
	}
	//err = relayMidjourneySubmit(c, relayMode)
	log.Println(mjErr)
	if mjErr != nil {
		policy.Successful = false
		statusCode := http.StatusBadRequest
		if mjErr.Code == 30 {
			mjErr.Result = i18n.T(c, i18n.MsgRelayGroupSaturated)
			statusCode = http.StatusTooManyRequests
		}
		reportErr = types.NewErrorWithStatusCode(fmt.Errorf("%s %s", mjErr.Description, mjErr.Result), types.ErrorCodeBadResponseStatusCode, statusCode)
		c.JSON(statusCode, gin.H{
			"description": fmt.Sprintf("%s %s", mjErr.Description, mjErr.Result),
			"type":        "upstream_error",
			"code":        mjErr.Code,
		})
		channelId := c.GetInt("channel_id")
		logger.LogError(c, common.LogText("relay error (channel #%d, status code %d): %s", channelId, statusCode, fmt.Sprintf("%s %s", mjErr.Description, mjErr.Result)))
	}
}

// midjourneyRequestPlugins runs the request plugins of a Midjourney
// submission on its client body before the body is read: the request's
// ingress, then the late ingress of its channel. A Midjourney submission
// has one attempt, so the late record stays with the request's. A stop is
// written to the error log.
func midjourneyRequestPlugins(c *gin.Context, relayInfo *relaycommon.RelayInfo) *types.NewAPIError {
	_, steps, record, apiErr := requestplugin.SubmitIngress(c, types.RelayFormatMjProxy, common.GetContextKeyString(c, constant.ContextKeyOriginalModel))
	relayInfo.SetRequestPluginIngress(steps, record)
	channelID := 0
	if apiErr == nil {
		relayInfo.InitChannelMeta(c)
		channelID = relayInfo.ChannelId
		_, apiErr = requestplugin.TaskAttempt(c, relayInfo)
		relayInfo.SetRequestPluginIngress(relayInfo.RequestPluginSteps, relayInfo.RequestPluginRecord)
	}
	if apiErr != nil {
		service.RecordRelayErrorLog(c, channelID, apiErr, relayInfo)
	}
	return apiErr
}

func RelayNotImplemented(c *gin.Context) {
	err := types.OpenAIError{
		Message: "API not implemented",
		Type:    "new_api_error",
		Param:   "",
		Code:    "api_not_implemented",
	}
	c.JSON(http.StatusNotImplemented, gin.H{
		"error": err,
	})
}

func RelayNotFound(c *gin.Context) {
	// The web fallback may already have applied static-asset cache headers.
	// A missing API or asset can appear after an upgrade; never cache its 404.
	c.Header("Cache-Control", "no-store, no-cache, must-revalidate, private, max-age=0")
	c.Header("Pragma", "no-cache")
	c.Header("Expires", "0")
	err := types.OpenAIError{
		Message: fmt.Sprintf("Invalid URL (%s %s)", c.Request.Method, c.Request.URL.Path),
		Type:    "invalid_request_error",
		Param:   "",
		Code:    "",
	}
	c.JSON(http.StatusNotFound, gin.H{
		"error": err,
	})
}

// RelayTaskPluginEndpoint keeps unclaimed shared-endpoint traffic on its
// existing handler while claimed requests enter the generation-pinned
// host-owned protocol bridge.
func RelayTaskPluginEndpoint(c *gin.Context, fallback gin.HandlerFunc) {
	pinnedValue, exists := c.Get(pluginruntime.ContextKeyPinnedEndpoint)
	if !exists {
		fallback(c)
		return
	}
	pinned, ok := pinnedValue.(pluginruntime.PinnedEndpoint)
	if !ok || pinned.Plugin == nil || pinned.Generation == nil {
		c.JSON(http.StatusInternalServerError, gin.H{
			"error": gin.H{
				"message": "Task protocol request failed",
				"type":    "new_api_error",
				"code":    "task_protocol_error",
			},
		})
		return
	}
	switch pinned.Protocol {
	case "openai_responses":
		serveTaskPluginProtocol(c, pinned, defaultPluginProtocolBridgeDeps())
	case pluginruntime.ProtocolOpenAIImage:
		serveTaskPluginImageProtocol(c, pinned, defaultPluginProtocolBridgeDeps())
	default:
		fallback(c)
	}
}

func RelayTaskFetch(c *gin.Context) {
	relayInfo, err := relaycommon.GenRelayInfo(c, types.RelayFormatTask, nil, nil)
	if err != nil {
		c.JSON(http.StatusInternalServerError, &taskdto.TaskError{
			Code:       "gen_relay_info_failed",
			Message:    err.Error(),
			StatusCode: http.StatusInternalServerError,
		})
		return
	}
	if taskErr := relay.RelayTaskFetch(c, relayInfo.RelayMode); taskErr != nil {
		respondTaskError(c, taskErr)
	}
}

type taskSubmissionOutcome struct {
	Result    *relay.TaskSubmitResult
	Task      *model.Task
	RelayInfo *relaycommon.RelayInfo
}

func RelayTask(c *gin.Context) {
	var relayInfo *relaycommon.RelayInfo
	var taskErr *taskdto.TaskError
	// Registered first so that it runs last: the request plugins' report
	// hooks receive the submission once the client has the response.
	defer func() {
		requestplugin.Report(c, types.RelayFormatTask, relayInfo, nil, taskReportError(taskErr))
	}()
	service.BeginBodyAuditClientResponse(c)
	defer service.FinalizeBodyAuditClientResponse(c)

	relayInfo, err := relaycommon.GenRelayInfo(c, types.RelayFormatTask, nil, nil)
	if err != nil {
		taskErr = &taskdto.TaskError{
			Code:       "gen_relay_info_failed",
			Message:    err.Error(),
			StatusCode: http.StatusInternalServerError,
		}
		respondTaskSubmissionError(c, taskErr)
		return
	}
	if action := c.GetString("task_action"); action != "" {
		relayInfo.Action = action
	}

	if taskErr = relay.ResolveOriginTask(c, relayInfo); taskErr != nil {
		respondTaskSubmissionError(c, taskErr)
		return
	}
	if taskErr = relay.ApplyOriginTaskAffinity(c, relayInfo); taskErr != nil {
		respondTaskSubmissionError(c, taskErr)
		return
	}

	var outcome *taskSubmissionOutcome
	outcome, taskErr = executeTaskSubmission(c, relayInfo)
	if taskErr != nil {
		respondTaskSubmissionError(c, taskErr)
		return
	}
	presentTaskSubmission(c, outcome)
}

// taskReportError is the error a task submission's client received, as the
// request plugins' report record shows it; nil when it succeeded.
func taskReportError(taskErr *taskdto.TaskError) *types.NewAPIError {
	if taskErr == nil {
		return nil
	}
	err := taskErr.Error
	if err == nil {
		err = errors.New(taskErr.Message)
	}
	return types.NewErrorWithStatusCode(err, types.ErrorCode(taskErr.Code), taskErr.StatusCode)
}

// executeTaskSubmission owns the retry, billing, and persistence lifecycle.
// It deliberately performs no client response writes so JSON and protocol
// presenters share the same durable task barrier. Its cancellation semantics
// come from c.Request.Context: native task endpoints use the client context,
// while the Responses bridge supplies an independently bounded context.
func executeTaskSubmission(c *gin.Context, relayInfo *relaycommon.RelayInfo) (*taskSubmissionOutcome, *taskdto.TaskError) {
	return executeTaskSubmissionWith(c, relayInfo, relay.RelayTaskSubmit)
}

type taskSubmitAttempt func(*gin.Context, *relaycommon.RelayInfo) (*relay.TaskSubmitResult, *taskdto.TaskError)

func executeTaskSubmissionWith(
	c *gin.Context,
	relayInfo *relaycommon.RelayInfo,
	submit taskSubmitAttempt,
) (*taskSubmissionOutcome, *taskdto.TaskError) {
	policy := service.RequestPolicy(c)
	diagnostics := newTaskPluginSubmitDiagnostics(c)
	diagnostics.start(relayInfo)
	var result *relay.TaskSubmitResult
	var taskErr *taskdto.TaskError
	durable := false
	stage := "start"
	defer func() {
		// The client of a relayed event stream already holds the vendor's
		// work, so the submission is billed instead of refunded.
		if !durable && relayInfo.Billing != nil && !c.Writer.Written() {
			diagnostics.refund(stage)
			relayInfo.Billing.Refund(c)
		}
	}()
	stage = "before_attempt"
	if requestErr := c.Request.Context().Err(); requestErr != nil {
		diagnostics.cancelled("before_attempt", 0)
		return nil, service.TaskErrorWrapperLocal(requestErr, "request_cancelled", http.StatusRequestTimeout)
	}

	// The request plugins' ingress runs once, on the client body, before the
	// submission is validated, priced or reserved; a changed body is decoded
	// again.
	stage = "request_plugins"
	var format types.RelayFormat = types.RelayFormatTask
	if pinnedValue, exists := c.Get(pluginruntime.ContextKeyPinnedEndpoint); exists {
		if pinned, ok := pinnedValue.(pluginruntime.PinnedEndpoint); ok && (pinned.Protocol == string(types.RelayFormatOpenAIResponses) || pinned.Protocol == pluginruntime.ProtocolOpenAIImage) {
			format = types.RelayFormat(pinned.Protocol)
		}
	}
	ingressModel := relayInfo.OriginModelName
	if ingressModel == "" {
		ingressModel = common.GetContextKeyString(c, constant.ContextKeyOriginalModel)
	}
	changed, ingressSteps, ingressRecord, ingressErr := requestplugin.SubmitIngress(c, format, ingressModel)
	relayInfo.SetRequestPluginIngress(ingressSteps, ingressRecord)
	if ingressErr != nil {
		// The submission reached no channel and reserved nothing; its error
		// log shows what the plugins did.
		service.RecordRelayErrorLog(c, 0, ingressErr, relayInfo)
		taskErr = requestplugin.TaskError(ingressErr)
		diagnostics.failed(stage, "request_plugin", taskErr, false)
		return nil, taskErr
	}
	if changed {
		if taskErr = middleware.RefreshTaskPluginRequest(c); taskErr != nil {
			diagnostics.failed(stage, "request_decode", taskErr, false)
			return nil, taskErr
		}
	}

	retryParam := &service.RetryParam{
		Ctx:         c,
		TokenGroup:  relayInfo.TokenGroup,
		ModelName:   relayInfo.OriginModelName,
		RequestPath: c.Request.URL.Path,
		Retry:       common.GetPointer(0),
	}

	for ; retryParam.GetRetry() <= common.RetryTimes; retryParam.IncreaseRetry() {
		relayInfo.RetryIndex = retryParam.GetRetry()
		relayInfo.RuntimeHeadersOverride = nil
		relayInfo.UseRuntimeHeadersOverride = false

		stage = "select_channel"
		if requestErr := c.Request.Context().Err(); requestErr != nil {
			diagnostics.cancelled("before_attempt", retryParam.GetRetry()+1)
			taskErr = service.TaskErrorWrapperLocal(requestErr, "request_cancelled", http.StatusRequestTimeout)
			break
		}
		var channel *model.Channel

		if lockedCh, ok := relayInfo.LockedChannel.(*model.Channel); ok && lockedCh != nil {
			channel = lockedCh
			policy.BeginAttempt(channel, relayInfo.UsingGroup)
			if retryParam.GetRetry() > 0 {
				if setupErr := middleware.SetupContextForSelectedChannel(c, channel, relayInfo.OriginModelName); setupErr != nil {
					taskErr = service.TaskErrorWrapperLocal(setupErr.Err, "setup_locked_channel_failed", http.StatusInternalServerError)
					break
				}
			}
		} else {
			var channelErr *types.NewAPIError
			channel, channelErr = getChannel(c, relayInfo, retryParam)
			if channelErr != nil {
				logger.LogError(c, channelErr.Error())
				taskErr = service.TaskErrorWrapperLocal(channelErr.Err, "get_channel_failed", channelErr.StatusCode)
				break
			}
		}
		diagnostics.attempt(retryParam.GetRetry()+1, channel, relayInfo.LockedChannel != nil)

		service.AppendUsedChannel(c, channel.Id)
		bodyStorage, bodyErr := common.GetBodyStorage(c)
		if bodyErr != nil {
			stage = "read_body"
			if common.IsRequestBodyTooLargeError(bodyErr) || errors.Is(bodyErr, common.ErrRequestBodyTooLarge) {
				taskErr = service.TaskErrorWrapperLocal(bodyErr, "read_request_body_failed", http.StatusRequestEntityTooLarge)
			} else {
				taskErr = service.TaskErrorWrapperLocal(bodyErr, "read_request_body_failed", http.StatusBadRequest)
			}
			break
		}
		c.Request.Body = io.NopCloser(bodyStorage)

		stage = "submit"
		result, taskErr = submit(c, relayInfo)
		if requestErr := c.Request.Context().Err(); requestErr != nil {
			diagnostics.cancelled("after_submit", retryParam.GetRetry()+1)
			taskErr = service.TaskErrorWrapperLocal(requestErr, "request_cancelled", http.StatusRequestTimeout)
			break
		}
		if taskErr == nil {
			diagnostics.attemptSucceeded(retryParam.GetRetry()+1, result)
			break
		}

		taskAPIError := taskSubmissionAPIError(taskErr)
		relayInfo.LastError = taskAPIError
		decision := decideTaskRetry(c, taskErr, common.RetryTimes-retryParam.GetRetry())
		service.RecordPolicyFailure(c, channel.Id, taskAPIError, decision)
		if !taskErr.LocalError {
			processChannelError(c,
				*types.NewChannelError(channel.Id, channel.Type, channel.Name, channel.ChannelInfo.IsMultiKey,
					common.GetContextKeyString(c, constant.ContextKeyChannelKey), channel.GetAutoBan()),
				taskAPIError,
				relayInfo)
		} else if requestplugin.Stopped(taskErr) {
			// A request plugin stopped the attempt; its error log shows what
			// the plugins did.
			service.RecordRelayErrorLog(c, channel.Id, taskReportError(taskErr), relayInfo)
		}

		willRetry := decision.Action == "retry"
		diagnostics.attemptFailed(retryParam.GetRetry()+1, channel, taskErr, willRetry)
		if !willRetry {
			break
		}
	}

	useChannel := c.GetStringSlice("use_channel")
	if len(useChannel) > 1 {
		retryLogStr := common.LogText("retry: %s", strings.Trim(strings.Join(strings.Fields(fmt.Sprint(useChannel)), "->"), "[]"))
		logger.LogInfo(c, retryLogStr)
	}

	if taskErr != nil {
		diagnostics.failed(stage, "task_error", taskErr, false)
		return nil, taskErr
	}
	if result == nil {
		taskErr = service.TaskErrorWrapperLocal(errors.New("task submission returned no result"), "task_submit_failed", http.StatusInternalServerError)
		diagnostics.failed("submit", "missing_result", taskErr, false)
		return nil, taskErr
	}
	if requestErr := c.Request.Context().Err(); requestErr != nil {
		diagnostics.cancelled("before_reserve", retryParam.GetRetry()+1)
		return nil, service.TaskErrorWrapperLocal(requestErr, "request_cancelled", http.StatusRequestTimeout)
	}

	// Reserve any submit-time upward billing adjustment before persistence.
	// This keeps insertion failures fully refundable while ensuring settlement
	// after the barrier normally has a zero positive delta. A relayed event
	// stream is billed even when this reserve fails: settlement then charges
	// past the available quota, as it does for any usage above its reservation.
	if relayInfo.Billing != nil {
		stage = "reserve"
		diagnostics.reserve("reserve_start", result.Quota)
		if reserveErr := relayInfo.Billing.Reserve(result.Quota); reserveErr != nil {
			common.SysError(common.LogText("reserve adjusted task billing error: %s", reserveErr.Error()))
			if !c.Writer.Written() {
				taskErr = service.TaskErrorWrapperLocal(errors.New("insufficient quota for adjusted task cost"), string(types.ErrorCodeInsufficientUserQuota), http.StatusForbidden)
				diagnostics.failed("reserve", "insufficient_quota", taskErr, false)
				return nil, taskErr
			}
		} else {
			diagnostics.reserve("reserve_complete", result.Quota)
		}
	}
	if requestErr := c.Request.Context().Err(); requestErr != nil {
		diagnostics.cancelled("before_insert", retryParam.GetRetry()+1)
		return nil, service.TaskErrorWrapperLocal(requestErr, "request_cancelled", http.StatusRequestTimeout)
	}

	stage = "insert"
	task := model.InitTask(result.Platform, relayInfo)
	task.PrivateData.Execution = service.TaskExecutionSnapshotFromContext(c)
	task.PrivateData.UpstreamTaskID = result.UpstreamTaskID
	task.PrivateData.BillingSource = relayInfo.BillingSource
	task.PrivateData.SubscriptionId = relayInfo.SubscriptionId
	task.PrivateData.TokenId = relayInfo.TokenId
	task.PrivateData.NodeName = common.NodeName
	task.PrivateData.BillingContext = &model.TaskBillingContext{
		ModelPrice:      relayInfo.PriceData.ModelPrice,
		GroupRatio:      relayInfo.PriceData.GroupRatioInfo.GroupRatio,
		ModelRatio:      relayInfo.PriceData.ModelRatio,
		OtherRatios:     relayInfo.PriceData.OtherRatios(),
		OriginModelName: relayInfo.OriginModelName,
		PerCallBilling:  common.StringsContains(constant.TaskPricePatches, relayInfo.OriginModelName) || relayInfo.PriceData.UsePrice,
		TieredSnapshot:  relayInfo.TieredBillingSnapshot,
	}
	task.Quota = result.Quota
	task.Data = result.TaskData
	if len(result.PluginState) > 0 {
		task.PrivateData.PluginState = result.PluginState
	}
	// A request plugin instance that may report the task gets it once, at
	// its final state.
	task.PrivateData.RequestPlugins = requestplugin.TaskReport(c, relayInfo)
	task.Action = relayInfo.Action
	if immediate := result.Immediate; immediate != nil {
		task.Status = model.TaskStatus(immediate.Status)
		task.Progress = immediate.Progress
		if immediate.Status == model.TaskStatusSuccess || immediate.Status == model.TaskStatusFailure {
			task.FinishTime = time.Now().Unix()
		}
		if immediate.Status == model.TaskStatusFailure {
			task.FailReason = immediate.Reason
		}
		if immediate.Url != "" {
			task.PrivateData.ResultURL = immediate.Url
		} else if immediate.Status == model.TaskStatusSuccess {
			task.PrivateData.ResultURL = taskcommon.BuildProxyURL(task.TaskID)
		}
	}
	// The presenter reads the in-memory snapshot. Asynchronous tasks also
	// need it in storage for polling and retrieval.
	var insertOmits []string
	immediateTerminal := result.Immediate != nil && (result.Immediate.Status == model.TaskStatusSuccess || result.Immediate.Status == model.TaskStatusFailure)
	if pluginruntime.DiscardsImmediateResult(c) {
		if immediateTerminal {
			task.PrivateData.ResultDiscarded = true
			insertOmits = append(insertOmits, "data")
		} else if pinned, ok := common.GetContextKeyType[pluginruntime.PinnedRoute](c, pluginruntime.ContextKeyPinnedRoute); ok {
			logger.LogWarn(c, common.LogText("task plugin route %s %s declares retainResult: false but returned an asynchronous result; retaining task %s", pinned.Route.Method, pinned.Route.Path, task.TaskID))
		}
	}
	diagnostics.insertStart(task)
	if insertErr := task.InsertWithContext(c.Request.Context(), insertOmits...); insertErr != nil {
		common.SysError(common.LogText("insert task error: %s", insertErr.Error()))
		taskErr = service.TaskErrorWrapperLocal(errors.New("failed to persist task"), "task_insert_failed", http.StatusInternalServerError)
		diagnostics.failed("insert", "database_error", taskErr, false)
		// The client of a relayed event stream already holds the vendor's
		// work, so it is settled and logged without a task row.
		if c.Writer.Written() {
			if settleErr := service.SettleBilling(c, relayInfo, result.Quota); settleErr != nil {
				common.SysError(common.LogText("settle task billing error: %s", settleErr.Error()))
				return nil, taskErr
			}
			service.LogTaskConsumption(c, relayInfo, task)
		}
		return nil, taskErr
	}
	durable = true
	requestplugin.TaskCreated(c)
	if immediateTerminal {
		// Reported once settled, whatever the settlement did.
		defer requestplugin.ReportTask(task)
	}
	stage = "settle"
	diagnostics.durable(task)
	diagnostics.settleStart(task, result.Quota)

	if settleErr := service.SettleBilling(c, relayInfo, result.Quota); settleErr != nil {
		common.SysError(common.LogText("settle task billing error: %s", settleErr.Error()))
		taskErr = service.TaskErrorWrapperLocal(errors.New("failed to settle task billing"), "task_billing_settlement_failed", http.StatusInternalServerError)
		diagnostics.failed("settle", "billing_error", taskErr, true)
		return nil, taskErr
	}
	perfmetrics.RecordImmediateTaskResult(relayInfo, result.Immediate)
	if task.Status != model.TaskStatusFailure {
		service.MarkRequestPolicySuccess(c, nil)
	} else {
		policy.AddEvent(service.PolicyEvent{Decision: service.PolicyDecision{Action: "stop", Reason: "task_failed", Source: "upstream"}})
	}
	service.LogTaskConsumption(c, relayInfo, task)
	diagnostics.complete(task, result.Quota)

	return &taskSubmissionOutcome{Result: result, Task: task, RelayInfo: relayInfo}, nil
}

func presentTaskSubmission(c *gin.Context, outcome *taskSubmissionOutcome) {
	diagnostics := newTaskPluginSubmitDiagnostics(c)
	// A native route that relayed the vendor's event stream has answered.
	if c.Writer.Written() {
		diagnostics.present(outcome.Task, "native_stream")
		return
	}
	otherRatios := outcome.RelayInfo.PriceData.OtherRatios()
	if otherRatios == nil {
		otherRatios = map[string]float64{}
	}
	if ratiosJSON, err := common.Marshal(otherRatios); err == nil {
		c.Header("X-New-Api-Other-Ratios", string(ratiosJSON))
	}
	if pinnedValue, exists := c.Get(pluginruntime.ContextKeyPinnedRoute); exists {
		if pinned, ok := pinnedValue.(pluginruntime.PinnedRoute); ok && pinned.Plugin != nil && pinned.Route.Render != "" {
			view, err := service.BuildTaskPluginView(outcome.Task)
			requestValue, _ := c.Get(pluginruntime.ContextKeyRouteRequest)
			requestContext, _ := requestValue.(pluginruntime.RouteRequestContext)
			if err == nil {
				viewValue, valueErr := taskPluginProtocolJSONValue(view)
				if valueErr == nil {
					if body, callErr := pinned.Plugin.Engine.CallPath(c.Request.Context(), "native", []string{pinned.Route.Render}, requestContext.JSValue(), viewValue); callErr == nil {
						if replyErr := middleware.WriteNativeReply(c, http.StatusOK, body); replyErr == nil {
							diagnostics.present(outcome.Task, "native_presenter")
							return
						} else {
							logger.LogError(c, common.LogText("task plugin native submit presenter failed: %s", replyErr.Error()))
						}
					} else {
						logger.LogError(c, common.LogText("task plugin native submit presenter failed: %s", callErr.Error()))
					}
				} else {
					logger.LogError(c, common.LogText("encode task plugin native submit view failed: %s", valueErr.Error()))
				}
			} else {
				logger.LogError(c, common.LogText("build task plugin native submit view failed: %s", err.Error()))
			}
		}
	}
	if pinnedValue, exists := c.Get(pluginruntime.ContextKeyPinnedEndpoint); exists {
		if pinned, ok := pinnedValue.(pluginruntime.PinnedEndpoint); ok && pinned.Protocol == "openai_video" && pinned.Operation.Name == "create" {
			diagnostics.present(outcome.Task, "openai_video_create")
			c.JSON(http.StatusOK, outcome.Task.ToOpenAIVideo())
			return
		}
	}
	createdAt := outcome.Task.CreatedAt
	if createdAt == 0 {
		createdAt = outcome.Task.SubmitTime
	}
	diagnostics.present(outcome.Task, "host_fallback")
	c.JSON(http.StatusOK, map[string]any{
		"id":         outcome.Task.TaskID,
		"task_id":    outcome.Task.TaskID,
		"status":     "queued",
		"model":      outcome.RelayInfo.OriginModelName,
		"created_at": createdAt,
	})
}

func respondTaskSubmissionError(c *gin.Context, taskErr *taskdto.TaskError) {
	service.RecordRequestPolicyTermination(c, taskSubmissionAPIError(taskErr))
	newTaskPluginSubmitDiagnostics(c).presentError(taskErr)
	// The client of a relayed event stream already has the vendor's events,
	// including any error event; nothing can follow them.
	if c.Writer.Written() {
		return
	}
	if middleware.RespondTaskPluginError(c, taskErr) {
		return
	}
	respondTaskError(c, taskErr)
}

// respondTaskError 统一输出 Task 错误响应（含 429 限流提示改写）
func respondTaskError(c *gin.Context, taskErr *taskdto.TaskError) {
	if taskErr.StatusCode == http.StatusTooManyRequests {
		taskErr.Message = i18n.T(c, i18n.MsgRelayGroupUpstreamSaturated)
	}
	c.JSON(taskErr.StatusCode, taskErr)
}

// taskSubmissionAPIError adapts a task error for the shared relay error paths.
// TaskError.Error is nil for many local rejections, so fall back to the message.
func taskSubmissionAPIError(taskErr *taskdto.TaskError) *types.NewAPIError {
	err := taskErr.Error
	if err == nil {
		err = errors.New(taskErr.Message)
	}
	return types.NewOpenAIError(err, types.ErrorCodeBadResponseStatusCode, taskErr.StatusCode)
}

// decideTaskRetry is the single retry decision for task submissions. The
// reason is recorded in the request policy decision events of the log details.
func decideTaskRetry(c *gin.Context, taskErr *taskdto.TaskError, retryTimes int) service.PolicyDecision {
	stop := service.PolicyDecision{Action: "stop", Source: "system"}
	retry := service.PolicyDecision{Action: "retry", Reason: "retry_status_matched", Source: "system"}
	switch {
	case taskErr == nil:
		stop.Reason = "request_completed"
	case taskErr.NoRetry:
		stop.Reason = "task_accepted"
	case requestplugin.Stopped(taskErr):
		stop.Reason, stop.Source = "local_rejection", "plugin"
	case service.ShouldSkipRetryAfterChannelAffinityFailure(c):
		stop.Reason, stop.Source = "strict_session", "session_rule"
		if source := service.RequestPolicy(c).SessionModeSource; source != "" {
			stop.Source = source
		}
	case retryTimes <= 0:
		stop.Reason, stop.Source = "attempt_budget_exhausted", "global"
	case service.GetChannelConstraints(c).SuppressesRetry():
		stop.Reason, stop.Source = "pinned_channel", "channel_constraint"
	case taskErr.StatusCode == http.StatusTooManyRequests, taskErr.StatusCode == 307:
		return retry
	case taskErr.StatusCode/100 == 5:
		// 超时不重试
		if operation_setting.IsAlwaysSkipRetryStatusCode(taskErr.StatusCode) {
			stop.Reason = "system_retry_exclusion"
			break
		}
		return retry
	case taskErr.StatusCode == http.StatusBadRequest, taskErr.StatusCode == 408:
		// azure处理超时不重试
		stop.Reason = "status_not_retryable"
	case taskErr.LocalError:
		stop.Reason = "local_rejection"
	case taskErr.StatusCode/100 == 2:
		stop.Reason = "system_retry_exclusion"
	default:
		return retry
	}
	return stop
}
