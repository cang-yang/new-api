package service

import (
	"bytes"
	"fmt"
	"net/http"
	"strings"

	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/tidwall/gjson"
)

// Classify only provider error objects. Assistant text (including quoted
// errors and tool arguments) is never input to this decision.
func classifyEnvelope(e types.OpenAIError) (string, int, bool) {
	code := strings.ToLower(fmt.Sprint(e.Code))
	kind := strings.ToLower(e.Type)
	msg := strings.ToLower(e.Message)
	switch {
	case code == "invalid_api_key" || kind == "authentication_error" || code == "401":
		return "upstream_auth", http.StatusUnauthorized, false
	case kind == "permission_error" || code == "permission_denied" || code == "403":
		return "upstream_auth", http.StatusForbidden, false
	case strings.Contains(code, "content_filter") || strings.Contains(kind, "content_filter") ||
		strings.Contains(code, "content_policy") || strings.Contains(kind, "content_policy") ||
		strings.Contains(msg, "content policy") || strings.Contains(msg, "prohibited_content") ||
		code == "prohibited_content" || code == "safety" || kind == "safety":
		return "upstream_policy", http.StatusForbidden, false
	case code == "insufficient_quota" || kind == "insufficient_quota":
		return "upstream_quota", http.StatusTooManyRequests, false
	case kind == "invalid_request_error" || code == "invalid_request" || code == "400":
		return "upstream_request", http.StatusBadRequest, false
	case strings.Contains(msg, "violated single tool call constraint") || code == "multiple_tool_calls":
		return "upstream_tool_limit", http.StatusBadGateway, true
	case strings.Contains(msg, "did not return required tool call") || code == "missing_required_tool_call":
		return "upstream_tool_missing", http.StatusBadGateway, true
	case code == "rate_limit_exceeded" || kind == "rate_limit_error" || code == "429":
		return "upstream_rate_limit", http.StatusTooManyRequests, true
	case kind == "server_error" || kind == "overloaded_error" || code == "server_error" || code == "502" || code == "503" || code == "504":
		return "upstream_unavailable", http.StatusBadGateway, true
	default:
		return "upstream_error", http.StatusBadGateway, false
	}
}

// A provider can commit 200 for a keepalive before it knows the outcome.
// Never mutate resp.StatusCode: audit must retain the actual transport status.
func OpenAIEnvelopeError(e *types.OpenAIError, status int) *types.NewAPIError {
	if e == nil || e.Type == "" && e.Message == "" && e.Code == nil {
		return nil
	}
	if status >= 200 && status < 300 {
		_, mapped, retry := classifyEnvelope(*e)
		if !retry {
			return types.WithOpenAIError(*e, mapped, types.ErrOptionWithSkipRetry())
		}
		status = mapped
	}
	return types.WithOpenAIError(*e, status)
}

func UpstreamFailureReason(err *types.NewAPIError) string {
	if e, ok := err.RelayError.(types.OpenAIError); ok {
		reason, _, _ := classifyEnvelope(e)
		return reason
	}
	return "relay_error"
}

func ChatErrorFrame(data []byte) *types.OpenAIError {
	if !bytes.Contains(data, []byte(`"error"`)) {
		return nil
	}
	field := gjson.GetBytes(data, "error")
	if !field.Exists() || field.Type == gjson.Null || !gjson.ValidBytes(data) {
		return nil
	}
	return dto.GetOpenAIError(field.Value())
}

// AuditHasUpstreamError checks only protocol envelopes, not answer text.
func AuditHasUpstreamError(body []byte) bool {
	body = bytes.TrimSpace(body)
	if len(body) == 0 || !bytes.Contains(body, []byte(`"error"`)) {
		return false
	}
	if body[0] == '{' {
		return OpenAIEnvelopeError(ChatErrorFrame(body), http.StatusOK) != nil
	}
	for line := range bytes.Lines(body) {
		if data, ok := bytes.CutPrefix(bytes.TrimSpace(line), []byte("data:")); ok && OpenAIEnvelopeError(ChatErrorFrame(data), http.StatusOK) != nil {
			return true
		}
	}
	return false
}
