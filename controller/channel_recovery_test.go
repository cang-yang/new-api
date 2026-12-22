package controller

import (
	"context"
	"errors"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	taskdto "github.com/QuantumNous/new-api/dto"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/channelpolicy"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
)

func recoveryFixture() *dto.ChannelRecovery {
	return &dto.ChannelRecovery{Mode: "custom", MaxRetries: 2, MaxWait: 6, Rules: []dto.RecoveryRule{{
		Name: "temporary", Enabled: true, Models: []string{"alias"}, Kind: "status", Statuses: "429, 500-599", Effect: "retry",
		Steps: []dto.RecoveryStep{{Action: "same", Attempts: 2, Delay: 2, Backoff: true}},
	}}}
}

func TestChannelRecoveryGuards(t *testing.T) {
	policy, err := channelpolicy.Compile(recoveryFixture(), 1)
	require.NoError(t, err)
	for _, reason := range []string{"client_canceled", "downstream_started", "system_retry_exclusion", "pinned_channel", "recovery_wait_limit", "recovery_unmatched", "attempt_budget_exhausted"} {
		t.Run(reason, func(t *testing.T) {
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest("POST", "/v1/chat/completions", nil)
			r := recoveryRun{Policy: policy, model: "alias", rule: -1}
			e := types.NewOpenAIError(errors.New("busy"), types.ErrorCodeBadResponseStatusCode, 503)
			switch reason {
			case "client_canceled":
				ctx, cancel := context.WithCancel(c.Request.Context())
				cancel()
				c.Request = c.Request.WithContext(ctx)
			case "downstream_started":
				c.Writer.WriteHeaderNow()
			case "system_retry_exclusion":
				c.Set("recovery_status", 504)
			case "pinned_channel":
				service.GetChannelConstraints(c).AddPin(taskdto.ChannelPin{ChannelId: 1, Source: taskdto.PinSourceToken, RetryMode: taskdto.PinRetrySingleAttempt})
			case "recovery_wait_limit":
				c.Set("recovery_retry_after", "7")
			case "recovery_unmatched":
				r.model = "upstream-name"
			case "attempt_budget_exhausted":
				require.EqualValues(t, 2000, r.decide(c, e, nil).WaitMS)
				require.EqualValues(t, 4000, r.decide(c, e, nil).WaitMS)
			}
			got := r.decide(c, e, nil)
			require.Equal(t, "stop", got.Action)
			require.Equal(t, reason, got.Reason)
		})
	}
}

func TestRecoveryChannelDatabases(t *testing.T) {
	for _, tc := range []struct{ kind, env string }{{"sqlite", ""}, {"mysql", "TEST_MYSQL_DSN"}, {"postgres", "TEST_POSTGRES_DSN"}} {
		t.Run(tc.kind, func(t *testing.T) {
			dsn := ""
			if tc.env != "" {
				dsn = os.Getenv(tc.env)
			}
			if tc.env != "" && dsn == "" {
				t.Skip("isolated database unavailable")
			}
			db := modelManagementDB(t, tc.kind, dsn)
			ch := model.Channel{Name: "test", Type: constant.ChannelTypeGemini, Models: "alias", Group: "default", Key: "test", Status: common.ChannelStatusEnabled}
			ch.SetSetting(dto.ChannelSettings{Recovery: recoveryFixture()})
			require.NoError(t, db.Create(&ch).Error)
			require.NoError(t, ch.AddAbilities(db))
			saved, err := model.CacheGetChannel(ch.Id)
			require.NoError(t, err)
			require.Equal(t, recoveryFixture(), saved.GetSetting().Recovery)
			require.True(t, model.IsChannelEnabledForGroupModel("default", "alias", ch.Id))
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			RecoveryCandidates(c)
			require.Equal(t, 200, c.Writer.Status())
			require.Contains(t, rec.Body.String(), `"models":"alias"`)
			require.NotContains(t, rec.Body.String(), `"key":`)
		})
	}
}
