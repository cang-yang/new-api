package service

import (
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/cachex"
	"github.com/gin-gonic/gin"
	"github.com/samber/hot"
)

var recoveryCooldowns = sync.OnceValue(func() *cachex.HybridCache[int] {
	return cachex.NewHybridCache[int](cachex.HybridCacheConfig[int]{
		Namespace: cachex.Namespace("channel-recovery:v1"),
		Redis:     common.RDB, RedisEnabled: func() bool { return common.RedisEnabled && common.RDB != nil },
		RedisCodec: cachex.IntCodec{},
		Memory: func() *hot.HotCache[string, int] {
			return hot.NewHotCache[string, int](hot.LRU, 8192).WithTTL(time.Hour).Build()
		},
	})
})

func StartRecoveryCooldown(c *gin.Context, id int, name string, seconds int) {
	if seconds <= 0 {
		return
	}
	event := PolicyEvent{ChannelID: id, Decision: PolicyDecision{Action: "cooldown", Reason: "channel_model_cooling", Source: "channel"}}
	if err := recoveryCooldowns().SetWithTTL(fmt.Sprintf("%d:%s", id, name), 1, time.Duration(seconds)*time.Second); err != nil {
		event.Decision.Action, event.Decision.Reason = "skip", "cooldown_store_unavailable"
	}
	RequestPolicy(c).AddEvent(event)
}

func RecoveryCooling(c *gin.Context, ch *model.Channel, name string) bool {
	if ch == nil || ch.Setting == nil || !strings.Contains(*ch.Setting, `"recovery"`) || AuditReplayChannel(c) != 0 {
		return false
	}
	cfg := ch.GetSetting().Recovery
	if cfg == nil || cfg.Mode != "custom" {
		return false
	}
	for _, r := range cfg.Rules {
		if !r.Enabled || r.Effect != "retry" {
			continue
		}
		for _, s := range r.Steps {
			if s.Cooldown <= 0 || s.Action == "same" {
				continue
			}
			_, found, err := recoveryCooldowns().Get(fmt.Sprintf("%d:%s", ch.Id, name))
			if err != nil || !found {
				return false
			}
			RequestPolicy(c).AddEvent(PolicyEvent{ChannelID: ch.Id, Decision: PolicyDecision{Action: "skip", Reason: "channel_model_cooling", Source: "channel"}})
			return true
		}
	}
	return false
}
