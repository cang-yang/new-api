package contentpolicy

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestPresetFindSyntaxAndLegacyIsolation(t *testing.T) {
	r := Rule{Name: "status", Enabled: true, Scope: "all", Stages: []string{"final"}, Target: "answer", Kind: "preset_regex", Pattern: `/(?<=^状态：)(server busy|维护)(?=$)/gimu`, Action: "cooldown"}
	p, err := Compile(Config{Enabled: true, Rules: []Rule{r}})
	require.NoError(t, err)
	body := []byte(`{"choices":[{"message":{"content":"前言\n状态：Server Busy\n状态：维护"}}]}`)
	rules := p.Select("m")
	hits := rules.Match("final", body)
	require.Len(t, hits, 1)
	require.False(t, hits[0].Incomplete)
	require.Nil(t, hits[0].Excerpt)
	require.Equal(t, "Server Busy", *rules.Preview("final", body)[0].Excerpt)
	expired := rules.inspect("final", body, true, time.Now().Add(-time.Second))
	require.Len(t, expired, 1)
	require.True(t, expired[0].Incomplete)
	require.Nil(t, expired[0].Excerpt)
	r.Pattern = `/Server Busy/i`
	r.Kind = "regex"
	p, err = Compile(Config{Enabled: true, Rules: []Rule{r}})
	require.NoError(t, err)
	require.Empty(t, p.Select("m").Match("final", body))
	r.Pattern = `(?<=状态：)维护`
	p, err = Compile(Config{Enabled: true, Rules: []Rule{r}})
	require.NoError(t, err)
	require.Len(t, p.Select("m").Match("final", body), 1)
	require.Equal(t, "维护", *p.Select("m").Preview("final", body)[0].Excerpt)
	r.Kind, r.Pattern = "preset_regex", `/bad/z`
	_, err = Compile(Config{Rules: []Rule{r}})
	require.Error(t, err)
}

func TestStructuredFieldRule(t *testing.T) {
	r := Rule{Name: "field", Enabled: true, Scope: "exclude", Models: []string{"other"}, Stages: []string{"final"}, Target: "answer", Kind: "field", Pattern: "items", FieldType: "array", StructuredOnly: true, Action: "cooldown"}
	p, e := Compile(Config{Enabled: true, Rules: []Rule{r}})
	if e != nil {
		t.Fatal(e)
	}
	if len(p.Select("other")) != 0 || len(p.Select("m").ForRequest(false)) != 0 {
		t.Fatal("scope widened")
	}
	rs := p.Select("m").ForRequest(true)
	for body, want := range map[string]bool{`{"choices":[{"message":{"content":"{\"items\":[]}"}}]}`: false, `{"choices":[{"message":{"content":"{\"items\":false}"}}]}`: true, `{"choices":[{"message":{"content":"{}"}}]}`: true} {
		if got := len(rs.Match("final", []byte(body))) > 0; got != want {
			t.Fatalf("got %v for %s", got, body)
		}
	}
}

func TestModelStageAndDecodedBody(t *testing.T) {
	p, err := Compile(Config{Enabled: true, Rules: []Rule{{Name: "busy", Enabled: true, Scope: "include", Models: []string{"alias"}, Stages: []string{"final"}, Target: "answer", Kind: "regex", Pattern: "服务.*维护", Action: "retry"}}})
	if err != nil {
		t.Fatal(err)
	}
	body := []byte(`{"choices":[{"message":{"content":"\u670d务维护"}}]}`)
	if len(p.Select("other")) != 0 || len(p.Select("alias").Match("upstream", body)) != 0 || len(p.Select("alias").Match("final", body)) != 1 {
		t.Fatal("scope, stage or decoding mismatch")
	}
}

func TestEmptyAnswerAllowsTool(t *testing.T) {
	r := Rule{Name: "empty", Enabled: true, Scope: "all", Stages: []string{"final"}, Kind: "empty", Target: "answer", Action: "observe"}
	p, err := Compile(Config{Enabled: true, Rules: []Rule{r}})
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Select("m").Match("final", []byte(`{"choices":[{"message":{"content":null,"tool_calls":[{"type":"function","function":{"name":"lookup","arguments":"{}"}}]}}]}`))) != 0 {
		t.Fatal("valid tool call marked as empty")
	}
	if len(p.Select("m").Match("final", []byte(`{"choices":[{"message":{"content":" "}}]}`))) != 1 {
		t.Fatal("missed empty answer")
	}
	r.Kind = "regex"
	r.Pattern = "(?<=bad)"
	p, err = Compile(Config{Enabled: true, Rules: []Rule{r}})
	require.NoError(t, err)
	require.Len(t, p.Select("m").Match("final", []byte(`{"choices":[{"message":{"content":"bad"}}]}`)), 1)
	r.Pattern = "(?<=bad"
	if _, err := Compile(Config{Rules: []Rule{r}}); err == nil {
		t.Fatal("accepted invalid regex")
	}
}
