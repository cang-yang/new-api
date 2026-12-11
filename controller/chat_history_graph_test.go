package controller

import (
	"context"
	"fmt"
	"net/http/httptest"
	"os"
	"slices"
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

func TestHistoryGraphClientContinuity(t *testing.T) {
	const question = `Which archived documents should I review next?`
	const answer = `Review the signed inventory first, then the shipping ledger.`
	msg := func(role, text string) map[string]string { return map[string]string{"role": role, "content": text} }
	node := func(id string, messages []map[string]string, response string) historyNode {
		input, _ := common.Marshal(map[string]any{"messages": messages})
		out, _ := common.Marshal(map[string]any{"choices": []any{map[string]any{"finish_reason": "stop", "message": msg("assistant", response)}}})
		e, _ := common.Marshal(historyEvidence(historyRecord{InputComplete: true, Complete: true, Input: string(input), Output: string(out)}))
		return historyNode{ID: id, Scope: 1, Proof: string(e)}
	}
	prior := []map[string]string{msg("system", "yesterday"), msg("user", "older question"), msg("assistant", "older response"), msg("user", question)}
	parent := node("first", prior, "\n"+answer+"\n")
	for _, tc := range []struct {
		name  string
		input []map[string]string
		match bool
	}{
		{"boundary newlines", append(slices.Clone(prior), msg("assistant", answer), msg("user", "Next?")), true},
		{"rolling history and changed system", []map[string]string{msg("system", "today"), msg("user", question), msg("assistant", answer), msg("user", "Next?")}, true},
		{"same last pair but conflicting retained history", []map[string]string{msg("user", "different question"), msg("assistant", "different response"), msg("user", question), msg("assistant", answer), msg("user", "Next?")}, false},
		{"interior whitespace significant", []map[string]string{msg("user", question), msg("assistant", strings.Replace(answer, "first, then", "first,\nthen", 1)), msg("user", "Next?")}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			child := node("next", tc.input, "ok")
			g := historyComponents([]historyNode{parent, child})
			if tc.match {
				require.Len(t, g, 1)
				require.Equal(t, "first", g[0][1].Parent)
				twin := parent
				twin.ID = "parallel"
				parallel := []historyNode{parent, twin, child}
				require.Empty(t, historyComponents(parallel))
				require.ElementsMatch(t, []string{"first", "parallel"}, parallel[2].Possible)
			} else {
				require.Empty(t, g)
			}
		})
	}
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

func TestHistoryEvidenceToolContinuations(t *testing.T) {
	const calls = `[{"id":"example-a","type":"function","function":{"name":"lookup","arguments":"{}"}},{"id":"example-b","type":"function","function":{"name":"lookup","arguments":"{}"}}]`
	parent := historyRecord{InputComplete: true, Complete: true, Input: `{"messages":[{"role":"user","content":"Look up both entries"}]}`, Output: `{"choices":[{"message":{"tool_calls":` + calls + `},"finish_reason":"tool_calls"}]}`}
	child := historyRecord{InputComplete: true, Input: `{"messages":[{"role":"assistant","tool_calls":` + calls + `},{"role":"tool","tool_call_id":"example-b","content":"one"},{"role":"tool","tool_call_id":"example-a","content":"two"}]}`}
	po, ci := historyEvidence(parent), historyEvidence(child)
	require.NotEmpty(t, po.ToolOut)
	require.Equal(t, po.ToolOut, ci.ToolIn)
	stream := "data: " + `{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"example-a","type":"function","function":{"name":"lookup","arguments":"{"}},{"index":1,"id":"example-b","type":"function","function":{"name":"lookup","arguments":"{}"}}]}}]}` + "\n" +
		"data: " + `{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"}"}}]},"finish_reason":"tool_calls"}]}` + "\ndata: [DONE]\n"
	streamParent := parent
	streamParent.Output = stream
	require.Equal(t, ci.ToolIn, historyEvidence(streamParent).ToolOut)
	streamParent.Output = strings.TrimSuffix(stream, "data: [DONE]\n")
	require.Empty(t, historyEvidence(streamParent).ToolOut)
	p, _ := common.Marshal(po)
	c, _ := common.Marshal(ci)
	require.Len(t, historyComponents([]historyNode{{ID: "p", Scope: 1, Proof: string(p)}, {ID: "c", Scope: 1, Proof: string(c)}}), 1)
	child.Input = strings.Replace(child.Input, `"tool_call_id":"example-a"`, `"tool_call_id":"wrong"`, 1)
	require.Empty(t, historyEvidence(child).ToolIn)
	parent.Complete = false
	require.Empty(t, historyEvidence(parent).ToolOut)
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
			missingGroup := get("/threads?groups=%5B%22absent%22%5D")
			require.Contains(t, missingGroup, `"success":true`)
			require.NotContains(t, missingGroup, `"thread":"r000"`)
			require.NotContains(t, get("/threads?keys=2"), `"thread":"r000"`)
			require.Contains(t, get("/threads"), `"thread":"r000"`)
			require.Contains(t, get("/threads?member=r034"), `"id":"r000"`)
			require.NotContains(t, get("/threads?member=foreign"), `"thread":"r000"`)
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
