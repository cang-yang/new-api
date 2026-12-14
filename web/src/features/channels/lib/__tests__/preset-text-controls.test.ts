import { expect, test } from 'vitest'

import {
  textControls,
  changeTextControl,
  findListIssue,
  restoreTextControl,
} from '../preset-text-controls'
import { planPresetUpgrade, resolveUpgrade } from '../preset-upgrade'
import { parsePresetEditor, editPresetConfigEntry } from '../sillytavern-editor'

const variables = [
  { name: 'topic', displayName: 'Topic' },
  {
    name: 'lang',
    displayName: 'Language',
    kind: 'line',
    pattern: { source: 'Language: ([^\\n{]*)' },
  },
  {
    name: 'size',
    displayName: 'Words',
    kind: 'integer',
    pattern: { source: 'Min\\s*(\\d+)\\s*words' },
  },
  {
    name: 'extra',
    displayName: 'Extra',
    kind: 'block',
    appendTo: { marker: '{{//custom}}', before: '</terms>', linePrefix: '- ' },
  },
]
const original =
  '{{setvar::topic::Today {{user}}}}{{//author}}\r\nLanguage: English{{getvar::tone}}\r\nMin  123 words\r\n<terms>\r\n- author\r\n</terms>'
function fixture(body = original) {
  const questions = variables.map((v) => ({
    type: 'question',
    id: v.name,
    title: v.displayName,
    inputType: v.pattern ? 'text' : 'textarea',
    seedFromPromptVariable: { promptKey: 'source', variable: v.name },
  }))
  const rules = variables.map((v) => ({
    actions: [
      {
        type: 'setPromptVariable',
        promptId: 'source',
        variable: v.name,
        value: { fromAnswer: v.name },
      },
    ],
  }))
  const config = {
    configurablePrompts: [{ key: 'source', stableId: 'p', variables }],
    onboardingSteps: questions,
    configurationRules: rules,
  }
  const content = `const profile=${JSON.stringify(config)};throw Error('never run')`
  return {
    preset: {
      prompts: [{ identifier: 'p', name: 'Settings', content: body }],
      prompt_order: [{ order: [{ identifier: 'p', enabled: true }] }],
      extensions: {
        tavern_helper: {
          scripts: [{ enabled: true, type: 'script', content }],
        },
      },
    },
    entry_overrides: { p: false },
  }
}
function fields(value: Record<string, unknown>) {
  const parsed = parsePresetEditor(value)
  expect.assert(parsed)
  return textControls(parsed)
}

test('an author update preserves independently edited values inside the same template and rebases', async () => {
  const base = (await planPresetUpgrade('', fixture())).candidate
  const local = changeTextControl(base, fields(base)[2], '750')
  expect.assert(local)
  const revision = original.replace('English', 'French').replace('author', 'v2')
  const plan = await planPresetUpgrade(JSON.stringify(local), fixture(revision))
  expect(plan.changes).toHaveLength(0)
  const merged = resolveUpgrade(plan, new Set(), false)
  expect(merged.preset).toEqual(fixture(revision.replace('123', '750')).preset)
  expect(merged.controls).toEqual(
    (await planPresetUpgrade('', fixture(revision))).candidate.controls
  )
  expect(JSON.stringify(merged.controls)).not.toContain('French')
  const again = await planPresetUpgrade(
    JSON.stringify(merged),
    fixture(revision)
  )
  expect(again.changes).toMatchObject([{ keep: true, conflict: false }])
})

test('independent conflict choices follow the variable across a rearranged template, including cleared values', async () => {
  const base = (await planPresetUpgrade('', fixture())).candidate
  const local = {
    ...base,
    ...fixture(
      original
        .replace('English', 'German')
        .replace('123', '900')
        .replace('Today {{user}}', '')
    ),
  }
  const lines = original
    .replace('English', 'French')
    .replace('123', '999')
    .split('\r\n')
  const revision = [lines[2], lines[0], lines[1], ...lines.slice(3)].join(
    '\r\n'
  )
  const plan = await planPresetUpgrade(JSON.stringify(local), fixture(revision))
  expect(() => resolveUpgrade(plan, new Set(), false)).toThrow()
  const textChoices = new Map([
    [fields(local)[1].key, true],
    [fields(local)[2].key, false],
  ])
  const result = resolveUpgrade(plan, new Set(), false, { textChoices })
  expect(result.preset).toEqual(
    fixture(revision.replace('French', 'German').replace('Today {{user}}', ''))
      .preset
  )
  const same = await planPresetUpgrade(
    JSON.stringify(local),
    fixture(
      `v3\n${original
        .replace('English', 'German')
        .replace('123', '900')
        .replace('Today {{user}}', '')}`
    )
  )
  expect(same.changes).toHaveLength(0)
  expect(same.textMerges).toHaveLength(0)
})

test('missing baseline, manual template edits, lost controls and conflicting anchors require whole entry review', async () => {
  const base = (await planPresetUpgrade('', fixture())).candidate
  const local = { ...base, ...fixture(original.replace('123', '750')) }
  const legacy = {
    ...local,
    controls: { source: (base.controls as { source: unknown }).source },
  }
  const revision = fixture(`v2\n${original}`)
  const disabled = fixture(`v2\n${original}`)
  disabled.preset.extensions.tavern_helper.scripts[0].enabled = false
  const collision = {
    ...base,
    ...fixture(original.replace('Today {{user}}', 'Min 50 words')),
  }
  for (const [old, next] of [
    [legacy, revision],
    [{ ...base, ...fixture(`local\n${original}`) }, revision],
    [local, disabled],
    [local, fixture(`Min 22 words\n${original}`)],
    [collision, revision],
  ] as const) {
    const plan = await planPresetUpgrade(JSON.stringify(old), next)
    expect(plan.textMerges).toHaveLength(0)
    expect(plan.changes).toMatchObject([{ id: 'p', conflict: true }])
  }
})

test('unconditional fields are seeded from the live prompt, with separate undo for two edits in one entry', () => {
  const base = fixture()
  expect(fields(base).map((f) => f.value)).toEqual([
    'Today {{user}}',
    'English',
    '123',
    '',
  ])
  const first = changeTextControl(base, fields(base)[1], '中文')
  expect.assert(first)
  const second = changeTextControl(first, fields(first)[2], '800')
  expect.assert(second)
  expect(second).toEqual(
    fixture(original.replace('English', '中文').replace('123', '800'))
  )
  expect(restoreTextControl(second, fields(first)[1], fields(base)[1])).toEqual(
    fixture(original.replace('123', '800'))
  )
  expect(changeTextControl(second, fields(base)[1], 'Spanish')).toBeUndefined()
  expect(
    restoreTextControl(second, fields(base)[2], fields(base)[2])
  ).toBeUndefined()
  expect(fields(base).every((f) => !f.enabled)).toBe(true)
})
test('appending resets only the panel block; no duplicate prefix or damage to author text', () => {
  const base = fixture()
  const next = changeTextControl(base, fields(base)[3], ' A \n- B\n')
  expect.assert(next)
  expect(next).toEqual(
    fixture(
      original.replace('</terms>', '{{//custom}}\r\n- A\r\n- B\r\n</terms>')
    )
  )
  expect(fields(next)[3].value).toBe('A\nB')
  expect(changeTextControl(next, fields(next)[3], '')).toEqual(base)
  expect(changeTextControl(next, fields(next)[3], 'C')).toEqual(
    fixture(original.replace('</terms>', '{{//custom}}\r\n- C\r\n</terms>'))
  )
  expect(changeTextControl(base, fields(base)[3], '</terms>')).toBeUndefined()
  expect(
    fields(
      fixture(
        original.replace('</terms>', '{{//custom}}\nNot panel data\n</terms>')
      )
    )[3].value
  ).toBeUndefined()
})
test.each([
  ['first', 'new\n- x\n  y \n\n- x', '- new\n- - x\r\n-   y \n- \r\n- - x\n'],
  ['middle', '- x\n- new\n\n- x', '- - x\r\n- new\n- \r\n- - x\n'],
  ['last', '- x\n  y \n\n- x\nnew', '- - x\r\n-   y \n- \r\n- - x\n- new\n'],
  ['removed', '  y \n\n- x', '-   y \n- \r\n- - x\n'],
  ['moved', '  y \n- x\n- x', '-   y \n- - x\r\n- - x\n'],
  ['duplicate pasted', '- x\n- x\n- x', '- - x\r\n- x\n- - x\n'],
])('append edits preserve existing raw lines: %s', (_, value, expected) => {
  const block = (lines: string) =>
    fixture(original.replace('</terms>', `{{//custom}}\n${lines}</terms>`))
  const base = block('- - x\r\n-   y \n- \r\n- - x\n')
  const field = fields(base)[3]
  expect(field.value).toBe('- x\n  y \n\n- x')
  const next = changeTextControl(base, field, value)
  expect.assert(next)
  expect(next).toEqual(block(expected))
  const after = fields(next)[3]
  expect(restoreTextControl(next, after, field)).toEqual(base)
  expect(changeTextControl(next, after, '')).toEqual(fixture())
})

test('a personal list survives reimport and a changed author template', async () => {
  const body = original.replace(
    '</terms>',
    '{{//custom}}\r\n- - x\r\n- \r\n- end\r\n</terms>'
  )
  const base = (await planPresetUpgrade('', fixture(body))).candidate
  const local = changeTextControl(base, fields(base)[3], '- x\n\nend\n- new')
  expect.assert(local)
  const incoming = body.replace('English', 'French')
  const plan = await planPresetUpgrade(JSON.stringify(local), fixture(incoming))
  const merged = resolveUpgrade(plan, new Set(), false)
  expect(merged.preset).toEqual(
    fixture(incoming.replace('</terms>', '- new\r\n</terms>')).preset
  )
  const reopened = parsePresetEditor(JSON.stringify(merged))
  expect.assert(reopened)
  expect(textControls(reopened)[3].value).toBe('- x\n\nend\nnew')
})

test.each([
  ['😀\n  <terms>\n}', 2, '<terms>', true],
  ['first\r\n\r\nlast </terms>', 3, '</terms>', true],
  ['{{//custom}}\nend', 1, '{{//custom}}', true],
  ['literal } after\n</terms>', 1, '}', false],
] as const)(
  'list boundary selection matches the first rejected token: %s',
  (value, line, token, tag) => {
    const base = fixture()
    const field = fields(base)[3]
    expect.assert(field.target.kind === 'append')
    expect(findListIssue(field.target, value)).toEqual({
      line,
      tag,
      offset: value.indexOf(token),
      length: token.length,
    })
    expect(changeTextControl(base, field, value)).toBeUndefined()
  }
)

test('ambiguous anchors, malformed macros and nonpositive counts cannot rewrite prompt text', () => {
  const base = fixture()
  for (const [index, input] of [
    [0, '}}'],
    [0, '{{user'],
    [0, 'end}'],
    [1, ''],
    [1, '{{x}}'],
    [1, 'a\nb'],
    [1, 'Min 2 words'],
    [2, '0'],
    [2, '-4'],
    [2, '1.1'],
    [3, '{{//custom}}'],
  ] as const) {
    expect(changeTextControl(base, fields(base)[index], input)).toBeUndefined()
  }
  expect(changeTextControl(base, fields(base)[0], '$1 {{user}}')).toEqual(
    fixture(original.replace('Today', '$1'))
  )
  expect(fields(fixture(`${original}\nMin 200 words`))[2].value).toBeUndefined()
  expect(
    fields(fixture('{{//{{setvar::topic::comment}}}}'))[0].value
  ).toBeUndefined()
  const edited = editPresetConfigEntry(base, 'p', { content: 'changed' })
  expect(changeTextControl(edited, fields(base)[0], 'new')).toBeUndefined()
})
test('literal captures cannot edit examples inside comments or consume a closing tag', () => {
  expect(
    fields(fixture('<!-- {{setvar::topic::comment}} -->'))[0].value
  ).toBeUndefined()
  expect(fields(fixture('Language: English{broken'))[1].value).toBeUndefined()
  expect(
    fields(fixture('Language: English{{unfinished'))[1].value
  ).toBeUndefined()
  expect(fields(fixture('</terms>'))[3].value).toBeUndefined()
  expect(
    fields(fixture('{{//Language: English\nMin 100 words}}'))[1].value
  ).toBeUndefined()
  expect(fields(fixture('{{//Min 100 words}}'))[2].value).toBeUndefined()
  expect(fields(fixture('Language: English</title>'))[1].value).toBeUndefined()
  expect(fields(fixture('{{//</terms>}}'))[3].value).toBeUndefined()
  const base = fixture()
  expect(
    changeTextControl(base, fields(base)[1], 'English<tag>')
  ).toBeUndefined()
})
test.each([
  ['conditional', '"actions":', '"when":{"style":true},"actions":'],
  [
    'conditional question',
    '"type":"question"',
    '"type":"question","showWhen":{"q":"yes"}',
  ],
  ['unknown target', '"stableId":"p"', '"stableId":"unknown"'],
  ['whole entry', '"name":"topic"', '"name":"topic","wholeContent":true'],
  ['dynamic property', '"name":"topic"', '"name":"topic",...other'],
  ['mismatched answer', '"fromAnswer":"topic"', '"fromAnswer":"lang"'],
  ['duplicate condition', '"actions":', '"when":true,"when":false,"actions":'],
  [
    'unsafe expression',
    '"name":"topic"',
    '"name":"topic","pattern":{"source":"(.+)+$"}',
  ],
])('no guessed macro mapping for %s', (_, from, to) => {
  const base = fixture()
  const script = base.preset.extensions.tavern_helper.scripts[0]
  script.content = script.content.replace(from, to)
  expect(fields(base).some((f) => f.label === 'Topic')).toBe(false)
})
