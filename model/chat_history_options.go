package model

import (
	"context"
	"sort"

	"gorm.io/gorm"
)

type HistoryKeyOption struct {
	Id   int    `json:"id"`
	Name string `json:"name"`
}

type HistoryOptions struct {
	Tokens []HistoryKeyOption `json:"tokens"`
	Models []string           `json:"models"`
	Groups []string           `json:"groups"`
}

// Read labels, never token credentials or message bodies. Audit metadata and
// tokens are in the primary database; usage logs may be in a separate store.
func GetHistoryOptions(ctx context.Context, user int, since int64) (HistoryOptions, error) {
	out := HistoryOptions{Tokens: []HistoryKeyOption{}, Models: []string{}, Groups: []string{}}
	logs := LOG_DB.WithContext(ctx).Model(&Log{}).Where("user_id = ? AND created_at >= ? AND type IN ? AND request_id <> ''", user, since, []int{LogTypeConsume, LogTypeError}).Session(&gorm.Session{})
	var historical []struct {
		TokenId   int
		TokenName string
	}
	if err := logs.Where("token_id > 0").Distinct("token_id", "token_name").Order("token_id, token_name").Scan(&historical).Error; err != nil {
		return out, err
	}
	names := map[int]string{}
	for _, k := range historical {
		names[k.TokenId] = k.TokenName
	}
	var current []HistoryKeyOption
	if err := DB.WithContext(ctx).Model(&Token{}).Select("id, name").Where("user_id = ?", user).Scan(&current).Error; err != nil {
		return out, err
	}
	for _, k := range current {
		names[k.Id] = k.Name
	}
	for id, name := range names {
		out.Tokens = append(out.Tokens, HistoryKeyOption{id, name})
	}
	sort.Slice(out.Tokens, func(i, j int) bool {
		a, b := out.Tokens[i], out.Tokens[j]
		return a.Name < b.Name || (a.Name == b.Name && a.Id < b.Id)
	})
	if err := logs.Where("model_name <> ''").Distinct().Pluck("model_name", &out.Models).Error; err != nil {
		return out, err
	}
	if err := logs.Where(logGroupCol+" <> ''").Distinct().Pluck("group", &out.Groups).Error; err != nil {
		return out, err
	}
	var aliases []string
	err := DB.WithContext(ctx).Model(&AuditTrace{}).Where("user_id = ? AND created_at >= ? AND request_model <> '' AND source IN ?", user, since*1000, []string{"relay", "replay_client_level"}).Distinct().Pluck("request_model", &aliases).Error
	out.Models = append(out.Models, aliases...)
	return out, err
}
