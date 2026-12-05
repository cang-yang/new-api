package contentpolicy

import "testing"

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
	if _, err := Compile(Config{Rules: []Rule{r}}); err == nil {
		t.Fatal("accepted invalid regex")
	}
}
