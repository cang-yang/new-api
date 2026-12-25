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
			require.NoError(t, CreateAuditAttempt(&AuditAttempt{TraceId: trace.Id, ResponseBlobId: wire.Id, RequestBlobId: legacy.Id}))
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
