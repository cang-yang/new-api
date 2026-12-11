package model

import (
	"os"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/require"
	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func TestPersonalHistoryFilterDatabaseMatrix(t *testing.T) {
	for _, dialect := range []string{"sqlite", "mysql", "postgres"} {
		t.Run(dialect, func(t *testing.T) {
			var driver gorm.Dialector = sqlite.Open(":memory:")
			switch dialect {
			case "mysql":
				if os.Getenv("TEST_MYSQL_DSN") == "" {
					t.Skip("no test MySQL configured")
				}
				driver = mysql.Open(os.Getenv("TEST_MYSQL_DSN"))
			case "postgres":
				if os.Getenv("TEST_POSTGRES_DSN") == "" {
					t.Skip("no test PostgreSQL configured")
				}
				driver = postgres.Open(os.Getenv("TEST_POSTGRES_DSN"))
			}
			db, err := gorm.Open(driver, &gorm.Config{})
			require.NoError(t, err)
			pool, err := db.DB()
			require.NoError(t, err)
			pool.SetMaxOpenConns(1)
			previous, previousLogs := DB, LOG_DB
			mainType, logType := common.MainDatabaseType(), common.LogDatabaseType()
			DB, LOG_DB = db, db
			common.SetDatabaseTypes(common.DatabaseType(dialect), common.DatabaseType(dialect))
			initCol()
			t.Cleanup(func() {
				DB, LOG_DB = previous, previousLogs
				common.SetDatabaseTypes(mainType, logType)
				initCol()
				_ = pool.Close()
			})
			version := "SELECT version()"
			if dialect == "sqlite" {
				version = "SELECT sqlite_version()"
			}
			var v string
			require.NoError(t, db.Raw(version).Scan(&v).Error)
			t.Log("database:", v)
			for _, stmt := range []string{
				"CREATE TEMPORARY TABLE tokens (id int, user_id int, name varchar(40), deleted_at timestamp NULL)",
				"CREATE TEMPORARY TABLE logs (id int, user_id int, created_at bigint, type int, request_id varchar(60), token_id int, token_name varchar(40), model_name varchar(40), " + logGroupCol + " varchar(40))",
				"CREATE TEMPORARY TABLE audit_traces (user_id int, created_at bigint, request_model varchar(40), source varchar(40))",
				"INSERT INTO tokens VALUES (1,7,'work',NULL),(2,7,'work',NULL),(3,8,'private',NULL)",
				"INSERT INTO logs VALUES (1,7,100,2,'first',1,'old name','model_1','blue'),(2,7,101,5,'gone',4,'archived','model_2','green'),(3,8,102,2,'foreign',3,'private','foreign','secret'),(4,7,10,2,'expired',5,'expired','expired','expired')",
				"INSERT INTO audit_traces VALUES (7,100000,'my/alias','relay'),(8,102000,'other/alias','relay'),(7,101,'expired/alias','relay')",
			} {
				require.NoError(t, db.Exec(stmt).Error)
			}
			options, err := GetHistoryOptions(t.Context(), 7, 80)
			require.NoError(t, err)
			require.ElementsMatch(t, []HistoryKeyOption{{1, "work"}, {2, "work"}, {4, "archived"}}, options.Tokens)
			require.ElementsMatch(t, []string{"model_1", "model_2", "my/alias"}, options.Models)
			require.ElementsMatch(t, []string{"blue", "green"}, options.Groups)
			rows, _, err := GetUserLogs(7, LogFilter{TokenIDs: []int{3, 4}, StartTimestamp: 80}, 0, 16)
			require.NoError(t, err)
			require.Len(t, rows, 1)
			require.Equal(t, "gone", rows[0].RequestId)
		})
	}
}
