package controller

import (
	"crypto/sha256"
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
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// This reader deliberately has no upstream, replay, or configuration access.
// Even an administrator uses their own identity here. Re-use log retention
// and do not create another permanent store of message bodies.
type historyRecord struct {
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
				if m["role"] == "user" || m["role"] == "tool" || m["type"] == "function_call_output" {
					lastPrompt = i
				}
			}
			for i, item := range list {
				m, _ := item.(map[string]any)
				text, ok := m["content"].(string)
				role, _ := m["role"].(string)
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
				if len(encoded) <= 512 {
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
		choices, _ := output["choices"].([]any)
		if len(choices) == 1 {
			c, _ := choices[0].(map[string]any)
			m, _ := c["message"].(map[string]any)
			if s, ok := m["content"].(string); ok && m["tool_calls"] == nil && m["function_call"] == nil && c["finish_reason"] == "stop" {
				r.AnswerSignature = "assistant:" + historyTextSignature(s)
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
				if c.Index != 0 || c.Delta["tool_calls"] != nil || c.Delta["function_call"] != nil || c.Delta["refusal"] != nil {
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
			r.AnswerSignature = "assistant:" + historyTextSignature(s)
			b, _ := common.Marshal(map[string]any{"id": id, "choices": []any{map[string]any{"finish_reason": "stop", "message": map[string]any{"role": "assistant", "content": historyReadingText(s, q, &r.AnswerExcerpt)}}}})
			r.Output = string(b)
		}
	}
	if len(r.Output) > 32768 {
		r.Output = ""
		r.AnswerExcerpt = true // transport preview limit, not a failed capture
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
	if trace.RequestModel != "" {
		r.Model = trace.RequestModel
	}
	r.Failed = trace.ClientStatus >= 400 || (r.Failed && trace.ClientStatus == 0)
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
	user := c.GetInt("id")
	id := strings.TrimSpace(c.Param("request_id"))
	if user <= 0 || id == "" || len(id) > 64 {
		c.Status(http.StatusNotFound)
		return
	}
	filter := model.LogFilter{RequestId: id}
	if c.GetInt("role") < common.RoleAdminUser {
		filter.StartTimestamp, _ = limitLogTimeRange(0, 0)
	}
	logs, _, err := model.GetUserLogs(user, filter, 0, 2)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	for _, l := range logs {
		if l.Type != model.LogTypeConsume && l.Type != model.LogTypeError {
			continue
		}
		row, err := readHistoryRecord(user, l)
		if err != nil {
			common.ApiError(c, err)
			return
		}
		c.JSON(http.StatusOK, gin.H{"success": true, "data": row})
		return
	}
	c.Status(http.StatusNotFound)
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
	page, _ := strconv.Atoi(c.Query("page"))
	if page < 0 || page > 1000000 {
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
	logs, _, err := model.GetUserLogs(user, filter, page*size, size+1)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	more := len(logs) > size
	logs = logs[:min(size, len(logs))]
	rows := make([]historyRecord, 0, len(logs))
	seen := map[string]bool{}
	for _, l := range logs {
		if c.Request.Context().Err() != nil {
			return
		}
		if l.RequestId == "" || (l.Type != model.LogTypeConsume && l.Type != model.LogTypeError) {
			continue
		}
		if seen[l.RequestId] {
			continue
		}
		seen[l.RequestId] = true
		row, e := readHistoryRecord(user, l)
		if e != nil {
			common.ApiError(c, e)
			return
		}
		compactHistoryRecord(&row, query)
		rows = append(rows, row)
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"items": rows, "until": until, "more": more}})
}
