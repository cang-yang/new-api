package controller

import (
	"errors"
	"slices"
	"strconv"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/gin-gonic/gin"
	"github.com/tidwall/gjson"
	"github.com/tidwall/sjson"
	"gorm.io/gorm"
)

type replayTarget struct {
	ID              int      `json:"id"`
	Name            string   `json:"name"`
	Models          []string `json:"models"`
	AcceptsOriginal bool     `json:"accepts_original"`
}

func replayGrantDigest(token string, operator int) string {
	if strings.HasPrefix(token, "target:") || strings.HasPrefix(token, "replay:") {
		return confirmationDigest(strconv.Itoa(operator) + ":" + token)
	}
	return confirmationDigest(token)
}
func replayClientBinding(trace *model.AuditTrace, r *clientReplayResources, text *string) string {
	b, _ := common.Marshal([]any{trace.Method, r.route.String(), trace.TokenId, r.token.UserId, r.body.MediaType, confirmationDigest(string(r.body.Body)), text})
	return confirmationDigest(string(b))
}

// Only the last plain user message can change. Never edit a tool continuation,
// a multimodal block or a previous turn by guessing its role.
func replayTextPath(r *clientReplayResources) string {
	switch r.route.Path {
	case "/v1/completions":
		if gjson.GetBytes(r.body.Body, "prompt").Type == gjson.String {
			return "prompt"
		}
	case "/v1/messages", "/v1/chat/completions":
		messages := gjson.GetBytes(r.body.Body, "messages")
		if !messages.IsArray() {
			return ""
		}
		items := messages.Array()
		for i := len(items) - 1; i >= 0; i-- {
			switch items[i].Get("role").String() {
			case "system", "developer":
				continue
			case "user":
				if items[i].Get("content").Type == gjson.String {
					return "messages." + strconv.Itoa(i) + ".content"
				}
			}
			break
		}
	}
	return ""
}

func applyReplayText(r *clientReplayResources, text *string) error {
	if text == nil {
		return nil
	}
	path := replayTextPath(r)
	if path == "" || strings.TrimSpace(*text) == "" || len(*text) > 64<<10 {
		return errors.New("Only a non-empty final text input up to 64 KiB can be edited")
	}
	body, err := sjson.SetBytes(r.body.Body, path, *text)
	if err != nil || gjson.GetBytes(body, path).String() != *text {
		return errors.New("Invalid replay input")
	}
	r.body.Body = body
	return nil
}

func originalReplayTargets(r *clientReplayResources, onlyID int) ([]replayTarget, error) {
	if r.route.Path != "/v1/chat/completions" && r.route.Path != "/v1/messages" && r.route.Path != "/v1/completions" {
		return nil, errors.New("This endpoint supports live routing only")
	}
	for _, field := range []string{"web_search_options", "mcp_servers", "plugins", "computer_use"} {
		if value := gjson.GetBytes(r.body.Body, field); value.Exists() && value.Type != gjson.Null {
			return nil, errors.New("Requests with hosted tools cannot be replayed on another channel")
		}
	}
	for _, tool := range gjson.GetBytes(r.body.Body, "tools").Array() {
		kind := tool.Get("type").String()
		if kind != "function" && !(r.route.Path == "/v1/messages" && (kind == "" || kind == "custom") && tool.Get("input_schema").IsObject()) {
			return nil, errors.New("Requests with hosted tools cannot be replayed on another channel")
		}
	}
	token := r.token
	if token.Status != common.TokenStatusEnabled || (token.ExpiredTime != -1 && token.ExpiredTime <= common.GetTimestamp()) || (!token.UnlimitedQuota && token.RemainQuota <= 0) {
		return nil, errors.New("Original key is no longer available")
	}
	u, err := model.GetUserById(token.UserId, false)
	if err != nil || u.Status != common.UserStatusEnabled {
		return nil, errors.New("Original key is no longer available")
	}
	group := u.Group
	if token.Group != "" {
		if _, ok := service.GetUserUsableGroups(group)[token.Group]; !ok || (token.Group != "auto" && !ratio_setting.ContainsGroupRatio(token.Group)) {
			return nil, errors.New("Original key cannot use this group")
		}
		group = token.Group
	}
	groups := []string{group}
	if group == "auto" {
		configured, err := token.GetAutoGroups()
		if err != nil {
			return nil, err
		}
		groups = service.GetUserAutoGroup(u.Group)
		if len(configured) > 0 {
			groups = service.FilterUserTokenAutoGroups(u.Group, configured)
		}
	}
	rows, err := model.ReplayTargetAbilities(groups, onlyID)
	if err != nil {
		return nil, err
	}
	modelName := gjson.GetBytes(r.body.Body, "model").String()
	limits := token.GetModelLimitsMap()
	allowed := func(name string) bool {
		return !token.ModelLimitsEnabled || middleware.TokenModelLimitAllows(limits, name)
	}
	targets := make([]replayTarget, 0)
	for _, row := range rows {
		original := allowed(modelName) && (row.Model == modelName || row.Model == ratio_setting.RoutingMatchModelName(modelName))
		if !original && !allowed(row.Model) {
			continue
		}
		if len(targets) == 0 || targets[len(targets)-1].ID != row.ChannelId {
			targets = append(targets, replayTarget{ID: row.ChannelId, Name: row.Name})
		}
		last := &targets[len(targets)-1]
		last.AcceptsOriginal = last.AcceptsOriginal || original
		if allowed(row.Model) {
			last.Models = append(last.Models, row.Model)
		}
	}
	return targets, nil
}

func AuditReplayTargets(c *gin.Context) {
	data := gin.H{"channels": []replayTarget{}, "original_channel_id": 0, "model": "", "attempts": []gin.H{}}
	unavailable := func(reason string) {
		data["unavailable_reason"] = reason
		common.ApiSuccess(c, data)
	}
	trace, err := model.GetAuditTraceByRequestId(c.Param("request_id"))
	if errors.Is(err, gorm.ErrRecordNotFound) {
		unavailable("original_client_request_not_captured")
		return
	}
	if err != nil {
		common.ApiError(c, err)
		return
	}
	attempts, err := model.ListAuditAttempts(trace.Id)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	choices := make([]gin.H, 0, len(attempts))
	for _, a := range attempts {
		choices = append(choices, gin.H{"id": a.Id, "channel_id": a.ChannelId, "channel_name": a.ChannelName, "model": a.UpstreamModel, "status": a.HTTPStatus, "captured": a.RequestBlobId != 0})
	}
	data["attempts"], data["final_attempt_id"] = choices, trace.FinalAttemptId
	r, reason, err := loadClientReplayResources(trace)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	if reason != "" {
		unavailable(reason)
		return
	}
	data["model"] = gjson.GetBytes(r.body.Body, "model").String()
	data["text_path"] = replayTextPath(r)
	options, err := originalReplayTargets(r, 0)
	if err != nil {
		unavailable(err.Error())
		return
	}
	original := 0
	if trace.Outcome == "composite" {
		audit, e := model.GetBodyAuditByRequestId(trace.RequestId)
		if e != nil && !errors.Is(e, gorm.ErrRecordNotFound) {
			common.ApiError(c, e)
			return
		}
		if e == nil {
			original = audit.ChannelId
		}
	}
	if trace.Outcome != "composite" && trace.FinalAttemptId > 0 {
		for _, a := range attempts {
			if a.Id == trace.FinalAttemptId {
				original = a.ChannelId
			}
		}
	}
	data["channels"], data["original_channel_id"] = options, original
	common.ApiSuccess(c, data)
}

func prepareExplicitTarget(r *clientReplayResources, id int, override string) (*model.Channel, error) {
	if id <= 0 || len(override) > 255 || strings.TrimSpace(override) != override {
		return nil, errors.New("Invalid replay target")
	}
	targets, err := originalReplayTargets(r, id)
	if err != nil {
		return nil, err
	}
	if len(targets) != 1 {
		return nil, errors.New("Selected replay channel is unavailable")
	}
	if override == "" && !targets[0].AcceptsOriginal || override != "" && !slices.Contains(targets[0].Models, override) {
		return nil, errors.New("Target channel does not accept the selected client model")
	}
	if override != "" {
		body, err := sjson.SetBytes(r.body.Body, "model", override)
		if err != nil {
			return nil, err
		}
		r.body.Body = body
	}
	return model.GetChannelById(id, false)
}
