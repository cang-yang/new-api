package service

import (
	"bytes"
	"context"
	"errors"
	"io"
	"maps"
	"net/http"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/pkg/contentpolicy"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/gin-gonic/gin"
	"github.com/tidwall/gjson"
)

const ContentMatch types.ErrorCode = "content_rule_matched"
const ContentUnavailable types.ErrorCode = "content_check_unavailable"
const contentAttemptKey = "content_response_attempt"
const ToolRetryHeader = "X-Required-Tool-Recovery"

var contentSlots = make(chan struct{}, 16)

type sample struct {
	bytes.Buffer
	lost bool
}

func (s *sample) add(b []byte) {
	if !s.lost {
		if len(b) > contentpolicy.Limit-s.Len() {
			s.lost = true
			s.Reset()
		} else {
			s.Write(b)
		}
	}
}

type sampleReader struct {
	io.ReadCloser
	s        *sample
	complete bool
}

func (r *sampleReader) Read(b []byte) (int, error) {
	n, e := r.ReadCloser.Read(b)
	r.s.add(b[:n])
	if e == io.EOF {
		r.complete = true
	}
	return n, e
}

type ContentAttempt struct {
	gin.ResponseWriter
	c                 *gin.Context
	rules             contentpolicy.Rules
	hold              bool
	headers           http.Header
	status, size      int
	raw               *sampleReader
	final             sample
	settle            func()
	closed            bool
	Circuit           *ContentCircuit
	upstreamChecked   bool
	MatchedRule       string
	BufferStream      bool
	requiredTools     bool
	supportsToolRetry bool
	regexIncomplete   bool
	parent            context.Context
	timeout           context.Context
	cancel            context.CancelFunc
}

func BeginContentAttempt(c *gin.Context, rs contentpolicy.Rules) (*ContentAttempt, *types.NewAPIError) {
	return BeginChatAttempt(c, rs, false)
}

// BeginChatAttempt also protects streams where the provider enforces a
// required tool contract only at EOF. No text rule is needed for that case.
func BeginChatAttempt(c *gin.Context, rs contentpolicy.Rules, guardTools bool) (*ContentAttempt, *types.NewAPIError) {
	if len(rs) == 0 && !guardTools {
		return nil, nil
	}
	a := &ContentAttempt{ResponseWriter: c.Writer, c: c, rules: rs, hold: guardTools || rs.Needs("", true), BufferStream: guardTools, requiredTools: guardTools, size: -1, status: 200}
	if c.Writer.Written() {
		a.event("", "downstream_started", "skip")
		return nil, nil
	}
	select {
	case contentSlots <- struct{}{}:
	default:
		a.event("", "check_busy", "skip")
		if a.hold {
			return nil, contentCheckError()
		}
		return nil, nil
	}
	if a.hold {
		a.headers = c.Writer.Header().Clone()
		if c.Request != nil {
			a.parent = c.Request.Context()
			limit := 90 * time.Second
			if guardTools {
				// A function may arrive only at the very end of a long stream.
				// Keep an absolute cap even when the peer sends only pings.
				// The scanner's idle timeout and earlier parent deadlines still apply.
				limit = 7 * time.Minute
			} else if c.GetBool("channel_recovery_active") {
				limit = 5 * time.Minute
			}
			a.timeout, a.cancel = context.WithTimeout(a.parent, limit)
			c.Request = c.Request.WithContext(a.timeout)
		}
	}
	c.Writer = a
	c.Set(contentAttemptKey, a)
	return a, nil
}
func contentCheckError() *types.NewAPIError {
	return types.NewErrorWithStatusCode(errors.New("response could not be checked within inspection limits"), ContentUnavailable, 503, types.ErrOptionWithSkipRetry())
}
func getContentAttempt(c *gin.Context) *ContentAttempt {
	v, _ := c.Get(contentAttemptKey)
	a, _ := v.(*ContentAttempt)
	return a
}

// A withheld response has not passed its content checks yet. Closing it with
// a local length terminal could otherwise trigger a new upstream attempt.
func HoldsChatStream(c *gin.Context) bool {
	a := getContentAttempt(c)
	return a != nil && a.hold && a.BufferStream
}
func CaptureContentUpstream(c *gin.Context, r *http.Response) {
	if r != nil && c.GetBool("channel_recovery_active") {
		c.Set("recovery_status", r.StatusCode)
		c.Set("recovery_retry_after", r.Header.Get("Retry-After"))
	}
	if c.GetBool("composite_stage_log") && r != nil {
		c.Set("composite_retry_after", r.Header.Get("Retry-After"))
		if strings.Contains(r.Header.Get("Content-Type"), "text/event-stream") {
			c.Set("composite_forced_stream", true)
		}
	}
	a := getContentAttempt(c)
	if a == nil || r.Body == nil || r.StatusCode != 200 {
		return
	}
	if a.requiredTools && r.Header.Get(ToolRetryHeader) == "supported-v1" {
		a.supportsToolRetry = true
		r.Header.Del(ToolRetryHeader)
	}
	if strings.Contains(r.Header.Get("Content-Type"), "text/event-stream") {
		if a.BufferStream {
			return
		}
		// Some providers stream despite stream:false. Drop the gate before
		// their streaming reader/pinger starts; never try to rewind this path.
		if a.hold {
			maps.Copy(a.ResponseWriter.Header(), a.headers)
		}
		a.hold = false
		a.rules = nil
		a.event("", "stream_not_checked", "skip")
		return
	}
	if !a.rules.Needs("upstream", false) {
		return
	}
	a.raw = &sampleReader{ReadCloser: r.Body, s: &sample{}}
	r.Body = a.raw
}

// Only a negotiated same-channel retry may carry a recovery hint. Never
// forward client-supplied hints or change the original request body.
func (a *ContentAttempt) PrepareToolRetry(c *gin.Context, err *types.NewAPIError, d PolicyDecision) {
	enabled := a != nil && a.supportsToolRetry && d.Action == "retry" && d.Reason == "recovery_same" &&
		err != nil && err.StatusCode == 502 && err.GetErrorCode() == "upstream_error" &&
		strings.EqualFold(strings.TrimPrefix(err.Error(), "Internal server error: "), "Upstream did not return required tool call")
	c.Set("retry_missing_required_tool", enabled)
}

func SetToolRetryHeader(c *gin.Context, h http.Header) {
	h.Del(ToolRetryHeader)
	if a := getContentAttempt(c); a != nil && a.requiredTools && c.GetBool("retry_missing_required_tool") {
		h.Set(ToolRetryHeader, "missing-v1")
	}
}

// Check a confirmed normal Chat Completions envelope before preset parsing
// or regex rewrites. Unknown provider envelopes stay with their adaptor; its
// protocol and safety errors take precedence over generic content matching.
func InspectChatBeforeConversion(c *gin.Context, r *http.Response) *types.NewAPIError {
	a := getContentAttempt(c)
	if a == nil || r == nil || r.Body == nil || !a.rules.Needs("upstream", true) || a.raw == nil {
		return nil
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, contentpolicy.Limit+1))
	_ = r.Body.Close()
	if err != nil || len(data) > contentpolicy.Limit {
		return contentCheckError()
	}
	r.Body = io.NopCloser(bytes.NewReader(data))
	if replayableChat(data) {
		a.upstreamChecked = true
		return a.check("upstream", data, true)
	}
	return nil
}
func deferContentSettlement(c *gin.Context, fn func()) bool {
	if c == nil {
		return false
	}
	if a := getContentAttempt(c); a != nil {
		a.settle = fn
		return true
	}
	if v, ok := c.Get("composite_stage_settlement"); ok {
		if pending, ok := v.(*StageSettlement); ok && pending != nil {
			pending.settle = fn
			return true
		}
	}
	return false
}

// StageSettlement postpones the ordinary adapter settlement until the parent
// selects this attempt for delivery. Remove the marker before invoking settle
// because PostTextConsumeQuota re-enters deferContentSettlement.
type StageSettlement struct{ settle func() }

func HoldStageSettlement(c *gin.Context) *StageSettlement {
	p := &StageSettlement{}
	c.Set("composite_stage_settlement", p)
	return p
}

func (p *StageSettlement) Complete(c *gin.Context, accept bool) {
	c.Set("composite_stage_settlement", (*StageSettlement)(nil))
	fn := p.settle
	p.settle = nil
	if accept && fn != nil {
		fn()
	}
}
func (a *ContentAttempt) event(rule, reason, action string) {
	RequestPolicy(a.c).AddEvent(PolicyEvent{Rule: rule, ChannelID: common.GetContextKeyInt(a.c, constant.ContextKeyChannelId), Decision: PolicyDecision{Source: "content", Action: action, Reason: reason}})
}
func (a *ContentAttempt) Header() http.Header {
	if !a.hold {
		return a.ResponseWriter.Header()
	}
	return a.headers
}
func (a *ContentAttempt) WriteHeader(status int) {
	if !a.hold {
		a.ResponseWriter.WriteHeader(status)
		return
	}
	if a.size < 0 && status > 0 {
		a.status = status
	}
}
func (a *ContentAttempt) WriteHeaderNow() {
	if !a.hold {
		a.ResponseWriter.WriteHeaderNow()
		return
	}
	if a.size < 0 {
		a.size = 0
	}
}
func (a *ContentAttempt) Write(b []byte) (int, error) {
	if a.hold || a.rules.Needs("final", false) {
		a.final.add(b)
	}
	if !a.hold {
		return a.ResponseWriter.Write(b)
	}
	a.WriteHeaderNow()
	a.size += len(b)
	return len(b), nil
}
func (a *ContentAttempt) WriteString(s string) (int, error) { return a.Write([]byte(s)) }
func (a *ContentAttempt) Flush() {
	if a.hold {
		a.WriteHeaderNow()
	} else {
		a.ResponseWriter.Flush()
	}
}
func (a *ContentAttempt) Status() int {
	if !a.hold {
		return a.ResponseWriter.Status()
	}
	return a.status
}
func (a *ContentAttempt) Size() int {
	if !a.hold {
		return a.ResponseWriter.Size()
	}
	return a.size
}
func (a *ContentAttempt) Written() bool { return a.Size() >= 0 }
func (a *ContentAttempt) Close() {
	if a != nil && !a.closed {
		a.closed = true
		if a.cancel != nil {
			if a.c.Request.Context() == a.timeout {
				a.c.Request = a.c.Request.WithContext(a.parent)
			}
			a.cancel()
		}
		a.c.Writer = a.ResponseWriter
		// Stream headers belonged to the held writer. A retry gets its own
		// header map and must install the stream writer and headers again.
		if a.hold && a.BufferStream && !a.ResponseWriter.Written() {
			a.c.Set("event_stream_headers_set", false)
		}
		a.c.Set(contentAttemptKey, (*ContentAttempt)(nil))
		<-contentSlots
	}
}
func (a *ContentAttempt) check(stage string, b []byte, available bool) *types.NewAPIError {
	if !a.rules.Needs(stage, false) {
		return nil
	}
	if !available {
		a.event("", stage+"_unavailable", "skip")
		if a.rules.Needs(stage, true) {
			return contentCheckError()
		}
		return nil
	}
	for _, r := range a.rules.Match(stage, b) {
		if r.Incomplete {
			a.regexIncomplete = true
			a.event(r.Name, stage+"_regex_incomplete", "skip")
			continue
		}
		a.event(r.Name, stage+"_matched", r.Action)
		if r.Action == "cooldown" && a.c.Request.Context().Err() == nil {
			a.Circuit.Fail(a.c)
		}
		if r.Action != "observe" {
			a.MatchedRule = r.Name
			return types.NewErrorWithStatusCode(errors.New("response did not satisfy the configured delivery rule"), ContentMatch, 502)
		}
	}
	return nil
}

// Only complete, ordinarily finished chat responses can cause a replay.
// Other terminal reasons (including refusal, policy blocks and provider
// errors) remain owned by their original handler.
func replayableChat(b []byte) bool {
	if !gjson.ValidBytes(b) {
		return false
	}
	choices := gjson.GetBytes(b, "choices")
	if !choices.IsArray() || len(choices.Array()) == 0 || gjson.GetBytes(b, "error").Exists() {
		return false
	}
	for _, ch := range choices.Array() {
		if !ch.Get("message").IsObject() {
			return false
		}
		reason := ch.Get("finish_reason").String()
		if reason != "stop" && reason != "tool_calls" && reason != "length" {
			return false
		}
		if ch.Get("message.refusal").String() != "" {
			return false
		}
		for _, part := range ch.Get("message.content").Array() {
			if part.Get("type").String() == "refusal" {
				return false
			}
		}
	}
	return true
}
func (a *ContentAttempt) Finish(existing *types.NewAPIError) *types.NewAPIError {
	if a == nil {
		return existing
	}
	defer a.Close()
	if a.timeout != nil && a.timeout.Err() == context.DeadlineExceeded && a.parent.Err() == nil {
		if a.requiredTools {
			a.event("", "required_tool_stream_timeout", "stop")
			return types.NewErrorWithStatusCode(errors.New("required tool stream did not finish within 7 minutes; no partial response was delivered"), ContentUnavailable, http.StatusGatewayTimeout, types.ErrOptionWithSkipRetry())
		}
		return contentCheckError()
	}
	if existing != nil {
		if !a.hold && a.settle != nil {
			fn := a.settle
			a.Close()
			fn()
		}
		return existing
	}
	if a.hold && a.final.lost {
		if a.requiredTools {
			a.event("", "required_tool_stream_overflow", "stop")
			return types.NewErrorWithStatusCode(errors.New("required tool stream exceeded the 1 MiB response buffer; no partial response was delivered"), ContentUnavailable, http.StatusServiceUnavailable, types.ErrOptionWithSkipRetry())
		}
		return contentCheckError()
	}
	final := a.final.Bytes()
	if len(a.rules) != 0 && a.BufferStream && a.Status() == 200 {
		final = streamAnswer(final)
	}
	checked := len(a.rules) != 0 && a.Status() == 200 && (!a.hold || replayableChat(final))
	if checked {
		var raw []byte
		ok := a.raw != nil && a.raw.complete && !a.raw.s.lost
		if ok {
			raw = a.raw.s.Bytes()
		}
		if !a.upstreamChecked {
			if e := a.check("upstream", raw, ok); e != nil {
				return e
			}
		}
		if e := a.check("final", final, !a.final.lost); e != nil {
			return e
		}
	} else if len(a.rules) != 0 {
		a.event("", "response_not_replayable", "skip")
	}
	if a.hold {
		if a.c.Request.Context().Err() != nil {
			return types.NewErrorWithStatusCode(errors.New("request canceled before delivery"), ContentUnavailable, 499, types.ErrOptionWithSkipRetry())
		}
		h := a.ResponseWriter.Header()
		clear(h)
		maps.Copy(h, a.headers)
		a.ResponseWriter.WriteHeader(a.status)
		if a.size >= 0 {
			if _, err := a.ResponseWriter.Write(a.final.Bytes()); err != nil {
				return types.NewErrorWithStatusCode(err, ContentUnavailable, 502, types.ErrOptionWithSkipRetry())
			}
		}
	}
	fn := a.settle
	if checked && a.hold && !a.regexIncomplete {
		a.Circuit.Complete(a.c)
	}
	a.Close()
	if fn != nil {
		fn()
	}
	return nil
}

// Inspect a copy of a completed, single-choice chat stream. Never re-encode
// the bytes delivered to the client. Unknown, partial and tool responses
// cannot trigger a second invocation.
func streamAnswer(data []byte) []byte {
	var text strings.Builder
	finished, done := false, false
	for line := range strings.SplitSeq(string(data), "\n") {
		value, ok := strings.CutPrefix(line, "data:")
		if !ok {
			continue
		}
		value = strings.TrimSpace(value)
		if value == "" {
			continue
		}
		if done {
			return nil
		}
		if value == "[DONE]" {
			done = true
			continue
		}
		if !gjson.Valid(value) || gjson.Get(value, "error").Exists() {
			return nil
		}
		choices := gjson.Get(value, "choices").Array()
		if len(choices) == 0 {
			continue
		}
		if finished || len(choices) != 1 || choices[0].Get("index").Int() != 0 {
			return nil
		}
		ch := choices[0]
		d := ch.Get("delta")
		if !d.IsObject() || d.Get("refusal").String() != "" || d.Get("function_call").IsObject() || len(d.Get("tool_calls").Array()) > 0 {
			return nil
		}
		part := d.Get("content")
		if part.Type != gjson.Null && part.Type != gjson.String {
			return nil
		}
		text.WriteString(part.String())
		switch ch.Get("finish_reason").String() {
		case "stop", "length":
			finished = true
		case "":
		default:
			return nil
		}
	}
	if !done || !finished {
		return nil
	}
	result, _ := common.Marshal(gin.H{"choices": []gin.H{{"message": gin.H{"role": "assistant", "content": text.String()}, "finish_reason": "stop"}}})
	return result
}
