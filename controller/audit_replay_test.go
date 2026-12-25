package controller

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/schema"
)

func setupAuditReplayControllerTest(t *testing.T) {
	t.Helper()
	previousDB := model.DB
	t.Cleanup(func() { model.DB = previousDB })
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(
		&model.Channel{}, &model.Token{}, &model.AuditTrace{}, &model.AuditAttempt{},
		&model.AuditBlob{}, &model.AuditConfigSnapshot{}, &model.AuditReplayGrant{},
	))
	model.DB = db
	service.InitHttpClient()
}

func TestClientLevelReplayReentersLoopbackWithCurrentTokenAndIsIdempotent(t *testing.T) {
	setupAuditReplayControllerTest(t)
	token := &model.Token{UserId: 12, Key: "CURRENT-CLIENT-TOKEN", Status: common.TokenStatusEnabled, Name: "replay", UnlimitedQuota: true}
	require.NoError(t, model.DB.Create(token).Error)
	sourceTrace := &model.AuditTrace{
		RequestId: "req-client-source", Source: "relay", Status: "succeeded", UserId: 12, TokenId: token.Id,
		Method: http.MethodPost, Route: "/v1/chat/completions?key=HISTORICAL&alt=sse", RequestModel: "demo",
	}
	require.NoError(t, model.CreateAuditTrace(sourceTrace))
	originalBlob, err := model.CreateAuditBlob(&model.AuditBlob{
		CaptureStage: "client_request", MediaType: "application/json", Complete: true,
		Body: []byte(`{"model":"demo","max_tokens":16,"messages":[{"role":"user","content":"replay me"}]}`),
	})
	require.NoError(t, err)
	assigned, err := model.SetAuditTraceOriginalRequestBlobIfEmpty(sourceTrace.Id, originalBlob.Id)
	require.NoError(t, err)
	require.True(t, assigned)

	callCount := 0
	loopback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		callCount++
		assert.Equal(t, "/v1/chat/completions", r.URL.Path)
		assert.Equal(t, "sse", r.URL.Query().Get("alt"))
		assert.Empty(t, r.URL.Query().Get("key"))
		assert.Equal(t, "Bearer sk-CURRENT-CLIENT-TOKEN", r.Header.Get("Authorization"))
		assert.Empty(t, r.Header.Get("X-Historical-Authorization"))
		body, readErr := io.ReadAll(r.Body)
		require.NoError(t, readErr)
		assert.Equal(t, string(originalBlob.Body), string(body))

		responseBlob, createErr := model.CreateAuditBlob(&model.AuditBlob{
			CaptureStage: "client_response", MediaType: "application/json", Complete: true, Body: []byte(`{"replayed":true}`),
		})
		require.NoError(t, createErr)
		generated := &model.AuditTrace{
			RequestId: "req-client-generated", Source: "relay", Status: "succeeded", UserId: token.UserId,
			TokenId: token.Id, Method: http.MethodPost, Route: r.URL.RequestURI(),
			ClientResponseBlobId: responseBlob.Id, ClientStatus: http.StatusOK,
		}
		require.NoError(t, model.CreateAuditTrace(generated))
		w.Header().Set(common.RequestIdKey, generated.RequestId)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(responseBlob.Body)
	}))
	defer loopback.Close()
	previousLoopback := auditReplayLoopbackBaseURL
	auditReplayLoopbackBaseURL = func() (string, error) { return loopback.URL, nil }
	t.Cleanup(func() { auditReplayLoopbackBaseURL = previousLoopback })

	preview := callAuditReplayHandler(t, PreviewAuditReplay, sourceTrace.RequestId, `{"mode":"client_level"}`)
	assert.Equal(t, true, preview["available"])
	assert.Equal(t, "/v1/chat/completions?alt=sse", preview["target"])
	differences, ok := preview["differences"].([]any)
	require.True(t, ok)
	var queryCredentialChange string
	for _, rawDifference := range differences {
		difference, isMap := rawDifference.(map[string]any)
		if isMap && difference["path"] == "request.query_credentials" {
			queryCredentialChange, _ = difference["change"].(string)
		}
	}
	assert.Equal(t, "historical_credential_query_parameters_removed", queryCredentialChange)
	risks, ok := preview["risks"].([]any)
	require.True(t, ok)
	assert.Contains(t, risks, "re_enters_current_routing_and_billing")
	confirmation := preview["confirmation_token"].(string)
	payload, err := common.Marshal(map[string]any{"confirmation_token": confirmation})
	require.NoError(t, err)
	first := callAuditReplayHandler(t, ExecuteAuditReplay, sourceTrace.RequestId, string(payload))
	second := callAuditReplayHandler(t, ExecuteAuditReplay, sourceTrace.RequestId, string(payload))

	assert.Equal(t, 1, callCount)
	assert.Equal(t, first["replay_trace_id"], second["replay_trace_id"])
	assert.Equal(t, true, second["idempotent_replay"])
	generated, err := model.GetAuditTraceByRequestId("req-client-generated")
	require.NoError(t, err)
	assert.Equal(t, sourceTrace.Id, generated.ReplayOfTraceId)
	assert.Equal(t, "audit_replay_client_level", generated.Source)
}

func TestReplayableAIPathAllowsProviderPrefixesWithoutBroadeningToLookalikes(t *testing.T) {
	for _, testCase := range []struct {
		name   string
		method string
		path   string
		allow  bool
	}{
		{name: "baidu qianfan prefixed chat completions", method: http.MethodPost, path: "/v2/tokenplan/personal/chat/completions", allow: true},
		{name: "prefixed responses", method: http.MethodPost, path: "/gateway/provider/v1/responses", allow: true},
		{name: "prefixed messages", method: http.MethodPost, path: "/gateway/provider/v1/messages", allow: true},
		{name: "lookalike endpoint", method: http.MethodPost, path: "/v2/tokenplan/personal/chat/completions-export", allow: false},
		{name: "suffix followed by side effect", method: http.MethodPost, path: "/v2/tokenplan/personal/chat/completions/delete", allow: false},
		{name: "management prefix", method: http.MethodPost, path: "/admin/chat/completions", allow: false},
		{name: "path traversal", method: http.MethodPost, path: "/admin/../chat/completions", allow: false},
		{name: "non inference path", method: http.MethodPost, path: "/v2/tokenplan/personal/keys/delete", allow: false},
		{name: "non post", method: http.MethodDelete, path: "/v2/tokenplan/personal/chat/completions", allow: false},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			assert.Equal(t, testCase.allow, isReplayableAIPath(testCase.method, testCase.path))
		})
	}
}

func TestAuditReplayLoopbackClientIgnoresProxyAndBlocksNonLoopbackDial(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	loopback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer loopback.Close()

	client := newAuditReplayLoopbackHTTPClient()
	defer client.CloseIdleConnections()
	transport, ok := client.Transport.(*http.Transport)
	require.True(t, ok)
	assert.Nil(t, transport.Proxy)

	response, err := client.Get(loopback.URL)
	require.NoError(t, err)
	response.Body.Close()
	assert.Equal(t, http.StatusNoContent, response.StatusCode)

	_, err = client.Get("http://192.0.2.1/")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "blocked non-loopback")
}

func TestClientLevelPreviewRejectsMissingCurrentToken(t *testing.T) {
	setupAuditReplayControllerTest(t)
	trace := &model.AuditTrace{
		RequestId: "req-client-missing-token", Source: "relay", Status: "succeeded", TokenId: 999,
		Method: http.MethodPost, Route: "/v1/chat/completions",
	}
	require.NoError(t, model.CreateAuditTrace(trace))
	blob, err := model.CreateAuditBlob(&model.AuditBlob{
		CaptureStage: "client_request", MediaType: "application/json", Complete: true,
		Body: []byte(`{"model":"demo","messages":[]}`),
	})
	require.NoError(t, err)
	assigned, err := model.SetAuditTraceOriginalRequestBlobIfEmpty(trace.Id, blob.Id)
	require.NoError(t, err)
	require.True(t, assigned)

	data := callAuditReplayHandler(t, PreviewAuditReplay, trace.RequestId, `{"mode":"client_level"}`)
	assert.Equal(t, false, data["available"])
	assert.Equal(t, "current_token_not_found", data["unavailable_reason"])
	assert.Empty(t, data["confirmation_token"])
}

func TestClientLevelPreviewRejectsUnsafeHistoricalRequest(t *testing.T) {
	for _, testCase := range []struct {
		name   string
		route  string
		body   string
		reason string
	}{
		{name: "non AI route", route: "/api/user/delete", body: `{"model":"demo"}`, reason: "non_ai_or_side_effecting_path"},
		{name: "credential in body", route: "/v1/chat/completions", body: `{"model":"demo","secret":"HISTORICAL"}`, reason: "historical_credentials_in_request_body"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			setupAuditReplayControllerTest(t)
			token := &model.Token{UserId: 12, Key: "CURRENT", Status: common.TokenStatusEnabled, UnlimitedQuota: true}
			require.NoError(t, model.DB.Create(token).Error)
			trace := &model.AuditTrace{
				RequestId: "req-client-unsafe-" + strings.ReplaceAll(testCase.name, " ", "-"),
				Source:    "relay", Status: "succeeded", UserId: token.UserId, TokenId: token.Id,
				Method: http.MethodPost, Route: testCase.route,
			}
			require.NoError(t, model.CreateAuditTrace(trace))
			blob, err := model.CreateAuditBlob(&model.AuditBlob{
				CaptureStage: "client_request", MediaType: "application/json", Complete: true, Body: []byte(testCase.body),
			})
			require.NoError(t, err)
			assigned, err := model.SetAuditTraceOriginalRequestBlobIfEmpty(trace.Id, blob.Id)
			require.NoError(t, err)
			require.True(t, assigned)

			data := callAuditReplayHandler(t, PreviewAuditReplay, trace.RequestId, `{"mode":"client_level"}`)
			assert.Equal(t, false, data["available"])
			assert.Equal(t, testCase.reason, data["unavailable_reason"])
			assert.Empty(t, data["confirmation_token"])
		})
	}
}

func callAuditReplayHandler(t *testing.T, handler gin.HandlerFunc, requestId, payload string) map[string]any {
	t.Helper()
	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	context.Request = httptest.NewRequest(http.MethodPost, "/", strings.NewReader(payload))
	context.Request.Header.Set("Content-Type", "application/json")
	context.Params = gin.Params{{Key: "request_id", Value: requestId}}
	handler(context)
	require.Equal(t, http.StatusOK, recorder.Code)
	var envelope struct {
		Success bool           `json:"success"`
		Message string         `json:"message"`
		Data    map[string]any `json:"data"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &envelope))
	require.True(t, envelope.Success, envelope.Message)
	return envelope.Data
}

func TestAuditReplayMissingTraceIsAnUnavailableState(t *testing.T) {
	setupAuditReplayControllerTest(t)
	targets := callAuditReplayHandler(t, AuditReplayTargets, "no-such-trace", "")
	require.Equal(t, "original_client_request_not_captured", targets["unavailable_reason"])
	require.Empty(t, targets["channels"])
	require.Empty(t, callAuditReplayHandler(t, AuditReplayHistory, "no-such-trace", "")["runs"])
	for _, mode := range []string{"client_pinned", "client_level", "exact_upstream"} {
		preview := callAuditReplayHandler(t, PreviewAuditReplay, "no-such-trace", `{"mode":"`+mode+`"}`)
		assert.Equal(t, false, preview["available"])
		assert.Empty(t, preview["confirmation_token"])
		assert.NotEmpty(t, preview["unavailable_reason"])
	}
}

func TestAuditReplayClientModeClearlyUnavailableWithoutOriginalCapture(t *testing.T) {
	setupAuditReplayControllerTest(t)
	trace := &model.AuditTrace{RequestId: "req-no-client", Source: "relay", Status: "succeeded"}
	require.NoError(t, model.CreateAuditTrace(trace))

	data := callAuditReplayHandler(t, PreviewAuditReplay, trace.RequestId, `{"mode":"client_level"}`)
	assert.Equal(t, false, data["available"])
	assert.Equal(t, "original_client_request_not_captured", data["unavailable_reason"])
	assert.Empty(t, data["confirmation_token"])
}

func TestExactUpstreamReplayUsesCurrentChannelCredentialAndIsIdempotent(t *testing.T) {
	setupAuditReplayControllerTest(t)
	var callCount int
	var receivedAuthorization string
	var receivedBody string
	var receivedRequestURI string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		callCount++
		receivedAuthorization = r.Header.Get("Authorization")
		receivedRequestURI = r.URL.RequestURI()
		body, err := io.ReadAll(r.Body)
		require.NoError(t, err)
		receivedBody = string(body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer upstream.Close()

	baseURL := upstream.URL
	channel := &model.Channel{
		Type: constant.ChannelTypeCustom, Name: "replay-current-channel",
		Key: "CURRENT-CHANNEL-KEY", BaseURL: &baseURL, Models: "demo", Group: "default",
	}
	require.NoError(t, model.DB.Create(channel).Error)
	trace := &model.AuditTrace{RequestId: "req-exact", Source: "relay", Status: "succeeded", CreatedAt: 10}
	require.NoError(t, model.CreateAuditTrace(trace))
	original, err := model.CreateAuditBlob(&model.AuditBlob{
		CaptureStage: "client_request", MediaType: "application/json",
		Body: []byte(`{"model":"demo","max_tokens":64,"messages":[{"role":"user","content":"` + strings.Repeat("hello ", 500) + `"}]}`), Complete: true,
	})
	require.NoError(t, err)
	linked, err := model.SetAuditTraceOriginalRequestBlobIfEmpty(trace.Id, original.Id)
	require.NoError(t, err)
	require.True(t, linked)
	requestBlob, err := model.CreateAuditCapture(&model.AuditBlob{
		CaptureStage: "upstream_request", MediaType: "application/json", Body: original.Body, Complete: true,
	}, original)
	require.NoError(t, err)
	require.Zero(t, requestBlob.StoredSize)
	attempt := &model.AuditAttempt{
		TraceId: trace.Id, AttemptNo: 0, ChannelId: channel.Id,
		ChannelType: channel.Type, UpstreamModel: "demo", Method: http.MethodPost,
		Target:               "https://qianfan.baidubce.com/v2/tokenplan/personal/chat/completions?api_key=HISTORICAL&alt=sse",
		RequestBlobId:        requestBlob.Id,
		State:                "succeeded",
		SanitizedHeadersJson: []byte(`{"Authorization":"Bearer HISTORICAL-KEY"}`),
	}
	require.NoError(t, model.CreateAuditAttempt(attempt))

	preview := callAuditReplayHandler(t, PreviewAuditReplay, trace.RequestId,
		`{"mode":"exact_upstream","attempt_id":`+strconv.FormatInt(attempt.Id, 10)+`}`)
	assert.Equal(t, true, preview["available"])
	assert.NotContains(t, preview["target"], "HISTORICAL")
	confirmation, ok := preview["confirmation_token"].(string)
	require.True(t, ok)
	require.NotEmpty(t, confirmation)
	var storedGrant model.AuditReplayGrant
	require.NoError(t, model.DB.First(&storedGrant).Error)
	assert.NotEqual(t, confirmation, storedGrant.TokenDigest)
	assert.Equal(t, replayGrantDigest(confirmation, 0), storedGrant.TokenDigest)

	payload, err := common.Marshal(map[string]any{"confirmation_token": confirmation})
	require.NoError(t, err)
	first := callAuditReplayHandler(t, ExecuteAuditReplay, trace.RequestId, string(payload))
	second := callAuditReplayHandler(t, ExecuteAuditReplay, trace.RequestId, string(payload))

	assert.Equal(t, 1, callCount, "reusing a confirmation must not send a second request")
	assert.Equal(t, "Bearer CURRENT-CHANNEL-KEY", receivedAuthorization)
	assert.Equal(t, "/v2/tokenplan/personal/chat/completions?alt=sse", receivedRequestURI)
	assert.Equal(t, string(requestBlob.Body), receivedBody)
	assert.Equal(t, float64(http.StatusOK), first["response_status"])
	assert.Equal(t, first["replay_trace_id"], second["replay_trace_id"])
	assert.Equal(t, true, second["idempotent_replay"])

	replayTraceId := int64(first["replay_trace_id"].(float64))
	var replayTrace model.AuditTrace
	require.NoError(t, model.DB.First(&replayTrace, replayTraceId).Error)
	assert.Equal(t, trace.Id, replayTrace.ReplayOfTraceId)
	assert.Equal(t, http.StatusOK, replayTrace.ClientStatus)
	assert.Equal(t, "succeeded", replayTrace.Outcome)
	assert.NotZero(t, replayTrace.PolicySnapshotId)
	var snapshot model.AuditConfigSnapshot
	require.NoError(t, model.DB.First(&snapshot, replayTrace.PolicySnapshotId).Error)
	assert.NotContains(t, string(snapshot.CanonicalJson), "CURRENT-CHANNEL-KEY")
	assert.NotContains(t, string(snapshot.CanonicalJson), "HISTORICAL-KEY")
	require.NoError(t, model.DB.AutoMigrate(&model.AuditWireSend{}))
	require.NoError(t, model.DeleteAuditTracesBefore(20))
	_, attempts, blobs, err := model.GetAuditTraceBundleByRequestId(replayTrace.RequestId)
	require.NoError(t, err)
	require.Len(t, attempts, 1)
	assert.Equal(t, original.Body, blobs[attempts[0].RequestBlobId].Body)
}

func TestExactUpstreamReplayRejectsMissingCurrentCustomChannelCredentialWithoutSending(t *testing.T) {
	setupAuditReplayControllerTest(t)
	callCount := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		callCount++
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()
	baseURL := upstream.URL
	channel := &model.Channel{Type: constant.ChannelTypeCustom, Name: "missing-current-key", Key: "", BaseURL: &baseURL}
	require.NoError(t, model.DB.Create(channel).Error)
	trace := &model.AuditTrace{RequestId: "req-exact-missing-current-key", Source: "relay", Status: "succeeded"}
	require.NoError(t, model.CreateAuditTrace(trace))
	requestBlob, err := model.CreateAuditBlob(&model.AuditBlob{
		CaptureStage: "upstream_request", MediaType: "application/json", Body: []byte(`{"model":"demo"}`), Complete: true,
	})
	require.NoError(t, err)
	attempt := &model.AuditAttempt{
		TraceId: trace.Id, AttemptNo: 0, ChannelId: channel.Id, ChannelType: channel.Type,
		RequestModel: "demo", UpstreamModel: "demo", Method: http.MethodPost,
		Target: "https://qianfan.baidubce.com/v2/tokenplan/personal/chat/completions", RequestBlobId: requestBlob.Id,
	}
	require.NoError(t, model.CreateAuditAttempt(attempt))

	preview := callAuditReplayHandler(t, PreviewAuditReplay, trace.RequestId,
		`{"mode":"exact_upstream","attempt_id":`+strconv.FormatInt(attempt.Id, 10)+`}`)
	confirmation, ok := preview["confirmation_token"].(string)
	require.True(t, ok)
	payload, err := common.Marshal(map[string]any{"confirmation_token": confirmation})
	require.NoError(t, err)
	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	context.Request = httptest.NewRequest(http.MethodPost, "/", strings.NewReader(string(payload)))
	context.Params = gin.Params{{Key: "request_id", Value: trace.RequestId}}
	ExecuteAuditReplay(context)

	var envelope struct {
		Success bool   `json:"success"`
		Message string `json:"message"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &envelope))
	assert.False(t, envelope.Success)
	assert.Equal(t, "current channel credentials are unavailable", envelope.Message)
	assert.Zero(t, callCount)
}

func TestExactUpstreamReplayRejectsNonAIPathBeforeIssuingConfirmation(t *testing.T) {
	setupAuditReplayControllerTest(t)
	baseURL := "https://provider.example"
	channel := &model.Channel{Type: constant.ChannelTypeOpenAI, Name: "unsafe", Key: "key", BaseURL: &baseURL}
	require.NoError(t, model.DB.Create(channel).Error)
	trace := &model.AuditTrace{RequestId: "req-unsafe", Source: "relay", Status: "succeeded"}
	require.NoError(t, model.CreateAuditTrace(trace))
	blob, err := model.CreateAuditBlob(&model.AuditBlob{CaptureStage: "upstream_request", Body: []byte(`{}`), Complete: true})
	require.NoError(t, err)
	attempt := &model.AuditAttempt{TraceId: trace.Id, AttemptNo: 0, ChannelId: channel.Id, Method: http.MethodPost, Target: "https://old.example/admin/delete", RequestBlobId: blob.Id}
	require.NoError(t, model.CreateAuditAttempt(attempt))

	data := callAuditReplayHandler(t, PreviewAuditReplay, trace.RequestId,
		`{"mode":"exact_upstream","attempt_id":`+strconv.FormatInt(attempt.Id, 10)+`}`)
	assert.Equal(t, false, data["available"])
	assert.Equal(t, "non_ai_or_side_effecting_path", data["unavailable_reason"])
	assert.Empty(t, data["confirmation_token"])
}

func TestExactUpstreamReplayRejectsHistoricalCredentialInBodyWithoutSending(t *testing.T) {
	setupAuditReplayControllerTest(t)
	callCount := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		callCount++
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()
	baseURL := upstream.URL
	channel := &model.Channel{Type: constant.ChannelTypeOpenAI, Name: "credential-body", Key: "CURRENT", BaseURL: &baseURL}
	require.NoError(t, model.DB.Create(channel).Error)
	trace := &model.AuditTrace{RequestId: "req-credential-body", Source: "relay", Status: "succeeded"}
	require.NoError(t, model.CreateAuditTrace(trace))
	blob, err := model.CreateAuditBlob(&model.AuditBlob{
		CaptureStage: "upstream_request", MediaType: "application/json", Complete: true,
		Body: []byte(`{"model":"demo","metadata":{"access_token":"HISTORICAL"}}`),
	})
	require.NoError(t, err)
	attempt := &model.AuditAttempt{
		TraceId: trace.Id, AttemptNo: 0, ChannelId: channel.Id, ChannelType: channel.Type,
		Method: http.MethodPost, Target: "https://old.example/v1/chat/completions", RequestBlobId: blob.Id,
	}
	require.NoError(t, model.CreateAuditAttempt(attempt))

	data := callAuditReplayHandler(t, PreviewAuditReplay, trace.RequestId,
		`{"mode":"exact_upstream","attempt_id":`+strconv.FormatInt(attempt.Id, 10)+`}`)
	assert.Equal(t, false, data["available"])
	assert.Equal(t, "historical_credentials_in_request_body", data["unavailable_reason"])
	assert.Empty(t, data["confirmation_token"])
	assert.Zero(t, callCount)
}

func TestExecuteAuditReplayReturnsExplicitExpiredConfirmationError(t *testing.T) {
	setupAuditReplayControllerTest(t)
	trace := &model.AuditTrace{RequestId: "req-expired-confirmation", Source: "relay", Status: "succeeded"}
	require.NoError(t, model.CreateAuditTrace(trace))
	confirmation := "expired-confirmation"
	require.NoError(t, model.CreateAuditReplayGrant(&model.AuditReplayGrant{
		TokenDigest: confirmationDigest(confirmation), TraceId: trace.Id,
		Mode: auditReplayModeExactUpstream, State: "prepared", ExpiresAt: time.Now().Add(-time.Minute).UnixMilli(),
	}))

	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	context.Request = httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"confirmation_token":"`+confirmation+`"}`))
	context.Params = gin.Params{{Key: "request_id", Value: trace.RequestId}}
	ExecuteAuditReplay(context)

	var envelope struct {
		Success bool   `json:"success"`
		Message string `json:"message"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &envelope))
	assert.False(t, envelope.Success)
	assert.Equal(t, "replay confirmation expired; request a new preview", envelope.Message)
}

func TestReadAuditReplayResponsePreservesObservedSizeWhenTruncated(t *testing.T) {
	stored, observedSize, truncated, err := readAuditReplayResponse(strings.NewReader("12345"), 4)
	require.NoError(t, err)
	assert.Equal(t, "1234", string(stored))
	assert.Equal(t, int64(5), observedSize)
	assert.True(t, truncated)
}

func TestAuditReplayDiagnosticRunsDistributorWithoutFallback(t *testing.T) {
	require.NoError(t, i18n.Init())
	setupAuditReplayControllerTest(t)
	require.NoError(t, model.DB.AutoMigrate(&model.Ability{}, &model.ChannelAdaptationVersion{}))
	old := common.MemoryCacheEnabled
	common.MemoryCacheEnabled = true
	t.Cleanup(func() { common.MemoryCacheEnabled = old })
	base := "https://upstream.invalid"
	ch := model.Channel{Type: constant.ChannelTypeOpenAI, Name: "pinned", Key: "test", BaseURL: &base, Group: "default", Models: "demo"}
	require.NoError(t, model.DB.Create(&ch).Error)
	require.NoError(t, model.DB.Create(&model.Ability{Group: "default", Model: "demo", ChannelId: ch.Id, Enabled: true}).Error)
	model.InitChannelCache()
	for _, tc := range []struct {
		group, model string
		limit        bool
		status       int
	}{{"default", "demo", false, 200}, {"other", "demo", false, 403}, {"default", "not-available", false, 403}, {"default", "demo", true, 403}} {
		engine := gin.New()
		engine.POST("/v1/chat/completions", func(c *gin.Context) {
			common.SetContextKey(c, constant.ContextKeyUsingGroup, tc.group)
			common.SetContextKey(c, constant.ContextKeyTokenModelLimitEnabled, tc.limit)
			middleware.Distribute()(c)
		}, func(c *gin.Context) {
			assert.Equal(t, ch.Id, c.GetInt("channel_id"))
			assert.True(t, service.GetChannelConstraints(c).SuppressesRetry())
			c.String(200, "pinned")
		})
		req := httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(`{"model":"`+tc.model+`","messages":[]}`))
		req.Header.Set("Content-Type", "application/json")
		res := dispatchPinnedAuditReplay(engine, req, ch.Id)
		assert.Equal(t, tc.status, res.StatusCode)
		res.Body.Close()
	}
}

func TestAuditReplaySeriesAndStreamBoundaries(t *testing.T) {
	complete, reason := replayOutcome(200, "text/event-stream", []byte("data: {\"error\":{\"message\":\"failed\"}}\n\ndata: [DONE]\n\n"), false, nil)
	assert.True(t, complete)
	assert.NotEmpty(t, reason)
	_, reason = replayOutcome(200, "application/json", []byte(`{"error":{"message":"failed"}}`), false, nil)
	assert.NotEmpty(t, reason)
	_, reason = replayOutcome(200, "application/json", []byte(`{"choices":[{"message":{"content":"error"}}]}`), false, nil)
	assert.Empty(t, reason)
	assert.True(t, replayAllowsSeries("/v1/chat/completions", []byte(`{"model":"m","tools":[{"type":"function"}]}`)))
	assert.False(t, replayAllowsSeries("/v1/chat/completions", []byte(`{"tools":[{"type":"computer_use"}]}`)))
	assert.False(t, replayAllowsSeries("/v1/responses", []byte(`{"model":"m"}`)))
	assert.False(t, replayStreamTerminal("text/event-stream", []byte(": ping\n\ndata: {\"text\":\"[DONE]\"}\n\n")))
	assert.True(t, replayStreamTerminal("text/event-stream", []byte("data: [DONE]\r\n\r\n")))
}

func TestAuditReplayCrossChannelUsesOnlyClientCapture(t *testing.T) {
	setupAuditReplayControllerTest(t)
	require.NoError(t, model.DB.AutoMigrate(&model.User{}, &model.Ability{}))
	u := &model.User{Username: "replay-owner", Group: "default", Status: common.UserStatusEnabled}
	require.NoError(t, model.DB.Create(u).Error)
	token := &model.Token{UserId: u.Id, Key: "sample-only", Group: "", UnlimitedQuota: true, ExpiredTime: -1, Status: common.TokenStatusEnabled}
	require.NoError(t, model.DB.Create(token).Error)
	b := &model.Channel{Name: "new B", Key: "not-returned", Models: "demo,alternate", Group: "default"}
	require.NoError(t, model.DB.Create(b).Error)
	for _, m := range []string{"demo", "alternate"} {
		require.NoError(t, model.DB.Create(&model.Ability{Group: "default", Model: m, ChannelId: b.Id, Enabled: true}).Error)
	}
	raw := `{"model":"demo", "messages":[{"role":"user","content":"client only"}],"temperature":0,"tools":[{"type":"function","function":{"name":"T"}}]}`
	blob, err := model.CreateAuditBlob(&model.AuditBlob{MediaType: "application/json", CaptureStage: "client_request", Complete: true, Body: []byte(raw)})
	require.NoError(t, err)
	trace := &model.AuditTrace{RequestId: "cross", Method: "POST", Route: "/v1/chat/completions", TokenId: token.Id, UserId: u.Id, OriginalRequestBlobId: blob.Id, RequestModel: "demo"}
	require.NoError(t, model.CreateAuditTrace(trace))
	a, err := model.CreateAuditBlob(&model.AuditBlob{Complete: true, CaptureStage: "upstream_request", Body: []byte(`{"tools":["A1"]}`)})
	require.NoError(t, err)
	require.NoError(t, model.CreateAuditAttempt(&model.AuditAttempt{TraceId: trace.Id, ChannelId: b.Id + 1, RequestBlobId: a.Id}))
	for _, override := range []string{"", "alternate"} {
		options := gin.H{"mode": "client_pinned", "target_channel_id": b.Id, "model_override": override}
		if override != "" {
			options["user_text"] = "edited only"
		}
		req, _ := common.Marshal(options)
		preview := callAuditReplayHandler(t, PreviewAuditReplay, trace.RequestId, string(req))
		require.True(t, preview["available"].(bool), "%v", preview)
		require.NotZero(t, preview["run_id"])
		execPayload, _ := common.Marshal(gin.H{"confirmation_token": preview["confirmation_token"], "user_text": options["user_text"]})
		// A different admin cannot consume (or invalidate) the confirmation.
		foreignRec := httptest.NewRecorder()
		foreign, _ := gin.CreateTestContext(foreignRec)
		foreign.Set("id", 99)
		foreign.Request = httptest.NewRequest("POST", "/", bytes.NewReader(execPayload))
		foreign.Params = gin.Params{{Key: "request_id", Value: trace.RequestId}}
		ExecuteAuditReplay(foreign)
		assert.Contains(t, foreignRec.Body.String(), "confirmation does not match")
		calls := 0
		for range 2 {
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Set("audit_replay_engine", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				require.Equal(t, b.Id, service.AuditReplayChannel(&gin.Context{Request: r}))
				require.Equal(t, "/v1/chat/completions", r.URL.String())
				require.Equal(t, r.RequestURI, r.URL.String())
				body, err := io.ReadAll(r.Body)
				require.NoError(t, err)
				expected := raw
				if override != "" {
					expected = strings.Replace(raw, `"demo"`, `"alternate"`, 1)
					expected = strings.Replace(expected, "client only", "edited only", 1)
				}
				assert.Equal(t, expected, string(body))
				// Exercise the actual preset compiler at B's gateway input, not
				// a second pass over the captured upstream request from A.
				var original dto.GeneralOpenAIRequest
				require.NoError(t, common.Unmarshal(body, &original))
				config := dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"main","role":"system","content":"B1 directive"},{"identifier":"chatHistory","marker":true}],"prompt_order":[{"character_id":100001,"order":[{"identifier":"main","enabled":true},{"identifier":"chatHistory","enabled":true}]}]}`)}
				compiled, _, err := service.CompileSillyTavernPreset(&config, &original, service.SillyTavernContext{})
				require.NoError(t, err)
				payload, err := common.Marshal(compiled)
				require.NoError(t, err)
				assert.Contains(t, string(payload), "B1 directive")
				assert.Contains(t, string(payload), `"name":"T"`)
				assert.NotContains(t, string(payload), "A1")
				generated := &model.AuditTrace{RequestId: "generated-" + override, TokenId: token.Id, Method: "POST", Route: r.URL.RequestURI(), Status: "succeeded"}
				require.NoError(t, model.CreateAuditTrace(generated))
				w.Header().Set(common.RequestIdKey, generated.RequestId)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"B"}}]}`))
			}))
			c.Request = httptest.NewRequest("POST", "/", bytes.NewReader(execPayload))
			c.Params = gin.Params{{Key: "request_id", Value: trace.RequestId}}
			ExecuteAuditReplay(c)
		}
		assert.Equal(t, 1, calls)
		var stored model.AuditReplayGrant
		require.NoError(t, model.DB.Last(&stored).Error)
		assert.Equal(t, "completed", stored.State)
		assert.Equal(t, b.Id, stored.TargetChannelId)
		assert.EqualValues(t, stored.Id, preview["run_id"])
	}
	original, err := model.GetAuditBlob(blob.Id)
	require.NoError(t, err)
	require.Equal(t, raw, string(original.Body))
	targets := callAuditReplayHandler(t, AuditReplayTargets, trace.RequestId, "")
	require.Equal(t, "messages.0.content", targets["text_path"])
	require.Len(t, targets["attempts"], 1)
	require.Len(t, targets["channels"], 1)
	denied := callAuditReplayHandler(t, PreviewAuditReplay, trace.RequestId, `{"mode":"client_pinned","target_channel_id":`+strconv.Itoa(b.Id)+`}`)
	rejected, _ := common.Marshal(gin.H{"confirmation_token": denied["confirmation_token"]})
	response := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(response)
	ctx.Request = httptest.NewRequest("POST", "/", bytes.NewReader(rejected))
	ctx.Params = gin.Params{{Key: "request_id", Value: trace.RequestId}}
	ctx.Set("audit_replay_engine", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set(common.RequestIdKey, "rejected-before-relay")
		http.Error(w, "private details", 403)
	}))
	ExecuteAuditReplay(ctx)
	assert.Contains(t, response.Body.String(), `"response_status":403`)
	assert.NotContains(t, response.Body.String(), "private details")
	req, _ := common.Marshal(gin.H{"mode": "client_pinned", "target_channel_id": b.Id, "user_text": "approved"})
	preview := callAuditReplayHandler(t, PreviewAuditReplay, trace.RequestId, string(req))
	changed, _ := common.Marshal(gin.H{"confirmation_token": preview["confirmation_token"], "user_text": "different"})
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest("POST", "/", bytes.NewReader(changed))
	c.Params = gin.Params{{Key: "request_id", Value: trace.RequestId}}
	c.Set("audit_replay_engine", http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Fatal("modified input must not be sent")
	}))
	ExecuteAuditReplay(c)
	assert.Contains(t, rec.Body.String(), "configuration changed")
	// A real upstream capture is not a substitute when the source is gone.
	require.NoError(t, model.DB.Model(trace).Update("original_request_blob_id", 0).Error)
	req, _ = common.Marshal(gin.H{"mode": "client_pinned", "target_channel_id": b.Id})
	missing := callAuditReplayHandler(t, PreviewAuditReplay, trace.RequestId, string(req))
	assert.Equal(t, "original_client_request_not_captured", missing["unavailable_reason"])
}

func TestAuditReplayReadOneStageWithoutLegacyLog(t *testing.T) {
	setupAuditReplayControllerTest(t)
	blob, err := model.CreateAuditBlob(&model.AuditBlob{CaptureStage: "client_request", MediaType: "application/json", Body: []byte(`{"input":"original"}`), Complete: true})
	require.NoError(t, err)
	trace := &model.AuditTrace{RequestId: "source", Source: "relay", Status: "succeeded", OriginalRequestBlobId: blob.Id}
	require.NoError(t, model.CreateAuditTrace(trace))
	other := &model.AuditAttempt{TraceId: trace.Id + 1, RequestBlobId: blob.Id}
	require.NoError(t, model.CreateAuditAttempt(other))
	get := func(url string) (bool, map[string]any) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, url, nil)
		c.Params = gin.Params{{Key: "request_id", Value: trace.RequestId}}
		ReadAuditReplayCapture(c)
		var env struct {
			Success bool
			Data    map[string]any
		}
		require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &env))
		return env.Success, env.Data
	}
	ok, capture := get("/?stage=original_request")
	require.True(t, ok)
	assert.Equal(t, `{"input":"original"}`, capture["body"])
	assert.Equal(t, true, capture["request"])
	ok, capture = get("/?stage=client_response_body")
	assert.True(t, ok)
	assert.Nil(t, capture)
	ok, capture = get("/?stage=request_body&attempt=" + strconv.FormatInt(other.Id, 10))
	assert.False(t, ok)
	assert.Empty(t, capture)
}

func TestAuditReplayHistoryDatabases(t *testing.T) {
	for _, dialect := range []string{"sqlite", "mysql", "postgres"} {
		t.Run(dialect, func(t *testing.T) {
			var d gorm.Dialector = sqlite.Open(":memory:")
			if dialect != "sqlite" {
				dsn := os.Getenv("TEST_" + strings.ToUpper(dialect) + "_DSN")
				if dsn == "" {
					t.Skip("dedicated CI database not configured")
				}
				if dialect == "mysql" {
					d = mysql.Open(dsn)
				} else {
					d = postgres.Open(dsn)
				}
			}
			db, e := gorm.Open(d, &gorm.Config{NamingStrategy: schema.NamingStrategy{TablePrefix: "replay_history_test_"}})
			require.NoError(t, e)
			pool, e := db.DB()
			require.NoError(t, e)
			pool.SetMaxOpenConns(1)
			defer pool.Close()
			old := model.DB
			model.DB = db
			defer func() { model.DB = old }()
			for _, v := range []any{&model.AuditTrace{}, &model.AuditReplayGrant{}, &model.Channel{}, &model.Ability{}} {
				require.False(t, db.Migrator().HasTable(v))
				require.NoError(t, db.AutoMigrate(v))
				defer db.Migrator().DropTable(v)
			}
			versionQuery := "select version()"
			if dialect == "sqlite" {
				versionQuery = "select sqlite_version()"
			}
			var version string
			require.NoError(t, db.Raw(versionQuery).Scan(&version).Error)
			t.Log(dialect, version)
			// Recreate the previous grant shape in this disposable test table.
			// Existing receipts must remain readable after two startup migrations.
			grants := db.NamingStrategy.TableName("AuditReplayGrant")
			for _, column := range []string{"target_channel_id", "target_channel_name", "model_override", "client_input_digest", "operator_id"} {
				require.NoError(t, db.Exec("ALTER TABLE "+grants+" DROP COLUMN "+column).Error)
			}
			require.NoError(t, db.Table(grants).Create(map[string]any{"trace_id": int64(999), "mode": "client_pinned", "state": "completed", "token_digest": "legacy"}).Error)
			for range 2 {
				require.NoError(t, db.AutoMigrate(&model.AuditReplayGrant{}))
			}
			var legacy model.AuditReplayGrant
			require.NoError(t, db.Where("token_digest = ?", "legacy").First(&legacy).Error)
			assert.Zero(t, legacy.TargetChannelId)
			ch := model.Channel{Name: "target", Key: "fixture"}
			require.NoError(t, db.Create(&ch).Error)
			require.NoError(t, db.Create(&model.Ability{Group: "test", ChannelId: ch.Id, Model: "sample", Enabled: true}).Error)
			options, err := model.ReplayTargetAbilities([]string{"test"}, ch.Id)
			require.NoError(t, err)
			require.Len(t, options, 1)
			assert.Equal(t, "target", options[0].Name)
			trace := &model.AuditTrace{RequestId: "history", Source: "relay", Status: "succeeded"}
			require.NoError(t, model.CreateAuditTrace(trace))
			for i, state := range []string{"prepared", "executing", "completed", "failed"} {
				traceID := trace.Id
				if state == "failed" {
					traceID++
				}
				require.NoError(t, model.CreateAuditReplayGrant(&model.AuditReplayGrant{TraceId: traceID, Mode: "exact_upstream", TokenDigest: "hidden" + strconv.Itoa(i), State: state}))
			}
			rows := callAuditReplayHandler(t, AuditReplayHistory, trace.RequestId, "")["runs"].([]any)
			require.Len(t, rows, 2)
			assert.Equal(t, "completed", rows[0].(map[string]any)["state"])
			assert.NotContains(t, rows[0], "TokenDigest")
		})
	}
}
