package controller

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func replayChannelRevision(channel *model.Channel) string {
	value, _ := common.Marshal([]any{channel.Id, channel.Status, channel.Type, channel.GetBaseURL(), channel.Models, channel.Group, channel.ModelMapping, channel.OtherSettings, channel.Other, channel.Setting, channel.ParamOverride, channel.HeaderOverride})
	return confirmationDigest(string(value))
}

// Capture completeness and protocol success are independent: an error frame
// followed by [DONE] is complete evidence, but must stop a paid series.
func replayOutcome(status int, media string, body []byte, truncated bool, readErr error) (bool, string) {
	switch {
	case readErr != nil:
		return false, "Replay response could not be read completely"
	case truncated:
		return false, "Replay response was truncated during capture"
	case len(bytes.TrimSpace(body)) == 0:
		return false, "Replay returned an empty response"
	}
	complete := replayStreamTerminal(media, body)
	switch {
	case status < 200 || status >= 300:
		return complete, "Replay returned an HTTP error"
	case service.AuditHasUpstreamError(body):
		return complete, "The response contained an error despite HTTP success"
	case !complete:
		return false, "Stream closed without a recognized final event"
	default:
		return true, ""
	}
}

func replayStreamTerminal(media string, body []byte) bool {
	if !strings.Contains(strings.ToLower(media), "text/event-stream") {
		return true
	}
	for line := range bytes.Lines(body) {
		data, ok := bytes.CutPrefix(bytes.TrimSpace(line), []byte("data:"))
		if !ok {
			continue
		}
		data = bytes.TrimSpace(data)
		if bytes.Equal(data, []byte("[DONE]")) {
			return true
		}
		var event struct {
			Type       string `json:"type"`
			Candidates []struct {
				FinishReason string `json:"finishReason"`
			} `json:"candidates"`
		}
		if common.Unmarshal(data, &event) == nil {
			if event.Type == "message_stop" || event.Type == "response.completed" {
				return true
			}
			for _, c := range event.Candidates {
				if c.FinishReason != "" {
					return true
				}
			}
		}
	}
	return false
}

func pinnedReplayAttempt(traceID, attemptID int64, route string) (*model.AuditAttempt, string) {
	// Only routes known to traverse TokenAuth -> Distribute -> Relay.
	if route != "/v1/chat/completions" && route != "/v1/messages" && route != "/v1/completions" {
		return nil, "This endpoint supports live routing only"
	}
	attempt, err := model.GetAuditAttemptById(attemptID)
	if err != nil || attempt.TraceId != traceID || attempt.ChannelId <= 0 {
		return nil, "Select a recorded channel attempt first"
	}
	return attempt, ""
}

func replayAllowsSeries(route string, body []byte) bool {
	if route != "/v1/chat/completions" && route != "/v1/messages" && route != "/v1/completions" {
		return false
	}
	// Positive allowlist: opaque provider extensions and hosted tools are
	// intentionally single-run only. Do not inspect free-form prompt text.
	var fields map[string]any
	if common.Unmarshal(body, &fields) != nil || fields == nil {
		return false
	}
	for key := range fields {
		switch key {
		case "model", "messages", "system", "prompt", "stream", "stream_options", "temperature", "top_p", "top_k", "max_tokens", "max_completion_tokens", "seed", "stop", "stop_sequences", "frequency_penalty", "presence_penalty", "response_format", "thinking", "reasoning_effort", "tool_choice", "parallel_tool_calls":
		case "tools":
			tools, ok := fields[key].([]any)
			if !ok {
				return false
			}
			for _, tool := range tools {
				obj, ok := tool.(map[string]any)
				if !ok || obj["type"] != "function" {
					return false
				}
			}
		default:
			return false
		}
	}
	return true
}

// Serve the normal gateway route with the original token. Unlike an HTTP
// header, the private context restriction cannot be supplied by an API client.
type auditDiagnosticWriter struct {
	header http.Header
	status int
	body   bytes.Buffer
	done   chan bool
}

func (w *auditDiagnosticWriter) Header() http.Header { return w.header }
func (w *auditDiagnosticWriter) WriteHeader(status int) {
	if w.status == 0 {
		w.status = status
	}
}
func (w *auditDiagnosticWriter) Flush()                   { w.WriteHeader(http.StatusOK) }
func (w *auditDiagnosticWriter) CloseNotify() <-chan bool { return w.done }
func (w *auditDiagnosticWriter) Write(p []byte) (int, error) {
	w.WriteHeader(http.StatusOK)
	room := int(auditReplayResponseLimit) + 1 - w.body.Len()
	if len(p) > room {
		n, _ := w.body.Write(p[:room])
		return n, io.ErrShortWrite
	}
	return w.body.Write(p)
}
func dispatchPinnedAuditReplay(handler http.Handler, request *http.Request, id int) *http.Response {
	request = service.WithAuditReplayChannel(request, id)
	// ServeHTTP receives an origin-form server request, not the absolute URL
	// used by an outbound HTTP client. Adaptors append URL.String() to their
	// own base; leaving the loopback origin here builds "https://Ahttp://B/...".
	serverURL := *request.URL
	serverURL.Scheme, serverURL.Host = "", ""
	request.URL = &serverURL
	request.RemoteAddr = "127.0.0.1:0"
	request.RequestURI = request.URL.RequestURI()
	w := &auditDiagnosticWriter{header: make(http.Header), done: make(chan bool)}
	cancelNotify := context.AfterFunc(request.Context(), func() { close(w.done) })
	defer cancelNotify()
	handler.ServeHTTP(w, request)
	w.Flush()
	return &http.Response{StatusCode: w.status, Header: w.header, Body: io.NopCloser(&w.body)}
}

// History contains execution receipts, not prepared confirmations or stored credentials.
func AuditReplayHistory(c *gin.Context) {
	trace, err := model.GetAuditTraceByRequestId(c.Param("request_id"))
	if errors.Is(err, gorm.ErrRecordNotFound) && c.Query("run") == "" {
		common.ApiSuccess(c, gin.H{"runs": []model.AuditReplayGrant{}})
		return
	}
	if err != nil {
		common.ApiError(c, err)
		return
	}
	query := model.DB.Model(&model.AuditReplayGrant{}).Where("trace_id = ? AND state <> ?", trace.Id, "prepared")
	if raw := c.Query("run"); raw != "" {
		id, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || id <= 0 {
			common.ApiErrorMsg(c, "Invalid replay ID")
			return
		}
		var grant model.AuditReplayGrant
		if err := query.Where("id = ?", id).First(&grant).Error; errors.Is(err, gorm.ErrRecordNotFound) {
			common.ApiErrorMsg(c, "No execution receipt yet. Refresh history before sending again.")
			return
		} else if err != nil {
			common.ApiError(c, err)
			return
		}
		common.ApiSuccess(c, auditReplayResult(&grant, false))
		return
	}
	var rows []model.AuditReplayGrant
	if err := query.Select("id", "attempt_id", "mode", "state", "consumed_at", "response_status", "target_channel_id", "target_channel_name", "model_override").Order("id DESC").Limit(50).Find(&rows).Error; err != nil {
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, gin.H{"runs": rows})
}

// Fetch one stage instead of loading every prompt and reply for every attempt.
// An attempt must belong to the named trace; never accept an arbitrary blob ID.
func ReadAuditReplayCapture(c *gin.Context) {
	trace, err := model.GetAuditTraceByRequestId(c.Param("request_id"))
	if errors.Is(err, gorm.ErrRecordNotFound) {
		common.ApiSuccess(c, nil)
		return
	}
	if err != nil {
		common.ApiError(c, err)
		return
	}
	var blobID int64
	stage := c.Query("stage")
	switch stage {
	case "original_request":
		blobID = trace.OriginalRequestBlobId
	case "client_response_body":
		if trace.Source != "replay_exact_upstream" {
			blobID = trace.ClientResponseBlobId
		}
	case "request_body", "response_body":
		attemptID := trace.FinalAttemptId
		if raw := c.Query("attempt"); raw != "" {
			attemptID, err = strconv.ParseInt(raw, 10, 64)
			if err != nil || attemptID <= 0 {
				common.ApiErrorMsg(c, "Invalid replay ID")
				return
			}
		}
		if attemptID != 0 {
			attempt, err := model.GetAuditAttemptById(attemptID)
			if err != nil || attempt.TraceId != trace.Id {
				common.ApiErrorMsg(c, "attempt_not_in_trace")
				return
			}
			blobID = attempt.ResponseBlobId
			if stage == "request_body" {
				blobID = attempt.RequestBlobId
			}
		}
	default:
		common.ApiErrorMsg(c, "Invalid capture stage")
		return
	}
	if blobID == 0 {
		common.ApiSuccess(c, nil)
		return
	}
	blob, err := model.GetAuditBlob(blobID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		common.ApiSuccess(c, nil)
		return
	}
	if err != nil {
		common.ApiError(c, err)
		return
	}
	body, encoding := bodyAuditPayload(blob.Body)
	common.ApiSuccess(c, gin.H{"body": body, "encoding": encoding, "size": blob.OriginalSize, "incomplete": !blob.Complete, "truncated": blob.Truncated, "contentType": blob.MediaType, "request": stage == "request_body" || stage == "original_request"})
}
