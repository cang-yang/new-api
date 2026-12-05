package service

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strconv"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/contentpolicy"
	"github.com/gin-gonic/gin"
	"github.com/go-redis/redis/v8"
)

// Both window and lease use the shared clock. A stale probe cannot close
// the circuit while another request owns the lease.
var circuitScript = redis.NewScript(`
local t=redis.call('TIME')
local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
local k=KEYS[1]
local window=KEYS[2]
local mode=ARGV[1]
local req=ARGV[2]
local untilAt=tonumber(redis.call('HGET',k,'until') or 0)
local owner=redis.call('HGET',k,'owner')
local lease=tonumber(redis.call('HGET',k,'lease') or 0)
if mode=='reset' then redis.call('DEL',k,window); return 0 end
if mode=='try' then
 if untilAt>0 and lease<=now then redis.call('HSET',k,'until',now) end
 return 0
end
if mode=='admit' then
 if untilAt==0 then return 0 end
 if untilAt>now or lease>now then return 1 end
 redis.call('HSET',k,'owner',req,'lease',now+120000)
 return 2
end
if mode=='success' then
 if owner==req and lease>now then redis.call('DEL',k,window) end
 return 0
end
if mode=='release' then
 if owner==req then redis.call('HDEL',k,'owner','lease') end
 return 0
end
local delay=30000
if untilAt~=0 then
 if owner~=req or lease<=now then return 0 end
 delay=math.min(900000,2*tonumber(redis.call('HGET',k,'delay') or 30000))
else
 redis.call('ZREMRANGEBYSCORE',window,'-inf',now-120000)
 redis.call('ZADD',window,'NX',now,req)
 redis.call('PEXPIRE',window,120000)
 if redis.call('ZCARD',window)<3 then return 0 end
end
redis.call('HSET',k,'until',now+delay,'delay',delay)
redis.call('HDEL',k,'owner','lease')
redis.call('PEXPIRE',k,86400000)
redis.call('DEL',window)
return delay`)

type ContentCircuit struct {
	prefix, id string
	model      string
	channel    int
	probe      bool
}

func NewContentCircuit(rs contentpolicy.Rules, model, id string) *ContentCircuit {
	var relevant contentpolicy.Rules
	for _, r := range rs {
		if r.Action == "cooldown" {
			relevant = append(relevant, r)
		}
	}
	if len(relevant) == 0 || id == "" {
		return nil
	}
	b, _ := json.Marshal(relevant)
	return &ContentCircuit{model: model, prefix: fmt.Sprintf("new-api:content:{%x}:", sha256.Sum256(append(append(b, 0), model...))), id: id}
}
func (h *ContentCircuit) op(c *gin.Context, ch int, mode string) (int64, bool) {
	if h == nil {
		return 0, true
	}
	if common.RedisEnabled && common.RDB != nil {
		k := fmt.Sprintf("%s%d", h.prefix, ch)
		ctx, cancel := context.WithTimeout(c.Request.Context(), 250*time.Millisecond)
		defer cancel()
		if v, e := circuitScript.Run(ctx, common.RDB, []string{k, k + ":hits"}, mode, h.id).Int64(); e == nil {
			return v, true
		}
	}
	RequestPolicy(c).AddEvent(PolicyEvent{ChannelID: ch, Decision: PolicyDecision{Action: "skip", Reason: "cooldown_store_unavailable", Source: "content"}})
	return 0, false
}
func (h *ContentCircuit) Allow(c *gin.Context, ch int) bool {
	if h == nil {
		return true
	}
	n, _ := h.op(c, ch, "admit")
	if n == 1 {
		RequestPolicy(c).AddEvent(PolicyEvent{ChannelID: ch, Decision: PolicyDecision{Action: "skip", Reason: "channel_model_cooling", Source: "content"}})
		return false
	}
	h.channel = ch
	h.probe = n == 2
	return true
}
func (h *ContentCircuit) Release(c *gin.Context) {
	if h != nil && h.probe {
		h.op(c, h.channel, "release")
		h.probe = false
	}
}
func (h *ContentCircuit) Complete(c *gin.Context) {
	if h != nil && h.probe {
		h.op(c, h.channel, "success")
		h.probe = false
	}
}
func (h *ContentCircuit) Fail(c *gin.Context) {
	if h != nil {
		n, _ := h.op(c, h.channel, "fail")
		h.probe = false
		if n > 0 {
			h.index(c)
			RequestPolicy(c).AddEvent(PolicyEvent{ChannelID: h.channel, Decision: PolicyDecision{Action: "cooldown", Reason: "channel_model_cooling", Source: "content"}})
		}
	}
}

const circuitIndex = "new-api:content-cooldown:recent"

type CircuitRecord struct {
	Structured bool   `json:"structured"`
	Channel    int    `json:"channel"`
	Model      string `json:"model"`
	Until      int64  `json:"until"`
	Probe      bool   `json:"probe"`
}
type circuitMember struct {
	Channel    int
	Model      string
	Structured bool
}

func (h *ContentCircuit) index(c *gin.Context) {
	// Resolve the same effective rule set used by admission. A JSON-only
	// cooldown must not be reset by an unrelated plain-text trial.
	plain := NewContentCircuit(model.ActiveContentRules(h.model).ForRequest(false), h.model, "admin")
	b, _ := json.Marshal(circuitMember{Channel: h.channel, Model: h.model, Structured: plain == nil || plain.prefix != h.prefix})
	ctx, cancel := context.WithTimeout(c.Request.Context(), 250*time.Millisecond)
	defer cancel()
	pipe := common.RDB.Pipeline()
	pipe.ZAdd(ctx, circuitIndex, &redis.Z{Score: float64(time.Now().UnixMilli()), Member: string(b)})
	pipe.ZRemRangeByRank(ctx, circuitIndex, 0, -1001)
	pipe.Expire(ctx, circuitIndex, 25*time.Hour)
	_, _ = pipe.Exec(ctx)
}

// The bounded administrative index is not consulted for routing. Resolve
// keys from active configuration, never accept a Redis key from the client.
func ListContentCircuits(ctx context.Context, offset int64) ([]CircuitRecord, bool, error) {
	out := []CircuitRecord{}
	if !common.RedisEnabled || common.RDB == nil {
		return out, false, nil
	}
	names, e := common.RDB.ZRevRange(ctx, circuitIndex, offset, offset+49).Result()
	if e != nil {
		return nil, false, e
	}
	pipe := common.RDB.Pipeline()
	type row struct {
		m circuitMember
		v *redis.SliceCmd
	}
	rows := []row{}
	for _, s := range names {
		var m circuitMember
		if json.Unmarshal([]byte(s), &m) != nil {
			continue
		}
		h := NewContentCircuit(model.ActiveContentRules(m.Model).ForRequest(m.Structured), m.Model, "admin")
		if h != nil {
			rows = append(rows, row{m, pipe.HMGet(ctx, fmt.Sprintf("%s%d", h.prefix, m.Channel), "until", "lease")})
		}
	}
	if len(rows) > 0 {
		if _, e = pipe.Exec(ctx); e != nil {
			return nil, false, e
		}
	}
	for _, row := range rows {
		v := row.v.Val()
		if len(v) != 2 || v[0] == nil {
			continue
		}
		until, _ := strconv.ParseInt(fmt.Sprint(v[0]), 10, 64)
		lease, _ := strconv.ParseInt(fmt.Sprint(v[1]), 10, 64)
		out = append(out, CircuitRecord{Channel: row.m.Channel, Model: row.m.Model, Structured: row.m.Structured, Until: until, Probe: lease > time.Now().UnixMilli()})
	}
	return out, len(names) == 50, nil
}
func ManageContentCircuit(c *gin.Context, m string, ch int, structured bool, mode string) bool {
	if (mode != "try" && mode != "reset") || ch <= 0 {
		return false
	}
	h := NewContentCircuit(model.ActiveContentRules(m).ForRequest(structured), m, "admin")
	if h == nil {
		return false
	}
	_, ok := h.op(c, ch, mode)
	return ok
}
