package controller

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/channelpolicy"
	"github.com/QuantumNous/new-api/pkg/contentpolicy"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
)

func GetRequestPolicy(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"options": model.CurrentRequestPolicy().Options}})
}

func PreviewChannelRecovery(c *gin.Context) {
	var q struct {
		Channel int
		Config  *dto.ChannelRecovery
		Sample  *struct {
			Stage, Model, Code, Text string
			Status                   int
			Structured               bool
		}
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 2*contentpolicy.Limit)
	if c.ShouldBindJSON(&q) != nil || q.Config == nil {
		common.ApiError(c, errors.New("invalid retry configuration"))
		return
	}
	p, err := channelpolicy.Compile(q.Config, q.Channel)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	i, blocked := -1, false
	if s := q.Sample; s != nil && p.Config.Mode == "custom" {
		switch s.Stage {
		case "error", "transport":
			if s.Stage == "error" && (s.Status < 400 || s.Status > 599) {
				common.ApiError(c, errors.New("Enter HTTP errors such as 429, 500-503."))
				return
			}
			i = p.Failure(s.Model, s.Status, s.Code, s.Text, s.Stage == "transport")
			blocked = s.Stage == "error" && channelpolicy.Blocked(s.Status, s.Code)
		case "upstream", "final":
			body, _ := common.Marshal(gin.H{"choices": []gin.H{{"message": gin.H{"role": "assistant", "content": s.Text}, "finish_reason": "stop"}}})
			if len(body) > contentpolicy.Limit {
				common.ApiError(c, errors.New("sample exceeds inspection limit"))
				return
			}
			for _, hit := range p.Content(s.Model, s.Structured).Match(s.Stage, body) {
				if hit.Incomplete {
					continue
				}
				i = p.Index(hit.Name)
				if hit.Action != "observe" {
					break
				}
			}
		default:
			common.ApiError(c, errors.New("invalid sample type"))
			return
		}
	}
	common.ApiSuccess(c, gin.H{"index": i, "blocked": blocked})
}

func UpdateRequestPolicy(c *gin.Context) {
	var request struct {
		Options  map[string]string `json:"options"`
		Previous *string           `json:"previous_content_config"`
	}
	if err := c.ShouldBindJSON(&request); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": err.Error()})
		return
	}
	if err := model.UpdateRequestPolicyOptionsIfCurrent(request.Options, request.Previous); err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, model.ErrContentPolicyChanged) {
			status = http.StatusConflict
		}
		c.JSON(status, gin.H{"success": false, "message": err.Error()})
		return
	}
	GetRequestPolicy(c)
}

func PreviewContentRule(c *gin.Context) {
	var q struct {
		Rule                       contentpolicy.Rule
		Model, Stage, Sample, Mode string
		Structured                 bool
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 2*contentpolicy.Limit)
	if err := c.ShouldBindJSON(&q); err != nil || len(q.Sample) > contentpolicy.Limit || (q.Stage != "upstream" && q.Stage != "final") || (q.Mode != "" && q.Mode != "response" && q.Mode != "condition") {
		c.JSON(400, gin.H{"success": false, "message": "样本或检查位置无效，最多支持 1 MiB"})
		return
	}
	q.Rule.Enabled = true
	// Preview never persists a draft or executes a routing action.
	if q.Rule.Name == "" {
		q.Rule.Name = "Preview"
	}
	body := []byte(q.Sample)
	if q.Mode == "condition" {
		q.Rule.Scope, q.Rule.Models, q.Rule.Stages, q.Rule.StructuredOnly = "all", nil, []string{q.Stage}, false
		if q.Rule.Target == "answer" {
			body, _ = common.Marshal(gin.H{"choices": []gin.H{{"message": gin.H{"content": q.Sample}}}})
		}
	}
	p, err := contentpolicy.Compile(contentpolicy.Config{Enabled: true, Rules: []contentpolicy.Rule{q.Rule}})
	if err != nil {
		c.JSON(400, gin.H{"success": false, "message": err.Error()})
		return
	}
	rs := p.Select(q.Model)
	data := gin.H{"in_scope": false, "matched": false}
	switch {
	case len(rs) == 0:
		data["reason"] = "model"
	case !rs.Needs(q.Stage, false):
		data["reason"] = "stage"
	case len(rs.ForRequest(q.Structured)) == 0:
		data["reason"] = "request_format"
	default:
		data["in_scope"] = true
	}
	if data["in_scope"] == false {
		c.JSON(200, gin.H{"success": true, "data": data})
		return
	}
	if hits := rs.Preview(q.Stage, body); len(hits) != 0 {
		hit := hits[0] // Preview compiles exactly one rule.
		data["incomplete"], data["matched"] = hit.Incomplete, !hit.Incomplete
		if hit.Excerpt != nil {
			data["excerpt"] = *hit.Excerpt
		}
	} else if q.Mode != "condition" && q.Rule.Target == "answer" {
		if reason := contentpolicy.AnswerSampleIssue(body); reason != "" {
			data["reason"] = reason
		}
	}
	c.JSON(200, gin.H{"success": true, "data": data})
}

func ContentCooldowns(c *gin.Context) {
	offset, _ := strconv.ParseInt(c.Query("offset"), 10, 64)
	if offset < 0 || offset > 1000 {
		c.Status(400)
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), time.Second)
	defer cancel()
	rows, more, e := service.ListContentCircuits(ctx, offset)
	if e != nil {
		c.JSON(503, gin.H{"success": false, "message": "共享冷却状态暂不可用"})
		return
	}
	c.JSON(200, gin.H{"success": true, "data": gin.H{"rows": rows, "more": more, "available": common.RedisEnabled && common.RDB != nil}})
}
func UpdateContentCooldown(c *gin.Context) {
	var q struct {
		Model      string
		Channel    int
		Structured bool
		Action     string
	}
	if c.ShouldBindJSON(&q) != nil || !service.ManageContentCircuit(c, q.Model, q.Channel, q.Structured, q.Action) {
		c.JSON(400, gin.H{"success": false, "message": "无法更新：请确认规则仍然有效且共享冷却可用"})
		return
	}
	c.JSON(200, gin.H{"success": true})
}
