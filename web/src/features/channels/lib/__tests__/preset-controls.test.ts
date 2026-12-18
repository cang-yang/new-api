import { expect, test, vi } from 'vitest'

import {
  controlGroups,
  linkedControls,
  applyLinkedControl,
  findEntryText,
  toggleEntries,
  selectPanelOption,
  insertEntry,
  removeEntry,
  setControls,
  variableScopes,
} from '../preset-controls'
import { panelBindings } from '../preset-panel'
import { prepareLargePanels } from '../preset-panel-preparation'
import {
  panelDocument,
  readPanelChanges,
  panelAssetURLs,
} from '../preset-script-panel'
import {
  changeTextControl,
  restoreTextControl,
  textControls,
} from '../preset-text-controls'
import {
  planPresetUpgrade,
  resolveUpgrade,
  upgradeConflicts,
} from '../preset-upgrade'
import {
  importPresetConfiguration,
  parsePresetEditor,
  reorderPresetEntries,
} from '../sillytavern-editor'

test('script panels request only distinct static HTTPS images and fonts, never interpolated addresses', () => {
  const source = [
    "const image='https://cdn.example/avatar.png'",
    "const duplicate='https://cdn.example/avatar.png'",
    'const font=`https://fonts.example/a.woff2?v=2`',
    'const icon=`https://cdn.example/${id}.jpg`',
    "const x='http://cdn.example/a.png'",
    "const y='https://cdn.example/app.js'",
    "const z='https://user:pass@cdn.example/font.ttf'",
  ].join(';')
  expect(panelAssetURLs(source)).toEqual([
    'https://cdn.example/avatar.png',
    'https://fonts.example/a.woff2?v=2',
  ])
})

test('author panels can only change listed entry switches and bounded request preferences', () => {
  const editor = parsePresetEditor({
    preset: {
      prompts: [
        { identifier: 'a', name: 'Tone', content: 'private prompt' },
        { identifier: 'chatHistory', marker: true },
      ],
      prompt_order: [
        {
          order: [
            { identifier: 'a', enabled: true },
            { identifier: 'chatHistory', enabled: true },
          ],
        },
      ],
    },
    controls: { groups: [] },
  })
  if (!editor) throw new Error('Invalid panel fixture')
  const doc = panelDocument(editor, 'const close="</script><img>"')
  expect(doc).not.toContain('private prompt')
  expect(doc).not.toContain('</script><img>')
  expect(doc).toContain('font-src data: blob:;')
  expect(doc).toContain('img-src data: blob:;')
  expect(doc).toContain("connect-src 'none'")
  const data = {
    order: [{ identifier: 'a', enabled: false }],
    metadata: { custom: { style: 'warm', count: 0, active: false } },
    script_runtime: 'tavern-v1',
  }
  expect(readPanelChanges(editor, JSON.stringify(data))?.next).toEqual({
    ...editor.config,
    entry_overrides: { a: false },
    controls: { groups: [], menu_metadata: data.metadata },
  })
  for (const invalid of [
    { ...data, order: [{ identifier: 'chatHistory', enabled: false }] },
    { ...data, metadata: { nested: { constructor: 'invalid' } } },
    { ...data, metadata: { secret: { api_key: 'private' } } },
    { ...data, metadata: { x: 'a'.repeat(33000) } },
    { ...data, metadata: { x: [1] } },
  ]) {
    expect(readPanelChanges(editor, JSON.stringify(invalid))).toBeNull()
  }
})

function variableSample(level: number, tone: string, content = 'const v=1') {
  return {
    ...config.preset,
    extensions: {
      tavern_helper: {
        variables: { level, extra: false },
        scripts: [
          {
            type: 'folder',
            enabled: true,
            scripts: [
              {
                type: 'script',
                enabled: true,
                id: 'reader',
                content,
                data: { level, tone, other: { raw: true } },
              },
            ],
          },
        ],
      },
    },
  }
}

function repeatedHelpers(value: number, identical = false) {
  const preset = variableSample(1, 'sample')
  const scripts = preset.extensions.tavern_helper.scripts[0].scripts
  scripts[0].data.level = value
  scripts.push({
    ...structuredClone(scripts[0]),
    enabled: false,
    content: identical ? 'const v=1' : 'const v=2',
    data: { level: 2, tone: 'off', other: { raw: false } },
  })
  return { script_runtime: 'tavern-v1', preset }
}

test.each([false, true])(
  'same ID with distinct sources retains only the active copy and its own changes (reverse=%s)',
  async (reverse) => {
    const base = (await planPresetUpgrade('', repeatedHelpers(1))).candidate
    const old = JSON.stringify({ ...base, ...repeatedHelpers(7) })
    const incoming = repeatedHelpers(1)
    const rows = incoming.preset.extensions.tavern_helper.scripts[0].scripts
    rows[1].enabled = true
    rows[1].data.level = 22
    if (reverse) rows.reverse()
    const updated = await importPresetConfiguration(
      incoming.preset,
      old,
      'copy.json'
    )
    const plan = await planPresetUpgrade(old, updated)
    const merged = resolveUpgrade(plan, new Set(), false)
    const expected = repeatedHelpers(7)
    const scripts = expected.preset.extensions.tavern_helper.scripts[0].scripts
    scripts[1].data.level = 22
    if (reverse) scripts.reverse()
    expect(merged.preset).toEqual(expected.preset)
    expect(rows.every((item) => item.enabled)).toBe(true)
    expect(JSON.stringify(merged.controls)).not.toContain('const v')
  }
)

test('indistinguishable copies cannot lose an edit or reuse a companion approval silently', async () => {
  const base = (await planPresetUpgrade('', repeatedHelpers(1, true))).candidate
  const old = JSON.stringify({
    ...base,
    ...repeatedHelpers(7, true),
    companion_scripts: { reader: 'old' },
  })
  const candidate = await importPresetConfiguration(
    repeatedHelpers(1, true).preset,
    old,
    'same.json'
  )
  expect(candidate.companion_scripts).toEqual({})
  const plan = await planPresetUpgrade(old, candidate)
  expect(() => resolveUpgrade(plan, new Set(), false)).toThrow()
  expect(() =>
    resolveUpgrade(plan, new Set(), false, { acceptDisabledCopies: true })
  ).toThrow()
  expect(() =>
    resolveUpgrade(plan, new Set(), false, { acceptVariableLoss: true })
  ).toThrow()
  expect(plan.variables.blocked.length).toBeGreaterThan(0)
  expect(candidate.preset).toMatchObject({
    extensions: {
      tavern_helper: {
        scripts: [{ scripts: [{ enabled: false }, { enabled: false }] }],
      },
    },
  })
})

test('an upgrade cannot transfer values to a different copy if the input tree changed after review', async () => {
  const base = (await planPresetUpgrade('', repeatedHelpers(1))).candidate
  const incoming = repeatedHelpers(1)
  const scripts = incoming.preset.extensions.tavern_helper.scripts[0].scripts
  scripts[1].data.level = 1
  const plan = await planPresetUpgrade(
    JSON.stringify({ ...base, ...repeatedHelpers(7) }),
    incoming
  )
  scripts.reverse()
  expect(() => resolveUpgrade(plan, new Set(), false)).toThrow()
})

test('two active helpers sharing an ID cannot collide with each other or shared variables', () => {
  const input = repeatedHelpers(7)
  input.preset.extensions.tavern_helper.scripts[0].scripts[1].enabled = true
  const scopes = variableScopes(input)
  expect(new Set(scopes.map((scope) => scope.identity)).size).toBe(
    scopes.length
  )
  expect(scopes.filter((scope) => scope.keys.includes('level'))).toHaveLength(3)
})

test('identical file copies require review of a lost active state even with no variable changes', async () => {
  const previous = JSON.stringify(repeatedHelpers(1, true))
  const next = await importPresetConfiguration(
    repeatedHelpers(1, true).preset,
    previous,
    'same.json'
  )
  const plan = await planPresetUpgrade(previous, next)
  expect(() => resolveUpgrade(plan, new Set(), false)).toThrow()
})

test('nested settings merge individual leaves without confusing literal dotted keys or overwriting siblings', async () => {
  const raw = (flag: boolean, tone: string, limit: number) => {
    const preset = variableSample(7, 'v1')
    const helper = preset.extensions.tavern_helper
    Object.assign(helper.variables, {
      'panel.enabled': false,
      panel: { enabled: flag, detail: { tone }, limit },
    })
    Object.assign(helper.scripts[0].scripts[0].data, {
      panel: { enabled: flag, detail: { tone }, limit },
    })
    return preset
  }
  const original = (
    await planPresetUpgrade('', { preset: raw(false, 'base', 1) })
  ).candidate
  const previous = JSON.stringify({
    ...original,
    preset: raw(true, 'local', 1),
  })
  const plan = await planPresetUpgrade(previous, {
    preset: raw(false, 'new', 2),
  })
  expect(
    plan.variables.edits.filter((item) => item.reason === 'conflict')
  ).toHaveLength(2)
  expect(() => resolveUpgrade(plan, new Set(), false)).toThrow()
  const choices = new Map(
    plan.variables.edits
      .filter((e) => e.reason === 'conflict')
      .map((item) => [item.key, !item.script])
  )
  const next = resolveUpgrade(plan, new Set(), false, {
    variableChoices: choices,
  })
  const expected = raw(true, 'local', 2)
  Object.assign(expected.extensions.tavern_helper.scripts[0].scripts[0].data, {
    panel: { enabled: true, detail: { tone: 'new' }, limit: 2 },
  })
  expect(next.preset).toEqual(expected)
})

test('private maps and credential fields stay out of variable search, comparisons and transfer decisions', async () => {
  const raw = (v: string) => ({
    ...config.preset,
    extensions: {
      tavern_helper: {
        variables: {
          settings: {
            apiKey: v,
            accessToken: v,
            token: v,
            clientSecret: v,
            maxTokens: 256,
          },
          characters: { privateName: { tone: v } },
        },
      },
    },
  })
  const before = { preset: raw('sample') }
  const scopes = variableScopes(before)
  expect(scopes.flatMap((scope) => scope.keys)).toEqual(['maxTokens'])
  const plan = await planPresetUpgrade(JSON.stringify(before), {
    preset: raw('updated'),
  })
  expect(plan.variables.edits).toHaveLength(0)
  expect(plan.variables.blocked).toHaveLength(5)
  expect(JSON.stringify(plan.variables)).not.toMatch(
    /sample|privateName|updated/
  )
})

test('opaque character data and arrays do not leak into migration choices or merge by position', async () => {
  const raw = (v: string) => ({
    ...config.preset,
    extensions: {
      tavern_helper: {
        variables: {
          st_tagfixer_chars: { 'private.png': { secret: v } },
          panel: { items: [v], _version: 1 },
        },
      },
    },
  })
  const initial = (await planPresetUpgrade('', { preset: raw('original') }))
    .candidate
  const plan = await planPresetUpgrade(
    JSON.stringify({ ...initial, preset: raw('private') }),
    initial
  )
  expect(plan.variables.blocked).toHaveLength(2)
  expect(JSON.stringify(plan.variables)).not.toContain('private')
  expect(() => resolveUpgrade(plan, new Set(), false)).toThrow()
  expect(
    resolveUpgrade(plan, new Set(), false, { acceptVariableLoss: true }).preset
  ).toEqual(raw('original'))
})

test('raw refresh preserves local script and preset values while adopting unrelated author changes', async () => {
  const original = (
    await planPresetUpgrade('', {
      script_runtime: 'tavern-v1',
      preset: variableSample(7, 'v1'),
    })
  ).candidate
  const local = JSON.stringify({
    ...original,
    preset: variableSample(-1.25, 'v1'),
  })
  const incoming = variableSample(7, 'v2')
  const plan = await planPresetUpgrade(
    local,
    await importPresetConfiguration(incoming, local, 'update.json')
  )
  const merged = resolveUpgrade(plan, new Set(), false)
  expect(merged.preset).toEqual(variableSample(-1.25, 'v2'))
  expect(incoming).toEqual(variableSample(7, 'v2'))
  expect(JSON.stringify(merged.controls)).not.toContain('reader')
  const again = await planPresetUpgrade(JSON.stringify(merged), plan.candidate)
  expect(resolveUpgrade(again, new Set(), false).preset).toEqual(merged.preset)
})

test('raw refresh keeps a moved disabled helper off and leaves explicit full replacements untouched', async () => {
  const prior = variableSample(7, 'v1')
  prior.extensions.tavern_helper.scripts[0].enabled = false
  const local = JSON.stringify({ preset: prior, script_runtime: 'tavern-v1' })
  const incoming = variableSample(7, 'v1')
  const raw = await importPresetConfiguration(incoming, local, 'raw.json')
  expect(raw.preset).toMatchObject({
    extensions: {
      tavern_helper: {
        scripts: [{ enabled: true, scripts: [{ enabled: false }] }],
      },
    },
  })
  const full = await importPresetConfiguration(
    { preset: incoming },
    local,
    'full.json'
  )
  expect(full.preset).toEqual(incoming)
  expect(incoming.extensions.tavern_helper.scripts[0].scripts[0].enabled).toBe(
    true
  )
})

test('reordering script settings keys does not prevent migration but changing array order does', async () => {
  function sample(level: number, sp: Record<string, unknown>) {
    const preset = variableSample(level, 'v1')
    return {
      preset: { ...preset, extensions: { ...preset.extensions, SPreset: sp } },
    }
  }
  const original = { hook: { enabled: true, steps: ['one', 'two'] }, other: 1 }
  const reordered = { other: 1, hook: { steps: ['one', 'two'], enabled: true } }
  const first = await planPresetUpgrade('', sample(7, original))
  const local = JSON.stringify({ ...first.candidate, ...sample(0, original) })
  const update = await planPresetUpgrade(local, sample(7, reordered))
  expect(resolveUpgrade(update, new Set(), false).preset).toEqual(
    sample(0, reordered).preset
  )
  reordered.hook.steps.reverse()
  const changed = await planPresetUpgrade(local, sample(7, reordered))
  expect(changed.variables.blocked.length).toBe(2)
})

test('two-sided edits and missing baselines require independent choices by variable owner', async () => {
  const original = (
    await planPresetUpgrade('', {
      script_runtime: 'tavern-v1',
      preset: variableSample(7, 'v1'),
    })
  ).candidate
  for (const controls of [original.controls, undefined]) {
    const local = JSON.stringify({
      ...original,
      controls,
      preset: variableSample(0, 'v1'),
    })
    const plan = await planPresetUpgrade(local, {
      ...original,
      preset: variableSample(3, 'v1'),
    })
    expect(plan.variables.edits.map((item) => item.reason)).toEqual(
      controls ? ['conflict', 'conflict'] : ['unknown', 'unknown']
    )
    expect(() => resolveUpgrade(plan, new Set(), false)).toThrow()
    const expected = variableSample(3, 'v1')
    expected.extensions.tavern_helper.variables.level = 0
    const choices = new Map(
      plan.variables.edits.map((item) => [item.key, !item.script])
    )
    expect(
      resolveUpgrade(plan, new Set(), false, { variableChoices: choices })
        .preset
    ).toEqual(expected)
  }
})

test('changed or unavailable script owners never inherit personal data even with a stale keep decision', async () => {
  const initial = (
    await planPresetUpgrade('', {
      script_runtime: 'tavern-v1',
      preset: variableSample(7, 'v1'),
    })
  ).candidate
  const local = JSON.stringify({
    ...initial,
    preset: variableSample(0, 'private'),
  })
  for (const change of [
    'changed',
    'removed',
    'disabled',
    'renamed',
    'duplicate',
    'type',
  ]) {
    const incoming = variableSample(7, 'v1')
    const folder = incoming.extensions.tavern_helper.scripts[0]
    const script = folder.scripts[0]
    if (change === 'changed') script.content = 'const v=2'
    if (change === 'removed') folder.scripts = []
    if (change === 'disabled') folder.enabled = false
    if (change === 'renamed') script.id = 'new'
    if (change === 'duplicate') folder.scripts.push({ ...script })
    if (change === 'type') Object.assign(script.data, { tone: 42 })
    const plan = await planPresetUpgrade(local, {
      ...initial,
      preset: incoming,
    })
    expect(plan.variables.blocked.length).toBeGreaterThan(0)
    expect(() => resolveUpgrade(plan, new Set(), false)).toThrow()
    const choices = new Map(
      plan.variables.edits.map((item) => [item.key, true])
    )
    const result = resolveUpgrade(plan, new Set(), false, {
      variableChoices: choices,
      acceptVariableLoss: true,
    })
    expect(JSON.stringify(result.preset)).not.toContain('private')
    if (change !== 'type') expect(result.preset).toEqual(incoming)
  }
})

test('local entries and explicit switches survive refresh without changing the author file', async () => {
  const id = 'new-api-local-a'
  const original = toggleEntries(
    insertEntry(config, id, 'Custom instructions'),
    [id],
    true
  )
  const plan = await planPresetUpgrade(JSON.stringify(original), config)
  expect(plan.localIds).toEqual([id])
  expect(
    editor(resolveUpgrade(plan, new Set([id]), false)).entries.find(
      (e) => e.identifier === id
    )
  ).toMatchObject({ name: 'Custom instructions', enabled: true })
  expect(resolveUpgrade(plan, new Set(), false).preset).toEqual(config.preset)
})

test('keeping a local prompt in a new file with no order creates a usable order without enabling unrelated entries', async () => {
  const local = insertEntry(config, 'new-api-local-1', 'Local')
  const incoming = { preset: { ...config.preset, prompt_order: [] } }
  const plan = await planPresetUpgrade(JSON.stringify(local), incoming)
  const result = resolveUpgrade(plan, new Set(['new-api-local-1']), false)
  const entries = editor(result).entries
  expect(entries.find((e) => e.identifier === 'new-api-local-1')).toMatchObject(
    { name: 'Local', enabled: false }
  )
  expect(entries.every((e) => !e.enabled)).toBe(true)
  expect(incoming.preset.prompt_order).toEqual([])
})

test('retained personal edits removed by the author survive another upgrade without a source signature', async () => {
  const original = (await planPresetUpgrade('', config)).candidate
  const local = structuredClone(original)
  ;(local.preset as typeof config.preset).prompts[0].content = 'edited'
  const incoming = removeEntry(config, 'a')
  const first = await planPresetUpgrade(JSON.stringify(local), incoming)
  const kept = resolveUpgrade(first, new Set(['a']), false)
  const again = await planPresetUpgrade(JSON.stringify(kept), incoming)
  expect(again.changes.find((c) => c.id === 'a')).toMatchObject({
    deletedBy: 'author',
    conflict: true,
  })
})

function editor(config: Record<string, unknown>) {
  const parsed = parsePresetEditor(config)
  if (!parsed) throw new Error('Invalid fixture')
  return parsed
}

const config = {
  preset: {
    prompts: [
      {
        identifier: 'a',
        content: '<<<|catgodml|radio:Style:<game> A>>>\nExample',
      },
      { identifier: 'b', content: '<<<|catgodml|radio:Style:B>>>' },
      { identifier: 'c', content: '<<<|catgodml|menu:Other:C>>>' },
      {
        identifier: 'doc',
        content: 'Example: <<<|catgodml|menu:Ignore:Example>>>',
      },
      { identifier: 'chatHistory', marker: true },
    ],
    prompt_order: [
      {
        character_id: 100001,
        order: [
          { identifier: 'a', enabled: true },
          { identifier: 'b', enabled: false },
          { identifier: 'c', enabled: false },
          { identifier: 'chatHistory', enabled: true },
        ],
      },
    ],
    extensions: {
      other: { data: 'intact' },
      SPreset: { ToolBindings: { c: { enabled: true } } },
    },
  },
}

test('text checks locate escaped tool content and ignore unrelated configuration', () => {
  const text = 'Line one\nLine two'
  const request = {
    messages: [{ role: 'tool', content: JSON.stringify({ reply: text }) }],
    settings: { text: 'not sent' },
  }
  expect(
    findEntryText(request, `<<<|catgodml|menu:Extra:Title>>>\n${text}`)
  ).toEqual(['/messages/0/content'])
  expect(findEntryText(request, 'not sent')).toEqual([])
})
test('only standalone menu directives create controls, including labels containing tags', () => {
  const groups = controlGroups(editor(config))
  expect(groups.map((g) => g.name)).toEqual(['Style', 'Other'])
  expect(groups[0].items[0].label).toBe('<game> A')
})
const panel = `(function() {
  const configurablePrompts$1=[{key:"examples",stableId:"doc"}]
  const onboardingSteps$1=[{type:"question",id:"examples",title:"Include examples",inputType:"toggle"}]
  const configurationRules$1=[
    {id:"baseline",actions:[{type:"setPromptEnabled",promptId:"examples",enabled:false}]},
    {when:{examples:true},actions:[{type:"setPromptEnabled",promptId:"examples",enabled:true}]}
  ]
  const profile={configurablePrompts:configurablePrompts$1,onboardingSteps:onboardingSteps$1,configurationRules:configurationRules$1}
  throw Error("do not run browser code")
})()`

function panelFixture(content: string, enabled = true) {
  return {
    preset: {
      ...config.preset,
      extensions: {
        tavern_helper: {
          scripts: [{ type: 'script', enabled, name: 'Sample', content }],
        },
      },
    },
  }
}
const choices = `const configurablePrompts=[{key:'short',stableId:'short-id'},{key:'long',stableId:'long-id'}]
const onboardingSteps=[{type:'question',id:'length',title:'Length',inputType:'single',options:[{id:'s',label:'Short'},{id:'l',label:'Long'}]}]
const configurationRules=[
 {id:'baseline',actions:[{type:'setPromptEnabled',promptId:'short',enabled:false},{type:'setPromptEnabled',promptId:'long',enabled:false}]},
 {when:{length:'s'},actions:[{type:'setPromptEnabled',promptId:'short',enabled:true}]},
 {when:{length:'l'},actions:[{type:'setPromptEnabled',promptId:'long',enabled:true}]}
]
const profile={configurablePrompts,onboardingSteps,configurationRules}`

const shortcuts = `(async function(){
  const menu={QUICK_TOGGLE_IDS:[{id:"left",name:"Extra"},{id:"right",name:"Modes"}],SELECT_GROUPS:[],KILL_TOGGLES:[{name:"Repeat",id:"short-id"}],CUSTOM_EDIT_IDS:[]};
  function novelGetConflictToggleId(){return "right"}
  function createFoxStrategyTriSwitch(){}
  function createToggleSwitch(e){return ()=>togglePromptById(e,true)}
  async function togglePromptById(e,t){await updatePresetWith("in_use",n=>{const o=n.prompts.find(t=>t.id===e||t.identifier===e);if(o)o.enabled=t;return n})}
  for(const e of menu.QUICK_TOGGLE_IDS){if(e.id===novelGetConflictToggleId()){createFoxStrategyTriSwitch();continue}createToggleSwitch(e.id)}
  for(const e of menu.KILL_TOGGLES){createToggleSwitch(e.id)}
  throw Error("not executed")
})();`

const selectionPanel = shortcuts
  .replace('KILL_TOGGLES:[{name:"Repeat",id:"short-id"}]', 'KILL_TOGGLES:[]')
  .replace(
    'for(const e of menu.KILL_TOGGLES){createToggleSwitch(e.id)}',
    `
    for(const e of menu.SELECT_GROUPS){const o=R.createElement("select");o.onchange=async()=>{await selectPromptInGroup(e,o.value)}}
    async function selectPromptInGroup(e,t){await updatePresetWith("in_use",n=>{const o=t===Je;for(const a of e.options){const e=n.prompts.find(e=>e.id===a.id||e.identifier===a.id);if(e)e.enabled=!o&&a.id===t}return n})}
    for(const e of menu.CUSTOM_EDIT_IDS){const t=R.createElement("button");t.onclick=()=>openCustomEditPanel(e.id,e.name,e.knownVar||"")}
    function openCustomEditPanel(e,t,n=""){const a=getPromptContentByRef(e);const r=n||detectFirstSetvarName(a);const o=replaceSetvarInner(a,r,t);setPromptContentByRef(e,o)}
  `
  )
  .replace(
    'SELECT_GROUPS:[]',
    'SELECT_GROUPS:[{label:"Size",options:[{name:"Short",id:"short-id"},{name:"Long",id:"long-id"}]}]'
  )
  .replace(
    'CUSTOM_EDIT_IDS:[]',
    'CUSTOM_EDIT_IDS:[{name:"My length",id:"long-id"}]'
  )

test('formatting and local renames retain the same controls and upgrade decisions without rewriting the script', async () => {
  const source = selectionPanel
    .replace('const menu=', '/* QUICK_TOGGLE_IDS: */ const menu = ')
    .replaceAll('for(const e of menu.', 'for (const e of menu.')
    .replace(
      'createToggleSwitch(e){return ()=>togglePromptById(e,true)',
      'createToggleSwitch(row) { return () => togglePromptById(row, true)'
    )
    .replace('selectPromptInGroup(e,t){', 'selectPromptInGroup(e, t) {')
    .replace(
      'openCustomEditPanel(e,t,n=""){',
      "openCustomEditPanel(e, t, n='') {"
    )
    .replaceAll(
      'updatePresetWith("in_use",n=>{',
      "updatePresetWith('in_use', n => { /* unchanged */"
    )
    .replace('createToggleSwitch(e.id)', 'createToggleSwitch( e.id )')
    .replace('e.enabled=!o&&a.id===t', 'e.enabled = !o && a.id === t;')
  const before = choiceFixture(selectionPanel)
  const after = choiceFixture(source)
  expect(controlGroups(editor(after))).toEqual(controlGroups(editor(before)))
  const saved = JSON.stringify(
    selectPanelOption(before, menuSelection(before), 'long-id')
  )
  const plan = await planPresetUpgrade(
    saved,
    await importPresetConfiguration(after.preset, saved, 'formatted.json')
  )
  expect(
    menuSelection(plan.candidate)
      .items.filter((x) => x.enabled)
      .map((x) => x.id)
  ).toEqual(['long-id'])
  expect(plan.candidate.preset).toEqual(after.preset)
  after.preset.prompts[1].content = '{{setvar::length::\noriginal\n}}'
  expect(textControls(editor(after))[0]?.value).toBe('original')
})

test('shortcut examples, mismatched targets and shadowed callbacks cannot bind real switches', () => {
  const call = 'togglePromptById(e,true)'
  const update =
    'const o=n.prompts.find(t=>t.id===e||t.identifier===e);if(o)o.enabled=t;return n'
  for (const source of [
    shortcuts.replace(call, `false /*${call}*/`),
    shortcuts.replace(call, JSON.stringify(call)),
    shortcuts.replace(call, `\`${call}\``),
    shortcuts.replace(update, `/*${update}*/ return n`),
    shortcuts.replace(update, `${JSON.stringify(update)};return n`),
    shortcuts.replace('()=>togglePromptById', '(e)=>togglePromptById'),
    shortcuts.replace(
      'createToggleSwitch(e.id)',
      'other.createToggleSwitch(e.id)'
    ),
    shortcuts.replace(
      'createToggleSwitch(e.id)',
      'createToggleSwitch(e.identifier)'
    ),
    shortcuts.replace('if(o)o.enabled=t', 'if(o)o.enabled=true'),
    shortcuts.replace(
      'return ()=>togglePromptById',
      'return false;return ()=>togglePromptById'
    ),
    shortcuts.replace(
      'createToggleSwitch(e.id)',
      'const createToggleSwitch=other;createToggleSwitch(e.id)'
    ),
  ]) {
    expect(controlGroups(editor(choiceFixture(source)))).toEqual([])
  }
})

test('invalid editor or choice handlers do not disable unaffected shortcut groups', () => {
  for (const action of [
    'setPromptContentByRef(e,o)',
    'replaceSetvarInner(a,r,t)',
    'detectFirstSetvarName(a)',
  ]) {
    const input = choiceFixture(
      selectionPanel.replace(action, JSON.stringify(action))
    )
    input.preset.prompts[1].content = '{{setvar::length::\noriginal\n}}'
    expect(textControls(editor(input))).toHaveLength(0)
    expect(menuSelection(input).items).toHaveLength(2)
  }
  for (const code of [
    selectionPanel.replace('o.onchange=', 'other.onchange='),
    selectionPanel.replace('e,o.value', 'e,other.value'),
    selectionPanel.replace('e,o.value', 'other,o.value'),
    selectionPanel.replace(
      'if(e)e.enabled=!o&&a.id===t',
      'if(e)e.enabled=!o&&a.id===other'
    ),
  ]) {
    expect(
      controlGroups(editor(choiceFixture(code))).map((g) => g.name)
    ).toEqual(['Quick options'])
  }
})

test('a late background result cannot revive a replaced or disabled helper', async () => {
  const content = `${shortcuts}/*delay${'x'.repeat(530000)}*/`
  const input = choiceFixture(content)
  const script = input.preset.extensions.tavern_helper.scripts[0]
  const replacement = content.replace(
    'createToggleSwitch(e.id)',
    'showStatus(e.id)'
  )
  let complete: () => void = () => {
    throw new Error('not scheduled')
  }
  const terminate = vi.fn()
  vi.stubGlobal(
    'Worker',
    class extends EventTarget {
      terminate = terminate
      postMessage(source: string) {
        complete = () =>
          this.dispatchEvent(
            new MessageEvent('message', {
              data: panelBindings({ content: source }),
            })
          )
      }
    }
  )
  try {
    const pending = prepareLargePanels([input])
    script.content = replacement
    complete()
    await pending
    expect(terminate).toHaveBeenCalledOnce()
    expect(controlGroups(editor(input))).toEqual([])
    script.content = content
    expect(controlGroups(editor(input))).toHaveLength(2)
    script.enabled = false
    expect(controlGroups(editor(input))).toEqual([])
  } finally {
    vi.unstubAllGlobals()
  }
})
test('a blocked background reader still allows valid local choices without running the author script', async () => {
  const input = choiceFixture(
    `${selectionPanel}/*offline${'x'.repeat(530000)}*/`
  )
  const create = vi.fn()
  vi.stubGlobal(
    'Worker',
    class {
      constructor() {
        create()
        throw new Error('blocked')
      }
    }
  )
  try {
    const plan = await planPresetUpgrade('', input)
    expect(create).toHaveBeenCalledOnce()
    expect(menuSelection(plan.candidate).items.map((o) => o.id)).toEqual([
      'short-id',
      'long-id',
    ])
    expect(plan.candidate.preset).toEqual(input.preset)
  } finally {
    vi.unstubAllGlobals()
  }
})
test('cancelling an import stops pending menu parsing without returning a partial upgrade', async () => {
  const input = choiceFixture(`${shortcuts}/*aborted${'x'.repeat(530000)}*/`)
  const controller = new AbortController()
  const terminate = vi.fn()
  vi.stubGlobal(
    'Worker',
    class extends EventTarget {
      terminate = terminate
      postMessage() {
        controller.abort()
      }
    }
  )
  try {
    await expect(
      planPresetUpgrade('', input, controller.signal)
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(terminate).toHaveBeenCalledOnce()
  } finally {
    vi.unstubAllGlobals()
  }
})

test('menu text and choice on the same entry can be changed and undone independently', () => {
  const input = choiceFixture(selectionPanel)
  input.preset.prompts[1].content =
    'Header\r\n{{setvar::length::\r\noriginal\r\n}}\r\nFooter'
  const [slot] = textControls(editor(input))
  expect(slot).toMatchObject({
    enabled: false,
    variable: 'length',
    value: 'original',
  })
  expect(changeTextControl(input, slot, '{{other}}')).toBeUndefined()
  const edited = changeTextControl(input, slot, 'new\nline')
  if (!edited) throw new Error('missing text update')
  expect(
    editor(edited).entries.find((e) => e.identifier === 'long-id')
  ).toMatchObject({
    enabled: false,
    content: 'Header\r\n{{setvar::length::\r\nnew\r\nline\r\n}}\r\nFooter',
  })
  const selected = toggleEntries(edited, ['long-id'], true)
  expect(selected.entry_overrides).toEqual({
    'short-id': false,
    'long-id': true,
  })
  const restored = restoreTextControl(
    selected,
    textControls(editor(selected))[0],
    slot
  )
  expect(restored).toEqual({
    ...input,
    entry_overrides: selected.entry_overrides,
  })
})

test('an explicit off selection survives a new default for a previously inactive sibling', async () => {
  const input = choiceFixture(selectionPanel)
  const group = controlGroups(editor(input)).find((g) => g.selector)
  if (!group) throw new Error('missing choice group')
  const disabled = selectPanelOption(input, group, '')
  expect(disabled.entry_overrides).toEqual({
    'long-id': false,
    'short-id': false,
  })
  const update = structuredClone(input.preset)
  update.prompt_order[0].order[0].enabled = false
  update.prompt_order[0].order[1].enabled = true
  const before = JSON.stringify(disabled)
  const incoming = await importPresetConfiguration(
    update,
    before,
    'changed.json'
  )
  const result = resolveUpgrade(
    await planPresetUpgrade(before, incoming),
    new Set(),
    false
  )
  expect(
    controlGroups(editor(result))
      .find((g) => g.selector)
      ?.items.map((i) => i.enabled)
  ).toEqual([false, false])
  expect(selectPanelOption(result, group, 'missing')).toBe(result)
})

function menuSelection(config: Record<string, unknown>) {
  const group = controlGroups(editor(config)).find((g) => g.selector)
  if (!group) throw new Error('Missing menu selection')
  return group
}

function expandedMenu() {
  const source = selectionPanel.replace(
    'options:[{name:"Short"',
    'options:[{name:"Medium",id:"medium-id"},{name:"Short"'
  )
  const update = choiceFixture(source).preset
  update.prompts.push({
    identifier: 'medium-id',
    name: 'Medium',
    content: 'New',
  })
  update.prompt_order[0].order[0].enabled = false
  update.prompt_order[0].order.unshift({
    identifier: 'medium-id',
    enabled: true,
  })
  return update
}

test.each(['long-id', '', undefined])(
  'adding a default to a menu preserves the choice %s and leaves unedited groups on author defaults',
  async (selection) => {
    const original = choiceFixture(selectionPanel)
    const group = menuSelection(original)
    const local =
      selection === undefined
        ? original
        : selectPanelOption(original, group, selection)
    const saved = JSON.stringify(toggleEntries(local, ['left'], false))
    const update = expandedMenu()
    const imported = await importPresetConfiguration(update, saved, 'new.json')
    const plan = await planPresetUpgrade(saved, imported)
    const result = resolveUpgrade(plan, new Set(), false)
    for (const candidate of [plan.candidate, result]) {
      const selected = menuSelection(candidate)
      expect(
        selected.items.filter((item) => item.enabled).map((item) => item.id)
      ).toEqual(selection === '' ? [] : [selection ?? 'medium-id'])
      expect(candidate.entry_overrides).toMatchObject({ left: false })
      expect(candidate.preset).toEqual(update)
    }
    const again = JSON.stringify(result)
    const same = await planPresetUpgrade(
      again,
      await importPresetConfiguration(update, again, 'same.json')
    )
    expect(same.candidate.entry_overrides).toEqual(result.entry_overrides)
    expect(same.radioMerges).toEqual([])
  }
)

test('an explicit choice from the entry list wins over a new default even with sparse overrides', async () => {
  const prior = expandedMenu()
  const saved = JSON.stringify(
    toggleEntries({ preset: prior }, ['long-id'], true)
  )
  const update = structuredClone(prior)
  update.prompt_order[0].order[0].enabled = false
  update.prompt_order[0].order[1].enabled = true
  const plan = await planPresetUpgrade(
    saved,
    await importPresetConfiguration(update, saved, 'new.json')
  )
  expect(plan.candidate.entry_overrides).toEqual({
    'short-id': false,
    'long-id': true,
    'medium-id': false,
  })
})

test('a menu expansion does not silence an unrelated existing entry moved into the group', async () => {
  const prior = choiceFixture(selectionPanel)
  prior.preset.prompts.push({
    identifier: 'medium-id',
    name: 'Medium',
    content: 'New',
  })
  prior.preset.prompt_order[0].order.push({
    identifier: 'medium-id',
    enabled: true,
  })
  const group = menuSelection(prior)
  const saved = JSON.stringify(selectPanelOption(prior, group, ''))
  const plan = await planPresetUpgrade(
    saved,
    await importPresetConfiguration(expandedMenu(), saved, 'new.json')
  )
  expect(plan.candidate.entry_overrides).not.toHaveProperty('medium-id')
  expect(plan.hasRadioConflict).toBe(true)
  const [groupConflict] = upgradeConflicts(plan, new Set(), false)
  expect(groupConflict.cleared).toEqual([group.name])
  expect(() => resolveUpgrade(plan, new Set(), false)).toThrow(
    /Unresolved.*choice/i
  )
  for (const choice of [null, 'medium-id']) {
    const result = resolveUpgrade(plan, new Set(), false, {
      groupChoices: new Map([[groupConflict.key, choice]]),
    })
    expect(result.entry_overrides).toMatchObject({
      'medium-id': choice !== null,
      'short-id': false,
      'long-id': false,
    })
    const savedAgain = JSON.stringify(result)
    const next = await planPresetUpgrade(
      savedAgain,
      await importPresetConfiguration(result.preset, savedAgain, 'same.json')
    )
    expect(next.hasRadioConflict).toBe(false)
  }
})

test('a script-only regrouping requires a choice even with no prompt changes', async () => {
  const original = choiceFixture(selectionPanel)
  const incoming = expandedMenu()
  const medium = incoming.prompts.at(-1)
  if (!medium) throw new Error('Missing option')
  original.preset.prompts.push(medium)
  original.preset.prompt_order[0].order.unshift({
    identifier: 'medium-id',
    enabled: true,
  })
  const saved = JSON.stringify(toggleEntries(original, ['long-id'], true))
  const plan = await planPresetUpgrade(
    saved,
    await importPresetConfiguration(incoming, saved, 'next.json')
  )
  expect(plan.changes).toHaveLength(0)
  expect(plan.orderChanged).toBe(false)
  expect(plan.radioMerges).toHaveLength(0)
  expect(() => resolveUpgrade(plan, new Set(), false)).toThrow(
    /Unresolved.*choice/i
  )
  expect(plan.hasRadioConflict).toBe(true)
})

test('ID migration rechecks the resulting group instead of activating both entries', async () => {
  const original = choiceFixture(selectionPanel)
  const saved = JSON.stringify(toggleEntries(original, ['long-id'], true))
  const update = choiceFixture(
    selectionPanel.replaceAll('long-id', 'new-id')
  ).preset
  update.prompts[1].identifier = 'new-id'
  update.prompt_order[0].order[1].identifier = 'new-id'
  update.prompt_order[0].order[0].enabled = false
  update.prompts.push({
    identifier: 'new-default',
    name: 'Default',
    content: 'New',
  })
  update.prompt_order[0].order.push({
    identifier: 'new-default',
    enabled: true,
  })
  update.extensions.tavern_helper.scripts[0].content =
    update.extensions.tavern_helper.scripts[0].content.replace(
      'options:[{name:"Short"',
      'options:[{name:"New",id:"new-default"},{name:"Short"'
    )
  const plan = await planPresetUpgrade(
    saved,
    await importPresetConfiguration(update, saved, 'new.json')
  )
  expect(plan.relinks).toHaveLength(1)
  expect(() => resolveUpgrade(plan, new Set(), false)).not.toThrow()
  expect(() =>
    resolveUpgrade(plan, new Set(), false, { relink: true })
  ).toThrow(/Unresolved.*choice/i)
  const [conflict] = upgradeConflicts(plan, new Set(), false, { relink: true })
  const resolved = resolveUpgrade(plan, new Set(), false, {
    relink: true,
    groupChoices: new Map([[conflict.key, 'new-id']]),
  })
  expect(resolved.entry_overrides).toEqual({
    'new-id': true,
    'short-id': false,
    'new-default': false,
  })
  expect(resolved.preset).toEqual(update)
})

test('a choice only applies to the reviewed members and never to a changed or ambiguous group', async () => {
  const original = choiceFixture(selectionPanel)
  const saved = JSON.stringify(original)
  const incoming = expandedMenu()
  incoming.prompt_order[0].order[1].enabled = true
  const plan = await planPresetUpgrade(
    saved,
    await importPresetConfiguration(incoming, saved, 'new.json')
  )
  const [first] = upgradeConflicts(plan, new Set(), false)
  const choice = new Map([[first.key, 'short-id']])
  const result = resolveUpgrade(plan, new Set(), false, {
    groupChoices: choice,
  })
  expect(
    menuSelection(result)
      .items.filter((i) => i.enabled)
      .map((i) => i.id)
  ).toEqual(['short-id'])
  incoming.prompt_order[0].order[2].enabled = true
  const changed = await planPresetUpgrade(
    saved,
    await importPresetConfiguration(incoming, saved, 'another.json')
  )
  expect(() =>
    resolveUpgrade(changed, new Set(), false, { groupChoices: choice })
  ).toThrow(/Unresolved.*choice/i)
  expect(() =>
    resolveUpgrade(plan, new Set(), false, {
      groupChoices: new Map([[first.key, 'left']]),
    })
  ).toThrow(/Unresolved.*choice/i)
})

test('disabling one entry does not mean the user cleared all future choices', async () => {
  const saved = JSON.stringify(
    toggleEntries(choiceFixture(selectionPanel), ['short-id'], false)
  )
  const plan = await planPresetUpgrade(
    saved,
    await importPresetConfiguration(expandedMenu(), saved, 'new.json')
  )
  expect(plan.radioMerges).toEqual([])
  expect(plan.candidate.entry_overrides).toEqual({ 'short-id': false })
})

test('an invalid double default cannot replace the local choice', async () => {
  const input = choiceFixture(selectionPanel)
  const group = menuSelection(input)
  const saved = JSON.stringify(selectPanelOption(input, group, 'long-id'))
  const update = expandedMenu()
  update.prompt_order[0].order[1].enabled = true
  const plan = await planPresetUpgrade(
    saved,
    await importPresetConfiguration(update, saved, 'new.json')
  )
  expect(plan.radioMerges).toMatchObject([{ invalidDefault: 'multiple' }])
  const followed = resolveUpgrade(plan, new Set(), false, {
    followPreset: new Set([plan.radioMerges[0].key]),
  })
  expect(followed.entry_overrides).toEqual({
    'short-id': false,
    'long-id': true,
    'medium-id': false,
  })
})

test('ambiguous menu options never expose a partial choice or change unrelated shortcut groups', () => {
  for (const source of [
    selectionPanel.replace('id:"long-id"', 'id:"missing"'),
    selectionPanel.replace('id:"long-id"', 'id:dynamic()'),
    selectionPanel.replace('name:"Short"', 'name:"Short",when:true'),
    selectionPanel.replace(
      'if(e)e.enabled=!o&&a.id===t',
      'if(e)e.enabled=true'
    ),
    selectionPanel.replace(
      'await selectPromptInGroup(e,o.value)',
      '"await selectPromptInGroup(e,o.value)"'
    ),
  ]) {
    const groups = controlGroups(editor(choiceFixture(source)))
    expect(groups.map((g) => g.name)).toEqual(['Quick options'])
  }
  const input = choiceFixture(selectionPanel)
  input.preset.prompts[1].content =
    '{{setvar::one::\na\n}}{{setvar::two::\nb\n}}'
  expect(textControls(editor(input)).some((f) => f.span)).toBe(false)
})

test('a large helper exposes literal shortcut groups without treating the mode editor as a switch', () => {
  const input = choiceFixture(`${shortcuts}/*${'x'.repeat(600000)}*/`)
  const groups = controlGroups(editor(input))
  expect(groups.map((g) => g.items.map((item) => item.id))).toEqual([
    ['left', 'right'],
    ['short-id'],
  ])
  expect(groups[0].items[1]).toMatchObject({ label: 'Modes', editOnly: true })
  expect(toggleEntries(input, ['left'], true).entry_overrides).toEqual({
    left: true,
  })
  expect(input.preset.extensions.tavern_helper.scripts[0].content).toContain(
    'not executed'
  )
})

test('shortcut discovery ignores tutorial strings, ambiguous rows, dynamic IDs and disabled scripts', () => {
  for (const source of [
    `const tutorial=${JSON.stringify(shortcuts)};`,
    `/*${shortcuts}*/`,
    shortcuts.replace('id:"left"', 'id:lookup()'),
    shortcuts.replace('name:"Extra"', 'name:"Extra",when:true'),
    shortcuts.replace('id:"short-id"', 'id:"left"'),
    shortcuts.replace('name:"Extra"', 'name:"Extra",name:"Twin"'),
    shortcuts.replace(
      'QUICK_TOGGLE_IDS:',
      'QUICK_TOGGLE_IDS:[],QUICK_TOGGLE_IDS:'
    ),
    shortcuts.replace('const menu=', 'if(false)const menu='),
    shortcuts.replace('id:"left"', '...other,id:"left"'),
    shortcuts.replace('createToggleSwitch(e.id)', 'showStatus(e.id)'),
    shortcuts.replace('createToggleSwitch(e.id)', '"createToggleSwitch(e.id)"'),
  ]) {
    expect(controlGroups(editor(choiceFixture(source)))).toEqual([])
  }
  const off = choiceFixture(shortcuts)
  off.preset.extensions.tavern_helper.scripts[0].enabled = false
  expect(controlGroups(editor(off))).toEqual([])
})

const generatedChoices = `const configurablePrompts=[{key:'short',stableId:'short-id'},{key:'long',stableId:'long-id'}]
const keys=['short','long']
const onboardingSteps=[{type:'question',id:'extras',title:'Extras',inputType:'multi',options:[{id:'short',label:'Short'},{id:'long',label:'Long'}]}]
const configurationRules=[
 {id:'baseline',actions:[...keys.map(k=>({type:'setPromptEnabled',promptId:k,enabled:false}))]},
 ...keys.map(k=>({when:{extras:k},actions:[{type:'setPromptEnabled',promptId:k,enabled:true}]}))
]
const profile={configurablePrompts,onboardingSteps,configurationRules}`

const buttonPairs = `$(errorCatched(async()=>{
 const ID='sample'
 const V20_GROUPS={length:['short-id','long-id'],other:['left','right']}
 async function v20Exclusive(ids,chosen,extra={}){
   const states={...extra}
   for(const id of ids)states[id]=id===chosen
   await v20SetStates(states)
 }
 async function v20Handle(id){
   const groups=[[[ID+'-s',ID+'-l'],V20_GROUPS.length]]
   for(const [buttons,prompts] of groups){
     const index=buttons.indexOf(id)
     if(index>=0){await v20Exclusive(prompts,prompts[index]);return}
   }
 }
}))`

const clusteredPanel = `;(function(){
  var REORG_V3={version:'v1',groups:[
    {name:'Pace',slug:'pace',items:['Slow','Fast','Reminder']},
    {name:'View',slug:'view',items:['┏ Guide','First','Third','Extra']},
    {name:'Options',slug:'manual',items:['Flag','Managed','Absent']}
  ]};
  var RADIO_RULES={
    pace:{def:true,partial:true,cluster:function(name){
      var n=normText(name);
      if(n.indexOf('Slow')>=0||n.indexOf('Fast')>=0)return 'speed';
      return '';
    },clusterLabel:{speed:'Speed'}},
    view:{def:true}
  };
  var RADIO_EXEMPT=[{id:'extra',key:'Extra'}];
  var EXCLUSIVE_PAIRS=[];
  var promptEntries={mode:{id:'managed',name:'Managed',aliases:[]}};
  var CONDITIONAL_RULES=[];
  function radioSiblingsToClose(row,slug){
    var cluster=radioClusterOf(slug,row.name);
    if(radioIsExempt(r))return;
    if(radioClusterOf(slug,r.name)!==cluster)return;
    out.push(r)
  }
  function applyRadioExclusive(row,slug){
    var sibs=radioSiblingsToClose(row,slug)||[];
    var rows=[row].concat(sibs);
    rows.forEach(function(r){desired[r.id]=(r===row)});
    return PresetAdapter.applyEnabledEntries(entries,desired)
  }
  throw new Error('never run this panel')
})();`
function categoryFixture(source = clusteredPanel) {
  const names = [
    'Slow',
    'Fast',
    'Reminder',
    '┏ Guide',
    'First',
    'Third',
    'Extra',
    'Flag',
    'Managed',
    'Flag',
  ]
  const prompts = names.map((name, index) => ({
    name,
    identifier: index === 9 ? 'unused' : name.toLowerCase(),
    content: 'unchanged',
  }))
  return {
    preset: {
      ...panelFixture(source).preset,
      prompts,
      prompt_order: [
        {
          character_id: 100001,
          order: prompts.slice(0, 9).map((row) => ({
            identifier: row.identifier,
            enabled: !['fast', 'third', 'flag'].includes(row.identifier),
          })),
        },
      ],
    },
  }
}

test('named choices close only active siblings, preserving independent, exempt, header and managed entries', () => {
  const input = categoryFixture()
  const groups = controlGroups(editor(input))
  expect(
    groups.filter((g) => g.radio).map((g) => g.items.map((i) => i.id))
  ).toEqual([
    ['slow', 'fast'],
    ['first', 'third'],
  ])
  expect(
    groups.filter((g) => !g.radio).flatMap((g) => g.items.map((i) => i.id))
  ).toEqual(['reminder', 'extra', 'flag'])
  const pace = toggleEntries(input, ['fast'], true)
  const changed = toggleEntries(pace, ['third'], true)
  expect(changed.entry_overrides).toEqual({
    slow: false,
    fast: true,
    first: false,
    third: true,
  })
  expect(changed.preset).toBe(input.preset)
  expect(toggleEntries(changed, ['extra'], false).entry_overrides).toEqual({
    ...(changed.entry_overrides as object),
    extra: false,
  })
})

test('ambiguous active targets disable the affected choice without using unused prompts or dropping other groups', () => {
  const input = categoryFixture()
  input.preset.prompts.push({
    identifier: 'another',
    name: 'Slow @12',
    content: 'other',
  })
  input.preset.prompt_order[0].order.push({
    identifier: 'another',
    enabled: true,
  })
  const groups = controlGroups(editor(input))
  expect(groups.flatMap((g) => g.items.map((i) => i.id))).not.toContain('fast')
  expect(groups.flatMap((g) => g.items.map((i) => i.id))).toContain('flag')
  expect(toggleEntries(input, ['third'], true).entry_overrides).toEqual({
    first: false,
    third: true,
  })
})

test('a category with no usable rows keeps diagnostics without offering a broken switch', () => {
  const input = categoryFixture()
  input.preset.prompt_order[0].order.push({
    identifier: 'unused',
    enabled: false,
  })
  const group = controlGroups(editor(input)).find(
    (g) => g.category === 'Options'
  )
  expect(group?.items).toEqual([])
  expect(group?.notice).toEqual({
    ambiguous: ['Flag'],
    missing: ['Absent'],
    managed: ['Managed'],
  })
})

test('cluster binding rejects dynamic membership, fake writers and scripts embedded as tutorial text', () => {
  for (const source of [
    `const example=${JSON.stringify(clusteredPanel)}`,
    clusteredPanel.replace('out.push(r)', 'out.push(other)'),
    clusteredPanel.replace('sibs=radioSiblingsToClose(row,slug)', 'sibs=[]'),
    clusteredPanel
      .replace('var RADIO_EXEMPT=[', 'var RADIO_EXEMPT=lookup([')
      .replace("key:'Extra'}];", "key:'Extra'}]);"),
  ]) {
    expect(controlGroups(editor(categoryFixture(source)))).toEqual([])
  }
  const unknown = categoryFixture(
    clusteredPanel.replace("n.indexOf('Fast')>=0", 'external(name)')
  )
  expect(
    controlGroups(editor(unknown)).some((g) =>
      g.items.some((i) => i.id === 'fast')
    )
  ).toBe(false)
})

function choiceFixture(content: string) {
  const { preset } = panelFixture(content)
  return {
    preset: {
      ...preset,
      prompts: [
        { identifier: 'short-id', name: 'Length｜Short', content: 'short' },
        { identifier: 'long-id', name: 'Length｜Long', content: 'long' },
        { identifier: 'left', name: 'Other｜Left', content: 'left' },
        { identifier: 'right', name: 'Other｜Right', content: 'right' },
      ],
      prompt_order: [
        {
          order: [
            { identifier: 'short-id', enabled: true },
            { identifier: 'long-id', enabled: false },
            { identifier: 'left', enabled: true },
          ],
        },
      ],
    },
  }
}
test.each([
  ['profile', choices],
  ['button pairs', buttonPairs],
])(
  'a complete %s radio binding applies exactly one selection and leaves unrelated prompts intact',
  (_, source) => {
    const candidate = choiceFixture(source)
    expect(controlGroups(editor(candidate))).toMatchObject([
      {
        name: 'Length',
        radio: true,
        items: [
          { id: 'short-id', label: 'Short', enabled: true },
          { id: 'long-id', label: 'Long', enabled: false },
        ],
      },
    ])
    const updated = toggleEntries(candidate, ['long-id'], true)
    expect(updated.entry_overrides).toEqual({
      'short-id': false,
      'long-id': true,
    })
    expect(updated.preset).toEqual(candidate.preset)
    const manual = setControls(candidate, {
      groups: [{ name: 'Manual', ids: ['short-id'] }],
    })
    expect(controlGroups(editor(manual)).map((g) => g.name)).toEqual(['Manual'])
  }
)
test('literal multi-select map bindings never inherit the panel defaults or disable sibling entries', () => {
  const candidate = choiceFixture(generatedChoices)
  expect(controlGroups(editor(candidate))).toMatchObject([
    {
      name: 'Extras',
      radio: false,
      items: [
        { id: 'short-id', enabled: true },
        { id: 'long-id', enabled: false },
      ],
    },
  ])
  expect(toggleEntries(candidate, ['long-id'], true).entry_overrides).toEqual({
    'long-id': true,
  })
})
const linkedButtons = buttonPairs
  .replace(
    'async function v20Handle',
    `async function v20Toggle(id){const on=v20States().get(id)===true;await v20SetStates({[id]:!on});}
   const extras = {[ID+'-help']:'extra'}
   async function v20Handle`
  )
  .replace(
    'const groups=',
    `if(id===ID+'-pair'){await v20Exclusive(V20_GROUPS.other,V20_GROUPS.other[1],{[V20_GROUPS.length[0]]:false,[V20_GROUPS.length[1]]:true});return;}
   if(id===ID+'-both'){await v20SetStates({[V20_GROUPS.other[0]]:true,[V20_GROUPS.other[1]]:true});return;}
   if(extras[id]){await v20Toggle(extras[id]);return;}
   const groups=`
  )
test('paired buttons keep the same targets through comments, local renames and reimport', async () => {
  const variant = linkedButtons
    .replace('const states=', '/* defaults */ const states = ')
    .replace('buttons.indexOf(id)', 'buttons /* local */.indexOf(id)')
    .replace('v20States()', 'v20States(/* current */)')
    .replace('v20Toggle(extras[id])', 'v20Toggle(extras[/* key */id])')
    .replaceAll(
      /(?<!['-])\b(id|buttons|prompts|chosen|extra|states|groups|index|on|ids)\b/g,
      (name) => `_${name}`
    )
  const original = choiceFixture(linkedButtons)
  original.preset.prompts.push({
    identifier: 'extra',
    name: 'Help',
    content: 'test',
  })
  const updated = structuredClone(original)
  updated.preset.extensions.tavern_helper.scripts[0].content = variant
  const before = editor(original)
  const groups = controlGroups(before)
  const actions = linkedControls(before, groups)
  const state = editor(updated)
  expect(controlGroups(state)).toEqual(groups)
  expect(linkedControls(state, controlGroups(state))).toEqual(actions)
  const saved = JSON.stringify(applyLinkedControl(before, actions[0]))
  const imported = await importPresetConfiguration(
    updated.preset,
    saved,
    'update.json'
  )
  const plan = await planPresetUpgrade(saved, imported)
  expect(plan.candidate.entry_overrides).toEqual(
    JSON.parse(saved).entry_overrides
  )
  expect(plan.candidate.preset).toEqual(updated.preset)
})

test.each([
  [
    'shadowed dispatcher',
    'const groups=',
    'let v20Exclusive=other;const groups=',
  ],
  ['shadowed targets', 'const groups=', 'let V20_GROUPS=other;const groups='],
  ['shadowed setter', 'const groups=', 'let v20SetStates=other;const groups='],
  ['unreachable dispatch', 'const groups=', 'return;const groups='],
  [
    'redirected setter',
    'await v20SetStates(states)',
    'await unrelatedSetStates(states)',
  ],
  [
    'different setter body',
    'async function v20Handle',
    'async function v20SetStates(value){notify(value)} async function v20Handle',
  ],
  ['altered index', 'prompts[index]', 'prompts[index+1]'],
  [
    'duplicate handler',
    'async function v20Handle',
    'function v20Handle(){} async function v20Handle',
  ],
  ['duplicate button', "ID+'-l'", "ID+'-pair'"],
  ['shadowed button prefix', 'const groups=', 'let ID=other;const groups='],
  [
    'shadowed task',
    'async function v20Handle',
    'async function v20Exclusive(ids,chosen){} async function v20Handle',
  ],
  [
    'duplicate route',
    'async function v20Handle(id){',
    'async function alt(id){const groups=[[[ID+"-a",ID+"-b"],V20_GROUPS.length]];for(const [buttons,prompts] of groups){const index=buttons.indexOf(id);if(index>=0){await v20Exclusive(prompts,prompts[index]);return}}} async function v20Handle(id){',
  ],
  [
    'writer provided as a local variable',
    'async function v20Handle',
    'let v20SetStates=other;async function v20Handle',
  ],
  ['unreachable wrapper', 'const ID=', 'return;const ID='],
  [
    'mutable source',
    'const groups=',
    'V20_GROUPS.length.reverse();const groups=',
  ],
  ['wrapper parameter hides helper', 'async()=>{', 'async(v20SetStates)=>{'],
  [
    'duplicate branch with extra action',
    'const groups=',
    "if(id===ID+'-pair'){notify();return}const groups=",
  ],
  [
    'setter in tutorial',
    'await v20SetStates(states)',
    'void "await v20SetStates(states)"',
  ],
])(
  'paired buttons do not infer a valid assignment for %s',
  (_, needle, replace) => {
    const source = linkedButtons.replace(needle, replace)
    expect(source).not.toBe(linkedButtons)
    const state = editor(choiceFixture(source))
    const groups = controlGroups(state)
    expect(groups).toEqual([])
    expect(linkedControls(state, groups)).toEqual([])
  }
)

test('an unrelated toggle read or a mismatched dispatch argument cannot disable or replace valid linked actions', () => {
  for (const source of [
    linkedButtons.replace('v20States()', 'otherStates()'),
    linkedButtons.replace('v20Toggle(extras[id])', 'v20Toggle(extras[other])'),
    linkedButtons.replace(
      'v20Toggle(extras[id])',
      'v20Toggle(extras[id],extra)'
    ),
    linkedButtons.replace(
      'v20SetStates({[id]:!on})',
      'v20SetStates({[id]:on})'
    ),
  ]) {
    const input = choiceFixture(source)
    input.preset.prompts.push({
      identifier: 'extra',
      name: 'Help',
      content: 'test',
    })
    const state = editor(input)
    const groups = controlGroups(state)
    expect(groups.flatMap((g) => g.items.map((i) => i.id))).toEqual([
      'short-id',
      'long-id',
    ])
    expect(linkedControls(state, groups)).toHaveLength(2)
  }
})

test('linked choices update all declared targets together and leave unrelated overrides and the author source intact', () => {
  const original = choiceFixture(linkedButtons)
  original.preset.prompts.push({
    identifier: 'extra',
    name: 'Example',
    content: 'example',
  })
  const state = editor({ ...original, entry_overrides: { extra: true } })
  const groups = controlGroups(state)
  expect(groups.flatMap((g) => g.items.map((i) => i.id))).toContain('extra')
  const links = linkedControls(state, groups)
  expect(links).toHaveLength(2)
  expect(links[0].label).toEqual('Right + Long')
  expect(links[0].targets.map((item) => item.name)).toContain('Length｜Long')
  const next = applyLinkedControl(state, links[0])
  expect(next.entry_overrides).toEqual({
    extra: true,
    left: false,
    right: true,
    'short-id': false,
    'long-id': true,
  })
  expect(next.preset).toEqual(original.preset)
  expect(applyLinkedControl(editor(next), links[0])).toBe(next)
  expect(applyLinkedControl(editor(next), links[1]).entry_overrides).toEqual({
    ...(next.entry_overrides as object),
    left: true,
  })
  const manual = editor(
    setControls(original, { groups: [{ name: 'custom', ids: ['short-id'] }] })
  )
  expect(linkedControls(manual, controlGroups(manual))).toHaveLength(1)
})
test('button target names cannot collapse into ambiguous options and duplicate prompt IDs cannot be switched', () => {
  const sample = choiceFixture(linkedButtons)
  sample.preset.prompts[0].name = 'Length｜Right'
  const state = editor(sample)
  expect(linkedControls(state, controlGroups(state))[0].label).toBe(
    'Other｜Right + Length｜Long'
  )
  sample.preset.prompts.push({ ...sample.preset.prompts[1] })
  const duplicate = editor(sample)
  expect(
    controlGroups(duplicate).some((g) =>
      g.items.some((i) => i.id === 'long-id')
    )
  ).toBe(false)
  expect(linkedControls(duplicate, controlGroups(duplicate))).toHaveLength(1)
})
test.each([
  ['missing entry', linkedButtons.replace('right', 'missing')],
  [
    'extra side effect',
    linkedButtons.replaceAll('});return;}', '});notify();return;}'),
  ],
  ['computed index', linkedButtons.replaceAll('other[1]', 'other[current]')],
  ['reused button', linkedButtons.replace("'-both'", "'-pair'")],
  [
    'ambiguous group',
    linkedButtons.replace("'left','right'", "'right','right'"),
  ],
  ['nonliteral state', linkedButtons.replaceAll(']:true', ']:getValue()')],
])('linked buttons reject unsafe or incomplete mapping: %s', (_, source) => {
  const state = editor(choiceFixture(source))
  expect(linkedControls(state, controlGroups(state))).toEqual([])
})

test('a single choice may select a closed set of prompts without treating each as its own radio button', () => {
  const source = choices
    .replace(
      "stableId:'long-id'}",
      "stableId:'long-id'},{key:'note',stableId:'right'}"
    )
    .replace(
      "promptId:'long',enabled:false}",
      "promptId:'long',enabled:false},{type:'setPromptEnabled',promptId:'note',enabled:false}"
    )
    .replace(
      "promptId:'long',enabled:true}",
      "promptId:'long',enabled:true},{type:'setPromptEnabled',promptId:'note',enabled:true}"
    )
  const state = editor(choiceFixture(source))
  expect(controlGroups(state)).toEqual([])
  const links = linkedControls(state, [])
  expect(links.map((l) => l.label)).toEqual(['Short', 'Long'])
  const next = applyLinkedControl(state, links[1])
  expect(next.entry_overrides).toEqual({
    'short-id': false,
    'long-id': true,
    right: true,
  })
  expect(applyLinkedControl(editor(next), links[0]).entry_overrides).toEqual({
    'short-id': true,
    'long-id': false,
    right: false,
  })
  for (const bad of [
    source.replace(
      "promptId:'note',enabled:true",
      "promptId:'note',enabled:read()"
    ),
    source.replace(
      "id:'length',title",
      "id:'length',showWhen:{other:true},title"
    ),
    source.replace(
      "promptId:'note',enabled:true",
      "promptId:'note',enabled:true,other:'unknown'"
    ),
  ]) {
    expect(linkedControls(editor(choiceFixture(bad)), [])).toEqual([])
  }
})
test('a panel choice does not pin inactive siblings or the selected value again', () => {
  const source = buttonPairs
    .replace("['short-id','long-id']", "['short-id','long-id','right']")
    .replace("ID+'-l'", "ID+'-l',ID+'-r'")
  const candidate = choiceFixture(source)
  expect(toggleEntries(candidate, ['long-id'], true).entry_overrides).toEqual({
    'short-id': false,
    'long-id': true,
  })
  expect(toggleEntries(candidate, ['short-id'], true).entry_overrides).toEqual(
    {}
  )
})
test('partial and conditional groups fail closed instead of switching a subset', () => {
  for (const source of [
    choices.replace('long-id', 'missing'),
    choices.replace("length:'l'", "length:'s'"),
    choices.replace("length:'s'", "length:'s',other:'x'"),
    choices.replace("title:'Length'", "title:'Length',showWhen:{x:true}"),
    choices.replace(
      'enabled:true}',
      "enabled:true},{type:'setPromptVariable'}"
    ),
    choices.replace('enabled:true}', 'enabled:true,enabled:false}'),
    generatedChoices.replace("['short','long']", "['short',dynamic()]"),
    generatedChoices.replace('extras:k', 'extras:other'),
    buttonPairs.replace('prompts[index]', 'prompts[index+1]'),
    buttonPairs.replace('id===chosen', 'id!==chosen'),
    buttonPairs.replace('prompts[index]', 'prompts[index],extra'),
    buttonPairs.replace('long-id', 'missing'),
  ]) {
    expect(controlGroups(editor(choiceFixture(source)))).toEqual([])
  }
})
test('static panel toggles link a unique declared question to its exact prompt without executing the script', () => {
  const original = panelFixture(panel)
  const groups = controlGroups(editor(original))
  expect(groups.find((g) => g.name === 'Sample')?.items).toEqual([
    { label: 'Include examples', id: 'doc', enabled: false },
  ])
  const edited = toggleEntries(original, ['doc'], true)
  expect(edited.entry_overrides).toEqual({ doc: true })
  expect(edited.preset).toEqual(original.preset)
  expect(
    controlGroups(editor(edited)).find((g) => g.name === 'Sample')?.items[0]
      .enabled
  ).toBe(true)
})
test('disabled, ambiguous, dynamic, multi-action, unbound and example panels never offer a toggle', () => {
  for (const candidate of [
    panelFixture(panel, false),
    panelFixture(panel.replace('stableId:"doc"', 'stableId:"missing"')),
    panelFixture(panel.replace('stableId:"doc"', 'stableId:getId()')),
    panelFixture(panel.replace('examples:true', 'examples:true,extra:true')),
    panelFixture(
      panel.replace('enabled:true}', 'enabled:true},{type:"another"}')
    ),
    panelFixture(panel.replace('enabled:false', 'enabled:true')),
    panelFixture(
      panel.replace(
        'key:"examples"',
        'key:"other",stableId:"doc"},{key:"examples"'
      )
    ),
    panelFixture(
      panel.replace(
        'configurationRules:configurationRules$1',
        'other:configurationRules$1'
      )
    ),
    panelFixture(JSON.stringify(panel)),
    panelFixture(`/*${panel}*/`),
    panelFixture(`${panel}}`),
  ]) {
    expect(controlGroups(editor(candidate)).map((g) => g.name)).toEqual([
      'Style',
      'Other',
    ])
  }
})
test('radio changes do not mutate scripts and ambiguous bulk enable preserves existing selection', () => {
  const next = toggleEntries(config, ['b'], true)
  expect(next.entry_overrides).toEqual({ a: false, b: true })
  expect(toggleEntries(next, ['a', 'b', 'c'], true).entry_overrides).toEqual({
    a: false,
    b: true,
    c: true,
  })
  expect(next.preset).toEqual(config.preset)
})
test('custom controls cannot hijack declared groups or mutate the original preset', () => {
  const grouped = setControls(config, {
    groups: [{ name: 'Custom', ids: ['a', 'doc'], radio: false }],
  })
  expect(
    controlGroups(editor(grouped))
      .at(-1)
      ?.items.map((i) => i.id)
  ).toEqual(['doc'])
  expect(grouped.preset).toEqual(config.preset)
})
test('duplicating prompt text creates an independent disabled entry without attaching a second menu', () => {
  const next = insertEntry(config, 'd', 'D', 'a')
  const parsed = editor(next)
  expect(parsed.entries[1]).toMatchObject({
    identifier: 'd',
    enabled: false,
    content: 'Example',
  })
  expect(controlGroups(parsed)[0].items).toHaveLength(2)
  expect(removeEntry(toggleEntries(next, ['d'], true), 'd').preset).toEqual(
    config.preset
  )
  expect(removeEntry(config, 'chatHistory')).toBe(config)
  expect(removeEntry(config, 'c')).toBe(config)
})

test('updating a legacy preset without a baseline marks ambiguous edits for explicit review', async () => {
  const old = structuredClone(config)
  old.preset.prompts[0].content = 'Edited before migration'
  const plan = await planPresetUpgrade(JSON.stringify(old), config)
  expect(plan.changes).toMatchObject([{ id: 'a', unknownBase: true }])
})

test('an author deletion of a personally edited entry requires a decision and can preserve the complete local item', async () => {
  const initial = await planPresetUpgrade('', config)
  const saved = structuredClone(initial.candidate)
  const local = (saved.preset as typeof config.preset).prompts[0]
  Object.assign(local, { content: 'My change', custom_field: 'mine' })
  saved.entry_overrides = { a: false }
  const incoming = removeEntry(config, 'a')
  const plan = await planPresetUpgrade(JSON.stringify(saved), incoming)
  expect(plan.changes).toMatchObject([
    { id: 'a', conflict: true, deletedBy: 'author' },
  ])
  expect(resolveUpgrade(plan, new Set(), false).preset).toEqual(incoming.preset)
  const kept = resolveUpgrade(plan, new Set(['a']), false)
  expect((kept.preset as typeof config.preset).prompts).toContainEqual(local)
  expect(kept.entry_overrides).toMatchObject({ a: false })
  expect(editor(kept).entries.find((e) => e.identifier === 'a')?.enabled).toBe(
    false
  )
})

test('an intentional local deletion survives reimport while newly protected entries cannot be deleted', async () => {
  const initial = await planPresetUpgrade('', config)
  const local = removeEntry(initial.candidate, 'a')
  const plan = await planPresetUpgrade(JSON.stringify(local), config)
  expect(plan.changes).toMatchObject([
    { id: 'a', keep: true, deletedBy: 'local' },
  ])
  const kept = resolveUpgrade(plan, new Set(['a']), false)
  expect(editor(kept).entries.some((e) => e.identifier === 'a')).toBe(false)
  expect(resolveUpgrade(plan, new Set(), false).preset).toEqual(config.preset)
  const changed = structuredClone(config)
  changed.preset.prompts[0].content = 'New author edit'
  const conflict = await planPresetUpgrade(JSON.stringify(local), changed)
  expect(conflict.changes[0].conflict).toBe(true)
  Object.assign(changed.preset.prompts[0], { system_prompt: true })
  const protectedPlan = await planPresetUpgrade(JSON.stringify(local), changed)
  expect(resolveUpgrade(protectedPlan, new Set(['a']), false).preset).toEqual(
    changed.preset
  )
})

test('updating a preset does not keep removed local IDs inside manual groups', async () => {
  const old = insertEntry(config, 'new-api-local-1', 'Local only')
  const plan = await planPresetUpgrade(
    JSON.stringify(
      setControls(old, {
        groups: [{ name: 'Manual', ids: ['new-api-local-1'] }],
      })
    ),
    config
  )
  expect(resolveUpgrade(plan, new Set(), false).controls).toMatchObject({
    groups: [],
  })
})

test('three-way upgrades distinguish local edits from conflicting author changes and preserve new script data', async () => {
  const initial = await planPresetUpgrade('', config)
  const local = structuredClone(initial.candidate)
  const previous = local.preset as typeof config.preset
  previous.prompts[0].content = 'local'
  previous.prompts[1].content = 'mine'
  const next = structuredClone(config)
  next.preset.prompts[1].content = 'theirs'
  next.preset.extensions.other.data = 'new'
  const plan = await planPresetUpgrade(JSON.stringify(local), next)
  expect(plan.changes.map((item) => [item.keep, item.conflict])).toEqual([
    [true, false],
    [false, true],
  ])
  const merged = resolveUpgrade(plan, new Set(['a']), false)
    .preset as typeof config.preset
  expect(merged.prompts.slice(0, 2).map((p) => p.content)).toEqual([
    'local',
    'theirs',
  ])
  expect(merged.extensions.other.data).toBe('new')
  expect(next.preset.prompts[0].content).not.toBe('local')
})

test('new identifiers require explicit transfer of switches and manual groups for unique unchanged entries', async () => {
  const old = structuredClone(config)
  const current = setControls(toggleEntries(old, ['a'], false), {
    groups: [{ name: 'My section', ids: ['doc'] }],
  })
  const incoming = structuredClone(config.preset)
  incoming.prompts[0].identifier = 'renamed'
  incoming.prompts[3].identifier = 'notes'
  incoming.prompt_order[0].order[0].identifier = 'renamed'
  const saved = JSON.stringify(current)
  const plan = await planPresetUpgrade(
    saved,
    await importPresetConfiguration(incoming, saved, 'revision.json')
  )
  expect(plan.relinks).toHaveLength(2)
  expect(
    editor(resolveUpgrade(plan, new Set(), false)).entries[0].enabled
  ).toBe(true)
  const updated = resolveUpgrade(plan, new Set(), false, { relink: true })
  expect(updated.entry_overrides).toEqual({ renamed: false })
  expect(updated.controls).toMatchObject({
    groups: [{ name: 'My section', ids: ['notes'] }],
  })
  expect(updated.preset).toEqual(incoming)
  incoming.prompts.push({ ...incoming.prompts[0], identifier: 'duplicate' })
  const ambiguous = await planPresetUpgrade(saved, { preset: incoming })
  expect(ambiguous.relinks.map((r) => r.from)).toEqual(['doc'])
})

test('only the chosen active order changes and new entries stay in author slots', async () => {
  const saved = JSON.stringify(reorderPresetEntries(config, 'b', 'a'))
  const incoming = structuredClone(config.preset)
  incoming.prompts.push({ identifier: 'extra', content: 'Extra' })
  incoming.prompt_order[0].order.splice(1, 0, {
    identifier: 'extra',
    enabled: true,
  })
  incoming.prompt_order.push({
    character_id: 9,
    order: [{ identifier: 'a', enabled: false }],
  })
  const plan = await planPresetUpgrade(saved, { preset: incoming })
  expect(plan.orderChanged).toBe(true)
  expect(resolveUpgrade(plan, new Set(), false).preset).toEqual(incoming)
  const merged = resolveUpgrade(plan, new Set(), false, { retainOrder: true })
    .preset as typeof incoming
  expect(merged.prompt_order[0].order.map((i) => i.identifier)).toEqual([
    'b',
    'extra',
    'a',
    'c',
    'chatHistory',
  ])
  expect(merged.prompt_order[0].order[0].enabled).toBe(false)
  expect(merged.prompt_order[1]).toEqual(incoming.prompt_order[1])
})
