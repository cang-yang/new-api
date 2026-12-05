package controller

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/contentpolicy"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
)

func GetRequestPolicy(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"options": model.CurrentRequestPolicy().Options}})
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
		Rule                 contentpolicy.Rule
		Model, Stage, Sample string
		Structured           bool
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 2*contentpolicy.Limit)
	if err := c.ShouldBindJSON(&q); err != nil || len(q.Sample) > contentpolicy.Limit || (q.Stage != "upstream" && q.Stage != "final") {
		c.JSON(400, gin.H{"success": false, "message": "样本或检查位置无效，最多支持 1 MiB"})
		return
	}
	q.Rule.Enabled = true
	p, err := contentpolicy.Compile(contentpolicy.Config{Enabled: true, Rules: []contentpolicy.Rule{q.Rule}})
	if err != nil {
		c.JSON(400, gin.H{"success": false, "message": err.Error()})
		return
	}
	rs := p.Select(q.Model).ForRequest(q.Structured)
	data := gin.H{"in_scope": rs.Needs(q.Stage, false), "matched": false}
	if hits := rs.Preview(q.Stage, []byte(q.Sample)); len(hits) != 0 {
		hit := hits[0] // Preview compiles exactly one rule.
		data["incomplete"], data["matched"] = hit.Incomplete, !hit.Incomplete
		if hit.Excerpt != nil {
			data["excerpt"] = *hit.Excerpt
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
