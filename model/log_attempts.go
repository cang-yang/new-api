package model

import (
	"strings"

	"github.com/QuantumNous/new-api/common"
	"gorm.io/gorm"
)

// LogAttempt is a bounded, body-free projection. Do not embed Log, admin_info
// or the provider's message here: this also serves the self-service endpoint.
type LogAttempt struct {
	Result   string `json:"result"`
	Category string `json:"category,omitempty"`
	Code     string `json:"code,omitempty"`
	Status   int    `json:"status,omitempty"`
	Upstream int    `json:"upstream,omitempty"`
	Channel  int    `json:"channel,omitempty"`
	Duration int64  `json:"duration_ms,omitempty"`
	Reason   string `json:"reason,omitempty"`
	Rule     string `json:"rule,omitempty"`
	Wait     int64  `json:"wait_ms,omitempty"`
	Events   int    `json:"events,omitempty"`
	Number   int    `json:"number,omitempty"`
}

// Apply the search before choosing a representative and before pagination.
// Do not collapse rows with no request ID or independent accounting events.
// ClickHouse logs have no persistent row ID, so retain the original row layout.
func (f LogFilter) requestRows(tx *gorm.DB) *gorm.DB {
	if !f.GroupRequests || common.UsingLogDatabase(common.DatabaseTypeClickHouse) {
		return tx
	}
	heads := tx.Session(&gorm.Session{}).Model(&Log{}).Select("MAX(logs.id)").
		Group("logs.user_id, logs.token_id, logs.request_id, CASE WHEN logs.type IN (2,5) AND logs.request_id <> '' THEN 0 ELSE logs.id END")
	return LOG_DB.Model(&Log{}).Where("logs.id IN (?)", heads)
}

type relayKey struct {
	user, token int
	request     string
}

func attachLogAttempts(page []*Log, admin bool) error {
	keys := map[relayKey][]LogAttempt{}
	ids := make([]string, 0, len(page))
	for _, r := range page {
		if (r.Type == LogTypeError || r.Type == LogTypeConsume) && r.RequestId != "" {
			k := relayKey{r.UserId, r.TokenId, r.RequestId}
			keys[k] = nil
			ids = append(ids, r.RequestId)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	var rows []Log
	q := LOG_DB.Model(&Log{}).Select("user_id, token_id, request_id, type, channel_id, other, content").
		Where("request_id IN ? AND type IN ?", ids, []int{LogTypeError, LogTypeConsume})
	if !admin {
		q = q.Where("user_id = ?", page[0].UserId)
	}
	if common.UsingLogDatabase(common.DatabaseTypeClickHouse) {
		q = q.Order("created_at asc")
	} else {
		q = q.Order("id asc")
	}
	if err := q.Find(&rows).Error; err != nil {
		return err
	}
	for _, r := range rows {
		k := relayKey{r.UserId, r.TokenId, r.RequestId}
		steps, ok := keys[k]
		if !ok {
			continue
		}
		keys[k] = r.appendAttempts(steps, admin)
	}
	for _, r := range page {
		if r.Type == LogTypeError || r.Type == LogTypeConsume {
			r.Attempts = keys[relayKey{r.UserId, r.TokenId, r.RequestId}]
		}
	}
	return nil
}

type logDecision struct {
	Attempt  int    `json:"attempt"`
	Elapsed  int64  `json:"elapsed_ms"`
	Channel  int    `json:"channel_id"`
	Code     string `json:"error_code"`
	Status   int    `json:"status"`
	Decision struct {
		Action string `json:"action"`
		Reason string `json:"reason"`
		Rule   string `json:"rule"`
		Wait   int64  `json:"wait_ms"`
	} `json:"decision"`
}

func (r Log) appendAttempts(steps []LogAttempt, admin bool) []LogAttempt {
	var data struct {
		Status   int    `json:"status_code"`
		Code     string `json:"error_code"`
		Category string `json:"error_category"`
		Stream   struct {
			Outcome string `json:"outcome"`
			Events  int    `json:"received_event_count"`
		} `json:"stream_status"`
		Admin struct {
			Policy   []logDecision `json:"request_policy"`
			Upstream int           `json:"upstream_status"`
		} `json:"admin_info"`
	}
	_ = common.UnmarshalJsonStr(r.Other, &data)
	out := LogAttempt{Result: "success", Status: data.Status, Code: data.Code, Events: data.Stream.Events}
	if admin {
		out.Channel = r.ChannelId
		out.Upstream = data.Admin.Upstream
	}
	events := data.Admin.Policy
	var action, reason string
	if len(events) > 0 {
		last := events[len(events)-1]
		action, reason = last.Decision.Action, last.Decision.Reason
		out.Number = last.Attempt
		// A success can be the only persisted row when error logging is off.
		// Recover only failures evidenced by the recorded policy, never by
		// manufacturing rows from the retry budget or a target channel.
		if out.Number > len(steps)+1 {
			var start logDecision
			for _, e := range events {
				if e.Decision.Action == "attempt" {
					start = e
					continue
				}
				if e.Attempt <= len(steps) || e.Attempt >= out.Number || e.Decision.Action != "retry" {
					continue
				}
				prev := LogAttempt{Number: e.Attempt, Result: "failed", Category: ClassifyRelayFailure(e.Code, e.Status, "", ""), Status: e.Status}
				if start.Attempt == e.Attempt {
					prev.Duration = max(0, e.Elapsed-start.Elapsed)
				}
				if admin {
					prev.Code, prev.Channel, prev.Rule, prev.Reason, prev.Wait = e.Code, e.Channel, e.Decision.Rule, e.Decision.Reason, e.Decision.Wait
				}
				steps = append(steps, prev)
			}
		}
		if admin {
			out.Reason = reason
			out.Rule = last.Decision.Rule
			out.Wait = last.Decision.Wait
		}
		for _, e := range events {
			if e.Attempt == last.Attempt && e.Decision.Action == "attempt" {
				out.Duration = max(0, last.Elapsed-e.Elapsed)
				break
			}
		}
	}
	if r.Type == LogTypeError || reason == "stream_not_successful" || data.Stream.Outcome != "" && data.Stream.Outcome != "complete" {
		out.Result = "failed"
		out.Category = data.Category
		if out.Category == "" {
			out.Category = ClassifyRelayFailure(data.Code, data.Status, data.Stream.Outcome, r.Content)
		}
		if action == "retry" && lastStatusMatches(events, data.Status, data.Code) {
			out.Result = "scheduled"
		}
		if reason == "client_canceled" || out.Category == "client_disconnected" {
			out.Result = "disconnected"
			out.Category = "client_disconnected"
		}
		if reason == "no_eligible_backup" {
			out.Category = "routing"
		}
	}
	if n := len(steps); n > 0 {
		prev := &steps[n-1]
		if out.Number > 0 && prev.Number == out.Number {
			// No new attempt began. Preserve the original provider error when
			// the retry ended before dispatch (e.g. no eligible backup).
			if prev.Result == "scheduled" && reason == "no_eligible_backup" {
				prev.Result, prev.Reason = "failed", out.Reason
			} else if out.Result == "disconnected" || (prev.Result != "disconnected" && out.Result == "failed") || prev.Result == "success" {
				// Accounting for this same attempt is not a new dispatch and
				// cannot establish recovery after a failure or disconnect.
				*prev = out
			}
			return steps
		}
		if prev.Result == "scheduled" {
			prev.Result = "failed"
		}
	}
	return append(steps, out)
}

func lastStatusMatches(events []logDecision, status int, code string) bool {
	last := events[len(events)-1]
	return (last.Status == 0 || last.Status == status) && (last.Code == "" || last.Code == code)
}

// Status is the gateway's diagnostic status, not necessarily the HTTP
// status observed by either peer. Use structured causes before generic codes.
func ClassifyRelayFailure(code string, status int, outcome, detail string) string {
	text := strings.ToLower(detail)
	code = strings.ToLower(code)
	switch {
	case outcome == "client_gone" || status == 499 || strings.Contains(text, "outcome client_gone"):
		return "client_disconnected"
	case outcome == "timeout" || strings.Contains(text, "outcome timeout"):
		return "stream_timeout"
	case outcome == "parse_error" || strings.Contains(text, "outcome parse_error"):
		return "invalid_response"
	case outcome == "empty" || code == "empty_response" || strings.Contains(text, "outcome empty"):
		return "empty_response"
	case code == "local_intercept_input_too_large" || code == "context_length_exceeded" || status == 413:
		return "input_limit"
	case code == "content_rule_matched" || code == "content_check_unavailable" || code == "response_rejected":
		return "response_rule"
	case code == "missing_required_tool_call" || strings.Contains(text, "did not return required tool call") || strings.Contains(text, "tool call constraint") || strings.Contains(text, "单次工具调用约束"):
		return "tool_call"
	case code == "prompt_blocked" || code == "sensitive_words_detected" || code == "moderation_blocked" || code == "safety" || code == "content_filter" || code == "content_policy_violation" || strings.Contains(text, "ended generation for content policy"):
		return "safety"
	case code == "insufficient_user_quota" || code == "insufficient_quota" || code == "pre_consume_token_quota_failed" || status == 402:
		return "quota"
	case code == "request_plugin_failed" || strings.Contains(text, "preset script") || strings.Contains(text, "reply source must"):
		return "adaptation"
	case code == "get_channel_failed" || code == "channel:no_available_key" || strings.Contains(text, "no eligible backup channel"):
		return "routing"
	case code == "channel:response_time_exceeded" || status == 408 || status == 504 || strings.Contains(text, "context deadline exceeded") || strings.Contains(text, "i/o timeout"):
		return "timeout"
	case strings.HasPrefix(code, "channel:") || code == "model_price_error" || code == "invalid_api_type":
		return "channel_config"
	case code == "do_request_failed" || strings.Contains(text, "connection reset by peer") || strings.Contains(text, "connection refused"):
		return "transport"
	case code == "access_denied" || status == 401 || status == 403:
		return "access"
	case code == "rate_limit_exceeded" || status == 429:
		return "rate_limit"
	case code == "model_not_found" || status == 404:
		return "not_found"
	case code == "invalid_prompt" || code == "invalid_request" || code == "bad_request_body" || code == "read_request_body_failed" || code == "convert_request_failed" || code == "request_rejected" || status == 400 || status == 422:
		return "invalid_input"
	case outcome == "incomplete" || strings.Contains(text, "outcome incomplete"):
		return "incomplete_stream"
	case code == "bad_response_body" || code == "read_response_body_failed" || code == "bad_response":
		return "invalid_response"
	case code == "query_data_error" || code == "update_data_error" || code == "reply_processing_busy" || code == "json_marshal_failed" || code == "count_token_failed" || code == "gen_relay_info_failed":
		return "gateway"
	case outcome == "upstream_failed" || code == "bad_response_status_code" || code == "aws_invoke_error" || code == "upstream_error":
		return "upstream"
	case status >= 500 && status <= 599:
		return "service_error"
	default:
		return "unknown"
	}
}
