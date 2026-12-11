package controller

import (
	"encoding/json"
	"io"
	"os"
	"slices"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/stretchr/testify/require"
)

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
