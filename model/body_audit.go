package model

import (
	"time"

	"gorm.io/gorm/clause"
)

// BodyAudit stores request and response payloads separately from usage logs so
// normal log list queries stay small and fast. RequestId links the row to Log.
type BodyAudit struct {
	Id        int64  `json:"id" gorm:"primaryKey;autoIncrement"`
	RequestId string `json:"request_id" gorm:"size:64;uniqueIndex;not null"`
	CreatedAt int64  `json:"created_at" gorm:"bigint;index"`
	UpdatedAt int64  `json:"updated_at" gorm:"bigint"`
	UserId    int    `json:"user_id" gorm:"index"`
	ChannelId int    `json:"channel_id" gorm:"index"`
	ModelName string `json:"model_name" gorm:"size:256"`
	// Nullable on existing rows. Inline bytes remain the fallback if trace
	// capture fails or a composite stage has a separate processed delivery.
	RequestBlobId               int64  `json:"-"`
	ResponseBlobId              int64  `json:"-"`
	ClientResponseBlobId        int64  `json:"-"`
	RequestBody                 []byte `json:"-"`
	RequestBodySize             int64  `json:"request_body_size"`
	RequestBodyTruncated        bool   `json:"request_body_truncated"`
	ResponseBody                []byte `json:"-"`
	ResponseBodySize            int64  `json:"response_body_size"`
	ResponseBodyTruncated       bool   `json:"response_body_truncated"`
	ResponseStatus              int    `json:"response_status"`
	ResponseContentType         string `json:"response_content_type" gorm:"size:256"`
	ResponseComplete            bool   `json:"response_complete"`
	ClientResponseBody          []byte `json:"-"`
	ClientResponseBodySize      int64  `json:"client_response_body_size"`
	ClientResponseBodyTruncated bool   `json:"client_response_body_truncated"`
	ClientResponseStatus        int    `json:"client_response_status"`
	ClientResponseContentType   string `json:"client_response_content_type" gorm:"size:256"`
	ClientResponseComplete      bool   `json:"client_response_complete"`
}

func UpsertBodyAudit(audit *BodyAudit) error {
	now := time.Now().Unix()
	if audit.CreatedAt == 0 {
		audit.CreatedAt = now
	}
	audit.UpdatedAt = now
	return DB.Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "request_id"}},
		DoUpdates: clause.AssignmentColumns([]string{
			"updated_at",
			"user_id",
			"channel_id",
			"model_name",
			"request_blob_id",
			"response_blob_id",
			"client_response_blob_id",
			"request_body",
			"request_body_size",
			"request_body_truncated",
			"response_body",
			"response_body_size",
			"response_body_truncated",
			"response_status",
			"response_content_type",
			"response_complete",
			"client_response_body",
			"client_response_body_size",
			"client_response_body_truncated",
			"client_response_status",
			"client_response_content_type",
			"client_response_complete",
		}),
	}).Create(audit).Error
}

func GetBodyAuditByRequestId(requestId string) (*BodyAudit, error) {
	return readBodyAudit(requestId, false)
}

func GetBodyAuditDelivery(requestId string) (*BodyAudit, error) {
	return readBodyAudit(requestId, true)
}

func readBodyAudit(requestId string, deliveryOnly bool) (*BodyAudit, error) {
	var audit BodyAudit
	q := DB.Where("request_id = ?", requestId)
	if deliveryOnly {
		q = q.Select("client_response_blob_id", "client_response_body", "client_response_body_size",
			"client_response_content_type", "client_response_complete", "client_response_body_truncated", "client_response_status")
	}
	if err := q.First(&audit).Error; err != nil {
		return nil, err
	}
	fields := []struct {
		id    int64
		stage string
		dst   *[]byte
	}{
		{audit.RequestBlobId, "upstream_request", &audit.RequestBody},
		{audit.ResponseBlobId, "upstream_response", &audit.ResponseBody},
		{audit.ClientResponseBlobId, "client_response", &audit.ClientResponseBody},
	}
	var ids []int64
	for _, f := range fields {
		if f.id != 0 {
			ids = append(ids, f.id)
		}
	}
	blobs, err := loadAuditBlobs(ids)
	if err != nil {
		return nil, err
	}
	for _, f := range fields {
		if f.id == 0 {
			continue
		}
		if blobs[f.id].CaptureStage != f.stage {
			return nil, errAuditPayload
		}
		*f.dst = blobs[f.id].Body
	}
	return &audit, nil
}

// The child channel's delivery boundary is distinct from both its wire response
// and the parent workflow's delivery. Attach it only to an existing capture.
func SetStageBodyAuditOutput(id string, body []byte, size int64) (bool, error) {
	result := DB.Model(&BodyAudit{}).Where("request_id = ?", id).Updates(map[string]any{
		"client_response_blob_id": 0, "client_response_body": body, "client_response_body_size": size,
		"client_response_body_truncated": int64(len(body)) != size,
		"client_response_complete":       int64(len(body)) == size,
		"client_response_content_type":   "application/json", "client_response_status": 200,
	})
	return result.RowsAffected == 1, result.Error
}

func DeleteBodyAuditsBefore(timestamp int64) error {
	for {
		var ids []int64
		if err := DB.Model(&BodyAudit{}).Where("created_at < ?", timestamp).Order("created_at").Limit(auditExpiryBatch).Pluck("id", &ids).Error; err != nil {
			return err
		}
		if len(ids) == 0 {
			return nil
		}
		if err := DB.Where("id IN ? AND created_at < ?", ids, timestamp).Delete(&BodyAudit{}).Error; err != nil {
			return err
		}
	}
}
