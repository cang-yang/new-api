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
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func TestHistoryExportRetainsOnlyCurrentToolBatch(t *testing.T) {
	for _, tail := range []string{"", `,{"role":"user","content":"now"}`} {
		batch := `{"role":"tool","content":"one"},{"role":"tool","content":"two"}` + tail
		raw := `{"messages":[{"role":"tool","content":"old"},{"role":"assistant","content":"old"},` + batch + `,{"role":"system","content":"private"}]}`
		require.JSONEq(t, `{"messages":[`+batch+`]}`, historyExchangeInput(raw))
	}
	raw := `{"input":[{"type":"function_call_output","output":"one"},{"type":"custom_tool_call_output","output":"two"}]}`
	require.JSONEq(t, raw, historyExchangeInput(raw))
}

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

func TestHistoryCausalCandidates(t *testing.T) {
	for _, tc := range []struct {
		name  string
		nodes []historyNode
		want  string
	}{
		{"later replay must not break an earlier link", []historyNode{
			{ID: "a", Scope: 1, Proof: `{"After":"same"}`},
			{ID: "next", Scope: 1, Proof: `{"Before":"same"}`},
			{ID: "replay", Scope: 1, Proof: `{"After":"same"}`},
		}, "a"},
		{"tool id reused by two projects", []historyNode{
			{ID: "a", Scope: 1, Proof: `{"ToolOut":"read","ContextOut":["check","alpha"]}`},
			{ID: "b", Scope: 1, Proof: `{"ToolOut":"read","ContextOut":["check","beta"]}`},
			{ID: "next", Scope: 1, Proof: `{"ToolIn":"read","ContextIn":["check","beta"],"Result":true}`},
		}, "b"},
		{"rolling window cannot distinguish two projects", []historyNode{
			{ID: "a", Scope: 1, Proof: `{"ToolOut":"read","ContextOut":["check","alpha"]}`},
			{ID: "b", Scope: 1, Proof: `{"ToolOut":"read","ContextOut":["check","beta"]}`},
			{ID: "next", Scope: 1, Proof: `{"ToolIn":"read","ContextIn":["check"],"Result":true}`},
		}, ""},
		{"unlabelled intermediate inherits session boundary", []historyNode{
			{ID: "a", Scope: 1, Proof: `{"Session":"A","Response":"p"}`},
			{ID: "b", Scope: 1, Proof: `{"Previous":"p","After":"same"}`},
			{ID: "c", Scope: 1, Proof: `{"Session":"B","After":"same"}`},
			{ID: "next", Scope: 1, Proof: `{"Session":"B","Before":"same"}`},
		}, "c"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			historyComponentsWithContinuity(tc.nodes, true)
			for _, n := range tc.nodes {
				if n.ID == "next" {
					assert.Equal(t, tc.want, n.Parent)
					assert.Equal(t, tc.want == "b", n.Continued)
				}
			}
		})
	}
}

func TestHistoryAnchoredShortExchange(t *testing.T) {
	const anchor = `{"role":"user","content":"请帮我分析这个项目的入口位置和具体工作流程。"},{"role":"assistant","content":"项目从命令行入口开始，先读取配置，再启动本地服务。"},`
	const question = `{"role":"user","content":"继续？"}`
	const after = `,{"role":"assistant","content":"好。"},{"role":"user","content":"看下一段。"}`
	node := func(id, items string) historyNode {
		e := historyEvidence(historyRecord{InputComplete: true, Complete: true, Input: `{"input":[` + items + `]}`, Output: `{"output":[{"type":"message","role":"assistant","content":"好。"}]}`})
		b, err := common.Marshal(e)
		require.NoError(t, err)
		return historyNode{ID: id, Scope: 1, Proof: string(b)}
	}
	parent := node("parent", anchor+question)
	child := node("child", anchor+question+after)
	nodes := []historyNode{parent, child}
	require.Len(t, historyComponentsWithContinuity(nodes, true), 1)
	assert.Equal(t, "parent", nodes[1].Parent)
	require.Empty(t, historyComponentsWithContinuity([]historyNode{parent, child}, false))
	for _, earlier := range []string{"", strings.Replace(anchor, "本地", "远程", 1), anchor + `{"role":"unknown","content":"?"},`} {
		assert.Empty(t, historyComponentsWithContinuity([]historyNode{parent, node("other", earlier+question+after)}, true))
	}
	var repeated []historyNode
	for i := range 48 {
		repeated = append(repeated, node(fmt.Sprint(i), strings.Replace(anchor, "本地", fmt.Sprintf("任务%d", i), 1)+question))
	}
	repeated = append(repeated, parent, child)
	require.Len(t, historyComponentsWithContinuity(repeated, true), 1)
	assert.Equal(t, "parent", repeated[len(repeated)-1].Parent)
}

func TestHistoryResponsesDoneRequiresFinalSnapshot(t *testing.T) {
	for _, tc := range []struct{ status, want string }{
		{"completed", historyTextSignature("response-42")}, {"incomplete", ""}, {"in_progress", ""}, {"failed", ""},
	} {
		e := historyEvidence(historyRecord{InputComplete: true, Complete: true, Input: `{"input":"project overview"}`, Output: `data: {"type":"response.done","response":{"status":"` + tc.status + `","id":"response-42","output":[{"type":"message","role":"assistant","content":"This is the complete requested project overview."}]}}`})
		assert.Equal(t, tc.want, e.Response, tc.status)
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

func TestHistoryAccumulatedCalls(t *testing.T) {
	const question = `{"role":"user","content":"Compare the available travel options for the trip"}`
	calls := func(start, end int) string {
		var batch []string
		for i := start; i <= end; i++ {
			batch = append(batch, fmt.Sprintf(`{"id":"c%d","type":"function","function":{"name":"lookup","arguments":"{\"n\":%d}"}}`, i, i))
		}
		return `{"role":"assistant","tool_calls":[` + strings.Join(batch, ",") + `]}`
	}
	results := func(n int) string {
		var items []string
		for i := n; i > 0; i-- {
			items = append(items, fmt.Sprintf(`{"role":"tool","tool_call_id":"c%d","content":"result%d"}`, i, i))
		}
		return strings.Join(items, ",")
	}
	input := func(n int) string { return question + "," + calls(1, n) + "," + results(n) }
	node := func(id, messages, answer string) historyNode {
		out := `{"choices":[{"finish_reason":"tool_calls","message":` + answer + `}]}`
		if answer == "" {
			out = `{"choices":[{"finish_reason":"stop","message":{"content":"The direct flight is the quickest option."}}]}`
		}
		b, _ := common.Marshal(historyEvidence(historyRecord{InputComplete: true, Complete: true, Input: `{"messages":[` + messages + `]}`, Output: out}))
		return historyNode{ID: id, Scope: 48, Proof: string(b)}
	}
	nodes := []historyNode{
		node("first", question, calls(1, 4)), node("other", `{"role":"user","content":"Other topic"}`, ""),
		node("second", input(4), calls(5, 7)), node("third", input(7), calls(8, 8)),
		node("final", input(8), ""),
		node("next", input(8)+`,{"role":"assistant","content":"The direct flight is the quickest option."},{"role":"user","content":"And the price?"}`, ""),
	}
	g := historyComponents(nodes)
	require.Len(t, g, 1)
	require.Len(t, g[0], 5)
	for j, id := range []string{"first", "second", "third", "final"} {
		require.Equal(t, id, nodes[j+2].Parent)
		require.Equal(t, j < 3, nodes[j+2].Continued)
	}
	for _, bad := range []string{
		strings.Replace(input(7), "result1", "altered", 1),
		strings.Replace(input(7), "lookup", "other", 1),
		strings.Replace(input(7), "travel", "hotel", 1),
		strings.ReplaceAll(input(7), "c6", "c8"),
		input(6),
	} {
		require.Empty(t, historyComponents([]historyNode{node("a", input(4), calls(5, 7)), node("b", bad, "")}))
	}
	require.Empty(t, historyComponents([]historyNode{node("a", input(4), calls(5, 7)), node("b", input(4), calls(5, 7)), node("c", input(7), "")}))
	competing := []historyNode{node("direct", question, calls(1, 7)), node("folded", input(4), calls(5, 7)), node("child", input(7), "")}
	require.Empty(t, historyComponents(competing))
	require.ElementsMatch(t, []string{"folded", "direct"}, competing[2].Possible)
	// A real follow-up after the results is a new round in the same chat.
	followUp := []historyNode{node("previous", input(4), calls(5, 7)), node("next", input(7)+`,{"role":"user","content":"Compare the prices."}`, "")}
	require.Len(t, historyComponents(followUp), 1)
	require.False(t, followUp[1].Continued)
	separate := []historyNode{node("a", input(4), calls(5, 7)), node("b", input(7), "")}
	separate[1].Scope++
	require.Empty(t, historyComponents(separate))
	separate[1].Scope--
	require.Empty(t, historyComponentsWithContinuity(separate, false))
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
			require.NoError(t, db.Model(&model.AuditTrace{}).Where("request_id = ?", "r034").UpdateColumns(map[string]any{"history_index_version": 2, "history_index": "{}", "history_parent_override": "r000", "history_input_id": gorm.Expr("original_request_blob_id")}).Error)
			_, e = indexHistoryBatch(context.Background(), 50)
			require.NoError(t, e)
			var rebuilt model.AuditTrace
			require.NoError(t, db.Where("request_id = ?", "r034").First(&rebuilt).Error)
			require.Equal(t, historyEvidenceVersion, rebuilt.HistoryIndexVersion)
			require.NotNil(t, rebuilt.HistoryParentOverride)
			require.Equal(t, "r000", *rebuilt.HistoryParentOverride)
			require.NotEqual(t, "{}", *rebuilt.HistoryIndex)
			n, e := indexHistoryBatch(context.Background(), 50)
			require.NoError(t, e)
			require.Zero(t, n)
			r := gin.New()
			r.Use(func(c *gin.Context) { c.Set("id", 1) })
			r.GET("/list", GetOwnChatRecordList)
			r.GET("/threads", GetOwnHistoryThreads)
			r.GET("/detail/:request_id", GetOwnChatRecord)
			r.POST("/export", ExportOwnChat)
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
			for _, tc := range []struct {
				ids    string
				status int
			}{
				{`["r034","r000"]`, 200},
				{`["r000","foreign"]`, 404},
				{`[]`, 400},
			} {
				rec := httptest.NewRecorder()
				r.ServeHTTP(rec, httptest.NewRequest("POST", "/export", strings.NewReader(`{"ids":`+tc.ids+`}`)))
				require.Equal(t, tc.status, rec.Code)
				if tc.status != 200 {
					assert.Empty(t, rec.Body.String())
					continue
				}
				var page struct{ Data []historyRecord }
				require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &page))
				require.Len(t, page.Data, 2)
				assert.Equal(t, "r034", page.Data[0].ID)
				assert.Equal(t, "r000", page.Data[1].ID)
				assert.JSONEq(t, `{"messages":[{"role":"user","content":"hi"}]}`, page.Data[0].Input)
			}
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

func TestHistoryToolAndImageBoundaries(t *testing.T) {
	test := func(name, in, out, next string, want bool) {
		t.Run(name, func(t *testing.T) {
			node := func(id, input, reply string) historyNode {
				b, _ := common.Marshal(historyEvidence(historyRecord{Input: input, Output: reply, Complete: true, InputComplete: true}))
				return historyNode{ID: id, Scope: 1, Proof: string(b)}
			}
			g := historyComponents([]historyNode{node("a", in, out), node("b", next, "")})
			require.Equal(t, want, len(g) > 0)
		})
	}
	const call = `{"type":"function_call","call_id":"1","name":"date","arguments":"{}"}`
	const q = `{"input":[{"role":"user","content":"what time is the flight?"}]}`
	const same = `{"role":"assistant","content":"today?"},{"role":"user","content":"yes"}`
	test("short reply following conflicting questions", `{"input":[{"role":"user","content":"which flight?"},`+same+`]}`, `{"output":[`+call+`]}`, `{"input":[{"role":"user","content":"which train?"},`+same+`,`+call+`,{"type":"function_call_output","call_id":"1","output":"time"}]}`, false)
	test("conflicting question", q, `{"output":[`+call+`]}`, `{"input":[{"role":"user","content":"what time is midnight?"},`+call+`,{"type":"function_call_output","call_id":"1","output":"time"}]}`, false)
	test("image reply", q, `{"id":"r","status":"completed","output":[{"type":"image_generation_call","result":"bytes","status":"completed"}]}`, `{"previous_response_id":"r","input":"next"}`, true)
	const user = `{"role":"user","parts":[{"inline_data":{"mime_type":"image/png","data":"image"}}]}`
	const fn = `{"role":"model","parts":[{"functionCall":{"name":"read","args":{}}}]}`
	const img = `{"contents":[` + user + `]}`
	const reply = `{"candidates":[{"content":` + fn + `,"finishReason":"STOP"}]}`
	const next = `{"contents":[` + user + `,` + fn + `,{"role":"user","parts":[{"functionResponse":{"name":"read","response":{}}}]}]}`
	test("optional id", img, reply, next, true)
	test("other image", img, reply, strings.Replace(next, `"image"`, `"other"`, 1), false)
	test("fragment", img, strings.Replace(reply, `"args"`, `"willContinue":true,"args"`, 1), next, false)
	const use = `{"type":"tool_use","id":"id","name":"read","input":{}}`
	test("tool plus follow up", q, `{"content":[`+use+`],"stop_reason":"tool_use"}`, `{"messages":[{"role":"assistant","content":[`+use+`]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"id","content":"ok"},{"type":"text","text":"next"}]}]}`, true)
}

func TestHistoryMediaPreview(t *testing.T) {
	image := strings.Repeat("AQID", 80)
	r := historyRecord{Input: `{"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,` + image + `"}}]}]}`, Output: `{"output":[{"type":"image_generation_call","result":"` + image + `"}]}`}
	compactHistoryRecord(&r, "")
	require.NotContains(t, r.Input, image)
	require.NotContains(t, r.Output, image)
	require.True(t, r.AnswerExcerpt && r.PromptExcerpt)
}

func TestHistoryProtocolReplay(t *testing.T) {
	const answer = "Review the signed\ninventory first."
	const responses = `{"status":"completed","output":[{"type":"reasoning","summary":[]},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Review the signed\ninventory first.","annotations":[]}]},{"type":"function_call","call_id":"a","name":"read","arguments":"{\"z\": 9007199254740993, \"a\":2}"}]}`
	const chat = `{"choices":[{"message":{"reasoning_content":"private","content":"\nReview the signed\r\ninventory first.\n","tool_calls":[{"type":"function","id":"a","function":{"name":"read","arguments":"{\"a\":2,\"z\":9007199254740993}"}}]},"finish_reason":"tool_calls"}]}`
	const claude = `{"type":"message","role":"assistant","content":[{"type":"thinking","thinking":"private"},{"type":"text","text":"Review the signed\ninventory first."},{"type":"tool_use","id":"a","name":"read","input":{"z":9007199254740993,"a":2}}],"stop_reason":"tool_use"}`
	const gemini = `{"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"private"},{"text":"Review the signed\ninventory first."},{"functionCall":{"id":"a","name":"read","args":{"a":2,"z":9007199254740993}},"thoughtSignature":"signature"}]},"finishReason":"STOP"}]}`
	for _, tc := range []struct {
		name, input, output, stream string
	}{
		{"responses", `{"input":[{"role":"user","content":[{"type":"input_text","text":"Find it."}]}]}`, responses, `data: {"type":"response.created","response":{"status":"in_progress"}}
data: {"type":"response.completed","response":` + responses + `}`},
		{"chat", `{"messages":[{"role":"developer","content":"header"},{"role":"user","content":"Find it."}]}`, chat, `data: {"choices":[{"delta":{"content":"Review the signed\r"}}]}
data: {"choices":[{"delta":{"content":"\ninventory first.","tool_calls":[{"index":0,"type":"function","id":"a","function":{"name":"read","arguments":"{\"z\":9007199254740993,"}}]}}]}
data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"a\":2}"}}]},"finish_reason":"tool_calls"}]}
data: [DONE]`},
		{"claude", `{"messages":[{"role":"user","content":[{"type":"text","text":"Find "},{"type":"text","text":"it."}]}]}`, claude, `data: {"type":"message_start","message":{"role":"assistant"}}
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"Review "}}
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"the signed\ninventory first."}}
data: {"type":"content_block_stop","index":0}
data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"a","name":"read","input":{}}}
data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"z\":9007199254740993,\"a\":2}"}}
data: {"type":"content_block_stop","index":1}
data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}
data: {"type":"message_stop"}`},
		{"gemini", `{"contents":[{"role":"user","parts":[{"text":"Find it."}]}]}`, gemini, `data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Review the signed\n"}]}}]}
data: {"candidates":[{"content":{"role":"model","parts":[{"text":"inventory first."},{"functionCall":{"id":"a","name":"read","args":{"z":9007199254740993,"a":2}}}]},"finishReason":"STOP"}]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var in, out map[string]any
			require.NoError(t, common.UnmarshalPreservingNumbers([]byte(tc.input), &in))
			require.NoError(t, common.UnmarshalPreservingNumbers([]byte(tc.output), &out))
			r := historyRecord{InputComplete: true, Complete: true, Input: tc.input, Output: tc.output}
			want := historyEvents{
				Messages: []historyEvent{{Role: "user", Text: "Find it."}},
				Reply:    []historyEvent{{Role: "assistant", Text: answer}, {Role: "call", ID: "a", Name: "read", Args: `{"a":2,"z":9007199254740993}`}},
				Complete: true,
			}
			assert.Equal(t, want, historyProtocol(r, in, out))
			r.Output = tc.stream
			assert.Equal(t, want, historyProtocol(r, in, nil))
			r.Output = tc.stream[:strings.LastIndex(tc.stream, "\n")]
			assert.Empty(t, historyProtocol(r, in, nil).Reply)
			r.Output = tc.stream + "\ndata: {\"error\":{\"message\":\"failed\"}}"
			assert.Empty(t, historyProtocol(r, in, nil).Reply)
			r.Failed = true
			assert.Empty(t, historyProtocol(r, in, out).Reply)
		})
	}
}

func TestHistoryProtocolRetainsDistinctEvidence(t *testing.T) {
	const input = `{"input":[
		{"role":"user","content":[{"type":"input_text","text":"Compare"},{"type":"input_image","image_url":"image-a"}]},
		{"role":"user","content":[{"type":"input_text","text":"Compare"},{"type":"input_image","image_url":"image-b"}]},
		{"role":"assistant","content":[{"type":"unknown","text":"Compare"}]},
		{"type":"custom_tool_call","call_id":"unique","name":"apply","input":"{ \"b\": 2, \"a\": 1 }"},
		{"type":"custom_tool_call_output","call_id":"unique","output":"done"},
		{"type":"function_call","call_id":"unique","name":"apply","arguments":"{}"}
	]}`
	var in map[string]any
	require.NoError(t, common.UnmarshalJsonStr(input, &in))
	m := historyProtocol(historyRecord{InputComplete: true}, in, nil).Messages
	require.Len(t, m, 6)
	assert.NotEmpty(t, m[0].Media)
	assert.NotEqual(t, m[0].Media, m[1].Media)
	assert.Equal(t, "barrier", m[2].Role)
	assert.Equal(t, historyEvent{Role: "call", ID: "unique", Name: "apply", Args: `{ "b": 2, "a": 1 }`}, m[3])
	assert.Equal(t, historyEvent{Role: "result", ID: "unique", Text: "done"}, m[4])
	assert.Equal(t, "barrier", m[5].Role)
}

func TestHistoryProtocolRejectsPartialReplies(t *testing.T) {
	for _, output := range []string{
		`{"status":"incomplete","output":[{"type":"message","role":"assistant","content":"partial"}]}`,
		`{"choices":[{"finish_reason":"length","message":{"content":"partial"}}]}`,
		`{"candidates":[{"finishReason":"MAX_TOKENS","content":{"role":"model","parts":[{"text":"partial"}]}}]}`,
		`{"stop_reason":"max_tokens","content":[{"type":"text","text":"partial"}]}`,
		`data: {"choices":[{"delta":{"tool_calls":[{"type":"function","index":0,"id":"a","function":{"name":"read","arguments":"{\"offset\":"}}]},"finish_reason":"tool_calls"}]}
data: [DONE]`,
	} {
		var out map[string]any
		if !strings.HasPrefix(output, "data:") {
			require.NoError(t, common.UnmarshalJsonStr(output, &out))
		}
		events := historyProtocol(historyRecord{InputComplete: true, Complete: true, Output: output}, map[string]any{"input": "Find it."}, out)
		assert.False(t, events.Complete, output)
		assert.Empty(t, events.Reply, output)
	}
}
