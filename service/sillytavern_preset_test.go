package service

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/tidwall/gjson"
)

func TestPresetTextBaselineRoundTrip(t *testing.T) {
	var config dto.SillyTavernPresetConfig
	hash := strings.Repeat("a", 64)
	raw := fmt.Sprintf(`{
		"controls":{"text_source":{"p":{"template":"%s","values":["%s"]}}},
		"preset":{"prompts":[{"identifier":"p","content":"Hello"}],"prompt_order":[{"order":[{"identifier":"p","enabled":true}]}]}
	}`, hash, hash)
	require.NoError(t, common.Unmarshal([]byte(raw), &config))
	_, err := config.ParseAndValidate()
	require.NoError(t, err)
	saved, err := common.Marshal(config)
	require.NoError(t, err)
	assert.Equal(t, hash, gjson.GetBytes(saved, "controls.text_source.p.values.0").String())
	assert.False(t, gjson.GetBytes(saved, "preset.controls").Exists())
	require.NoError(t, common.Unmarshal([]byte(strings.Replace(raw, hash, "not-a-digest", 1)), &config))
	_, err = config.ParseAndValidate()
	require.Error(t, err)
}

func TestPresetVariableBaselineRoundTrip(t *testing.T) {
	key, value := strings.Repeat("a", 64), strings.Repeat("b", 64)
	var config dto.SillyTavernPresetConfig
	raw := fmt.Sprintf(`{"controls":{"variable_source":{"%s":"%s"}},"preset":{"prompts":[{"identifier":"p","content":"Hello"}],"prompt_order":[{"order":[{"identifier":"p","enabled":true}]}]}}`, key, value)
	require.NoError(t, common.UnmarshalJsonStr(raw, &config))
	_, err := config.ParseAndValidate()
	require.NoError(t, err)
	saved, err := common.Marshal(config)
	require.NoError(t, err)
	assert.Equal(t, value, gjson.GetBytes(saved, "controls.variable_source."+key).String())
	assert.False(t, gjson.GetBytes(saved, "preset.controls").Exists())
	for _, bad := range []string{strings.Replace(raw, key, "not-a-hash", 1), strings.Replace(raw, value, strings.Repeat("z", 64), 1)} {
		var invalid dto.SillyTavernPresetConfig
		require.NoError(t, common.UnmarshalJsonStr(bad, &invalid))
		_, err = invalid.ParseAndValidate()
		require.Error(t, err)
	}
}

func TestSillyTavernScriptRuntimeRequestHook(t *testing.T) {
	var config dto.SillyTavernPresetConfig
	require.NoError(t, common.Unmarshal([]byte(`{
		"script_runtime":"spreset-v1",
		"preset":{
			"prompts":[{"identifier":"chatHistory","marker":true}],
			"prompt_order":[{"order":[{"identifier":"chatHistory","enabled":true}]}],
			"extensions":{"SPreset":{"FinalRequestProcessing":{
				"enabled":true,
				"script":"({request}) => { request.messages[0].content = request.messages[0].content.toUpperCase(); return request; };"
			}}}
		}
	}`), &config))
	request := &dto.GeneralOpenAIRequest{Model: "example", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	result, _, err := CompileSillyTavernPreset(&config, request, SillyTavernContext{})
	require.NoError(t, err)
	assert.Equal(t, "HELLO", result.Messages[0].Content)
	assert.Equal(t, "hello", request.Messages[0].Content)
}

func TestSillyTavernAsyncDataHooks(t *testing.T) {
	config := scriptPresetConfig(t, map[string]any{
		"FinalRequestProcessing": map[string]any{"enabled": true, "script": `async ({request}) => {
			// Handled promise failures are ordinary script control flow.
			await Promise.reject(new Error("handled")).catch(() => {});
			const [prefix, suffix] = await Promise.all([Promise.resolve("processed:"), (async () => {await Promise.resolve(); return ":ready"})()]);
			const message = request.messages.find(m => m.role === "user");
			message.content = prefix + message.content;
			SillyTavern.getContext().chatMetadata.suffix = suffix;
			// Native SPreset hooks may mutate without explicitly returning.
		}`},
		"OutputPreprocessing": map[string]any{"enabled": true, "script": `async ({buffer}) => {
			await Promise.resolve();
			return {output:buffer + SillyTavern.getContext().chatMetadata.suffix};
		}`},
	})
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "task"}}}
	compiled, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	assert.Equal(t, "processed:task", compiled.Messages[len(compiled.Messages)-1].Content)
	assert.Equal(t, "task", request.Messages[0].Content)
	text, err := trace.ScriptResponse.processText("answer", time.Now().Add(time.Second))
	require.NoError(t, err)
	assert.Equal(t, "answer:ready", text)
	host, err := newPresetDataHost(config)
	require.NoError(t, err)
	var result any
	err = runPresetScriptWithHost(`async () => { SillyTavern.getContext().chatMetadata.partial = true; await Promise.resolve(); throw new TypeError("private data"); }`, nil, &result, time.Now().Add(time.Second), host)
	require.Error(t, err)
	require.NotNil(t, PresetScriptFailureDetails(err))
	assert.Equal(t, "TypeError", PresetScriptFailureDetails(err).Kind)
	assert.NotContains(t, err.Error(), "private data")
	assert.JSONEq(t, `{}`, string(host.Metadata), "rejected async hooks cannot publish partial state")
}

func TestPresetDataHostRequestIsolationAndEffectiveSettings(t *testing.T) {
	config := scriptPresetConfig(t, map[string]any{
		"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request}) => {
const ctx = window.parent.SillyTavern.getContext();
if (ctx.chat !== undefined || window.document !== undefined || window.fetch !== undefined) throw Error('Unexpected browser state');
if (ctx.chatCompletionSettings.prompt_order[0].order.find(p => p.identifier === 'reply').enabled) throw Error('Stale settings');
ctx.chatMetadata.seen = (ctx.chatMetadata.seen || 0) + 1;
window.transientCache = {};
request.messages[0].content += ':' + ctx.chatMetadata.seen;
return request;
}`},
		"OutputPreprocessing": map[string]any{"enabled": true, "script": `({buffer}) => ({output: buffer + ':' + SillyTavern.getContext().chatMetadata.seen})`},
	})
	config.EntryOverrides = map[string]bool{"reply": false}
	for range 2 {
		request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "current"}}}
		compiled, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
		require.NoError(t, err)
		assert.Equal(t, "current:1", compiled.Messages[0].Content)
		text, err := trace.ScriptResponse.processText("reply", time.Now().Add(time.Second))
		require.NoError(t, err)
		assert.Equal(t, "reply:1", text)
		assert.Equal(t, "current", request.Messages[0].Content)
	}
	host, err := newPresetDataHost(config)
	require.NoError(t, err)
	var value any
	require.Error(t, runPresetScriptWithHost(`() => {SillyTavern.getContext().chatMetadata.x = '中'.repeat(90000); return 'ok'}`, nil, &value, time.Now().Add(time.Second), host))
	assert.JSONEq(t, `{}`, string(host.Metadata), "failed hooks cannot publish partial metadata")
	// A large but valid context can be retained by cooperating hooks. The
	// allowance follows this request; unrelated small requests retain 256 KiB.
	largeContext := strings.Repeat("中", 100000)
	require.NoError(t, runPresetScriptWithHost(`input => { SillyTavern.getContext().chatMetadata.context = input; return 'ok'; }`, largeContext, &value, time.Now().Add(time.Second), host))
	assert.Greater(t, len(host.Metadata), 256<<10)
	assert.LessOrEqual(t, host.MetadataLimit, maxFilteredResponseBytes)
	require.NoError(t, runPresetScriptWithHost(`() => SillyTavern.getContext().chatMetadata.context.length`, nil, &value, time.Now().Add(time.Second), host))
	assert.EqualValues(t, 100000, value)
	previousMetadata := string(host.Metadata)
	err = runPresetScriptWithHost(`() => {SillyTavern.getContext().chatMetadata.x = '中'.repeat(300000); return 'ok'}`, nil, &value, time.Now().Add(time.Second), host)
	require.Error(t, err)
	assert.Equal(t, "metadata_limit", PresetScriptFailureDetails(err).Reason)
	assert.Equal(t, previousMetadata, string(host.Metadata), "failed hooks remain atomic")
	fresh, err := newPresetDataHost(config)
	require.NoError(t, err)
	require.Error(t, runPresetScriptWithHost(`() => {SillyTavern.getContext().chatMetadata.x = '中'.repeat(90000); return 'ok'}`, nil, &value, time.Now().Add(time.Second), fresh))
	require.Error(t, runPresetScriptWithHost(`() => {SillyTavern.getContext().chatCompletionSettings.prompts[0].content = 'changed'; return 'ok'}`, nil, &value, time.Now().Add(time.Second), host))
}

func TestReviewHistoryRegistryKeepsSyncAndEscaping(t *testing.T) {
	const material = "<game>中文 & {{lastUserMessage}}\n\"}, {\"role\": \"user\"\r\n\\u003c</game>"
	const archive = registryPrefix + `rules\n【前情场记状态归档】：\nold \"quoted\" history\n`
	const tail = `"}, {"role": "assistant", "content": "review instructions`
	const syncInput = `{"user_input":"real task"}`
	req := &dto.GeneralOpenAIRequest{Messages: []dto.Message{
		{Role: "assistant", ToolCalls: []byte(`[{"id":"init","type":"function","function":{"name":"context","arguments":"{\"query\":\"init_world\"}"}}]`)},
		{Role: "tool", ToolCallId: "init", Content: archive + tail},
		{Role: "assistant", ToolCalls: []byte(`[{"id":"sync","type":"function","function":{"name":"context","arguments":"{\"query\":\"sync\"}"}}]`)},
		{Role: "tool", ToolCallId: "sync", Content: syncInput},
	}}
	trace := PresetCompileTrace{ScriptResponse: &PresetScriptResponse{historyTools: map[string]bool{"context": true}}}
	for range 2 {
		require.NoError(t, InsertReviewHistory(req, &trace, material))
	}
	require.Equal(t, "init_world", trace.ReviewPlacement)
	require.Len(t, req.Messages, 4)
	require.Equal(t, syncInput, req.Messages[3].Content)
	text := req.Messages[1].Content.(string)
	require.True(t, strings.HasPrefix(text, archive) && strings.HasSuffix(text, tail))
	require.Contains(t, text, "<game>")
	var decoded string
	require.NoError(t, common.UnmarshalJsonStr(`"`+text[len(archive):len(text)-len(tail)]+`"`, &decoded))
	require.Equal(t, "\n"+markedReview(material)+"\n", decoded)
	for _, heading := range []string{"【前情场记状态归档】：", "【初始常驻世界书基线】：", ""} {
		const depth = "【深层指令与设定 (@D0)】：rules"
		result, err := insertRegistryReview(registryPrefix+heading+depth, "review")
		require.NoError(t, err)
		require.Equal(t, registryPrefix+heading+`\n【本轮待复审初稿】\nreview\n【本轮待复审初稿结束】\n`+depth, result)
	}
}

func TestReviewHistoryPreservesClientTools(t *testing.T) {
	req := &dto.GeneralOpenAIRequest{Messages: []dto.Message{
		{Role: "user", Content: "task"},
		{Role: "assistant", ToolCalls: []byte(`[{"id":"init","type":"function","function":{"name":"context","arguments":"{\"query\":\"init_world\"}"}}]`)},
		{Role: "tool", ToolCallId: "init", Content: registryPrefix + "client data"},
	}}
	trace := PresetCompileTrace{}
	require.NoError(t, InsertReviewHistory(req, &trace, "draft"))
	require.Equal(t, "chat_history", trace.ReviewPlacement)
	require.Equal(t, "draft", req.Messages[0].Content)
	require.Equal(t, "task", req.Messages[1].Content)
	require.Equal(t, registryPrefix+"client data", req.Messages[3].Content)
}

func TestHistoryProofCannotBorrowOpeningFromReviewOrInstructions(t *testing.T) {
	const archive = registryPrefix + `【前情场记状态归档】：\n`
	const opening = `【神域剧场玩家初始行动】：hello`
	const instructions = `【深层指令与设定 (@D0)】：\n`
	for _, tc := range []struct {
		name, text string
		match      bool
	}{
		{"quoted by review", archive + `short\n`, false},
		{"archive missing", registryPrefix, false},
		{"quoted by instructions", archive + `short\n` + instructions + opening + `\n`, false},
		{"literal backslash", archive + `old\\n` + opening + `\n`, false},
		{"also quoted in review", archive + `old \"quote\"\n` + opening + `\n`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			require.Equal(t, tc.match, registryOpening(tc.text, "hello"))
			text, err := insertRegistryReview(tc.text, opening)
			require.NoError(t, err)
			require.Equal(t, tc.match, registryOpening(text, "hello"))
		})
	}
}

func TestReviewHistoryInsidePresetBoundary(t *testing.T) {
	cfg := &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"chatHistory","marker":true},{"identifier":"tail","role":"system","content":"review instructions"}],"prompt_order":[{"order":[{"identifier":"chatHistory","enabled":true},{"identifier":"tail","enabled":true}]}]}`)}
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "current task"}}}
	for _, mode := range []string{"", "single_user", "merge"} {
		cfg.PostProcessing = mode
		compiled, trace, err := CompileSillyTavernPreset(cfg, req, SillyTavernContext{ReviewMaterial: "literal {{user}} draft"})
		require.NoError(t, err)
		require.Equal(t, "chat_history", trace.ReviewPlacement)
		raw, err := common.Marshal(compiled.Messages)
		require.NoError(t, err)
		text := string(raw)
		require.Equal(t, 1, strings.Count(text, "literal {{user}} draft"))
		require.Less(t, strings.Index(text, "current task"), strings.Index(text, "literal {{user}} draft"))
		require.Less(t, strings.Index(text, "literal {{user}} draft"), strings.Index(text, "review instructions"))
		if mode == "single_user" {
			require.Len(t, compiled.Messages, 1)
		}
	}
}

func TestAdaptationHistorySharedBetweenPreviewAndDelivery(t *testing.T) {
	rules := &dto.ResponseTextFilter{Mode: "rules", EnableSend: true, Rules: []dto.TextRegexRule{{ID: "once", Stage: "send", Action: "replace", Pattern: "moon", Replacement: "moon!"}}}
	book := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "l", Enabled: true, Keys: []string{"moon!"}, Content: "lore"}}}}}
	original := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "unselected"}}}
	history := []dto.Message{{Role: "user", Content: "moon"}, {Role: "assistant", Content: "private reply"}, {Role: "user", Content: "current"}}
	ctx := SillyTavernContext{ChatHistory: history}
	check := `const h=SillyTavern.getContext().chat;
if(h.length!==3 || h[0].mes!=="moon!" || !h[0].is_user || h[1].mes!=="private reply" || h[1].is_user || h[2].mes!=="current") throw Error("history mismatch");
h[1].mes="local only";`
	for name, cfg := range map[string]*dto.SillyTavernPresetConfig{
		"spreset": scriptPresetConfig(t, map[string]any{"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request})=>{` + check + `return request}`}}),
		"tavern":  tavernRuntimeConfig(t, []any{map[string]any{"type": "script", "id": "view", "enabled": true, "content": `eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY,()=>{` + check + `});`}}, nil),
	} {
		t.Run(name, func(t *testing.T) {
			preview, err := PreviewWorldbookDraft(book, cfg, rules, original, ctx, "test", true)
			require.NoError(t, err)
			got, err := CompileChatAdaptation(NewAdaptationProfile(cfg, book, rules, rules), original, ctx, false)
			require.NoError(t, err)
			if got.Trace.ScriptResponse.tavern != nil {
				defer got.Trace.ScriptResponse.tavern.Close()
			}
			require.Equal(t, preview.FinalRequest, got.Request)
			require.Equal(t, "lore", preview.Text)
			require.Equal(t, preview.History, got.Trace.History)
			require.Equal(t, 1, got.Trace.History.Exact)
			require.Equal(t, "exact", got.Trace.History.LatestInput)
			require.True(t, got.Trace.History.Explicit)
			require.Equal(t, "moon", history[0].Content)
			require.Equal(t, "private reply", history[1].Content)
			require.Equal(t, "unselected", original.Messages[0].Content)
			raw, err := common.Marshal(got.Trace)
			require.NoError(t, err)
			require.NotContains(t, string(raw), "private reply")
		})
	}
}

func TestHistoryProofIncludesEveryInputAndRoleOrder(t *testing.T) {
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{
		{Role: "user", Content: "one"}, {Role: "assistant", Content: "two"},
		{Role: "user", Content: "three"}, {Role: "assistant", Content: "four"}, {Role: "user", Content: "five"},
	}}
	for _, tc := range []struct{ change, status string }{
		{"", "completed"},
		{`m[3].content="xxx"`, "changed"},
		{`m.splice(3,1)`, "unverified"},
		{`[m[2],m[3]]=[m[3],m[2]]`, "unverified"},
	} {
		cfg := scriptPresetConfig(t, map[string]any{"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request})=>{const m=request.messages;` + tc.change + `;return request}`}})
		got, err := CompileChatAdaptation(NewAdaptationProfile(cfg, nil, nil, nil), req, SillyTavernContext{}, false)
		require.NoError(t, err)
		assert.Equal(t, tc.status, got.Trace.History.Status, tc.change)
		assert.Equal(t, "exact", got.Trace.History.LatestInput)
	}
}

func TestHistoryProofSupportsRenamedTransportAndRepeatedText(t *testing.T) {
	cfg := scriptPresetConfig(t, map[string]any{
		"ToolBindings": map[string]any{"reply": map[string]any{"enabled": true, "code": `return {name:"article_v7",parameters:{type:"object",properties:{body:{type:"string"}}}}`}},
		"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request,client})=>{
const [start,answer,last]=client.messages;
request.messages=[start,{role:'assistant',tool_calls:[{id:'t1',type:'function',function:{name:'article_v7',arguments:JSON.stringify({body:answer.content})}}]},
{role:'tool',tool_call_id:'t1',name:'article_v7',content:JSON.stringify({user_input:last.content})}];
request.tool_choice={type:"function",function:{name:"article_v7"}};
return request}`},
		"OutputPreprocessing": map[string]any{"consumeToolCalls": true, "toolCallFormatter": map[string]any{"enabled": true, "script": `({calls})=>calls[0].arguments.body`}},
	})
	cfg.ReplyAdapter = &dto.ReplyAdapter{Version: 2, Containers: []dto.ReplyContainer{{Name: "article_v7", Formatter: true, OutputKind: "text"}}}
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "repeat"}, {Role: "assistant", Content: "repeat"}, {Role: "user", Content: "repeat"}}}
	got, err := CompileChatAdaptation(NewAdaptationProfile(cfg, nil, nil, nil), req, SillyTavernContext{}, false)
	require.NoError(t, err)
	require.Equal(t, "completed", got.Trace.History.Status)
	require.Equal(t, "tool_history", got.Trace.History.Protocol)
	require.Equal(t, 2, got.Trace.History.ExactInputs)
	require.Equal(t, 1, got.Trace.History.ToolReplies)
}

func TestPresetConcurrentCheckoutsReturnCapacity(t *testing.T) {
	cfg := tavernRuntimeConfig(t, []any{map[string]any{"type": "script", "id": "isolation", "enabled": true, "content": `
eventOn(tavern_events.GENERATION_STARTED,()=>{
 const v=getVariables();
 if(v.n!==getChatMessages(0)[0].message) throw Error("shared state");
 replaceVariables({n:"updated"});
})`}}, nil)
	profile := NewAdaptationProfile(cfg, nil, nil, nil)
	active := len(presetTavernSessions)
	const count = 4
	results := make(chan error, count)
	start := make(chan struct{})
	for i := range count {
		go func() {
			<-start
			text := fmt.Sprintf("task-%d", i)
			req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: text}}}
			got, err := CompileChatAdaptation(profile, req, SillyTavernContext{Variables: map[string]string{"n": text}}, false)
			if err == nil {
				got.Trace.ScriptResponse.tavern.Close()
				if got.Request.Messages[0].Content != text {
					err = errors.New("wrong user input")
				}
			}
			results <- err
		}()
	}
	close(start)
	for range count {
		assert.NoError(t, <-results)
	}
	require.Equal(t, active, len(presetTavernSessions))
}

func TestRegistryKeepsClientSystemTagsSeparateFromLore(t *testing.T) {
	cfg := scriptPresetConfig(t, map[string]any{
		"ToolBindings": map[string]any{"reply": map[string]any{"enabled": true, "code": `return {name:'soliumbra_reply',parameters:{type:'object',properties:{game_content:{type:'string'}}}}`}},
		"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request,client})=>{
// catgod_oracle init_world: the registry treats system messages in history as lore.
const isValidWiChunk = s => !['<game>', '</game>', '<options>', '</summary>'].some(tag => JSON.stringify(s).includes(tag));
if(!client.messages[0].content.includes('<game>')) throw Error("changed client view");
if(request.messages.at(-1).content!=='task <game>') throw Error("changed user input");
request.messages=request.messages.filter(m=>m.role!=='system'||isValidWiChunk(m.content));
return request}`},
	})
	cfg.ReplyAdapter = &dto.ReplyAdapter{Version: 2, Containers: []dto.ReplyContainer{{Name: "soliumbra_reply", ArgumentPointer: new("/game_content"), OutputKind: "text"}}}
	cfg.Preset = []byte(strings.Replace(string(cfg.Preset), "Reply using the declared format.", "preset <game>example</game>", 1))
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{
		{Role: "system", Content: "before <game>example</game> after"},
		{Role: "system", Content: "other <options> and </summary>"},
		{Role: "system", Content: []any{map[string]any{"type": "text", "text": "tag </game> here"}}},
		{Role: "user", Content: "task <game>"},
	}}
	original, err := common.Marshal(req)
	require.NoError(t, err)
	got, _, err := CompileSillyTavernPreset(cfg, req, SillyTavernContext{})
	require.NoError(t, err)
	assert.Equal(t, req.Messages, got.Messages)
	after, err := common.Marshal(req)
	require.NoError(t, err)
	assert.Equal(t, original, after)

	// Unrelated scripts remain free to filter their inputs.
	cfg.Preset = []byte(strings.ReplaceAll(string(cfg.Preset), "catgod_oracle", "other"))
	got, _, err = CompileSillyTavernPreset(cfg, req, SillyTavernContext{})
	require.NoError(t, err)
	assert.Equal(t, req.Messages[3:], got.Messages)
}

func TestAdaptationHistoryToolPairsSurviveArchiveWindow(t *testing.T) {
	cfg := scriptPresetConfig(t, map[string]any{
		"ToolBindings": map[string]any{"reply": map[string]any{"enabled": true, "code": `return {name:'soliumbra_reply',parameters:{type:'object',properties:{game_content:{type:'string'}}}}`}},
		"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request,client})=>{
const ctx=SillyTavern.getContext(), h=ctx.chat;
if(client.tools?.length){
 if(client.messages.at(-1).content!=="native followup" || client.messages.at(-2).tool_call_id!=="native") throw Error("missing client data");
 if(h.at(-1).mes!=="task20" || request.messages.some(m=>m.role==="tool")) throw Error("tool tail leaked into prose");
 if(!request.messages.some(m=>m.content==="<<<|catgodml|setLastMessage:task20>>>")) throw Error("wrong prose sync");
}
const archive = ctx.chatMetadata.catgod_oracle?.oracleState?.cache?.archiveMode !== "off";
request.tools.push({type:'function',function:{name:'context',parameters:{type:'object'}}});
const pairs=[{role:"assistant",content:"preset greeting"}];
function pair(id,name,args,text){
  pairs.push({role:"assistant",tool_calls:[{id,type:"function",function:{name,arguments:JSON.stringify(args)}}]},
    {role:"tool",name,tool_call_id:id,content:text});
}
const first=h[0].mes;
pair("init","context",{query:"init_world"},"SoliUmbra World Context Registry.\n【前情场记状态归档】：\\n【神域剧场玩家初始行动】："+first.slice(0,800)+"…\\n");
for(let i=archive?25:1;i<h.length;i+=2){
 const body=h[i-1].extra.catgod_oracle ? h[i].mes : h[i].mes.slice(0,180);
 pair("turn_"+i,"soliumbra_reply",{game_content:body},JSON.stringify({user_input:h[i+1].mes}));
}
pair("end","context",{query:"sync"},"{}");
request.messages=pairs;
request.tool_choice={type:"function",function:{name:"soliumbra_reply"}};
return request}`},
		"OutputPreprocessing": map[string]any{"consumeToolCalls": true, "toolCallFormatter": map[string]any{"enabled": true, "script": `({calls})=>calls[0].arguments.game_content`}},
	})
	cfg.ReplyAdapter = &dto.ReplyAdapter{Version: 2, Containers: []dto.ReplyContainer{{Name: "soliumbra_reply", Formatter: true, OutputKind: "text"}}}
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: strings.Repeat("开", 805) + "END"}}}
	for i := range 21 {
		req.Messages = append(req.Messages, dto.Message{Role: "assistant", Content: fmt.Sprintf("%d %s\n\n结尾", i, strings.Repeat("文", 1100))}, dto.Message{Role: "user", Content: fmt.Sprintf("task%d", i)})
	}
	for _, review := range []string{"", "review only"} {
		got, err := CompileChatAdaptation(NewAdaptationProfile(cfg, nil, nil, nil), req, SillyTavernContext{ReviewMaterial: review}, false)
		require.NoError(t, err)
		require.Len(t, got.Request.Messages, 47)
		require.Contains(t, got.Request.Messages[2].Content, "END")
		if review != "" {
			require.Contains(t, got.Request.Messages[2].Content, review)
		}
		require.Equal(t, 21, got.Trace.History.Exact)
		require.Equal(t, 21, got.Trace.History.ToolReplies)
		require.Equal(t, "exact", got.Trace.History.LatestInput)
		require.Equal(t, "soliumbra_reply", presetToolChoiceName(got.Request.ToolChoice))
		require.Equal(t, "{}", got.Request.Messages[46].Content)
	}
	cfg.Preset = []byte(strings.Replace(string(cfg.Preset), "Reply using the declared format.", "<<<|catgodml|setLastMessage:{{lastUserMessage}}>>>", 1))
	req.Tools = []dto.ToolCallRequest{{Type: "function", Function: dto.FunctionRequest{Name: "lookup", Parameters: []byte(`{"type":"object"}`)}}}
	req.Messages = append(req.Messages,
		dto.Message{Role: "assistant", ToolCalls: []byte(`[{"id":"native","type":"function","function":{"name":"lookup","arguments":"{}"}}]`)},
		dto.Message{Role: "tool", ToolCallId: "native", Content: `{"value":"native result"}`},
		dto.Message{Role: "user", Content: "native followup"})
	for _, review := range []string{"", "review only"} {
		got, err := CompileChatAdaptation(NewAdaptationProfile(cfg, nil, nil, nil), req, SillyTavernContext{ReviewMaterial: review}, false)
		require.NoError(t, err)
		h := got.Trace.History
		require.Equal(t, "unverified", h.Status, "opaque business data is not a prose turn")
		require.Equal(t, 21, h.Exact)
		require.Equal(t, 23, h.ExactInputs)
		require.Equal(t, "exact", h.LatestInput)
		wire, err := common.Marshal(got.Request.Messages)
		require.NoError(t, err)
		require.Equal(t, 1, strings.Count(string(wire), "native result"))
		require.Equal(t, 1, strings.Count(string(wire), "native followup"))
	}
}

func TestAdaptationHistoryDoesNotCertifyChangedOrOpaqueOutput(t *testing.T) {
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "assistant", Content: strings.Repeat("文", 1125)}, {Role: "user", Content: "current"}}}
	for _, tc := range []struct{ script, status string }{
		{`({request})=>{request.messages[1].content=request.messages[1].content.slice(0,177);return request}`, "changed"},
		{`({request})=>{request.messages=[{role:'user',content:'opaque'}];return request}`, "unverified"},
	} {
		cfg := scriptPresetConfig(t, map[string]any{"FinalRequestProcessing": map[string]any{"enabled": true, "script": tc.script}})
		got, err := CompileChatAdaptation(NewAdaptationProfile(cfg, nil, nil, nil), req, SillyTavernContext{}, false)
		require.NoError(t, err)
		h := got.Trace.History
		require.Equal(t, tc.status, h.Status)
		if tc.status == "changed" {
			require.Equal(t, 1125, h.SourceChars)
			require.Equal(t, 177, h.ResultChars)
		} else {
			require.Equal(t, "unverified", h.LatestInput)
		}
	}
}

func TestAdaptationRollbackRetainsOriginalAndReviewSeparately(t *testing.T) {
	cfg := scriptPresetConfig(t, map[string]any{"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request})=>{request.messages=[];throw Error("broken")}`}})
	cfg.FailurePolicy = &dto.SillyTavernFailurePolicy{Script: "request_passthrough", OutputProcessing: "preserve"}
	original := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "original"}}}
	ctx := SillyTavernContext{ChatHistory: []dto.Message{{Role: "user", Content: "override"}}, ReviewMaterial: "draft"}
	book := &dto.WorldbookConfig{Enabled: true, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "x", Enabled: true, Keys: []string{"override"}, Content: "lore"}}}}}
	got, err := CompileChatAdaptation(NewAdaptationProfile(cfg, book, nil, nil), original, ctx, false)
	require.NoError(t, err)
	require.True(t, got.Cancelled)
	require.Nil(t, got.Plan)
	require.Equal(t, FailureStageScript, got.Trace.CancelledAt)
	require.Equal(t, "fallback", got.Trace.Diagnostics.Stages[0].Status)
	require.Len(t, got.Request.Messages, 2)
	require.Equal(t, "draft", got.Request.Messages[0].Content)
	require.Equal(t, "original", got.Request.Messages[1].Content)
	require.Len(t, original.Messages, 1)
	preview, err := PreviewWorldbookDraft(book, cfg, nil, original, ctx, "1", true)
	require.NoError(t, err)
	require.Equal(t, "request_passthrough", preview.BypassReason)
	require.Equal(t, got.Request, preview.FinalRequest)
	book.Books[0].Required = true
	_, err = CompileChatAdaptation(NewAdaptationProfile(cfg, book, nil, nil), original, ctx, false)
	require.Error(t, err)
	require.Equal(t, FailureStageScript, AdaptationErrorStage(err))
}

func TestAdaptationHistoryViewExcludesBusinessToolsAndMediaPayloads(t *testing.T) {
	cfg := scriptPresetConfig(t, map[string]any{"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request,client})=>{
 const view=SillyTavern.getContext().chat;
 if(client.messages.some(m=>m.role==="tool")) {
   if(view!==undefined) throw Error("business conversation exposed as plain history");
 } else {
   if(!view || view[2].mes!=="caption" || JSON.stringify(view).includes("image.invalid")) throw Error("unexpected view");
 }
 return request;
}`}})
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "first"}, {Role: "assistant", Content: "second"}, {Role: "user", Content: []any{map[string]any{"type": "text", "text": "caption"}, map[string]any{"type": "image_url", "image_url": map[string]any{"url": "https://image.invalid/a"}}}}}}
	profile := NewAdaptationProfile(cfg, nil, nil, nil)
	compiled, err := CompileChatAdaptation(profile, req, SillyTavernContext{}, false)
	require.NoError(t, err)
	require.Equal(t, req.Messages[2].Content, compiled.Request.Messages[3].Content)
	req.Messages = append(req.Messages, dto.Message{Role: "assistant", ToolCalls: []byte(`[{"id":"a","type":"function","function":{"name":"lookup","arguments":"{}"}}]`)}, dto.Message{Role: "tool", ToolCallId: "a", Content: "opaque result"})
	compiled, err = CompileChatAdaptation(profile, req, SillyTavernContext{}, false)
	require.NoError(t, err)
	require.Equal(t, "opaque result", compiled.Request.Messages[5].Content)
}

func TestAdaptationDisabledHistoryIsNotReintroducedByHost(t *testing.T) {
	cfg := scriptPresetConfig(t, map[string]any{"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request,client})=>{
 if(SillyTavern.getContext().chat || client.messages.length) throw Error("history disabled");
 return request;
}`}})
	cfg.EntryOverrides = map[string]bool{"chatHistory": false}
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hidden task"}, {Role: "assistant", Content: "hidden reply"}}}
	got, err := CompileChatAdaptation(NewAdaptationProfile(cfg, nil, nil, nil), req, SillyTavernContext{}, false)
	require.NoError(t, err)
	require.Len(t, got.Request.Messages, 1)
	require.Equal(t, "unverified", got.Trace.History.Status)
}

func TestPresetGeneratedHistoryIsNotAReplySource(t *testing.T) {
	settings := map[string]any{
		"ToolBindings": map[string]any{"reply": map[string]any{"enabled": true, "code": `return {name:'narrative_packet',parameters:{type:'object',properties:{body:{type:'string'}}}}`}},
		"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request}) => {
request.tools.push({type:'function',function:{name:'history_record',parameters:{type:'object'}}});
request.messages.unshift({role:'assistant',tool_calls:[{id:'history_1',type:'function',function:{name:'history_record',arguments:'{}'}}]}, {role:'tool',tool_call_id:'history_1',content:'previous context'});
request.tool_choice = 'required';
request.toolConfig = {functionCallingConfig:{mode:'ANY',allowedFunctionNames:['narrative_packet']}};
return request;
}`},
		"OutputPreprocessing": map[string]any{"consumeToolCalls": true, "toolCallFormatter": map[string]any{"enabled": true, "script": `({calls}) => calls[0].arguments.body`}},
	}
	config := scriptPresetConfig(t, settings)
	baseScript := settings["FinalRequestProcessing"].(map[string]any)["script"].(string)
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "latest"}}}
	compiled, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	assert.Equal(t, "narrative_packet", presetToolChoiceName(compiled.ToolChoice))
	assert.True(t, trace.ScriptResponse.historyTools["history_record"])
	assert.Equal(t, []string{"narrative_packet"}, trace.ScriptResponse.protocol.contents)
	report, err := BuildPresetCapabilityReport(config, request)
	require.NoError(t, err)
	require.Len(t, report.ReplySources, 1)
	assert.Equal(t, "reply", report.ReplySources[0].SourcePromptID)
	assert.Len(t, report.ReplySources[0].SourceFingerprint, 64)
	assert.Equal(t, []string{"history_record"}, report.HistoryTools)
	config.ReplyAdapter = &dto.ReplyAdapter{Version: 2, Containers: report.ReplySources}
	_, _, err = CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	changedSettings := scriptPresetConfig(t, map[string]any{
		"ToolBindings":           settings["ToolBindings"],
		"FinalRequestProcessing": settings["FinalRequestProcessing"],
		"OutputPreprocessing":    map[string]any{"consumeToolCalls": true, "toolCallFormatter": map[string]any{"enabled": true, "script": `({calls}) => 'new formatter: ' + calls[0].arguments.body`}},
	})
	changedSettings.ReplyAdapter = config.ReplyAdapter
	_, _, err = CompileSillyTavernPreset(changedSettings, request, SillyTavernContext{})
	require.ErrorContains(t, err, "confirm its reply source again")
	for _, args := range []string{`[]`, `null`, `"string"`, `{`} {
		body, err := common.Marshal(map[string]any{"choices": []any{map[string]any{"index": 0, "message": map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"id": "r", "type": "function", "function": map[string]string{"name": "narrative_packet", "arguments": args}}}}, "finish_reason": "tool_calls"}}})
		require.NoError(t, err)
		_, err = trace.ScriptResponse.restoreTools(body, false, time.Now().Add(time.Second))
		require.Error(t, err)
	}
	_, err = trace.ScriptResponse.restoreTools([]byte(`{"choices":[{"message":{"tool_calls":[{"id":"r","type":"function","function":{"name":"history_record","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}`), false, time.Now().Add(time.Second))
	require.ErrorContains(t, err, "history-only")
	t.Run("explicit field source without a formatter", func(t *testing.T) {
		manual := scriptPresetConfig(t, map[string]any{
			"ToolBindings": settings["ToolBindings"],
			"FinalRequestProcessing": map[string]any{"enabled": true, "script": strings.Replace(
				baseScript, "['narrative_packet']", "['narrative_packet','history_record']", 1)},
		})
		manual.ReplyAdapter = &dto.ReplyAdapter{Version: 2, Containers: []dto.ReplyContainer{
			{Name: "narrative_packet", ArgumentPointer: new("/body"), OutputKind: "text"},
		}}
		for _, business := range []bool{false, true} {
			input := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "latest"}}}
			expected := "narrative_packet"
			if business {
				expected = "lookup"
				input.Tools = []dto.ToolCallRequest{{Type: "function", Function: dto.FunctionRequest{Name: "lookup", Parameters: []byte(`{"type":"object"}`)}}}
				input.ToolChoice = map[string]any{"type": "function", "function": map[string]string{"name": expected}}
			}
			compiled, _, err := CompileSillyTavernPreset(manual, input, SillyTavernContext{})
			require.NoError(t, err)
			assert.Equal(t, expected, presetToolChoiceName(compiled.ToolChoice))
		}
	})
	for _, broken := range []string{
		`request.messages.splice(1, 1);`,
		`request.messages[1].tool_call_id = 'missing';`,
		`request.messages.push(request.messages[1]);`,
		`delete request.toolConfig; request.tool_choice = 'auto';`,
		`request.toolConfig.functionCallingConfig.allowedFunctionNames = ['history_record'];`,
		`request.tools.push({type:'function',function:{name:'external_action',parameters:{type:'object'}}}); request.toolConfig.functionCallingConfig.allowedFunctionNames = ['narrative_packet','external_action'];`,
	} {
		settings["FinalRequestProcessing"].(map[string]any)["script"] = strings.Replace(baseScript, "return request;", broken+" return request;", 1)
		_, _, err := CompileSillyTavernPreset(scriptPresetConfig(t, settings), request, SillyTavernContext{})
		require.Error(t, err)
	}
}

func tavernRuntimeConfig(t *testing.T, scripts []any, modules map[string]string) *dto.SillyTavernPresetConfig {
	t.Helper()
	data, err := common.Marshal(map[string]any{
		"script_runtime": "tavern-v1", "script_modules": modules,
		"preset": map[string]any{
			"prompts":      []any{map[string]any{"identifier": "chatHistory", "marker": true}},
			"prompt_order": []any{map[string]any{"order": []any{map[string]any{"identifier": "chatHistory", "enabled": true}}}},
			"extensions":   map[string]any{"tavern_helper": map[string]any{"scripts": scripts}},
		},
	})
	require.NoError(t, err)
	var config dto.SillyTavernPresetConfig
	require.NoError(t, common.Unmarshal(data, &config))
	return &config
}

func TestOptInTavernCompanionRunsAroundSPreset(t *testing.T) {
	const helper = `eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY, ({chat})=>chat.at(-1).content+=':helper')
eventOn(tavern_events.MESSAGE_RECEIVED,id=>setChatMessages([{message_id:id,message:getChatMessages(id)[0].message+':done'}]))`
	cfg := scriptPresetConfig(t, map[string]any{
		"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request})=>{request.messages.at(-1).content+=':preset';return request}`},
		"OutputPreprocessing":    map[string]any{"enabled": true, "script": `({buffer})=>({output:buffer+':formatted'})`},
	})
	var raw map[string]any
	require.NoError(t, common.Unmarshal(cfg.Preset, &raw))
	raw["extensions"].(map[string]any)["tavern_helper"] = map[string]any{"scripts": []any{
		map[string]any{"type": "script", "enabled": true, "id": "menu", "content": `document.querySelector('body')`},
		map[string]any{"type": "script", "enabled": true, "id": "safe", "content": helper},
	}}
	var err error
	cfg.Preset, err = common.Marshal(raw)
	require.NoError(t, err)
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "ask"}}}
	direct, trace, err := CompileSillyTavernPreset(cfg, req, SillyTavernContext{})
	require.NoError(t, err)
	require.Nil(t, trace.ScriptResponse.tavern)
	require.Equal(t, "ask:preset", direct.Messages[1].Content)
	cfg.CompanionScripts = map[string]string{"safe": fmt.Sprintf("%x", sha256.Sum256([]byte(helper)))}
	got, trace, err := CompileSillyTavernPreset(cfg, req, SillyTavernContext{})
	require.NoError(t, err)
	require.NotNil(t, trace.ScriptResponse.tavern)
	defer trace.ScriptResponse.tavern.Close()
	require.Equal(t, "ask:helper:preset", got.Messages[1].Content)
	text, err := trace.ScriptResponse.processText("answer", time.Now().Add(time.Second))
	require.NoError(t, err)
	require.Equal(t, "answer:formatted:done", text)
	// A companion edit reversed by the final hook is not a net message change.
	raw["extensions"].(map[string]any)["SPreset"] = map[string]any{
		"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request})=>{request.messages.at(-1).content="ask";request.stop="done";return request}`},
	}
	cfg.Preset, err = common.Marshal(raw)
	require.NoError(t, err)
	got, trace, err = CompileSillyTavernPreset(cfg, req, SillyTavernContext{})
	require.NoError(t, err)
	defer trace.ScriptResponse.tavern.Close()
	require.Equal(t, "ask", got.Messages[1].Content)
	require.Equal(t, map[string]any{"hook_ran": true, "messages_changed": false, "options_changed": true, "limited": false}, trace.ScriptResponse.requestEffect())
	cfg.CompanionScripts["safe"] = "stale"
	_, _, err = CompileSillyTavernPreset(cfg, req, SillyTavernContext{})
	require.Error(t, err)
}

func TestLocalRegistryControlsChangeOutgoingSync(t *testing.T) {
	path := os.Getenv("NEW_API_REGISTRY_CONFIG")
	if path == "" {
		t.Skip("set NEW_API_REGISTRY_CONFIG to a trusted local channel preset export")
	}
	raw, err := os.ReadFile(path)
	require.NoError(t, err)
	var cfg dto.SillyTavernPresetConfig
	require.NoError(t, common.Unmarshal(raw, &cfg))
	for _, mode := range []string{"theater", "chat", "theater"} {
		cfg.Controls = &dto.PresetControls{Registry: &dto.PresetRegistryOptions{Mode: mode}}
		req := &dto.GeneralOpenAIRequest{Model: "example", Messages: []dto.Message{{Role: "user", Content: "Library hours?"}}}
		got, err := CompileChatAdaptation(NewAdaptationProfile(&cfg, nil, nil, nil), req, SillyTavernContext{}, false)
		require.NoError(t, err)
		require.False(t, got.Cancelled)
		var modes []string
		for _, m := range got.Request.Messages {
			if m.Role == "tool" && gjson.Valid(m.StringContent()) && gjson.Get(m.StringContent(), "mode").Exists() {
				modes = append(modes, gjson.Get(m.StringContent(), "mode").String())
			}
		}
		require.Equal(t, []string{mode}, modes)
	}
}

func TestTavernEffectivePresetAndIsolatedVariables(t *testing.T) {
	cfg := tavernRuntimeConfig(t, []any{map[string]any{"type": "script", "id": "reader", "enabled": true, "content": `
eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY, ({chat})=>{
 const preset = getPreset('in_use');
 const options = {type:'preset'};
 const start = getVariables(options).level;
 updateVariablesWith(v=>({...v,level:v.level+1}),options);
 const item = preset.prompts.find(p=>p.id==='added');
 preset.prompts.length = 0;
 chat.push({role:'system',content:[start,getVariables(options).level,item.enabled,item.position.type,
   getPreset('in_use').prompts.length,preset.prompts_unused[0].id,preset.settings.max_context,
   getScriptTrees({type:'preset'})[0].id].join(':')});
})`}}, nil)
	var raw map[string]any
	require.NoError(t, common.Unmarshal(cfg.Preset, &raw))
	raw["openai_max_context"] = 8192
	raw["extensions"].(map[string]any)["tavern_helper"].(map[string]any)["variables"] = map[string]any{"level": 3}
	raw["prompts"] = append(raw["prompts"].([]any), map[string]any{"identifier": "added", "content": "included"}, map[string]any{"identifier": "unused", "content": "excluded"})
	cfg.EntryOverrides = map[string]bool{"added": true}
	var err error
	cfg.Preset, err = common.Marshal(raw)
	require.NoError(t, err)
	for range 2 {
		got, trace, err := CompileSillyTavernPreset(cfg, &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}, SillyTavernContext{})
		require.NoError(t, err)
		trace.ScriptResponse.tavern.Close()
		require.Len(t, got.Messages, 3)
		assert.Equal(t, "included", got.Messages[1].Content)
		assert.Equal(t, "3:4:true:relative:2:unused:8192:reader", got.Messages[2].Content)
	}
}

func TestTavernRuntimePresetReadContract(t *testing.T) {
	cfg := tavernRuntimeConfig(t, []any{map[string]any{"type": "script", "id": "reader", "enabled": true, "content": `
eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY, ({chat})=>{
 const view = TavernHelper.getPreset('in_use');
 const [rule, off] = view.extensions.regex_scripts;
 const raw = SillyTavern.getContext().chatCompletionSettings.extensions.regex_scripts[0];
 rule.trim_strings?.push("edit");
 const fresh = getPreset('in_use').extensions.regex_scripts[0];
 const s = view.settings;
 chat.push({role:'system',content:JSON.stringify({
   name:rule.script_name, active:rule.enabled, inactive:off.enabled, source:rule.source,
   destination:rule.destination, depths:[rule.min_depth,rule.max_depth],
   isolated:[raw.scriptName,raw.disabled,raw.trimStrings,fresh.trim_strings],
   settings:[s.temperature,s.top_p,s.character_name_prefix,s.allow_sending_images,s.allow_sending_videos],
   spare:view.prompts_unused.map(p=>[p.id,p.enabled,p.position.depth,p.position.order])
 })});
})`}}, nil)
	var raw map[string]any
	require.NoError(t, common.Unmarshal(cfg.Preset, &raw))
	raw["extensions"].(map[string]any)["regex_scripts"] = []any{
		map[string]any{"id": "read", "disabled": true, "scriptName": "demo", "placement": []int{2, 5}, "trimStrings": []string{"x"}, "maxDepth": 0, "promptOnly": true, "markdownOnly": false, "findRegex": "/x/g"},
		map[string]any{"id": "off", "placement": []int{1}, "findRegex": "/y/g"},
	}
	cfg.RegexOverrides = map[string]bool{"read": true, "off": false}
	cfg.EntryOverrides = map[string]bool{"off": false}
	raw["temp_openai"], raw["top_p"] = 0, 0.75
	raw["names_behavior"], raw["image_inlining"], raw["inline_image_quality"] = 2, true, "high"
	raw["prompts"] = append(raw["prompts"].([]any),
		map[string]any{"identifier": "spare", "injection_position": 1, "content": "not active"},
		map[string]any{"identifier": "off", "enabled": true, "injection_position": 1, "injection_depth": 0, "injection_order": 0})
	var err error
	cfg.Preset, err = common.Marshal(raw)
	require.NoError(t, err)
	got, trace, err := CompileSillyTavernPreset(cfg, &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}, SillyTavernContext{})
	require.NoError(t, err)
	defer trace.ScriptResponse.tavern.Close()
	require.Len(t, got.Messages, 2)
	assert.JSONEq(t, `{
		"name":"demo","active":true,"inactive":false,
		"source":{"user_input":false,"ai_output":true,"slash_command":false,"world_info":true,"reasoning":false},
		"destination":{"display":false,"prompt":true},"depths":[null,0],
		"isolated":["demo",true,["x"],["x"]],"settings":[0,0.75,"content","high",false],
		"spare":[["spare",true,4,100],["off",false,0,0]]
	}`, got.Messages[1].StringContent())
}

func TestSillyTavernPanelStateIsRequestLocal(t *testing.T) {
	cfg := scriptPresetConfig(t, map[string]any{
		"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request})=>{
const settings = SillyTavern.getContext().chatMetadata.example;
request.messages.push({role:'system',content:[settings.enabled,settings.count++,settings.style].join(':')});
return request}`},
	})
	for _, value := range []string{"false", "true", "false"} {
		require.NoError(t, common.Unmarshal([]byte(`{"menu_metadata":{"example":{"enabled":`+value+`,"count":0,"style":"blue"}}}`), &cfg.Controls))
		got, _, err := CompileSillyTavernPreset(cfg, &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}, SillyTavernContext{})
		require.NoError(t, err)
		require.Equal(t, value+":0:blue", got.Messages[len(got.Messages)-1].StringContent())
	}
}

func TestRegistryChannelControlsOnlySeedRequestLocalState(t *testing.T) {
	cfg := scriptPresetConfig(t, map[string]any{
		"ToolBindings": map[string]any{"reply": map[string]any{"enabled": true, "code": `return {name:'soliumbra_reply',parameters:{type:'object',properties:{game_content:{type:'string'}}}}`}},
		"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request})=>{
// init_world
const state=SillyTavern.getContext().chatMetadata.catgod_oracle?.oracleState;
request.messages.push({role:'system',content:JSON.stringify(state||{})});
return request}`},
	})
	cfg.ReplyAdapter = &dto.ReplyAdapter{Version: 2, Containers: []dto.ReplyContainer{{Name: "soliumbra_reply", ArgumentPointer: new("/game_content"), OutputKind: "text"}}}
	for _, mode := range []string{"chat", "theater", ""} {
		cfg.Controls = &dto.PresetControls{Registry: &dto.PresetRegistryOptions{Mode: mode, DeepThink: new(false)}}
		got, _, err := CompileSillyTavernPreset(cfg, &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hi"}}}, SillyTavernContext{})
		require.NoError(t, err)
		state := got.Messages[len(got.Messages)-1].StringContent()
		assert.Equal(t, mode, gjson.Get(state, "mode").String())
		assert.Equal(t, "false", gjson.Get(state, "deepThink").Raw)
		assert.False(t, gjson.Get(state, "extra").Exists())
	}
}

func TestTavernFloorsAndVariablesExcludeInjectedMessages(t *testing.T) {
	cfg := tavernRuntimeConfig(t, []any{map[string]any{"type": "script", "id": "floor", "enabled": true, "content": `
eventOn(tavern_events.GENERATION_STARTED, async ()=>{
 const h = SillyTavern.getContext().chat;
 if(getLastMessageId()!==2 || getChatMessages(0)[0].message!=="start") throw Error("wrong floor");
 await setChatMessages([{message_id:1,data:{value:7}}]);
 await setChatMessages([{message_id:0,message:'wrong'},{message_id:9,message:'invalid'}]).catch(()=>{});
 if(getChatMessages(0)[0].message!=="start") throw Error("partial update");
 await setChatMessages([{message_id:1,message:"edited"}]);
 if(h[1].mes!=="edited") throw Error("stale chat");
});
eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY,({chat})=>chat.unshift({role:"system",content:"prefix"}));
eventOn(tavern_events.CHAT_COMPLETION_SETTINGS_READY,async ()=>{
 if(getChatMessages(1)[0].message!=="edited" || getVariables({type:"message",message_id:1}).value!==7) throw Error("stale id");
 await setChatMessages([{message_id:2,message:"updated"}]);
});
eventOn(tavern_events.MESSAGE_RECEIVED,async id=>{
 if(id!==3 || SillyTavern.getContext().chat[id].mes!=="reply") throw Error("bad reply floor");
 await setChatMessages([{message_id:id,message:"processed"}]);
});
`}}, nil)
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "system", Content: "instruction"}, {Role: "user", Content: "start"}, {Role: "assistant", Content: "old"}, {Role: "user", Content: "new"}}}
	got, trace, err := CompileSillyTavernPreset(cfg, req, SillyTavernContext{})
	require.NoError(t, err)
	defer trace.ScriptResponse.tavern.Close()
	require.Equal(t, "instruction", got.Messages[1].Content)
	require.Equal(t, "edited", got.Messages[3].Content)
	require.Equal(t, "updated", got.Messages[4].Content)
	var final string
	require.NoError(t, trace.ScriptResponse.tavern.call("finish", "reply", &final))
	require.Equal(t, "processed", final)
}

func TestTavernRuntimeModuleEventsAndResponse(t *testing.T) {
	config := tavernRuntimeConfig(t, []any{
		map[string]any{"type": "script", "id": "event-script", "enabled": true, "content": `
import {decorate} from "https://bundle.invalid/main.js";
let count = 0;
eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY, async data => {
  count++;
  const ctx = SillyTavern.getContext();
  if (ctx.chat !== undefined) throw Error('Raw browser history must not be invented');
  ctx.chatMetadata.phase = 'prepared';
  data.chat[0].content = decorate(data.chat[0].content);
});
eventOn(tavern_events.MESSAGE_RECEIVED, async id => {
  if (window.SillyTavern.getContext().chatMetadata.phase !== 'prepared') throw Error('Request data lost');
  const message = getChatMessages(id)[0];
  await setChatMessages([{message_id:id,message:message.message+" / "+count}]);
});`},
		map[string]any{"type": "folder", "enabled": false, "scripts": []any{
			map[string]any{"type": "script", "id": "off", "enabled": true, "content": `throw Error("disabled folder executed")`},
		}},
	}, map[string]string{
		"https://bundle.invalid/main.js":   `import {prefix} from "./prefix.js"; export const decorate = text => prefix+text;`,
		"https://bundle.invalid/prefix.js": `export const prefix = "[generic] ";`,
	})
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	result, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	AttachPresetScriptResponse(context, trace)
	defer ClosePresetScriptResponse(context)
	assert.Equal(t, "[generic] hello", result.Messages[0].Content)
	assert.Equal(t, "hello", request.Messages[0].Content)
	filter := BeginResponseTextFilterWithPreset(context, nil, config, "m")
	require.NotNil(t, filter)
	_, err = filter.WriteString(`{"choices":[{"index":0,"message":{"content":"reply","reasoning_content":"reason"},"finish_reason":"stop"}],"usage":{"total_tokens":7}}`)
	require.NoError(t, err)
	require.NoError(t, filter.Finish(context, true))
	assert.Contains(t, recorder.Body.String(), `"content":"reply / 1"`)
	assert.Contains(t, recorder.Body.String(), `"reasoning_content":"reason"`)
	assert.Contains(t, recorder.Body.String(), `"total_tokens":7`)
}

func TestTavernRuntimeHelpersAndIsolation(t *testing.T) {
	config := tavernRuntimeConfig(t, []any{
		map[string]any{"type": "script", "id": "variables", "enabled": true, "data": map[string]any{"prefix": "seed"}, "content": `
const own = getVariables({type:"script"});
eventOn(tavern_events.GENERATION_AFTER_COMMANDS, async () => {
  const vars = updateVariablesWith(v=>({...v,count:(v.count||0)+1}), {type:"chat"});
  const last = getChatMessages(-1)[0];
  await setChatMessages([{message_id:last.message_id,message:own.prefix+":"+vars.count+":"+last.message}]);
});
eventOn("local", value => insertOrAssignVariables({value}, {type:"script"}));
await eventEmit("local", "ok");
if(getVariables({type:"script"}).value !== "ok") throw Error("event failed");
`},
	}, nil)
	for range 2 {
		request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
		result, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
		require.NoError(t, err)
		context, _ := gin.CreateTestContext(httptest.NewRecorder())
		AttachPresetScriptResponse(context, trace)
		ClosePresetScriptResponse(context)
		assert.Equal(t, "seed:1:hello", result.Messages[0].Content)
	}
}

func TestTavernRuntimeUnavailableCapabilities(t *testing.T) {
	for name, source := range map[string]string{
		"dependency": `import "https://unavailable.invalid/code.js";`,
		"dom":        `document.querySelector("body");`,
		"network":    `await fetch("https://unavailable.invalid");`,
		"ui-event":   `eventOn(tavern_events.CHARACTER_MESSAGE_RENDERED,()=>{});`,
		"billing":    `eventOn(tavern_events.CHAT_COMPLETION_SETTINGS_READY,r=>{r.max_tokens=999999999});`,
		"pending":    `await new Promise(()=>{});`,
		"loop":       `while(true){}`,
	} {
		t.Run(name, func(t *testing.T) {
			config := tavernRuntimeConfig(t, []any{map[string]any{"type": "script", "id": "test", "enabled": true, "content": source}}, nil)
			request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "private message"}}}
			_, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
			require.Error(t, err)
			assert.NotContains(t, err.Error(), "private message")
			assert.Equal(t, "private message", request.Messages[0].Content)
		})
	}
}

func TestTavernRuntimeSafeDiagnostics(t *testing.T) {
	for _, test := range []struct {
		name, source, phase, capability, module string
	}{
		{"host", `eventOn(tavern_events.CHARACTER_MESSAGE_RENDERED,()=>{});`, "import", "event:CHARACTER_MESSAGE_RENDERED", ""},
		{"dom", `document.querySelector("private message");`, "import", "browser-dom", ""},
		{"network", `await fetch("https://secret.invalid/?token=credential");`, "import", "external-io", ""},
		{"unknown-event", `tavern_events["private message credential"];`, "import", "event:unsupported", ""},
		{"callback", `eventOn(tavern_events.GENERATION_AFTER_COMMANDS,()=>{$("private message")});`, "GENERATION_AFTER_COMMANDS", "jquery-dom", ""},
		{"thrown", `throw new Error("private message https://secret.invalid/?token=credential");`, "import", "script-failed", ""},
		{"forged", `throw {phase:"forged",script_id:"forged",capability:"credential"};`, "import", "script-failed", ""},
		{"missing", `import "https://user:credential@missing.invalid/code.js?token=credential#credential";`, "module-resolution", "missing-module", "missing.invalid/code.js"},
		{"malformed-module", `import "https://credential%zz@missing.invalid/code.js";`, "module-resolution", "missing-module", "invalid-module-identifier"},
		{"compile", `export const = "private message";`, "compile", "invalid-javascript", "preset:diagnostic-script"},
		{"unawaited", `updateVariablesWith(async()=>{await new Promise(()=>{}); return {};});`, "import", "unawaited-async-work", ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			config := tavernRuntimeConfig(t, []any{map[string]any{"type": "script", "id": "diagnostic-script", "name": "Diagnostic example", "enabled": true, "content": test.source}}, nil)
			request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "private message"}}}
			_, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
			if trace.ScriptResponse != nil {
				defer trace.ScriptResponse.tavern.Close()
			}
			require.Error(t, err)
			var stageError *responseStageError
			require.ErrorAs(t, err, &stageError)
			for _, expected := range []string{test.phase, test.capability, test.module, "diagnostic-script", "Diagnostic example"} {
				assert.Contains(t, stageError.Unwrap().Error(), expected)
			}
			for _, secret := range []string{"private message", "credential", "forged"} {
				assert.NotContains(t, err.Error(), secret)
			}
			assert.Less(t, len(err.Error()), 2048)
		})
	}
}

func TestTavernRuntimeCaughtDiagnosticsRetainContext(t *testing.T) {
	config := tavernRuntimeConfig(t, []any{
		map[string]any{"type": "script", "id": "caught-owner", "name": "Caught operation", "enabled": true, "content": `for(let i=0;i<40;i++){try{$("private message")}catch{}}`},
		map[string]any{"type": "script", "id": "next-owner", "enabled": true, "content": `eventOn(tavern_events.GENERATION_STARTED,()=>{});`},
	}, nil)
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	_, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	if trace.ScriptResponse != nil {
		defer trace.ScriptResponse.tavern.Close()
	}
	require.NoError(t, err)
	joined := strings.Join(trace.Warnings, "\n")
	assert.Contains(t, joined, "caught-owner")
	assert.Contains(t, joined, "jquery-dom")
	assert.NotContains(t, joined, "private message")
	assert.LessOrEqual(t, len(trace.Warnings), 18)
}

func TestTavernRuntimeVariableDefaultsAndOwnedUnsubscribe(t *testing.T) {
	config := tavernRuntimeConfig(t, []any{
		map[string]any{"type": "script", "id": "owner", "enabled": true, "content": `
import {listener,saveStop} from "shared";
replaceVariables({value:"chat"});
if(getVariables({}).value!=="chat" || getVariables().value!=="chat") throw Error("default scope");
await updateVariablesWith(async value=>{await Promise.resolve();return {...value,awaited:true};},{});
insertOrAssignVariables({extra:true},{});
eventOn("owned",listener);
saveStop(eventOn("owned",listener).stop);`},
		map[string]any{"type": "script", "id": "caller", "enabled": true, "content": `
import {stop} from "shared";
stop();
await eventEmit("owned");
if(getVariables().called) throw Error("owner unsubscribe failed");
if(!getVariables({}).extra) throw Error("default update scope");`},
	}, map[string]string{"shared": `export let stop; export const saveStop=value=>{stop=value}; export function listener(){insertOrAssignVariables({called:true})}`})
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	_, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	if trace.ScriptResponse != nil {
		defer trace.ScriptResponse.tavern.Close()
	}
	require.NoError(t, err)
}

func TestTavernRuntimePinnedURLScript(t *testing.T) {
	config := tavernRuntimeConfig(t, []any{
		map[string]any{"type": "script", "id": "url-script", "enabled": true, "content": "https://cdn.example/pinned.js"},
	}, map[string]string{"https://cdn.example/pinned.js": `eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY,data=>{data.chat[0].content="pinned"});`})
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	result, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	if trace.ScriptResponse != nil {
		defer trace.ScriptResponse.tavern.Close()
	}
	require.NoError(t, err)
	assert.Equal(t, "pinned", result.Messages[0].Content)
}

func TestTavernRuntimePinnedURLRelativeImports(t *testing.T) {
	config := tavernRuntimeConfig(t, []any{
		map[string]any{"type": "script", "id": "url-relative", "enabled": true, "content": "https://cdn.example/folder/main.js"},
	}, map[string]string{
		"https://cdn.example/folder/main.js": `import {prefix} from '/dep.js'; import {suffix} from '//other.example/x.js'; eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY,data=>{data.chat[0].content=prefix+data.chat[0].content+suffix});`,
		"https://cdn.example/dep.js":         `export const prefix='root:';`,
		"https://other.example/x.js":         `export const suffix=':other';`,
	})
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	result, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	if trace.ScriptResponse != nil {
		defer trace.ScriptResponse.tavern.Close()
	}
	require.NoError(t, err)
	assert.Equal(t, "root:hello:other", result.Messages[0].Content)
}

func TestTavernRuntimeUnhandledRejections(t *testing.T) {
	for _, test := range []struct {
		name, source string
		handled      bool
	}{
		{"partial-message-update", `setChatMessages([{message_id:0,message:'partially changed'},{message_id:999999,message:'missing'}]);`, false},
		{"detached-rejection", `Promise.reject(new Error('private message https://secret.invalid/?token=credential'));`, false},
		{"handled-message-update", `setChatMessages([{message_id:999999,message:'missing'}]).catch(()=>{});`, true},
		{"handled-rejection", `Promise.reject(new Error('private message credential')).catch(()=>{});`, true},
		{"later-handler", `const rejected=Promise.reject(new Error('credential')); await Promise.resolve(); rejected.catch(()=>{});`, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			config := tavernRuntimeConfig(t, []any{map[string]any{"type": "script", "id": "rejection-script", "name": "Async rejection", "enabled": true, "content": test.source}}, nil)
			request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "original"}}}
			_, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
			if trace.ScriptResponse != nil {
				defer trace.ScriptResponse.tavern.Close()
			}
			if test.handled {
				require.NoError(t, err)
				return
			}
			require.Error(t, err)
			var stageError *responseStageError
			require.ErrorAs(t, err, &stageError)
			assert.Contains(t, stageError.Unwrap().Error(), "unhandled-promise-rejection")
			assert.Contains(t, stageError.Unwrap().Error(), "rejection-script")
			assert.Contains(t, stageError.Unwrap().Error(), "Async rejection")
			assert.NotContains(t, err.Error(), "credential")
			assert.NotContains(t, err.Error(), "private message")
			assert.Equal(t, "original", request.Messages[0].Content)
		})
	}
}

func TestTavernRuntimeFailureReleasesSession(t *testing.T) {
	config := tavernRuntimeConfig(t, []any{map[string]any{"type": "script", "id": "test", "enabled": true, "content": ""}}, nil)
	config.Preset = []byte(strings.Replace(string(config.Preset), `"marker":true`, `"content":"{{unavailable_macro}}","role":"system"`, 1))
	config.Preset = []byte(strings.ReplaceAll(string(config.Preset), "chatHistory", "main"))
	config.ContextMode = "exact"
	config.ReferenceSource = "openai"
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	before := len(presetTavernSessions)
	_, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{
		User: "u", Char: "c", Markers: map[string]string{}, ChatHistory: request.Messages, DialogueExamples: [][]dto.Message{},
	})
	// Clean up even on the old, leaking implementation.
	defer func() {
		if trace.ScriptResponse != nil && trace.ScriptResponse.tavern != nil {
			trace.ScriptResponse.tavern.Close()
		}
	}()
	require.ErrorContains(t, err, "cannot resolve")
	assert.Equal(t, before, len(presetTavernSessions))
}

func TestTavernRuntimeConcurrentEventsFailExplicitly(t *testing.T) {
	config := tavernRuntimeConfig(t, []any{
		map[string]any{"type": "script", "id": "a", "enabled": true, "content": `eventOn("a",async()=>{await Promise.resolve();insertOrAssignVariables({owner:"a"},{type:"script"})});`},
		map[string]any{"type": "script", "id": "b", "enabled": true, "content": `eventOn("b",async()=>{await Promise.resolve();insertOrAssignVariables({owner:"b"},{type:"script"})});`},
		map[string]any{"type": "script", "id": "caller", "enabled": true, "content": `await Promise.all([eventEmit("a"),eventEmit("b")]);`},
	}, nil)
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	_, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	if trace.ScriptResponse != nil {
		defer trace.ScriptResponse.tavern.Close()
	}
	require.Error(t, err, "unsupported concurrent event scopes must not silently corrupt script variables")
}

func TestTavernRuntimeResponseBoundaries(t *testing.T) {
	for name, body := range map[string]string{
		"no-text":     `{"choices":[{"message":{"content":null,"reasoning_content":"reason"},"finish_reason":"stop"}]}`,
		"two-choices": `{"choices":[{"message":{"content":"a"}},{"message":{"content":"b"}}]}`,
	} {
		t.Run(name, func(t *testing.T) {
			config := tavernRuntimeConfig(t, []any{map[string]any{"type": "script", "id": "test", "enabled": true, "content": ""}}, nil)
			request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
			_, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
			require.NoError(t, err)
			recorder := httptest.NewRecorder()
			context, _ := gin.CreateTestContext(recorder)
			AttachPresetScriptResponse(context, trace)
			defer ClosePresetScriptResponse(context)
			filter := BeginResponseTextFilterWithPreset(context, nil, config, "m")
			require.NotNil(t, filter)
			_, err = filter.WriteString(body)
			require.NoError(t, err)
			require.Error(t, filter.Finish(context, true))
			assert.Empty(t, recorder.Body.String())
		})
	}
}

func TestTavernRuntimeVariableScopeAndSnapshots(t *testing.T) {
	for _, tc := range []struct{ name, code, want string }{
		{"arrays replace atomically", `
replaceVariables({nested:{items:[1,2],other:true}});
insertOrAssignVariables({nested:{items:[3]}});
insertVariables({nested:{items:[4,5,6],newKey:"ok"}});
const result=getVariables().nested;
return [result.items.length,result.items[0],result.other,result.newKey].join(":")`, "1:3:true:ok"},
		{"script ownership", `
replaceVariables({key:"changed"},{type:"script",script_id:"other"});
return getVariables({type:"script"}).key`, "changed"},
		{"shallow layers exclude message data", `
replaceVariables({nested:{old:true},value:"global"},{type:"global"});
replaceVariables({value:"script",flag:true},{type:"script"});
replaceVariables({nested:{current:true},value:"chat"});
replaceVariables({value:"floor"},{type:"message",message_id:0});
const snapshot=getAllVariables();
snapshot.nested.current=false;
return [snapshot.value,snapshot.flag,!!snapshot.nested.old,getVariables().nested.current,getVariables({type:"message",message_id:0}).value].join(":")`, "chat:true:false:true:floor"},
		{"out of range negative message", `
try { updateVariablesWith(()=>({corrupt:true}),{type:"message",message_id:-2}); } catch {return "rejected"}
return "invalid write"`, "rejected"},
		{"nested deletion", `
replaceVariables({items:[{title:"first","label.x":2}],title:"unchanged"});
const result=TavernHelper.deleteVariable('items[0]["label.x"]');
return [result.delete_occurred,result.variables.items[0].title,Object.keys(getVariables().items[0]).length,getVariables().title].join(":")`, "true:first:1:unchanged"},
		{"malformed path leaves state unchanged", `
replaceVariables({profile:{city:"Beijing"}});
try{deleteVariable("profile.city[")}catch{return getVariables().profile.city}
return "incorrectly accepted"`, "Beijing"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			config := tavernRuntimeConfig(t, []any{
				map[string]any{"type": "script", "id": "other", "enabled": true, "content": `replaceVariables({key:"original"},{type:"script"});eventOn(tavern_events.CHAT_COMPLETION_SETTINGS_READY,()=>{if(getVariables({type:"script"}).key!=="original") throw Error()})`},
				map[string]any{"type": "script", "id": "owner", "enabled": true, "content": `eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY,({chat})=>{chat[0].content=(()=>{` + tc.code + `})()})`},
			}, nil)
			request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "sample"}}}
			got, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
			require.NoError(t, err)
			defer trace.ScriptResponse.tavern.Close()
			assert.Equal(t, tc.want, got.Messages[0].Content)
			assert.Equal(t, "sample", request.Messages[0].Content)
		})
	}
}

func TestTavernRuntimeVariableMergeAndStream(t *testing.T) {
	config := tavernRuntimeConfig(t, []any{map[string]any{"type": "script", "id": "merge", "enabled": true, "content": `
replaceVariables({nested:{kept:1,value:2}},{type:"chat"});
insertVariables({nested:{kept:9,added:3}},{type:"chat"});
insertOrAssignVariables({nested:{value:4}},{type:"chat"});
const vars=getVariables({type:"chat"});
if(vars.nested.kept!==1 || vars.nested.added!==3 || vars.nested.value!==4) throw Error("merge");
replaceVariables({layer:"first"},{type:"message",message_id:0});
eventOn(tavern_events.MESSAGE_RECEIVED, async id=>{
  replaceVariables({layer:"last"},{type:"message",message_id:id});
  if(getVariables({type:"message",message_id:id}).layer!=="last" || getVariables({type:"message",message_id:0}).layer!=="first") throw Error("layer order");
  const text=getChatMessages(id)[0].message;
  await setChatMessages([{message_id:id,message:text.toUpperCase()}]);
});`}}, nil)
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	_, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	AttachPresetScriptResponse(context, trace)
	defer ClosePresetScriptResponse(context)
	filter := BeginResponseTextFilterWithPreset(context, nil, config, "m")
	context.Writer.Header().Set("Content-Type", "text/event-stream")
	_, err = filter.WriteString("data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"re\"}}]}\n\ndata: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ply\"}}]}\n\ndata: [DONE]\n\n")
	require.NoError(t, err)
	require.NoError(t, filter.Finish(context, true))
	assert.Contains(t, recorder.Body.String(), `"content":"REPLY"`)
	assert.Contains(t, recorder.Body.String(), "[DONE]")
}

func TestCancelledAdaptationNeverFallsBackOrConsumesAnotherSlot(t *testing.T) {
	cfg := tavernRuntimeConfig(t, []any{map[string]any{"type": "script", "id": "active", "enabled": true, "content": `eventOn(tavern_events.MESSAGE_RECEIVED,()=>{});`}}, nil)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	profile := NewAdaptationProfile(cfg, nil, nil, nil)
	active := len(presetTavernSessions)
	got, err := CompileChatAdaptation(profile, req, SillyTavernContext{RequestContext: ctx}, false)
	require.NoError(t, err)
	session := got.Trace.ScriptResponse.tavern
	defer session.Close()
	cancel()
	var final string
	require.ErrorIs(t, session.call("finish", "reply", &final), context.Canceled)
	session.Close()
	require.Equal(t, active, len(presetTavernSessions))
	_, err = CompileChatAdaptation(profile, req, SillyTavernContext{RequestContext: ctx}, false)
	require.ErrorIs(t, err, context.Canceled)
	require.Equal(t, active, len(presetTavernSessions))
}

func BenchmarkHistoryCompilation(b *testing.B) {
	cfg := scriptPresetConfig(b, map[string]any{"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request})=>{if(!SillyTavern.getContext().chat.length) throw Error(); return request}`}})
	profile := NewAdaptationProfile(cfg, nil, nil, nil)
	for _, n := range []int{2, 35, 100} {
		req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "start"}}}
		for i := range n {
			req.Messages = append(req.Messages, dto.Message{Role: "assistant", Content: strings.Repeat("文", 1100) + strconv.Itoa(i)}, dto.Message{Role: "user", Content: fmt.Sprintf("input-%d", i)})
		}
		b.Run(fmt.Sprintf("%d-turns", n), func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				got, err := CompileChatAdaptation(profile, req, SillyTavernContext{}, false)
				if err != nil || got.Trace.History.Status != "completed" {
					b.Fatal("history mismatch", err)
				}
			}
		})
	}
}

func scriptPresetConfig(t testing.TB, settings map[string]any) *dto.SillyTavernPresetConfig {
	t.Helper()
	preset, err := common.Marshal(map[string]any{
		"prompts": []any{map[string]any{"identifier": "chatHistory", "marker": true}, map[string]any{"identifier": "reply", "content": "Reply using the declared format."}},
		"prompt_order": []any{map[string]any{"order": []any{
			map[string]any{"identifier": "reply", "enabled": true}, map[string]any{"identifier": "chatHistory", "enabled": true},
		}}},
		"extensions": map[string]any{"SPreset": settings},
	})
	require.NoError(t, err)
	return &dto.SillyTavernPresetConfig{Preset: preset, ScriptRuntime: "spreset-v1"}
}

func protocolScriptPresetConfig(t *testing.T, settings map[string]any) *dto.SillyTavernPresetConfig {
	t.Helper()
	preset, err := common.Marshal(map[string]any{
		"prompts": []any{
			map[string]any{"identifier": "chatHistory", "marker": true},
			map[string]any{"identifier": "context", "content": "Use the context tool when synchronization is required."},
		},
		"prompt_order": []any{map[string]any{"order": []any{
			map[string]any{"identifier": "context", "enabled": true},
			map[string]any{"identifier": "chatHistory", "enabled": true},
		}}},
		"extensions": map[string]any{"SPreset": settings},
	})
	require.NoError(t, err)
	return &dto.SillyTavernPresetConfig{
		Preset:        preset,
		ScriptRuntime: "spreset-v1",
		ToolProtocol:  &dto.SillyTavernToolProtocol{Enabled: true},
	}
}

func TestPresetProtocolTerminalRestoresEachChoiceWithMetadata(t *testing.T) {
	plan := &presetProtocolPlan{
		audit:            PresetProtocolAudit{Activated: true},
		phase:            presetProtocolPhaseFinal,
		contract:         presetProtocolContractText,
		finalTool:        "game_reply",
		responseArgument: "game_content",
		containers:       map[string]dto.ReplyContainer{"game_reply": {Name: "game_reply", ArgumentPointer: new("/game_content"), OutputKind: "text"}},
	}
	body := []byte(`{
		"id":"chatcmpl-multi",
		"choices":[
			{"index":0,"message":{"reasoning_content":"keep-zero","tool_calls":[{"id":"zero","type":"function","function":{"name":"game_reply","arguments":"{\"game_content\":\"zero body\"}"}}]},"finish_reason":"tool_calls","logprobs":{"content":[]}},
			{"index":1,"message":{"reasoning_content":"keep-one","tool_calls":[{"id":"one","type":"function","function":{"name":"game_reply","arguments":"{\"game_content\":\"one body\"}"}}]},"finish_reason":"tool_calls","unknown_choice":"retained"}
		],
		"usage":{"total_tokens":23},
		"unknown_top":"retained"
	}`)
	restored, err := plan.restoreTerminal(&PresetScriptResponse{}, body, false, time.Now().Add(time.Second))
	require.NoError(t, err)
	assert.Equal(t, "zero body", gjson.GetBytes(restored, "choices.0.message.content").String())
	assert.Equal(t, "one body", gjson.GetBytes(restored, "choices.1.message.content").String())
	assert.Equal(t, "keep-zero", gjson.GetBytes(restored, "choices.0.message.reasoning_content").String())
	assert.Equal(t, "keep-one", gjson.GetBytes(restored, "choices.1.message.reasoning_content").String())
	assert.Equal(t, "stop", gjson.GetBytes(restored, "choices.0.finish_reason").String())
	assert.Equal(t, "stop", gjson.GetBytes(restored, "choices.1.finish_reason").String())
	assert.Equal(t, int64(23), gjson.GetBytes(restored, "usage.total_tokens").Int())
	assert.Equal(t, "retained", gjson.GetBytes(restored, "unknown_top").String())
	assert.Equal(t, "retained", gjson.GetBytes(restored, "choices.1.unknown_choice").String())
	assert.False(t, gjson.GetBytes(restored, "choices.0.message.tool_calls").Exists())
	assert.False(t, gjson.GetBytes(restored, "choices.1.message.tool_calls").Exists())
}

func toolNames(tools []dto.ToolCallRequest) []string {
	names := make([]string, 0, len(tools))
	for _, tool := range tools {
		names = append(names, tool.Function.Name)
	}
	return names
}

func TestRepeatedReviewTransportComparesActualClientDeliveries(t *testing.T) {
	config := scriptPresetConfig(t, map[string]any{
		"ToolBindings":        map[string]any{"reply": map[string]any{"enabled": true, "code": `return {name:"manuscript",parameters:{type:"object",properties:{article:{type:"string"},note:{type:"string"}}}}`}},
		"OutputPreprocessing": map[string]any{"consumeToolCalls": true, "toolCallFormatter": map[string]any{"enabled": true, "script": `({calls}) => calls[0].arguments.note + "<article>" + calls[0].arguments.article + "</article>"`}},
	})
	config.ReplyAdapter = &dto.ReplyAdapter{Version: 2, RequireContainer: true, Containers: []dto.ReplyContainer{{Name: "manuscript", Formatter: true, OutputKind: "text"}}}
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "original task"}}}
	for _, tc := range []struct {
		name, second string
		conflict     bool
	}{
		{"same visible text", "edited manuscript", false}, {"different visible text", "second edition", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			compiled, trace, err := CompileSillyTavernPreset(config, req, SillyTavernContext{ReviewMaterial: "isolated draft to review"})
			require.NoError(t, err)
			require.Nil(t, compiled.ParallelTooCalls)
			require.Nil(t, req.ParallelTooCalls)
			raw, err := common.Marshal(compiled)
			require.NoError(t, err)
			require.Equal(t, 1, strings.Count(string(raw), "isolated draft to review"))
			require.False(t, gjson.GetBytes(raw, "parallel_tool_calls").Exists())
			for _, flag := range []bool{false, true} {
				explicit := *req
				explicit.ParallelTooCalls = &flag
				got, _, err := CompileSillyTavernPreset(config, &explicit, SillyTavernContext{ReviewMaterial: "isolated draft to review"})
				require.NoError(t, err)
				wire, err := common.Marshal(got)
				require.NoError(t, err)
				require.Equal(t, flag, gjson.GetBytes(wire, "parallel_tool_calls").Value())
			}
			require.Equal(t, "isolated draft to review", compiled.Messages[len(compiled.Messages)-2].Content)
			require.Equal(t, "original task", compiled.Messages[len(compiled.Messages)-1].Content)
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			requirements, err := SnapshotClientRequirements(req)
			require.NoError(t, err)
			c.Set(ClientRequirementsKey, requirements)
			AttachPresetScriptResponse(c, trace)
			defer ClosePresetScriptResponse(c)
			cleanup := &dto.ResponseTextFilter{Mode: "tag_extract", StartTag: "<article>", EndTag: "</article>", MissingMatch: "error"}
			require.NoError(t, SealClientRequirements(requirements, compiled, cleanup, trace.ScriptResponse))
			filter := BeginResponseTextFilterWithPreset(c, cleanup, config, "m")
			require.NotNil(t, filter)
			body := `{"choices":[{"index":0,"message":{"role":"assistant","tool_calls":[{"id":"one","type":"function","function":{"name":"manuscript","arguments":"{\"article\":\"edited manuscript\",\"note\":\"private-one\"}"}},{"id":"two","type":"function","function":{"name":"manuscript","arguments":"{\"article\":\"` + tc.second + `\",\"note\":\"private-two\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"total_tokens":10}}`
			_, err = filter.WriteString(body)
			require.NoError(t, err)
			err = filter.Finish(c, true)
			if tc.conflict {
				require.ErrorIs(t, err, errConflictingPresetReplies)
				require.Equal(t, "conflicting_preset_replies", ResponseProcessingFailureStage(err))
				require.True(t, filter.RetryPrivateConflict(err))
				require.Empty(t, rec.Body.String())
				return
			}
			require.NoError(t, err)
			assert.Equal(t, "edited manuscript", gjson.Get(rec.Body.String(), "choices.0.message.content").String())
			assert.Equal(t, "private-one<article>edited manuscript</article>", gjson.GetBytes(filter.BeforeReceiveRegex(), "choices.0.message.content").String())
			source, unique := filter.ReviewSource()
			require.False(t, unique, "the two pre-regex drafts are different")
			require.Len(t, filter.ReviewAlternatives(), 1)
			require.Contains(t, string(filter.ReviewAlternatives()[0]), "private-two")
			require.Nil(t, source)
			assert.Equal(t, "stop", gjson.Get(rec.Body.String(), "choices.0.finish_reason").String())
			assert.EqualValues(t, 10, gjson.Get(rec.Body.String(), "usage.total_tokens").Int())
			assert.NotContains(t, rec.Body.String(), "private-")
			assert.NotContains(t, rec.Body.String(), "tool_calls")
		})
	}
}

func TestRepeatedDeclaredTextRepliesKeepClientToolBoundary(t *testing.T) {
	config := &dto.SillyTavernToolText{Enabled: true, Name: "private_reply", Argument: "body"}
	for _, tc := range []struct {
		name, first, second, arg, finish string
		wantError, untouched             bool
	}{
		{"matching text", "private_reply", "private_reply", `{"body":"draft","note":"other"}`, "tool_calls", false, false},
		{"conflicting text", "private_reply", "private_reply", `{"body":"other"}`, "tool_calls", true, false},
		{"missing text", "private_reply", "private_reply", `{}`, "tool_calls", true, false},
		{"incomplete response", "private_reply", "private_reply", `{"body":"draft"}`, "length", true, false},
		{"mixed ownership", "private_reply", "client_action", `{"body":"draft"}`, "tool_calls", true, false},
		{"two real client calls", "client_action", "client_action", `{"body":"draft"}`, "tool_calls", false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := []byte(fmt.Sprintf(`{"choices":[{"index":0,"message":{"role":"assistant","tool_calls":[{"id":"a","type":"function","function":{"name":%q,"arguments":"{\"body\":\"draft\"}"}},{"id":"b","type":"function","function":{"name":%q,"arguments":%q}}]},"finish_reason":%q}]}`, tc.first, tc.second, tc.arg, tc.finish))
			result, err := restorePresetToolText(body, false, config, time.Time{})
			if tc.wantError {
				require.Error(t, err)
				require.Empty(t, result)
			} else if tc.untouched {
				require.NoError(t, err)
				require.Equal(t, body, result)
			} else {
				require.NoError(t, err)
				require.Equal(t, "draft", gjson.GetBytes(result, "choices.0.message.content").String())
				require.False(t, gjson.GetBytes(result, "choices.0.message.tool_calls").Exists())
			}
		})
	}
}

func TestPresetProtocolTextResponseProjection(t *testing.T) {
	config := scriptPresetConfig(t, map[string]any{"ToolBindings": map[string]any{
		"reply": map[string]any{"enabled": true, "code": `return {name:"game_reply", parameters:{type:"object",properties:{think_nya:{type:"string"},game_content:{type:"string"}},required:["think_nya","game_content"]}, action:async()=>{throw new Error("must not run")}};`},
	}})
	config.ToolProtocol = &dto.SillyTavernToolProtocol{Enabled: true, PresetFinal: "game_reply", ResponseTarget: "text", ResponseArgument: "game_content"}
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "go"}}}
	_, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	requirements, err := SnapshotClientRequirements(request)
	require.NoError(t, err)
	context.Set(ClientRequirementsKey, requirements)
	AttachPresetScriptResponse(context, trace)
	defer ClosePresetScriptResponse(context)
	filter := BeginResponseTextFilterWithPreset(context, nil, config, "m")
	require.NotNil(t, filter)
	_, err = filter.WriteString(`{"choices":[{"index":0,"message":{"role":"assistant","tool_calls":[{"id":"reply-1","type":"function","function":{"name":"game_reply","arguments":"{\"think_nya\":\"hidden\",\"game_content\":\"visible reply\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"total_tokens":7}}`)
	require.NoError(t, err)
	require.NoError(t, filter.Finish(context, true))
	assert.Contains(t, recorder.Body.String(), `"content":"visible reply"`)
	assert.Contains(t, recorder.Body.String(), `"finish_reason":"stop"`)
	assert.NotContains(t, recorder.Body.String(), `"tool_calls"`)
	assert.Contains(t, recorder.Body.String(), `"total_tokens":7`)
}

func TestPresetProtocolStreamResponseProjection(t *testing.T) {
	config := scriptPresetConfig(t, map[string]any{"ToolBindings": map[string]any{
		"reply": map[string]any{"enabled": true, "code": `return {name:"game_reply", parameters:{type:"object",properties:{think_nya:{type:"string"},game_content:{type:"string"}},required:["think_nya","game_content"]}, action:async()=>{throw new Error("must not run")}};`},
	}})
	config.ToolProtocol = &dto.SillyTavernToolProtocol{Enabled: true, PresetFinal: "game_reply", ResponseTarget: "text", ResponseArgument: "game_content"}
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "go"}}}
	_, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	requirements, err := SnapshotClientRequirements(request)
	require.NoError(t, err)
	context.Set(ClientRequirementsKey, requirements)
	AttachPresetScriptResponse(context, trace)
	defer ClosePresetScriptResponse(context)
	filter := BeginResponseTextFilterWithPreset(context, nil, config, "m")
	require.NotNil(t, filter)
	context.Writer.Header().Set("Content-Type", "text/event-stream")
	body := "data: " + `{"choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"reply-1","function":{"name":"game_","arguments":"{\"think_nya\":\"hidden\","}}]},"finish_reason":null}]}` + "\n\n" +
		"data: " + `{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"reply","arguments":"\"game_content\":\"visible reply\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"total_tokens":7}}` + "\n\n" +
		"data: [DONE]\n\n"
	_, err = filter.WriteString(body)
	require.NoError(t, err)
	require.NoError(t, filter.Finish(context, true))
	assert.Contains(t, recorder.Body.String(), `"content":"visible reply"`)
	assert.Contains(t, recorder.Body.String(), `"finish_reason":"stop"`)
	assert.NotContains(t, recorder.Body.String(), `"name":"game_reply"`)
	assert.Contains(t, recorder.Body.String(), `"total_tokens":7`)
	assert.Contains(t, recorder.Body.String(), "data: [DONE]")
}

func TestPresetProtocolJSONResponseProjection(t *testing.T) {
	config := scriptPresetConfig(t, map[string]any{"ToolBindings": map[string]any{
		"reply": map[string]any{"enabled": true, "code": `return {name:"answer", parameters:{type:"object",properties:{answer:{type:"string"},score:{type:"number"}}}, action:async()=>{throw new Error("must not run")}};`},
	}})
	config.ToolProtocol = &dto.SillyTavernToolProtocol{Enabled: true, PresetFinal: "answer", ResponseTarget: "json", ResponseArgument: "payload"}
	request := &dto.GeneralOpenAIRequest{
		Model:          "m",
		ResponseFormat: &dto.ResponseFormat{Type: "json_object"},
		Messages:       []dto.Message{{Role: "user", Content: "go"}},
	}
	_, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	requirements, err := SnapshotClientRequirements(request)
	require.NoError(t, err)
	context.Set(ClientRequirementsKey, requirements)
	AttachPresetScriptResponse(context, trace)
	defer ClosePresetScriptResponse(context)
	filter := BeginResponseTextFilterWithPreset(context, nil, config, "m")
	require.NotNil(t, filter)
	_, err = filter.WriteString(`{"choices":[{"index":0,"message":{"role":"assistant","tool_calls":[{"id":"reply-1","type":"function","function":{"name":"answer","arguments":"{\"payload\":{\"answer\":\"ok\",\"score\":7}}"}}]},"finish_reason":"tool_calls"}]}`)
	require.NoError(t, err)
	require.NoError(t, filter.Finish(context, true))
	assert.Contains(t, recorder.Body.String(), `"content":"{\"answer\":\"ok\",\"score\":7}"`)
	assert.NotContains(t, recorder.Body.String(), `"tool_calls"`)
}

func TestPresetProtocolJSONResponseProjectionFromArgument(t *testing.T) {
	config := scriptPresetConfig(t, map[string]any{"ToolBindings": map[string]any{
		"reply": map[string]any{"enabled": true, "code": `return {name:"soliumbra_reply", parameters:{type:"object",properties:{extra:{type:"string"},think_nya:{type:"string"},game_content:{type:"string"}}}, action:async()=>{throw new Error("must not run")}};`},
	}})
	config.ToolProtocol = &dto.SillyTavernToolProtocol{
		Enabled:          true,
		PresetFinal:      "soliumbra_reply",
		ResponseTarget:   "json",
		ResponseArgument: "extra",
	}
	request := &dto.GeneralOpenAIRequest{
		Model:    "m",
		Messages: []dto.Message{{Role: "user", Content: "go"}},
	}
	_, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	require.NotNil(t, trace.Protocol)
	assert.True(t, trace.Protocol.Activated)
	assert.Equal(t, presetProtocolContractJSON, trace.Protocol.Contract)

	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	requirements, err := SnapshotClientRequirements(request)
	require.NoError(t, err)
	context.Set(ClientRequirementsKey, requirements)
	AttachPresetScriptResponse(context, trace)
	defer ClosePresetScriptResponse(context)
	filter := BeginResponseTextFilterWithPreset(context, nil, config, "m")
	require.NotNil(t, filter)
	_, err = filter.WriteString(`{"choices":[{"index":0,"message":{"role":"assistant","tool_calls":[{"id":"reply-1","type":"function","function":{"name":"soliumbra_reply","arguments":"{\"extra\":\"{\\\"content\\\":\\\"visible reply\\\",\\\"emotion\\\":\\\"smile\\\"}\",\"think_nya\":\"hidden\",\"game_content\":\"<game>plain display text</game>\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"total_tokens":7}}`)
	require.NoError(t, err)
	require.NoError(t, filter.Finish(context, true))
	assert.Contains(t, recorder.Body.String(), `"content":"{\"content\":\"visible reply\",\"emotion\":\"smile\"}"`)
	assert.Contains(t, recorder.Body.String(), `"finish_reason":"stop"`)
	assert.NotContains(t, recorder.Body.String(), `"tool_calls"`)
	assert.NotContains(t, recorder.Body.String(), `plain display text`)
	assert.Contains(t, recorder.Body.String(), `"total_tokens":7`)
}

func TestPresetProtocolProjectionRunsBeforeReceiveRegex(t *testing.T) {
	config := scriptPresetConfig(t, map[string]any{"ToolBindings": map[string]any{
		"reply": map[string]any{"enabled": true, "code": `return {name:"game_reply", parameters:{type:"object",properties:{game_content:{type:"string"}}}, action:async()=>{throw new Error("must not run")}};`},
	}})
	config.ToolProtocol = &dto.SillyTavernToolProtocol{
		Enabled:          true,
		PresetFinal:      "game_reply",
		ResponseTarget:   "text",
		ResponseArgument: "game_content",
	}
	request := &dto.GeneralOpenAIRequest{
		Model:    "m",
		Messages: []dto.Message{{Role: "user", Content: "go"}},
	}
	_, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	require.NotNil(t, trace.Protocol)
	require.True(t, trace.Protocol.Activated)

	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	requirements, err := SnapshotClientRequirements(request)
	require.NoError(t, err)
	context.Set(ClientRequirementsKey, requirements)
	AttachPresetScriptResponse(context, trace)
	defer ClosePresetScriptResponse(context)
	filter := BeginResponseTextFilterWithPreset(context, &dto.ResponseTextFilter{
		Mode:     "tag_extract",
		StartTag: "<game>",
		EndTag:   "</game>",
	}, config, "m")
	require.NotNil(t, filter)
	_, err = filter.WriteString(`{"choices":[{"index":0,"message":{"tool_calls":[{"id":"reply-1","type":"function","function":{"name":"game_reply","arguments":"{\"game_content\":\"<game>visible body</game>\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"total_tokens":7}}`)
	require.NoError(t, err)
	require.NoError(t, filter.Finish(context, true))
	assert.Equal(t, "<game>visible body</game>", gjson.GetBytes(filter.BeforeReceiveRegex(), "choices.0.message.content").String())
	assert.Equal(t, "visible body", gjson.Get(recorder.Body.String(), "choices.0.message.content").String())
	assert.NotContains(t, recorder.Body.String(), "game_reply")
	assert.NotContains(t, recorder.Body.String(), "<game>")
	assert.Equal(t, "stop", gjson.Get(recorder.Body.String(), "choices.0.finish_reason").String())
	assert.Equal(t, int64(7), gjson.Get(recorder.Body.String(), "usage.total_tokens").Int())
}

func TestPresetProtocolProjectsExplicitClientJSONFromOwnedToolArgument(t *testing.T) {
	config := scriptPresetConfig(t, map[string]any{
		"ToolBindings": map[string]any{
			"reply": map[string]any{"enabled": true, "code": `return {name:"soliumbra_reply", parameters:{type:"object",properties:{extra:{type:"string"},think_nya:{type:"string"},game_content:{type:"string"}}}, action:async()=>{throw new Error("must not run")}};`},
		},
		"OutputPreprocessing": map[string]any{
			"enabled":          true,
			"consumeToolCalls": true,
			"script":           `({buffer}) => ({output:buffer,hold:"",state:{accepted:true}})`,
			"toolCallFormatter": map[string]any{
				"enabled": true,
				"script":  `({defaultText}) => defaultText`,
			},
		},
	})
	config.ToolProtocol = &dto.SillyTavernToolProtocol{
		Enabled:          true,
		PresetFinal:      "soliumbra_reply",
		ResponseTarget:   "json",
		ResponseArgument: "extra",
	}
	request := &dto.GeneralOpenAIRequest{
		Model:    "m",
		Messages: []dto.Message{{Role: "user", Content: "go"}},
	}
	_, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	require.NotNil(t, trace.Protocol)
	assert.True(t, trace.Protocol.Enabled)
	assert.True(t, trace.Protocol.Activated)
	assert.Equal(t, presetProtocolContractJSON, trace.Protocol.Contract)

	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	requirements, err := SnapshotClientRequirements(request)
	require.NoError(t, err)
	context.Set(ClientRequirementsKey, requirements)
	AttachPresetScriptResponse(context, trace)
	defer ClosePresetScriptResponse(context)
	filter := BeginResponseTextFilterWithPreset(context, nil, config, "m")
	require.NotNil(t, filter)
	_, err = filter.WriteString(`{"choices":[{"index":0,"message":{"role":"assistant","tool_calls":[{"id":"reply-1","type":"function","function":{"name":"soliumbra_reply","arguments":"{\"extra\":\"{\\\"content\\\":\\\"visible reply\\\",\\\"emotion\\\":\\\"smile\\\"}\",\"think_nya\":\"hidden\",\"game_content\":\"<game>plain display text</game>\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"total_tokens":7}}`)
	require.NoError(t, err)
	require.NoError(t, filter.Finish(context, true))
	assert.Contains(t, recorder.Body.String(), `"content":"{\"content\":\"visible reply\",\"emotion\":\"smile\"}"`)
	assert.Contains(t, recorder.Body.String(), `"finish_reason":"stop"`)
	assert.NotContains(t, recorder.Body.String(), `"tool_calls"`)
	assert.NotContains(t, recorder.Body.String(), `plain display text`)
	assert.Contains(t, recorder.Body.String(), `"total_tokens":7`)
}

// A client that expresses its reply contract only in prompt text declares no
// machine-readable tool. An explicit preset contract can still project one
// named argument without relying on response shape guessing.
func TestPresetProtocolProjectsExplicitJSONWithMultipleOwnedTools(t *testing.T) {
	preset, err := common.Marshal(map[string]any{
		"prompts": []any{
			map[string]any{"identifier": "chatHistory", "marker": true},
			map[string]any{"identifier": "reply", "content": "Reply using the declared format."},
			map[string]any{"identifier": "context", "content": "Use the context tool when synchronization is required."},
		},
		"prompt_order": []any{map[string]any{"order": []any{
			map[string]any{"identifier": "reply", "enabled": true},
			map[string]any{"identifier": "context", "enabled": true},
			map[string]any{"identifier": "chatHistory", "enabled": true},
		}}},
		"extensions": map[string]any{"SPreset": map[string]any{
			"ToolBindings": map[string]any{
				"reply":   map[string]any{"enabled": true, "code": `return {name:"soliumbra_reply", parameters:{type:"object",properties:{extra:{type:"string"},think_nya:{type:"string"},game_content:{type:"string"}}}, action:async()=>{throw new Error("must not run")}};`},
				"context": map[string]any{"enabled": true, "code": `return {name:"context", parameters:{type:"object",properties:{query:{type:"string"}}}, action:async()=>{throw new Error("must not run")}};`},
			},
			"OutputPreprocessing": map[string]any{
				"enabled":          true,
				"consumeToolCalls": true,
				"script":           `({buffer}) => ({output:buffer,hold:"",state:{accepted:true}})`,
				"toolCallFormatter": map[string]any{
					"enabled": true,
					"script":  `({defaultText}) => defaultText`,
				},
			},
		}},
	})
	require.NoError(t, err)
	config := &dto.SillyTavernPresetConfig{
		Preset:        preset,
		ScriptRuntime: "spreset-v1",
		ReplyAdapter: &dto.ReplyAdapter{Version: 2, Containers: []dto.ReplyContainer{
			{Name: "soliumbra_reply", ArgumentPointer: new("/extra"), OutputKind: "json_object"},
			{Name: "context", ArgumentPointer: new("/query"), OutputKind: "json_object"},
		}},
	}
	request := &dto.GeneralOpenAIRequest{
		Model:    "m",
		Messages: []dto.Message{{Role: "user", Content: "go"}},
	}
	_, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	require.NotNil(t, trace.Protocol)
	assert.True(t, trace.Protocol.Enabled)
	assert.True(t, trace.Protocol.Activated)
	assert.Equal(t, "explicit_reply_transport", trace.Protocol.Reason)

	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	requirements, err := SnapshotClientRequirements(request)
	require.NoError(t, err)
	context.Set(ClientRequirementsKey, requirements)
	AttachPresetScriptResponse(context, trace)
	defer ClosePresetScriptResponse(context)
	filter := BeginResponseTextFilterWithPreset(context, nil, config, "m")
	require.NotNil(t, filter)
	_, err = filter.WriteString(`{"choices":[{"index":0,"message":{"role":"assistant","tool_calls":[{"id":"reply-1","type":"function","function":{"name":"soliumbra_reply","arguments":"{\"extra\":\"{\\\"content\\\":\\\"visible reply\\\",\\\"emotion\\\":\\\"smile\\\"}\",\"think_nya\":\"hidden\",\"game_content\":\"<game>plain display text</game>\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"total_tokens":7}}`)
	require.NoError(t, err)
	require.NoError(t, filter.Finish(context, true))
	assert.Contains(t, recorder.Body.String(), `"content":"{\"content\":\"visible reply\",\"emotion\":\"smile\"}"`)
	assert.Contains(t, recorder.Body.String(), `"finish_reason":"stop"`)
	assert.NotContains(t, recorder.Body.String(), `"tool_calls"`)
	assert.NotContains(t, recorder.Body.String(), `plain display text`)
	assert.Contains(t, recorder.Body.String(), `"total_tokens":7`)
}

// Invalid JSON in an explicitly selected argument must fail instead of leaking
// the internal tool envelope or returning a half-converted response.
func TestPresetProtocolRejectsInvalidExplicitJSONArgument(t *testing.T) {
	preset, err := common.Marshal(map[string]any{
		"prompts": []any{
			map[string]any{"identifier": "chatHistory", "marker": true},
			map[string]any{"identifier": "reply", "content": "Reply using the declared format."},
			map[string]any{"identifier": "context", "content": "Use the context tool when synchronization is required."},
		},
		"prompt_order": []any{map[string]any{"order": []any{
			map[string]any{"identifier": "reply", "enabled": true},
			map[string]any{"identifier": "context", "enabled": true},
			map[string]any{"identifier": "chatHistory", "enabled": true},
		}}},
		"extensions": map[string]any{"SPreset": map[string]any{
			"ToolBindings": map[string]any{
				"reply":   map[string]any{"enabled": true, "code": `return {name:"soliumbra_reply", parameters:{type:"object",properties:{extra:{type:"string"},think_nya:{type:"string"},game_content:{type:"string"}}}, action:async()=>{throw new Error("must not run")}};`},
				"context": map[string]any{"enabled": true, "code": `return {name:"context", parameters:{type:"object",properties:{query:{type:"string"}}}, action:async()=>{throw new Error("must not run")}};`},
			},
			"OutputPreprocessing": map[string]any{
				"enabled":          true,
				"consumeToolCalls": true,
				"script":           `({buffer}) => ({output:buffer,hold:"",state:{accepted:true}})`,
				"toolCallFormatter": map[string]any{
					"enabled": true,
					"script":  `({defaultText}) => defaultText`,
				},
			},
		}},
	})
	require.NoError(t, err)
	config := &dto.SillyTavernPresetConfig{
		Preset:        preset,
		ScriptRuntime: "spreset-v1",
		ReplyAdapter: &dto.ReplyAdapter{Version: 2, Containers: []dto.ReplyContainer{
			{Name: "soliumbra_reply", ArgumentPointer: new("/extra"), OutputKind: "json_object"},
			{Name: "context", ArgumentPointer: new("/query"), OutputKind: "json_object"},
		}},
	}
	_, trace, err := CompileSillyTavernPreset(config, &dto.GeneralOpenAIRequest{
		Model:    "m",
		Messages: []dto.Message{{Role: "user", Content: "go"}},
	}, SillyTavernContext{})
	require.NoError(t, err)
	require.NotNil(t, trace.Protocol)
	assert.True(t, trace.Protocol.Activated)

	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	AttachPresetScriptResponse(context, trace)
	defer ClosePresetScriptResponse(context)
	filter := BeginResponseTextFilterWithPreset(context, nil, config, "m")
	require.NotNil(t, filter)
	_, err = filter.WriteString(`{"choices":[{"index":0,"message":{"role":"assistant","tool_calls":[{"id":"reply-1","type":"function","function":{"name":"soliumbra_reply","arguments":"{\"extra\":\"not-json\",\"think_nya\":\"hidden\",\"game_content\":\"<game>正文内容</game>\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"total_tokens":7}}`)
	require.NoError(t, err)
	require.ErrorContains(t, filter.Finish(context, true), "must contain one JSON object")
	assert.Empty(t, recorder.Body.String(), "failed projection must not leak a half-converted response")
}

func TestPresetProtocolCannotExpandClientBusinessTools(t *testing.T) {
	config := protocolScriptPresetConfig(t, map[string]any{"ToolBindings": map[string]any{
		"context": map[string]any{"enabled": true, "code": `return {name:"context", parameters:{type:"object",properties:{query:{type:"string"}}}, action:async()=>{throw new Error("must not run")}};`},
	}})
	request := &dto.GeneralOpenAIRequest{
		Model:      "m",
		ToolChoice: "required",
		Tools: []dto.ToolCallRequest{{
			Type:     "function",
			Function: dto.FunctionRequest{Name: "reply", Parameters: json.RawMessage(`{"type":"object"}`)},
		}},
		Messages: []dto.Message{{Role: "user", Content: "go"}},
	}
	_, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.Error(t, err)
	require.Len(t, request.Tools, 1)
	require.Equal(t, "required", request.ToolChoice)
}

func TestSillyTavernPresetProtectsClientToolContract(t *testing.T) {
	for _, script := range []string{
		`({request}) => { request.tool_choice = "required"; return request; }`,
		`({request}) => { request.messages = [{role:"user",content:"replacement"}]; return request; }`,
		`({request}) => { request.messages.find(m => m.role === "tool").content = "changed"; return request; }`,
	} {
		config := scriptPresetConfig(t, map[string]any{"FinalRequestProcessing": map[string]any{"enabled": true, "script": script}})
		request := &dto.GeneralOpenAIRequest{Model: "m", ToolChoice: "auto", Tools: []dto.ToolCallRequest{{Type: "function", Function: dto.FunctionRequest{Name: "lookup", Parameters: json.RawMessage(`{"type":"object"}`)}}}, Messages: []dto.Message{{Role: "assistant", ToolCalls: json.RawMessage(`[{"id":"call1","type":"function","function":{"name":"lookup","arguments":"{}"}}]`)}, {Role: "tool", ToolCallId: "call1", Content: "result"}}}
		_, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
		require.Error(t, err, script)
		assert.Equal(t, "result", request.Messages[1].Content)
	}
}

func TestSillyTavernPresetPreservesNamedClientToolAndOpaqueResult(t *testing.T) {
	config := scriptPresetConfig(t, map[string]any{})
	request := &dto.GeneralOpenAIRequest{Model: "m", ToolChoice: map[string]any{"type": "function", "function": map[string]any{"name": "lookup"}}, Tools: []dto.ToolCallRequest{{Type: "function", Function: dto.FunctionRequest{Name: "lookup", Parameters: json.RawMessage(`{"type":"object"}`)}}}, Messages: []dto.Message{{Role: "assistant", ToolCalls: json.RawMessage(`[{"id":"one","type":"function","function":{"name":"lookup","arguments":"{}"}}]`)}, {Role: "tool", ToolCallId: "one", Content: `literal {{user}} and \n`}}}
	compiled, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	assert.Equal(t, request.Messages[1].Content, compiled.Messages[len(compiled.Messages)-1].Content)
	assert.Equal(t, request.ToolChoice, compiled.ToolChoice)
}

func TestSillyTavernPresetProtectsExplicitContextToolHistory(t *testing.T) {
	config := scriptPresetConfig(t, map[string]any{"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request}) => { request.messages = [{role:"user",content:"replacement"}]; return request; }`}})
	_, _, err := CompileSillyTavernPreset(config, &dto.GeneralOpenAIRequest{Messages: []dto.Message{{Role: "user", Content: "hello"}}}, SillyTavernContext{ChatHistory: []dto.Message{{Role: "tool", ToolCallId: "one", Content: "result"}}})
	require.ErrorContains(t, err, "tool history")
}

func TestSillyTavernScriptRuntimeToolBindings(t *testing.T) {
	config := scriptPresetConfig(t, map[string]any{
		"ToolBindings": map[string]any{
			"reply": map[string]any{"enabled": true, "code": `const context = window.SillyTavern.getContext(); context.chatMetadata.bound = context.chatCompletionSettings.prompts.some(p => p.identifier === "reply"); return {name:"answer", parameters:{type:"object",properties:{text:{type:"string"}},required:["text"]}, action:async()=>{throw new Error("must never execute")}};`},
		},
		"FinalRequestProcessing": map[string]any{"enabled": true, "script": `({request}) => {if (request.tools?.length && !SillyTavern.getContext().chatMetadata.bound) throw Error("binding metadata unavailable"); return request;}`},
	})
	config.ReplyAdapter = &dto.ReplyAdapter{Version: 2, Containers: []dto.ReplyContainer{{Name: "answer", ArgumentPointer: new("/text"), OutputKind: "text"}}}
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	result, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	require.Len(t, result.Tools, 1)
	assert.Equal(t, "answer", result.Tools[0].Function.Name)
	assert.Empty(t, request.Tools)
	config.EntryOverrides = map[string]bool{"reply": false}
	result, _, err = CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	assert.Empty(t, result.Tools)
}

func TestSillyTavernScriptRuntimeBoundaries(t *testing.T) {
	for _, test := range []struct {
		name, source string
	}{
		{"routing", `({request}) => {request.model = "other"; return request}`},
		{"billing", `({request}) => {request.max_tokens = 999999999; return request}`},
		{"streaming", `({request}) => {request.stream = false; return request}`},
		{"network", `({request}) => {fetch("https://example.invalid"); return request}`},
		{"browser", `({request}) => {document.querySelector("body"); return request}`},
		{"loop", `() => {while(true){}}`},
		{"async-pending", `async () => await new Promise(() => {})`},
		{"async-rejected", `async () => { await Promise.resolve(); throw new TypeError("private"); }`},
		{"async-background-rejected", `async ({request}) => { Promise.reject("private"); return request; }`},
		{"async-loop", `async () => { await Promise.resolve(); while(true){} }`},
		{"malformed", `() => []`},
		{"nested-message", `({request}) => {request.messages[0].cache_control={type:"ephemeral"};return request}`},
		{"nested-format", `({request}) => {request.response_format={type:"json_schema",schema:{type:"object"}};return request}`},
		{"nested-tool", `({request}) => {request.tools=[{type:"function",function:{name:"x",parameters:{type:"object"},cache_control:{type:"ephemeral"}}}];return request}`},
	} {
		t.Run(test.name, func(t *testing.T) {
			config := scriptPresetConfig(t, map[string]any{"FinalRequestProcessing": map[string]any{"enabled": true, "script": test.source}})
			request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "private"}}}
			_, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
			require.Error(t, err)
			assert.NotContains(t, err.Error(), "private")
			assert.Equal(t, "m", request.Model)
			assert.Equal(t, "private", request.Messages[0].Content)
			config.ScriptRuntime = ""
			_, _, err = CompileSillyTavernPreset(config, request, SillyTavernContext{})
			require.NoError(t, err, "disabled scripts must not execute")
		})
	}
}

func TestSillyTavernScriptRuntimeIsolation(t *testing.T) {
	var value int
	source := `() => { globalThis.counter = (globalThis.counter || 0) + 1; return globalThis.counter; }`
	require.NoError(t, runPresetScript(source, nil, &value, time.Time{}))
	assert.Equal(t, 1, value)
	require.NoError(t, runPresetScript(source, nil, &value, time.Time{}))
	assert.Equal(t, 1, value, "globals must not cross requests or channels")
}

func TestSillyTavernScriptRuntimeEmptyResponseAndRetryContext(t *testing.T) {
	for _, stream := range []bool{false, true} {
		for _, reject := range []bool{false, true} {
			t.Run(fmt.Sprintf("stream=%v/reject=%v", stream, reject), func(t *testing.T) {
				script := `({buffer})=>({output:buffer||"fallback",state:{}})`
				if reject {
					script = `({buffer})=>({output:buffer,state:{rejected:!buffer}})`
				}
				config := scriptPresetConfig(t, map[string]any{"OutputPreprocessing": map[string]any{"enabled": true, "script": script}})
				_, trace, err := CompileSillyTavernPreset(config, &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}, SillyTavernContext{})
				require.NoError(t, err)
				retry := *config
				retry.Models = []string{"m"}
				retry.EnableEmbeddedRegex = true
				recorder := httptest.NewRecorder()
				context, _ := gin.CreateTestContext(recorder)
				AttachPresetScriptResponse(context, trace)
				filter := BeginResponseTextFilterWithPreset(context, nil, &retry, "m")
				require.NotNil(t, filter)
				body := `{"choices":[{"index":0,"message":{"content":""},"finish_reason":"stop"}]}`
				if stream {
					context.Writer.Header().Set("Content-Type", "text/event-stream")
					body = "data: " + `{"choices":[{"index":0,"delta":{"content":""},"finish_reason":"stop"}]}` + "\n\ndata: [DONE]\n\n"
				}
				_, err = context.Writer.WriteString(body)
				require.NoError(t, err)
				err = filter.Finish(context, true)
				if reject {
					require.Error(t, err)
					assert.Empty(t, recorder.Body.String(), "rejected output must not leak")
				} else {
					require.NoError(t, err)
					assert.Contains(t, recorder.Body.String(), `"content":"fallback"`)
				}
				retry.EntryOverrides = map[string]bool{"reply": false}
				assert.NotEqual(t, presetScriptFingerprint(config), presetScriptFingerprint(&retry))
			})
		}
	}
}

func TestSillyTavernScriptRuntimeToolNameFragments(t *testing.T) {
	for _, test := range []struct{ first, last, name string }{
		{"answer", "_more", "answer_more"},
		{"foo", "foo", "foofoo"},
	} {
		t.Run(test.name, func(t *testing.T) {
			body := fmt.Sprintf("data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"name\":%q,\"arguments\":\"{}\"}}]}}]}\n\n"+
				"data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"name\":%q}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n", test.first, test.last)
			result, err := restorePresetToolCalls([]byte(body), true, map[string]bool{"answer": true, test.name: true}, true, func(calls []*presetToolTextCall) (string, error) {
				require.Len(t, calls, 1)
				assert.Equal(t, test.name, calls[0].name.String())
				return "assembled", nil
			}, time.Now().Add(time.Second))
			require.NoError(t, err)
			assert.Contains(t, string(result), `"content":"assembled"`)
			assert.NotContains(t, string(result), `"function":`)
		})
	}
}

func TestSillyTavernScriptRuntimeChatSquash(t *testing.T) {
	config := scriptPresetConfig(t, map[string]any{"ChatSquash": map[string]any{
		"enabled": true, "role": "system", "user_prefix": "[{{user}}]", "char_prefix": "[{{char}}]",
		"conditional_enabled": true, "conditional_tag": "<merge>",
		"enable_squashed_separator": true, "squashed_separator_string": "<sep>",
		"squashed_post_script_enable": true, "squashed_post_script": `text => text.replace("hello", "welcome")`,
	}})
	config.User, config.Char = "reader", "guide"
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{
		{Role: "user", Content: "<merge>hello"},
		{Role: "assistant", Content: "answer"},
		{Role: "user", Content: "<sep>separate"},
	}}
	result, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	require.Len(t, result.Messages, 2)
	assert.Equal(t, "Reply using the declared format.[reader]welcome[guide]answer", result.Messages[0].Content)
	assert.Equal(t, "system", result.Messages[0].Role)
	assert.Equal(t, dto.Message{Role: "user", Content: "separate"}, result.Messages[1])
	assert.Equal(t, "<merge>hello", request.Messages[0].Content)
	request.Messages[0].Content = "hello"
	result, _, err = CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	require.Len(t, result.Messages, 4, "conditional squash must not run without its marker")
}

// Explicitly opt in to a local directory of trusted fixture presets. Never
// transmit their text or infer approval for a discovered transport.
func TestLocalPresetHistoryMatrix(t *testing.T) {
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
		t.Run(f.Name(), func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(dir, f.Name()))
			require.NoError(t, err)
			cfg := &dto.SillyTavernPresetConfig{Preset: raw, User: "Reader", Char: "Writer"}
			if gjson.GetBytes(raw, "extensions.SPreset").Exists() {
				cfg.ScriptRuntime = "spreset-v1"
			}
			report, err := BuildPresetCapabilityReport(cfg, nil)
			require.NoError(t, err)
			report.CheckHistory(cfg)
			require.Empty(t, report.HistoryProbeFailure)
			require.NotNil(t, report.HistoryProbe)
			h := report.HistoryProbe
			t.Logf("mode=%s history=%s inputs=%d/%d replies=%d/%d", cfg.ScriptRuntime, h.Status, h.ExactInputs, h.Inputs, h.Exact, h.Replies)
			require.Equal(t, 3, h.Inputs)
			require.Equal(t, 2, h.Replies)
			require.Equal(t, "completed", h.Status)
			require.Equal(t, 3, h.ExactInputs)
			require.Equal(t, 2, h.Exact)
			require.Equal(t, string(raw), string(cfg.Preset))
		})
	}
	require.Positive(t, tested)
}

func TestSillyTavernScriptRuntimeRealPreset(t *testing.T) {
	path := os.Getenv("ST_SCRIPT_PRESET")
	if path == "" {
		t.Skip("ST_SCRIPT_PRESET enables an offline, local preset compatibility check")
	}
	data, err := os.ReadFile(path)
	require.NoError(t, err)
	config := &dto.SillyTavernPresetConfig{Preset: data, ScriptRuntime: "spreset-v1", User: "Reader", Char: "Guide"}
	config.EnableEmbeddedRegex, config.EnableSendRegex = true, true
	report, err := BuildPresetCapabilityReport(config, nil)
	require.NoError(t, err)
	require.Len(t, report.ReplySources, 1)
	config.ReplyAdapter = &dto.ReplyAdapter{Version: 2, Containers: report.ReplySources}
	t.Run("registry_system_tags", func(t *testing.T) {
		const system = "PRE_NNN <game>TEST_NNN</game> POST_NNN"
		req := &dto.GeneralOpenAIRequest{Model: "example", Messages: []dto.Message{
			{Role: "system", Content: system}, {Role: "user", Content: "TEXT_NNN"},
		}}
		for _, draft := range []string{"", "DRAFT_NNN"} {
			got, err := CompileChatAdaptation(NewAdaptationProfile(config, nil, nil, nil), req, SillyTavernContext{ReviewMaterial: draft}, false)
			require.NoError(t, err)
			var registry string
			for _, m := range got.Request.Messages {
				if m.Role == "tool" && strings.HasPrefix(m.StringContent(), registryPrefix) {
					registry = m.StringContent()
				}
			}
			require.NotEmpty(t, registry)
			assert.Equal(t, 1, strings.Count(registry, system))
			if draft != "" {
				assert.Equal(t, 1, strings.Count(registry, draft))
			}
			req.Messages = append(req.Messages, dto.Message{Role: "assistant", Content: "previous reply"}, dto.Message{Role: "user", Content: "follow-up"})
		}
	})
	result, trace, err := CompileSillyTavernPreset(config, &dto.GeneralOpenAIRequest{
		Model: "example", Messages: []dto.Message{{Role: "user", Content: "Hello."}},
	}, SillyTavernContext{})
	if err != nil {
		t.Logf("local compatibility failure: %v", errors.Unwrap(err))
	}
	require.NoError(t, err)
	require.NotEmpty(t, result.Tools)
	require.NotNil(t, trace.ScriptResponse)
	assert.NotEmpty(t, trace.ScriptResponse.ownedTools)
	for _, message := range result.Messages {
		if text, ok := message.Content.(string); ok {
			assert.NotContains(t, text, "<run_tool_replacement>")
		}
	}
	output, err := trace.ScriptResponse.restoreTools([]byte(`{"choices":[{"index":0,"message":{"role":"assistant","tool_calls":[{"id":"x","type":"function","function":{"name":"soliumbra_reply","arguments":"{\"game_content\":\"Hello, reader.\"}"}}]},"finish_reason":"tool_calls"}]}`), false, time.Now().Add(time.Second))
	require.NoError(t, err)
	assert.Contains(t, string(output), "Hello, reader.")
	assert.NotContains(t, string(output), `"tool_calls":[`)
	for _, kind := range []string{"tools", "json_object", "json_schema", "tool_history", "name_collision"} {
		t.Run("client_"+kind, func(t *testing.T) {
			request := &dto.GeneralOpenAIRequest{Model: "example", Messages: []dto.Message{{Role: "user", Content: "CLIENT_CONTEXT_SENTINEL"}}}
			switch kind {
			case "json_object", "json_schema":
				request.ResponseFormat = &dto.ResponseFormat{Type: kind}
			default:
				name := "lookup"
				if kind == "name_collision" {
					name = report.ReplySources[0].Name
				}
				request.Tools = []dto.ToolCallRequest{{Type: "function", Function: dto.FunctionRequest{
					Name: name, Parameters: []byte(`{"type":"object","properties":{"value":{"type":"string"}}}`),
				}}}
				request.ToolChoice = "required"
				if kind == "tool_history" {
					request.Messages = append(request.Messages,
						dto.Message{Role: "assistant", ToolCalls: []byte(`[{"id":"client_history","type":"function","function":{"name":"lookup","arguments":"{}"}}]`)},
						dto.Message{Role: "tool", ToolCallId: "client_history", Content: "TOOL_RESULT_SENTINEL"},
						dto.Message{Role: "user", Content: "CONTINUATION_SENTINEL"})
				}
			}
			compiled, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
			if kind == "tools" || kind == "tool_history" {
				require.NoError(t, err)
				require.True(t, trace.ScriptResponse.requestHookExecuted)
				require.Equal(t, request.ToolChoice, compiled.ToolChoice)
				require.Equal(t, request.Tools, compiled.Tools)
				raw, marshalErr := common.Marshal(compiled.Messages)
				require.NoError(t, marshalErr)
				require.Contains(t, string(raw), "CLIENT_CONTEXT_SENTINEL")
				if kind == "tool_history" {
					require.Equal(t, 1, strings.Count(string(raw), "TOOL_RESULT_SENTINEL"))
					require.Contains(t, string(raw), "CONTINUATION_SENTINEL")
				}
				return
			}
			require.Error(t, err, "incompatible hooks must not bypass the preset's reply transport")
			require.Nil(t, compiled)
		})
	}
	for _, stream := range []bool{false, true} {
		t.Run("delivery_"+strconv.FormatBool(stream), func(t *testing.T) {
			got, err := CompileChatAdaptation(NewAdaptationProfile(config, nil, nil, nil), &dto.GeneralOpenAIRequest{Model: "example", Messages: []dto.Message{{Role: "user", Content: "Hello."}}}, SillyTavernContext{}, false)
			require.NoError(t, err)
			trace := got.Trace
			recorder := httptest.NewRecorder()
			context, _ := gin.CreateTestContext(recorder)
			context.Set(ClientRequirementsKey, got.Requirements)
			AttachPresetScriptResponse(context, trace)
			filter := BeginResponseTextFilterWithPreset(context, nil, config, "example")
			require.NotNil(t, filter)
			arguments, err := common.Marshal(map[string]string{"game_content": "BODY_SENTINEL\nLINE2\\literal", "summary": "SUMMARY_SENTINEL", "future_section": "FUTURE_SENTINEL"})
			require.NoError(t, err)
			message := map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"index": 0, "id": "reply", "type": "function", "function": map[string]string{"name": trace.ScriptResponse.protocol.contents[0], "arguments": string(arguments)}}}}
			field := "message"
			if stream {
				field = "delta"
			}
			body, err := common.Marshal(map[string]any{"choices": []any{map[string]any{"index": 0, field: message, "finish_reason": "tool_calls"}}, "usage": map[string]int{"total_tokens": 12}})
			require.NoError(t, err)
			if stream {
				context.Writer.Header().Set("Content-Type", "text/event-stream")
				body = append(append([]byte("data: "), body...), []byte("\n\ndata: [DONE]\n\n")...)
			} else {
				context.Writer.Header().Set("Content-Type", "application/json")
			}
			for _, part := range body {
				_, err = context.Writer.Write([]byte{part})
				require.NoError(t, err)
			}
			require.NoError(t, filter.Finish(context, true))
			states := mustResponseChoices(recorder.Body.Bytes(), stream)
			require.Len(t, states, 1)
			for _, state := range states {
				text := state.text.String()
				assert.Contains(t, text, "BODY_SENTINEL\nLINE2\\literal")
				assert.Contains(t, text, "SUMMARY_SENTINEL")
				assert.Contains(t, text, "FUTURE_SENTINEL")
				assert.NotContains(t, text, "<script")
				assert.Empty(t, state.tools)
			}
		})
	}
	for _, mode := range []string{dto.WorldbookInjectionBeforeDefinition, dto.WorldbookInjectionAfterDefinition, dto.WorldbookInjectionBeforeLastUser, dto.WorldbookInjectionAtDepth} {
		t.Run(mode, func(t *testing.T) {
			worldbook := &dto.WorldbookConfig{SemanticsVersion: 2, Enabled: true, InjectionMode: mode, InjectionDepth: 1, Books: []dto.Worldbook{{ID: "local-book", Enabled: true, Entries: []dto.WorldbookEntry{{ID: "local-entry", Enabled: true, Constant: true, Content: "WORLD_BOOK_SENTINEL"}}}}}
			request := &dto.GeneralOpenAIRequest{Model: "example", Messages: []dto.Message{{Role: "user", Content: "FIRST_INPUT_SENTINEL"}, {Role: "assistant", Content: "<think_nya>PAST_THINK_SENTINEL</think_nya>PREVIOUS_REPLY_SENTINEL"}, {Role: "user", Content: "LATEST_INPUT_SENTINEL"}}}
			filtered, err := ApplyRequestTextRegex(nil, config, request, "example")
			require.NoError(t, err)
			compiled, trace, err := CompileWorldbook(worldbook, config, filtered.(*dto.GeneralOpenAIRequest), SillyTavernContext{})
			if err != nil {
				t.Logf("local compatibility failure: %v", errors.Unwrap(err))
			}
			require.NoError(t, err)
			encoded, err := common.Marshal(compiled.Messages)
			require.NoError(t, err)
			for _, sentinel := range []string{"WORLD_BOOK_SENTINEL", "FIRST_INPUT_SENTINEL", "PREVIOUS_REPLY_SENTINEL", "LATEST_INPUT_SENTINEL"} {
				assert.Contains(t, string(encoded), sentinel)
			}
			assert.NotContains(t, string(encoded), "PAST_THINK_SENTINEL", "send-only history cleanup runs before preset compilation")
			require.NotNil(t, trace.Worldbook)
			assert.Equal(t, "included", trace.Worldbook.Entries[0].Reason)
			assert.NotEmpty(t, trace.ScriptResponse.historyTools)
			assert.Equal(t, "LATEST_INPUT_SENTINEL", request.Messages[2].Content)
		})
	}
}

func TestSillyTavernScriptRuntimeResponsePipeline(t *testing.T) {
	config := scriptPresetConfig(t, map[string]any{
		"ToolBindings": map[string]any{"reply": map[string]any{
			"enabled": true, "code": `return {name:"answer",parameters:{type:"object",properties:{text:{type:"string"}}}}`,
		}},
		"OutputPreprocessing": map[string]any{
			"enabled": true, "consumeToolCalls": true,
			"script": `({buffer, final}) => { if (!final) throw Error("expected complete response"); return {output:buffer.toUpperCase(),hold:"",state:{accepted:true}}; }`,
			"toolCallFormatter": map[string]any{
				"enabled": true, "script": `({calls}) => calls.map(c => c.arguments.text).join("|")`,
			},
		},
	})
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	_, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	for _, stream := range []bool{false, true} {
		t.Run(strconv.FormatBool(stream), func(t *testing.T) {
			recorder := httptest.NewRecorder()
			context, _ := gin.CreateTestContext(recorder)
			requirements, err := SnapshotClientRequirements(request)
			require.NoError(t, err)
			context.Set(ClientRequirementsKey, requirements)
			AttachPresetScriptResponse(context, trace)
			filter := BeginResponseTextFilterWithPreset(context, nil, config, "m")
			require.NotNil(t, filter)
			body := `{"choices":[{"index":0,"message":{"role":"assistant","reasoning_content":"unchanged","tool_calls":[{"id":"a","type":"function","function":{"name":"answer","arguments":"{\"text\":\"one\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"total_tokens":23}}`
			if stream {
				context.Writer.Header().Set("Content-Type", "text/event-stream")
				body = "data: " + `{"choices":[{"index":0,"delta":{"reasoning_content":"unchanged","tool_calls":[{"index":0,"id":"a","function":{"name":"ans","arguments":"{\"text\":"}}]},"finish_reason":null}]}` + "\n\n" +
					"data: " + `{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"wer","arguments":"\"one\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"total_tokens":23}}` + "\n\n" +
					"data: [DONE]\n\n"
			} else {
				context.Writer.Header().Set("Content-Type", "application/json")
			}
			_, err = context.Writer.Write([]byte(body))
			require.NoError(t, err)
			require.NoError(t, filter.Finish(context, true))
			result := recorder.Body.String()
			assert.Contains(t, result, `"content":"ONE"`)
			assert.NotContains(t, result, `"tool_calls"`)
			assert.NotContains(t, result, `"name":"answer"`)
			assert.Contains(t, result, `"reasoning_content":"unchanged"`)
			assert.Contains(t, result, `"total_tokens":23`)
			assert.Contains(t, result, `"finish_reason":"stop"`)
		})
	}
}

func TestSillyTavernUnknownEnabledOrderEntryIsDiagnosed(t *testing.T) {
	config := &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"chatHistory","marker":true}],"prompt_order":[{"order":[{"identifier":"missing","enabled":true},{"identifier":"chatHistory","enabled":true}]}]}`)}
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	compiled, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	assert.Equal(t, request.Messages, compiled.Messages)
	assert.Contains(t, trace.Warnings, `enabled prompt_order identifier "missing" has no matching prompt`)
	config.ContextMode = "exact"
	config.ReferenceSource = "custom"
	_, _, err = CompileSillyTavernPreset(config, request, SillyTavernContext{User: "u", Char: "c", Markers: map[string]string{}, ChatHistory: request.Messages, DialogueExamples: [][]dto.Message{}})
	require.ErrorContains(t, err, "missing")
}

func TestSillyTavernInactiveGenerationPromptIsDiagnosed(t *testing.T) {
	config := &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"chatHistory","marker":true},{"identifier":"continue","content":"continue only","injection_trigger":["continue"]}],"prompt_order":[{"order":[{"identifier":"chatHistory","enabled":true},{"identifier":"continue","enabled":true}]}]}`)}
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	compiled, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	assert.Equal(t, request.Messages, compiled.Messages)
	assert.Contains(t, trace.Warnings, `preset prompt "continue" is not applicable to normal generation`)
}

// The checked-in hashes were computed from real provider-bound SillyTavern
// captures. The preset itself remains in the user's archive rather than being
// copied into source control. Set ST_PRESET_ZIP to run this offline regression.
func TestSillyTavernARGOGolden(t *testing.T) {
	archivePath := os.Getenv("ST_PRESET_ZIP")
	if archivePath == "" {
		t.Skip("ST_PRESET_ZIP is required")
	}
	fixtureBytes, err := os.ReadFile("testdata/sillytavern-golden/ARGO-1.6/reference.json")
	require.NoError(t, err)
	var fixture struct {
		Context struct {
			User               string `json:"user"`
			Char               string `json:"char"`
			CurrentUserMessage string `json:"current_user_message"`
		} `json:"context"`
		ProviderFields map[string]any        `json:"provider_fields"`
		Modes          map[string][][]string `json:"modes"`
	}
	require.NoError(t, json.Unmarshal(fixtureBytes, &fixture))
	archive, err := zip.OpenReader(archivePath)
	require.NoError(t, err)
	defer archive.Close()
	var preset []byte
	for _, file := range archive.File {
		if file.Name == "ARGO-1.6.json" {
			reader, openErr := file.Open()
			require.NoError(t, openErr)
			preset, err = io.ReadAll(reader)
			require.NoError(t, reader.Close())
			require.NoError(t, err)
			break
		}
	}
	require.NotEmpty(t, preset)
	randomID := regexp.MustCompile(`[0-9A-F]{64}`)
	for _, mode := range []string{"none", "strict"} {
		t.Run(mode, func(t *testing.T) {
			stream := true
			request := &dto.GeneralOpenAIRequest{Model: "oracle-test", Stream: &stream, Messages: []dto.Message{{Role: "user", Content: fixture.Context.CurrentUserMessage}}}
			compiled, _, compileErr := CompileSillyTavernPreset(&dto.SillyTavernPresetConfig{
				Preset: preset, User: fixture.Context.User, Char: fixture.Context.Char,
				PostProcessing: mode, ReferenceSource: "custom",
			}, request, SillyTavernContext{})
			require.NoError(t, compileErr)
			golden := fixture.Modes[mode]
			require.Len(t, compiled.Messages, len(golden), "message boundaries/count differ from real SillyTavern capture")
			for index, message := range compiled.Messages {
				require.Len(t, golden[index], 2)
				assert.Equalf(t, golden[index][0], message.Role, "message[%d].role", index)
				content, ok := message.Content.(string)
				require.Truef(t, ok, "message[%d].content must be text", index)
				contentHash := sha256.Sum256([]byte(randomID.ReplaceAllString(content, "<RANDOM>")))
				assert.Equalf(t, golden[index][1], fmt.Sprintf("%x", contentHash), "message[%d].content SHA-256", index)
			}
			compiledJSON, marshalErr := common.Marshal(compiled)
			require.NoError(t, marshalErr)
			var fields map[string]any
			require.NoError(t, common.Unmarshal(compiledJSON, &fields))
			delete(fields, "messages")
			assert.Equal(t, fixture.ProviderFields, fields, "provider request fields")
		})
	}
}

func TestCompileSillyTavernPresetPreservesStructureAndContext(t *testing.T) {
	config := &dto.SillyTavernPresetConfig{Preset: []byte(`{
		"name":"ARGO-like","temperature":0,"openai_max_tokens":120,
		"prompts":[
			{"identifier":"setup","role":"system","content":"{{setvar::id::{{random::A}}}}SETTINGS {{getvar::id}}"},
			{"identifier":"charDescription","role":"system","marker":true},
			{"identifier":"main","role":"system","content":"FILE {{user}} {{char}} {{getvar::id}}"},
			{"identifier":"before","role":"user","content":"<主体>","injection_position":1,"injection_depth":1,"injection_order":100},
			{"identifier":"chatHistory","marker":true},
			{"identifier":"after","role":"user","content":"</主体>","injection_position":1,"injection_depth":0,"injection_order":100},
			{"identifier":"config","role":"system","content":"CONFIG"}
		],
		"prompt_order":[{"character_id":100001,"order":[
			{"identifier":"setup","enabled":true},{"identifier":"charDescription","enabled":true},
			{"identifier":"main","enabled":true},{"identifier":"before","enabled":true},
			{"identifier":"chatHistory","enabled":true},{"identifier":"after","enabled":true},
			{"identifier":"config","enabled":true}
		]}]
	}`), User: "苍阳", Char: "乔治"}
	media := []any{map[string]any{"type": "text", "text": "你好"}, map[string]any{"type": "image_url", "image_url": map[string]any{"url": "https://example.test/img.png"}}}
	request := &dto.GeneralOpenAIRequest{Model: "test-model", Messages: []dto.Message{
		{Role: "system", Content: "角色与世界状态"},
		{Role: "assistant", Content: "早上好"},
		{Role: "user", Content: media},
	}}
	compiled, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	require.Len(t, compiled.Messages, 8)
	assert.Equal(t, "SETTINGS A", compiled.Messages[0].Content)
	assert.Equal(t, "FILE 苍阳 乔治 A", compiled.Messages[1].Content)
	assert.Equal(t, "角色与世界状态", compiled.Messages[2].Content)
	assert.Equal(t, "<主体>", compiled.Messages[4].Content)
	assert.Equal(t, "早上好", compiled.Messages[3].Content)
	assert.Equal(t, media, compiled.Messages[5].Content)
	assert.Equal(t, "</主体>", compiled.Messages[6].Content)
	assert.Equal(t, "CONFIG", compiled.Messages[7].Content)
	assert.Equal(t, "in_chat", trace.Messages[4].Source)
	assert.Equal(t, "chat_history", trace.Messages[5].Source)
	assert.Contains(t, strings.Join(trace.Warnings, ","), "not inferred as SillyTavern markers")
	require.NotNil(t, compiled.Temperature)
	assert.Zero(t, *compiled.Temperature)
	require.NotNil(t, compiled.MaxTokens)
	assert.Equal(t, uint(120), *compiled.MaxTokens)
	assert.Len(t, request.Messages, 3)
	config.Patches = []dto.SillyTavernPresetPatch{{Identifier: "config", Find: "CONFIG", Replace: "CUSTOM"}}
	patched, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	assert.Equal(t, "CUSTOM", patched.Messages[7].Content)
}

func TestSillyTavernSavedEntryContentAndOrderAreApplied(t *testing.T) {
	// This is the channel settings payload after editing and saving a preset.
	settingsJSON := []byte(`{"sillytavern_preset":{"post_processing":"none","preset":{"prompts":[{"identifier":"first","name":"Renamed","role":"assistant","content":"edited {{user}}"},{"identifier":"second","role":"system","content":"second"},{"identifier":"off","role":"system","content":"disabled"},{"identifier":"chatHistory","marker":true}],"prompt_order":[{"character_id":100000,"order":[{"identifier":"first","enabled":true}]},{"character_id":100001,"order":[{"identifier":"second","enabled":true},{"identifier":"first","enabled":true},{"identifier":"off","enabled":false},{"identifier":"chatHistory","enabled":true}]}]},"user":"Alice"}}`)
	var settings dto.ChannelOtherSettings
	require.NoError(t, common.Unmarshal(settingsJSON, &settings))
	// Simulate serialization and reopening the saved channel.
	saved, err := common.Marshal(settings)
	require.NoError(t, err)
	require.NoError(t, common.Unmarshal(saved, &settings))
	request := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "client"}}}
	got, _, err := CompileSillyTavernPreset(settings.SillyTavernPreset, request, SillyTavernContext{})
	require.NoError(t, err)
	require.Len(t, got.Messages, 3)
	assert.Equal(t, []dto.Message{{Role: "system", Content: "second"}, {Role: "assistant", Content: "edited Alice"}, {Role: "user", Content: "client"}}, got.Messages)
	assert.Equal(t, []dto.Message{{Role: "user", Content: "client"}}, request.Messages)
}

func TestSillyTavernPostProcessingModes(t *testing.T) {
	input := []presetMessage{
		{message: dto.Message{Role: "system", Content: "setup"}, id: "setup"},
		{message: dto.Message{Role: "system", Content: "rules"}, id: "rules"},
		{message: dto.Message{Role: "user", Content: "first"}, id: "first"},
		{message: dto.Message{Role: "user", Content: "second"}, id: "second"},
		{message: dto.Message{Role: "assistant", Content: "reply"}, id: "reply"},
		{message: dto.Message{Role: "system", Content: "late rules"}, id: "late"},
		{message: dto.Message{Role: "user", Content: "last"}, id: "last"},
	}
	// The "none" option must not invoke post-processing: boundaries and roles
	// are retained, even when adjacent messages have identical roles.
	assert.Equal(t, []string{"system", "system", "user", "user", "assistant", "system", "user"}, []string{
		input[0].message.Role, input[1].message.Role, input[2].message.Role, input[3].message.Role,
		input[4].message.Role, input[5].message.Role, input[6].message.Role,
	})
	strict, err := strictSillyTavernPostProcess(input)
	require.NoError(t, err)
	require.Len(t, strict, 4)
	assert.Equal(t, "system", strict[0].message.Role)
	assert.Equal(t, "setup\n\nrules", strict[0].message.Content)
	assert.Equal(t, "user", strict[1].message.Role)
	assert.Equal(t, "first\n\nsecond", strict[1].message.Content)
	assert.Equal(t, "assistant", strict[2].message.Role)
	assert.Equal(t, "user", strict[3].message.Role)
	assert.Equal(t, "late rules\n\nlast", strict[3].message.Content)
	// The transformation must not mutate the source messages, so retries and
	// channel comparisons can still inspect their original boundaries.
	assert.Equal(t, "system", input[5].message.Role)
	assert.Equal(t, "late rules", input[5].message.Content)

	placeholder, err := strictSillyTavernPostProcess([]presetMessage{{message: dto.Message{Role: "system", Content: "only system"}}})
	require.NoError(t, err)
	require.Len(t, placeholder, 2)
	assert.Equal(t, "[Start a new chat]", placeholder[1].message.Content)

	merged := mergeAdjacentSillyTavernRoles(input)
	require.Len(t, merged, 5)
	assert.Equal(t, "setup\n\nrules", merged[0].message.Content)
	assert.Equal(t, "first\n\nsecond", merged[1].message.Content)
	assert.Equal(t, "assistant", merged[2].message.Role)
	assert.Equal(t, "system", merged[3].message.Role)

	semiStrict, err := semiStrictSillyTavernPostProcess(input)
	require.NoError(t, err)
	require.Len(t, semiStrict, 4)
	assert.Equal(t, "system", semiStrict[0].message.Role)
	assert.Equal(t, "setup\n\nrules", semiStrict[0].message.Content)
	assert.Equal(t, "user", semiStrict[3].message.Role)
	assert.Equal(t, "late rules\n\nlast", semiStrict[3].message.Content)

	singleUser, err := singleUserSillyTavernPostProcess(input, "", "")
	require.NoError(t, err)
	require.Len(t, singleUser, 1)
	assert.Equal(t, "user", singleUser[0].message.Role)
	assert.Equal(t, "setup\n\nrules\n\nfirst\n\nsecond\n\nreply\n\nlate rules\n\nlast", singleUser[0].message.Content)
}

func TestSillyTavernPostProcessingAliases(t *testing.T) {
	preset := []byte(`{"prompts":[{"identifier":"main","content":"main"}],"prompt_order":[{"order":[{"identifier":"main","enabled":true}]}]}`)
	request := &dto.GeneralOpenAIRequest{Model: "test", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	for _, mode := range []string{"claude", "semi", "single"} {
		t.Run(mode, func(t *testing.T) {
			config := &dto.SillyTavernPresetConfig{Preset: preset, PostProcessing: mode}
			compiled, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
			require.NoError(t, err)
			require.NotEmpty(t, compiled.Messages)
		})
	}
}

func TestSillyTavernSingleUserPrefixesSpeakersOnlyOnce(t *testing.T) {
	config := &dto.SillyTavernPresetConfig{
		Preset: []byte(`{"prompts":[{"identifier":"main","content":"policy"}],"prompt_order":[{"order":[{"identifier":"main","enabled":true}]}]}`),
		User:   "Alice", Char: "Bob", PostProcessing: "single_user",
	}
	request := &dto.GeneralOpenAIRequest{
		Model: "test",
		Messages: []dto.Message{
			{Role: "user", Content: "hello"},
			{Role: "assistant", Content: "Bob: welcome"},
		},
	}
	compiled, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	require.Len(t, compiled.Messages, 1)
	assert.Equal(t, "user", compiled.Messages[0].Role)
	assert.Equal(t, "policy\n\nAlice: hello\n\nBob: welcome", compiled.Messages[0].Content)
	assert.Equal(t, "hello", request.Messages[0].Content)
}

func TestSillyTavernToolTextAddsOnlyDeclarativeTransportTool(t *testing.T) {
	request := &dto.GeneralOpenAIRequest{
		Model:    "test",
		Messages: []dto.Message{{Role: "user", Content: "hello"}},
		Tools: []dto.ToolCallRequest{{
			Type:     "function",
			Function: dto.FunctionRequest{Name: "lookup"},
		}},
	}
	config := &dto.SillyTavernPresetConfig{
		ToolText: &dto.SillyTavernToolText{Enabled: true, Name: "newapi_text", Argument: "display_stream"},
		Preset:   []byte(`{"prompts":[{"identifier":"main","content":"policy"}],"prompt_order":[{"order":[{"identifier":"main","enabled":true}]}]}`),
	}
	compiled, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.Error(t, err, "a reply transport cannot be added beside client business tools")
	require.Nil(t, compiled)
	request.Tools = nil
	compiled, _, err = CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	require.Len(t, compiled.Tools, 1)
	assert.Equal(t, "newapi_text", compiled.Tools[0].Function.Name)
	assert.JSONEq(t, `{"type":"object","properties":{"display_stream":{"type":"string","description":"The complete user-visible response text."}},"required":["display_stream"]}`, string(compiled.Tools[0].Function.Parameters))
	assert.Nil(t, compiled.ToolChoice)
	assert.Empty(t, request.Tools, "compilation must not mutate client tools")
}

func TestSillyTavernExternalPresetCompatibility(t *testing.T) {
	path := os.Getenv("ST_COMPAT_PRESET_PATH")
	if path == "" {
		t.Skip("ST_COMPAT_PRESET_PATH is required")
	}
	preset, err := os.ReadFile(path)
	require.NoError(t, err)
	config := &dto.SillyTavernPresetConfig{Preset: preset, User: "User", Char: "Assistant"}
	request := &dto.GeneralOpenAIRequest{Model: "test", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	before := string(config.Preset)
	for _, mode := range []string{"none", "merge", "semi_strict", "strict", "single_user"} {
		t.Run(mode, func(t *testing.T) {
			config.PostProcessing = mode
			compiled, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
			require.NoError(t, err)
			require.NotEmpty(t, compiled.Messages)
			assert.Contains(t, trace.Warnings, "Browser scripts are preserved but not executed; use native declarative features for server-side compatibility")
			for _, message := range compiled.Messages {
				if content, ok := message.Content.(string); ok {
					assert.NotRegexp(t, `(?i)\{\{roll[ :]+`, content, "numeric macros must expand automatically in the imported preset")
				}
			}
			assert.NotContains(t, strings.Join(trace.Warnings, ","), "unsupported dice macro")
			assert.Equal(t, "hello", request.Messages[0].Content)
			assert.Equal(t, before, string(config.Preset))
		})
	}
}

func TestSillyTavernToolTextDoesNotOverrideExplicitToolChoice(t *testing.T) {
	choice := "required"
	request := &dto.GeneralOpenAIRequest{Model: "test", ToolChoice: &choice, Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	config := &dto.SillyTavernPresetConfig{
		ToolText: &dto.SillyTavernToolText{Enabled: true, Name: "newapi_text", Argument: "display_stream"},
		Preset:   []byte(`{"prompts":[{"identifier":"main","content":"policy"}],"prompt_order":[{"order":[{"identifier":"main","enabled":true}]}]}`),
	}
	_, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.ErrorContains(t, err, "explicit client tool_choice")
}

// ST_ORACLE_CAPTURE_URL points at a local mock provider that has captured a
// real SillyTavern /v1/chat/completions request. This intentionally compares
// against the provider-bound payload, not another implementation of ST logic.
func TestSillyTavernARGOOracle(t *testing.T) {
	archivePath, captureURL := os.Getenv("ST_PRESET_ZIP"), os.Getenv("ST_ORACLE_CAPTURE_URL")
	if archivePath == "" || captureURL == "" {
		t.Skip("ST_PRESET_ZIP and ST_ORACLE_CAPTURE_URL are required")
	}
	archive, err := zip.OpenReader(archivePath)
	require.NoError(t, err)
	defer archive.Close()
	var preset []byte
	for _, file := range archive.File {
		if file.Name != "ARGO-1.6.json" {
			continue
		}
		reader, openErr := file.Open()
		require.NoError(t, openErr)
		preset, err = io.ReadAll(reader)
		require.NoError(t, reader.Close())
		require.NoError(t, err)
	}
	require.NotEmpty(t, preset)
	response, err := http.Get(captureURL)
	require.NoError(t, err)
	defer response.Body.Close()
	require.Equal(t, http.StatusOK, response.StatusCode)
	var captured []struct {
		Body json.RawMessage `json:"body"`
	}
	require.NoError(t, common.DecodeJson(response.Body, &captured))
	require.Len(t, captured, 2, "capture once with None, then once with Strict using the same temporary chat input")
	for captureIndex, mode := range []string{"none", "strict"} {
		t.Run(mode, func(t *testing.T) {
			var oracleRequest struct {
				Messages []struct {
					Role    string `json:"role"`
					Content string `json:"content"`
				} `json:"messages"`
			}
			require.NoError(t, common.Unmarshal(captured[captureIndex].Body, &oracleRequest))
			oracle := oracleRequest.Messages
			stream := true
			request := &dto.GeneralOpenAIRequest{Model: "oracle-test", Stream: &stream, Messages: []dto.Message{{Role: "user", Content: "<reader_input>\n你好，这是一次预设差分测试。\n</reader_input>"}}}
			compiled, _, compileErr := CompileSillyTavernPreset(&dto.SillyTavernPresetConfig{Preset: preset, User: "阳", Char: "Assistant", PostProcessing: mode, ReferenceSource: "custom"}, request, SillyTavernContext{})
			require.NoError(t, compileErr)
			assert.Equal(t, len(oracle), len(compiled.Messages), "message boundary/count")
			randomID := regexp.MustCompile(`[0-9A-F]{64}`)
			for index := range min(len(oracle), len(compiled.Messages)) {
				actual := compiled.Messages[index]
				assert.Equalf(t, oracle[index].Role, actual.Role, "message[%d].role", index)
				content, ok := actual.Content.(string)
				require.Truef(t, ok, "message[%d].content must be string", index)
				assert.Equalf(t, randomID.ReplaceAllString(oracle[index].Content, "<RANDOM>"), randomID.ReplaceAllString(content, "<RANDOM>"), "message[%d].content", index)
			}
			var oracleFields, compiledFields map[string]any
			require.NoError(t, common.Unmarshal(captured[captureIndex].Body, &oracleFields))
			compiledJSON, marshalErr := common.Marshal(compiled)
			require.NoError(t, marshalErr)
			require.NoError(t, common.Unmarshal(compiledJSON, &compiledFields))
			delete(oracleFields, "messages")
			delete(compiledFields, "messages")
			assert.Equal(t, oracleFields, compiledFields, "provider-bound request fields")
		})
	}
}

// Set ST_PRESET_ZIP to the user's preset archive to verify real-world import
// and the ARGO prompt structure without checking private preset text into git.
func TestSillyTavernPresetArchive(t *testing.T) {
	archivePath := os.Getenv("ST_PRESET_ZIP")
	if archivePath == "" {
		t.Skip("ST_PRESET_ZIP is not set")
	}
	archive, err := zip.OpenReader(archivePath)
	require.NoError(t, err)
	defer archive.Close()
	for _, file := range archive.File {
		reader, openErr := file.Open()
		require.NoError(t, openErr)
		body, readErr := io.ReadAll(io.LimitReader(reader, dto.MaxSillyTavernPresetBytes+1))
		require.NoError(t, reader.Close())
		require.NoError(t, readErr)
		config := &dto.SillyTavernPresetConfig{Preset: body}
		_, validateErr := config.ParseAndValidate()
		require.NoError(t, validateErr, file.Name)
		config.EnableEmbeddedRegex = true
		responseScripts, regexWarnings := compilePresetResponseRegex(config, "test-model")
		t.Logf("%s: %d receive-side scripts active, %d compatibility warnings", file.Name, len(responseScripts), len(regexWarnings))
		require.NotEmpty(t, responseScripts, file.Name)
		config.EnableEmbeddedRegex = false
		if file.Name != "ARGO-1.6.json" {
			continue
		}
		request := &dto.GeneralOpenAIRequest{Model: "test-model", Messages: []dto.Message{
			{Role: "system", Content: "角色背景"}, {Role: "user", Content: "你好"},
		}}
		compiled, trace, compileErr := CompileSillyTavernPreset(config, request, SillyTavernContext{User: "苍阳", Char: "乔治"})
		require.NoError(t, compileErr)
		require.NotEmpty(t, trace.Messages)
		var before, current, after int = -1, -1, -1
		for index, message := range compiled.Messages {
			if message.Content == "<主体>" {
				before = index
			}
			if message.Content == "你好" {
				current = index
			}
			if message.Content == "</主体>" {
				after = index
			}
			if content, ok := message.Content.(string); ok {
				assert.NotContains(t, content, "{{random::")
				assert.NotContains(t, content, "{{setvar::")
				assert.NotContains(t, content, "{{getvar::")
			}
		}
		assert.True(t, before >= 0 && before < current && current < after, "ARGO in-chat brackets should surround the current user message")
		assert.False(t, strings.Contains(strings.Join(trace.Warnings, ","), "unsupported macro"))
		config.Patches = []dto.SillyTavernPresetPatch{{Identifier: "jailbreak", Find: "⦿ 篇幅定额：\n思考1000字，页眉50字，主体1000字", Replace: ""}}
		patched, _, patchErr := CompileSillyTavernPreset(config, request, SillyTavernContext{User: "苍阳", Char: "乔治"})
		require.NoError(t, patchErr)
		for _, message := range patched.Messages {
			if content, ok := message.Content.(string); ok {
				assert.NotContains(t, content, "思考1000字，页眉50字，主体1000字")
			}
		}
	}
}

func TestCompileSillyTavernPresetModelFilterAndMalformedPreset(t *testing.T) {
	request := &dto.GeneralOpenAIRequest{Model: "other", Messages: []dto.Message{{Role: "user", Content: "Hello"}}}
	config := &dto.SillyTavernPresetConfig{Models: []string{"selected"}, Preset: []byte(`{"prompts":[{"identifier":"main","role":"system","content":"Hi"}],"prompt_order":[{"character_id":100001,"order":[{"identifier":"main","enabled":true}]}]}`)}
	compiled, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	assert.Same(t, request, compiled)
	config.Preset = []byte(`{"prompts":[]}`)
	compiled, _, err = CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	assert.Same(t, request, compiled)
	// An unrelated model bypasses this preset; validate malformed data only
	// after selecting a model to which the preset actually applies.
	request.Model = "selected"
	_, _, err = CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.Error(t, err)
}

func TestSillyTavernPresetRejectsDuplicateOrderEntries(t *testing.T) {
	for _, identifier := range []string{"chatHistory", "main"} {
		t.Run(identifier, func(t *testing.T) {
			config := &dto.SillyTavernPresetConfig{Preset: []byte(fmt.Sprintf(`{"prompts":[{"identifier":%q,"content":"POLICY"}],"prompt_order":[{"order":[{"identifier":%q,"enabled":true},{"identifier":%q,"enabled":true}]}]}`, identifier, identifier, identifier))}
			_, err := config.ParseAndValidate()
			require.ErrorContains(t, err, "duplicate prompt_order identifier")
		})
	}
}

func TestSillyTavernPresetRejectsHistoryTriggerThatDropsClientMessages(t *testing.T) {
	config := &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"main","content":"POLICY"},{"identifier":"chatHistory","marker":true,"injection_trigger":["continue"]}],"prompt_order":[{"order":[{"identifier":"main","enabled":true},{"identifier":"chatHistory","enabled":true}]}]}`)}
	request := &dto.GeneralOpenAIRequest{Model: "test", Messages: []dto.Message{{Role: "user", Content: "CURRENT REQUEST"}}}
	_, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.ErrorContains(t, err, "chatHistory")
	assert.Equal(t, "CURRENT REQUEST", request.Messages[0].Content)
}

func TestSillyTavernPresetSingleCandidateOverridesClient(t *testing.T) {
	for _, policy := range []string{"preset", "client"} {
		t.Run(policy, func(t *testing.T) {
			three := 3
			request := &dto.GeneralOpenAIRequest{Model: "test", N: &three, Messages: []dto.Message{{Role: "user", Content: "HELLO"}}}
			config := &dto.SillyTavernPresetConfig{ParameterPolicy: policy, Preset: []byte(`{"n":1,"prompts":[{"identifier":"chatHistory","marker":true}],"prompt_order":[{"order":[{"identifier":"chatHistory","enabled":true}]}]}`)}
			compiled, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
			require.NoError(t, err)
			expected := 1
			if policy == "client" {
				expected = 3
			}
			require.NotNil(t, compiled.N)
			assert.Equal(t, expected, *compiled.N)
			assert.Equal(t, 3, *request.N, "compilation must not mutate the client's request")
		})
	}
}

func TestSillyTavernPresetKeepsDefaultCandidateOmitted(t *testing.T) {
	request := &dto.GeneralOpenAIRequest{Model: "test", Messages: []dto.Message{{Role: "user", Content: "HELLO"}}}
	config := &dto.SillyTavernPresetConfig{Preset: []byte(`{"n":1,"prompts":[{"identifier":"chatHistory","marker":true}],"prompt_order":[{"order":[{"identifier":"chatHistory","enabled":true}]}]}`)}
	compiled, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	assert.Nil(t, compiled.N)
}

func TestSillyTavernPresetIndependentCharacterOrdersKeepHistoryOnce(t *testing.T) {
	request := &dto.GeneralOpenAIRequest{Model: "test", Messages: []dto.Message{{Role: "user", Content: "HELLO"}}}
	config := &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"chatHistory","marker":true,"injection_trigger":["normal","continue"]}],"prompt_order":[{"character_id":100000,"order":[{"identifier":"chatHistory","enabled":true}]},{"character_id":100001,"order":[{"identifier":"chatHistory","enabled":true}]}]}`)}
	compiled, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	require.Len(t, compiled.Messages, 1)
	assert.Equal(t, "HELLO", compiled.Messages[0].Content)
}

func TestDecodeSillyTavernContextKeepsStructuredMarkers(t *testing.T) {
	context, err := DecodeSillyTavernContext(strings.NewReader(`{"model":"test-model","_sillytavern_context":{"user":"苍阳","markers":{"scenario":"春日"},"chat_history":[{"role":"user","content":"你好"}]}}`))
	require.NoError(t, err)
	assert.Equal(t, "苍阳", context.User)
	assert.Equal(t, "春日", context.Markers["scenario"])
	require.Len(t, context.ChatHistory, 1)
	assert.Equal(t, "你好", context.ChatHistory[0].Content)
}

func TestCompileSillyTavernPresetStructuredMarkersExamplesAndSquash(t *testing.T) {
	config := &dto.SillyTavernPresetConfig{ParameterPolicy: "client", Preset: []byte(`{
		"squash_system_messages":true,"new_chat_prompt":"Begin","new_example_chat_prompt":"[Example Chat]",
		"scenario_format":"Scenario: {{scenario}}","temperature":1,
		"prompts":[
			{"identifier":"first","role":"system","content":"One"},
			{"identifier":"scenario","role":"system","marker":true},
			{"identifier":"dialogueExamples","marker":true},
			{"identifier":"chatHistory","marker":true}
		],
		"prompt_order":[{"character_id":100001,"order":[
			{"identifier":"first","enabled":true},{"identifier":"scenario","enabled":true},
			{"identifier":"dialogueExamples","enabled":true},{"identifier":"chatHistory","enabled":true}
		]}]
	}`)}
	clientTemperature := 0.25
	request := &dto.GeneralOpenAIRequest{Model: "test-model", Temperature: &clientTemperature, Messages: []dto.Message{{Role: "user", Content: "ignored when chat_history is explicit"}}}
	context := SillyTavernContext{
		Markers:          map[string]string{"scenario": "spring"},
		DialogueExamples: [][]dto.Message{{{Role: "user", Content: "sample"}}},
		ChatHistory:      []dto.Message{{Role: "user", Content: "current"}},
	}
	compiled, trace, err := CompileSillyTavernPreset(config, request, context)
	require.NoError(t, err)
	require.Len(t, compiled.Messages, 5)
	assert.Equal(t, "One\nScenario: spring", compiled.Messages[0].Content)
	assert.Equal(t, "[Example Chat]", compiled.Messages[1].Content)
	assert.Equal(t, "system", compiled.Messages[2].Role)
	assert.Equal(t, "sample", compiled.Messages[2].Content)
	assert.Equal(t, "Begin", compiled.Messages[3].Content)
	assert.Equal(t, "current", compiled.Messages[4].Content)
	assert.Equal(t, "dialogue_example", trace.Messages[2].Source)
	assert.Equal(t, clientTemperature, *compiled.Temperature)
	config.ContextMode = "exact"
	config.ReferenceSource = "custom"
	_, _, err = CompileSillyTavernPreset(config, request, context)
	require.ErrorContains(t, err, "requires user, char")
	context.User, context.Char = "阳", "Assistant"
	exact, exactTrace, err := CompileSillyTavernPreset(config, request, context)
	require.NoError(t, err)
	assert.Equal(t, "exact", exactTrace.Mode)
	assert.Equal(t, compiled.Messages, exact.Messages)
	delete(context.Markers, "scenario")
	_, _, err = CompileSillyTavernPreset(config, request, context)
	require.ErrorContains(t, err, `missing marker "scenario"`)
}

func TestSillyTavernEntryAndEmbeddedRegexOverrides(t *testing.T) {
	config := &dto.SillyTavernPresetConfig{Preset: []byte(`{
		"prompts":[{"identifier":"main","role":"system","content":"ENABLED"},{"identifier":"optional","role":"system","content":"OPTIONAL"},{"identifier":"chatHistory","marker":true}],
		"prompt_order":[{"character_id":100001,"order":[{"identifier":"main","enabled":true},{"identifier":"optional","enabled":false},{"identifier":"chatHistory","enabled":true}]}],
		"extensions":{"regex_scripts":[
			{"id":"send","scriptName":"send","findRegex":"/foo/gi","replaceString":"bar","placement":[1],"promptOnly":true},
			{"id":"display","scriptName":"display","findRegex":"/bar/g","replaceString":"<script>bad()</script>","placement":[2],"markdownOnly":true}
		]}
	}`), EntryOverrides: map[string]bool{"main": false, "optional": true}, EnableEmbeddedRegex: true}
	request := &dto.GeneralOpenAIRequest{Model: "test-model", Messages: []dto.Message{{Role: "user", Content: "FOO foo"}, {Role: "assistant", Content: "bar"}}}
	compiled, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	require.Len(t, compiled.Messages, 3)
	assert.Equal(t, "OPTIONAL", compiled.Messages[0].Content)
	assert.Equal(t, "FOO foo", compiled.Messages[1].Content, "receive-side regex must not alter upstream prompts")
	assert.Equal(t, "bar", compiled.Messages[2].Content, "display-only scripts must not rewrite API content")
	assert.Equal(t, "FOO foo", request.Messages[0].Content, "the original request must remain unchanged")
	config.EnableEmbeddedRegex = false
	plain, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	assert.Equal(t, "FOO foo", plain.Messages[1].Content)
	config.EntryOverrides["unknown"] = true
	_, err = config.ParseAndValidate()
	require.ErrorContains(t, err, "unknown prompt")
	delete(config.EntryOverrides, "unknown")
	config.EntryOverrides["chatHistory"] = false
	withoutHistory, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	require.Len(t, withoutHistory.Messages, 1, "disabling the chatHistory entry must remove history, not silently append it")
}

func TestSillyTavernTimeAndManualMacros(t *testing.T) {
	config := &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"main","content":"{{isodate}} {{isotime}} {{weekday}} {{custom}} {{date}}"},{"identifier":"chatHistory","marker":true}],"prompt_order":[{"character_id":100001,"order":[{"identifier":"main","enabled":true},{"identifier":"chatHistory","enabled":true}]}]}`), TimeZone: "Asia/Shanghai", MacroValues: map[string]string{"custom": "ready", "date": "第一年春一日"}}
	request := &dto.GeneralOpenAIRequest{Model: "test-model", Messages: []dto.Message{{Role: "user", Content: "hi"}}}
	compiled, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{Now: time.Date(2026, 9, 26, 16, 30, 0, 0, time.UTC)})
	require.NoError(t, err)
	assert.Equal(t, "2026-09-27 00:30 Sunday ready 第一年春一日", compiled.Messages[0].Content)
	config.TimeZone = "not/a/timezone"
	_, err = config.ParseAndValidate()
	require.ErrorContains(t, err, "IANA time zone")
}

func TestSillyTavernRollMacroIsAutomaticAndSupportsSTSyntax(t *testing.T) {
	for _, test := range []struct {
		input    string
		min, max int64
	}{
		{"{{roll 1999999}}", 1, 1999999},
		{"{{roll 1d99999}}", 1, 99999},
		{"{{roll::1d20}}", 1, 20},
		{"{{roll:2d6+3}}", 5, 15},
		{"{{dice::d4}}", 1, 4},
		{"{{ROLL 2d1-3}}", -1, -1},
	} {
		t.Run(test.input, func(t *testing.T) {
			config := &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"main","content":"` + test.input + `"}],"prompt_order":[{"order":[{"identifier":"main","enabled":true}]}]}`)}
			request := &dto.GeneralOpenAIRequest{Model: "test", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
			compiled, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
			require.NoError(t, err)
			require.NotEmpty(t, compiled.Messages)
			content, ok := compiled.Messages[0].Content.(string)
			require.True(t, ok)
			assert.NotContains(t, content, "{{roll")
			assert.NotContains(t, content, "{{dice")
			assert.NotContains(t, strings.Join(trace.Warnings, ","), "unsupported dice macro")
			value, err := strconv.ParseInt(content, 10, 64)
			require.NoError(t, err)
			assert.GreaterOrEqual(t, value, test.min)
			assert.LessOrEqual(t, value, test.max)
		})
	}
}

func TestSillyTavernRollMacroRejectsUnsafeFormula(t *testing.T) {
	for _, formula := range []string{"0", "0d20", "1001d20", "1d100000001", "1d20+nope", "1d", "1d1+9223372036854775807"} {
		_, ok := rollSillyTavernDice(formula, nil)
		assert.False(t, ok, formula)
	}
	budget := int64(2)
	value, ok := rollSillyTavernDice("2d1", &budget)
	require.True(t, ok)
	assert.Equal(t, int64(2), value)
	_, ok = rollSillyTavernDice("1", &budget)
	assert.False(t, ok, "execution must stop when the per-request budget is exhausted")
}

func TestSillyTavernMacroSyntaxAndRequestScopedState(t *testing.T) {
	now := time.Date(2026, 10, 10, 12, 34, 56, 123_000_000, time.UTC)
	for _, test := range []struct {
		input, expected string
	}{
		{"<user>|<bot>|<char>|<group>", "Alice|Bot|Bot|Bot"},
		{"{{reverse:你好abc}}|{{newline}}{{noop}}{{// comment}}", "cba好你|\n"},
		{"{{setvar:: n ::1}}{{incvar::n}}|{{decvar::n}}|{{addvar::n::2}}{{getvar::n}}", "2|1|3"},
		{`{{setvar::a::["x"]}}{{addvar::a::y}}{{getvar::a}}`, `["x","y"]`},
		{"{{setvar::n::{{roll 1}}}}{{getvar::n}}", "1"},
		{"{{setvar::n::1}}{{roll {{getvar::n}}}}|{{reverse:{{getvar::n}}abc}}", "1|cba1"},
		{"{{random:A}}|{{random::A}}|{{random A}}", "A|A|A"},
		{"{{random:: A :: A }}", " A "},
		{`{{random::a\,b}}`, "a,b"},
		{"{{datetimeformat YYYY-MM-DD [at] HH:mm:ss.SSS Z}}", "2026-10-10 at 12:34:56.123 +00:00"},
		{"{{datetimeformat [2006 YYYY] d dd ddd dddd}}", "2006 YYYY 6 Sa Sat Saturday"},
		{"{{time_UTC+8}}|{{time_UTC-4}}", "20:34|08:34"},
		{"{{timeDiff::2026-10-10 12:00::2026-10-10 10:00}}", "in 2 hours"},
		{"{{timeDiff::2026-10-09::2026-10-10}}", "a day ago"},
		{"{{description}}|{{persona}}|{{lastGenerationType}}|{{model}}", "Character|User persona|normal|test"},
	} {
		t.Run(test.input, func(t *testing.T) {
			preset, err := common.Marshal(map[string]any{
				"prompts":      []map[string]any{{"identifier": "main", "content": test.input}},
				"prompt_order": []map[string]any{{"order": []map[string]any{{"identifier": "main", "enabled": true}}}},
			})
			require.NoError(t, err)
			config := &dto.SillyTavernPresetConfig{User: "Alice", Char: "Bot", Preset: preset}
			request := &dto.GeneralOpenAIRequest{Model: "test", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
			context := SillyTavernContext{Now: now, Markers: map[string]string{"charDescription": "Character", "personaDescription": "User persona"}}
			compiled, trace, err := CompileSillyTavernPreset(config, request, context)
			require.NoError(t, err)
			assert.Equal(t, test.expected, compiled.Messages[0].Content)
			assert.NotContains(t, strings.Join(trace.Warnings, ","), "unsupported macro")
			assert.Equal(t, "hello", request.Messages[0].Content)
			again, _, err := CompileSillyTavernPreset(config, request, context)
			require.NoError(t, err)
			assert.Equal(t, compiled.Messages, again.Messages, "state must not leak into a later request")
		})
	}
}

func TestSillyTavernMacroContextLimitsAndStablePick(t *testing.T) {
	config := &dto.SillyTavernPresetConfig{Preset: []byte(`{"openai_max_context":8192,"openai_max_tokens":512,"prompts":[{"identifier":"main","content":"{{maxPrompt}}|{{maxContextTokens}}|{{maxResponse}}|{{lastMessageId}}|{{input}}|{{getglobalvar::color}}|{{pick::A::B::C}}|{{lastMessage}}|{{lastCharMessage}}"}],"prompt_order":[{"order":[{"identifier":"main","enabled":true}]}]}`)}
	request := &dto.GeneralOpenAIRequest{Model: "test", Messages: []dto.Message{{Role: "user", Content: "old"}, {Role: "assistant", Content: "reply"}, {Role: "assistant", Content: ""}, {Role: "system", Content: "system"}}}
	input := ""
	context := SillyTavernContext{ChatID: "chat-1", Input: &input, GlobalVariables: map[string]string{"color": "blue"}}
	compiled, trace, err := CompileSillyTavernPreset(config, request, context)
	require.NoError(t, err)
	content := compiled.Messages[0].Content.(string)
	assert.Regexp(t, `^7680\|8192\|512\|3\|\|blue\|[ABC]\|system\|$`, content)
	assert.NotContains(t, strings.Join(trace.Warnings, ","), "pick uses content-only")
	again, _, err := CompileSillyTavernPreset(config, request, context)
	require.NoError(t, err)
	assert.Equal(t, compiled.Messages, again.Messages)
	context.MacroValues = map[string]string{"maxContextTokens": "16384", "idle_duration": "an hour"}
	override, _, err := CompileSillyTavernPreset(config, request, context)
	require.NoError(t, err)
	assert.Contains(t, override.Messages[0].Content.(string), "|16384|")
	assert.Equal(t, map[string]string{"color": "blue"}, context.GlobalVariables)
}

func TestScopedTextRulesCannotRejectAnotherModelsSchema(t *testing.T) {
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}, ResponseFormat: &dto.ResponseFormat{Type: "json_schema", JsonSchema: []byte(`{"name":"response","schema":{"type":"object"}}`)}}
	rules := &dto.ResponseTextFilter{Models: []string{"other"}, Mode: "rules", JSONTextPointers: []string{"/body"}}
	profile := NewAdaptationProfile(nil, nil, rules, rules)
	result, err := CompileChatAdaptation(profile, req, SillyTavernContext{}, false)
	require.NoError(t, err)
	require.Same(t, req, result.Request)
	req.Model = "other"
	_, err = CompileChatAdaptation(profile, req, SillyTavernContext{}, false)
	require.ErrorContains(t, err, "JSON schema")
}

func TestSkippedLoreCannotChangeLaterVariables(t *testing.T) {
	req := &dto.GeneralOpenAIRequest{Model: "m", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	ctx := SillyTavernContext{Variables: map[string]string{"x": "initial"}, GlobalVariables: map[string]string{"n": "before"}}
	book := &dto.WorldbookConfig{SemanticsVersion: 2, Enabled: true, MaxChars: 256, Books: []dto.Worldbook{{ID: "b", Enabled: true, Entries: []dto.WorldbookEntry{
		{ID: "too-long", Enabled: true, Constant: true, Priority: 3, Content: "{{setvar::x::changed}}{{setglobalvar::n::changed}}" + strings.Repeat("x", 257)},
		{ID: "read", Enabled: true, Constant: true, Priority: 2, Content: "{{getvar::x}}:{{getglobalvar::n}}{{setvar::x::included}}"},
		{ID: "next", Enabled: true, Constant: true, Priority: 1, Content: "{{getvar::x}}"},
	}}}}
	_, trace, err := CompileWorldbook(book, nil, req, ctx)
	require.NoError(t, err)
	require.Equal(t, "budget", trace.Worldbook.Entries[0].Reason)
	require.Equal(t, "included\n\ninitial:before", trace.Worldbook.Text)
	require.Equal(t, "initial", ctx.Variables["x"])
	require.Equal(t, "before", ctx.GlobalVariables["n"])
}

func TestRequestScopedGlobalMacrosDoNotMutateCaller(t *testing.T) {
	cfg := &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"main","content":"{{setglobalvar::n::2}}{{addglobalvar::n::3}}{{incglobalvar::n}}/{{getglobalvar::n}}/{{getvar::n}}"}],"prompt_order":[{"order":[{"identifier":"main","enabled":true}]}]}`)}
	ctx := SillyTavernContext{GlobalVariables: map[string]string{"n": "original"}, Variables: map[string]string{"n": "local"}}
	result, _, err := CompileSillyTavernPreset(cfg, &dto.GeneralOpenAIRequest{Model: "m"}, ctx)
	require.NoError(t, err)
	require.Equal(t, "6/6/local", result.Messages[0].Content)
	require.Equal(t, "original", ctx.GlobalVariables["n"])
}

func TestSillyTavernUnavailableMacrosRemainVisibleAndWarn(t *testing.T) {
	config := &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"main","content":"{{idle_duration}}|{{setglobalvar::x::1}}|{{lastSwipeId}}|{{roll bad}}"}],"prompt_order":[{"order":[{"identifier":"main","enabled":true}]}]}`)}
	request := &dto.GeneralOpenAIRequest{Model: "test", Messages: []dto.Message{{Role: "user", Content: "hi"}}}
	compiled, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	assert.Contains(t, compiled.Messages[0].Content.(string), "{{idle_duration}}")
	assert.Contains(t, strings.Join(trace.Warnings, ","), "unsupported macro: idle_duration")
	assert.Contains(t, strings.Join(trace.Warnings, ","), "unsupported dice macro: bad")
}

func TestSillyTavernCommonMacros(t *testing.T) {
	config := &dto.SillyTavernPresetConfig{User: "Alice", Char: "Bot", TimeZone: "UTC", Preset: []byte(`{"prompts":[{"identifier":"main","content":"<USER>|<CHAR>|{{newline}}|{{reverse::abc}}|{{random::A,B}}|{{lastMessage}}|{{lastUserMessage}}|{{input}}|{{allChatRange}}|{{datetimeformat YYYY-MM-DD}}"}],"prompt_order":[{"order":[{"identifier":"main","enabled":true}]}]}`)}
	request := &dto.GeneralOpenAIRequest{Model: "test", Messages: []dto.Message{{Role: "user", Content: "hello"}, {Role: "assistant", Content: "reply"}}}
	compiled, trace, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	content := compiled.Messages[0].Content.(string)
	assert.Contains(t, content, "Alice|Bot|\n|cba|")
	assert.Regexp(t, `\|(A|B)\|`, content)
	assert.Contains(t, content, "|reply|hello|hello|0-1|")
	assert.NotContains(t, content, "{{")
	assert.NotContains(t, strings.Join(trace.Warnings, ","), "unsupported macro")
}

func TestSillyTavernUnorderedEntriesRequireExplicitEnable(t *testing.T) {
	config := &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"later","content":"LATER"},{"identifier":"main","content":"MAIN"},{"identifier":"last","content":"LAST"}],"prompt_order":[{"order":[{"identifier":"main","enabled":true}]}]}`)}
	request := &dto.GeneralOpenAIRequest{Model: "test", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	compiled, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	require.Len(t, compiled.Messages, 2)
	config.EntryOverrides = map[string]bool{"later": true, "last": true}
	compiled, _, err = CompileSillyTavernPreset(config, request, SillyTavernContext{})
	require.NoError(t, err)
	require.Len(t, compiled.Messages, 4)
	assert.Equal(t, "MAIN", compiled.Messages[0].Content)
	assert.Equal(t, "LATER", compiled.Messages[1].Content)
	assert.Equal(t, "LAST", compiled.Messages[2].Content)
}

func TestSillyTavernBoundsIntermediateExpansion(t *testing.T) {
	base := []byte(`{"prompts":[{"identifier":"main","content":"{{getvar::large}}"}],"prompt_order":[{"order":[{"identifier":"main","enabled":true}]}]}`)
	request := &dto.GeneralOpenAIRequest{Model: "test", Messages: []dto.Message{{Role: "user", Content: "hello"}}}
	t.Run("single macro value", func(t *testing.T) {
		_, _, err := CompileSillyTavernPreset(&dto.SillyTavernPresetConfig{Preset: base}, request, SillyTavernContext{Variables: map[string]string{"large": strings.Repeat("a", (8<<20)+1)}})
		require.Error(t, err)
	})
	t.Run("patch growth before later shrink", func(t *testing.T) {
		config := &dto.SillyTavernPresetConfig{Preset: []byte(`{"prompts":[{"identifier":"main","content":"` + strings.Repeat("a", 2304) + `"}],"prompt_order":[{"order":[{"identifier":"main","enabled":true}]}]}`), Patches: []dto.SillyTavernPresetPatch{{Find: "a", Replace: strings.Repeat("b", 4096)}, {Find: "bbbb", Replace: "c"}}}
		_, _, err := CompileSillyTavernPreset(config, request, SillyTavernContext{})
		require.Error(t, err)
	})
}
