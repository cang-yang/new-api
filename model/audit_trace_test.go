package model

import (
	"bytes"
	"os"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func TestRelayFailureClassification(t *testing.T) {
	for _, tc := range []struct {
		code                  string
		status                int
		outcome, detail, want string
	}{
		{"bad_response", 502, "client_gone", "", "client_disconnected"},
		{"bad_response", 502, "timeout", "", "stream_timeout"},
		{"bad_response", 502, "parse_error", "", "invalid_response"},
		{"bad_response", 502, "incomplete", "", "incomplete_stream"},
		{"bad_response", 502, "empty", "", "empty_response"},
		{"upstream_error", 502, "", "AI Studio ended generation for content policy", "safety"},
		{"upstream_error", 502, "", "上游违反单次工具调用约束", "tool_call"},
		{"invalid_request", 400, "", "preset script failed", "adaptation"},
		{"insufficient_quota", 429, "", "", "quota"},
		{"content_rule_matched", 200, "", "", "response_rule"},
		{"channel:no_available_key", 503, "", "", "routing"},
		{"channel:invalid_key", 401, "", "", "channel_config"},
		{"do_request_failed", 502, "", "", "transport"},
		{"do_request_failed", 502, "", "context deadline exceeded", "timeout"},
		{"", 502, "", "", "service_error"},
		{"", 0, "", "", "unknown"},
	} {
		assert.Equal(t, tc.want, ClassifyRelayFailure(tc.code, tc.status, tc.outcome, tc.detail), "%+v", tc)
	}
}

func TestLogAttemptsFromPolicy(t *testing.T) {
	success := Log{Type: LogTypeConsume, ChannelId: 12, Other: `{"admin_info":{"upstream_status":200,"request_policy":[{"attempt":1,"elapsed_ms":2,"decision":{"action":"attempt"}},{"attempt":1,"elapsed_ms":80,"status":429,"channel_id":11,"decision":{"action":"retry","rule":"private","wait_ms":260}},{"attempt":2,"elapsed_ms":340,"decision":{"action":"attempt"}},{"attempt":2,"elapsed_ms":360,"decision":{"action":"success"}}]}}`}
	steps := success.appendAttempts(nil, true)
	require.Len(t, steps, 2)
	assert.Equal(t, "rate_limit", steps[0].Category)
	assert.EqualValues(t, 78, steps[0].Duration)
	assert.EqualValues(t, 260, steps[0].Wait)
	assert.EqualValues(t, 20, steps[1].Duration)
	assert.Equal(t, 200, steps[1].Upstream)
	self := success.appendAttempts(nil, false)
	assert.Empty(t, self[0].Rule)
	assert.Zero(t, self[0].Channel)
	assert.Zero(t, self[1].Upstream)
	stop := Log{Type: LogTypeError, Other: `{"status_code":503,"admin_info":{"request_policy":[{"attempt":1,"decision":{"action":"stop","reason":"no_eligible_backup"}}]}}`}
	steps[0].Result = "scheduled"
	stopped := stop.appendAttempts(steps[:1], true)
	require.Len(t, stopped, 1)
	assert.Equal(t, "failed", stopped[0].Result)
	assert.Equal(t, 429, stopped[0].Status)
	assert.Equal(t, "no_eligible_backup", stopped[0].Reason)
}

func TestLogAttemptsBillingIsNotEvidenceOfRecovery(t *testing.T) {
	billing := Log{Type: LogTypeConsume, Other: `{"admin_info":{"request_policy":[{"attempt":1,"decision":{"action":"success"}}]}}`}
	for _, result := range []string{"scheduled", "disconnected", "failed"} {
		steps := billing.appendAttempts([]LogAttempt{{Number: 1, Result: result}}, true)
		require.Len(t, steps, 1)
		assert.Equal(t, result, steps[0].Result)
	}
}

func TestAuditStorageDatabases(t *testing.T) {
	for _, dialect := range []string{"sqlite", "mysql", "postgres"} {
		t.Run(dialect, func(t *testing.T) {
			var driver gorm.Dialector
			switch dialect {
			case "sqlite":
				driver = sqlite.Open(t.TempDir() + "/audit.db")
			case "mysql":
				if os.Getenv("TEST_MYSQL_DSN") == "" {
					t.Skip("dedicated MySQL database not configured")
				}
				driver = mysql.Open(os.Getenv("TEST_MYSQL_DSN"))
			case "postgres":
				if os.Getenv("TEST_POSTGRES_DSN") == "" {
					t.Skip("dedicated PostgreSQL database not configured")
				}
				driver = postgres.Open(os.Getenv("TEST_POSTGRES_DSN"))
			}
			db, err := gorm.Open(driver, &gorm.Config{})
			require.NoError(t, err)
			sqlDB, err := db.DB()
			require.NoError(t, err)
			t.Cleanup(func() { require.NoError(t, sqlDB.Close()) })
			tables := []any{&BodyAudit{}, &AuditTrace{}, &AuditAttempt{}, &AuditBlob{}, &AuditReplayGrant{}, &AuditWireSend{}}
			existing, err := db.Migrator().GetTables()
			require.NoError(t, err)
			require.Empty(t, existing, "use a dedicated empty database")
			old, kind, compact := DB, common.MainDatabaseType(), constant.BodyAuditCompactStorage
			DB, constant.BodyAuditCompactStorage = db, true
			common.SetMainDatabaseType(common.DatabaseType(dialect))
			t.Cleanup(func() {
				DB, constant.BodyAuditCompactStorage = old, compact
				common.SetMainDatabaseType(kind)
				require.NoError(t, db.Migrator().DropTable(tables...))
			})
			versionSQL := "select version()"
			if dialect == "sqlite" {
				versionSQL = "select sqlite_version()"
			}
			var version string
			require.NoError(t, db.Raw(versionSQL).Scan(&version).Error)
			t.Log(version)
			func() {
				prior := LOG_DB
				LOG_DB = db
				defer func() { LOG_DB = prior }()
				require.NoError(t, db.AutoMigrate(&Log{}))
				defer db.Migrator().DropTable(&Log{})
				rows := []Log{
					{UserId: 7, TokenId: 4, RequestId: "shared", Type: 5, CreatedAt: 10, ChannelId: 12, Other: `{"status_code":429,"admin_info":{"request_policy":[{"attempt":1,"decision":{"action":"retry","reason":"retry_status_matched"}}]}}`},
					{UserId: 8, TokenId: 4, RequestId: "shared", Type: 5, CreatedAt: 11, Other: `{"status_code":401}`},
					{UserId: 7, TokenId: 4, RequestId: "shared", Type: 2, CreatedAt: 12, ChannelId: 13},
					{UserId: 7, TokenId: 4, RequestId: "end", Type: 5, CreatedAt: 13, Content: "status_code=502, upstream stream ended with outcome client_gone", Other: `{"status_code":502}`},
				}
				require.NoError(t, db.Create(&rows).Error)
				filter := LogFilter{GroupRequests: true}
				logs, total, err := GetUserLogs(7, filter, 1, 1)
				require.NoError(t, err)
				require.EqualValues(t, 2, total)
				require.Len(t, logs, 1)
				require.Equal(t, "shared", logs[0].RequestId)
				require.Len(t, logs[0].Attempts, 2)
				require.Equal(t, "rate_limit", logs[0].Attempts[0].Category)
				require.Zero(t, logs[0].Attempts[0].Channel)
				require.Empty(t, logs[0].Attempts[0].Reason)
				require.Equal(t, "success", logs[0].Attempts[1].Result)
				filter.Type = 5
				logs, total, err = GetUserLogs(7, filter, 0, 10)
				require.NoError(t, err)
				require.EqualValues(t, 2, total)
				require.Equal(t, "client_disconnected", logs[0].Attempts[0].Category)
				require.Len(t, logs[1].Attempts, 2)
				require.Equal(t, "success", logs[1].Attempts[1].Result)
				plain, total, err := GetUserLogs(7, LogFilter{}, 0, 10)
				require.NoError(t, err)
				require.EqualValues(t, 3, total)
				require.Empty(t, plain[0].Attempts)
				// Exercise the admin query and its channel join without creating
				// the full application schema in a dedicated log database.
				type channelName struct {
					Id   int
					Name string
				}
				require.NoError(t, db.Table("channels").AutoMigrate(&channelName{}))
				defer db.Migrator().DropTable("channels")
				all, total, err := GetAllLogs(LogFilter{GroupRequests: true}, 0, 10)
				require.NoError(t, err)
				require.EqualValues(t, 3, total)
				require.Len(t, all, 3)
				require.Len(t, all[1].Attempts, 2)
				assert.Equal(t, 12, all[1].Attempts[0].Channel)
				assert.Equal(t, 13, all[1].Attempts[1].Channel)
				assert.Equal(t, "retry_status_matched", all[1].Attempts[0].Reason)
			}()
			for range 2 {
				require.NoError(t, db.AutoMigrate(tables...))
			}
			require.NoError(t, UpsertBodyAudit(&BodyAudit{RequestId: "fresh", ResponseBody: []byte("old inline"), CreatedAt: 100}))
			// Reproduce the deployed schema: all existing fields and indexes,
			// without any of the three new nullable payload links.
			for _, name := range []string{"request_blob_id", "response_blob_id", "client_response_blob_id"} {
				require.NoError(t, db.Migrator().DropColumn(&BodyAudit{}, name))
				require.False(t, db.Migrator().HasColumn(&BodyAudit{}, name))
			}
			raw := bytes.Repeat([]byte("data: {\"content\":\"中文\"}\r\n\r\n"), 400)
			constant.BodyAuditCompactStorage = false
			legacy, err := CreateAuditBlob(&AuditBlob{CaptureStage: "client_response", Body: raw})
			require.NoError(t, err)
			assert.Equal(t, int64(len(raw)), legacy.StoredSize)
			constant.BodyAuditCompactStorage = true
			for range 2 {
				require.NoError(t, db.AutoMigrate(tables...))
			}
			for _, idx := range []string{"idx_body_audits_request_id", "idx_body_audits_created_at", "idx_body_audits_user_id", "idx_body_audits_channel_id"} {
				assert.True(t, db.Migrator().HasIndex(&BodyAudit{}, idx), idx)
			}
			oldAudit, err := GetBodyAuditByRequestId("fresh")
			require.NoError(t, err)
			assert.Equal(t, "old inline", string(oldAudit.ResponseBody))
			oldBlob, err := GetAuditBlob(legacy.Id)
			require.NoError(t, err)
			assert.Equal(t, raw, oldBlob.Body)

			wire, err := CreateAuditBlob(&AuditBlob{CaptureStage: "upstream_response", Body: raw, OriginalSize: int64(len(raw) + 20), Truncated: true})
			require.NoError(t, err)
			assert.Less(t, wire.StoredSize, int64(len(raw)))
			client, err := CreateAuditCapture(&AuditBlob{CaptureStage: "client_response", Body: raw, Complete: true}, wire)
			require.NoError(t, err)
			assert.Zero(t, client.StoredSize)
			assert.Equal(t, raw, client.Body)
			require.NoError(t, UpsertBodyAudit(&BodyAudit{RequestId: "fresh", ResponseBlobId: wire.Id, ClientResponseBlobId: client.Id, ResponseBodyTruncated: true, ClientResponseComplete: true}))
			audit, err := GetBodyAuditByRequestId("fresh")
			require.NoError(t, err)
			assert.Equal(t, oldAudit.Id, audit.Id)
			assert.Equal(t, raw, audit.ResponseBody)
			assert.True(t, audit.ResponseBodyTruncated)
			delivery, err := GetBodyAuditDelivery("fresh")
			require.NoError(t, err)
			assert.Equal(t, raw, delivery.ClientResponseBody)
			assert.True(t, delivery.ClientResponseComplete)
			ok, err := SetStageBodyAuditOutput("fresh", []byte("edited"), 6)
			require.NoError(t, err)
			require.True(t, ok)
			delivery, err = GetBodyAuditDelivery("fresh")
			require.NoError(t, err)
			assert.Equal(t, "edited", string(delivery.ClientResponseBody))
			trace := &AuditTrace{RequestId: "fresh", CreatedAt: 100000, ClientResponseBlobId: client.Id}
			require.NoError(t, CreateAuditTrace(trace))
			attempt := &AuditAttempt{TraceId: trace.Id, ResponseBlobId: wire.Id, RequestBlobId: legacy.Id, HTTPStatus: 200}
			require.NoError(t, CreateAuditAttempt(attempt))
			require.NoError(t, UpdateAuditDecision(attempt.Id, 600000, 17953, true, "bad_response", "stop", "client_disconnected"))
			stored, err := GetAuditAttemptById(attempt.Id)
			require.NoError(t, err)
			assert.Equal(t, 200, stored.HTTPStatus)
			assert.Equal(t, "client_disconnected", stored.Outcome)
			assert.Equal(t, 17953, stored.ReceivedEventCount)
			assert.True(t, stored.DownstreamStarted)
			require.NoError(t, CreateAuditTrace(&AuditTrace{RequestId: "newer", CreatedAt: 200000}))
			retained, err := GetAuditTraceByRequestId("newer")
			require.NoError(t, err)
			require.NoError(t, CreateAuditAttempt(&AuditAttempt{TraceId: retained.Id, RequestBlobId: legacy.Id}))
			require.NoError(t, DeleteBodyAuditsBefore(101))
			require.NoError(t, DeleteAuditTracesBefore(101000))
			_, err = GetAuditBlob(client.Id)
			require.ErrorIs(t, err, gorm.ErrRecordNotFound)
			_, err = GetAuditBlob(legacy.Id)
			require.NoError(t, err, "a newer replay still depends on this payload")
			require.NoError(t, DeleteAuditTracesBefore(201000))
			_, err = GetAuditBlob(legacy.Id)
			require.ErrorIs(t, err, gorm.ErrRecordNotFound)
		})
	}
}

func setupAuditTraceTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	previousDB := DB
	t.Cleanup(func() { DB = previousDB })

	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(
		&AuditTrace{},
		&AuditAttempt{},
		&AuditWireSend{},
		&AuditBlob{},
		&AuditConfigSnapshot{},
		&AuditReplayGrant{},
	))
	DB = db
	return db
}

func TestAuditReplayGrantCanOnlyBeClaimedOnce(t *testing.T) {
	setupAuditTraceTestDB(t)

	grant := &AuditReplayGrant{
		TokenDigest: "digest-once",
		TraceId:     7,
		AttemptId:   9,
		Mode:        "exact_upstream",
		State:       "prepared",
		ExpiresAt:   2_000,
	}
	require.NoError(t, CreateAuditReplayGrant(grant))

	claimed, didClaim, err := ClaimAuditReplayGrant("digest-once", 7, 1_000)
	require.NoError(t, err)
	assert.True(t, didClaim)
	assert.Equal(t, "executing", claimed.State)

	repeated, didClaim, err := ClaimAuditReplayGrant("digest-once", 7, 1_001)
	require.NoError(t, err)
	assert.False(t, didClaim)
	assert.Equal(t, claimed.Id, repeated.Id)
}

func TestAuditStorageRejectsCorruptCaptures(t *testing.T) {
	db := setupAuditTraceTestDB(t)
	body := bytes.Repeat([]byte("a page of history\n"), 2048)
	src, err := CreateAuditBlob(&AuditBlob{CaptureStage: "client_request", Body: body})
	require.NoError(t, err)
	require.Less(t, src.StoredSize, int64(len(body)))
	ref, err := CreateAuditCapture(&AuditBlob{CaptureStage: "upstream_request", Body: body}, src)
	require.NoError(t, err)
	different, err := CreateAuditCapture(&AuditBlob{CaptureStage: "upstream_request", Body: append(body, '!')}, src)
	require.NoError(t, err)
	require.Positive(t, different.StoredSize)
	require.NoError(t, db.Model(&AuditBlob{}).Where("id = ?", src.Id).Update("body", bytes.Repeat([]byte{0}, int(src.StoredSize))).Error)
	_, err = GetAuditBlob(ref.Id)
	require.ErrorIs(t, err, errAuditPayload)
	require.NoError(t, DeleteAuditBlob(src.Id))
	_, err = GetAuditBlob(ref.Id)
	require.ErrorIs(t, err, errAuditPayload)
	intact, err := GetAuditBlob(different.Id)
	require.NoError(t, err)
	assert.Equal(t, different.Body, intact.Body)
}

func TestAuditReplayGrantRejectsExpiredConfirmation(t *testing.T) {
	setupAuditTraceTestDB(t)
	require.NoError(t, CreateAuditReplayGrant(&AuditReplayGrant{
		TokenDigest: "digest-expired", TraceId: 7, AttemptId: 9,
		Mode: "exact_upstream", State: "prepared", ExpiresAt: 999,
	}))

	_, claimed, err := ClaimAuditReplayGrant("digest-expired", 7, 1_000)
	assert.False(t, claimed)
	require.ErrorIs(t, err, ErrAuditReplayGrantExpired)
}

func TestAuditReplayGrantCannotBeConsumedThroughAnotherTrace(t *testing.T) {
	setupAuditTraceTestDB(t)
	require.NoError(t, CreateAuditReplayGrant(&AuditReplayGrant{
		TokenDigest: "digest-bound", TraceId: 7, AttemptId: 9,
		Mode: "exact_upstream", State: "prepared", ExpiresAt: 2_000,
	}))

	_, claimed, err := ClaimAuditReplayGrant("digest-bound", 8, 1_000)
	assert.False(t, claimed)
	require.ErrorIs(t, err, gorm.ErrRecordNotFound)
	stored, claimed, err := ClaimAuditReplayGrant("digest-bound", 7, 1_000)
	require.NoError(t, err)
	assert.True(t, claimed)
	assert.Equal(t, int64(7), stored.TraceId)
}

func TestAuditReplayGrantPersistsIdempotentResult(t *testing.T) {
	setupAuditTraceTestDB(t)
	grant := &AuditReplayGrant{
		TokenDigest: "digest-result", TraceId: 7, AttemptId: 9,
		Mode: "exact_upstream", State: "prepared", ExpiresAt: 2_000,
	}
	require.NoError(t, CreateAuditReplayGrant(grant))
	_, claimed, err := ClaimAuditReplayGrant(grant.TokenDigest, 7, 1_000)
	require.NoError(t, err)
	assert.True(t, claimed)
	require.NoError(t, CompleteAuditReplayGrant(grant.Id, 23, 200, 41, "completed", ""))

	stored, didClaim, err := ClaimAuditReplayGrant(grant.TokenDigest, 7, 1_001)
	require.NoError(t, err)
	assert.False(t, didClaim)
	assert.Equal(t, "completed", stored.State)
	assert.Equal(t, int64(23), stored.ReplayTraceId)
	assert.Equal(t, int64(41), stored.ResponseBlobId)
}

func TestAuditAttemptsPreserveEveryApplicationRetry(t *testing.T) {
	setupAuditTraceTestDB(t)

	trace := &AuditTrace{RequestId: "req-trace-retries", Source: "relay", Status: "recording"}
	require.NoError(t, CreateAuditTrace(trace))
	require.NoError(t, CreateAuditAttempt(&AuditAttempt{
		TraceId:     trace.Id,
		AttemptNo:   0,
		ChannelId:   3,
		State:       "failed",
		HTTPStatus:  500,
		RetryAction: "retry",
	}))
	require.NoError(t, CreateAuditAttempt(&AuditAttempt{
		TraceId:     trace.Id,
		AttemptNo:   1,
		ChannelId:   8,
		State:       "succeeded",
		HTTPStatus:  200,
		RetryAction: "stop",
	}))

	attempts, err := ListAuditAttempts(trace.Id)
	require.NoError(t, err)
	require.Len(t, attempts, 2)
	assert.Equal(t, 0, attempts[0].AttemptNo)
	assert.Equal(t, 3, attempts[0].ChannelId)
	assert.Equal(t, 1, attempts[1].AttemptNo)
	assert.Equal(t, 8, attempts[1].ChannelId)
}

func TestAuditAttemptNumberIsUniqueWithinTrace(t *testing.T) {
	setupAuditTraceTestDB(t)

	trace := &AuditTrace{RequestId: "req-trace-unique", Source: "relay", Status: "recording"}
	require.NoError(t, CreateAuditTrace(trace))
	require.NoError(t, CreateAuditAttempt(&AuditAttempt{TraceId: trace.Id, AttemptNo: 0}))

	err := CreateAuditAttempt(&AuditAttempt{TraceId: trace.Id, AttemptNo: 0})
	require.Error(t, err)
}

func TestAuditConfigSnapshotDeduplicatesCanonicalPayload(t *testing.T) {
	setupAuditTraceTestDB(t)

	first, err := GetOrCreateAuditConfigSnapshot("channel", []byte(`{"channel_id":3,"param_override":{}}`))
	require.NoError(t, err)
	second, err := GetOrCreateAuditConfigSnapshot("channel", []byte(`{"channel_id":3,"param_override":{}}`))
	require.NoError(t, err)

	assert.Equal(t, first.Id, second.Id)
	assert.Equal(t, first.Digest, second.Digest)
}

func TestFinalizeAuditTraceKeepsFinalAttemptAndClientResult(t *testing.T) {
	setupAuditTraceTestDB(t)

	trace := &AuditTrace{RequestId: "req-trace-final", Source: "relay", Status: "recording"}
	require.NoError(t, CreateAuditTrace(trace))
	attempt := &AuditAttempt{TraceId: trace.Id, AttemptNo: 0, State: "succeeded"}
	require.NoError(t, CreateAuditAttempt(attempt))
	blob, err := CreateAuditBlob(&AuditBlob{
		CaptureStage: "client_response",
		MediaType:    "application/json",
		Body:         []byte(`{"ok":true}`),
		OriginalSize: 11,
		Complete:     true,
	})
	require.NoError(t, err)

	require.NoError(t, FinalizeAuditTrace(trace.Id, attempt.Id, blob.Id, "succeeded", "protocol_terminal"))
	stored, err := GetAuditTraceByRequestId(trace.RequestId)
	require.NoError(t, err)
	assert.Equal(t, attempt.Id, stored.FinalAttemptId)
	assert.Equal(t, blob.Id, stored.ClientResponseBlobId)
	assert.Equal(t, "succeeded", stored.Status)
	assert.Equal(t, "protocol_terminal", stored.ClientTerminalKind)
}

func TestSetAuditTraceOriginalRequestBlobIfEmptyPreservesFirstCapture(t *testing.T) {
	setupAuditTraceTestDB(t)
	trace := &AuditTrace{RequestId: "req-original-capture", Source: "relay", Status: "recording"}
	require.NoError(t, CreateAuditTrace(trace))

	assigned, err := SetAuditTraceOriginalRequestBlobIfEmpty(trace.Id, 11)
	require.NoError(t, err)
	assert.True(t, assigned)
	assigned, err = SetAuditTraceOriginalRequestBlobIfEmpty(trace.Id, 22)
	require.NoError(t, err)
	assert.False(t, assigned)

	stored, err := GetAuditTraceById(trace.Id)
	require.NoError(t, err)
	assert.Equal(t, int64(11), stored.OriginalRequestBlobId)
}

func TestMarkAuditTraceReplayOfLinksGeneratedTraceOnce(t *testing.T) {
	setupAuditTraceTestDB(t)
	trace := &AuditTrace{RequestId: "req-generated-replay", Source: "relay", Status: "succeeded"}
	require.NoError(t, CreateAuditTrace(trace))

	require.NoError(t, MarkAuditTraceReplayOf(trace.RequestId, 41, "replay_client_level"))
	stored, err := GetAuditTraceById(trace.Id)
	require.NoError(t, err)
	assert.Equal(t, int64(41), stored.ReplayOfTraceId)
	assert.Equal(t, "replay_client_level", stored.Source)

	err = MarkAuditTraceReplayOf(trace.RequestId, 42, "replay_client_level")
	require.ErrorIs(t, err, ErrAuditTraceAlreadyLinkedToReplay)
}

func TestDeleteAuditTracesBeforeRemovesOwnedAttemptsAndBlobs(t *testing.T) {
	setupAuditTraceTestDB(t)
	trace := &AuditTrace{RequestId: "req-expired", Source: "relay", Status: "succeeded", CreatedAt: 10}
	require.NoError(t, CreateAuditTrace(trace))
	requestBlob, err := CreateAuditBlob(&AuditBlob{CaptureStage: "upstream_request", Body: []byte(`{}`)})
	require.NoError(t, err)
	responseBlob, err := CreateAuditBlob(&AuditBlob{CaptureStage: "upstream_response", Body: []byte(`{}`)})
	require.NoError(t, err)
	clientBlob, err := CreateAuditBlob(&AuditBlob{CaptureStage: "client_response", Body: []byte(`{}`)})
	require.NoError(t, err)
	attempt := &AuditAttempt{TraceId: trace.Id, AttemptNo: 0, RequestBlobId: requestBlob.Id, ResponseBlobId: responseBlob.Id}
	require.NoError(t, CreateAuditAttempt(attempt))
	require.NoError(t, DB.Model(&AuditTrace{}).Where("id = ?", trace.Id).Update("client_response_blob_id", clientBlob.Id).Error)
	grant := &AuditReplayGrant{
		TokenDigest: "unused-expired-preview", TraceId: trace.Id, Mode: "client_level",
		State: "prepared", ExpiresAt: time.Now().Add(-time.Minute).UnixMilli(),
	}
	require.NoError(t, CreateAuditReplayGrant(grant))

	require.NoError(t, DeleteAuditTracesBefore(20))
	_, err = GetAuditTraceByRequestId(trace.RequestId)
	require.ErrorIs(t, err, gorm.ErrRecordNotFound)
	attempts, err := ListAuditAttempts(trace.Id)
	require.NoError(t, err)
	assert.Empty(t, attempts)
	for _, id := range []int64{requestBlob.Id, responseBlob.Id, clientBlob.Id} {
		_, err = GetAuditBlob(id)
		require.ErrorIs(t, err, gorm.ErrRecordNotFound)
	}
	require.ErrorIs(t, DB.First(&AuditReplayGrant{}, grant.Id).Error, gorm.ErrRecordNotFound)
}

func TestDeleteAuditTracesBeforeRemovesExpiredUnusedPreviewGrantForRetainedTrace(t *testing.T) {
	setupAuditTraceTestDB(t)
	trace := &AuditTrace{RequestId: "req-retained", Source: "relay", Status: "succeeded", CreatedAt: 100}
	require.NoError(t, CreateAuditTrace(trace))
	grant := &AuditReplayGrant{
		TokenDigest: "unused-expired-retained", TraceId: trace.Id, Mode: "client_level",
		State: "prepared", ExpiresAt: time.Now().Add(-time.Minute).UnixMilli(),
	}
	require.NoError(t, CreateAuditReplayGrant(grant))

	require.NoError(t, DeleteAuditTracesBefore(20))
	_, err := GetAuditTraceByRequestId(trace.RequestId)
	require.NoError(t, err)
	require.ErrorIs(t, DB.First(&AuditReplayGrant{}, grant.Id).Error, gorm.ErrRecordNotFound)
}

func TestDeleteAuditTracesBeforeKeepsInFlightGrantForRetainedTrace(t *testing.T) {
	setupAuditTraceTestDB(t)
	trace := &AuditTrace{RequestId: "req-in-flight", Source: "relay", Status: "recording", CreatedAt: 100}
	require.NoError(t, CreateAuditTrace(trace))
	grant := &AuditReplayGrant{
		TokenDigest: "expired-but-in-flight", TraceId: trace.Id, Mode: "client_level",
		State: "executing", ExpiresAt: time.Now().Add(-time.Minute).UnixMilli(),
	}
	require.NoError(t, CreateAuditReplayGrant(grant))

	require.NoError(t, DeleteAuditTracesBefore(20))
	require.NoError(t, DB.First(&AuditReplayGrant{}, grant.Id).Error)
}
