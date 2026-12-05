package service

import (
	"net/http/httptest"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/pkg/contentpolicy"
	"github.com/alicebob/miniredis/v2"
	"github.com/gin-gonic/gin"
	"github.com/go-redis/redis/v8"
	"github.com/stretchr/testify/require"
)

func TestContentCircuitSharedLeaseAndExponentialBackoff(t *testing.T) {
	m := miniredis.RunT(t)
	now := time.Unix(1000, 0)
	m.SetTime(now)
	prev, enabled := common.RDB, common.RedisEnabled
	common.RDB = redis.NewClient(&redis.Options{Addr: m.Addr()})
	common.RedisEnabled = true
	t.Cleanup(func() { common.RDB.Close(); common.RDB, common.RedisEnabled = prev, enabled })
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest("POST", "/", nil)
	rs := contentpolicy.Rules{{Name: "x", Action: "cooldown"}}
	makeCircuit := func(id string) *ContentCircuit { return NewContentCircuit(rs, "alias", id) }
	for _, id := range []string{"a", "a", "b", "c"} {
		h := makeCircuit(id)
		require.True(t, h.Allow(c, 1))
		h.Fail(c)
	}
	h := makeCircuit("d")
	require.False(t, h.Allow(c, 1))
	require.True(t, h.Allow(c, 2))
	require.True(t, NewContentCircuit(rs, "other", "z").Allow(c, 1))
	now = now.Add(31 * time.Second)
	m.SetTime(now)
	require.True(t, h.Allow(c, 1))
	require.True(t, h.probe)
	require.False(t, makeCircuit("e").Allow(c, 1))
	h.Fail(c)
	now = now.Add(31 * time.Second)
	m.SetTime(now)
	require.False(t, makeCircuit("e").Allow(c, 1))
	now = now.Add(30 * time.Second)
	m.SetTime(now)
	h = makeCircuit("e")
	require.True(t, h.Allow(c, 1))
	h.Release(c)
	h = makeCircuit("f")
	require.True(t, h.Allow(c, 1))
	h.Complete(c)
	h = makeCircuit("g")
	require.True(t, h.Allow(c, 1))
	require.False(t, h.probe)
}
