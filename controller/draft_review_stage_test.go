package controller

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/draftreview"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
	"github.com/tidwall/gjson"
)

func TestDraftReviewRelayRetriesAndChargesOnce(t *testing.T) {
	require.NoError(t, i18n.Init())
	service.InitHttpClient()
	db := setupModelListControllerTestDB(t)
	require.NoError(t, db.AutoMigrate(&model.Option{}, &model.SystemTask{}, &model.Token{}, &model.Log{}, &model.UserSubscription{}))
	require.NoError(t, db.AutoMigrate(&model.BodyAudit{}, &model.AuditTrace{}, &model.AuditAttempt{}, &model.AuditConfigSnapshot{}, &model.AuditBlob{}, &model.AuditWireSend{}, &model.AuditReplayGrant{}))
	// This router bypasses startup. A zero retention window lets the first
	// cleanup delete this very trace when the draft crosses a second boundary.
	audit, limit, days := constant.BodyAuditEnabled, constant.BodyAuditMaxBodyMB, constant.BodyAuditRetentionDays
	constant.BodyAuditEnabled, constant.BodyAuditMaxBodyMB, constant.BodyAuditRetentionDays = true, 1, 7
	t.Cleanup(func() {
		constant.BodyAuditEnabled, constant.BodyAuditMaxBodyMB, constant.BodyAuditRetentionDays = audit, limit, days
	})
	cache, logs, prices := common.MemoryCacheEnabled, common.LogConsumeEnabled, ratio_setting.ModelPrice2JSONString()
	common.MemoryCacheEnabled, common.LogConsumeEnabled = false, true
	t.Cleanup(func() {
		common.MemoryCacheEnabled, common.LogConsumeEnabled = cache, logs
		require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(prices))
	})
	require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(`{"gpt-4o-mini":0.001}`))
	u := model.User{Username: "draft-review-user", Group: "default", Status: common.UserStatusEnabled, Quota: 1000000}
	require.NoError(t, db.Create(&u).Error)
	token := model.Token{UserId: u.Id, Key: "unitkey", UnlimitedQuota: true, Status: common.TokenStatusEnabled, ExpiredTime: -1, ModelLimitsEnabled: true, ModelLimits: "writing-reviewed"}
	require.NoError(t, db.Create(&token).Error)
	var counts [2]atomic.Int32
	var revokeAfterDraft atomic.Bool
	var skipReview, failReview, embeddedFailure, missingDraftTool, persistentFailure atomic.Bool
	var refs [2]reviewChannelRef
	for i, name := range []string{"draft", "review"} {
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			n := counts[i].Add(1)
			if i == 0 && revokeAfterDraft.Swap(false) {
				if err := db.Model(&token).Update("model_limits", "unrelated").Error; err != nil {
					t.Error(err)
				}
			}
			w.Header().Set("Content-Type", "application/json")
			msg := name
			if i == 0 {
				if missingDraftTool.Swap(false) {
					_, _ = io.WriteString(w, `{"error":{"message":"Upstream did not return required tool call"}}`)
					return
				}
				msg = "source-draft"
				if skipReview.Load() {
					msg = "source-skip"
				}
			} else {
				var req dto.GeneralOpenAIRequest
				body, err := io.ReadAll(r.Body)
				if err != nil || common.Unmarshal(body, &req) != nil || len(req.Messages) < 2 || req.Messages[len(req.Messages)-2].Content != "review-only:draft" || req.Messages[len(req.Messages)-1].Role != "user" {
					t.Error("B did not receive the exact candidate matched by the workflow")
				}
				if embeddedFailure.Swap(false) || persistentFailure.Load() {
					_, _ = io.WriteString(w, "\n\n\n\n"+`{"error":{"message":"Internal server error: Upstream violated single tool call constraint","type":"upstream_error"}}`)
					return
				}
				if failReview.Load() {
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = io.WriteString(w, `{"error":{"message":"temporary outage","type":"server_error"}}`)
					return
				}
			}
			if i == 1 && n == 1 {
				msg = "maintenance"
			}
			fmt.Fprintf(w, `{"object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"%s"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}}`, msg)
		}))
		defer up.Close()
		ch := &model.Channel{Name: name, Status: common.ChannelStatusEnabled, Type: constant.ChannelTypeOpenAI, Key: "test", BaseURL: &up.URL, Models: "gpt-4o-mini", Group: "default"}
		if i == 0 {
			ch.SetOtherSettings(dto.ChannelOtherSettings{ResponseTextFilter: &dto.ResponseTextFilter{Mode: "rules", EnableSend: true, Rules: []dto.TextRegexRule{
				{ID: "A-only", Stage: "receive", Action: "replace", Pattern: "^source-", Replacement: ""},
				{ID: "A-private-id", Stage: "send", Action: "replace", Pattern: "write", Replacement: "$0"},
				{ID: "A-stop", Stage: "send", Action: "extract", Pattern: `^(?!stop-A).+`, Replacement: "$0", MissingMatch: "error"},
			}}})
		} else {
			ch.SetOtherSettings(dto.ChannelOtherSettings{ResponseTextFilter: &dto.ResponseTextFilter{Mode: "rules", EnableSend: true, Rules: []dto.TextRegexRule{
				{ID: "B-private-id", Stage: "send", Action: "replace", Pattern: "never-matched-by-client", Replacement: "$0"},
				{ID: "B-stop", Stage: "send", Action: "extract", Pattern: `^(?!stop-B).+`, Replacement: "$0", MissingMatch: "error"},
			}}})
		}
		require.NoError(t, db.Create(ch).Error)
		require.NoError(t, ch.AddAbilities(db))
		refs[i] = reviewChannelRef{ch.Id, ch.Models}
	}
	config, _ := common.Marshal(reviewChannelConfig{Version: 1, Draft: refs[0], Review: refs[1], Rules: draftreview.Config{
		Mode: "all", Conditions: []draftreview.Match{{Type: "equals", Pattern: "review-only:draft"}},
		Template:   "{{draft}}",
		DraftRules: []dto.TextRegexRule{{ID: "review-only", Stage: "receive", Action: "replace", Pattern: "^source-", Replacement: "review-only:"}},
		DraftRetry: draftreview.Retry{Rules: []draftreview.ErrorRule{{Name: "busy", Action: "retry", Match: draftreview.Match{Type: "equals", Pattern: "maintenance"}}}},
	}})
	parent := &model.Channel{Name: "workflow", Status: common.ChannelStatusEnabled, Type: constant.ChannelTypeDraftReview, Models: "writing-reviewed", Group: "default", Other: string(config)}
	require.NoError(t, validateReviewChannel(parent))
	require.NoError(t, db.Create(parent).Error)
	require.NoError(t, parent.AddAbilities(db))
	router := gin.New()
	router.POST("/v1/chat/completions", middleware.RequestId(), middleware.TokenAuth(), middleware.Distribute(), func(c *gin.Context) {
		c.Header("X-Test-Trace", c.GetString(common.RequestIdKey))
		Relay(c, types.RelayFormatOpenAI)
	})
	request := func(body string) *http.Request {
		r := httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer sk-"+token.Key)
		return r
	}
	// Exercise actual HTTP framing at both boundaries, including retries,
	// the final SSE terminator and the bytes recorded by the parent audit.
	gateway := httptest.NewServer(router)
	defer gateway.Close()
	clientRequest := request(`{"model":"writing-reviewed","stream":true,"stream_options":{"include_usage":true},"messages":[{"role":"user","content":"write"}]}`)
	clientRequest.RequestURI = ""
	clientRequest.URL.Scheme = "http"
	clientRequest.URL.Host = gateway.Listener.Addr().String()
	clientRequest.Host = clientRequest.URL.Host
	delivered, err := gateway.Client().Do(clientRequest)
	require.NoError(t, err)
	defer delivered.Body.Close()
	wire, err := io.ReadAll(delivered.Body)
	require.NoError(t, err)
	require.Equal(t, 200, delivered.StatusCode, string(wire))
	require.Contains(t, string(wire), `"content":"review"`)
	require.NotContains(t, string(wire), "maintenance")
	require.Equal(t, 1, strings.Count(string(wire), "[DONE]"))
	require.EqualValues(t, 1, counts[0].Load())
	require.EqualValues(t, 2, counts[1].Load())
	trace, err := model.GetAuditTraceByRequestId(delivered.Header.Get("X-Test-Trace"))
	require.NoError(t, err)
	require.Equal(t, "succeeded", trace.Status)
	require.Equal(t, token.Id, trace.TokenId)
	originalBody, err := model.GetAuditBlob(trace.OriginalRequestBlobId)
	require.NoError(t, err)
	require.Contains(t, string(originalBody.Body), `"model":"writing-reviewed"`)
	clientReply, err := model.GetAuditBlob(trace.ClientResponseBlobId)
	require.NoError(t, err)
	require.Equal(t, string(wire), string(clientReply.Body))
	attempts, err := model.ListAuditAttempts(trace.Id)
	require.NoError(t, err)
	require.Len(t, attempts, 3)
	require.Equal(t, refs[0].ID, attempts[0].ChannelId)
	require.Equal(t, refs[1].ID, attempts[2].ChannelId)
	snapshots, err := model.GetAuditConfigSnapshots([]int64{attempts[0].ConfigSnapshotId, attempts[1].ConfigSnapshotId, attempts[2].ConfigSnapshotId})
	require.NoError(t, err)
	for i, status := range []string{"matched", "no_match", "no_match"} {
		raw := snapshots[attempts[i].ConfigSnapshotId].CanonicalJson
		step := gjson.GetBytes(raw, `sillytavern_preset.diagnostics.stages.#(stage=="precompile").details.rules.0`)
		require.Equal(t, status, step.Get("status").Str)
		require.Equal(t, []int64{2, 1, 1}[i], step.Get("order").Int())
		require.Equal(t, int64(1), step.Get("checked").Int())
		received := gjson.GetBytes(raw, `sillytavern_preset.diagnostics.stages.#(stage=="regex").details.rules.0`)
		if i == 0 {
			require.Equal(t, "changed", received.Get("status").Str)
			require.Equal(t, int64(1), received.Get("order").Int())
			require.Equal(t, int64(1), received.Get("matches").Int())
		} else {
			require.False(t, received.Exists())
		}
		require.NotContains(t, string(raw), "-private-id")
		require.NotContains(t, string(raw), "never-matched-by-client")
	}
	// The rejected HTTP 200 still has wire evidence, but is not an accepted manuscript.
	for i, want := range []string{"draft", "", "review"} {
		child, err := model.GetBodyAuditByRequestId(fmt.Sprintf("%s-%d", trace.RequestId, i+1))
		require.NoError(t, err)
		if want == "" {
			require.Empty(t, child.ClientResponseBody)
			require.Contains(t, string(child.ResponseBody), "maintenance")
		} else {
			require.True(t, child.ClientResponseComplete)
			require.Contains(t, string(child.ClientResponseBody), `"content":"`+want+`"`)
		}
	}
	targets := callAuditReplayHandler(t, AuditReplayTargets, trace.RequestId, "")
	require.EqualValues(t, parent.Id, targets["original_channel_id"])
	var rows []model.Log
	require.NoError(t, db.Where("type = ?", model.LogTypeConsume).Find(&rows).Error)
	require.Len(t, rows, 1)
	require.Equal(t, parent.Id, rows[0].ChannelId)
	require.Contains(t, rows[0].Other, "busy")
	decision := gjson.Get(rows[0].Other, "admin_info.draft_review.decision")
	require.Equal(t, "changed", decision.Get("preparation.draft.0.status").String())
	require.EqualValues(t, 1, decision.Get("preparation.draft.0.matches").Int())
	require.Equal(t, "all", decision.Get("preparation.mode").String())
	require.True(t, decision.Get("matches.0").Bool())
	require.NotContains(t, decision.Raw, "review-only")
	require.NotContains(t, decision.Raw, "source-")
	var metadata struct {
		Admin struct {
			Workflow struct {
				Attempts []struct {
					ID     int64  `json:"audit_id"`
					Output string `json:"output_id"`
					Status int    `json:"upstream_status"`
					Result int    `json:"status"`
					Stop   string `json:"retry_stop"`
					Reason string `json:"reason"`
				} `json:"attempts"`
			} `json:"draft_review"`
		} `json:"admin_info"`
	}
	require.NoError(t, common.Unmarshal([]byte(rows[0].Other), &metadata))
	evidence := metadata.Admin.Workflow.Attempts
	require.Len(t, evidence, 3)
	for i, at := range attempts {
		require.Equal(t, at.Id, evidence[i].ID)
		require.Equal(t, 200, evidence[i].Status)
	}
	require.Empty(t, evidence[1].Output)
	require.Equal(t, "content_rule", evidence[1].Reason)
	require.Equal(t, trace.RequestId+"-3", evidence[2].Output)
	require.Equal(t, 20, rows[0].PromptTokens)
	require.Positive(t, rows[0].Quota)
	var after model.User
	require.NoError(t, db.First(&after, u.Id).Error)
	require.Equal(t, rows[0].Quota, u.Quota-after.Quota)
	require.Equal(t, 1, after.RequestCount)
	denied := httptest.NewRecorder()
	router.ServeHTTP(denied, request(`{"model":"gpt-4o-mini","messages":[{"role":"user","content":"write"}]}`))
	require.Equal(t, http.StatusForbidden, denied.Code)
	require.EqualValues(t, 1, counts[0].Load())
	require.EqualValues(t, 2, counts[1].Load())
	// The saved admin test uses the same workflow, with playground billing
	// charged to the account rather than to an invented API token.
	probe := httptest.NewRecorder()
	pc, _ := gin.CreateTestContext(probe)
	pc.Set("id", u.Id)
	pc.Params = gin.Params{{Key: "id", Value: fmt.Sprint(parent.Id)}}
	pc.Request = httptest.NewRequest("POST", "/api/channel/composite/test", strings.NewReader(`{"text":"write again"}`))
	TestDraftReview(pc)
	require.Contains(t, probe.Body.String(), `"success":true`, probe.Body.String())
	require.Contains(t, probe.Body.String(), `"outcome":"reviewed"`)
	var result struct {
		Data struct {
			RequestID string `json:"request_id"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(probe.Body.Bytes(), &result))
	manual, err := model.GetAuditTraceByRequestId(result.Data.RequestID)
	require.NoError(t, err)
	require.Positive(t, manual.OriginalRequestBlobId)
	require.Positive(t, manual.ClientResponseBlobId)
	require.Zero(t, manual.TokenId)
	require.Equal(t, "workflow_test_no_client_key", callAuditReplayHandler(t, AuditReplayTargets, manual.RequestId, "")["unavailable_reason"])
	pinnedReplay := httptest.NewRecorder()
	router.ServeHTTP(pinnedReplay, service.WithAuditReplayChannel(request(`{"model":"writing-reviewed","messages":[{"role":"user","content":"write again"}]}`), parent.Id))
	require.Equal(t, http.StatusOK, pinnedReplay.Code, pinnedReplay.Body.String())
	require.Contains(t, pinnedReplay.Body.String(), `"content":"review"`)
	// Exercise the actual replay endpoint through auth, A/B, accounting and
	// trace linkage. A repeated confirmation must return the same receipt.
	preview := callAuditReplayHandler(t, PreviewAuditReplay, trace.RequestId, fmt.Sprintf(`{"mode":"client_pinned","target_channel_id":%d,"user_text":"write again"}`, parent.Id))
	require.Equal(t, true, preview["available"])
	confirmation, err := common.Marshal(gin.H{"confirmation_token": preview["confirmation_token"], "user_text": "write again"})
	require.NoError(t, err)
	startA, startB := counts[0].Load(), counts[1].Load()
	var replayID string
	for i := range 2 {
		run := callAuditReplayHandler(t, func(c *gin.Context) {
			c.Set("audit_replay_engine", router)
			ExecuteAuditReplay(c)
		}, trace.RequestId, string(confirmation))
		require.Equal(t, "completed", run["state"], "status=%v reason=%v", run["response_status"], run["error"])
		require.Equal(t, i == 1, run["idempotent_replay"])
		require.Contains(t, run["response_body"], `"content":"review"`)
		if i == 0 {
			replayID = run["replay_request_id"].(string)
		}
		require.Equal(t, replayID, run["replay_request_id"])
	}
	require.Equal(t, startA+1, counts[0].Load())
	require.Equal(t, startB+1, counts[1].Load())
	var chargesForReplay int64
	require.NoError(t, db.Model(&model.Log{}).Where("type = ? AND request_id = ?", model.LogTypeConsume, replayID).Count(&chargesForReplay).Error)
	require.EqualValues(t, 1, chargesForReplay)
	replayed, err := model.GetAuditTraceByRequestId(replayID)
	require.NoError(t, err)
	require.Equal(t, trace.Id, replayed.ReplayOfTraceId)
	captured, err := model.GetAuditBlob(replayed.OriginalRequestBlobId)
	require.NoError(t, err)
	require.Contains(t, string(captured.Body), "write again")
	beforeA, beforeB := counts[0].Load(), counts[1].Load()
	embeddedFailure.Store(true)
	recovered := httptest.NewRecorder()
	router.ServeHTTP(recovered, request(`{"model":"writing-reviewed","messages":[{"role":"user","content":"write again"}]}`))
	require.Contains(t, recovered.Body.String(), `"content":"review"`)
	require.Equal(t, beforeA+1, counts[0].Load())
	require.Equal(t, beforeB+2, counts[1].Load())
	retryTrace, err := model.GetAuditTraceByRequestId(recovered.Header().Get("X-Test-Trace"))
	require.NoError(t, err)
	retried, err := model.ListAuditAttempts(retryTrace.Id)
	require.NoError(t, err)
	require.Len(t, retried, 3)
	require.Equal(t, 200, retried[1].HTTPStatus)
	require.Equal(t, "failed", retried[1].State)
	require.True(t, retried[1].Complete)
	require.Equal(t, "upstream_error", retried[1].TerminalKind)
	var billed []model.Log
	require.NoError(t, db.Where("type = ? AND request_id = ?", model.LogTypeConsume, retryTrace.RequestId).Find(&billed).Error)
	require.Len(t, billed, 1)
	require.Equal(t, rows[0].Quota, billed[0].Quota)
	require.NoError(t, common.Unmarshal([]byte(billed[0].Other), &metadata))
	require.Len(t, metadata.Admin.Workflow.Attempts, 3)
	rejected := metadata.Admin.Workflow.Attempts[1]
	require.Equal(t, "upstream_tool_limit", rejected.Reason)
	require.Equal(t, 502, rejected.Result)
	require.Equal(t, 200, rejected.Status)
	require.Empty(t, rejected.Output)
	for _, tc := range []struct {
		failA              bool
		a, b               int32
		billedTokens       int
		want, reason, stop string
	}{
		{true, 2, 1, 20, "review", "upstream_tool_missing", ""},
		{false, 1, 2, 10, "draft", "upstream_tool_limit", "attempt_limit"},
	} {
		beforeA, beforeB := counts[0].Load(), counts[1].Load()
		missingDraftTool.Store(tc.failA)
		persistentFailure.Store(!tc.failA)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, request(`{"model":"writing-reviewed","messages":[{"role":"user","content":"same input"}]}`))
		require.Equal(t, http.StatusOK, rec.Code)
		require.Contains(t, rec.Body.String(), `"content":"`+tc.want+`"`)
		require.Equal(t, beforeA+tc.a, counts[0].Load())
		require.Equal(t, beforeB+tc.b, counts[1].Load())
		var charges []model.Log
		require.NoError(t, db.Where("type = ? AND request_id = ?", model.LogTypeConsume, rec.Header().Get("X-Test-Trace")).Find(&charges).Error)
		require.Len(t, charges, 1)
		require.Equal(t, tc.billedTokens, charges[0].PromptTokens)
		metadata.Admin.Workflow.Attempts = nil
		require.NoError(t, common.Unmarshal([]byte(charges[0].Other), &metadata))
		require.Len(t, metadata.Admin.Workflow.Attempts, 3)
		idx := 2
		if tc.failA {
			idx = 0
		}
		require.Equal(t, tc.reason, metadata.Admin.Workflow.Attempts[idx].Reason)
		require.Equal(t, tc.stop, metadata.Admin.Workflow.Attempts[idx].Stop)
	}
	persistentFailure.Store(false)
	for _, tc := range []struct {
		skip bool
		want string
	}{{true, "skip"}, {false, "draft"}} {
		skipReview.Store(tc.skip)
		failReview.Store(!tc.skip)
		aBefore, bBefore := counts[0].Load(), counts[1].Load()
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, request(`{"model":"writing-reviewed","messages":[{"role":"user","content":"verify original delivery"}]}`))
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		require.Contains(t, rec.Body.String(), `"content":"`+tc.want+`"`)
		require.NotContains(t, rec.Body.String(), "review-only")
		require.NotContains(t, rec.Body.String(), "source-")
		require.Equal(t, aBefore+1, counts[0].Load())
		if tc.skip {
			require.Equal(t, bBefore, counts[1].Load())
		} else {
			require.Greater(t, counts[1].Load(), bBefore)
		}
	}
	failReview.Store(false)
	for _, tc := range []struct {
		input, outcome string
		calls, order   int
	}{
		{"stop-B", "fallback", 1, 2},
		{"stop-A", "failed", 0, 3},
	} {
		previousA, previousB := counts[0].Load(), counts[1].Load()
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, request(`{"model":"writing-reviewed","messages":[{"role":"user","content":"`+tc.input+`"}]}`))
		if tc.calls == 1 {
			require.Equal(t, 200, rec.Code)
			require.Contains(t, rec.Body.String(), `"content":"draft"`)
		} else {
			require.GreaterOrEqual(t, rec.Code, 400)
		}
		require.Equal(t, previousA+int32(tc.calls), counts[0].Load())
		require.Equal(t, previousB, counts[1].Load())
		id := rec.Header().Get("X-Test-Trace")
		var records []model.Log
		require.NoError(t, db.Where("request_id = ?", id).Find(&records).Error)
		require.Len(t, records, 1)
		wf := gjson.Get(records[0].Other, "admin_info.draft_review")
		require.Equal(t, tc.outcome, wf.Get("outcome").Str)
		require.Equal(t, int64(tc.calls), wf.Get("dispatches").Int())
		locals := wf.Get("attempts").Array()
		require.Len(t, locals, tc.calls+1)
		stopped := locals[tc.calls]
		require.False(t, stopped.Get("upstream_status").Exists())
		require.False(t, stopped.Get("audit_id").Exists())
		bundle, err := model.GetAuditTraceByRequestId(id)
		require.NoError(t, err)
		wireAttempts, err := model.ListAuditAttempts(bundle.Id)
		require.NoError(t, err)
		require.Len(t, wireAttempts, tc.calls)
		require.Equal(t, "precompile", stopped.Get("preparation_failure.stage").Str)
		require.Equal(t, int64(tc.order), stopped.Get(`preparation_failure.send_rules.rules.#(status=="required").order`).Int())
		require.NotContains(t, wf.Raw, tc.input)
		require.NotContains(t, wf.Raw, "-private-id")
		mine, _, err := model.GetUserLogs(u.Id, model.LogFilter{RequestId: id}, 0, 10)
		require.NoError(t, err)
		require.Len(t, mine, 1)
		require.NotContains(t, mine[0].Other, "preparation_failure")
	}
	t.Run("B receive rules rejected before transport", func(t *testing.T) {
		var review model.Channel
		require.NoError(t, db.First(&review, refs[1].ID).Error)
		originalSettings := review.OtherSettings
		t.Cleanup(func() { require.NoError(t, db.Model(&review).Update("settings", originalSettings).Error) })
		settings := review.GetOtherSettings()
		settings.SillyTavernPreset = &dto.SillyTavernPresetConfig{EnableEmbeddedRegex: true, RegexFailurePolicy: "error", Preset: []byte(`{"prompts":[{"identifier":"main","content":"test"}],"prompt_order":[{"order":[{"identifier":"main","enabled":true}]}],"extensions":{"regex_scripts":[{"id":"macro-private-id","placement":[2],"findRegex":"x","replaceString":"{{user}}"}]}}`)}
		review.SetOtherSettings(settings)
		require.NoError(t, db.Model(&review).Update("settings", review.OtherSettings).Error)
		beforeA, beforeB := counts[0].Load(), counts[1].Load()
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, request(`{"model":"writing-reviewed","messages":[{"role":"user","content":"write"}]}`))
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		require.Contains(t, rec.Body.String(), `"content":"draft"`)
		require.Equal(t, beforeA+1, counts[0].Load())
		require.Equal(t, beforeB, counts[1].Load())
		var row model.Log
		require.NoError(t, db.Where("request_id = ?", rec.Header().Get("X-Test-Trace")).First(&row).Error)
		b := gjson.Get(row.Other, "admin_info.draft_review.attempts.1")
		require.False(t, b.Get("audit_id").Exists())
		require.False(t, b.Get("upstream_status").Exists())
		require.Equal(t, "regex", b.Get("preparation_failure.stage").Str)
		require.Equal(t, "unsupported", b.Get("preparation_failure.receive_rules.rules.0.status").Str)
		require.NotContains(t, b.Raw, "-private-id")
	})
	// Recheck the public alias on B: a concurrent revocation must not
	// dispatch the review or leak the draft via the soft-failure fallback.
	revokeAfterDraft.Store(true)
	before := counts[1].Load()
	revoked := httptest.NewRecorder()
	router.ServeHTTP(revoked, request(`{"model":"writing-reviewed","messages":[{"role":"user","content":"write"}]}`))
	require.Equal(t, http.StatusForbidden, revoked.Code, revoked.Body.String())
	require.Equal(t, before, counts[1].Load())
	require.NotContains(t, revoked.Body.String(), `"content":"draft"`)
	// An outdated browser edit must not replace a newer routing definition.
	original := parent.Other
	parent.Other = strings.TrimSuffix(original, "}") + `,"edit_revision":"updated"}`
	tag, remark, testModel := "writing", "editorial", "another-alias"
	parent.Tag, parent.Remark, parent.TestModel = &tag, &remark, &testModel
	parent.Models += "," + testModel
	require.NoError(t, validateReviewChannel(parent))
	require.NoError(t, parent.UpdateReviewWorkflow(original))
	saved, err := model.GetChannelById(parent.Id, false)
	require.NoError(t, err)
	require.Equal(t, tag, *saved.Tag)
	require.Equal(t, remark, *saved.Remark)
	require.Equal(t, testModel, *saved.TestModel)
	require.True(t, model.IsChannelEnabledForGroupModel("default", testModel, parent.Id))
	require.ErrorIs(t, parent.UpdateReviewWorkflow(original), model.ErrReviewWorkflowChanged)
}

func TestDraftReviewFullChannelReplyBoundary(t *testing.T) {
	require.NoError(t, i18n.Init())
	service.InitHttpClient()
	old := common.MemoryCacheEnabled
	common.MemoryCacheEnabled = false
	t.Cleanup(func() { common.MemoryCacheEnabled = old })
	incoming := `{"model":"alias","messages":[{"role":"system","content":"keep my style"},{"role":"user","content":"write a story"}]}`
	rawReqs := make(chan string, 3)
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		rawReqs <- string(b)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"prefix<g>unfiltered manuscript</g>outside"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":3,"total_tokens":8}}`)
	}))
	defer up.Close()
	parentRec := httptest.NewRecorder()
	parent, _ := gin.CreateTestContext(parentRec)
	parent.Request = httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(incoming))
	parent.Request.Header.Set("Content-Type", "application/json")
	a := model.Channel{Id: 1, Type: constant.ChannelTypeOpenAI, Name: "draft", Key: "test", Group: "default", Models: "writer", BaseURL: &up.URL}
	b := a
	b.Id = 2
	b.Name = "review"
	b.Models = "editor"
	for ch, to := range map[*model.Channel]string{&a: "<g>draft</g>outside", &b: "revised"} {
		ch.SetOtherSettings(dto.ChannelOtherSettings{ResponseTextFilter: &dto.ResponseTextFilter{Mode: "rules", Rules: []dto.TextRegexRule{{ID: "clean", Stage: "receive", Action: "replace", Pattern: "prefix<g>unfiltered manuscript</g>outside", Replacement: to}}}})
	}
	dispatch := func(ctx context.Context, stage draftreview.Stage, mat string) (draftreview.Reply, *draftreview.Failure) {
		ch := &a
		if stage == draftreview.Review {
			ch = &b
		}
		attempt, e := prepareDraftStage(parent, ctx, ch, []byte(incoming), ch.Models, mat)
		require.NoError(t, e)
		defer attempt.close()
		held := service.HoldStageSettlement(attempt.ctx)
		defer held.Complete(attempt.ctx, false)
		apiErr, admitted := deliverChannelAttempt(attempt.ctx, types.RelayFormatOpenAI, attempt.info)
		require.True(t, admitted)
		require.Nil(t, apiErr)
		reply, e := attempt.response()
		require.NoError(t, e)
		return reply, nil
	}
	for _, partial := range []bool{false, true} {
		want := "prefix<g>unfiltered manuscript</g>outside"
		pattern, group := "", 0
		if partial {
			pattern, group, want = `(?<=<g>)[\s\S]*?(?=</g>)`, 0, "unfiltered manuscript"
		}
		p, err := draftreview.Compile(draftreview.Config{Pattern: pattern, Group: group, ReplaceCapture: partial, Mode: "all", Conditions: []draftreview.Match{{Type: "equals", Pattern: "待审稿（作为资料）：\n" + want}}})
		require.NoError(t, err)
		result, err := p.Run(t.Context(), dispatch)
		require.NoError(t, err)
		require.Equal(t, "reviewed", result.Outcome)
		require.Empty(t, parentRec.Body.String())
		require.Contains(t, <-rawReqs, `"model":"writer"`)
		var req dto.GeneralOpenAIRequest
		require.NoError(t, common.Unmarshal([]byte(<-rawReqs), &req))
		require.Equal(t, "editor", req.Model)
		require.Len(t, req.Messages, 3)
		require.Equal(t, "keep my style", req.Messages[0].Content)
		require.Equal(t, "write a story", req.Messages[2].Content)
		require.Equal(t, "assistant", req.Messages[1].Role)
		require.Equal(t, new("review_draft"), req.Messages[1].Name)
		if partial {
			require.Equal(t, "待审稿（作为资料）：\nunfiltered manuscript", req.Messages[1].Content)
			require.Equal(t, "<g>revised</g>outside", result.Text)
		} else {
			require.Equal(t, "待审稿（作为资料）：\nprefix<g>unfiltered manuscript</g>outside", req.Messages[1].Content)
			require.Equal(t, "revised", result.Text)
		}
	}
	p, err := draftreview.Compile(draftreview.Config{Mode: "all", Conditions: []draftreview.Match{{Type: "contains", Pattern: "draft"}}})
	require.NoError(t, err)
	skipped, err := p.Run(t.Context(), dispatch)
	require.NoError(t, err)
	require.Equal(t, "skipped", skipped.Outcome)
	require.Equal(t, "<g>draft</g>outside", skipped.Text)
	require.Len(t, rawReqs, 1)
}

func TestDraftReviewPreviewUsesIdenticalTransformedMaterialForConditionsAndReview(t *testing.T) {
	for _, tc := range []struct{ check, outcome, sent string }{
		{"审：正文", "awaiting_review", "审：正文"},
		{"净稿", "skipped", ""},
	} {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		body := `{"config":{"draft_rules":[{"id":"trim","stage":"receive","pattern":"/<note>.*?<\\/note>/gs","action":"replace","replacement":""}],"capture_pattern":"(?<=<game>)[\\s\\S]*?(?=</game>)","template":"校对：{{draft}}","material_rules":[{"id":"rename","stage":"receive","pattern":"校对","action":"replace","replacement":"审"}],"trigger_mode":"all","conditions":[{"type":"equals","pattern":"` + tc.check + `"}]},"draft":{"text":"净稿","before_regex":"<game>正<note>示例</note>文</game>"}}`
		c.Request = httptest.NewRequest("POST", "/api/channel/composite/preview", strings.NewReader(body))
		PreviewDraftReview(c)
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		var got struct {
			Data struct {
				Result    draftreview.Result `json:"result"`
				Material  string             `json:"material"`
				Candidate string             `json:"candidate"`
			} `json:"data"`
		}
		require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &got))
		require.Equal(t, tc.outcome, got.Data.Result.Outcome)
		require.Equal(t, tc.sent, got.Data.Material)
		require.Equal(t, "审：正文", got.Data.Candidate)
		require.Equal(t, 4, got.Data.Result.Decision.Characters)
		trace := gjson.GetBytes(rec.Body.Bytes(), "data.result.decision.preparation")
		require.Equal(t, "changed", trace.Get("draft.0.status").String())
		require.Equal(t, "changed", trace.Get("material.0.status").String())
		require.EqualValues(t, 1, trace.Get("material.0.matches").Int())
		require.Equal(t, tc.sent != "", gjson.GetBytes(rec.Body.Bytes(), "data.result.decision.matches.0").Bool())
	}
}

func TestDraftReviewPreviewSeparatesReviewInputFromClientFallback(t *testing.T) {
	for _, tc := range []struct{ extra, want string }{
		{`,"before_regex":"<g>原始稿</g>"`, "送审：原始稿"},
		{"", "送审：净稿"},
	} {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		body := `{"config":{"capture_pattern":"<g>(.*?)</g>","capture_group":1,"replace_capture":true,"template":"送审：{{draft}}","review_retry":{"extra":0}},"draft":{"text":"保留<g>净稿</g>"` + tc.extra + `},"review":{"status":503}}`
		c.Request = httptest.NewRequest("POST", "/api/channel/composite/preview", strings.NewReader(body))
		PreviewDraftReview(c)
		require.Equal(t, http.StatusOK, rec.Code)
		var got struct {
			Data struct {
				Result   draftreview.Result `json:"result"`
				Material string             `json:"material"`
			} `json:"data"`
		}
		require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &got))
		require.Equal(t, tc.want, got.Data.Material)
		require.Equal(t, "fallback", got.Data.Result.Outcome)
		require.Equal(t, "保留<g>净稿</g>", got.Data.Result.Text)
	}
}

func TestDraftReviewSendRulesOnlyEditHistory(t *testing.T) {
	ch := &model.Channel{Id: 2, Type: constant.ChannelTypeOpenAI, Name: "review", Key: "test", Group: "default", Models: "editor"}
	ch.SetOtherSettings(dto.ChannelOtherSettings{ResponseTextFilter: &dto.ResponseTextFilter{Mode: "rules", EnableSend: true, Rules: []dto.TextRegexRule{
		{ID: "history", Stage: "send", Action: "replace", Pattern: "original", Replacement: "changed"},
	}}})
	in := `{"model":"editor","messages":[{"role":"user","content":"original task"}]}`
	parent, _ := gin.CreateTestContext(httptest.NewRecorder())
	parent.Request = httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(in))
	st, err := prepareDraftStage(parent, t.Context(), ch, []byte(in), "editor", "original draft")
	require.NoError(t, err)
	defer st.close()
	messages := st.info.Request.(*dto.GeneralOpenAIRequest).Messages
	require.Len(t, messages, 2)
	require.Equal(t, "changed task", messages[1].Content)
	require.Equal(t, "original draft", messages[0].Content)
}

func TestDraftReviewRawHistoryKeepsUnknownFieldsAndLastUser(t *testing.T) {
	ch := &model.Channel{Id: 2, Type: constant.ChannelTypeOpenAI, Name: "review", Key: "test", Group: "default", Models: "editor"}
	in := `{"model":"editor","extra":917,"messages":[{"role":"user","content":"before"},{"role":"assistant","content":"answer"},{"role":"user","content":"task","opaque":23}]}`
	parent, _ := gin.CreateTestContext(httptest.NewRecorder())
	parent.Request = httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(in))
	st, err := prepareDraftStage(parent, t.Context(), ch, []byte(in), "editor", "checked draft")
	require.NoError(t, err)
	defer st.close()
	var raw struct {
		Extra    int              `json:"extra"`
		Messages []map[string]any `json:"messages"`
	}
	require.NoError(t, common.Unmarshal(st.ctx.MustGet(common.KeyRequestBody).([]byte), &raw))
	require.Equal(t, 917, raw.Extra)
	require.Len(t, raw.Messages, 4)
	require.Equal(t, "answer", raw.Messages[1]["content"])
	require.Equal(t, "assistant", raw.Messages[2]["role"])
	require.Equal(t, "review_draft", raw.Messages[2]["name"])
	require.Equal(t, "checked draft", raw.Messages[2]["content"])
	require.Equal(t, "task", raw.Messages[3]["content"])
	require.EqualValues(t, 23, raw.Messages[3]["opaque"])
}

func TestDraftReviewMaterialIsNotReplayedByHistoryScripts(t *testing.T) {
	var settings dto.ChannelOtherSettings
	require.NoError(t, common.Unmarshal([]byte(`{"sillytavern_preset":{"script_runtime":"spreset-v1","preset":{"prompts":[{"identifier":"chatHistory","marker":true}],"prompt_order":[{"order":[{"identifier":"chatHistory","enabled":true}]}],"extensions":{"SPreset":{"FinalRequestProcessing":{"enabled":true,"script":"({request}) => { const current = request.messages[request.messages.length-1].content; request.messages = [{role:'system', content:'initial:'+current},{role:'user',content:'sync:'+current}]; return request; }"}}}}}}`), &settings))
	ch := &model.Channel{Id: 1, Name: "fixture", Type: constant.ChannelTypeOpenAI, Models: "m", Key: "test", Group: "default"}
	ch.SetOtherSettings(settings)
	for _, extra := range []string{"", `,"_sillytavern_context":{"chat_history":[{"role":"user","content":"effective history"}]}`} {
		in := `{"model":"m","messages":[{"role":"user","content":"original task"}]` + extra + `}`
		parent, _ := gin.CreateTestContext(httptest.NewRecorder())
		parent.Request = httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(in))
		st, err := prepareDraftStage(parent, t.Context(), ch, []byte(in), "m", "B review artifact")
		require.NoError(t, err)
		req := st.info.Request.(*dto.GeneralOpenAIRequest)
		raw, err := common.Marshal(req.Messages)
		require.NoError(t, err)
		require.Equal(t, 1, strings.Count(string(raw), "B review artifact"))
		require.Equal(t, "B review artifact", req.Messages[1].Content)
		expected := "original task"
		if extra != "" {
			expected = "effective history"
		}
		require.Contains(t, string(raw), "initial:"+expected)
		require.Equal(t, "sync:"+expected, req.Messages[len(req.Messages)-1].Content)
		st.close()
	}
}

func TestDraftReviewStreamToolMetadata(t *testing.T) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	env := map[string]jsonRaw{"choices": jsonRaw(`[{"index":0,"message":{"role":"assistant","content":null,"tool_calls":[{"id":"call_1","type":"function","function":{"name":"lookup","arguments":"{\"q\":\"雪\"}"}}]},"finish_reason":"tool_calls"}]`)}
	require.NoError(t, writeDraftReviewResult(c, env, true, nil))
	frames := strings.Split(strings.TrimSpace(rec.Body.String()), "\n\n")
	require.Len(t, frames, 3)
	require.Contains(t, frames[0], `"id":"call_1"`)
	require.Contains(t, frames[0], `"finish_reason":null`)
	var chunk struct {
		Choices []struct {
			Delta struct {
				Calls []struct {
					Index *int `json:"index"`
				} `json:"tool_calls"`
			} `json:"delta"`
		} `json:"choices"`
	}
	require.NoError(t, common.UnmarshalJsonStr(strings.TrimPrefix(frames[0], "data: "), &chunk))
	require.Equal(t, 0, *chunk.Choices[0].Delta.Calls[0].Index)
	require.Contains(t, frames[1], `"finish_reason":"tool_calls"`)
	require.Equal(t, "data: [DONE]", frames[2])
}
