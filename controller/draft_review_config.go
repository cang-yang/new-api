package controller

import (
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/draftreview"
	"github.com/gin-gonic/gin"
)

// Project only the fields required by the picker, never credentials or headers.
func DraftReviewCandidates(c *gin.Context) {
	channelCandidates(c, reviewChildTypes)
}

func RecoveryCandidates(c *gin.Context) {
	var types []int
	for kind := range constant.ChannelTypeNames {
		if kind > 0 && kind != constant.ChannelTypeDraftReview {
			types = append(types, kind)
		}
	}
	channelCandidates(c, types)
}

func channelCandidates(c *gin.Context, types []int) {
	type candidate struct {
		ID     int    `json:"id"`
		Name   string `json:"name"`
		Models string `json:"models"`
		Group  string `json:"group"`
		Type   int    `json:"type"`
	}
	rows := []candidate{}
	err := model.DB.Model(&model.Channel{}).Select([]string{"id", "name", "models", "group", "type"}).
		Where("status = ? AND type IN ?", common.ChannelStatusEnabled, types).Order("id").Find(&rows).Error
	if err != nil {
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, rows)
}

var reviewChildTypes = []int{constant.ChannelTypeOpenAI, constant.ChannelTypeNewAPI, constant.ChannelTypeDeepSeek, constant.ChannelTypeOpenRouter}

type reviewChannelRef struct {
	ID    int    `json:"channel_id"`
	Model string `json:"model"`
}
type reviewChannelConfig struct {
	Version int                `json:"version"`
	Draft   reviewChannelRef   `json:"draft"`
	Review  reviewChannelRef   `json:"review"`
	Rules   draftreview.Config `json:"rules"`
}

func readReviewConfig(ch *model.Channel) (reviewChannelConfig, *draftreview.Plan, error) {
	var cfg reviewChannelConfig
	if len(ch.Other) > 65536 || common.UnmarshalJsonStr(ch.Other, &cfg) != nil || cfg.Version != 1 {
		return cfg, nil, errors.New("invalid draft/review configuration")
	}
	if cfg.Draft.ID == cfg.Review.ID {
		return cfg, nil, errors.New("select two different channels")
	}
	for _, ref := range []reviewChannelRef{cfg.Draft, cfg.Review} {
		if ref.ID < 1 || ref.ID == ch.Id || strings.TrimSpace(ref.Model) == "" || len(ref.Model) > 255 {
			return cfg, nil, errors.New("invalid stage channel or model")
		}
	}
	p, e := draftreview.Compile(cfg.Rules)
	return cfg, p, e
}
func validateReviewChannel(ch *model.Channel) error {
	cfg, _, err := readReviewConfig(ch)
	if err != nil {
		return err
	}
	empty := func(s *string) bool { return s == nil || *s == "" || *s == "{}" }
	if ch.Key != "" || !empty(ch.BaseURL) || !empty(ch.ModelMapping) || !empty(ch.StatusCodeMapping) || !empty(ch.ParamOverride) || !empty(ch.HeaderOverride) || !empty(ch.Setting) || ch.ChannelInfo.IsMultiKey || (ch.OtherSettings != "" && ch.OtherSettings != "{}") {
		return errors.New("a composite channel cannot have credentials, provider settings, presets or overrides")
	}
	if strings.TrimSpace(ch.Name) == "" || len(ch.GetModels()) == 0 || ch.Group == "" {
		return errors.New("select a public model and a channel group")
	}
	for _, name := range strings.Split(ch.Models, ",") {
		if name == "" || len(name) > 255 || strings.TrimSpace(name) != name {
			return errors.New("invalid public model name")
		}
	}
	if ch.TestModel != nil && *ch.TestModel != "" && !slices.Contains(ch.GetModels(), *ch.TestModel) {
		return errors.New("test model must be one of the channel models")
	}
	for _, ref := range []reviewChannelRef{cfg.Draft, cfg.Review} {
		child, e := model.GetChannelById(ref.ID, false)
		if e != nil || !reviewChildSupported(child) || child.Status != common.ChannelStatusEnabled || !slices.Contains(child.GetModels(), ref.Model) {
			return fmt.Errorf("channel %d or its selected model is unavailable", ref.ID)
		}
		for _, g := range ch.GetGroups() {
			if !slices.Contains(child.GetGroups(), g) {
				return fmt.Errorf("channel %d is not available in group %s", ref.ID, g)
			}
		}
	}
	return nil
}
func reviewChildSupported(ch *model.Channel) bool {
	return ch != nil && slices.Contains(reviewChildTypes, ch.Type) && len(ch.GetSetting().TaskPluginBindings()) == 0
}
