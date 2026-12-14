package controller

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/contentpolicy"
	"github.com/QuantumNous/new-api/pkg/draftreview"
	"github.com/QuantumNous/new-api/relay"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

var compositeSlots = make(chan struct{}, 16)

func draftOnlyRequest(r *dto.GeneralOpenAIRequest) bool {
	if len(r.Tools) > 0 || r.ToolChoice != nil || len(r.Functions) > 0 || len(r.FunctionCall) > 0 || r.N != nil && *r.N != 1 ||
		r.ResponseFormat != nil && r.ResponseFormat.Type != "text" || r.LogProbs != nil && *r.LogProbs || r.TopLogProbs != nil || len(r.Audio) > 0 || len(r.Modalities) > 0 || len(r.StructuredOutputs) > 0 || len(r.Regex) > 0 || len(r.EBNF) > 0 || r.WebSearchOptions != nil {
		return true
	}
	for _, m := range r.Messages {
		if _, ok := m.Content.(string); !ok || m.Role == "tool" || m.Role == "function" || len(m.ToolCalls) > 0 || len(m.FunctionCall) > 0 || len(m.Tools) > 0 {
			return true
		}
	}
	return false
}

type reviewReceipt struct {
	s    *preparedDraftStage
	hold *service.StageSettlement
}

func (r reviewReceipt) finish(accept bool) *model.RecordConsumeLogParams {
	r.hold.Complete(r.s.ctx, accept)
	if !accept && r.s.info.Billing != nil {
		r.s.info.Billing.Refund(r.s.ctx)
	}
	r.s.close()
	log, _ := common.GetContextKeyType[*model.RecordConsumeLogParams](r.s.ctx, constant.ContextKeyConsumeLog)
	return log
}
func relayDraftReview(c *gin.Context, parent *relaycommon.RelayInfo, req *dto.GeneralOpenAIRequest) *types.NewAPIError {
	fail := func(err error, status int) *types.NewAPIError {
		return types.NewErrorWithStatusCode(err, types.ErrorCodeBadResponse, status, types.ErrOptionWithSkipRetry())
	}
	select {
	case compositeSlots <- struct{}{}:
		defer func() { <-compositeSlots }()
	default:
		return fail(errors.New("draft review capacity is busy"), 503)
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 180*time.Second)
	defer cancel()
	channelID := common.GetContextKeyInt(c, constant.ContextKeyChannelId)
	// Normal relays resolve "auto" while pricing. A composite checks child
	// eligibility before pricing, so use the concrete group from the router.
	if parent.UsingGroup == "auto" {
		parent.UsingGroup = common.GetContextKeyString(c, constant.ContextKeyAutoGroup)
	}
	ch, err := model.GetChannelById(channelID, false)
	if err != nil || ch.Type != constant.ChannelTypeDraftReview || ch.Status != common.ChannelStatusEnabled || !slices.Contains(ch.GetModels(), parent.OriginModelName) || !slices.Contains(ch.GetGroups(), parent.UsingGroup) {
		return fail(errors.New("composite channel unavailable"), 503)
	}
	cfg, p, err := readReviewConfig(ch)
	if err != nil {
		return fail(err, 400)
	}
	storage, err := common.GetBodyStorage(c)
	if err != nil {
		return fail(err, 400)
	}
	if storage.Size() > 4*draftreview.TextLimit {
		return fail(errors.New("composite request exceeds size limit"), 413)
	}
	raw, err := storage.Bytes()
	if err != nil {
		return fail(err, 400)
	}
	cc := service.GetChannelConstraints(c)
	pin, pinned, _ := cc.ResolvedPin()
	replayPin := pinned && len(cc.Pins) == 1 && pin.Source == "audit_replay" && pin.ChannelId == channelID && service.AuditReplayChannel(c) == channelID
	if pinned && !replayPin || service.ShouldSkipRetryAfterChannelAffinityFailure(c) {
		return fail(errors.New("channel pin or strict session is incompatible with a composite request"), 400)
	}
	structured := req.ResponseFormat != nil && (req.ResponseFormat.Type == "json_schema" || req.ResponseFormat.Type == "json_object")
	publicRules := model.ActiveContentRules(parent.OriginModelName).ForRequest(structured)
	publicCircuit := service.NewContentCircuit(publicRules, parent.OriginModelName, parent.RequestId)
	if !publicCircuit.Allow(c, channelID) {
		return fail(errors.New("workflow is cooling down"), 503)
	}
	defer publicCircuit.Release(c)
	pending := map[draftreview.Stage]reviewReceipt{}
	// A request holds both child configurations fixed. Check current eligibility
	// before each dispatch; never silently adopt an edit on a retry.
	snapshots := map[int]*model.Channel{}
	for _, ref := range []reviewChannelRef{cfg.Draft, cfg.Review} {
		if child, e := model.GetChannelById(ref.ID, true); e == nil {
			snapshots[ref.ID] = child
		}
	}
	dispatches := 0
	defer func() { c.Set("composite_dispatches", dispatches) }()
	defer func() {
		for _, r := range pending {
			r.finish(false)
		}
	}()
	n := 0
	type stageEvidence struct {
		draftreview.Attempt
		UpstreamStatus     int                         `json:"upstream_status,omitempty"`
		AuditID            int64                       `json:"audit_id,omitempty"`
		OutputID           string                      `json:"output_id,omitempty"`
		PreparationFailure *service.PreparationFailure `json:"preparation_failure,omitempty"`
	}
	preparationFailures := make(map[int]*service.PreparationFailure)
	var auditIDs []int64
	var httpStatuses []int
	run, err := p.Run(ctx, func(ctx context.Context, s draftreview.Stage, material string) (draftreview.Reply, *draftreview.Failure) {
		idx := len(auditIDs)
		auditIDs = append(auditIDs, 0) // local failures have no transport
		httpStatuses = append(httpStatuses, 0)
		if old, ok := pending[s]; ok {
			old.finish(false)
			delete(pending, s)
		}
		ref := cfg.Draft
		if s == draftreview.Review {
			ref = cfg.Review
		}
		localFailure := func(reason string, status int, terminal bool) (draftreview.Reply, *draftreview.Failure) {
			code := types.ErrorCodeInvalidRequest
			if status == http.StatusServiceUnavailable {
				code = types.ErrorCodeGetChannelFailed
			}
			return draftreview.Reply{}, &draftreview.Failure{Cause: types.NewErrorWithStatusCode(errors.New(reason), code, status, types.ErrOptionWithSkipRetry()), Status: status, Terminal: terminal}
		}
		if parent.TokenId > 0 {
			token, e := model.GetTokenByIds(parent.TokenId, parent.UserId)
			if e != nil && !errors.Is(e, gorm.ErrRecordNotFound) {
				return localFailure("could not verify the request token", http.StatusServiceUnavailable, true)
			}
			if e != nil || token.Status != common.TokenStatusEnabled || (token.ExpiredTime != -1 && token.ExpiredTime < time.Now().Unix()) || token.Key != parent.TokenKey {
				return localFailure("the request token is no longer authorized", http.StatusUnauthorized, true)
			}
			// The public alias is the client's authorization boundary. The
			// administrator, never the caller, selects the fixed A/B models.
			if token.ModelLimitsEnabled && !middleware.TokenModelLimitAllows(token.GetModelLimitsMap(), parent.OriginModelName) {
				return localFailure("workflow model access was revoked", http.StatusForbidden, true)
			}
		}
		child, e := model.GetChannelById(ref.ID, true)
		if e != nil || !reviewChildSupported(child) || child.Status != common.ChannelStatusEnabled || !slices.Contains(child.GetGroups(), parent.UsingGroup) || !model.IsChannelEnabledForGroupModel(parent.UsingGroup, ref.Model, ref.ID) {
			return localFailure("stage channel or model unavailable", http.StatusServiceUnavailable, false)
		}
		frozen := snapshots[ref.ID]
		if frozen == nil || frozen.Type != child.Type || frozen.Key != child.Key || frozen.ChannelInfo.IsMultiKey != child.ChannelInfo.IsMultiKey {
			return localFailure("stage credentials or provider changed during this request", http.StatusServiceUnavailable, false)
		}
		frozen.ChannelInfo = child.ChannelInfo // per-key suspension remains live
		child = frozen
		if ok, _ := model.ChannelSatisfiesFilters(child, ref.Model, cc.Filters); !ok {
			return localFailure("stage violates request channel constraints", http.StatusForbidden, true)
		}
		if c.GetBool(string(constant.ContextKeyTokenModelLimitEnabled)) {
			limit, _ := common.GetContextKeyType[map[string]bool](c, constant.ContextKeyTokenModelLimit)
			if !middleware.TokenModelLimitAllows(limit, parent.OriginModelName) {
				return localFailure("workflow model not authorized for this token", http.StatusForbidden, true)
			}
		}
		stageRules := model.ActiveContentRules(ref.Model).ForRequest(structured)
		circuit := service.NewContentCircuit(stageRules, ref.Model, parent.RequestId)
		if !circuit.Allow(c, ref.ID) {
			return localFailure("stage channel is cooling down", http.StatusServiceUnavailable, false)
		}
		defer circuit.Release(c)
		stageRules = slices.Clone(stageRules)
		for _, rule := range publicRules {
			if slices.Contains(rule.Stages, "upstream") && !slices.ContainsFunc(stageRules, func(existing contentpolicy.Rule) bool { return existing.Name == rule.Name }) {
				rule.Stages = []string{"upstream"}
				stageRules = append(stageRules, rule)
			}
		}
		attemptCtx, stopAttempt := context.WithTimeout(ctx, 85*time.Second)
		defer stopAttempt()
		st, e := prepareDraftStage(c, attemptCtx, child, raw, ref.Model, material)
		if e != nil {
			var prep *stagePreparationError
			if errors.As(e, &prep) {
				preparationFailures[idx] = prep.failure
			} else {
				preparationFailures[idx] = service.DescribePreparationFailure(e, nil)
			}
			return draftreview.Reply{}, &draftreview.Failure{Cause: e}
		}
		n++
		st.info.RequestId = fmt.Sprintf("%s-%d", parent.RequestId, n)
		st.info.ForcePreConsume = true
		st.ctx.Set(common.RequestIdKey, st.info.RequestId)
		service.LinkCompositeBodyAudit(c, st.ctx)
		defer service.RefreshBodyAuditAdaptationSnapshot(st.ctx, st.info)
		defer func() {
			auditIDs[idx] = service.CompositeAuditAttemptID(st.ctx)
			httpStatuses[idx] = service.CompositeUpstreamStatus(st.ctx)
		}()
		st.ctx.Set("composite_stage_log", true)
		pending[s] = reviewReceipt{st, service.HoldStageSettlement(st.ctx)}
		if bill := relay.PrepareRequestBilling(st.ctx, st.info); bill != nil {
			return draftreview.Reply{}, &draftreview.Failure{Cause: bill, Status: bill.StatusCode}
		}
		gate, gateErr := service.BeginContentAttempt(st.ctx, stageRules)
		if gateErr != nil {
			return draftreview.Reply{}, &draftreview.Failure{Cause: gateErr, Terminal: true}
		}
		if gate != nil {
			gate.Circuit = circuit
			defer gate.Close()
		}
		apiErr, admitted := deliverChannelAttempt(st.ctx, types.RelayFormatOpenAI, st.info)
		if !admitted {
			if failure, ok := st.ctx.Get("preparation_failure"); ok {
				preparationFailures[idx], _ = failure.(*service.PreparationFailure)
			}
		}
		if st.ctx.GetBool("composite_dispatched") {
			dispatches++
		}
		if apiErr = gate.Finish(apiErr); apiErr != nil {
			apiErr = service.NormalizeViolationFeeError(apiErr)
			service.ChargeViolationFeeIfNeeded(st.ctx, st.info, apiErr)
			status := apiErr.StatusCode
			reason := st.ctx.GetString("composite_failure_reason")
			if reason == "" {
				reason = service.UpstreamFailureReason(apiErr)
			}
			terminal := reason == "upstream_auth" || reason == "upstream_policy" || apiErr.GetErrorCode() == service.ContentMatch || apiErr.GetErrorCode() == service.ContentUnavailable || apiErr.GetErrorCode() == types.ErrorCodePromptBlocked || service.IsViolationFeeCode(apiErr.GetErrorCode()) || status == http.StatusForbidden || status == http.StatusUnauthorized || service.HasCSAMViolationMarker(apiErr)
			if apiErr.GetErrorCode() == service.ContentMatch {
				for _, ev := range service.RequestPolicy(st.ctx).Events() {
					if ev.Decision.Action == "cooldown" && slices.ContainsFunc(publicRules, func(r contentpolicy.Rule) bool { return r.Name == ev.Rule }) {
						publicCircuit.Fail(c)
						break
					}
				}
			}
			retryable := !terminal && reason != "upstream_quota" && reason != "upstream_request" &&
				!types.IsSkipRetryError(apiErr) && !operation_setting.IsAlwaysSkipRetryCode(apiErr.GetErrorCode()) &&
				!operation_setting.IsAlwaysSkipRetryStatusCode(status) && operation_setting.ShouldRetryByStatusCode(status)
			return draftreview.Reply{}, &draftreview.Failure{Cause: apiErr, Reason: reason, Status: status, Terminal: terminal, RetryAfter: workflowRetryDelay(st.ctx.GetString("composite_retry_after")), Retryable: retryable}
		}
		reply, e := st.response()
		if e != nil {
			return draftreview.Reply{}, &draftreview.Failure{Cause: e, Reason: "invalid_stage_response"}
		}
		if s == draftreview.Draft && draftOnlyRequest(req) {
			reply.Opaque = true
		}
		return reply, nil
	})
	attempts := make([]stageEvidence, len(run.Attempts))
	for i, attempt := range run.Attempts {
		attempts[i] = stageEvidence{Attempt: attempt, AuditID: auditIDs[i], UpstreamStatus: httpStatuses[i]}
		attempts[i].PreparationFailure = preparationFailures[i]
		if stage := pending[attempt.Stage].s; attempt.Outcome == "accepted" && stage != nil {
			attempts[i].OutputID = service.CaptureAcceptedStage(stage.ctx, stage.writer.body.Bytes())
		}
	}
	diagnostic := gin.H{"outcome": run.Outcome, "decision": run.Decision, "partial": cfg.Rules.ReplaceCapture, "attempts": attempts, "draft": cfg.Draft, "review": cfg.Review, "dispatches": dispatches}
	c.Set("draft_review_diagnostic", diagnostic)
	for _, at := range run.Attempts {
		ref := cfg.Draft
		if at.Stage == draftreview.Review {
			ref = cfg.Review
		}
		service.RequestPolicy(c).AddEvent(service.PolicyEvent{ChannelID: ref.ID, Rule: at.Rule, Status: at.Status, Decision: service.PolicyDecision{Source: "draft_review", Action: at.Outcome, Reason: fmt.Sprintf("%s_%d", at.Stage, at.Number)}})
	}
	if err != nil {
		var apiErr *types.NewAPIError
		if errors.As(err, &apiErr) {
			return apiErr
		}
		return fail(err, 502)
	}
	selected := draftreview.Draft
	if run.Outcome == "reviewed" {
		selected = draftreview.Review
	}
	winner := pending[selected].s
	var envelope map[string]jsonRaw
	if e := common.Unmarshal(winner.writer.body.Bytes(), &envelope); e != nil {
		return fail(e, 502)
	}
	envelope["model"], _ = common.Marshal(parent.OriginModelName)
	envelope["id"], _ = common.Marshal("chatcmpl-" + parent.RequestId)
	if run.Outcome == "reviewed" {
		envelope["choices"], _ = common.Marshal([]gin.H{{"index": 0, "finish_reason": "stop", "message": gin.H{"role": "assistant", "content": run.Text}}})
		var prompt, completion int64
		known := true
		for _, r := range pending {
			var parsed struct {
				Usage *struct {
					Prompt     *int64 `json:"prompt_tokens"`
					Completion *int64 `json:"completion_tokens"`
				} `json:"usage"`
			}
			if common.Unmarshal(r.s.writer.body.Bytes(), &parsed) != nil || parsed.Usage == nil || parsed.Usage.Prompt == nil || parsed.Usage.Completion == nil {
				known = false
				break
			}
			pt, ct := *parsed.Usage.Prompt, *parsed.Usage.Completion
			if pt < 0 || ct < 0 || pt > math.MaxInt32 || ct > math.MaxInt32 {
				known = false
				break
			}
			prompt += pt
			completion += ct
		}
		delete(envelope, "usage")
		if known {
			envelope["usage"], _ = common.Marshal(gin.H{"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": prompt + completion})
		}
	}
	if ctx.Err() != nil {
		return fail(ctx.Err(), 499)
	}
	if len(publicRules) > 0 {
		encoded, e := common.Marshal(envelope)
		if e != nil || len(encoded) > contentpolicy.Limit && publicRules.Needs("final", true) {
			return fail(errors.New("workflow reply exceeds policy inspection limit"), 503)
		}
		for _, hit := range publicRules.Match("final", encoded) {
			service.RequestPolicy(c).AddEvent(service.PolicyEvent{ChannelID: channelID, Rule: hit.Name, Decision: service.PolicyDecision{Source: "content", Action: hit.Action, Reason: "composite_final"}})
			if hit.Action == "observe" {
				continue
			}
			if hit.Action == "cooldown" && !hit.Incomplete {
				publicCircuit.Fail(c)
			}
			diagnostic["outcome"] = "failed"
			return fail(errors.New("final workflow reply did not satisfy the configured delivery rule"), 502)
		}
	}
	if e := writeDraftReviewResult(c, envelope, parent.IsStream, req.StreamOptions); e != nil {
		return fail(e, 502)
	}
	other := model.NewLogOther()
	c.Set("composite_outcome", run.Outcome)
	publicCircuit.Complete(c)
	other.SetAdmin("draft_review", diagnostic)
	totals := model.RecordConsumeLogParams{ChannelId: channelID, ModelName: parent.OriginModelName, TokenId: parent.TokenId, TokenName: c.GetString("token_name"), Group: parent.UsingGroup, IsStream: parent.IsStream, Other: other, UseTimeSeconds: int(time.Since(parent.StartTime).Seconds())}
	for _, s := range []draftreview.Stage{draftreview.Draft, draftreview.Review} {
		r, ok := pending[s]
		if !ok {
			continue
		}
		delete(pending, s)
		if log := r.finish(s == draftreview.Draft || s == selected); log != nil {
			totals.Quota += log.Quota
			totals.CompletionTokens += log.CompletionTokens
			totals.PromptTokens += log.PromptTokens
		}
	}
	model.UpdateUserUsedQuotaAndRequestCount(parent.UserId, 0)
	model.RecordConsumeLog(c, parent.UserId, totals)
	return nil
}

func workflowRetryDelay(s string) time.Duration {
	if n, e := strconv.ParseUint(strings.TrimSpace(s), 10, 32); e == nil {
		return time.Duration(n) * time.Second
	}
	if when, e := http.ParseTime(s); e == nil {
		return max(0, time.Until(when))
	}
	return 0
}
func writeDraftReviewResult(c *gin.Context, env map[string]jsonRaw, stream bool, opts *dto.StreamOptions) error {
	if !stream {
		body, e := common.Marshal(env)
		if e != nil {
			return e
		}
		c.Header("Content-Type", "application/json")
		_, e = c.Writer.Write(body)
		return e
	}
	var choices []map[string]jsonRaw
	if err := common.Unmarshal(env["choices"], &choices); err != nil {
		return err
	}
	stops := make([]map[string]jsonRaw, 0, len(choices))
	for _, choice := range choices {
		var delta map[string]jsonRaw
		if e := common.Unmarshal(choice["message"], &delta); e != nil {
			return e
		}
		if raw := delta["tool_calls"]; len(raw) > 0 && string(raw) != "null" {
			var calls []map[string]jsonRaw
			if e := common.Unmarshal(raw, &calls); e != nil {
				return e
			}
			for idx, call := range calls {
				call["index"], _ = common.Marshal(idx)
			}
			delta["tool_calls"], _ = common.Marshal(calls)
		}
		stops = append(stops, map[string]jsonRaw{"index": choice["index"], "finish_reason": choice["finish_reason"], "delta": jsonRaw("{}")})
		choice["finish_reason"] = jsonRaw("null")
		choice["delta"], _ = common.Marshal(delta)
		delete(choice, "message")
	}
	env["choices"], _ = common.Marshal(choices)
	env["object"] = jsonRaw(`"chat.completion.chunk"`)
	usage := env["usage"]
	delete(env, "usage")
	b, e := common.Marshal(env)
	if e != nil {
		return e
	}
	var out strings.Builder
	fmt.Fprintf(&out, "data: %s\n\n", b)
	env["choices"], _ = common.Marshal(stops)
	b, e = common.Marshal(env)
	if e != nil {
		return e
	}
	fmt.Fprintf(&out, "data: %s\n\n", b)
	if opts != nil && opts.IncludeUsage && usage != nil {
		env["choices"] = jsonRaw("[]")
		env["usage"] = usage
		b, e = common.Marshal(env)
		if e != nil {
			return e
		}
		fmt.Fprintf(&out, "data: %s\n\n", b)
	}
	out.WriteString("data: [DONE]\n\n")
	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache")
	_, e = c.Writer.WriteString(out.String())
	return e
}
