package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/model"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/setting/operation_setting"

	"github.com/bytedance/gopkg/util/gopool"
	"github.com/gin-gonic/gin"
)

// DecideRelayRetry is the single retry decision for relay attempts. The reason
// is recorded in the request policy decision events of the log details.
func DecideRelayRetry(c *gin.Context, err *types.NewAPIError, retryTimes int) PolicyDecision {
	if err == nil {
		return PolicyDecision{Action: "stop", Reason: "request_completed", Source: "system"}
	}
	// Retrying after bytes reached the client would concatenate responses from
	// different channels and corrupt the downstream protocol stream.
	if c != nil && c.Writer != nil && c.Writer.Written() {
		return PolicyDecision{Action: "stop", Reason: "downstream_started", Source: "system"}
	}
	if ShouldSkipRetryAfterChannelAffinityFailure(c) {
		source := RequestPolicy(c).SessionModeSource
		if source == "" {
			source = "session_rule"
		}
		return PolicyDecision{Action: "stop", Reason: "strict_session", Source: source}
	}
	if GetChannelConstraints(c).SuppressesRetry() {
		return PolicyDecision{Action: "stop", Reason: "pinned_channel", Source: "channel_constraint"}
	}
	if types.IsChannelError(err) {
		return PolicyDecision{Action: "retry", Reason: "channel_error", Source: "system"}
	}
	if types.IsSkipRetryError(err) {
		return PolicyDecision{Action: "stop", Reason: "non_retryable_error", Source: "system"}
	}
	if retryTimes <= 0 {
		return PolicyDecision{Action: "stop", Reason: "attempt_budget_exhausted", Source: "global"}
	}
	if err.GetErrorCode() == ContentMatch {
		if _, pinned, _ := GetChannelConstraints(c).ResolvedPin(); pinned {
			return PolicyDecision{Action: "stop", Reason: "pinned_channel", Source: "channel_constraint"}
		}
		if c.Request.Context().Err() != nil {
			return PolicyDecision{Action: "stop", Reason: "client_canceled", Source: "system"}
		}
		return PolicyDecision{Action: "retry", Reason: "content_rule_matched", Source: "content"}
	}
	code := err.StatusCode
	if code >= 200 && code < 300 {
		return PolicyDecision{Action: "stop", Reason: "system_retry_exclusion", Source: "system"}
	}
	if code < 100 || code > 599 {
		return PolicyDecision{Action: "retry", Reason: "unrecognized_status", Source: "system"}
	}
	if operation_setting.IsAlwaysSkipRetryCode(err.GetErrorCode()) || operation_setting.IsAlwaysSkipRetryStatusCode(code) {
		return PolicyDecision{Action: "stop", Reason: "system_retry_exclusion", Source: "system"}
	}
	if operation_setting.ShouldRetryByStatusCode(code) {
		return PolicyDecision{Action: "retry", Reason: "retry_status_matched", Source: "global"}
	}
	return PolicyDecision{Action: "stop", Reason: "status_not_retryable", Source: "global"}
}

func ShouldRetryRelayError(c *gin.Context, openaiErr *types.NewAPIError, retryTimes int) bool {
	return DecideRelayRetry(c, openaiErr, retryTimes).Action == "retry"
}

func ProcessChannelError(c *gin.Context, channelError types.ChannelError, err *types.NewAPIError, relayInfo *relaycommon.RelayInfo) {
	if err == nil {
		return
	}
	if AuditReplayChannel(c) != 0 || errors.Is(err, relaycommon.ErrStreamDeadline) {
		RecordRelayErrorLog(c, channelError.ChannelId, err, relayInfo)
		return
	}
	upstreamURLs := common.UpstreamAddresses(c)
	logger.LogError(c, common.LogText("channel error (channel #%d, status code: %d): %s", channelError.ChannelId, err.StatusCode, common.LocalLogPreview(err.MaskSensitiveErrorWithStatusCode(upstreamURLs...))))
	clientGone := isClientGoneChannelError(c, err)
	if !clientGone && ShouldDisableChannel(err) && channelError.AutoBan {
		reason := err.MaskSensitiveErrorWithStatusCode(upstreamURLs...)
		gopool.Go(func() {
			DisableChannel(channelError, reason)
		})
	}
	recordRelayError(c, channelError, err, relayInfo, !clientGone)
}

const recordedRelayErrorKey = "recorded_relay_error"

// RecordRelayErrorLog records an error without penalizing an upstream channel.
// channelId is zero when the request did not reach a channel.
func RecordRelayErrorLog(c *gin.Context, channelId int, err *types.NewAPIError, relayInfo *relaycommon.RelayInfo) {
	if c == nil || err == nil {
		return
	}
	if recorded, exists := c.Get(recordedRelayErrorKey); exists && recorded == err {
		return
	}
	recordRelayError(c, types.ChannelError{ChannelId: channelId}, err, relayInfo, false)
}

// RecordRelayFailure covers terminal local failures as well as channel errors.
// A local preprocessing failure must not disable or penalize an upstream.
func RecordRelayFailure(c *gin.Context, err *types.NewAPIError, info *relaycommon.RelayInfo) {
	if c != nil {
		RecordRelayErrorLog(c, common.GetContextKeyInt(c, constant.ContextKeyChannelId), err, info)
	}
}

func RelayFailureCategory(err *types.NewAPIError, info *relaycommon.RelayInfo) string {
	if isClientGoneChannelError(nil, err) {
		return "client_disconnected"
	}
	outcome := ""
	if info != nil && info.StreamStatus != nil {
		outcome = string(info.StreamStatus.Outcome(info.ReceivedResponseCount))
	}
	return model.ClassifyRelayFailure(string(err.GetErrorCode()), err.StatusCode, outcome, err.Error())
}

func recordRelayError(c *gin.Context, channelError types.ChannelError, err *types.NewAPIError, relayInfo *relaycommon.RelayInfo, aggregate bool) {
	upstreamURLs := common.UpstreamAddresses(c)

	if types.IsRecordErrorLog(err) {
		userId := c.GetInt("id")
		tokenName := c.GetString("token_name")
		modelName := c.GetString("original_model")
		tokenId := c.GetInt("token_id")
		userGroup := c.GetString("group")
		other := model.NewLogOther()
		if failure, ok := c.Get("preparation_failure"); ok {
			other.SetAdmin("preparation_failure", failure)
		}
		if workflow, ok := c.Get("draft_review_diagnostic"); ok {
			other.SetAdmin("draft_review", workflow)
		}
		if c.Request != nil && c.Request.URL != nil {
			other.SetPublic("request_path", c.Request.URL.Path)
		}
		other.SetPublic("error_type", err.GetErrorType())
		other.SetPublic("error_code", err.GetErrorCode())
		if rejection, ok := c.Get("input_token_rejection"); ok && err.GetErrorCode() == "LOCAL_INTERCEPT_INPUT_TOO_LARGE" {
			other.SetPublic("input_token_rejection", rejection)
		}
		other.SetPublic("status_code", err.StatusCode)
		other.SetPublic("error_category", RelayFailureCategory(err, relayInfo))
		if relayInfo != nil && relayInfo.StreamStatus != nil {
			ss := relayInfo.StreamStatus
			other.SetPublic("stream_status", map[string]any{"status": "error", "outcome": ss.Outcome(relayInfo.ReceivedResponseCount), "end_reason": ss.EndReason, "received_event_count": relayInfo.ReceivedResponseCount})
		}
		other.SetPublic("channel_id", channelError.ChannelId)
		other.SetPublic("channel_name", c.GetString("channel_name"))
		other.SetPublic("channel_type", c.GetInt("channel_type"))
		if stage := common.GetContextKeyString(c, constant.ContextKeyChannelTestStage); stage != "" {
			other.SetPublic("channel_test_stage", stage)
		}

		requestPath := ""
		if c.Request != nil && c.Request.URL != nil {
			requestPath = c.Request.URL.Path
		}
		signature := channelErrorSignature{
			RequestPath: requestPath,
			ErrorType:   string(err.GetErrorType()),
			ErrorCode:   string(err.GetErrorCode()),
			StatusCode:  err.StatusCode,
			ChannelType: c.GetInt("channel_type"),
			Model:       modelName,
			IsStream:    common.GetContextKeyBool(c, constant.ContextKeyIsStream),
		}
		fingerprint := fingerprintChannelError(signature)
		other.SetPublic("error_fingerprint", fingerprint)
		other.SetPublic("error_signature", signature)
		if aggregate && shouldAggregateChannelError(err) {
			incident, incidentErr := model.UpsertErrorIncident(model.ErrorIncidentOccurrence{
				Fingerprint: fingerprint,
				RequestId:   c.GetString(common.RequestIdKey),
				StatusCode:  err.StatusCode,
				ErrorType:   string(err.GetErrorType()),
				ErrorCode:   string(err.GetErrorCode()),
				ChannelType: c.GetInt("channel_type"),
				Model:       modelName,
				Path:        requestPath,
			})
			if incidentErr != nil {
				logger.LogError(c, "failed to aggregate channel error incident: "+incidentErr.Error())
			} else {
				other.SetPublic("error_incident_count", incident.Count)
			}
		}
		// An audited failure needs a discoverable row in the log list, even
		// when general error logging is off. Otherwise its saved client error
		// and original request exist only behind an unlisted request ID.
		if !constant.ErrorLogEnabled && !constant.BodyAuditEnabled {
			return
		}
		AppendRelayLogAdminInfo(c, relayInfo, other)
		appendRequestPluginRecord(relayInfo, other)
		AppendResponseModelLogInfo(relayInfo, other)
		AppendTaskPluginContextAuditInfo(c, other)
		if detail := PresetScriptFailureDetails(err); detail != nil {
			other.SetAdmin("preset_script_failure", detail)
		}
		startTime := common.GetContextKeyTime(c, constant.ContextKeyRequestStartTime)
		if startTime.IsZero() {
			startTime = time.Now()
		}
		useTimeSeconds := int(time.Since(startTime).Seconds())
		model.RecordErrorLog(c, userId, channelError.ChannelId, modelName, tokenName, err.MaskSensitiveErrorWithStatusCode(upstreamURLs...), tokenId, useTimeSeconds, common.GetContextKeyBool(c, constant.ContextKeyIsStream), userGroup, other)
		c.Set(recordedRelayErrorKey, err)
	}
}

type channelErrorSignature struct {
	RequestPath string `json:"request_path,omitempty"`
	ErrorType   string `json:"error_type,omitempty"`
	ErrorCode   string `json:"error_code,omitempty"`
	StatusCode  int    `json:"status_code"`
	ChannelType int    `json:"channel_type"`
	Model       string `json:"model,omitempty"`
	IsStream    bool   `json:"is_stream"`
}

func fingerprintChannelError(signature channelErrorSignature) string {
	payload, _ := common.Marshal(signature)
	sum := sha256.Sum256(payload)
	return "cef1_" + hex.EncodeToString(sum[:12])
}

func isClientGoneChannelError(c *gin.Context, err *types.NewAPIError) bool {
	if err != nil && (errors.Is(err, context.Canceled) || strings.Contains(strings.ToLower(err.Error()), "client_gone")) {
		return true
	}
	return c != nil && c.Request != nil && errors.Is(c.Request.Context().Err(), context.Canceled)
}

func shouldAggregateChannelError(err *types.NewAPIError) bool {
	if err == nil || errors.Is(err, context.Canceled) || strings.Contains(strings.ToLower(err.Error()), "client_gone") {
		return false
	}
	if types.IsChannelError(err) || err.StatusCode == 429 || err.StatusCode >= 500 {
		return true
	}
	if err.StatusCode >= 400 && err.StatusCode < 500 {
		return false
	}
	switch err.GetErrorCode() {
	case types.ErrorCodeEmptyResponse, types.ErrorCodeBadResponse,
		types.ErrorCodeBadResponseBody, types.ErrorCodeReadResponseBodyFailed:
		return true
	default:
		return false
	}
}
