package controller

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func TestPersonalChatHistoryOwnershipAndClientStages(t *testing.T) {
	db := setupModelListControllerTestDB(t)
	require.NoError(t, db.AutoMigrate(&model.Log{}, &model.AuditTrace{}, &model.AuditBlob{}))
	now := time.Now().Unix()
	for _, l := range []model.Log{{UserId: 1, RequestId: "mine", Type: model.LogTypeConsume, CreatedAt: now}, {UserId: 2, RequestId: "foreign", Type: model.LogTypeConsume, CreatedAt: now}, {UserId: 1, RequestId: "no-body", Type: model.LogTypeError, CreatedAt: now}} {
		require.NoError(t, db.Create(&l).Error)
	}
	source := `{"messages":[{"role":"user","content":"` + strings.Repeat("x", 12000) + ` protected-tail"}]}`
	in, err := model.CreateAuditBlob(&model.AuditBlob{CaptureStage: "client_request", Body: []byte(source), Complete: true})
	require.NoError(t, err)
	out, err := model.CreateAuditBlob(&model.AuditBlob{CaptureStage: "upstream_response", Body: []byte("upstream-private")})
	require.NoError(t, err)
	require.NoError(t, db.Create(&model.AuditTrace{UserId: 1, RequestId: "mine", RequestModel: "client/alias", OriginalRequestBlobId: in.Id, ClientResponseBlobId: out.Id}).Error)
	r := gin.New()
	r.Use(func(c *gin.Context) { c.Set("id", 1) })
	r.GET("/list", GetOwnChatRecordList)
	r.GET("/detail/:request_id", GetOwnChatRecord)
	require.NoError(t, db.Create(&model.AuditTrace{RequestId: "trace-only", Source: "relay", UserId: 1, TokenId: 7, CreatedAt: now * 1000, Status: "failed"}).Error)
	get := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		req := httptest.NewRequest("GET", path, nil)
		req.Header.Set("X-History-Query", "protected-tail")
		r.ServeHTTP(w, req)
		return w
	}
	assert.Equal(t, 404, get("/detail/foreign").Code)
	assert.Contains(t, get("/detail/trace-only").Body.String(), `"failed":true`)
	assert.Equal(t, 400, get("/list?keys=1,bad").Code)
	assert.NotContains(t, get("/list?keys=1,2").Body.String(), `"mine"`)
	result := get("/list")
	require.Equal(t, 200, result.Code)
	assert.Contains(t, result.Body.String(), `"model":"client/alias"`)
	assert.Contains(t, result.Body.String(), "protected-tail")
	assert.Contains(t, result.Body.String(), "no-body")
	assert.Contains(t, result.Body.String(), "trace-only")
	assert.NotContains(t, result.Body.String(), "foreign")
	assert.NotContains(t, result.Body.String(), "upstream-private")
	assert.NotContains(t, result.Body.String(), strings.Repeat("x", 500))
	assert.Contains(t, get("/detail/mine").Body.String(), strings.Repeat("x", 1000))
	assert.NotContains(t, get("/detail/mine").Body.String(), "upstream-private")
}

func TestPersonalChatHistoryNativePreview(t *testing.T) {
	row := historyRecord{Input: `{"conversation":{"id":"chat","unused":"` + strings.Repeat("x", 9000) + `"},"contents":[{"role":"user","parts":[{"text":"` + strings.Repeat("a", 1000) + `原文结尾"}]}]}`}
	compactHistoryRecord(&row, "原文结尾")
	assert.Contains(t, row.Input, "原文结尾")
	assert.Contains(t, row.Input, "chat")
	assert.Less(t, len(row.Input), 1024)
	assert.Empty(t, row.Signatures)
	row = historyRecord{Output: `{"responseId":"native-id","candidates":[{"content":{"parts":[{"thought":true,"text":"private"},{"text":"` + strings.Repeat("x", 35000) + `visible-tail"}]}}]}`}
	compactHistoryRecord(&row, "visible-tail")
	require.Equal(t, "native-id", row.ResponseID)
	require.Contains(t, row.Output, "visible-tail")
	require.NotContains(t, row.Output, "private")
	require.True(t, row.AnswerExcerpt)
}

func TestPersonalChatHistoryReadableReply(t *testing.T) {
	for _, stream := range []bool{false, true} {
		for _, n := range []int{500, 20000} {
			s := strings.Repeat("读", n)
			raw := `{"choices":[{"finish_reason":"stop","message":{"content":"` + s + `"}}]}`
			if stream {
				raw = "data: " + `{"choices":[{"index":0,"finish_reason":"stop","delta":{"content":"` + s + `"}}]}` + "\n\ndata: [DONE]\n"
			}
			row := historyRecord{Output: raw, Complete: true}
			compactHistoryRecord(&row, "")
			require.Equal(t, n > 500, row.AnswerExcerpt)
			require.True(t, row.Complete)
			if n == 500 {
				require.Contains(t, row.Output, s)
			} else {
				require.NotContains(t, row.Output, s)
				require.NotEmpty(t, row.Output)
			}
		}
	}
}

func TestGetBodyAuditReturnsClientResponseCapture(t *testing.T) {
	previousDB := model.DB
	t.Cleanup(func() { model.DB = previousDB })

	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(
		&model.BodyAudit{}, &model.AuditTrace{}, &model.AuditAttempt{},
		&model.AuditWireSend{}, &model.AuditConfigSnapshot{}, &model.AuditBlob{},
	))
	model.DB = db

	require.NoError(t, model.UpsertBodyAudit(&model.BodyAudit{
		RequestId:                   "req-controller-audit",
		ResponseBody:                []byte(`{"provider":"raw"}`),
		ResponseBodySize:            18,
		ClientResponseBody:          []byte(`{"content":"converted"}`),
		ClientResponseBodySize:      23,
		ClientResponseStatus:        http.StatusOK,
		ClientResponseContentType:   "application/json",
		ClientResponseComplete:      true,
		ClientResponseBodyTruncated: false,
	}))
	trace, err := model.GetOrCreateAuditTrace(&model.AuditTrace{
		RequestId: "req-controller-audit", Source: "relay", Status: "succeeded", RequestModel: "client-alias",
	})
	require.NoError(t, err)
	requestBlob, err := model.CreateAuditBlob(&model.AuditBlob{CaptureStage: "upstream_request", Body: []byte(`{"attempt":0}`), Complete: true})
	require.NoError(t, err)
	responseBlob, err := model.CreateAuditBlob(&model.AuditBlob{CaptureStage: "upstream_response", Body: []byte(`{"provider":"raw"}`), Complete: true})
	require.NoError(t, err)
	snapshot, err := model.GetOrCreateAuditConfigSnapshot("attempt", []byte(`{"channel":{"id":9},"overrides":{"header_names":["Authorization"]}}`))
	require.NoError(t, err)
	attempt := &model.AuditAttempt{
		TraceId: trace.Id, AttemptNo: 0, ChannelId: 9, State: "succeeded", HTTPStatus: http.StatusOK,
		RequestBlobId: requestBlob.Id, ResponseBlobId: responseBlob.Id, Complete: true,
		ConfigSnapshotId: snapshot.Id,
	}
	require.NoError(t, model.CreateAuditAttempt(attempt))

	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	context.Params = gin.Params{{Key: "request_id", Value: "req-controller-audit"}}

	GetBodyAudit(context)

	assert.Equal(t, http.StatusOK, recorder.Code)
	var payload struct {
		Success bool                   `json:"success"`
		Data    map[string]interface{} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &payload))
	require.Equal(t, "client-alias", payload.Data["trace"].(map[string]interface{})["request_model"])
	assert.True(t, payload.Success)
	assert.Equal(t, `{"content":"converted"}`, payload.Data["client_response_body"])
	assert.Equal(t, "utf-8", payload.Data["client_response_body_encoding"])
	assert.Equal(t, float64(23), payload.Data["client_response_body_size"])
	assert.Equal(t, float64(http.StatusOK), payload.Data["client_response_status"])
	assert.Equal(t, "application/json", payload.Data["client_response_content_type"])
	assert.Equal(t, true, payload.Data["client_response_complete"])
	attempts, ok := payload.Data["attempts"].([]interface{})
	require.True(t, ok)
	require.Len(t, attempts, 1)
	firstAttempt, ok := attempts[0].(map[string]interface{})
	require.True(t, ok)
	assert.Equal(t, float64(9), firstAttempt["channel_id"])
	assert.Equal(t, `{"attempt":0}`, firstAttempt["request_body"])
	assert.Equal(t, `{"provider":"raw"}`, firstAttempt["response_body"])
	configSnapshot, ok := firstAttempt["config_snapshot"].(map[string]interface{})
	require.True(t, ok)
	assert.Equal(t, snapshot.Digest, configSnapshot["digest"])
	canonical, ok := configSnapshot["canonical_json"].(map[string]interface{})
	require.True(t, ok)
	assert.Contains(t, canonical, "overrides")

	recorder = httptest.NewRecorder()
	context, _ = gin.CreateTestContext(recorder)
	context.Params = gin.Params{{Key: "request_id", Value: "req-controller-audit"}}
	context.Request = httptest.NewRequest(http.MethodGet, "/?include_attempt_bodies=false", nil)

	GetBodyAudit(context)

	require.Equal(t, http.StatusOK, recorder.Code)
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &payload))
	attempts, ok = payload.Data["attempts"].([]interface{})
	require.True(t, ok)
	require.Len(t, attempts, 1)
	firstAttempt, ok = attempts[0].(map[string]interface{})
	require.True(t, ok)
	assert.Empty(t, firstAttempt["request_body"])
	assert.Empty(t, firstAttempt["response_body"])
}

func TestGetBodyAuditLocalFailureIncludesOriginalButNoUpstreamRequest(t *testing.T) {
	previousDB := model.DB
	t.Cleanup(func() { model.DB = previousDB })
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(&model.BodyAudit{}, &model.AuditTrace{}, &model.AuditAttempt{}, &model.AuditWireSend{}, &model.AuditConfigSnapshot{}, &model.AuditBlob{}))
	model.DB = db
	original := []byte(`{"model":"test","messages":[{"role":"user","content":"original"}]}`)
	blob, err := model.CreateAuditBlob(&model.AuditBlob{CaptureStage: "client_request", Body: original, OriginalSize: int64(len(original)), Complete: true})
	require.NoError(t, err)
	_, err = model.GetOrCreateAuditTrace(&model.AuditTrace{RequestId: "local-failure", Source: "relay", Status: "failed", ClientTerminalKind: "not_sent", OriginalRequestBlobId: blob.Id})
	require.NoError(t, err)
	require.NoError(t, model.UpsertBodyAudit(&model.BodyAudit{RequestId: "local-failure", ClientResponseStatus: 400, ClientResponseBody: []byte(`{"error":"local failure"}`), ClientResponseComplete: true}))
	for _, query := range []string{"", "?include_attempt_bodies=false"} {
		recorder := httptest.NewRecorder()
		context, _ := gin.CreateTestContext(recorder)
		context.Request = httptest.NewRequest(http.MethodGet, "/"+query, nil)
		context.Params = gin.Params{{Key: "request_id", Value: "local-failure"}}
		GetBodyAudit(context)
		require.Equal(t, 200, recorder.Code)
		var payload struct {
			Success bool
			Data    bodyAuditDetail
		}
		require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &payload))
		require.True(t, payload.Success)
		require.NotNil(t, payload.Data.OriginalRequest)
		assert.Equal(t, string(original), payload.Data.OriginalRequest.Body)
		assert.Equal(t, int64(len(original)), payload.Data.OriginalRequest.Size)
		assert.Empty(t, payload.Data.RequestBody)
		assert.Empty(t, payload.Data.Attempts)
		assert.Zero(t, payload.Data.ResponseStatus)
	}
}
