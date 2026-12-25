package controller

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// Only hashes and protocol links are persisted. Neither search snippets nor
// an extra copy of messages survive the source trace's retention period.
type threadEvidence struct {
	Client, Session, Previous, Response, Before, After string
	InTail, OutTail                                    []string `json:",omitempty"`
	ToolIn, ToolOut                                    string   `json:",omitempty"`
	IDsIn, IDsOut                                      string   `json:",omitempty"`
	ContextIn, ContextOut                              []string `json:",omitempty"`
	FoldIn                                             []string `json:",omitempty"`
	FoldOut                                            string   `json:",omitempty"`
	Result                                             bool     `json:",omitempty"`
}

func historyEvidence(r historyRecord) threadEvidence {
	var in map[string]any
	if !r.InputComplete || common.UnmarshalPreservingNumbers([]byte(r.Input), &in) != nil {
		return threadEvidence{}
	}
	identifier := func(v any) string {
		s, _ := v.(string)
		if s == "" || len(s) > 512 {
			return ""
		}
		return historyTextSignature(s)
	}
	session := in["conversation"]
	if m, ok := session.(map[string]any); ok {
		session = m["id"]
	}
	e := threadEvidence{Session: identifier(session), Previous: identifier(in["previous_response_id"])}
	for _, field := range []string{"safety_identifier", "user"} {
		if id := identifier(in[field]); id != "" {
			e.Client = historyTextSignature(e.Client + field + id)
		}
	}
	var out map[string]any
	if common.UnmarshalPreservingNumbers([]byte(r.Output), &out) != nil {
		out = nil
	}
	events := historyProtocol(r, in, out)
	if !r.Complete || r.Failed {
		events.Complete = false
	}
	e.addEvents(events)
	if events.Complete {
		e.Response = identifier(events.ResponseID)
	}
	// Preserve the strict transcript path for short, plain chat exchanges.
	list, _ := in["messages"].([]any)
	if len(list) == 0 || len(list) > 1024 {
		return e
	}
	var chain, lastRole, lastText string
	for i, v := range list {
		m, _ := v.(map[string]any)
		role, _ := m["role"].(string)
		if role != "user" && role != "assistant" && role != "system" && role != "developer" {
			return e
		}
		text, ok := historyPlainText(m["content"])
		if !ok || len(m) != 2 {
			return e
		} // unknown protocol fields aren't text evidence
		if i == len(list)-1 && role == "user" && i >= 2 {
			e.Before = chain
		}
		chain = historyTextSignature(chain + role + ":" + historyTextSignature(text))
		lastRole, lastText = role, text
	}
	if lastRole == "user" && events.Complete && len(events.Reply) == 1 {
		reply := events.Reply[0]
		if reply.Role == "assistant" && reply.Name == "" && reply.Media == "" && strings.TrimSpace(reply.Text) != "" && utf8.RuneCountInString(lastText+reply.Text) >= 24 {
			e.After = historyTextSignature(chain + "assistant:" + historyTextSignature(reply.Text))
		}
	}
	return e
}

func historyPlainText(value any) (string, bool) {
	if parts, ok := value.([]any); ok && len(parts) == 1 {
		p, _ := parts[0].(map[string]any)
		if p["type"] == "text" && len(p) == 2 {
			value = p["text"]
		}
	}
	s, ok := value.(string)
	return strings.ReplaceAll(s, "\r\n", "\n"), ok
}

// A single low-rate worker. Commit only if the body pointers haven't changed
// while reading. A deleted trace cannot be recreated by a late worker.
var historyWorker sync.Once

// Emergency rollback is read-path only: shadow still builds the disposable
// projection but uses the previous reader. Off also suspends backfill.
func historyReadIndex() bool {
	mode := os.Getenv("CHAT_HISTORY_INDEX_MODE")
	return mode != "shadow" && mode != "off"
}

func StartHistoryIndexer() {
	if os.Getenv("CHAT_HISTORY_INDEX_MODE") == "off" {
		return
	}
	historyWorker.Do(func() {
		go func() {
			for {
				n, err := indexHistoryBatch(context.Background(), 24)
				if err != nil {
					common.SysError("personal chat history index: " + err.Error())
				}
				delay := 2 * time.Second
				if err != nil || n < 24 {
					delay = 30 * time.Second
				}
				time.Sleep(delay)
			}
		}()
	})
}

func indexHistoryBatch(ctx context.Context, size int) (int, error) {
	var traces []model.AuditTrace
	err := model.DB.WithContext(ctx).Where("user_id > 0 AND source IN ? AND status <> ? AND (history_index_version < ? OR history_index IS NULL OR history_input_id <> original_request_blob_id OR history_output_id <> client_response_blob_id)", []string{"relay", "replay_client_level"}, "recording", historyEvidenceVersion).Order("id desc").Limit(size).Find(&traces).Error
	if err != nil {
		return 0, err
	}
	for _, t := range traces {
		r, err := historyWithClientBodies(traceHistoryMetadata(&t), &t)
		if err != nil {
			return 0, err
		}
		evidence := historyEvidence(r)
		b, err := common.Marshal(evidence)
		if err != nil {
			return 0, err
		}
		err = model.DB.WithContext(ctx).Model(&model.AuditTrace{}).Where("id = ? AND original_request_blob_id = ? AND client_response_blob_id = ?", t.Id, t.OriginalRequestBlobId, t.ClientResponseBlobId).UpdateColumns(map[string]any{"history_index": string(b), "history_index_version": historyEvidenceVersion, "history_input_id": t.OriginalRequestBlobId, "history_output_id": t.ClientResponseBlobId, "history_indexed_at": time.Now().UnixMilli()}).Error
		if err != nil {
			return 0, err
		}
	}
	return len(traces), nil
}

type historyNode struct {
	ID        string   `json:"id" gorm:"column:request_id"`
	Time      int64    `json:"time" gorm:"column:created_at"`
	Scope     int      `json:"scope" gorm:"column:token_id"`
	Model     string   `json:"model" gorm:"column:request_model"`
	Proof     string   `json:"-" gorm:"column:history_index"`
	Override  *string  `json:"-" gorm:"column:history_parent_override"`
	Parent    string   `json:"parent,omitempty" gorm:"-"`
	Possible  []string `json:"-" gorm:"-"`
	Continued bool     `gorm:"-"`
	LinkedBy  string   `gorm:"-"`
}
type historyIdentity struct {
	scope         int
	client, value string
}

type historyGraphStamp struct{ Rows, Last, Indexed int64 }
type historyGraphKey struct {
	User, Role int
	Snapshot   int64
}
type historyGraphCacheEntry struct {
	Stamp  historyGraphStamp
	Groups [][]historyNode
	At     time.Time
}

var historyGraphCache = struct {
	sync.Mutex
	items map[historyGraphKey]historyGraphCacheEntry
}{items: make(map[historyGraphKey]historyGraphCacheEntry)}

func historyComponents(nodes []historyNode) [][]historyNode {
	return historyComponentsWithContinuity(nodes, os.Getenv("CHAT_HISTORY_INDEX_MODE") != "exact")
}

func historyComponentsWithContinuity(nodes []historyNode, useContinuity bool) [][]historyNode {
	// The input is ordered by start time, not by completion/arrival time.
	keys := make(map[historyIdentity]int)
	responses := make(map[historyIdentity][]int)
	endings := make(map[historyIdentity][]int)
	recent := make(map[historyIdentity][]int)
	tools := make(map[historyIdentity][]int)
	folded := make(map[historyIdentity][]int)
	callIDs := make(map[historyIdentity][]int)
	byID := make(map[string]int)
	roots := make([]int, len(nodes))
	labels := make([]string, len(nodes))
	ev := make([]threadEvidence, len(nodes))
	root := func(i int) int {
		for roots[i] != i {
			roots[i] = roots[roots[i]]
			i = roots[i]
		}
		return i
	}
	for i, n := range nodes {
		roots[i] = i
		byID[n.ID] = i
		_ = common.UnmarshalJsonStr(n.Proof, &ev[i])
		e := ev[i]
		if n.Scope <= 0 {
			continue
		}
		if e.Session != "" {
			labels[i] = e.Session
		}
		if e.Session != "" && n.Override == nil {
			k := historyIdentity{n.Scope, e.Client, e.Session}
			nodes[i].LinkedBy = "session"
			if j, ok := keys[k]; ok {
				roots[i] = j
			} else {
				keys[k] = i
			}
		}
		if e.Response != "" {
			k := historyIdentity{n.Scope, e.Client, e.Response}
			responses[k] = append(responses[k], i)
		}
		if e.After != "" {
			k := historyIdentity{n.Scope, e.Client, e.After}
			endings[k] = append(endings[k], i)
		}
		if useContinuity && len(e.OutTail) >= 2 {
			k := historyIdentity{n.Scope, e.Client, e.OutTail[0] + e.OutTail[1]}
			recent[k] = append(recent[k], i)
		}
		if useContinuity && e.ToolOut != "" {
			if e.FoldOut != "" {
				k := historyIdentity{n.Scope, e.Client, e.FoldOut}
				folded[k] = append(folded[k], i)
			}
			k := historyIdentity{n.Scope, e.Client, e.ToolOut}
			tools[k] = append(tools[k], i)
			if e.IDsOut != "" {
				k.value = e.IDsOut
				callIDs[k] = append(callIDs[k], i)
			}
		}
	}
	for i, n := range nodes {
		if n.Scope <= 0 {
			continue
		}
		e := ev[i]
		var c []int
		reason := "history"
		switch {
		case n.Override != nil:
			reason = "manual"
			if j, ok := byID[*n.Override]; ok {
				c = []int{j}
			}
		case e.Previous != "":
			reason = "response"
			c = responses[historyIdentity{n.Scope, e.Client, e.Previous}]
		case useContinuity && e.ToolIn != "":
			reason = "tool"
			c = tools[historyIdentity{n.Scope, e.Client, e.ToolIn}]
		case useContinuity && e.IDsIn != "":
			reason = "tool"
			c = callIDs[historyIdentity{n.Scope, e.Client, e.IDsIn}]
		case e.Before != "":
			c = endings[historyIdentity{n.Scope, e.Client, e.Before}]
		}
		// Buckets were built in request order. A later retry/replay is
		// never a parent, nor should it make a previous link ambiguous.
		before, _ := slices.BinarySearch(c, i)
		c = c[:before]
		direct := len(c)
		if reason == "tool" && direct <= 32 && len(e.FoldIn) > 0 {
			// A one-shot batch and a folded history can compete. Resolve
			// uniqueness across both; never append into the shared bucket.
			c = slices.Clip(c)
			for _, key := range e.FoldIn {
				bucket := folded[historyIdentity{n.Scope, e.Client, key}]
				limit, _ := slices.BinarySearch(bucket, i)
				if len(c)+limit > 32 {
					c = nil
					break
				}
				c = append(c, bucket[:limit]...)
			}
		}
		if len(c) == 0 && useContinuity && n.Override == nil && e.Previous == "" && !e.Result && len(e.InTail) >= 2 {
			reason = "exchange"
			c = recent[historyIdentity{n.Scope, e.Client, e.InTail[0] + e.InTail[1]}]
			before, _ = slices.BinarySearch(c, i)
			c = c[:before]
		}
		// Filter before deciding uniqueness, including inherited session
		// labels. Never mutate shared buckets or pick the most recent tie.
		if len(c) == 0 || len(c) > 32 {
			continue
		}
		var eligible [4]int
		count := 0
		b := root(i)
		for position, j := range c {
			if nodes[j].Scope != n.Scope || ev[j].Client != e.Client {
				continue
			}
			a := root(j)
			if labels[a] != "" && labels[b] != "" && labels[a] != labels[b] {
				continue
			}
			var in, out []string
			switch reason {
			case "tool":
				in, out = e.ContextIn, ev[j].ContextOut
				if position >= direct {
					out = ev[j].ContextIn
				}
			case "exchange":
				in, out = e.InTail, ev[j].OutTail
			}
			shared := min(len(in), len(out))
			if !slices.Equal(in[:shared], out[:shared]) {
				continue
			}
			eligible[count] = j
			count++
			if count == len(eligible) {
				break
			}
		}
		if count != 1 {
			if count < len(eligible) {
				for _, j := range eligible[:count] {
					nodes[i].Possible = append(nodes[i].Possible, nodes[j].ID)
				}
			}
			continue
		}
		p := eligible[0]
		a := root(p)
		if a != b {
			roots[b] = a
			if labels[a] == "" {
				labels[a] = labels[b]
			}
		}
		nodes[i].Parent = nodes[p].ID
		nodes[i].LinkedBy = reason
		nodes[i].Continued = e.Result && (reason == "tool" || reason == "response")
	}
	components := map[int][]historyNode{}
	for i, n := range nodes {
		r := root(i)
		components[r] = append(components[r], n)
	}
	result := make([][]historyNode, 0, len(components))
	for _, g := range components {
		if len(g) > 1 {
			result = append(result, g)
		}
	}
	sort.Slice(result, func(i, j int) bool {
		a, b := result[i][len(result[i])-1], result[j][len(result[j])-1]
		return a.Time > b.Time || a.Time == b.Time && a.ID > b.ID
	})
	return result
}

func ownHistoryNodes(c *gin.Context) *gorm.DB {
	q := model.DB.WithContext(c.Request.Context()).Model(&model.AuditTrace{}).Where("user_id = ? AND token_id > 0 AND source IN ?", c.GetInt("id"), []string{"relay", "replay_client_level"})
	if c.GetInt("role") < common.RoleAdminUser {
		since, _ := limitLogTimeRange(0, 0)
		q = q.Where("created_at >= ?", since*1000)
	}
	return q
}

// Load only derived evidence, never bodies, for the authenticated user's graph.
// Date/model/key filters select hits, not which ancestors exist.
func ownedComponents(c *gin.Context, snapshot int64) ([][]historyNode, error) {
	q := ownHistoryNodes(c).Where("history_index IS NOT NULL AND history_indexed_at <= ? AND history_input_id = original_request_blob_id AND history_output_id = client_response_blob_id", snapshot).Session(&gorm.Session{})
	// Validate the still-visible projection on every cache hit: retention,
	// deletion, reindexing and manual edits must take precedence over pagination.
	var stamp historyGraphStamp
	if err := q.Select("count(*) AS rows_count, coalesce(max(id),0) AS last_id, coalesce(max(history_indexed_at),0) AS indexed_time").Row().Scan(&stamp.Rows, &stamp.Last, &stamp.Indexed); err != nil {
		return nil, err
	}
	k := historyGraphKey{c.GetInt("id"), c.GetInt("role"), snapshot}
	now := time.Now()
	historyGraphCache.Lock()
	for key, v := range historyGraphCache.items {
		if now.Sub(v.At) > 2*time.Minute {
			delete(historyGraphCache.items, key)
		}
	}
	hit, ok := historyGraphCache.items[k]
	historyGraphCache.Unlock()
	if ok && hit.Stamp == stamp {
		return hit.Groups, nil
	}
	var nodes []historyNode
	err := q.
		Select("request_id", "created_at", "token_id", "request_model", "history_index", "history_parent_override").Order("created_at, request_id").Find(&nodes).Error
	if err != nil {
		return nil, err
	}
	groups := historyComponents(nodes)
	grouped := map[string]bool{}
	for _, g := range groups {
		for i := range g {
			g[i].Proof = ""
			grouped[g[i].ID] = true
		}
	}
	for _, n := range nodes {
		if len(n.Possible) > 0 && !grouped[n.ID] {
			n.Proof = ""
			groups = append(groups, []historyNode{n})
		}
	}
	if len(nodes) <= 20000 {
		historyGraphCache.Lock()
		if len(historyGraphCache.items) >= 8 {
			var oldest historyGraphKey
			var at time.Time
			for key, v := range historyGraphCache.items {
				if at.IsZero() || v.At.Before(at) {
					oldest, at = key, v.At
				}
			}
			delete(historyGraphCache.items, oldest)
		}
		historyGraphCache.items[k] = historyGraphCacheEntry{Stamp: stamp, Groups: groups, At: now}
		historyGraphCache.Unlock()
	}
	return groups, nil
}

func addHistoryThread(rows []historyRecord, positions map[string]int, group []historyNode) []historyRecord {
	for _, n := range group {
		i, ok := positions[n.ID]
		if !ok {
			i = len(rows)
			positions[n.ID] = i
			rows = append(rows, historyRecord{ID: n.ID, Time: n.Time / 1000, Model: n.Model, Scope: n.Scope, Preview: true, PromptExcerpt: true, AnswerExcerpt: true, ContextOnly: true})
		}
		rows[i].Thread = group[0].ID
		rows[i].Parent = n.Parent
		rows[i].LinkedBy = n.LinkedBy
		rows[i].Continued = n.Continued
		rows[i].Possible = n.Possible
		rows[i].Corrected = n.Override != nil
	}
	return rows
}

// The continuous tab pages actual server-side conversations, not raw logs.
func GetOwnHistoryThreads(c *gin.Context) {
	member := strings.TrimSpace(c.Query("member"))
	if len(member) > 64 {
		c.Status(400)
		return
	}
	if !historyReadIndex() {
		if member != "" {
			c.JSON(200, gin.H{"success": true, "data": gin.H{"items": []historyRecord{}}})
			return
		}
		GetOwnChatRecordList(c)
		return
	}
	if c.GetInt("id") <= 0 {
		c.Status(401)
		return
	}
	select {
	case historyPreviewSlots <- struct{}{}:
		defer func() { <-historyPreviewSlots }()
	default:
		c.Header("Retry-After", "2")
		c.Status(429)
		return
	}
	var cursor struct {
		Snapshot, Time int64
		ID             string
	}
	if s := c.Query("cursor"); s != "" {
		b, e := base64.RawURLEncoding.DecodeString(s)
		if len(s) > 512 || e != nil || common.Unmarshal(b, &cursor) != nil || cursor.Snapshot <= 0 || cursor.Snapshot > time.Now().UnixMilli() {
			c.Status(400)
			return
		}
	} else {
		cursor.Snapshot = time.Now().UnixMilli()
	}
	groups, err := ownedComponents(c, cursor.Snapshot)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	rows := []historyRecord{}
	var models, groupNames []string
	for key, dst := range map[string]*[]string{"models": &models, "groups": &groupNames} {
		if raw := c.Query(key); raw != "" && (len(raw) > 4096 || common.UnmarshalJsonStr(raw, dst) != nil || len(*dst) > 200) {
			c.Status(400)
			return
		}
	}
	keys := map[int]bool{}
	if s := c.Query("keys"); s != "" {
		for k := range strings.SplitSeq(s, ",") {
			id, e := strconv.Atoi(k)
			if e != nil || id <= 0 || len(keys) >= 200 {
				c.Status(400)
				return
			}
			keys[id] = true
		}
	}
	since, _ := strconv.ParseInt(c.Query("start"), 10, 64)
	end, _ := strconv.ParseInt(c.Query("end"), 10, 64)
	if c.GetInt("role") < common.RoleAdminUser {
		minTime, _ := limitLogTimeRange(0, 0)
		since = max(since, minTime)
	}
	logGroups, err := model.PersonalHistoryGroups(c.Request.Context(), c.GetInt("id"), groupNames, since, end)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	positions := map[string]int{}
	count := 0
	more := false
	for _, g := range groups {
		if member == "" && len(g) < 2 {
			continue
		}
		if member != "" && !slices.ContainsFunc(g, func(n historyNode) bool { return n.ID == member }) {
			continue
		}
		last := g[len(g)-1]
		if cursor.Time != 0 && (last.Time > cursor.Time || last.Time == cursor.Time && last.ID >= cursor.ID) {
			continue
		}
		var matches []historyNode
		for _, n := range g {
			at := n.Time / 1000
			if at >= since && (end == 0 || at <= end) && (len(keys) == 0 || keys[n.Scope]) && (len(models) == 0 || slices.Contains(models, n.Model)) && (len(groupNames) == 0 || logGroups[n.ID] != "") {
				matches = append(matches, n)
			}
		}
		if len(matches) == 0 {
			continue
		}
		if count == 8 {
			more = true
			break
		}
		for _, n := range []historyNode{g[0], matches[0], matches[len(matches)-1]} {
			if _, exists := positions[n.ID]; exists {
				continue
			}
			t, e := model.GetAuditTraceByRequestId(n.ID)
			if errors.Is(e, gorm.ErrRecordNotFound) {
				continue
			}
			if e != nil {
				common.ApiError(c, e)
				return
			}
			if t.UserId != c.GetInt("id") {
				continue
			}
			r, e := historyWithClientBodies(traceHistoryMetadata(t), t)
			r.Group = logGroups[n.ID]
			if e != nil {
				common.ApiError(c, e)
				return
			}
			compactHistoryRecord(&r, "")
			positions[r.ID] = len(rows)
			rows = append(rows, r)
		}
		rows = addHistoryThread(rows, positions, g)
		cursor.Time, cursor.ID = last.Time, last.ID
		count++
	}
	b, _ := common.Marshal(cursor)
	var pending int64
	err = ownHistoryNodes(c).Where("(history_index IS NULL OR history_index_version < ? OR history_input_id <> original_request_blob_id OR history_output_id <> client_response_blob_id) AND status <> ?", historyEvidenceVersion, "recording").Limit(1).Select("1").Scan(&pending).Error
	if err != nil {
		common.ApiError(c, err)
		return
	}
	c.JSON(200, gin.H{"success": true, "data": gin.H{"items": rows, "more": more, "cursor": base64.RawURLEncoding.EncodeToString(b), "until": cursor.Snapshot / 1000, "pending": pending != 0}})
}

func SetOwnHistoryParent(c *gin.Context) {
	var body struct {
		Parent *string `json:"parent"`
	}
	if c.GetInt("id") <= 0 || c.ShouldBindJSON(&body) != nil || body.Parent != nil && len(*body.Parent) > 64 {
		c.Status(400)
		return
	}
	var t, p model.AuditTrace
	fail := func(err error) {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			c.Status(404)
		} else {
			common.ApiError(c, err)
		}
	}
	if err := ownHistoryNodes(c).Where("request_id = ?", c.Param("request_id")).First(&t).Error; err != nil {
		fail(err)
		return
	}
	if body.Parent != nil && *body.Parent != "" {
		if err := ownHistoryNodes(c).Where("request_id = ? AND token_id = ?", *body.Parent, t.TokenId).First(&p).Error; err != nil {
			fail(err)
			return
		}
		if p.CreatedAt > t.CreatedAt || p.CreatedAt == t.CreatedAt && p.RequestId >= t.RequestId {
			c.Status(400)
			return
		}
		if p.HistoryIndex == nil || t.HistoryIndex == nil {
			c.Status(409)
			return
		}
		var a, b threadEvidence
		_ = common.UnmarshalJsonStr(*p.HistoryIndex, &a)
		_ = common.UnmarshalJsonStr(*t.HistoryIndex, &b)
		if a.Client != b.Client || a.Session != "" && b.Session != "" && a.Session != b.Session {
			c.Status(400)
			return
		}
	}
	if err := ownHistoryNodes(c).Where("id = ?", t.Id).UpdateColumns(map[string]any{"history_parent_override": body.Parent, "history_indexed_at": time.Now().UnixMilli()}).Error; err != nil {
		fail(err)
		return
	}
	historyGraphCache.Lock()
	for key := range historyGraphCache.items {
		if key.User == t.UserId {
			delete(historyGraphCache.items, key)
		}
	}
	historyGraphCache.Unlock()
	c.JSON(200, gin.H{"success": true})
}
