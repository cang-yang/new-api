package controller

import (
	"errors"
	"net/http"
	"slices"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	taskdto "github.com/QuantumNous/new-api/dto"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/channelpolicy"
	"github.com/QuantumNous/new-api/pkg/contentpolicy"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	relayconstant "github.com/QuantumNous/new-api/relay/constant"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/gin-gonic/gin"
)

// Freeze the initiating policy for the request. A backup never starts a
// nested retry loop, and a later, different error cannot restart a step.
type recoveryRun struct {
	*channelpolicy.Policy
	model, group        string
	visited             []int
	rule, step, attempt int
	wait, total         time.Duration
	next                dto.RecoveryStep
}

func startRecovery(c *gin.Context, info *relaycommon.RelayInfo) (*recoveryRun, error) {
	if service.AuditReplayChannel(c) != 0 {
		return nil, nil
	}
	switch info.RelayMode {
	case relayconstant.RelayModeChatCompletions, relayconstant.RelayModeResponses, relayconstant.RelayModeGemini:
	default:
		if info.RelayFormat != types.RelayFormatClaude {
			return nil, nil
		}
	}
	settings, _ := common.GetContextKeyType[dto.ChannelSettings](c, constant.ContextKeyChannelSetting)
	if settings.Recovery == nil || settings.Recovery.Mode == "inherit" {
		return nil, nil
	}
	id := common.GetContextKeyInt(c, constant.ContextKeyChannelId)
	policy, err := channelpolicy.Compile(settings.Recovery, id)
	if err != nil {
		return nil, err
	}
	group := info.UsingGroup
	if g := common.GetContextKeyString(c, constant.ContextKeyAutoGroup); g != "" && group == "auto" {
		group = g
	}
	c.Set("channel_recovery_active", true)
	return &recoveryRun{Policy: policy, model: info.OriginModelName, group: group, visited: []int{id}, rule: -1}, nil
}

// Only defer client-side function calls. Hosted tools may already have
// executed by the time a provider reports a failure.
func (r *recoveryRun) guardToolStream(req *dto.GeneralOpenAIRequest) bool {
	if r == nil || r.Config.Mode != "custom" || !r.Config.BufferRequiredTools || req == nil ||
		req.WebSearchOptions != nil || len(req.Tools) == 0 || (req.N != nil && *req.N != 1) {
		return false
	}
	for _, tool := range req.Tools {
		if tool.Type != "function" || len(tool.Native) != 0 || tool.Function.Name == "" {
			return false
		}
	}
	switch choice := req.ToolChoice.(type) {
	case string:
		return choice == "required"
	case map[string]any:
		fn, _ := choice["function"].(map[string]any)
		name, _ := fn["name"].(string)
		return choice["type"] == "function" && name != "" && slices.ContainsFunc(req.Tools, func(tool dto.ToolCallRequest) bool {
			return tool.Function.Name == name
		})
	}
	return false
}

func (r *recoveryRun) chatRules(structured, stream bool) contentpolicy.Rules {
	rules := r.Content(r.model, structured)
	if !stream {
		return rules
	}
	if !r.Config.BufferStream {
		return nil
	}
	var result contentpolicy.Rules
	for _, rule := range rules {
		if rule.Target == "answer" && slices.Contains(rule.Stages, "final") {
			result = append(result, rule)
		}
	}
	return result
}

func (r *recoveryRun) decide(c *gin.Context, e *types.NewAPIError, a *service.ContentAttempt) service.PolicyDecision {
	d := service.PolicyDecision{Action: "stop", Reason: "non_retryable_error", Source: "channel"}
	if r.Config.Mode == "off" {
		d.Reason = "channel_retry_off"
		return d
	}
	if c.Writer.Written() {
		d.Reason = "downstream_started"
		return d
	}
	if c.Request.Context().Err() != nil {
		d.Reason = "client_canceled"
		return d
	}
	if service.ShouldSkipRetryAfterChannelAffinityFailure(c) {
		d.Reason = "strict_session"
		return d
	}
	cc := service.GetChannelConstraints(c)
	if _, pin, _ := cc.ResolvedPin(); pin || cc.SuppressesRetry() {
		d.Reason = "pinned_channel"
		return d
	}
	code := e.GetErrorCode()
	if types.IsSkipRetryError(e) || service.IsViolationFeeCode(code) || operation_setting.IsAlwaysSkipRetryCode(code) {
		return d
	}
	idx := -1
	if code == service.ContentMatch && a != nil {
		idx = r.Index(a.MatchedRule)
	} else {
		source := service.RelayErrorSource(e)
		if source != "upstream" && source != "transport" {
			return d
		}
		status := c.GetInt("recovery_status")
		// Successful transport status can carry an error in an SSE frame.
		// Use the classified failure without changing the wire audit.
		if status == 0 || status >= 200 && status < 300 {
			status = e.StatusCode
		}
		if channelpolicy.Blocked(status, string(code)) || channelpolicy.Blocked(e.StatusCode, string(code)) {
			d.Reason = "system_retry_exclusion"
			return d
		}
		idx = r.Failure(r.model, status, string(code), e.Error(), source == "transport")
	}
	if idx < 0 {
		d.Reason = "recovery_unmatched"
		return d
	}
	rule := r.Config.Rules[idx]
	d.Rule = rule.Name
	if rule.Effect != "retry" || r.rule >= 0 && r.rule != idx {
		d.Reason = "recovery_stop"
		return d
	}
	r.rule = idx
	if r.step >= len(rule.Steps) || service.RequestPolicy(c).Attempts > r.Config.MaxRetries {
		d.Reason = "attempt_budget_exhausted"
		return d
	}
	step := rule.Steps[r.step]
	r.wait = max(time.Duration(step.Wait(r.attempt))*time.Second, workflowRetryDelay(c.GetString("recovery_retry_after")))
	if r.total+r.wait > time.Duration(r.Config.MaxWait)*time.Second {
		d.Reason = "recovery_wait_limit"
		return d
	}
	r.next = step
	if r.attempt > 0 && step.Action == "target" {
		r.next.Rebuild = false
	}
	r.total += r.wait
	r.attempt++
	if r.attempt == step.Attempts {
		r.step++
		r.attempt = 0
	}
	d.Action, d.Reason, d.WaitMS, d.Target = "retry", "recovery_"+step.Action, r.wait.Milliseconds(), step.Channel
	return d
}

func (r *recoveryRun) selectNext(c *gin.Context) (*model.Channel, *types.NewAPIError) {
	ctx := c.Request.Context()
	if r.wait > 0 {
		timer := time.NewTimer(r.wait)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-ctx.Done():
		}
	}
	if ctx.Err() != nil {
		return nil, types.NewErrorWithStatusCode(ctx.Err(), service.ContentUnavailable, 499, types.ErrOptionWithSkipRetry())
	}
	filters := slices.Clone(service.GetChannelConstraints(c).Filters)
	current := r.visited[len(r.visited)-1]
	var ch *model.Channel
	var err error
	if r.next.Action == "auto" {
		for _, id := range r.visited {
			filters = append(filters, taskdto.ChannelFilter{Kind: taskdto.FilterRejectedResponse, RejectedChannelID: id})
		}
		ch, err = model.GetRandomSatisfiedChannel(r.group, r.model, 0, filters)
		for n := 0; err == nil && ch != nil && (ch.Type == constant.ChannelTypeDraftReview || service.RecoveryCooling(c, ch, r.model)); n++ {
			if n >= 31 || ctx.Err() != nil {
				ch = nil
				break
			}
			filters = append(filters, taskdto.ChannelFilter{Kind: taskdto.FilterRejectedResponse, RejectedChannelID: ch.Id})
			ch, err = model.GetRandomSatisfiedChannel(r.group, r.model, 0, filters)
		}
	} else {
		id := current
		if r.next.Action == "target" {
			id = r.next.Channel
		}
		ch, err = model.CacheGetChannel(id)
		if ch != nil && ch.Id != current && service.RecoveryCooling(c, ch, r.model) {
			ch = nil
		}
	}
	ok := err == nil && ch != nil && ch.Type != constant.ChannelTypeDraftReview && ch.Status == common.ChannelStatusEnabled
	if ok {
		ok, _ = model.ChannelSatisfiesFilters(ch, r.model, filters)
		ok = ok && model.IsChannelEnabledForGroupModel(r.group, r.model, ch.Id) && (ch.Id == current || !slices.Contains(r.visited, ch.Id))
	}
	if !ok {
		service.RequestPolicy(c).AddEvent(service.PolicyEvent{ChannelID: r.next.Channel, Decision: service.PolicyDecision{Action: "stop", Reason: "no_eligible_backup", Source: "channel"}})
		return nil, types.NewErrorWithStatusCode(errors.New("no eligible backup channel available"), service.ContentUnavailable, http.StatusServiceUnavailable, types.ErrOptionWithSkipRetry())
	}
	if ch.Id != current {
		service.StartRecoveryCooldown(c, current, r.model, r.next.Cooldown)
		r.visited = append(r.visited, ch.Id)
	}
	common.SetContextKey(c, constant.ContextKeyChannelOrganization, "")
	if e := middleware.SetupContextForSelectedChannel(c, ch, r.model); e != nil {
		return nil, e
	}
	service.RequestPolicy(c).BeginAttempt(ch, r.group)
	return ch, nil
}
