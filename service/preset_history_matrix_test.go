package service

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/tidwall/gjson"
)

func longHistoryRequest(turns int) *dto.GeneralOpenAIRequest {
	req := &dto.GeneralOpenAIRequest{Model: "example"}
	for i := range turns {
		req.Messages = append(req.Messages,
			dto.Message{Role: "user", Content: fmt.Sprintf("第%02d轮 [remove] user", i)},
			dto.Message{Role: "assistant", Content: fmt.Sprintf("第%02d轮回复：%s末尾-%02d", i, strings.Repeat("第一行。\n第二行「引号」🌿", 42), i)},
		)
	}
	req.Messages = append(req.Messages, dto.Message{Role: "user", Content: "最新输入🌿"})
	return req
}

func TestLocalPresetLongHistoryMatrix(t *testing.T) {
	dir := os.Getenv("NEW_API_PRESET_FIXTURES")
	if dir == "" {
		t.Skip("set NEW_API_PRESET_FIXTURES to an isolated folder of trusted raw presets")
	}
	files, err := os.ReadDir(dir)
	require.NoError(t, err)
	tested := 0
	for _, f := range files {
		if !f.Type().IsRegular() || !strings.HasSuffix(f.Name(), ".json") {
			continue
		}
		tested++
		t.Run(fmt.Sprintf("sample-%d", tested), func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(dir, f.Name()))
			require.NoError(t, err)
			cfg := &dto.SillyTavernPresetConfig{Preset: raw, User: "Reader", Char: "Writer"}
			if gjson.GetBytes(raw, "extensions.SPreset").Exists() {
				cfg.ScriptRuntime = "spreset-v1"
			}
			macros := map[string]int{}
			for _, prompt := range gjson.GetBytes(raw, "prompts").Array() {
				macros[prompt.Get("identifier").String()] = strings.Count(prompt.Get("content").String(), "{{lastUserMessage}}")
			}
			const turns = 32
			for _, material := range []string{"", "DRAFT_CHECK_ONLY_41a2"} {
				t.Run(fmt.Sprintf("review-%t", material != ""), func(t *testing.T) {
					ctx := SillyTavernContext{ReviewMaterial: material}
					req := longHistoryRequest(turns)
					// The preview endpoint always receives a worldbook object,
					// including when the editor has no book configured.
					preview, err := PreviewWorldbookDraft(&dto.WorldbookConfig{}, cfg, nil, req, ctx, "test", true)
					require.NoError(t, err)
					got, err := CompileChatAdaptation(NewAdaptationProfile(cfg, nil, nil, nil), req, ctx, false)
					require.NoError(t, err)
					if r := got.Trace.ScriptResponse; r != nil && r.tavern != nil {
						defer r.tavern.Close()
					}
					h := got.Trace.History
					require.NotNil(t, h)
					t.Logf("mode=%s history=%s inputs=%d/%d replies=%d/%d placement=%s", cfg.ScriptRuntime, h.Status, h.ExactInputs, h.Inputs, h.Exact, h.Replies, got.Trace.ReviewPlacement)
					require.Equal(t, h, preview.History)
					require.Equal(t, turns, h.Exact)
					require.Equal(t, turns+1, h.ExactInputs)
					require.Equal(t, "exact", h.LatestInput)
					require.Equal(t, "completed", h.Status)
					// Author prompt references are not extra conversation turns.
					// Verify every additional occurrence against its source ID.
					references := 0
					for _, msg := range got.Trace.Messages {
						if msg.Source == "preset" && msg.Index < len(got.Request.Messages) {
							refs := strings.Count(got.Request.Messages[msg.Index].StringContent(), "最新输入🌿")
							if refs != 0 {
								require.Equal(t, macros[msg.Identifier], refs)
							}
							references += refs
						}
					}
					t.Logf("explicit preset references=%d", references)
					report, err := common.Marshal(h)
					require.NoError(t, err)
					require.Equal(t, references, int(gjson.GetBytes(report, "preset_last_user_expansions").Int()))
					for _, result := range []*dto.GeneralOpenAIRequest{preview.FinalRequest, got.Request} {
						require.NotNil(t, result)
						wire, err := common.Marshal(result)
						require.NoError(t, err)
						payload := string(wire)
						if material != "" {
							require.Equal(t, 1, strings.Count(payload, material))
						}
						require.Equal(t, 1+references, strings.Count(payload, "最新输入🌿"))
						for i := range turns {
							require.Equal(t, 1, strings.Count(payload, fmt.Sprintf("末尾-%02d", i)))
						}
					}
				})
			}
		})
	}
	require.Positive(t, tested)
}

// Optional offline bridge: the editor supplies only computed overrides. Keep
// the author's unmodified fixture out of the repository and the test output.
func TestLocalLinkedPanelRequests(t *testing.T) {
	path := os.Getenv("NEW_API_LOCAL_PANEL_FILE")
	if path == "" {
		t.Skip("run the editor's linked panel matrix with a trusted local fixture")
	}
	raw, err := os.ReadFile(path)
	require.NoError(t, err)
	var matrix []map[string]bool
	require.NoError(t, common.UnmarshalJsonStr(os.Getenv("NEW_API_LOCAL_PANEL_OVERRIDES"), &matrix))
	require.Len(t, matrix, 9)
	verifyLinkedPanelRequests(t, raw, matrix)
}

// The frontend checks syntax equivalence before supplying each edit. Keep
// the full fixture in memory and run both request paths for every variant.
func TestLocalLinkedPanelVariants(t *testing.T) {
	path := os.Getenv("NEW_API_LOCAL_PANEL_FILE")
	if path == "" {
		t.Skip("requires the isolated editor fixture")
	}
	raw, err := os.ReadFile(path)
	require.NoError(t, err)
	var variants []struct {
		Before string
		After  string
		Matrix []map[string]bool
	}
	require.NoError(t, common.UnmarshalJsonStr(os.Getenv("NEW_API_PANEL_VARIANTS"), &variants))
	require.Len(t, variants, 5)
	for i, variant := range variants {
		t.Run(fmt.Sprintf("variant_%d", i), func(t *testing.T) {
			require.Len(t, variant.Matrix, 9)
			require.NotEmpty(t, variant.Before)
			require.NotEqual(t, variant.Before, variant.After)
			require.Equal(t, 1, strings.Count(string(raw), variant.Before))
			edited := strings.Replace(string(raw), variant.Before, variant.After, 1)
			verifyLinkedPanelRequests(t, []byte(edited), variant.Matrix)
		})
	}
}

func verifyLinkedPanelRequests(t *testing.T, raw []byte, matrix []map[string]bool) {
	t.Helper()
	for i, overrides := range matrix {
		cfg := &dto.SillyTavernPresetConfig{Preset: raw, User: "Reader", Char: "Writer", EntryOverrides: overrides}
		for _, material := range []string{"", "DRAFT_CHECK_ONLY_41a2"} {
			ctx := SillyTavernContext{ReviewMaterial: material}
			req := longHistoryRequest(2)
			preview, err := PreviewWorldbookDraft(&dto.WorldbookConfig{}, cfg, nil, req, ctx, "test", true)
			require.NoError(t, err)
			got, err := CompileChatAdaptation(NewAdaptationProfile(cfg, nil, nil, nil), req, ctx, false)
			require.NoError(t, err)
			require.NotNil(t, got.Trace.History)
			require.Equal(t, 1, got.Trace.History.PresetLastUserExpansions)
			require.Equal(t, 3, got.Trace.History.ExactInputs)
			require.Equal(t, 2, got.Trace.History.Exact)
			require.Equal(t, got.Trace.History, preview.History)
			for _, wire := range []*dto.GeneralOpenAIRequest{preview.FinalRequest, got.Request} {
				require.NotNil(t, wire)
				var messages strings.Builder
				for _, m := range wire.Messages {
					messages.WriteString(m.StringContent())
				}
				text := messages.String()
				mode := []string{"natural", "full", "strict", "strict", "strict", "full", "full", "full", "full"}[i]
				for _, value := range []string{"natural", "full", "strict"} {
					require.Equal(t, value == mode, strings.Contains(text, `<user_boundary mode="`+value+`"`), "action %d, boundary %s", i, value)
				}
				require.Equal(t, i == 4, strings.Contains(text, "# 強力防搶話"), "action %d, strong", i)
				for _, length := range []string{"500 到 900", "1000 到 1600", "1800字以上"} {
					want := "1800字以上"
					if i == 2 {
						want = "1000 到 1600"
					} else if i == 3 || i == 4 {
						want = "500 到 900"
					}
					require.Equal(t, length == want, strings.Contains(text, length), "action %d, length %s", i, length)
				}
				for marker, enabled := range map[string]bool{"STORY_ACTION_CHOICES": i != 5, "<npc_inner_monologue>": i != 6, "<parallel_world_setting>": i == 7, "## 懸念鉤子模式": i != 8} {
					require.Equal(t, enabled, strings.Contains(text, marker), "action %d, marker %s", i, marker)
				}
				// This fixture references lastUserMessage once in its closing
				// instruction, separate from the original user turn.
				require.Equal(t, 2, strings.Count(text, "最新输入🌿"))
				userTurns, macroRefs := 0, 0
				for _, msg := range got.Trace.Messages {
					if msg.Index >= len(wire.Messages) {
						continue
					}
					m := wire.Messages[msg.Index]
					if m.Role == "user" && m.StringContent() == "最新输入🌿" {
						userTurns++
					}
					if msg.Source == "preset" && msg.Identifier == "881044e5-cbef-43c7-ad19-c6e7f6d150b4" {
						macroRefs += strings.Count(m.StringContent(), "最新输入🌿")
					}
				}
				require.Equal(t, 1, userTurns)
				require.Equal(t, 1, macroRefs)
				if material != "" {
					require.Equal(t, 1, strings.Count(text, material))
				}
			}
		}
	}
}

func TestLocalQuickPanelRequests(t *testing.T) {
	path := os.Getenv("NEW_API_LOCAL_PANEL_FILE")
	if path == "" {
		t.Skip("run the editor shortcut matrix with a trusted local fixture")
	}
	raw, err := os.ReadFile(path)
	require.NoError(t, err)
	var matrix []map[string]bool
	require.NoError(t, common.UnmarshalJsonStr(os.Getenv("NEW_API_LOCAL_PANEL_OVERRIDES"), &matrix))
	require.Len(t, matrix, 14)
	// Mark the actual setvar values, not their declarations: a definition
	// that never reaches the outgoing request must not count as a pass.
	var body map[string]any
	require.NoError(t, common.Unmarshal(raw, &body))
	all := map[string]bool{}
	for i, overrides := range matrix {
		require.Len(t, overrides, 1)
		for id, enabled := range overrides {
			require.True(t, enabled)
			require.NotContains(t, all, id)
			all[id] = true
			found := 0
			for _, entry := range body["prompts"].([]any) {
				p := entry.(map[string]any)
				if p["identifier"] != id {
					continue
				}
				source := p["content"].(string)
				require.True(t, strings.HasPrefix(source, "{{setvar::"))
				head, tail, ok := strings.Cut(strings.TrimPrefix(source, "{{setvar::"), "::")
				require.True(t, ok)
				p["content"] = fmt.Sprintf("{{setvar::%s::QUICK_%02d_CHECK\n%s", head, i, tail)
				found++
			}
			require.Equal(t, 1, found)
		}
	}
	marked, err := common.Marshal(body)
	require.NoError(t, err)
	for _, material := range []string{"", "DRAFT_CHECK_ONLY_41a2"} {
		// Distinct four-bit patterns distinguish all fourteen targets, plus
		// all-on/all-off to catch overrides ignored in either direction.
		for bit := range 6 {
			for i, overrides := range matrix {
				for id := range overrides {
					all[id] = bit == 5 || (bit < 4 && (i+1)&(1<<bit) != 0)
				}
			}
			cfg := &dto.SillyTavernPresetConfig{Preset: marked, ScriptRuntime: "spreset-v1", User: "Reader", Char: "Writer", EntryOverrides: all}
			ctx := SillyTavernContext{ReviewMaterial: material}
			req := longHistoryRequest(2)
			preview, err := PreviewWorldbookDraft(&dto.WorldbookConfig{}, cfg, nil, req, ctx, "test", true)
			require.NoError(t, err)
			got, err := CompileChatAdaptation(NewAdaptationProfile(cfg, nil, nil, nil), req, ctx, false)
			require.NoError(t, err)
			require.Equal(t, got.Trace.History, preview.History)
			for _, wire := range []*dto.GeneralOpenAIRequest{preview.FinalRequest, got.Request} {
				require.NotNil(t, wire)
				data, err := common.Marshal(wire)
				require.NoError(t, err)
				text := string(data)
				require.Contains(t, text, "最新输入🌿")
				if material != "" {
					require.Equal(t, 1, strings.Count(text, material))
				}
				for i, overrides := range matrix {
					for id := range overrides {
						require.Equal(t, all[id], strings.Contains(text, fmt.Sprintf("QUICK_%02d_CHECK", i)), "shortcut %d, review %t, mask %d", i, material != "", bit)
					}
				}
			}
		}
	}
}

func TestLocalCategoryPanelRequests(t *testing.T) {
	path := os.Getenv("NEW_API_LOCAL_PANEL_FILE")
	if path == "" {
		t.Skip("requires a trusted local category sample and the editor's overrides")
	}
	raw, err := os.ReadFile(path)
	require.NoError(t, err)
	var choice map[string]bool
	require.NoError(t, common.UnmarshalJsonStr(os.Getenv("NEW_API_LOCAL_PANEL_OVERRIDES"), &choice))
	var body map[string]any
	require.NoError(t, common.Unmarshal(raw, &body))
	// Inject into actual macro values to distinguish entry activation from
	// the use of that value in an outgoing message or tool description.
	markers := []struct {
		name, prefix, tag string
		before            bool
	}{
		{"🐢丨慢速·细写", "{{setvar::pace_check::", "SLOW", true},
		{"🚀丨快速·赶路", "{{setvar::pace_check::", "FAST", false},
		{"🕑丨第三人称", "{{setvar::pov_target::", "THIRD", true},
		{"🕐丨第一人称", "{{setvar::pov_target::", "FIRST", false},
		{"🕒丨双视角(可与其他视角一起打开)", "{{addvar::pov_target::", "BOTH", false},
		{"😉丨User全是话", "{{setvar::speech::", "DIALOG", false},
		{"♻️丨防打断", "{{setvar::hook::", "HOOK", false},
		{"🎼丨音乐播放器@小夜", "{{setvar::Audio::", "MUSIC", false},
	}
	for _, marker := range markers {
		found := 0
		for _, row := range body["prompts"].([]any) {
			entry := row.(map[string]any)
			if entry["name"] != marker.name {
				continue
			}
			text := entry["content"].(string)
			require.True(t, strings.Contains(text, marker.prefix), marker.tag)
			entry["content"] = strings.Replace(text, marker.prefix, marker.prefix+"CLUSTER_"+marker.tag+"_CHECK ", 1)
			found++
		}
		require.Positive(t, found)
	}
	updated, err := common.Marshal(body)
	require.NoError(t, err)
	for state, overrides := range []map[string]bool{nil, choice} {
		for _, material := range []string{"", "DRAFT_CHECK_ONLY_41a2"} {
			cfg := &dto.SillyTavernPresetConfig{Preset: updated, ScriptRuntime: "spreset-v1", User: "Reader", Char: "Writer", EntryOverrides: overrides}
			req := longHistoryRequest(2)
			ctx := SillyTavernContext{ReviewMaterial: material}
			preview, err := PreviewWorldbookDraft(&dto.WorldbookConfig{}, cfg, nil, req, ctx, "test", true)
			require.NoError(t, err)
			got, err := CompileChatAdaptation(NewAdaptationProfile(cfg, nil, nil, nil), req, ctx, false)
			require.NoError(t, err)
			require.Equal(t, got.Trace.History, preview.History)
			for _, wire := range []*dto.GeneralOpenAIRequest{preview.FinalRequest, got.Request} {
				data, err := common.Marshal(wire)
				require.NoError(t, err)
				payload := string(data)
				if material != "" {
					require.Equal(t, 1, strings.Count(payload, material))
				}
				require.True(t, strings.Contains(payload, "最新输入🌿"))
				for _, marker := range markers {
					assert.Equal(t, marker.before == (state == 0), strings.Contains(payload, "CLUSTER_"+marker.tag+"_CHECK"), "marker %s state %d review %t", marker.tag, state, material != "")
				}
			}
		}
	}
}

func TestLocalChoicePanelRequests(t *testing.T) {
	path := os.Getenv("NEW_API_LOCAL_PANEL_FILE")
	if path == "" || os.Getenv("NEW_API_LOCAL_TEXT_EDITS") == "" {
		t.Skip("run with the trusted local choice fixtures")
	}
	raw, err := os.ReadFile(path)
	require.NoError(t, err)
	var body map[string]any
	var edits []struct{ ID, Content string }
	var options []map[string]bool
	require.NoError(t, common.Unmarshal(raw, &body))
	require.NoError(t, common.UnmarshalJsonStr(os.Getenv("NEW_API_LOCAL_TEXT_EDITS"), &edits))
	require.NoError(t, common.UnmarshalJsonStr(os.Getenv("NEW_API_LOCAL_PANEL_OVERRIDES"), &options))
	require.Len(t, edits, 12)
	require.Len(t, options, 2)
	for i, edit := range edits {
		require.Contains(t, edit.Content, fmt.Sprintf("PANEL_CUSTOM_%d_CHECK", i))
		found := 0
		for _, row := range body["prompts"].([]any) {
			p := row.(map[string]any)
			if p["identifier"] == edit.ID {
				p["content"] = edit.Content
				found++
			}
		}
		require.Equal(t, 1, found)
	}
	updated, err := common.Marshal(body)
	require.NoError(t, err)
	for state, overrides := range options {
		for _, material := range []string{"", "DRAFT_CHECK_ONLY_41a2"} {
			cfg := &dto.SillyTavernPresetConfig{Preset: updated, ScriptRuntime: "spreset-v1", User: "Reader", Char: "Writer", EntryOverrides: overrides}
			ctx := SillyTavernContext{ReviewMaterial: material}
			req := longHistoryRequest(2)
			preview, err := PreviewWorldbookDraft(&dto.WorldbookConfig{}, cfg, nil, req, ctx, "test", true)
			require.NoError(t, err)
			got, err := CompileChatAdaptation(NewAdaptationProfile(cfg, nil, nil, nil), req, ctx, false)
			require.NoError(t, err)
			for _, wire := range []*dto.GeneralOpenAIRequest{preview.FinalRequest, got.Request} {
				require.NotNil(t, wire)
				data, err := common.Marshal(wire)
				require.NoError(t, err)
				text := string(data)
				assert.True(t, strings.Contains(text, "最新输入🌿"))
				if material != "" {
					assert.Equal(t, 1, strings.Count(text, material))
				}
				for i := range edits {
					assert.Equal(t, state == 0 || i >= 8, strings.Contains(text, fmt.Sprintf("PANEL_CUSTOM_%d_CHECK", i)), "slot %d, state %d, review %t", i, state, material != "")
				}
			}
		}
	}
}

func TestLocalTextPanelRequests(t *testing.T) {
	path := os.Getenv("NEW_API_LOCAL_PANEL_FILE")
	if os.Getenv("NEW_API_LOCAL_TEXT_EDITS") == "" || path == "" {
		t.Skip("run the editor text controls matrix with a trusted local fixture")
	}
	raw, err := os.ReadFile(path)
	require.NoError(t, err)
	var body map[string]any
	var edits map[string]string
	require.NoError(t, common.Unmarshal(raw, &body))
	require.NoError(t, common.UnmarshalJsonStr(os.Getenv("NEW_API_LOCAL_TEXT_EDITS"), &edits))
	require.Len(t, edits, 4)
	for _, prompt := range body["prompts"].([]any) {
		p := prompt.(map[string]any)
		id := p["identifier"].(string)
		if value, ok := edits[id]; ok {
			p["content"] = value
			delete(edits, id)
		}
	}
	require.Empty(t, edits)
	updated, err := common.Marshal(body)
	require.NoError(t, err)
	for _, runtime := range []string{"", "spreset-v1"} {
		for _, material := range []string{"", "DRAFT_CHECK_ONLY_41a2"} {
			t.Run(fmt.Sprintf("%s-review-%t", runtime, material != ""), func(t *testing.T) {
				cfg := &dto.SillyTavernPresetConfig{Preset: updated, ScriptRuntime: runtime, User: "Reader", Char: "Writer"}
				ctx := SillyTavernContext{ReviewMaterial: material}
				req := longHistoryRequest(2)
				preview, err := PreviewWorldbookDraft(&dto.WorldbookConfig{}, cfg, nil, req, ctx, "test", true)
				require.NoError(t, err)
				got, err := CompileChatAdaptation(NewAdaptationProfile(cfg, nil, nil, nil), req, ctx, false)
				require.NoError(t, err)
				if r := got.Trace.ScriptResponse; r != nil && r.tavern != nil {
					defer r.tavern.Close()
				}
				require.Equal(t, got.Trace.History, preview.History)
				for _, wire := range []*dto.GeneralOpenAIRequest{preview.FinalRequest, got.Request} {
					require.NotNil(t, wire)
					data, err := common.Marshal(wire)
					require.NoError(t, err)
					for _, term := range []string{"PANEL_PLOT_753", "PANEL_PERSON_672", "PANEL_LANGUAGE_551", "不少于2345字", "- PANEL_LIST_A", "- PANEL_LIST_B"} {
						require.True(t, strings.Contains(string(data), term), "missing %s", term)
					}
					require.False(t, strings.Contains(string(data), "不少于1000字"))
					require.Equal(t, 1, strings.Count(string(data), "最新输入🌿"))
					if material != "" {
						require.Equal(t, 1, strings.Count(string(data), material))
					}
				}
			})
		}
	}
}

func TestHistorySeparatesMacroExpansionsFromChatTurns(t *testing.T) {
	cfg := &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"a","role":"system","content":"{{lastUserMessage}} / {{lastusermessage}}"},{"identifier":"b","content":"{{lastUserMessage}}"},{"identifier":"chatHistory","marker":true}],"prompt_order":[{"order":[{"identifier":"a","enabled":true},{"identifier":"b","enabled":false},{"identifier":"chatHistory","enabled":true}]}]}`)}
	for _, test := range []struct {
		manual map[string]string
		want   int
	}{
		{nil, 2}, {map[string]string{"lastUserMessage": "manual"}, 1},
	} {
		cfg.MacroValues = test.manual
		req := &dto.GeneralOpenAIRequest{Model: "example", Messages: []dto.Message{{Role: "user", Content: "sensitive-text-not-in-diagnostics"}}}
		got, err := CompileChatAdaptation(NewAdaptationProfile(cfg, nil, nil, nil), req, SillyTavernContext{}, false)
		require.NoError(t, err)
		require.Equal(t, 1, got.Trace.History.ExactInputs)
		require.Equal(t, "completed", got.Trace.History.Status)
		raw, err := common.Marshal(BuildAdaptationDiagnostic(&got.Trace))
		require.NoError(t, err)
		require.NotContains(t, string(raw), "sensitive-text-not-in-diagnostics")
		require.Equal(t, test.want, int(gjson.GetBytes(raw, `stages.#(stage=="history").details.preset_last_user_expansions`).Int()))
	}
}

func TestLongHistoryWithReviewAndSendRule(t *testing.T) {
	const turns = 32
	req := longHistoryRequest(turns)
	const draft = "本轮送审稿 [remove] {{user}}"
	rules := &dto.ResponseTextFilter{Mode: "rules", EnableSend: true, Rules: []dto.TextRegexRule{{ID: "clean", Stage: "send", Action: "replace", Pattern: `/\[remove\]/g`}}}
	for name, cfg := range map[string]*dto.SillyTavernPresetConfig{
		"plain":   {Preset: []byte(`{"prompts":[{"identifier":"chatHistory","marker":true}],"prompt_order":[{"order":[{"identifier":"chatHistory","enabled":true}]}]}`)},
		"spreset": scriptPresetConfig(t, map[string]any{"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request})=>request`}}),
		"tavern":  tavernRuntimeConfig(t, []any{map[string]any{"type": "script", "id": "observe", "enabled": true, "content": `eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY,()=>{})`}}, nil),
	} {
		t.Run(name, func(t *testing.T) {
			got, err := CompileChatAdaptation(NewAdaptationProfile(cfg, nil, rules, rules), req, SillyTavernContext{ReviewMaterial: draft}, false)
			require.NoError(t, err)
			if r := got.Trace.ScriptResponse; r != nil && r.tavern != nil {
				defer r.tavern.Close()
			}
			h := got.Trace.History
			require.NotNil(t, h)
			require.Equal(t, turns, h.Exact)
			require.Equal(t, turns+1, h.ExactInputs)
			require.Equal(t, "exact", h.LatestInput)
			require.Equal(t, "completed", h.Status)
			raw, err := common.Marshal(got.Request.Messages)
			require.NoError(t, err)
			require.Equal(t, 1, strings.Count(string(raw), draft))
			require.Equal(t, 1, strings.Count(string(raw), "[remove]"))
			for i := range turns {
				require.Equal(t, 1, strings.Count(string(raw), fmt.Sprintf("末尾-%02d", i)))
			}
			require.Contains(t, req.Messages[0].Content, "[remove]")
		})
	}
}
