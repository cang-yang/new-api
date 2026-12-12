package controller

import (
	"bytes"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/gin-gonic/gin"
)

// An explicit, billed playground request. Never run by a background probe.
func TestDraftReview(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		common.ApiError(c, err)
		return
	}
	channel, err := model.GetChannelById(id, false)
	if err != nil || channel.Type != constant.ChannelTypeDraftReview || channel.Status != common.ChannelStatusEnabled {
		common.ApiError(c, errors.New("workflow is not available"))
		return
	}
	var q struct {
		Text string `json:"text"`
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 32<<10)
	if c.ShouldBindJSON(&q) != nil || strings.TrimSpace(q.Text) == "" {
		common.ApiError(c, errors.New("enter a test message"))
		return
	}
	userID := c.GetInt("id")
	user, err := model.GetUserCache(userID)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	group, err := model.GetUserGroup(userID, false)
	if err != nil || !slices.Contains(channel.GetGroups(), group) {
		common.ApiError(c, errors.New("test account group does not have access to this workflow"))
		return
	}
	models := channel.GetModels()
	if len(models) == 0 {
		common.ApiError(c, errors.New("no public model configured"))
		return
	}
	name := models[0]
	if channel.TestModel != nil && slices.Contains(models, *channel.TestModel) {
		name = *channel.TestModel
	}
	body, _ := common.Marshal(gin.H{"model": name, "messages": []gin.H{{"role": "user", "content": q.Text}}})
	rec := httptest.NewRecorder()
	run, _ := gin.CreateTestContext(rec)
	run.Request = httptest.NewRequestWithContext(c.Request.Context(), "POST", "/pg/chat/completions", bytes.NewReader(body))
	run.Request.Header.Set("Content-Type", "application/json")
	defer common.CleanupBodyStorage(run)
	user.WriteContext(run)
	run.Set("id", userID)
	run.Set("token_name", "Workflow test")
	common.SetContextKey(run, constant.ContextKeyUsingGroup, group)
	common.SetContextKey(run, constant.ContextKeyTokenGroup, group)
	requestID := common.NewRequestId()
	run.Set(common.RequestIdKey, requestID)
	if er := middleware.SetupContextForSelectedChannel(run, channel, name); er != nil {
		common.ApiError(c, er)
		return
	}
	Relay(run, types.RelayFormatOpenAI)
	if rec.Code != 200 {
		var response struct {
			Error struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		_ = common.Unmarshal(rec.Body.Bytes(), &response)
		c.JSON(200, gin.H{"success": false, "message": response.Error.Message, "request_id": requestID})
		return
	}
	var response struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	_ = common.Unmarshal(rec.Body.Bytes(), &response)
	var text string
	if len(response.Choices) > 0 {
		text = response.Choices[0].Message.Content
	}
	common.ApiSuccess(c, gin.H{"text": text, "outcome": run.GetString("composite_outcome"), "request_id": requestID, "dispatches": run.GetInt("composite_dispatches")})
}
