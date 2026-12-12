package model

import (
	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/require"
	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/schema"
	"os"
	"path/filepath"
	"testing"
)

func TestReviewWorkflowDatabaseMatrix(t *testing.T) {
	for _, dialect := range []string{"sqlite", "mysql", "postgres"} {
		t.Run(dialect, func(t *testing.T) {
			var driver gorm.Dialector
			switch dialect {
			case "sqlite":
				driver = sqlite.Open(filepath.Join(t.TempDir(), "workflow.db"))
			case "mysql":
				dsn := os.Getenv("TEST_MYSQL_DSN")
				if dsn == "" {
					t.Skip("TEST_MYSQL_DSN not configured")
				}
				driver = mysql.Open(dsn)
			case "postgres":
				dsn := os.Getenv("TEST_POSTGRES_DSN")
				if dsn == "" {
					t.Skip("TEST_POSTGRES_DSN not configured")
				}
				driver = postgres.Open(dsn)
			}
			db, err := gorm.Open(driver, &gorm.Config{NamingStrategy: schema.NamingStrategy{TablePrefix: "review_accept_"}})
			require.NoError(t, err)
			old, kind := DB, common.MainDatabaseType()
			DB = db
			common.SetMainDatabaseType(common.DatabaseType(dialect))
			initCol()
			sql, err := db.DB()
			require.NoError(t, err)
			t.Cleanup(func() {
				DB = old
				common.SetMainDatabaseType(kind)
				initCol()
				require.NoError(t, db.Migrator().DropTable(&Ability{}, &Channel{}, &SystemTask{}, &BodyAudit{}))
				require.NoError(t, sql.Close())
			})
			require.NoError(t, db.AutoMigrate(&Channel{}, &Ability{}, &SystemTask{}))
			require.NoError(t, db.AutoMigrate(&BodyAudit{}))
			require.NoError(t, db.AutoMigrate(&BodyAudit{}))
			require.NoError(t, UpsertBodyAudit(&BodyAudit{RequestId: "review-output", ResponseBody: []byte("wire")}))
			linked, err := SetStageBodyAuditOutput("review-output", []byte("revised"), 12)
			require.NoError(t, err)
			require.True(t, linked)
			row, err := GetBodyAuditByRequestId("review-output")
			require.NoError(t, err)
			require.Equal(t, "wire", string(row.ResponseBody))
			require.True(t, row.ClientResponseBodyTruncated)
			require.False(t, row.ClientResponseComplete)
			ch := Channel{Name: "workflow", Type: constant.ChannelTypeDraftReview, Group: "default", Models: "old", Status: common.ChannelStatusEnabled, Other: `{"version":1}`}
			require.NoError(t, db.Create(&ch).Error)
			require.NoError(t, ch.AddAbilities(db))
			prev := ch.Other
			ch.Other = `{"version":1,"edit_revision":"v2"}`
			ch.Models = "new"
			require.NoError(t, ch.UpdateReviewWorkflow(prev))
			require.ErrorIs(t, ch.UpdateReviewWorkflow(prev), ErrReviewWorkflowChanged)
			var rows []Ability
			require.NoError(t, db.Where("channel_id = ?", ch.Id).Find(&rows).Error)
			require.Len(t, rows, 1)
			require.Equal(t, "new", rows[0].Model)
		})
	}
}
