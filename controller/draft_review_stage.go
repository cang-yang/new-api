package controller

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"slices"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/draftreview"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
)

type jsonRaw = json.RawMessage

const draftReviewSourceSink = "draft_review_source_sink"
const draftReviewMaterialKey = "draft_review_material"

// A stage sink never wraps the real HTTP writer, including its flush and
// hijack paths. The size limit applies before buffering, not after encoding.
type stageSink struct {
	h                 http.Header
	body              bytes.Buffer
	beforeRegex       []byte
	ambiguousDraft    bool
	alternatives      [][]byte
	status            int
	written, overflow bool
}

func (w *stageSink) Header() http.Header { return w.h }
func (w *stageSink) WriteHeader(status int) {
	if !w.written {
		w.status = status
	}
}
func (w *stageSink) WriteHeaderNow() { w.written = true }
func (w *stageSink) Write(p []byte) (int, error) {
	w.written = true
	if w.overflow || len(p) > draftreview.TextLimit-w.body.Len() {
		w.overflow = true
		return 0, errors.New("stage response exceeds inspection limit")
	}
	return w.body.Write(p)
}
func (w *stageSink) WriteString(s string) (int, error) {
	if len(s) > draftreview.TextLimit-w.body.Len() {
		w.overflow = true
		return 0, errors.New("stage response exceeds inspection limit")
	}
	return w.Write([]byte(s))
}
func (w *stageSink) Status() int { return w.status }
func (w *stageSink) Size() int {
	if !w.written {
		return -1
	}
	return w.body.Len()
}
func (w *stageSink) Written() bool { return w.written }
func (w *stageSink) Flush()        { w.WriteHeaderNow() }
func (w *stageSink) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return nil, nil, http.ErrNotSupported
}
func (w *stageSink) CloseNotify() <-chan bool { return nil }
func (w *stageSink) Pusher() http.Pusher      { return nil }

type preparedDraftStage struct {
	ctx    *gin.Context
	info   *relaycommon.RelayInfo
	writer *stageSink
}

// Carry only safe diagnostics across disposal of a failed child context.
type stagePreparationError struct {
	error
	failure *service.PreparationFailure
}

func (e *stagePreparationError) Unwrap() error { return e.error }

func prepareDraftStage(parent *gin.Context, ctx context.Context, ch *model.Channel, raw []byte, modelName, material string) (*preparedDraftStage, error) {
	// Preserve unknown client fields for adapters that use passthrough or body
	// storage. Never round-trip the entire original through the reduced chat DTO.
	var obj map[string]jsonRaw
	if err := common.Unmarshal(raw, &obj); err != nil {
		return nil, err
	}
	if obj == nil {
		return nil, errors.New("missing client request")
	}
	obj["model"], _ = common.Marshal(modelName)
	obj["stream"] = jsonRaw("false")
	delete(obj, "stream_options")
	body, err := common.Marshal(obj)
	if err != nil {
		return nil, err
	}
	var req dto.GeneralOpenAIRequest
	if err = common.Unmarshal(body, &req); err != nil {
		return nil, err
	}
	// Only the raw passthrough path needs an already placed draft. The typed
	// request stays clean for history selection, send filters and scripts.
	if material != "" {
		var msgs []jsonRaw
		if err := common.Unmarshal(obj["messages"], &msgs); err != nil {
			return nil, err
		}
		if len(msgs) != len(req.Messages) {
			return nil, errors.New("ambiguous review message history")
		}
		msg, e := common.Marshal(service.ReviewHistoryMessage(material))
		if e != nil {
			return nil, e
		}
		obj["messages"], e = common.Marshal(slices.Insert(msgs, service.ReviewHistoryIndex(req.Messages), jsonRaw(msg)))
		if e != nil {
			return nil, e
		}
		body, err = common.Marshal(obj)
		if err != nil {
			return nil, err
		}
	}
	sink := &stageSink{h: make(http.Header), status: 200}
	child := parent.Copy()
	// Do not carry over a parent's body storage, script runtime, log capture,
	// channel credentials, cached client requirements or delayed settlement.
	child.Keys = nil
	if material != "" {
		child.Set(draftReviewMaterialKey, material)
	} else {
		child.Set(draftReviewSourceSink, sink)
	}
	for _, k := range []constant.ContextKey{constant.ContextKeyRequestStartTime, constant.ContextKeyTokenId, constant.ContextKeyTokenGroup, constant.ContextKeyTokenKey, constant.ContextKey("token_name"), constant.ContextKeyTokenUnlimited, constant.ContextKeyUserId, constant.ContextKeyUserName, constant.ContextKeyUserSetting, constant.ContextKeyUserQuota, constant.ContextKeyUserStatus, constant.ContextKeyUserGroup, constant.ContextKeyUsingGroup, constant.ContextKeyLanguage, constant.ContextKeyTokenModelLimitEnabled, constant.ContextKeyTokenModelLimit} {
		if v, ok := common.GetContextKey(parent, k); ok {
			common.SetContextKey(child, k, v)
		}
	}
	child.Set(common.RequestIdKey, parent.GetString(common.RequestIdKey))
	if group := common.GetContextKeyString(parent, constant.ContextKeyAutoGroup); common.GetContextKeyString(parent, constant.ContextKeyUsingGroup) == "auto" && group != "" {
		common.SetContextKey(child, constant.ContextKeyUsingGroup, group)
	}
	child.Writer = sink
	child.Request = parent.Request.Clone(ctx)
	child.Request.Body = io.NopCloser(bytes.NewReader(body))
	child.Request.ContentLength = int64(len(body))
	child.Set(common.KeyRequestBody, body)
	child.Request.Header.Set("Content-Type", "application/json")
	child.Request.Header.Del("Content-Length")
	if e := middleware.SetupContextForSelectedChannel(child, ch, modelName); e != nil {
		return nil, e
	}
	info, err := relaycommon.GenRelayInfo(child, types.RelayFormatOpenAI, &req, nil)
	if err != nil {
		return nil, err
	}
	if _, err = prepareChannelAdaptation(child, info, &req); err != nil {
		trace, _ := info.PresetAudit.(service.PresetCompileTrace)
		failure := service.DescribePreparationFailure(err, trace.Diagnostics)
		service.ClosePresetScriptResponse(child)
		common.CleanupBodyStorage(child)
		return nil, &stagePreparationError{error: err, failure: failure}
	}
	return &preparedDraftStage{ctx: child, info: info, writer: sink}, nil
}

func (s *preparedDraftStage) close() {
	service.ClosePresetScriptResponse(s.ctx)
	common.CleanupBodyStorage(s.ctx)
}

func (s *preparedDraftStage) response() (draftreview.Reply, error) {
	w := s.writer
	if w.overflow || w.status != http.StatusOK || s.ctx.GetBool("composite_forced_stream") || strings.HasPrefix(w.h.Get("Content-Type"), "text/event-stream") {
		return draftreview.Reply{}, errors.New("stage did not return a complete chat response")
	}
	reply, err := decodeStageReply(w.body.Bytes())
	if err == nil && !reply.Opaque && w.ambiguousDraft {
		if len(w.alternatives) == 0 || len(w.beforeRegex) == 0 {
			reply.BeforeRegex = new("")
			return reply, nil
		}
		for _, raw := range w.alternatives {
			other, e := decodeStageReply(raw)
			if e != nil || other.Opaque {
				reply.BeforeRegex = new("")
				return reply, nil
			}
			reply.Alternatives = append(reply.Alternatives, other.Text)
		}
	}
	if err != nil || reply.Opaque || w.beforeRegex == nil || bytes.Equal(w.beforeRegex, w.body.Bytes()) {
		return reply, err
	}
	// Only a single completed assistant text is eligible for the review
	// template. An unusable source must not invalidate an otherwise valid A.
	source, sourceErr := decodeStageReply(w.beforeRegex)
	if sourceErr != nil || source.Opaque {
		reply.BeforeRegex = new("")
	} else {
		reply.BeforeRegex = &source.Text
	}
	return reply, nil
}

func decodeStageReply(body []byte) (draftreview.Reply, error) {
	var env struct {
		Error   jsonRaw `json:"error"`
		Choices []struct {
			Finish  string `json:"finish_reason"`
			Message *struct {
				Content      jsonRaw   `json:"content"`
				ToolCalls    []jsonRaw `json:"tool_calls"`
				Refusal      string    `json:"refusal"`
				FunctionCall jsonRaw   `json:"function_call"`
			} `json:"message"`
		} `json:"choices"`
	}
	if e := common.Unmarshal(body, &env); e != nil || len(env.Choices) == 0 || len(env.Error) > 0 && string(env.Error) != "null" {
		return draftreview.Reply{}, errors.New("invalid stage chat response")
	}
	for _, ch := range env.Choices {
		if ch.Message == nil || ch.Finish == "" {
			return draftreview.Reply{}, errors.New("incomplete stage chat response")
		}
	}
	ch := env.Choices[0]
	for _, choice := range env.Choices {
		if choice.Finish == "content_filter" || choice.Message.Refusal != "" {
			return draftreview.Reply{Opaque: true, Refused: true}, nil
		}
	}
	if len(env.Choices) != 1 || ch.Finish != "stop" || ch.Message.Refusal != "" || len(ch.Message.ToolCalls) != 0 || len(ch.Message.FunctionCall) > 0 && string(ch.Message.FunctionCall) != "null" {
		return draftreview.Reply{Opaque: true}, nil
	}
	var text string
	if len(ch.Message.Content) == 0 || string(ch.Message.Content) == "null" {
		return draftreview.Reply{}, errors.New("missing stage text")
	}
	if err := common.Unmarshal(ch.Message.Content, &text); err != nil {
		return draftreview.Reply{Opaque: true}, nil
	}
	return draftreview.Reply{Text: text}, nil
}
