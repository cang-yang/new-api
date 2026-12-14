package service

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestWorldbookMatchingAndIsolation(t *testing.T) {
	entry := dto.WorldbookEntry{ID: "one", Enabled: true, Content: "Moon lore", Keys: []string{"moon"}, SecondaryKeys: []string{"silver"}, SecondaryLogic: "all", WholeWords: true}
	config := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "book", Enabled: true, Entries: []dto.WorldbookEntry{entry}}}}
	request := &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "system", Content: "hidden silver moon"}, {Role: "user", Content: "moonlight silver"}}}
	preview, err := MatchWorldbook(config, request)
	require.NoError(t, err)
	assert.Empty(t, preview.Text, "system and partial words must not match")
	request.Messages[1].Content = "SILVER moon"
	preview, err = MatchWorldbook(config, request)
	require.NoError(t, err)
	assert.Equal(t, "Moon lore", preview.Text)
	compiled, _, err := CompileWorldbook(config, nil, request, SillyTavernContext{})
	require.NoError(t, err)
	require.Len(t, compiled.Messages, 3)
	assert.Equal(t, "Moon lore", compiled.Messages[1].Content)
	compiled.Messages[0].Content = "changed"
	assert.Equal(t, "hidden silver moon", request.Messages[0].Content, "input request mutated")
	second, _, _ := CompileWorldbook(config, nil, request, SillyTavernContext{})
	assert.Len(t, second.Messages, 3, "retry accumulated injection")
}

func TestWorldbookExplicitMissingPositionPolicies(t *testing.T) {
	for _, mode := range []string{"before_definition", "after_definition", "before_last_user", "at_depth"} {
		for _, policy := range []string{"skip", "fail", "system_prelude"} {
			t.Run(mode+"/"+policy, func(t *testing.T) {
				book := &dto.WorldbookConfig{SemanticsVersion: 2, Enabled: true, Recursive: true,
					InjectionMode: mode, InjectionDepth: 20, PlacementFallback: policy,
					Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{
						{ID: "missing", Enabled: true, Constant: true, Content: "trigger-related"},
						{ID: "related", Enabled: true, Keys: []string{"trigger-related"}, Content: "should-not-appear", InjectionMode: "system_prelude"},
					}}},
				}
				request := &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "assistant", Content: "history"}}}
				result, trace, err := CompileWorldbook(book, nil, request, SillyTavernContext{})
				if policy == "fail" {
					require.ErrorContains(t, err, "insertion position is unavailable")
					return
				}
				require.NoError(t, err)
				require.NotNil(t, trace.Worldbook)
				if policy == "skip" {
					require.Equal(t, request.Messages, result.Messages)
					require.Empty(t, trace.Worldbook.Text)
					require.Equal(t, "position_unavailable", trace.Worldbook.Entries[0].Reason)
					require.False(t, trace.Worldbook.Entries[1].Triggered, "skipped lore must not trigger associated entries")
					book.Books[0].Required = true
					_, _, err = CompileWorldbook(book, nil, request, SillyTavernContext{})
					require.ErrorContains(t, err, "required worldbook insertion position")
				} else {
					require.Contains(t, result.Messages[0].Content, "trigger-related")
					require.True(t, trace.Worldbook.Entries[0].Placement.Fallback)
					require.Equal(t, "system_prelude", trace.Worldbook.Entries[0].Placement.Mode)
				}
			})
		}
	}
}

func TestWorldbookAbsentWithPresetMarkersPreservesChat(t *testing.T) {
	preset := &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"worldInfoBefore","marker":true},{"identifier":"chatHistory","marker":true},{"identifier":"worldInfoAfter","marker":true}],"prompt_order":[{"order":[{"identifier":"worldInfoBefore","enabled":true},{"identifier":"chatHistory","enabled":true},{"identifier":"worldInfoAfter","enabled":true}]}]}`)}
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	compiled, trace, err := CompileWorldbook(nil, preset, request, SillyTavernContext{})
	require.NoError(t, err)
	assert.Equal(t, request.Messages, compiled.Messages)
	assert.Nil(t, trace.Worldbook)
}

func TestWorldbookFormatFailureRollsBackWholeStageWhenSkipped(t *testing.T) {
	raw, err := common.Marshal(map[string]any{
		"wi_format": strings.Repeat("{0}", 1024),
		"prompts": []map[string]any{
			{"identifier": "worldInfoBefore", "marker": true},
			{"identifier": "chatHistory", "marker": true},
		},
		"prompt_order": []map[string]any{{"order": []map[string]any{
			{"identifier": "worldInfoBefore", "enabled": true},
			{"identifier": "chatHistory", "enabled": true},
		}}},
	})
	require.NoError(t, err)
	preset := &dto.SillyTavernPresetConfig{Preset: raw, FailurePolicy: &dto.SillyTavernFailurePolicy{Worldbook: "skip"}}
	book := &dto.WorldbookConfig{SemanticsVersion: 2, Enabled: true, MaxChars: 20000, Books: []dto.Worldbook{{
		ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{
			ID: "e", Enabled: true, Constant: true, Content: strings.Repeat("x", 10000),
		}},
	}}}
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	compiled, trace, err := CompileWorldbook(book, preset, request, SillyTavernContext{})
	require.NoError(t, err)
	assert.Equal(t, request.Messages, compiled.Messages)
	assert.Contains(t, trace.Warnings, "worldbook skipped by the configured failure policy")
	preset.FailurePolicy.Worldbook = "fail"
	_, _, err = CompileWorldbook(book, preset, request, SillyTavernContext{})
	require.ErrorContains(t, err, "worldbook format exceeded its limit")
}

func TestWorldbookPositionsFollowKnownMessageTransforms(t *testing.T) {
	for _, mode := range []string{"merge", "semi_strict", "strict", "single_user"} {
		t.Run(mode, func(t *testing.T) {
			preset := &dto.SillyTavernPresetConfig{PostProcessing: mode, Preset: []byte(`{"squash_system_messages":true,"prompts":[{"identifier":"main","role":"system","content":"instructions"},{"identifier":"worldInfoBefore","marker":true},{"identifier":"chatHistory","marker":true}],"prompt_order":[{"order":[{"identifier":"main","enabled":true},{"identifier":"worldInfoBefore","enabled":true},{"identifier":"chatHistory","enabled":true}]}]}`)}
			book := &dto.WorldbookConfig{SemanticsVersion: 2, Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{
				{ID: "a", Enabled: true, Constant: true, Content: "LORE_A"},
				{ID: "b", Enabled: true, Constant: true, Content: "LORE_B", InjectionMode: "before_last_user"},
			}}}}
			request := &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "assistant", Content: "history"}, {Role: "user", Content: "question"}}}
			compiled, trace, err := CompileWorldbook(book, preset, request, SillyTavernContext{})
			require.NoError(t, err)
			require.Equal(t, "final_request", trace.Worldbook.PlacementPhase)
			for _, entry := range trace.Worldbook.Entries {
				require.NotNil(t, entry.Placement)
				require.Less(t, entry.Placement.Index, len(compiled.Messages))
				message := compiled.Messages[entry.Placement.Index]
				require.Contains(t, message.Content, "LORE_"+strings.ToUpper(entry.ID))
				require.Equal(t, message.Role, entry.Placement.Role)
			}
		})
	}
}

func TestWorldbookRequiredBudgetAndFailurePolicy(t *testing.T) {
	book := &dto.WorldbookConfig{SemanticsVersion: 2, Enabled: true, MaxChars: 256, Books: []dto.Worldbook{
		{ID: "optional", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "a", Enabled: true, Constant: true, Priority: 100, Content: strings.Repeat("a", 200)}}},
		{ID: "required", Enabled: true, Required: true, Entries: []dto.WorldbookEntry{{ID: "b", Enabled: true, Constant: true, Content: strings.Repeat("b", 100)}}},
	}}
	request := &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	preview, err := MatchWorldbook(book, request)
	require.NoError(t, err)
	require.Equal(t, strings.Repeat("b", 100), preview.Text)
	require.Equal(t, "budget", preview.Entries[0].Reason)
	book.Books[1].Entries[0].Content = strings.Repeat("b", 257)
	preset := &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"chatHistory","marker":true}],"prompt_order":[{"order":[{"identifier":"chatHistory","enabled":true}]}]}`), FailurePolicy: &dto.SillyTavernFailurePolicy{Worldbook: "skip"}}
	_, _, err = CompileWorldbook(book, preset, request, SillyTavernContext{})
	require.ErrorContains(t, err, "required worldbook content exceeds")
	book.Books[1].Entries[0].Constant = false
	book.Books[1].Entries[0].Keys = []string{"not-matched"}
	_, _, err = CompileWorldbook(book, preset, request, SillyTavernContext{})
	require.NoError(t, err, "required does not force an unmatched entry to trigger")
	raw, err := common.Marshal(book.Books[1])
	require.NoError(t, err)
	imported, err := ImportWorldbook("required", raw)
	require.NoError(t, err)
	require.True(t, imported.Required)
	require.Empty(t, imported.Warnings)
}

func TestWorldbookBudgetRecursionAndImport(t *testing.T) {
	config := &dto.WorldbookConfig{Enabled: true, MaxChars: 256, Recursive: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{
		{ID: "a", Enabled: true, Constant: true, Content: "silver", Priority: 9},
		{ID: "b", Enabled: true, Keys: []string{"silver"}, Content: "moon"},
		{ID: "c", Enabled: true, Keys: []string{"moon"}, Content: "stars"},
		{ID: "d", Enabled: true, Keys: []string{"stars"}, Content: "too far"},
		{ID: "e", Enabled: true, Constant: true, Content: strings.Repeat("界", 251)},
		{ID: "f", Enabled: true, Constant: true, Content: "silver"},
	}}}}
	result, err := MatchWorldbook(config, &dto.GeneralOpenAIRequest{})
	require.NoError(t, err)
	assert.Equal(t, "moon\n\nstars\n\nsilver", result.Text)
	assert.Equal(t, "no_match", result.Entries[3].Reason)
	assert.Equal(t, "budget", result.Entries[4].Reason)
	assert.Equal(t, "duplicate", result.Entries[5].Reason)
	book, err := ImportWorldbook("Lore", []byte(`{"entries":{"0":{"uid":0,"key":["moon"],"keysecondary":["night"],"selective":true,"selectiveLogic":1,"content":"lore","probability":50,"position":4}}}`))
	require.NoError(t, err)
	require.Len(t, book.Entries, 1)
	assert.Empty(t, book.Entries[0].Issues)
	assertWorldbookNormalizedField(t, book.Entries[0], "probability")
	assert.Equal(t, dto.WorldbookInjectionAtDepth, book.Entries[0].InjectionMode)
	assert.Equal(t, "not_all", book.Entries[0].SecondaryLogic)
	assert.NotEmpty(t, book.Entries[0].Source)
	config.Books[0].Entries = []dto.WorldbookEntry{{ID: "unicode", Enabled: true, Constant: true, Content: strings.Repeat("界", 256)}}
	result, err = MatchWorldbook(config, &dto.GeneralOpenAIRequest{})
	require.NoError(t, err)
	assert.Equal(t, strings.Repeat("界", 256), result.Text, "budget counts Unicode characters")
}

func TestWorldbookV2BudgetUsesPhysicalAnchorsAndExpandedText(t *testing.T) {
	preset := &dto.SillyTavernPresetConfig{User: "阳", Preset: json.RawMessage(`{"wi_format":"<lore>{0}</lore>","prompts":[{"identifier":"worldInfoBefore","marker":true},{"identifier":"chatHistory","marker":true}],"prompt_order":[{"order":[{"identifier":"worldInfoBefore","enabled":true},{"identifier":"chatHistory","enabled":true}]}]}`)}
	config := &dto.WorldbookConfig{SemanticsVersion: 2, Enabled: true, MaxChars: 256, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{
		{ID: "first", Enabled: true, Constant: true, Priority: 2, Content: strings.Repeat("界", 254), InjectionMode: "system_prelude"},
		{ID: "second", Enabled: true, Constant: true, Content: "{{user}}", InjectionMode: "at_depth", InjectionDepth: 1},
	}}}}
	request := &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	_, trace, err := CompileWorldbook(config, preset, request, SillyTavernContext{})
	require.NoError(t, err)
	require.Equal(t, "budget", trace.Worldbook.Entries[1].Reason, "two modes resolving to one boundary must count their separator")
	config.Books[0].Entries = []dto.WorldbookEntry{{ID: "marker", Enabled: true, Constant: true, Content: "{{user}}", InjectionMode: "before_definition"}}
	compiled, trace, err := CompileWorldbook(config, preset, request, SillyTavernContext{})
	require.NoError(t, err)
	require.True(t, trace.Worldbook.Entries[0].Inserted)
	require.Equal(t, "<lore>阳</lore>", compiled.Messages[trace.Worldbook.Entries[0].Placement.Index].Content)
}

func TestWorldbookV2KeepsIdenticalContentFromDifferentEntries(t *testing.T) {
	config := &dto.WorldbookConfig{SemanticsVersion: 2, Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{
		{ID: "one", Enabled: true, Constant: true, Content: "same"},
		{ID: "two", Enabled: true, Constant: true, Content: "same"},
	}}}}
	compiled, trace, err := CompileWorldbook(config, nil, &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: "hi"}}}, SillyTavernContext{})
	require.NoError(t, err)
	require.Equal(t, "same\n\nsame", compiled.Messages[0].Content)
	for _, entry := range trace.Worldbook.Entries {
		require.True(t, entry.Eligible && entry.Triggered && entry.Selected && entry.Inserted)
	}
}

func TestWorldbookV2DepthIgnoresPresetMessagesAndPreservesToolBlocks(t *testing.T) {
	preset := &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"chatHistory","marker":true},{"identifier":"tail","role":"user","content":"preset tail"}],"prompt_order":[{"order":[{"identifier":"chatHistory","enabled":true},{"identifier":"tail","enabled":true}]}]}`)}
	for _, legacy := range []bool{false, true} {
		for _, depth := range []int{0, 1, 2} {
			t.Run(fmt.Sprintf("legacy=%v/depth=%d", legacy, depth), func(t *testing.T) {
				messages := []dto.Message{
					{Role: "user", Content: "hello"},
					{Role: "assistant", ToolCalls: []byte(`[{"id":"call","type":"function","function":{"name":"lookup","arguments":"{}"}}]`)},
					{Role: "tool", ToolCallId: "call", Content: "result"},
				}
				if legacy {
					messages[1].ToolCalls = nil
					messages[1].FunctionCall = []byte(`{"name":"lookup","arguments":"{}"}`)
					messages[2].Role = "function"
				}
				config := &dto.WorldbookConfig{SemanticsVersion: 2, Enabled: true, InjectionMode: "at_depth", InjectionDepth: depth, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "e", Enabled: true, Constant: true, Content: "lore"}}}}}
				compiled, trace, err := CompileWorldbook(config, preset, &dto.GeneralOpenAIRequest{Messages: messages}, SillyTavernContext{})
				require.NoError(t, err)
				position := 1
				if depth == 0 {
					position = 3
				}
				require.Equal(t, "lore", compiled.Messages[position].Content)
				require.Equal(t, position, trace.Worldbook.Entries[0].Placement.Index)
				require.Equal(t, "preset tail", compiled.Messages[len(compiled.Messages)-1].Content)
				toolIndex := slices.IndexFunc(compiled.Messages, func(message dto.Message) bool { return message.Role == "tool" || message.Role == "function" })
				require.Equal(t, "assistant", compiled.Messages[toolIndex-1].Role)
			})
		}
	}
}

func TestWorldbookMatchingPreviewHasRevisionWithoutActiveBook(t *testing.T) {
	req := &dto.GeneralOpenAIRequest{Model: "example", Messages: []dto.Message{{Role: "user", Content: "question"}}}
	for _, cfg := range []*dto.SillyTavernPresetConfig{nil, {Models: []string{"another"}, ScriptRuntime: "spreset-v1"}} {
		result, err := PreviewWorldbookDraft(&dto.WorldbookConfig{}, cfg, nil, req, SillyTavernContext{}, "revision-a", false)
		require.NoError(t, err)
		require.Equal(t, "revision-a", result.DraftRevision)
		require.Equal(t, "before_scripts", result.Phase)
		require.NotNil(t, result.Entries)
		require.NotNil(t, result.Warnings)
		require.Nil(t, result.FinalRequest)
		require.Empty(t, result.Warnings)
		require.Equal(t, cfg != nil, result.PresetModelMismatch)
	}
}

func TestWorldbookMatchOnlyIgnoresScriptOnlyBindings(t *testing.T) {
	req := &dto.GeneralOpenAIRequest{Model: "example", Messages: []dto.Message{{Role: "user", Content: "question"}}}
	book := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "book", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "item", Enabled: true, Constant: true, Content: "lore"}}}}}
	for _, mode := range []string{"companion", "client"} {
		t.Run(mode, func(t *testing.T) {
			cfg := scriptPresetConfig(t, map[string]any{"FinalRequestProcessing": map[string]any{"enabled": true, "script": `()=>{throw Error("never run in match mode")}`}})
			if mode == "companion" {
				cfg.CompanionScripts = map[string]string{"missing": "stale"}
			} else {
				cfg.DeliveryMode = "client"
				cfg.ReplyAdapter = &dto.ReplyAdapter{Version: 2, Containers: []dto.ReplyContainer{{Name: "reply", ArgumentPointer: new("/answer"), OutputKind: "text"}}}
			}
			before, err := common.Marshal(cfg)
			require.NoError(t, err)
			preview, err := PreviewWorldbookDraft(book, cfg, nil, req, SillyTavernContext{}, "v", false)
			require.NoError(t, err)
			require.Equal(t, "lore", preview.Text)
			require.Equal(t, "before_scripts", preview.Phase)
			require.Nil(t, preview.FinalRequest)
			require.NotEmpty(t, preview.Warnings)
			after, err := common.Marshal(cfg)
			require.NoError(t, err)
			require.Equal(t, string(before), string(after))
			_, err = PreviewWorldbookDraft(book, cfg, nil, req, SillyTavernContext{}, "v", true)
			require.Error(t, err, "a match-only preview must not relax the final request checks")
		})
	}
}

func TestWorldbookPreviewSendEvidence(t *testing.T) {
	cfg := &dto.ResponseTextFilter{Mode: "rules", EnableSend: true, Rules: []dto.TextRegexRule{
		{ID: "delete", Name: "Remove marker", Stage: "send", Action: "replace", Pattern: "/MARK/g"},
		{ID: "same", Stage: "send", Action: "replace", Pattern: "/keep/", Replacement: "$0"},
		{ID: "miss", Stage: "send", Action: "replace", Pattern: "/MARK/"},
		{ID: "role", Stage: "send", Action: "replace", Pattern: "/keep/", Roles: []string{"assistant"}},
		{ID: "depth", Stage: "send", Action: "replace", Pattern: "/keep/", MinDepth: new(1)},
		{ID: "off", Stage: "send", Action: "replace", Disabled: true},
		{ID: "recv", Stage: "receive", Action: "replace", Pattern: "/keep/"},
	}}
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "MARK-MARK-keep"}}}
	preset := scriptPresetConfig(t, map[string]any{"FinalRequestProcessing": map[string]any{
		"enabled": true, "script": `({request})=>{request.messages.at(-1).content+="MARK";return request}`,
	}})
	book := &dto.WorldbookConfig{Enabled: true, SemanticsVersion: 2, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "e", Enabled: true, Constant: true, Content: "MARK from book"}}}}}
	for _, final := range []bool{false, true} {
		preview, err := PreviewWorldbookDraft(book, preset, cfg, request, SillyTavernContext{TraceText: "MARK"}, "check", final)
		require.NoError(t, err)
		r := preview.SendRules
		require.NotNil(t, r)
		require.Len(t, r.Rules, 6)
		for i, want := range []string{"changed", "matched", "no_match", "role", "depth", "disabled"} {
			assert.Equal(t, want, r.Rules[i].Status)
		}
		assert.Equal(t, 2, r.Rules[0].Matches)
		assert.Equal(t, 1, r.Rules[0].Changed)
		assert.Equal(t, 1, r.Rules[1].Matches)
		require.NotNil(t, r.Text)
		assert.Equal(t, 2, r.Text.Input)
		assert.Zero(t, r.Text.Filtered)
		assert.Equal(t, 1, r.Text.Worldbook)
		assert.Equal(t, 1, r.Text.Assembled)
		if final {
			require.NotNil(t, r.Text.Final)
			assert.Equal(t, 2, *r.Text.Final)
			live, err := CompileChatAdaptation(NewAdaptationProfile(preset, book, cfg, cfg), request, SillyTavernContext{}, false)
			require.NoError(t, err)
			require.Equal(t, live.Request, preview.FinalRequest)
		} else {
			assert.Nil(t, r.Text.Final)
		}
		encoded, err := common.Marshal(r)
		require.NoError(t, err)
		assert.NotContains(t, string(encoded), "MARK")
		assert.NotContains(t, string(encoded), "keep")
		assert.Equal(t, "MARK-MARK-keep", request.Messages[0].Content)
	}
}

func TestWorldbookPreviewTracesExplicitTextAndExcludesNonText(t *testing.T) {
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "x x x"}}}
	ctx := SillyTavernContext{TraceText: "x", ChatHistory: []dto.Message{{Role: "user", Content: "x"}}}
	cfg := &dto.ResponseTextFilter{Mode: "rules", EnableSend: true, Rules: []dto.TextRegexRule{{ID: "action", Stage: "send", Action: "replace", Pattern: "x", Replacement: "ok"}}}
	book := &dto.WorldbookConfig{Enabled: true}
	result, err := PreviewWorldbookDraft(book, nil, cfg, request, ctx, "v", true)
	require.NoError(t, err)
	require.NotNil(t, result.SendRules)
	assert.True(t, result.SendRules.Explicit)
	assert.Equal(t, 1, result.SendRules.Text.Input)
	assert.Zero(t, result.SendRules.Text.Filtered)
	assert.Equal(t, "ok", result.FinalRequest.Messages[0].Content)
	assert.Equal(t, "x", ctx.ChatHistory[0].Content)
	assert.Equal(t, "x x x", request.Messages[0].Content)
	request.Messages = []dto.Message{{Role: "user", Content: []any{map[string]any{"type": "text", "text": "x"}, map[string]any{"type": "image_url", "image_url": map[string]any{"url": "xx"}}}}}
	request.Tools = []dto.ToolCallRequest{{Type: "function", Function: dto.FunctionRequest{Name: "show", Description: "xx", Parameters: []byte(`{"type":"object","description":"x"}`)}}}
	result, err = PreviewWorldbookDraft(&dto.WorldbookConfig{}, nil, cfg, request, SillyTavernContext{TraceText: "x"}, "v", true)
	require.NoError(t, err)
	require.NotNil(t, result.SendRules)
	assert.Equal(t, 1, result.SendRules.Text.Input)
	assert.Equal(t, 2, result.SendRules.Text.ToolDescriptions)
	assert.Zero(t, *result.SendRules.Text.Final)
	assert.Equal(t, 1, result.SendRules.Rules[0].Checked)
	result, err = PreviewWorldbookDraft(&dto.WorldbookConfig{}, nil, cfg, request, SillyTavernContext{TraceText: "x"}, "v", true, "plain_chat_only")
	require.NoError(t, err)
	assert.Nil(t, result.SendRules)
	assert.NotEmpty(t, result.BypassReason)
	_, err = PreviewWorldbookDraft(&dto.WorldbookConfig{}, nil, cfg, request, SillyTavernContext{TraceText: strings.Repeat("文", 257)}, "v", true)
	require.Error(t, err)
}

func TestWorldbookPreviewSendScopeAndRollback(t *testing.T) {
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "private"}}}
	for _, tc := range []struct {
		name           string
		gate           bool
		models         []string
		policy, status string
		strict         bool
	}{
		{"gate", false, nil, "", "off", false},
		{"model", true, []string{"other"}, "", "model", false},
		{"rollback", true, nil, "passthrough", "changed", false},
		{"strict", true, nil, "error", "changed", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := &dto.ResponseTextFilter{Mode: "rules", EnableSend: tc.gate, Models: tc.models, FailurePolicy: tc.policy, Rules: []dto.TextRegexRule{
				{ID: "edit", Stage: "send", Action: "replace", Pattern: "/private/", Replacement: "new"},
				{ID: "required", Stage: "send", Action: "extract", Pattern: "/missing/", MissingMatch: "error"},
				{ID: "next", Stage: "send", Action: "replace", Pattern: "/new/"},
			}}
			result, err := PreviewWorldbookDraft(&dto.WorldbookConfig{}, nil, cfg, req, SillyTavernContext{TraceText: "private"}, "x", true)
			if tc.strict {
				require.Error(t, err)
				require.Nil(t, result.FinalRequest)
			} else {
				require.NoError(t, err)
				assert.Equal(t, "private", result.FinalRequest.Messages[0].Content)
			}
			require.NotNil(t, result.SendRules)
			require.Len(t, result.SendRules.Rules, 3)
			assert.Equal(t, tc.status, result.SendRules.Rules[0].Status)
			if tc.status == "changed" {
				assert.Equal(t, "required", result.SendRules.Rules[1].Status)
				assert.Equal(t, "not_run", result.SendRules.Rules[2].Status)
				assert.Equal(t, !tc.strict, result.SendRules.RolledBack)
			}
		})
	}
}

func TestWorldbookPreviewUsesSendOnceAndSeparatesLocalScripts(t *testing.T) {
	config := &dto.WorldbookConfig{SemanticsVersion: 2, Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "e", Enabled: true, Keys: []string{"moon!"}, Content: "lore {{user}}"}}}}}
	preset := scriptPresetConfig(t, map[string]any{"FinalRequestProcessing": map[string]any{
		"enabled": true,
		"script": `({request}) => {
			if (!request.messages.some(m => m.content === "moon!") || !request.messages.some(m => m.content === "lore Alice")) throw Error("wrong script input");
			request.messages.push({role:"system",content:"script ran"});
			return request;
		}`,
	}})
	preset.User = "Alice"
	send := &dto.ResponseTextFilter{Mode: "rules", EnableSend: true, Rules: []dto.TextRegexRule{{ID: "send", Stage: "send", Action: "replace", Pattern: "/$/", Replacement: "!"}}}
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "moon"}}}
	for _, final := range []bool{false, true} {
		result, err := PreviewWorldbookDraft(config, preset, send, request, SillyTavernContext{}, "draft-1", final)
		require.NoError(t, err)
		require.True(t, result.Entries[0].Inserted)
		require.Equal(t, "lore Alice", result.Text)
		require.Equal(t, "draft-1", result.DraftRevision)
		require.NotEmpty(t, result.Fingerprint)
		if final {
			require.Equal(t, "script ran", result.FinalRequest.Messages[len(result.FinalRequest.Messages)-1].Content)
		} else {
			require.Nil(t, result.FinalRequest)
		}
	}
	require.Equal(t, "moon", request.Messages[0].Content)
}

func TestWorldbookPreviewOutsideScopeDoesNotRunSendRulesOrScripts(t *testing.T) {
	config := &dto.WorldbookConfig{Enabled: true, SemanticsVersion: 2, Books: []dto.Worldbook{{ID: "book", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "entry", Enabled: true, Constant: true, Content: "lore"}}}}}
	preset := protocolScriptPresetConfig(t, map[string]any{
		"FinalRequest": map[string]any{"enabled": true, "code": `throw new Error("must not run")`},
	})
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}, ToolChoice: "none"}
	preview, err := PreviewWorldbookDraft(config, preset, nil, request, SillyTavernContext{}, "draft", true, "plain_chat_only")
	require.NoError(t, err)
	assert.Equal(t, "scope_bypass", preview.Phase)
	assert.NotEmpty(t, preview.BypassReason)
	assert.Empty(t, preview.Entries)
	assert.Equal(t, request, preview.FinalRequest)
	assert.NotSame(t, request, preview.FinalRequest)
}

func TestWorldbookRegexAndValidation(t *testing.T) {
	config := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "r", Enabled: true, Keys: []string{"/^MOON$/im"}, Content: "lore"}}}}}
	result, err := MatchWorldbook(config, &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: "night\nmoon"}}})
	require.NoError(t, err)
	assert.Equal(t, "lore", result.Text)
	config.Books[0].Entries[0].Keys = []string{"/(?<=night\\n)moon(?=$)/u"}
	result, err = MatchWorldbook(config, &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: "night\nmoon"}}})
	require.NoError(t, err)
	require.Equal(t, "lore", result.Text)
	config.Books[0].Entries[0].Keys = []string{"/moon/z"}
	assert.Error(t, config.Validate(), "unsupported regex flag accepted")
	book, err := ImportWorldbook("invalid regex", []byte(`{"entries":[{"key":["/(?=moon/"],"content":"lore"}]}`))
	require.NoError(t, err)
	assert.Contains(t, book.Entries[0].Issues, "regex", "invalid imported regex must be blocked")
}

func TestWorldbookImportAndMatchLongKeyLists(t *testing.T) {
	keys, secondaryKeys := make([]string, 65), make([]string, 65)
	for i := range keys {
		keys[i] = fmt.Sprintf("primary-%02d", i)
		secondaryKeys[i] = fmt.Sprintf("secondary-%02d", i)
	}
	data, err := common.Marshal(map[string]any{
		"entries": []any{map[string]any{
			"key": keys, "keysecondary": secondaryKeys, "selective": true, "selectiveLogic": 0,
			"content": "Imported lore",
		}},
	})
	require.NoError(t, err)
	book, err := ImportWorldbook("long key lists", data)
	require.NoError(t, err)
	require.Len(t, book.Entries, 1)
	assert.Equal(t, keys, book.Entries[0].Keys)
	assert.Equal(t, secondaryKeys, book.Entries[0].SecondaryKeys)

	config := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{book}}
	request := &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: "primary-64"}}}
	result, err := MatchWorldbook(config, request)
	require.NoError(t, err)
	assert.Empty(t, result.Text, "secondary keywords must still be required")

	request.Messages[0].Content = "primary-64 secondary-64"
	result, err = MatchWorldbook(config, request)
	require.NoError(t, err)
	assert.Equal(t, "Imported lore", result.Text)
}

func TestWorldbookSecondaryConditionsAndTextScope(t *testing.T) {
	for _, test := range []struct {
		logic, text string
		want        bool
	}{
		{"none", "moon", true}, {"any", "moon silver", true}, {"any", "moon", false},
		{"all", "moon silver night", true}, {"all", "moon silver", false},
		{"not_any", "moon", true}, {"not_any", "moon night", false},
		{"not_all", "moon silver", true}, {"not_all", "moon silver night", false},
	} {
		t.Run(test.logic+test.text, func(t *testing.T) {
			entry := dto.WorldbookEntry{Enabled: true, Keys: []string{"moon"}, SecondaryKeys: []string{"silver", "night"}, SecondaryLogic: test.logic}
			assert.Equal(t, test.want, worldbookEntryMatches(entry, test.text, nil))
		})
	}
	assert.False(t, worldbookEntryMatches(dto.WorldbookEntry{Keys: []string{"cafe"}, WholeWords: true}, "cafe\u0301", nil), "combining marks belong to the word")
	config := &dto.WorldbookConfig{Enabled: true, ScanDepth: 1, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "e", Enabled: true, Keys: []string{"moon"}, Content: "lore"}}}}}
	request := &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: "moon"}, {Role: "assistant", Content: []any{map[string]any{"type": "image_url", "image_url": "moon"}, map[string]any{"type": "text", "text": "night"}}}, {Role: "tool", Content: "moon"}}}
	result, err := MatchWorldbook(config, request)
	require.NoError(t, err)
	assert.Equal(t, "lore", result.Text, "the latest tool result must be scanned")
	request.Messages = []dto.Message{{Role: "tool", Content: "nothing"}, {Role: "assistant", Content: []any{map[string]any{"type": "image_url", "image_url": "moon"}, map[string]any{"type": "text", "text": "night"}}}}
	result, err = MatchWorldbook(config, request)
	require.NoError(t, err)
	assert.Empty(t, result.Text, "media metadata and older turns must not match")
	request.Messages = []dto.Message{{Role: "user", Content: "moon" + strings.Repeat("x", 256<<10)}}
	result, err = MatchWorldbook(config, request)
	require.NoError(t, err)
	assert.Empty(t, result.Text, "scan uses bounded recent text")
	assert.NotEmpty(t, result.Warnings)
}

func TestWorldbookEmptySecondaryKeysDoNotBlockPrimaryMatch(t *testing.T) {
	for logic, name := range []string{"any", "not_all", "not_any", "all"} {
		t.Run(name, func(t *testing.T) {
			book, err := ImportWorldbook("background", []byte(fmt.Sprintf(`{"entries":{"0":{"key":["moon"],"keysecondary":[],"selective":true,"selectiveLogic":%d,"content":"Moon background"}}}`, logic)))
			require.NoError(t, err)
			require.Len(t, book.Entries, 1)
			assert.Equal(t, name, book.Entries[0].SecondaryLogic)
			config := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{book}}
			request := &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: "moon"}}}

			compiled, trace, err := CompileWorldbook(config, nil, request, SillyTavernContext{})
			require.NoError(t, err)
			require.NotNil(t, trace.Worldbook)
			assert.Equal(t, "included", trace.Worldbook.Entries[0].Reason)
			require.Len(t, compiled.Messages, 2)
			assert.Equal(t, "Moon background", compiled.Messages[0].Content)
			assert.Len(t, request.Messages, 1, "the client request must not be mutated")

			request.Messages[0].Content = "unrelated"
			preview, err := MatchWorldbook(config, request)
			require.NoError(t, err)
			assert.Empty(t, preview.Text, "an empty secondary list must not bypass the primary trigger")
			assert.Equal(t, "no_match", preview.Entries[0].Reason)
		})
	}
}

func TestWorldbookScansToolCallAndToolResultText(t *testing.T) {
	config := &dto.WorldbookConfig{Enabled: true, ScanDepth: 3, Books: []dto.Worldbook{{
		ID:      "b",
		Enabled: true,
		Entries: []dto.WorldbookEntry{
			{ID: "call", Enabled: true, Keys: []string{"moon"}, Content: "call lore"},
			{ID: "result", Enabled: true, Keys: []string{"night"}, Content: "result lore"},
		},
	}}}
	request := &dto.GeneralOpenAIRequest{Messages: []dto.Message{
		{
			Role:      "assistant",
			Content:   nil,
			ToolCalls: json.RawMessage(`[{"id":"call_1","type":"function","function":{"name":"context","arguments":"{\"query\":\"moon\"}"}}]`),
		},
		{Role: "tool", Content: "night result"},
		{Role: "user", Content: "continue"},
	}}

	result, err := MatchWorldbook(config, request)
	require.NoError(t, err)
	assert.Equal(t, "call lore\n\nresult lore", result.Text)
	assert.Equal(t, "included", result.Entries[0].Reason)
	assert.Equal(t, "included", result.Entries[1].Reason)
}

func TestWorldbookFinalPriorityAndImportedRestrictions(t *testing.T) {
	config := &dto.WorldbookConfig{Enabled: true, Recursive: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{
		{ID: "a", Enabled: true, Constant: true, Content: "silver"},
		{ID: "b", Enabled: true, Keys: []string{"silver"}, Content: "priority", Priority: 100},
	}}}}
	result, err := MatchWorldbook(config, &dto.GeneralOpenAIRequest{})
	require.NoError(t, err)
	assert.Equal(t, "silver\n\npriority", result.Text)
	assert.Equal(t, 1, result.Entries[0].Order)
	assert.Equal(t, 2, result.Entries[1].Order)
	book, err := ImportWorldbook("malformed", []byte(`{"entries":[{"key":["moon"],"content":"lore","selective":"true"}]}`))
	require.NoError(t, err)
	assert.NotEmpty(t, book.Entries[0].Issues, "malformed restriction must block")
	book, err = ImportWorldbook("override", []byte(`{"scan_depth":2,"entries":[{"constant":true,"content":"lore"}]}`))
	require.NoError(t, err)
	assertWorldbookNormalizedField(t, book.Entries[0], "book.scan_depth")
	assert.NotNil(t, book.Entries[0].Keys)
	assert.NotNil(t, book.Entries[0].SecondaryKeys)
	book, err = ImportWorldbook("empty", []byte(`{"id":"exported","enabled":true,"entries":[]}`))
	require.NoError(t, err)
	assert.NotNil(t, book.Entries)
}

func TestWorldbookPreviewRunsBeforePresetCompilation(t *testing.T) {
	config := &dto.WorldbookConfig{
		Enabled:       true,
		InjectionMode: dto.WorldbookInjectionInherit,
		Books: []dto.Worldbook{{
			ID:      "b",
			Enabled: true,
			Entries: []dto.WorldbookEntry{{
				ID:       "e",
				Enabled:  true,
				Constant: true,
				Content:  "lore",
			}},
		}},
	}
	preset := &dto.SillyTavernPresetConfig{Preset: json.RawMessage(`{"prompts":[{"identifier":"chatHistory","marker":true}],"prompt_order":[{"order":[{"identifier":"chatHistory","enabled":true}]}]}`)}
	request := &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: "hello"}}}

	preview, err := PreviewWorldbook(config, preset, request)
	require.NoError(t, err)
	require.NotNil(t, preview.Placement)
	assert.Equal(t, dto.WorldbookInjectionSystemPrelude, preview.Placement.Mode)
	assert.Equal(t, 0, preview.Placement.Index)
	assert.Equal(t, "system", preview.Placement.Role)
	assert.True(t, preview.Placement.Fallback, "a preset without worldbook markers uses the background fallback")
}

func TestWorldbookPresetProcessesInsertedLore(t *testing.T) {
	lore := "lore {{user}}"
	config := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "e", Enabled: true, Constant: true, Content: lore}}}}}
	for _, enabled := range []bool{true, false} {
		preset := &dto.SillyTavernPresetConfig{User: "Alice", Preset: json.RawMessage(fmt.Sprintf(`{"prompts":[{"identifier":"optional","content":"optional"},{"identifier":"chatHistory","marker":true}],"prompt_order":[{"order":[{"identifier":"optional","enabled":%v},{"identifier":"chatHistory","enabled":true}]}]}`, enabled))}
		context := SillyTavernContext{Markers: map[string]string{"worldInfoBefore": "explicit lore"}}
		request := &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: "hello"}}}
		compiled, _, err := CompileWorldbook(config, preset, request, context)
		require.NoError(t, err)
		joined := ""
		for _, message := range compiled.Messages {
			if text, ok := message.Content.(string); ok {
				joined += text
			}
		}
		assert.Equal(t, 1, strings.Count(joined, "lore Alice"))
		assert.NotContains(t, joined, lore)
		assert.Equal(t, "explicit lore", context.Markers["worldInfoBefore"])
		assert.Len(t, request.Messages, 1)
	}
}

func TestWorldbookPresetHistoryProcessesInsertedLore(t *testing.T) {
	config := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "e", Enabled: true, Keys: []string{"moon"}, Content: "lore"}}}}}
	preset := &dto.SillyTavernPresetConfig{User: "Alice", Preset: json.RawMessage(`{"prompts":[{"identifier":"chatHistory","marker":true}],"prompt_order":[{"order":[{"identifier":"chatHistory","enabled":true}]}]}`)}
	source := &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: "ignored"}}}
	compiled, _, err := CompileWorldbook(config, preset, source, SillyTavernContext{ChatHistory: []dto.Message{{Role: "user", Content: "moon"}}})
	require.NoError(t, err)
	require.Len(t, compiled.Messages, 2)
	assert.Equal(t, "lore", compiled.Messages[0].Content)
	assert.Equal(t, "moon", compiled.Messages[1].Content)
	assert.Len(t, source.Messages, 1)
	assert.Equal(t, "ignored", source.Messages[0].Content)
}

func TestWorldbookRunsBeforePresetScripts(t *testing.T) {
	config := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "e", Enabled: true, Keys: []string{"moon"}, SecondaryLogic: "any", Content: "lore"}}}}}
	preset := scriptPresetConfig(t, map[string]any{"FinalRequestProcessing": map[string]any{
		"enabled": true,
		"script":  `({request}) => { for (const message of request.messages) { if (typeof message.content === "string") message.content = message.content.toUpperCase(); } return request; }`,
	}})
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "moon"}}}

	compiled, trace, err := CompileWorldbook(config, preset, request, SillyTavernContext{})
	require.NoError(t, err)
	require.Len(t, compiled.Messages, 3)
	assert.True(t, slices.ContainsFunc(compiled.Messages, func(message dto.Message) bool {
		return message.Content == "LORE"
	}), "the preset script must see worldbook content before it runs")
	require.NotNil(t, trace.Worldbook)
	assert.Equal(t, "included", trace.Worldbook.Entries[0].Reason)
	assert.Equal(t, "moon", request.Messages[0].Content)
}

func TestWorldbookSurvivesDisabledChatMarker(t *testing.T) {
	config := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "e", Enabled: true, Constant: true, Content: "lore"}}}}}
	preset := &dto.SillyTavernPresetConfig{Preset: json.RawMessage(`{"prompts":[{"identifier":"main","content":"instructions"},{"identifier":"chatHistory","marker":true}],"prompt_order":[{"order":[{"identifier":"main","enabled":true},{"identifier":"chatHistory","enabled":false}]}]}`)}
	compiled, trace, err := CompileWorldbook(config, preset, &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: "hello"}}}, SillyTavernContext{})
	require.NoError(t, err)
	assert.True(t, slices.ContainsFunc(compiled.Messages, func(m dto.Message) bool { return m.Content == "lore" }))
	require.NotNil(t, trace.Worldbook.Placement)
}

func TestWorldbookInheritsPresetMarkerBeforeScripts(t *testing.T) {
	config := &dto.WorldbookConfig{Enabled: true, InjectionMode: "inherit", Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "e", Enabled: true, Constant: true, Content: "lore"}}}}}
	preset := &dto.SillyTavernPresetConfig{Preset: json.RawMessage(`{"prompts":[{"identifier":"worldInfoBefore","marker":true},{"identifier":"main","content":"instructions"},{"identifier":"chatHistory","marker":true}],"prompt_order":[{"order":[{"identifier":"worldInfoBefore","enabled":true},{"identifier":"main","enabled":true},{"identifier":"chatHistory","enabled":true}]}]}`)}
	compiled, _, err := CompileWorldbook(config, preset, &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: "hello"}}}, SillyTavernContext{})
	require.NoError(t, err)
	assert.Equal(t, "lore", compiled.Messages[0].Content)
	assert.Equal(t, "instructions", compiled.Messages[1].Content)
}

func TestWorldbookDepthZeroAndToolExchangePlacement(t *testing.T) {
	messages := []dto.Message{{Role: "user", Content: "hello"}, {Role: "assistant", ToolCalls: json.RawMessage(`[{"id":"call1","type":"function","function":{"name":"lookup","arguments":"{}"}}]`)}, {Role: "tool", ToolCallId: "call1", Content: "result"}}
	assert.Equal(t, len(messages), worldbookDepthIndex(messages, 0), "depth zero follows the latest message")
	config := &dto.WorldbookConfig{InjectionMode: "at_depth", InjectionDepth: 1}
	placement := resolveWorldbookPlacement(config, messages)
	assert.Equal(t, 1, placement.Index, "insertion must precede the complete tool exchange")
}

func TestWorldbookPlacementModes(t *testing.T) {
	config := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "e", Enabled: true, Constant: true, Content: "lore"}}}}}
	base := &dto.GeneralOpenAIRequest{Messages: []dto.Message{
		{Role: "system", Content: "system"},
		{Role: "user", Content: "first"},
		{Role: "assistant", Content: "reply"},
		{Role: "user", Content: "second"},
	}}
	tests := []struct {
		name  string
		mode  string
		depth int
		index int
	}{
		{name: "system prelude", mode: dto.WorldbookInjectionSystemPrelude, index: 1},
		{name: "before last user", mode: dto.WorldbookInjectionBeforeLastUser, index: 3},
		{name: "at depth", mode: dto.WorldbookInjectionAtDepth, depth: 1, index: 3},
		{name: "unavailable depth", mode: dto.WorldbookInjectionAtDepth, depth: 20, index: 1},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			config.InjectionMode = test.mode
			config.InjectionDepth = test.depth
			compiled, _, err := ApplyWorldbook(config, base, base, PresetCompileTrace{})
			require.NoError(t, err)
			require.Greater(t, len(compiled.Messages), test.index)
			assert.Equal(t, "system", compiled.Messages[test.index].Role)
			assert.Equal(t, "lore", compiled.Messages[test.index].Content)
		})
	}
}

func TestWorldbookPerEntryPlacement(t *testing.T) {
	var config dto.WorldbookConfig
	require.NoError(t, common.Unmarshal([]byte(`{"enabled":true,"injection_mode":"before_last_user","books":[{"id":"b","enabled":true,"entries":[{"id":"old","enabled":true,"constant":true,"content":"old"},{"id":"follow","enabled":true,"constant":true,"content":"follow","injection_mode":"follow_global"},{"id":"prelude","enabled":true,"constant":true,"content":"prelude","injection_mode":"system_prelude"},{"id":"marker","enabled":true,"constant":true,"content":"marker","injection_mode":"inherit"},{"id":"depth","enabled":true,"constant":true,"content":"depth","injection_mode":"at_depth","injection_depth":1}]}]}`), &config))
	request := &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: "first"}, {Role: "assistant", ToolCalls: json.RawMessage(`[{"id":"call","type":"function","function":{"name":"lookup","arguments":"{}"}}]`)}, {Role: "tool", ToolCallId: "call", Content: "result"}}}
	for _, withMarker := range []bool{false, true} {
		t.Run(fmt.Sprint(withMarker), func(t *testing.T) {
			var preset *dto.SillyTavernPresetConfig
			if withMarker {
				preset = &dto.SillyTavernPresetConfig{Preset: json.RawMessage(`{"prompts":[{"identifier":"worldInfoBefore","marker":true},{"identifier":"main","content":"instructions"},{"identifier":"chatHistory","marker":true}],"prompt_order":[{"order":[{"identifier":"worldInfoBefore","enabled":true},{"identifier":"main","enabled":true},{"identifier":"chatHistory","enabled":true}]}]}`)}
			}
			compiled, trace, err := CompileWorldbook(&config, preset, request, SillyTavernContext{})
			require.NoError(t, err)
			joined := ""
			for _, message := range compiled.Messages {
				joined += fmt.Sprint(message.Content) + "|"
			}
			assert.Contains(t, joined, "depth|<nil>|result|", "depth must precede the intact tool exchange")
			for _, lore := range []string{"old", "follow", "prelude", "marker", "depth"} {
				assert.Equal(t, 1, strings.Count(joined, lore))
			}
			assert.NotContains(t, joined, "prelude\n\nmarker\n\ndepth", "different placements must not collapse into one global block")
			data, err := common.Marshal(trace.Worldbook)
			require.NoError(t, err)
			var preview struct {
				Entries []struct {
					Placement *dto.WorldbookPlacement `json:"placement"`
				} `json:"entries"`
			}
			require.NoError(t, common.Unmarshal(data, &preview))
			for _, decision := range preview.Entries {
				require.NotNil(t, decision.Placement)
			}
			assert.Equal(t, withMarker, preview.Entries[3].Placement.Mode == "inherit")
			assert.Equal(t, !withMarker, preview.Entries[3].Placement.Fallback)
			assert.Equal(t, "before_last_user", preview.Entries[0].Placement.Mode)
			assert.Equal(t, preview.Entries[0].Placement, preview.Entries[1].Placement)
			assert.Len(t, request.Messages, 3)
		})
	}
}

func TestWorldbookPerEntryPlacementRunsBeforePresetScripts(t *testing.T) {
	config := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{
		{ID: "prelude", Enabled: true, Constant: true, Content: "prelude", InjectionMode: dto.WorldbookInjectionSystemPrelude},
		{ID: "latest", Enabled: true, Constant: true, Content: "latest", InjectionMode: dto.WorldbookInjectionBeforeLastUser},
	}}}}
	preset := scriptPresetConfig(t, map[string]any{"FinalRequestProcessing": map[string]any{
		"enabled": true,
		"script":  `({request}) => { for (const message of request.messages) { if (typeof message.content === "string") message.content = message.content.toUpperCase(); } return request; }`,
	}})
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "system", Content: "system"}, {Role: "assistant", Content: "previous"}, {Role: "user", Content: "hello"}}}

	compiled, trace, err := CompileWorldbook(config, preset, request, SillyTavernContext{})
	require.NoError(t, err)
	assert.True(t, slices.ContainsFunc(compiled.Messages, func(message dto.Message) bool {
		return message.Role == "system" && message.Content == "PRELUDE"
	}), "the preset script must process a per-entry system-prelude block")
	assert.True(t, slices.ContainsFunc(compiled.Messages, func(message dto.Message) bool {
		return message.Role == "system" && message.Content == "LATEST"
	}), "the preset script must process a per-entry before-last-user block")
	require.NotNil(t, trace.Worldbook)
	require.Equal(t, "before_scripts", trace.Worldbook.PlacementPhase)
	for _, decision := range trace.Worldbook.Entries {
		require.NotNil(t, decision.Placement)
		assert.Contains(t, fmt.Sprint(compiled.Messages[decision.Placement.Index].Content), strings.ToUpper(decision.ID))
	}
	assert.Equal(t, "system", request.Messages[0].Content)
	assert.Equal(t, "previous", request.Messages[1].Content)
	assert.Equal(t, "hello", request.Messages[2].Content)
}

func TestWorldbookPlacementValidationAndCanonicalImport(t *testing.T) {
	for _, raw := range []string{`{"injection_depth":-1}`, `{"injection_depth":21}`, `{"books":[{"id":"b","entries":[{"id":"e","injection_mode":"unsupported"}]}]}`, `{"books":[{"id":"b","entries":[{"id":"e","injection_depth":21}]}]}`} {
		var config dto.WorldbookConfig
		require.NoError(t, common.Unmarshal([]byte(raw), &config))
		assert.Error(t, config.Validate(), raw)
	}
	for _, prefix := range []string{"", `"id":"b","enabled":true,`} {
		book, err := ImportWorldbook("canonical", []byte(`{`+prefix+`"entries":[{"id":"e","enabled":true,"constant":true,"content":"lore","injection_mode":"at_depth","injection_depth":2}]}`))
		require.NoError(t, err)
		assert.Empty(t, book.Entries[0].NormalizedRules)
		assert.Equal(t, "at_depth", book.Entries[0].InjectionMode)
		assert.Equal(t, 2, book.Entries[0].InjectionDepth)
	}
}

func TestWorldbookSharedBoundaryPriorityAndMarkerIndex(t *testing.T) {
	preset := &dto.SillyTavernPresetConfig{Preset: json.RawMessage(`{"prompts":[{"identifier":"worldInfoBefore","marker":true,"role":"user"},{"identifier":"chatHistory","marker":true}],"prompt_order":[{"order":[{"identifier":"worldInfoBefore","enabled":true},{"identifier":"chatHistory","enabled":true}]}]}`)}
	config := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{
		{ID: "marker", Constant: true, Enabled: true, Content: "marker", Priority: -1},
		{ID: "low", Constant: true, Enabled: true, Content: "low", InjectionMode: "system_prelude"},
		{ID: "middle", Constant: true, Enabled: true, Content: "middle", Priority: 1, InjectionMode: "at_depth", InjectionDepth: 2},
		{ID: "high", Constant: true, Enabled: true, Content: "high", Priority: 2, InjectionMode: "system_prelude"},
	}}}}
	compiled, trace, err := CompileWorldbook(config, preset, &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: "hello"}}}, SillyTavernContext{})
	require.NoError(t, err)
	assert.Equal(t, "low\n\nmiddle\n\nhigh", compiled.Messages[0].Content, "entries sharing a boundary must preserve the final priority order")
	for _, decision := range trace.Worldbook.Entries {
		require.NotNil(t, decision.Placement)
		assert.Contains(t, fmt.Sprint(compiled.Messages[decision.Placement.Index].Content), decision.ID)
	}
	assert.Equal(t, trace.Worldbook.Entries[0].Placement, trace.Worldbook.Placement)
}

func TestWorldbookPlacementFallsBackWithoutUserMessage(t *testing.T) {
	config := &dto.WorldbookConfig{Enabled: true, InjectionMode: dto.WorldbookInjectionBeforeLastUser, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "e", Enabled: true, Constant: true, Content: "lore"}}}}}
	base := &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "system", Content: "system"}, {Role: "assistant", Content: "reply"}}}
	compiled, trace, err := ApplyWorldbook(config, base, base, PresetCompileTrace{})
	require.NoError(t, err)
	require.Len(t, compiled.Messages, 3)
	assert.Equal(t, "lore", compiled.Messages[1].Content)
	require.NotNil(t, trace.Worldbook)
	require.NotNil(t, trace.Worldbook.Placement)
	assert.True(t, trace.Worldbook.Placement.Fallback)
}

func TestWorldbookMatchingWorkBoundPreservesConstants(t *testing.T) {
	entries := make([]dto.WorldbookEntry, 600)
	for i := range entries {
		entries[i] = dto.WorldbookEntry{ID: fmt.Sprint(i), Enabled: true, Keys: []string{"missing"}, Content: "conditional"}
	}
	entries = append(entries, dto.WorldbookEntry{ID: "constant", Enabled: true, Constant: true, Content: "always"})
	config := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: entries}}}
	result, err := MatchWorldbook(config, &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: strings.Repeat("x", 64<<10)}}})
	require.NoError(t, err)
	assert.Equal(t, "always", result.Text)
	assert.Contains(t, result.Warnings, "Worldbook matching stopped after its work limit")
}

func TestWorldbookImportNormalizesPersonalGatewaySemantics(t *testing.T) {
	for _, raw := range []string{
		`{"id":"book","enabled":true,"entries":[{"id":"entry","enabled":true,"constant":true,"content":"lore","sticky":3,"probability":50}]}`,
		`{"entries":[{"constant":true,"content":"lore","sticky":3,"probability":50}]}`,
	} {
		book, err := ImportWorldbook("restrictions", []byte(raw))
		require.NoError(t, err)
		assert.Empty(t, book.Entries[0].Issues)
		assertWorldbookNormalizedField(t, book.Entries[0], "sticky")
		assertWorldbookNormalizedField(t, book.Entries[0], "probability")
		assert.False(t, book.Entries[0].Enabled, "behavior that cannot be reproduced must not enable the entry silently")
		assertWorldbookRuleAction(t, book.Entries[0], "sticky", "risk")
		assertWorldbookRuleAction(t, book.Entries[0], "probability", "risk")
		assert.NotEmpty(t, book.Entries[0].Source, "the original entry must be kept for review")
	}
	book, err := ImportWorldbook("simplified", []byte(`{"id":"book","enabled":true,"entries":[{"id":"entry","enabled":true,"constant":true,"content":"lore","keys":[],"secondary_keys":[],"secondary_logic":"none","source":{"sticky":3,"probability":50}}]}`))
	require.NoError(t, err)
	assert.Empty(t, book.Entries[0].Issues, "inspection source must not reblock an explicitly simplified entry")
	assert.NotEmpty(t, book.Entries[0].NormalizedRules, "preserved source must regenerate risk records erased by the legacy confirmation UI")
	assert.False(t, book.Entries[0].Enabled)
	for _, field := range []string{"key", "keys", "keysecondary", "secondary_keys"} {
		for _, prefix := range []string{"", `"id":"book","enabled":true,`} {
			_, err = ImportWorldbook("malformed", []byte(fmt.Sprintf(`{%s"entries":[{"key":["moon"],"selective":true,"selectiveLogic":2,"content":"lore",%q:[7]}]}`, prefix, field)))
			assert.Error(t, err, "malformed alias %s must not weaken a trigger", field)
		}
	}
}

func TestWorldbookImportKeepsSupportedEntriesEnabled(t *testing.T) {
	raw := `{"entries":[
		{"comment":"plain","key":["moon"],"content":"lore"},
		{"comment":"defaults","constant":true,"content":"lore","probability":100,"position":0},
		{"comment":"inert filter","constant":true,"content":"lore","characterFilter":{"names":[],"isExclude":false,"scenario":null}},
		{"comment":"filtered","constant":true,"content":"lore","characterFilter":{"names":["Alice"],"isExclude":false,"scenario":null}}
	]}`
	book, err := ImportWorldbook("mix", []byte(raw))
	require.NoError(t, err)
	require.Len(t, book.Entries, 4)
	assert.True(t, book.Entries[0].Enabled, "an entry without unsupported behavior stays enabled")
	assert.True(t, book.Entries[1].Enabled, "probability 100 and placement 0 are the Tavern defaults")
	assert.True(t, book.Entries[2].Enabled, "an empty character filter does not restrict anything")
	assert.False(t, book.Entries[3].Enabled, "an active character filter must be reviewed first")
	assertWorldbookRuleAction(t, book.Entries[3], "characterFilter", "risk")
}

func TestWorldbookImportIgnoresInactiveDependentOptions(t *testing.T) {
	for _, prefix := range []string{"", `"id":"book","enabled":true,`} {
		book, err := ImportWorldbook("exported defaults", []byte(`{`+prefix+`"entries":[
			{"id":"enabled","enabled":true,"constant":true,"content":"enabled lore","group":"","groupWeight":37,"groupScoring":true,"useGroupScoring":true,"groupOverride":true,"probability":50,"useProbability":false},
			{"id":"disabled","enabled":false,"disable":true,"constant":true,"content":"disabled lore","group":"   ","groupWeight":100,"groupScoring":false},
			{"id":"grouped","enabled":true,"constant":true,"content":"grouped lore","group":"alternatives","groupWeight":100},
			{"id":"never","enabled":true,"constant":true,"content":"never lore","probability":0,"useProbability":true}
		]}`))
		require.NoError(t, err)
		require.Len(t, book.Entries, 4)
		assert.True(t, book.Entries[0].Enabled, "default group weight and disabled probability must not turn off an enabled entry")
		assert.Empty(t, worldbookRiskFields(book.Entries[0].NormalizedRules))
		assert.False(t, book.Entries[1].Enabled, "the original disabled state must be preserved")
		assert.Empty(t, worldbookRiskFields(book.Entries[1].NormalizedRules))
		assert.False(t, book.Entries[2].Enabled, "an actual inclusion group still needs confirmation")
		assertWorldbookRuleAction(t, book.Entries[2], "group", "risk")
		assert.False(t, book.Entries[3].Enabled, "zero percent activation is an active restriction, not an inert default")
		assertWorldbookRuleAction(t, book.Entries[3], "probability", "risk")

		result, err := MatchWorldbook(&dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{book}}, &dto.GeneralOpenAIRequest{})
		require.NoError(t, err)
		assert.Equal(t, "enabled lore", result.Text, "imported default settings must not prevent matching at runtime")
	}
}

func TestWorldbookPreventRecursionStopsAssociation(t *testing.T) {
	config := &dto.WorldbookConfig{Enabled: true, Recursive: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{
		{ID: "a", Enabled: true, Constant: true, Content: "silver", PreventRecursion: true},
		{ID: "b", Enabled: true, Keys: []string{"silver"}, Content: "moon"},
		{ID: "c", Enabled: true, Keys: []string{"moon"}, Content: "stars"},
	}}}}
	result, err := MatchWorldbook(config, &dto.GeneralOpenAIRequest{})
	require.NoError(t, err)
	assert.Equal(t, "silver", result.Text)
}

func TestWorldbookIssueOnlyBlocksMatching(t *testing.T) {
	config := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{
		{ID: "invalid", Enabled: true, Constant: true, Content: "bad", Issues: []string{"regex"}},
		{ID: "valid", Enabled: true, Constant: true, Content: "good"},
	}}}}
	result, err := MatchWorldbook(config, &dto.GeneralOpenAIRequest{})
	require.NoError(t, err)
	assert.Equal(t, "good", result.Text)
	assert.Equal(t, "invalid", result.Entries[0].Reason)
}

func assertWorldbookNormalizedField(t *testing.T, entry dto.WorldbookEntry, field string) {
	t.Helper()
	for _, rule := range entry.NormalizedRules {
		if rule.Field == field {
			return
		}
	}
	t.Fatalf("normalized field %q not found: %#v", field, entry.NormalizedRules)
}

func assertWorldbookRuleAction(t *testing.T, entry dto.WorldbookEntry, field, action string) {
	t.Helper()
	for _, rule := range entry.NormalizedRules {
		if rule.Field == field {
			assert.Equal(t, action, rule.Action, "unexpected action for field %q", field)
			return
		}
	}
	t.Fatalf("normalized field %q not found: %#v", field, entry.NormalizedRules)
}

func TestWorldbookRegexWholeWordAndBoundedMediaTail(t *testing.T) {
	entry := dto.WorldbookEntry{Keys: []string{"/moon/i"}, WholeWords: true}
	assert.False(t, worldbookEntryMatches(entry, "moonlight", nil))
	assert.False(t, worldbookEntryMatches(entry, "moon\u0301", nil))
	assert.True(t, worldbookEntryMatches(entry, "夜 moon!", nil))
	content := []any{map[string]any{"type": "text", "text": strings.Repeat("old", 1<<18)}, map[string]any{"type": "image_url", "image_url": "ignored"}, map[string]any{"type": "input_text", "text": "月亮 moon"}}
	text, truncated := worldbookMessageText(content, 7)
	assert.True(t, truncated)
	assert.Equal(t, " moon", text, "cutting a Unicode tail must not retain partial UTF-8")
}

func TestWorldbookRiskConfirmationIsBoundToSourceTargetAndVersion(t *testing.T) {
	book, err := ImportWorldbook("risk", []byte(`{"entries":[{"content":"lore","constant":true,"sticky":3}]}`))
	require.NoError(t, err)
	entry := book.Entries[0]
	entry.Enabled = true
	config := &dto.WorldbookConfig{Enabled: true, SemanticsVersion: 2, InjectionMode: dto.WorldbookInjectionSystemPrelude}
	require.False(t, worldbookRisksAccepted(entry, config))
	entry.AcceptedRisks = map[string]string{}
	for _, rule := range entry.NormalizedRules {
		if rule.Action == "risk" {
			entry.AcceptedRisks[rule.Field] = fmt.Sprintf("%s|system_prelude|0|2", rule.Fingerprint)
		}
	}
	require.True(t, worldbookRisksAccepted(entry, config))
	entry.Name = "renamed"
	require.True(t, worldbookRisksAccepted(entry, config), "display edits must not invalidate confirmation")
	config.InjectionMode = dto.WorldbookInjectionBeforeLastUser
	require.False(t, worldbookRisksAccepted(entry, config))
	config.InjectionMode = dto.WorldbookInjectionSystemPrelude
	config.SemanticsVersion = 1
	require.False(t, worldbookRisksAccepted(entry, config))
	config.SemanticsVersion = 2
	entry.Source = []byte(`{"content":"lore","constant":true,"sticky":4}`)
	require.False(t, worldbookRisksAccepted(entry, config), "changed source invalidates old approval")
	entry.NormalizedRules = nil
	require.False(t, worldbookRisksAccepted(entry, config), "advanced JSON must not bypass review by removing records")
	encoded, err := common.Marshal(dto.Worldbook{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{entry}})
	require.NoError(t, err)
	refreshed, err := ImportWorldbook("risk", encoded)
	require.NoError(t, err)
	require.NotEmpty(t, refreshed.Entries[0].NormalizedRules)
	require.NotEqual(t, book.Entries[0].NormalizedRules[0].Fingerprint, refreshed.Entries[0].NormalizedRules[0].Fingerprint)
}
