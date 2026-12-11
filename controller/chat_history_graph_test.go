package controller

import (
	"context"
	"fmt"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/require"
	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func TestHistoryEvidenceMatchesOnlyEquivalentClientExchanges(t *testing.T) {
	parent := historyRecord{InputComplete: true, Complete: true, Input: `{"messages":[{"role":"system","content":"scope A"},{"role":"user","content":"Where are all my archived requests?"}]}`, Output: `{"id":"resp","choices":[{"finish_reason":"stop","message":{"content":"Archive\r\nlist."}}]}`}
	child := historyRecord{InputComplete: true, Input: `{"messages":[{"role":"system","content":"scope A"},{"role":"user","content":[{"type":"text","text":"Where are all my archived requests?"}]},{"role":"assistant","content":"Archive\nlist."},{"role":"user","content":"Next?"}]}`}
	p, c := historyEvidence(parent), historyEvidence(child)
	require.NotEmpty(t, p.After)
	require.Equal(t, p.After, c.Before)
	child.Input = strings.Replace(child.Input, "scope A", "scope B", 1)
	require.NotEqual(t, p.After, historyEvidence(child).Before)
	parent.Complete = false
	require.Empty(t, historyEvidence(parent).After)
}

func TestHistoryGraphRefusesAmbiguousOrCrossKeyParents(t *testing.T) {
	nodes := []historyNode{{ID: "a", Scope: 1, Proof: `{"After":"q"}`}, {ID: "b", Scope: 1, Proof: `{"After":"q"}`}, {ID: "c", Scope: 1, Proof: `{"Before":"q"}`}, {ID: "d", Scope: 2, Proof: `{"Before":"q"}`}}
	require.Empty(t, historyComponents(nodes))
	nodes[1].Proof = `{"Response":"r"}`
	nodes[2].Proof = `{"Previous":"r"}`
	nodes = append(nodes, historyNode{ID: "e", Scope: 1, Proof: `{"Previous":"r"}`})
	g := historyComponents(nodes)
	require.Len(t, g, 1)
	require.Len(t, g[0], 3)
	require.Equal(t, "b", g[0][1].Parent)
	require.Equal(t, "b", g[0][2].Parent)
	nodes = []historyNode{{ID: "x", Scope: 1, Proof: `{"Session":"same","Client":"alice"}`}, {ID: "y", Scope: 1, Proof: `{"Session":"same","Client":"bob"}`}}
	require.Empty(t, historyComponents(nodes))
}

func BenchmarkHistoryConversationGraph(b *testing.B) {
	nodes := make([]historyNode, 20000)
	for i := range nodes {
		nodes[i] = historyNode{ID: fmt.Sprint(i), Time: int64(i), Scope: 1, Proof: fmt.Sprintf(`{"Session":"session-%d"}`, i/8)}
	}
	b.ResetTimer()
	for b.Loop() {
		if len(historyComponents(nodes)) != 2500 {
			b.Fatal("incorrect grouping")
		}
	}
}

// Run only against dedicated, empty acceptance databases. Never touch real
// installation tables. An old trace fixture exercises upgrade and second boot.
func TestHistoryCatalogDatabases(t *testing.T) {
	for _, d := range []string{"sqlite", "mysql", "postgres"} {
		t.Run(d, func(t *testing.T) {
			var driver gorm.Dialector
			switch d {
			case "sqlite":
				driver = sqlite.Open(t.TempDir() + "/catalog.db")
			case "mysql":
				s := os.Getenv("HISTORY_TEST_MYSQL_DSN")
				if s == "" {
					t.Skip("dedicated database not configured")
				}
				driver = mysql.Open(s)
			case "postgres":
				s := os.Getenv("HISTORY_TEST_POSTGRES_DSN")
				if s == "" {
					t.Skip("dedicated database not configured")
				}
				driver = postgres.Open(s)
			}
			db, e := gorm.Open(driver, &gorm.Config{})
			require.NoError(t, e)
			for _, table := range []any{&model.AuditTrace{}, &model.Log{}, &model.AuditBlob{}} {
				require.False(t, db.Migrator().HasTable(table), "requires empty dedicated database")
			}
			old, oldLog := model.DB, model.LOG_DB
			model.DB, model.LOG_DB = db, db
			t.Cleanup(func() {
				model.DB, model.LOG_DB = old, oldLog
				_ = db.Migrator().DropTable(&model.AuditTrace{}, &model.Log{}, &model.AuditBlob{})
				sql, _ := db.DB()
				_ = sql.Close()
			})
			type legacy struct {
				Id        int64  `gorm:"primaryKey"`
				RequestId string `gorm:"size:64;uniqueIndex;not null"`
				CreatedAt int64
				UserId    int
			}
			require.NoError(t, db.Table("audit_traces").AutoMigrate(&legacy{}))
			now := time.Now().Unix()
			require.NoError(t, db.Table("audit_traces").Create(&legacy{RequestId: "legacy", CreatedAt: now * 1000, UserId: 1}).Error)
			for range 2 {
				require.NoError(t, db.AutoMigrate(&model.AuditTrace{}, &model.Log{}, &model.AuditBlob{}))
			}
			var version string
			v := "select version()"
			if d == "sqlite" {
				v = "select sqlite_version()"
			}
			require.NoError(t, db.Raw(v).Scan(&version).Error)
			t.Log(version)
			require.NoError(t, db.Model(&model.AuditTrace{}).Where("request_id = ?", "legacy").Update("source", "relay").Error)
			for i := range 35 {
				id := fmt.Sprintf("r%03d", i)
				require.NoError(t, db.Create(&model.Log{RequestId: id, CreatedAt: now, Type: model.LogTypeConsume, UserId: 1, TokenId: 1}).Error)
				if i == 0 || i == 34 {
					in, e := model.CreateAuditBlob(&model.AuditBlob{CaptureStage: "client_request", Complete: true, Body: []byte(`{"conversation":"explicit","messages":[{"role":"user","content":"hi"}]}`)})
					require.NoError(t, e)
					require.NoError(t, db.Create(&model.AuditTrace{Source: "relay", UserId: 1, Status: "succeeded", TokenId: 1, CreatedAt: now*1000 + int64(i), RequestId: id, OriginalRequestBlobId: in.Id}).Error)
				}
			}
			require.NoError(t, db.Create(&model.AuditTrace{RequestId: "foreign", Source: "relay", UserId: 2, TokenId: 1, CreatedAt: now * 1000, Status: "failed"}).Error)
			_, e = indexHistoryBatch(context.Background(), 50)
			require.NoError(t, e)
			n, e := indexHistoryBatch(context.Background(), 50)
			require.NoError(t, e)
			require.Zero(t, n)
			r := gin.New()
			r.Use(func(c *gin.Context) { c.Set("id", 1) })
			r.GET("/list", GetOwnChatRecordList)
			r.GET("/threads", GetOwnHistoryThreads)
			r.GET("/detail/:request_id", GetOwnChatRecord)
			r.PUT("/detail/:request_id", SetOwnHistoryParent)
			get := func(path string) string {
				w := httptest.NewRecorder()
				r.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
				require.Equal(t, 200, w.Code)
				return w.Body.String()
			}
			seen := map[string]bool{}
			cursor := ""
			for i := 0; ; i++ {
				require.Less(t, i, 10)
				var result struct {
					Success bool
					Data    struct {
						Items  []historyRecord
						More   bool
						Cursor string
					}
				}
				require.NoError(t, common.UnmarshalJsonStr(get("/list?cursor="+cursor), &result))
				require.True(t, result.Success)
				for _, row := range result.Data.Items {
					require.False(t, seen[row.ID], row.ID)
					seen[row.ID] = true
				}
				if !result.Data.More {
					break
				}
				cursor = result.Data.Cursor
			}
			require.Len(t, seen, 36)
			require.True(t, seen["legacy"])
			require.False(t, seen["foreign"])
			require.NotContains(t, get("/threads?groups=%5B%22absent%22%5D"), `"thread":"r000"`)
			require.NotContains(t, get("/threads?keys=2"), `"thread":"r000"`)
			require.Contains(t, get("/threads"), `"thread":"r000"`)
			require.Contains(t, get("/list?grouped=1"), `"context_only":true`)
			w := httptest.NewRecorder()
			r.ServeHTTP(w, httptest.NewRequest("PUT", "/detail/r034", strings.NewReader(`{"parent":""}`)))
			require.Equal(t, 200, w.Code)
			require.NotContains(t, get("/threads"), `"thread":"r000"`)
			w = httptest.NewRecorder()
			r.ServeHTTP(w, httptest.NewRequest("PUT", "/detail/r034", strings.NewReader(`{"parent":null}`)))
			require.Equal(t, 200, w.Code)
			require.Contains(t, get("/threads"), `"thread":"r000"`)
			require.NoError(t, db.Where("request_id = ?", "r000").Delete(&model.AuditTrace{}).Error)
			require.NotContains(t, get("/threads"), `"thread":"r000"`)
			require.Contains(t, get("/detail/r000"), `"id":"r000"`) // retained usage log, no old proof
			w = httptest.NewRecorder()
			r.ServeHTTP(w, httptest.NewRequest("GET", "/detail/foreign", nil))
			require.Equal(t, 404, w.Code)
		})
	}
}
