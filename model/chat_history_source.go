package model

import (
	"context"

	"github.com/QuantumNous/new-api/common"
	"gorm.io/gorm"
)

// The log and audit databases may be on different servers. Page the two
// owned sources independently; never join them across connections.
type HistoryPosition struct {
	Time    int64  `json:"t"`
	ID      int64  `json:"i"`
	Request string `json:"r,omitempty"`
}

func PersonalHistoryLogs(ctx context.Context, user int, f LogFilter, after HistoryPosition, ids []string, size int) ([]Log, error) {
	q, err := f.apply(LOG_DB.WithContext(ctx).Model(&Log{}).Where("user_id = ? AND type IN ? AND request_id <> ''", user, []int{LogTypeConsume, LogTypeError}))
	if err != nil {
		return nil, err
	}
	if ids != nil {
		q = q.Where("request_id IN ?", ids)
	}
	columns := []string{"created_at", "request_id", "model_name", "token_id", "token_name", "type", "group"}
	order := "created_at desc, id desc"
	if common.UsingLogDatabase(common.DatabaseTypeClickHouse) {
		order = clickHouseLogOrder("")
		if after.Time != 0 {
			q = q.Where("(created_at < ? OR (created_at = ? AND request_id < ?))", after.Time, after.Time, after.Request)
		}
	} else {
		columns = append(columns, "id")
		if after.Time != 0 {
			q = q.Where("(created_at < ? OR (created_at = ? AND id < ?))", after.Time, after.Time, after.ID)
		}
	}
	var logs []Log
	// Do not fetch content, IP, billing details or other payloads for a list.
	err = q.Select(columns).Order(order).Limit(size).Find(&logs).Error
	return logs, err
}

func PersonalHistoryTraces(ctx context.Context, user int, f LogFilter, after HistoryPosition, ids []string, size int) ([]AuditTrace, error) {
	q := DB.WithContext(ctx).Model(&AuditTrace{}).Where("user_id = ? AND request_id <> '' AND source IN ?", user, []string{"relay", "replay_client_level"})
	if f.StartTimestamp != 0 {
		q = q.Where("created_at >= ?", f.StartTimestamp*1000)
	}
	if f.EndTimestamp != 0 {
		q = q.Where("created_at < ?", (f.EndTimestamp+1)*1000)
	}
	if len(f.TokenIDs) != 0 {
		q = q.Where("token_id IN ?", f.TokenIDs)
	}
	if f.ModelName != "" {
		q = q.Where("request_model = ?", f.ModelName)
	}
	if f.Channel != 0 {
		// Channel is attempt metadata, not a property of a trace.
		return nil, nil
	}
	if ids != nil {
		q = q.Where("request_id IN ?", ids)
	}
	if after.Time != 0 {
		q = q.Where("(created_at < ? OR (created_at = ? AND id < ?))", after.Time, after.Time, after.ID)
	}
	var traces []AuditTrace
	err := q.Order("created_at desc, id desc").Limit(size).Find(&traces).Error
	return traces, err
}

// Prefer the latest eligible log; a refund/management event with the same ID
// must never conceal the corresponding user request.
func PersonalHistoryLog(ctx context.Context, user int, f LogFilter, id string) (*Log, error) {
	logs, err := PersonalHistoryLogs(ctx, user, f, HistoryPosition{}, []string{id}, 1)
	if err != nil {
		return nil, err
	}
	if len(logs) == 0 {
		return nil, gorm.ErrRecordNotFound
	}
	return &logs[0], nil
}

func PersonalHistoryGroups(ctx context.Context, user int, names []string, since, before int64) (map[string]string, error) {
	result := map[string]string{}
	if len(names) == 0 {
		return result, nil
	}
	var rows []Log
	q := LOG_DB.WithContext(ctx).Model(&Log{}).Where("user_id = ? AND type IN ? AND request_id <> ''", user, []int{LogTypeConsume, LogTypeError}).Where(map[string]any{"group": names})
	if since > 0 {
		q = q.Where("created_at >= ?", since)
	}
	if before > 0 {
		q = q.Where("created_at <= ?", before)
	}
	if err := q.Select("request_id", "group").Order("created_at desc").Find(&rows).Error; err != nil {
		return nil, err
	}
	for _, row := range rows {
		if _, ok := result[row.RequestId]; !ok {
			result[row.RequestId] = row.Group
		}
	}
	return result, nil
}
