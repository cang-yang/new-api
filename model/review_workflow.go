package model

import (
	"errors"
	"github.com/QuantumNous/new-api/constant"
	"gorm.io/gorm"
)

var ErrReviewWorkflowChanged = errors.New("workflow changed since it was opened")

// A composite edit never writes provider credentials, status or adaptation.
// Rebuild routing and change the recipe under the same transaction.
func (ch *Channel) UpdateReviewWorkflow(previous string) error {
	err := DB.Transaction(func(tx *gorm.DB) error {
		var current Channel
		if err := lockForUpdate(tx).First(&current, ch.Id).Error; err != nil {
			return err
		}
		if current.Type != constant.ChannelTypeDraftReview || current.Other != previous {
			return ErrReviewWorkflowChanged
		}
		fields := []string{"name", "models", "group", "priority", "weight", "other"}
		if ch.Tag != nil {
			fields = append(fields, "tag")
		} else {
			ch.Tag = current.Tag // old editors omit this field; keep routing tags in sync
		}
		if ch.Remark != nil {
			fields = append(fields, "remark")
		}
		if ch.TestModel != nil {
			fields = append(fields, "test_model")
		}
		q := tx.Model(&current).Where("other = ?", previous).Select(fields).Updates(ch)
		if q.Error != nil {
			return q.Error
		}
		if q.RowsAffected != 1 {
			return ErrReviewWorkflowChanged
		}
		ch.Status = current.Status
		return ch.UpdateAbilities(tx)
	})
	if err == nil {
		BumpSyncTopic(SyncTopicChannels)
	}
	return err
}
