package controller

import (
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
)

const historyEvidenceVersion = 5

// A complete, contiguous tool batch. Never infer a call from its name, order,
// or a partial argument stream. Keep the id-only path for clients which send
// results without echoing the call; echoed arguments must always agree.
func historyCalls(events []historyEvent, results bool) (full, ids string) {
	var keys, signatures []string
	pending := map[string]bool{}
	i := len(events) - 1
	if results {
		for ; i >= 0 && events[i].Role == "result"; i-- {
			id := events[i].ID
			if id == "" || pending[id] || len(pending) >= 64 {
				return "", ""
			}
			pending[id] = true
		}
		if len(pending) == 0 {
			return "", ""
		}
		if i < 0 {
			for id := range pending {
				if len(id) < 16 || strings.HasPrefix(id, historyUnnamedCall) {
					return "", ""
				}
				keys = append(keys, historyTextSignature(id))
			}
			slices.Sort(keys)
			return "", historyTextSignature(strings.Join(keys, ""))
		}
	}
	seen := map[string]bool{}
	for ; i >= 0 && events[i].Role == "call"; i-- {
		m := events[i]
		if m.ID == "" || m.Name == "" || seen[m.ID] || len(seen) >= 64 || results && !pending[m.ID] {
			return "", ""
		}
		seen[m.ID] = true
		if strings.HasPrefix(m.ID, historyUnnamedCall) {
			// Gemini permits omission of the call ID. A matching name alone
			// cannot prove continuity, even with identical arguments.
			context := historyToolContext(events[:i])
			if len(context) == 0 {
				return "", ""
			}
			signatures = append(signatures, context[0])
		}
		keys = append(keys, historyTextSignature(m.ID))
		b, _ := common.Marshal([]string{m.ID, m.Name, m.Args})
		signatures = append(signatures, historyTextSignature(string(b)))
	}
	if len(keys) == 0 || results && len(pending) != len(keys) {
		return "", ""
	}
	slices.Sort(keys)
	slices.Sort(signatures)
	return historyTextSignature(strings.Join(signatures, "")), historyTextSignature(strings.Join(keys, ""))
}

func historyToolContext(events []historyEvent) []string {
	for i := len(events) - 1; i >= 0; i-- {
		v := events[i]
		switch v.Role {
		case "assistant", "call":
			continue
		case "user", "result":
			return historyContextTail(events[:i+1])
		}
		break
	}
	return nil
}

// Some clients append the next batch to the previous assistant.tool_calls
// and then echo all results together. Match the entire accumulated call list
// AND every already-known result, not just the new suffix or the last ID.
// Called only after historyCalls validated a complete, unique call/result set.
func (e *threadEvidence) accumulatedCalls(list, reply []historyEvent) {
	if len(e.ContextIn) == 0 {
		return
	}
	results := make(map[string]historyEvent)
	i := len(list)
	for i > 0 && list[i-1].Role == "result" {
		i--
		results[list[i].ID] = list[i]
	}
	if len(results) == 0 || i < len(results) {
		return
	}
	calls := list[i-len(results) : i]
	seen := make(map[string]bool)
	var order, prefix string
	var prior []string
	for _, call := range calls {
		if strings.HasPrefix(call.ID, historyUnnamedCall) {
			return
		}
		seen[call.ID] = true
		order = historyEventChain(order, call)
		// Results may arrive in a different order than the calls.
		prefix = historyEventChain(prefix, results[call.ID])
		prior = append(prior, prefix)
	}
	for _, known := range prior[:len(prior)-1] {
		e.FoldIn = append(e.FoldIn, historyTextSignature(order+known))
	}
	if !e.Result || e.ToolOut == "" || len(calls)+len(reply) > 64 {
		return
	}
	for _, call := range reply {
		if call.Role != "call" || seen[call.ID] || strings.HasPrefix(call.ID, historyUnnamedCall) {
			return
		}
		order = historyEventChain(order, call)
	}
	e.FoldOut = historyTextSignature(order + prefix)
}

func historyEventChain(previous string, event historyEvent) string {
	data, _ := common.Marshal([]string{event.Role, event.ID, event.Name, event.Args, event.Text, event.Media})
	return historyTextSignature(previous + string(data))
}

// Compare the most recent exchange, then require all shared older evidence to
// agree. Older tool activity is not a reason to discard a valid newer pair.
func historyTail(events []historyEvent) []string {
	if len(events) < 2 {
		return nil
	}
	a, b := events[len(events)-1], events[len(events)-2]
	if a.Role != "assistant" || (b.Role != "user" && b.Role != "result") {
		return nil
	}
	x, y := utf8.RuneCountInString(strings.TrimSpace(a.Text)), utf8.RuneCountInString(strings.TrimSpace(b.Text))
	if b.Role == "result" {
		if b.ID == "" || x < 16 && a.Media == "" {
			return nil
		}
	} else if y == 0 && b.Media == "" || x == 0 && a.Media == "" {
		return nil
	} else if (x < 16 || x+y < 32) && a.Media == "" && b.Media == "" {
		// A short exchange alone ("continue" / "OK") proves nothing.
		// Require a preceding distinctive question and answer on both
		// sides, contiguous and compared in full, even in rolling history.
		if len(events) < 4 {
			return nil
		}
		q, r := events[len(events)-4], events[len(events)-3]
		if q.Role != "user" || r.Role != "assistant" ||
			utf8.RuneCountInString(strings.TrimSpace(r.Text)) < 16 ||
			utf8.RuneCountInString(strings.TrimSpace(q.Text)) < 16 {
			return nil
		}
		tail := historyContextTail(events)
		// Bind the anchor into the lookup key itself so hundreds of
		// identical acknowledgements don't share one candidate bucket.
		tail[0] = historyTextSignature("anchored:" + tail[0] + tail[2] + tail[3])
		return tail
	}
	return historyContextTail(events)
}

func historyContextTail(events []historyEvent) []string {
	var keys []string
	for i := len(events) - 1; i >= 0 && len(keys) < 6; i-- {
		m := events[i]
		if m.Role == "barrier" {
			break
		}
		data, _ := common.Marshal([]string{m.Role, m.Name, m.Text, m.Media, m.ID, m.Args})
		keys = append(keys, historyTextSignature(string(data)))
	}
	return keys
}

func (e *threadEvidence) addEvents(events historyEvents) {
	list := events.Messages
	if len(list) == 0 {
		return
	}
	last := list[len(list)-1]
	if last.Role == "user" {
		e.InTail = historyTail(list[:len(list)-1])
		if len(list) > 1 && list[len(list)-2].Role == "result" {
			e.ToolIn, e.IDsIn = historyCalls(list[:len(list)-1], true)
		}
	} else if last.Role == "result" {
		e.Result = true
		e.ToolIn, e.IDsIn = historyCalls(list, true)
	}
	if e.ToolIn != "" {
		i := len(list) - 1
		if last.Role == "user" {
			i--
		}
		for i >= 0 && list[i].Role == "result" {
			i--
		}
		e.ContextIn = historyToolContext(list[:i+1])
	}
	if last.Role != "user" && last.Role != "result" {
		return
	}
	if events.Complete && len(events.Reply) != 0 {
		combined := append(list, events.Reply...)
		e.ToolOut, e.IDsOut = historyCalls(combined, false)
		if e.ToolOut != "" {
			e.ContextOut = historyToolContext(list)
		}
		if last.Role != "result" || e.ToolIn != "" || e.IDsIn != "" {
			e.OutTail = historyTail(combined)
		}
	}
	if e.ToolIn != "" {
		if last.Role == "user" {
			list = list[:len(list)-1]
		}
		e.accumulatedCalls(list, events.Reply)
	}
}
