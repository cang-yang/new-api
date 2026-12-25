package controller

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"slices"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/stretchr/testify/require"
)

func TestHistoryLongResponsesChain(t *testing.T) {
	var nodes []historyNode
	var input []any
	for i := range 180 {
		if i%45 == 0 {
			input = append(input, map[string]any{"role": "user", "content": fmt.Sprintf("Please review the implementation of task number %d", i)})
		}
		if len(input) > 21 {
			input = input[len(input)-21:]
		}
		in, _ := common.Marshal(map[string]any{"input": input})
		id := fmt.Sprintf("call_unique_%d", i)
		item := map[string]any{"type": "function_call", "call_id": id, "name": "lookup", "arguments": `{"n":42,"k":2}`}
		if i%45 == 44 {
			item = map[string]any{"type": "message", "role": "assistant", "content": []any{map[string]any{"type": "output_text", "text": fmt.Sprintf("Completed the requested specific task number %d.", i)}}}
		}
		responseID := fmt.Sprintf("resp_%d", i)
		frame, _ := common.Marshal(map[string]any{"type": "response.completed", "response": map[string]any{"id": responseID, "status": "completed", "output": []any{item}}})
		prelude := "data: {\"type\":\"codex.response.metadata\",\"id\":\"transport_id\",\"headers\":{}}\n\ndata: {\"type\":\"responsesapi.websocket_timing\",\"id\":\"timing_id\",\"timing_metrics\":{}}\n\n"
		e := historyEvidence(historyRecord{Input: string(in), Output: prelude + "data: " + string(frame) + "\n\n", InputComplete: true, Complete: true})
		require.Equal(t, historyTextSignature(responseID), e.Response)
		proof, _ := common.Marshal(e)
		nodes = append(nodes, historyNode{ID: fmt.Sprint(i), Scope: 1, Proof: string(proof)})
		input = append(input, item)
		if i%45 != 44 {
			item["arguments"] = `{ "k": 2, "n": 42 }`
			input = append(input, map[string]any{"type": "function_call_output", "call_id": id, "output": "result"})
		}
	}
	g := historyComponents(nodes)
	require.Len(t, g, 1)
	require.Len(t, g[0], 180)
	for i := 1; i < 180; i++ {
		require.Equal(t, fmt.Sprint(i-1), nodes[i].Parent)
	}
}

// Offline shadow reader: stream an authorized, chronologically ordered sample
// from one owner into the test binary. Never write bodies or print their text.
// Optional expectation IDs are opaque labels assigned by the sample exporter.
func TestHistoryGraphOfflineComparison(t *testing.T) {
	if os.Getenv("HISTORY_COMPARE_STDIN") != "1" {
		t.Skip("requires explicit offline sample")
	}
	d := json.NewDecoder(os.Stdin)
	var nodes []historyNode
	for {
		var x struct {
			ID     string
			Scope  int
			Record historyRecord
		}
		err := d.Decode(&x)
		if err == io.EOF {
			break
		}
		require.NoError(t, err)
		require.Less(t, len(nodes), 1000)
		b, err := common.Marshal(historyEvidence(x.Record))
		require.NoError(t, err)
		nodes = append(nodes, historyNode{ID: x.ID, Scope: x.Scope, Proof: string(b)})
	}
	require.NotEmpty(t, nodes)
	edges := func(mode bool) map[string]string {
		out := map[string]string{}
		for _, g := range historyComponentsWithContinuity(slices.Clone(nodes), mode) {
			for _, n := range g {
				if n.Parent != "" {
					out[n.ID] = n.Parent
				}
			}
		}
		return out
	}
	old, newer := edges(false), edges(true)
	reasons := map[string]int{}
	longest := 0
	for _, g := range historyComponentsWithContinuity(slices.Clone(nodes), true) {
		longest = max(longest, len(g))
		for _, n := range g {
			if n.Parent != "" {
				reasons[n.LinkedBy]++
			}
		}
	}
	t.Logf("longest=%d reasons=%v", longest, reasons)
	if os.Getenv("HISTORY_LINEAR") == "1" {
		for i := 1; i < len(nodes); i++ {
			if newer[nodes[i].ID] != nodes[i-1].ID {
				var prev, next threadEvidence
				_ = common.UnmarshalJsonStr(nodes[i-1].Proof, &prev)
				_ = common.UnmarshalJsonStr(nodes[i].Proof, &next)
				t.Errorf("break at %d: client=%t out=%t in=%t ids=%t tool=%t contexts=%d/%d tails=%d/%d", i, prev.Client == next.Client, prev.ToolOut != "", next.ToolIn != "", prev.IDsOut != "" && prev.IDsOut == next.IDsIn, prev.ToolOut == next.ToolIn, len(prev.ContextOut), len(next.ContextIn), len(prev.OutTail), len(next.InTail))
			}
		}
	}
	removed, changed := 0, 0
	for id, p := range old {
		if newer[id] == "" {
			removed++
		} else if newer[id] != p {
			changed++
		}
	}
	t.Logf("requests=%d exact_edges=%d new_edges=%d removed=%d changed=%d", len(nodes), len(old), len(newer), removed, changed)
	if child := os.Getenv("HISTORY_EXPECT_CHILD"); child != "" {
		require.Equal(t, os.Getenv("HISTORY_EXPECT_PARENT"), newer[child])
	}
}
