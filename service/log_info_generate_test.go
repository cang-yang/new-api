package service

import (
	"testing"

	"github.com/QuantumNous/new-api/model"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestStreamStatusLogsProtectedPartialText(t *testing.T) {
	info := &relaycommon.RelayInfo{
		IsStream: true, StreamStatus: relaycommon.NewStreamStatus(),
		ChannelMeta: &relaycommon.ChannelMeta{ChannelSetting: dto.ChannelSettings{
			StreamGuard: &dto.StreamGuard{TimeoutSeconds: 600, ReserveSeconds: 30},
		}},
	}
	info.StreamStatus.SetEndReason(relaycommon.StreamEndReasonProtected, nil)
	info.StreamStatus.MarkCompleted()
	other := model.NewLogOther()
	appendStreamStatus(info, other)
	stream, ok := other.Snapshot()["stream_status"].(map[string]any)
	require.True(t, ok)
	assert.Equal(t, "ok", stream["status"])
	assert.Equal(t, "channel_deadline_length", stream["end_reason"])
	assert.Equal(t, "length", stream["finish_reason"])
	assert.Equal(t, 570, stream["protected_after_seconds"])
}

func TestAppendStreamStatusIncludesUnifiedOutcome(t *testing.T) {
	info := &relaycommon.RelayInfo{IsStream: true, ReceivedResponseCount: 3, StreamStatus: relaycommon.NewStreamStatus()}
	info.StreamStatus.SetEndReason(relaycommon.StreamEndReasonEOF, nil)
	other := model.NewLogOther()

	appendStreamStatus(info, other)

	stream, ok := other.Snapshot()["stream_status"].(map[string]interface{})
	require.True(t, ok)
	assert.Equal(t, "error", stream["status"])
	assert.Equal(t, "incomplete", stream["outcome"])
	assert.Equal(t, 3, stream["received_event_count"])
}
