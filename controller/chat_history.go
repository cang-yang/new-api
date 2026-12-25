package controller

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// This reader deliberately has no upstream, replay, or configuration access.
// Even an administrator uses their own identity here. Re-use log retention
// and do not create another permanent store of message bodies.
type historyRecord struct {
	Continued       bool     `json:"continued,omitempty"`
	LinkedBy        string   `json:"linked_by,omitempty"`
	ID              string   `json:"id"`
	Time            int64    `json:"time"`
	Model           string   `json:"model"`
	Scope           int      `json:"scope"`
	Group           string   `json:"group,omitempty"`
	Background      bool     `json:"background,omitempty"`
	Failed          bool     `json:"failed"`
	Complete        bool     `json:"complete"`
	InputComplete   bool     `json:"input_complete"`
	Input           string   `json:"input,omitempty"`
	Output          string   `json:"output,omitempty"`
	Signatures      []string `json:"signatures,omitempty"`
	AnswerSignature string   `json:"answer_signature,omitempty"`
	Preview         bool     `json:"preview,omitempty"`
	AnswerExcerpt   bool     `json:"answer_excerpt,omitempty"`
	PromptExcerpt   bool     `json:"prompt_excerpt,omitempty"`
	HistoryCount    int      `json:"history_count,omitempty"`
	Thread          string   `json:"thread,omitempty"`
	Parent          string   `json:"parent,omitempty"`
	Possible        []string `json:"possible,omitempty"`
	ContextOnly     bool     `json:"context_only,omitempty"`
	Corrected       bool     `json:"corrected,omitempty"`
	NotSent         bool     `json:"not_sent,omitempty"`
	ResponseID      string   `json:"response_id,omitempty"`
}

// Each preview may parse a long client history. Limit simultaneous scans on
// the dashboard, never on the relay path. Readers can retry or cancel.
var historyPreviewSlots = make(chan struct{}, 2)

// Previews bound network costs independently of prompt size. A cropped string
// is never used as proof that two turns are related.
func historyTextSignature(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func historyExcerpt(s, q string) string {
	if len(s) <= 512 {
		return s
	}
	// Avoid decoding an entire multi-megabyte prompt just to show its prefix.
	if q == "" {
		end := 0
		for i := 0; i < 180 && end < len(s); i++ {
			_, n := utf8.DecodeRuneInString(s[end:])
			end += n
		}
		return s[:end]
	}
	lower := strings.ToLower(s)
	at := strings.Index(lower, q)
	if at < 0 {
		return historyExcerpt(s, "")
	}
	skip := max(0, utf8.RuneCountInString(lower[:at])-32)
	for pos := range s {
		if skip == 0 {
			return historyExcerpt(s[pos:], "")
		}
		skip--
	}
	return ""
}

func compactHistoryRecord(r *historyRecord, q string) {
	r.Preview = true
	var input map[string]any
	if common.UnmarshalJsonStr(r.Input, &input) == nil && input != nil {
		for _, key := range []string{"messages", "contents", "input"} {
			if text, ok := input[key].(string); ok {
				input[key] = historyReadingText(text, q, &r.PromptExcerpt)
				continue
			}
			list, ok := input[key].([]any)
			if !ok {
				continue
			}
			r.HistoryCount = len(list)
			plain := key == "messages" && len(list) <= 1024
			sigs := make([]string, 0, len(list))
			preview := make([]any, 0, min(len(list), 64))
			lastPrompt := -1
			for i, item := range list {
				m, _ := item.(map[string]any)
				if m["role"] == "user" || m["role"] == "tool" || m["type"] == "function_call_output" || m["type"] == "custom_tool_call_output" {
					lastPrompt = i
				}
			}
			for i, item := range list {
				m, _ := item.(map[string]any)
				text, ok := m["content"].(string)
				role, _ := m["role"].(string)
				// Earlier parallel results are abbreviated like prior history.
				// Hydrate the full batch before presenting it as the current input.
				if i == lastPrompt-1 && historyToolOutput(m) {
					r.PromptExcerpt = true
				}
				if m["images"] != nil && i == lastPrompt {
					r.PromptExcerpt = true
				}
				if !ok || (role != "system" && role != "developer" && role != "assistant" && role != "user") || m["tool_calls"] != nil || m["function_call"] != nil {
					plain = false
				}
				if plain && ok && (role == "assistant" || role == "user") {
					sigs = append(sigs, role+":"+historyTextSignature(text))
				}
				if i != lastPrompt && i < len(list)-63 && !(ok && q != "" && (role == "user" || role == "assistant") && strings.Contains(strings.ToLower(text), q) && len(preview) == 0) {
					continue
				}
				if ok {
					var shown string
					if i == lastPrompt {
						shown = historyReadingText(text, q, &r.PromptExcerpt)
					} else {
						shown = historyExcerpt(text, q)
					}
					preview = append(preview, map[string]any{"role": role, "content": shown})
					continue
				}
				if i == lastPrompt {
					r.PromptExcerpt = true // multipart/tool projections can omit parts
				}
				// Keep searchable text from multipart messages, not the encoded
				// attachment (which may be megabytes). Never use it as link proof.
				parts, _ := m["parts"].([]any)
				if parts == nil {
					parts, _ = m["content"].([]any)
				}
				if len(parts) > 0 {
					var excerpt string
					for _, part := range parts {
						p, _ := part.(map[string]any)
						text, _ := p["text"].(string)
						if thought, _ := p["thought"].(bool); thought || text == "" {
							continue
						}
						match := q != "" && strings.Contains(strings.ToLower(text), q)
						if excerpt == "" || match {
							excerpt = historyExcerpt(text, q)
						}
						if match {
							break
						}
					}
					if excerpt != "" {
						preview = append(preview, map[string]any{"role": role, "content": excerpt})
						continue
					}
				}
				encoded, _ := common.Marshal(item)
				if len(encoded) <= 512 && !strings.Contains(string(encoded), "base64") && !strings.Contains(string(encoded), `"inlineData"`) && !strings.Contains(string(encoded), `"inline_data"`) {
					preview = append(preview, item)
				} else {
					preview = append(preview, map[string]any{"role": role, "content": "[…]"})
				}
			}
			if plain {
				r.Signatures = sigs
			}
			input[key] = preview
		}
		compact := map[string]any{}
		if s, ok := input["prompt"].(string); ok {
			compact["prompt"] = historyReadingText(s, q, &r.PromptExcerpt)
		}
		if input["image"] != nil || input["images"] != nil || input["mask"] != nil {
			r.PromptExcerpt = true
		}
		for _, key := range []string{"messages", "contents", "input"} {
			if v, ok := input[key]; ok {
				compact[key] = v
			}
		}
		for _, key := range []string{"conversation", "previous_response_id"} {
			v := input[key]
			if m, ok := v.(map[string]any); ok && key == "conversation" {
				v = m["id"]
			}
			if id, ok := v.(string); ok && len(id) <= 512 {
				compact[key] = id
			}
		}
		b, _ := common.Marshal(compact)
		r.Input = string(b)
	} else {
		r.Input = ""
	}
	var output map[string]any
	if common.UnmarshalJsonStr(r.Output, &output) == nil {
		for _, key := range []string{"id", "responseId"} {
			if s, ok := output[key].(string); ok && s != "" && len(s) <= 512 {
				r.ResponseID = s
				break
			}
		}
		choices, _ := output["choices"].([]any)
		if len(choices) == 1 {
			c, _ := choices[0].(map[string]any)
			m, _ := c["message"].(map[string]any)
			if s, ok := m["content"].(string); ok && m["images"] == nil && m["tool_calls"] == nil && m["function_call"] == nil && c["finish_reason"] == "stop" {
				r.AnswerSignature = "assistant:" + historyTextSignature(strings.ReplaceAll(s, "\r\n", "\n"))
				body, _ := common.Marshal(map[string]any{"id": output["id"], "choices": []any{map[string]any{"finish_reason": "stop", "message": map[string]any{"role": "assistant", "content": historyReadingText(s, q, &r.AnswerExcerpt)}}}})
				r.Output = string(body)
			}
		}
	}
	if strings.Contains(r.Output, "data:") && !strings.HasPrefix(strings.TrimSpace(r.Output), "{") {
		var text strings.Builder
		id := ""
		plain, done, stop := true, false, false
		for line := range strings.SplitSeq(r.Output, "\n") {
			d, ok := strings.CutPrefix(line, "data:")
			if !ok {
				continue
			}
			d = strings.TrimSpace(d)
			if d == "[DONE]" {
				done = true
				continue
			}
			var f struct {
				ID      string `json:"id"`
				Choices []struct {
					Index  int            `json:"index"`
					Delta  map[string]any `json:"delta"`
					Finish string         `json:"finish_reason"`
				} `json:"choices"`
				Error any `json:"error"`
			}
			if common.UnmarshalJsonStr(d, &f) != nil || f.Error != nil || len(f.Choices) > 1 {
				plain = false
				break
			}
			if f.ID != "" {
				id = f.ID
			}
			for _, c := range f.Choices {
				_, multipart := c.Delta["content"].([]any)
				if c.Index != 0 || multipart || c.Delta["images"] != nil || c.Delta["tool_calls"] != nil || c.Delta["function_call"] != nil || c.Delta["refusal"] != nil {
					plain = false
					break
				}
				if s, ok := c.Delta["content"].(string); ok {
					text.WriteString(s)
				}
				if c.Finish == "stop" {
					stop = true
				}
			}
		}
		if plain && done && stop && text.Len() > 0 {
			s := text.String()
			r.AnswerSignature = "assistant:" + historyTextSignature(strings.ReplaceAll(s, "\r\n", "\n"))
			b, _ := common.Marshal(map[string]any{"id": id, "choices": []any{map[string]any{"finish_reason": "stop", "message": map[string]any{"role": "assistant", "content": historyReadingText(s, q, &r.AnswerExcerpt)}}}})
			r.Output = string(b)
		}
	}
	if len(r.Output) > 32768 || strings.Contains(r.Output, "base64,") || strings.Contains(r.Output, `"b64_json"`) || strings.Contains(r.Output, `"image_generation_call"`) || strings.Contains(r.Output, `"inlineData"`) || strings.Contains(r.Output, `"inline_data"`) || strings.Contains(r.Output, `"base64"`) {
		r.Output = ""
		r.AnswerExcerpt = true // transport preview limit, not a failed capture
		// Keep searchable *visible* native text even when a large structured
		// envelope cannot fit in a preview. Never index thoughts/tool arguments.
		parts, _ := output["content"].([]any)
		if choices, ok := output["candidates"].([]any); ok && len(choices) > 0 {
			c, _ := choices[0].(map[string]any)
			m, _ := c["content"].(map[string]any)
			parts, _ = m["parts"].([]any)
		}
		if items, ok := output["output"].([]any); ok {
			for _, item := range items {
				m, _ := item.(map[string]any)
				if m["type"] == "message" && m["role"] == "assistant" {
					p, _ := m["content"].([]any)
					parts = append(parts, p...)
				}
			}
		}
		first := ""
		for _, item := range parts {
			m, _ := item.(map[string]any)
			kind, _ := m["type"].(string)
			text, _ := m["text"].(string)
			if text == "" || m["thought"] == true || (kind != "" && kind != "text" && kind != "output_text") {
				continue
			}
			if first == "" {
				first = text
			}
			if q != "" && strings.Contains(strings.ToLower(text), q) {
				first = text
				break
			}
		}
		if first != "" {
			b, _ := common.Marshal(map[string]any{"id": r.ResponseID, "content": historyExcerpt(first, q)})
			r.Output = string(b)
		}
	}
}

// Reading the current exchange is distinct from searching its repeated prior
// context. Keep ordinary turns intact and bound the payload of a list page.
func historyReadingText(text, query string, excerpt *bool) string {
	if len(text) <= 8192 {
		return text
	}
	*excerpt = true
	return historyExcerpt(text, query)
}

func readHistoryRecord(user int, log *model.Log) (historyRecord, error) {
	r := historyMetadata(log)
	trace, err := model.GetAuditTraceByRequestId(r.ID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return r, nil
	}
	if err != nil {
		return r, err
	}
	if user <= 0 || trace.UserId != user {
		return r, nil
	}
	return historyWithClientBodies(r, trace)
}

func historyWithClientBodies(r historyRecord, trace *model.AuditTrace) (historyRecord, error) {
	if trace.RequestModel != "" {
		r.Model = trace.RequestModel
	}
	r.Corrected = trace.HistoryParentOverride != nil
	r.NotSent = trace.ClientTerminalKind == "not_sent"
	r.Failed = trace.ClientStatus >= 400 || (trace.ClientStatus == 0 && (trace.Status == "failed" || r.Failed))
	for _, side := range []struct {
		id       int64
		stage    string
		out      *string
		complete *bool
	}{
		{trace.OriginalRequestBlobId, "client_request", &r.Input, &r.InputComplete},
		{trace.ClientResponseBlobId, "client_response", &r.Output, &r.Complete},
	} {
		if side.id == 0 {
			continue
		}
		b, e := model.GetAuditBlob(side.id)
		if errors.Is(e, gorm.ErrRecordNotFound) {
			continue
		}
		if e != nil {
			return r, e
		}
		if b.CaptureStage != side.stage {
			continue
		}
		*side.out = string(b.Body)
		*side.complete = b.Complete && !b.Truncated
	}
	return r, nil
}

func historyMetadata(l *model.Log) historyRecord {
	return historyRecord{ID: l.RequestId, Time: l.CreatedAt, Model: l.ModelName, Scope: l.TokenId, Group: l.Group, Failed: l.Type == model.LogTypeError, Background: l.TokenId == 0 && l.TokenName == "Model test"}
}

func traceHistoryMetadata(t *model.AuditTrace) historyRecord {
	return historyRecord{ID: t.RequestId, Time: t.CreatedAt / 1000, Model: t.RequestModel, Scope: t.TokenId}
}

func GetOwnChatOptions(c *gin.Context) {
	user := c.GetInt("id")
	if user <= 0 {
		c.Status(http.StatusUnauthorized)
		return
	}
	var since int64
	if c.GetInt("role") < common.RoleAdminUser {
		since, _ = limitLogTimeRange(0, 0)
	}
	options, err := model.GetHistoryOptions(c.Request.Context(), user, since)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	group, err := model.GetUserGroup(user, false)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	current := []string{}
	for name := range service.GetUserUsableGroups(group) {
		current = append(current, name)
	}
	options.Groups = append(options.Groups, current...)
	options.Models = append(options.Models, service.GetGroupsEnabledModels(current)...)
	slices.Sort(options.Groups)
	slices.Sort(options.Models)
	options.Groups = slices.Compact(options.Groups)
	options.Models = slices.Compact(options.Models)
	c.JSON(http.StatusOK, gin.H{"success": true, "data": options})
}

func GetOwnChatRecord(c *gin.Context) {
	row, ok := ownChatRecord(c, c.Param("request_id"))
	if ok {
		c.JSON(http.StatusOK, gin.H{"success": true, "data": row})
	}
}

func ownChatRecord(c *gin.Context, requestID string) (historyRecord, bool) {
	user := c.GetInt("id")
	id := strings.TrimSpace(requestID)
	if user <= 0 || id == "" || len(id) > 64 {
		c.Status(http.StatusNotFound)
		return historyRecord{}, false
	}
	filter := model.LogFilter{RequestId: id}
	if c.GetInt("role") < common.RoleAdminUser {
		filter.StartTimestamp, _ = limitLogTimeRange(0, 0)
	}
	l, err := model.PersonalHistoryLog(c.Request.Context(), user, filter, id)
	var row historyRecord
	if errors.Is(err, gorm.ErrRecordNotFound) {
		var traces []model.AuditTrace
		traces, err = model.PersonalHistoryTraces(c.Request.Context(), user, filter, model.HistoryPosition{}, []string{id}, 1)
		if err == nil && len(traces) == 0 {
			c.Status(http.StatusNotFound)
			return historyRecord{}, false
		}
		if err == nil {
			row, err = historyWithClientBodies(traceHistoryMetadata(&traces[0]), &traces[0])
		}
	} else if err == nil {
		row, err = readHistoryRecord(user, l)
	}
	if err != nil {
		common.ApiError(c, err)
		return historyRecord{}, false
	}
	return row, true
}

// Export the selected path in bounded pages. Each id is independently
// authorized as a personal detail, even for administrators. The caller
// advances by the number of returned items, not the requested batch size.
func ExportOwnChat(c *gin.Context) {
	if c.GetInt("role") < common.RoleAdminUser && !operation_setting.GetLogSetting().UserExportEnabled {
		common.ApiErrorT(c, "Log export is disabled")
		return
	}
	var body struct {
		IDs []string `json:"ids"`
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 8192)
	if c.ShouldBindJSON(&body) != nil || len(body.IDs) < 1 || len(body.IDs) > 12 {
		c.Status(http.StatusBadRequest)
		return
	}
	select {
	case historyPreviewSlots <- struct{}{}:
		defer func() { <-historyPreviewSlots }()
	default:
		c.Header("Retry-After", "2")
		c.Status(http.StatusTooManyRequests)
		return
	}
	var rows []historyRecord
	size := 0
	for _, id := range body.IDs {
		if c.Request.Context().Err() != nil {
			return
		}
		row, ok := ownChatRecord(c, id)
		if !ok {
			return
		}
		row.Input = historyExchangeInput(row.Input)
		rows = append(rows, row)
		size += len(row.Input) + len(row.Output)
		if size >= 4<<20 {
			break
		}
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": rows})
}

func historyToolOutput(m map[string]any) bool {
	return m["role"] == "tool" || m["type"] == "function_call_output" || m["type"] == "custom_tool_call_output"
}

// Match the reader's current message, without resending the entire
// accumulated conversation or the client's settings for every round.
func historyExchangeInput(raw string) string {
	var input map[string]any
	if common.UnmarshalPreservingNumbers([]byte(raw), &input) != nil {
		return ""
	}
	exchange := map[string]any{}
	for _, key := range []string{"messages", "input", "contents"} {
		if input[key] == nil {
			continue
		}
		if text, ok := input[key].(string); ok && key == "input" {
			exchange[key] = text
		}
		items, _ := input[key].([]any)
		for i := len(items) - 1; i >= 0; i-- {
			m, _ := items[i].(map[string]any)
			if m["role"] == "user" || historyToolOutput(m) {
				start := i
				for start > 0 {
					prev, _ := items[start-1].(map[string]any)
					if !historyToolOutput(prev) {
						break
					}
					start--
				}
				exchange[key] = items[start : i+1]
				break
			}
		}
		break
	}
	if input["messages"] == nil && input["input"] == nil && input["contents"] == nil {
		for _, key := range []string{"prompt", "image", "images", "mask"} {
			if input[key] != nil {
				exchange[key] = input[key]
			}
		}
	}
	b, _ := common.Marshal(exchange)
	return string(b)
}

// Page-sized previews only; full bodies are requested on demand by the reader.
// An inclusive timestamp snapshot keeps newly arriving requests from shifting
// all subsequent offset pages while a user browses older records.
func GetOwnChatRecordList(c *gin.Context) {
	user := c.GetInt("id")
	if user <= 0 {
		c.Status(http.StatusUnauthorized)
		return
	}
	select {
	case historyPreviewSlots <- struct{}{}:
		defer func() { <-historyPreviewSlots }()
	default:
		c.Header("Retry-After", "2")
		c.Status(http.StatusTooManyRequests)
		return
	}
	const size = 16
	var cursor struct {
		Logs, Traces model.HistoryPosition
		Snapshot     int64
	}
	if raw := c.Query("cursor"); raw != "" {
		data, err := base64.RawURLEncoding.DecodeString(raw)
		if err != nil || len(raw) > 512 || common.Unmarshal(data, &cursor) != nil || cursor.Logs.Time < 0 || cursor.Traces.Time < 0 {
			c.Status(http.StatusBadRequest)
			return
		}
	} else if p := c.Query("page"); p != "" && p != "0" {
		c.Status(http.StatusBadRequest)
		return
	}
	until, _ := strconv.ParseInt(c.Query("until"), 10, 64)
	now := time.Now().Unix()
	if until <= 0 || until > now {
		until = now
	}
	query := strings.TrimSpace(c.GetHeader("X-History-Query"))
	// Encode the search term so Unicode is legal in HTTP headers, keeping
	// private snippets out of access-log URLs.
	if query != "" {
		q, e := url.QueryUnescape(query)
		if e != nil || len(q) > 512 {
			c.Status(http.StatusBadRequest)
			return
		}
		query = strings.ToLower(strings.TrimSpace(q))
	}
	start, _ := strconv.ParseInt(c.Query("start"), 10, 64)
	channel, _ := strconv.Atoi(c.Query("channel"))
	filter := model.LogFilter{EndTimestamp: until, StartTimestamp: max(0, start), Channel: max(0, channel), ModelName: c.Query("model")}
	if keys := c.Query("keys"); keys != "" {
		for key := range strings.SplitSeq(keys, ",") {
			id, err := strconv.Atoi(key)
			if err != nil || id <= 0 || len(filter.TokenIDs) >= 200 {
				c.Status(http.StatusBadRequest)
				return
			}
			filter.TokenIDs = append(filter.TokenIDs, id)
		}
	}
	if c.GetInt("role") < common.RoleAdminUser {
		minimum, _ := limitLogTimeRange(0, 0)
		filter.StartTimestamp = max(filter.StartTimestamp, minimum)
	}
	ctx := c.Request.Context()
	if cursor.Snapshot == 0 {
		cursor.Snapshot = time.Now().UnixMilli()
	}
	logs, err := model.PersonalHistoryLogs(ctx, user, filter, cursor.Logs, nil, size+1)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	traces, err := model.PersonalHistoryTraces(ctx, user, filter, cursor.Traces, nil, size+1)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	rows := make([]historyRecord, 0, len(logs))
	ids := make([]string, 0, len(logs)+len(traces))
	for _, l := range logs {
		ids = append(ids, l.RequestId)
	}
	for _, t := range traces {
		ids = append(ids, t.RequestId)
	}
	canonical := map[string]model.Log{}
	auditByID := map[string]*model.AuditTrace{}
	if len(ids) > 0 {
		var owned []model.AuditTrace
		if e := model.DB.WithContext(ctx).Where("user_id = ? AND request_id IN ?", user, ids).Find(&owned).Error; e != nil {
			common.ApiError(c, e)
			return
		}
		for i := range owned {
			auditByID[owned[i].RequestId] = &owned[i]
		}
		matching, e := model.PersonalHistoryLogs(ctx, user, filter, model.HistoryPosition{}, ids, -1)
		if e != nil {
			common.ApiError(c, e)
			return
		}
		for _, l := range matching {
			if _, ok := canonical[l.RequestId]; !ok {
				canonical[l.RequestId] = l
			}
		}
	}
	seen := map[string]bool{}
	i, j := 0, 0
	for consumed := 0; consumed < size && (i < len(logs) || j < len(traces)); consumed++ {
		if ctx.Err() != nil {
			return
		}
		var row historyRecord
		if i < len(logs) && (j == len(traces) || logs[i].CreatedAt*1000 >= traces[j].CreatedAt) {
			l := &logs[i]
			i++
			cursor.Logs = model.HistoryPosition{Time: l.CreatedAt, ID: int64(l.Id), Request: l.RequestId}
			latest, ok := canonical[l.RequestId]
			if !ok || latest.Id != l.Id || latest.CreatedAt != l.CreatedAt || seen[l.RequestId] {
				continue
			}
			seen[l.RequestId] = true
			row = historyMetadata(l)
			if t := auditByID[l.RequestId]; t != nil {
				row, err = historyWithClientBodies(row, t)
			}
		} else {
			t := &traces[j]
			j++
			cursor.Traces = model.HistoryPosition{Time: t.CreatedAt, ID: t.Id}
			if _, ok := canonical[t.RequestId]; ok {
				continue // the log owns the row, even on a different page
			}
			row, err = historyWithClientBodies(traceHistoryMetadata(t), t)
		}
		if err != nil {
			common.ApiError(c, err)
			return
		}
		compactHistoryRecord(&row, query)
		rows = append(rows, row)
	}
	if c.Query("grouped") == "1" && historyReadIndex() && len(rows) > 0 {
		groups, e := ownedComponents(c, cursor.Snapshot)
		if e != nil {
			common.ApiError(c, e)
			return
		}
		positions := map[string]int{}
		for i := range rows {
			positions[rows[i].ID] = i
			rows[i].Thread = rows[i].ID
		}
		for _, g := range groups {
			for _, n := range g {
				if _, ok := positions[n.ID]; ok {
					rows = addHistoryThread(rows, positions, g)
					break
				}
			}
		}
	}
	next, _ := common.Marshal(cursor)
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"items": rows, "until": until, "more": i < len(logs) || j < len(traces), "cursor": base64.RawURLEncoding.EncodeToString(next)}})
}
