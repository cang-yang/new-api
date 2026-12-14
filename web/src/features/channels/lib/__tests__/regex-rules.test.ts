/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { expect, test } from 'vitest'

import { validAdaptationBundle } from '../adaptation-lifecycle'
import { planRegexImport, reviewRegexCopies } from '../preset-regex-upgrade'
import { channelOwnership } from '../regex-ownership'
import {
  importRegexScripts,
  collectPresetRegexScripts,
  mergeImportedRegexRules,
  mergePresetRegexScripts,
  regexRulesSchema,
} from '../regex-rules'
import {
  importPresetConfiguration,
  parsePresetEditor,
} from '../sillytavern-editor'

const authorRule = {
  placement: [2],
  scriptName: 'test',
  findRegex: '/x/g',
  replaceString: 'xx',
  custom: { keep: true },
}
const authorPreset = (rules: unknown[], bound: unknown[] = []) => ({
  prompts: [{ identifier: 'main', role: 'system', content: 'text' }],
  prompt_order: [{ order: [{ identifier: 'main', enabled: true }] }],
  extensions: {
    regex_scripts: rules,
    SPreset: { RegexBinding: { regexes: bound } },
  },
})
test('a disabled preset override remains disabled when copied, including an anonymous rule', () => {
  const raw = authorPreset([authorRule])
  const [rule] = collectPresetRegexScripts(raw)
  expect.assert(rule.id)
  const plan = planRegexImport('', undefined, {
    preset: raw,
    regex_overrides: { [rule.id]: false },
  })
  const copies = importRegexScripts(plan.scripts, 'origin')
  expect(copies.rules.map((r) => r.disabled)).toEqual([true, true])
  expect(raw.extensions.regex_scripts).toEqual([authorRule])
})
test('a legacy unlinked copy with two possible original rules cannot be reclaimed by the long one', () => {
  const long = { ...authorRule, id: 'a'.repeat(129) }
  const original = {
    source_preset_id: 'p',
    preset: authorPreset([long, { ...authorRule, id: 'short' }]),
  }
  const old = {
    ...importRegexScripts(long, 'p').rules[1],
    source_script_id: undefined,
    disabled: true,
  }
  const current = JSON.stringify({ mode: 'rules', rules: [old] })
  const review = reviewRegexCopies(current, original, original)
  expect(review?.linked).toHaveLength(0)
  expect(review?.separate).toHaveLength(1)
})

test('legacy copies need an explicit decision, and only unique matching rules may recover a lost link', () => {
  const script = { ...authorRule, id: '长'.repeat(50) }
  const config = { preset: authorPreset([script]), source_preset_id: 'p' }
  const old = {
    ...importRegexScripts(script, 'p').rules[1],
    source_script_id: undefined,
    disabled: true,
  }
  const current = JSON.stringify({ mode: 'rules', rules: [old] })
  const review = reviewRegexCopies(current, config, config)
  expect.assert(review)
  expect(review.linked).toHaveLength(1)
  expect(review.linked[0].source_script_id).toBeTruthy()
  const restored = JSON.parse(review.relinkedValue)
  expect(restored.rules[0]).toMatchObject({ id: old.id, disabled: true })
  expect(
    channelOwnership(review.relinkedValue, JSON.stringify(config))?.linked.size
  ).toBe(1)
  const ambiguous = {
    ...config,
    preset: authorPreset([script, { ...script, id: `${script.id}2` }]),
  }
  expect(
    reviewRegexCopies(current, ambiguous, ambiguous)?.separate
  ).toHaveLength(1)
  const altered = JSON.stringify({
    mode: 'rules',
    rules: [{ ...old, replacement: 'local' }],
  })
  expect(reviewRegexCopies(altered, config, config)?.relinkedValue).toBe(
    altered
  )
  expect(
    reviewRegexCopies(current, { ...config, source_preset_id: 'other' }, config)
  ).toBeUndefined()
})
test('a new explicit ID cannot inherit a generated switch or claim a previously anonymous copy', async () => {
  const old = await importPresetConfiguration(
    authorPreset([authorRule]),
    '',
    'old.json'
  )
  const [script] = collectPresetRegexScripts(old.preset)
  expect.assert(script.id)
  const saved = { ...old, regex_overrides: { [script.id]: true } }
  const channel = mergePresetRegexScripts(
    '',
    [script],
    ['receive'],
    String(old.source_preset_id)
  )
  const next = await importPresetConfiguration(
    authorPreset([{ ...authorRule, id: script.id, disabled: true }]),
    JSON.stringify(saved),
    'new.json'
  )
  expect(next.regex_overrides).toEqual({})
  expect(reviewRegexCopies(channel.value, saved, next)?.linked).toHaveLength(0)
})

test.each([undefined, '', null, 0, 123, '正'.repeat(43)])(
  'import, restore and reimport retain the original document and both links for ID %j',
  async (id) => {
    const script = { ...authorRule, ...(id === undefined ? {} : { id }) }
    const raw = authorPreset([script], [{ ...script }])
    const original = JSON.stringify(raw)
    const preset = await importPresetConfiguration(raw, '', 'raw.json')
    const parsed = parsePresetEditor(preset)
    expect.assert(parsed)
    expect(parsed.regexScripts).toHaveLength(1)
    const key = parsed.regexScripts[0].id
    expect(typeof key).toBe('string')
    expect(key.length).toBeGreaterThan(0)
    const saved = { ...preset, regex_overrides: { [key]: false } }
    const source = String(preset.source_preset_id)
    const plan = planRegexImport('', undefined, saved)
    const copied = mergePresetRegexScripts(
      '',
      plan.scripts,
      ['send', 'receive'],
      source
    )
    expect(copied.added).toBe(2)
    const reloaded = await importPresetConfiguration(
      saved,
      JSON.stringify(saved),
      'saved.json'
    )
    expect(JSON.stringify(reloaded.preset)).toBe(original)
    expect(JSON.stringify(raw)).toBe(original)
    expect(parsePresetEditor(reloaded)?.regexScripts[0]).toMatchObject({
      id: key,
      enabled: false,
    })
    expect(
      channelOwnership(copied.value, JSON.stringify(reloaded))?.linked.size
    ).toBe(2)
    expect(
      validAdaptationBundle({
        sillytavern_preset: reloaded,
        response_text_filter: JSON.parse(copied.value),
      })
    ).toBe(true)
    expect(
      mergePresetRegexScripts(
        copied.value,
        plan.scripts,
        ['receive', 'send'],
        source
      ).added
    ).toBe(0)
  }
)
test('anonymous rules keep intentional repeats, coalesce mirrored copies and survive reordering', () => {
  const other = { ...authorRule, replaceString: 'different' }
  const list = collectPresetRegexScripts(
    authorPreset([authorRule, authorRule, other], [other, authorRule])
  )
  const swapped = collectPresetRegexScripts(
    authorPreset([other, authorRule, authorRule])
  )
  expect(list).toHaveLength(3)
  expect(new Set(list.map((r) => r.id)).size).toBe(3)
  expect(swapped.map((r) => r.id)).toEqual([list[2].id, list[0].id, list[1].id])
})
test('a shared long prefix, numeric and textual IDs never claim each other’s overrides or channel copies', () => {
  const prefix = `${'正'.repeat(42)}ab`
  const ids = [prefix, `${prefix}A`, `${prefix}B`, 7, '7']
  const raw = authorPreset(ids.map((id) => ({ ...authorRule, id })))
  const preset = {
    preset: raw,
    source_preset_id: 'prior',
    regex_overrides: { [`${prefix}A`]: false },
  }
  const scripts = collectPresetRegexScripts(raw)
  const copies = importRegexScripts(scripts, 'prior').rules.filter(
    (r) => r.stage === 'receive'
  )
  expect(copies[0].source_script_id).toBe(prefix)
  expect(new Set(copies.map((r) => r.source_script_id)).size).toBe(5)
  expect(
    copies.every(
      (r) =>
        r.source_script_id &&
        new TextEncoder().encode(r.source_script_id).length <= 128
    )
  ).toBe(true)
  expect(parsePresetEditor(preset)?.regexScripts.map((r) => r.enabled)).toEqual(
    [true, false, true, true, true]
  )
  const value = JSON.stringify({ mode: 'rules', rules: copies })
  expect(
    reviewRegexCopies(value, preset, { ...preset, source_preset_id: 'next' })
      ?.linked
  ).toHaveLength(5)
})
test('invalid rule IDs and collisions with generated IDs are never silently linked', () => {
  const [generated] = collectPresetRegexScripts(authorPreset([authorRule]))
  for (const id of [generated.id, {}, true, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() =>
      collectPresetRegexScripts(
        authorPreset([authorRule, { ...authorRule, id }])
      )
    ).toThrow()
  }
})

test('rule text limits match backend UTF-8 byte limits', () => {
  const rule = {
    id: 'rule',
    stage: 'receive',
    action: 'replace',
    pattern: '/x/g',
    replacement: '',
  }
  for (const extra of [
    { id: '字'.repeat(43) },
    { source_script_id: '字'.repeat(43) },
    { name: '字'.repeat(86) },
    { trim_strings: ['字'.repeat(5462)] },
  ]) {
    expect(
      regexRulesSchema.safeParse({
        mode: 'rules',
        rules: [{ ...rule, ...extra }],
      }).success
    ).toBe(false)
  }
  expect(
    regexRulesSchema.safeParse({
      mode: 'rules',
      rules: [
        { ...rule, name: '字'.repeat(85), trim_strings: ['字'.repeat(5461)] },
      ],
    }).success
  ).toBe(true)
})

test('import preserves explicit script ownership in each direction and reimport does not overwrite edits', () => {
  const script = {
    id: 'source-id',
    scriptName: 'Both',
    findRegex: '/^/',
    replaceString: '!',
    placement: [2],
  }
  const imported = importRegexScripts(script)
  expect(imported.rules).toHaveLength(2)
  expect(
    imported.rules.every((rule) => rule.source_script_id === 'source-id')
  ).toBe(true)
  const current = JSON.stringify({
    mode: 'rules',
    enable_send: true,
    rules: [{ ...imported.rules[1], replacement: 'edited', disabled: true }],
  })
  const merged = mergePresetRegexScripts(current, [script], ['receive'])
  expect(merged.added).toBe(0)
  expect(JSON.parse(merged.value).rules[0]).toMatchObject({
    replacement: 'edited',
    disabled: true,
    source_script_id: 'source-id',
  })
})

test('different presets sharing a script ID keep independent imported rules', () => {
  const script = {
    id: 'shared',
    placement: [2],
    markdownOnly: true,
    findRegex: '/x/g',
    replaceString: '',
  }
  const first = mergePresetRegexScripts('', [script], ['receive'], 'preset-a')
  const second = mergePresetRegexScripts(
    first.value,
    [script],
    ['receive'],
    'preset-b'
  )
  expect(second.added).toBe(1)
  expect(
    JSON.parse(second.value).rules.map(
      (rule: { source_preset_id: string }) => rule.source_preset_id
    )
  ).toEqual(['preset-a', 'preset-b'])
  expect(
    mergePresetRegexScripts(second.value, [script], ['receive'], 'preset-b')
      .added
  ).toBe(0)
})

const original = {
  source_preset_id: 'prior',
  preset: {
    extensions: {
      regex_scripts: [
        { id: 'body', placement: [2], findRegex: '/x/g', replaceString: 'xx' },
      ],
    },
  },
}
const replacement = { ...original, source_preset_id: 'next' }
test('reimport preserves the number of identical anonymous rules from that preset and keeps manually disabled copies', () => {
  const script = { placement: [2], findRegex: '/x/g', replaceString: 'xx' }
  const first = mergePresetRegexScripts('', [script, script], ['receive'], 'p')
  expect(first.added).toBe(2)
  const config = JSON.parse(first.value)
  config.rules[0].disabled = true
  const again = mergePresetRegexScripts(
    JSON.stringify(config),
    [script, script],
    ['receive'],
    'p'
  )
  expect(again.added).toBe(0)
  expect(JSON.parse(again.value)).toEqual(config)
  expect(
    mergePresetRegexScripts(again.value, [script], ['receive'], 'other').added
  ).toBe(1)
})
test('preset copy warnings only name newly added unsupported rules and separate unsupported placements', () => {
  const scripts = [
    { id: 'old', scriptName: 'Old', placement: [2], findRegex: '/x/y' },
    {
      id: 'skip',
      scriptName: 'No placement',
      placement: [3],
      findRegex: '/x/g',
    },
    { id: 'send', scriptName: 'Only send', placement: [1], findRegex: '/x/y' },
    { id: 'ok', scriptName: 'Same', placement: [2], findRegex: '/x/g' },
    { id: 'bad', scriptName: 'Same', placement: [2], findRegex: '/x/y' },
  ]
  const old = mergePresetRegexScripts('', scripts.slice(0, 1), ['receive'], 'p')
  const result = mergePresetRegexScripts(old.value, scripts, ['receive'], 'p')
  expect(result.warnings).toEqual(['Same'])
  expect(result.skipped).toEqual(['No placement'])
  expect(result.added).toBe(2)
  expect(
    mergePresetRegexScripts(result.value, scripts, ['receive'], 'p').warnings
  ).toEqual([])
})

const stored = importRegexScripts(
  original.preset.extensions.regex_scripts,
  'prior'
).rules
const settings = {
  mode: 'rules',
  enable_send: false,
  models: ['m'],
  rules: stored,
}

test('reusing a copy updates only its source and only for the matching direction', () => {
  const [send, receive] = stored
  const unrelated = { ...receive, id: 'other', source_preset_id: 'unrelated' }
  const edited = {
    ...send,
    disabled: true,
    replacement: 'custom',
    future: true,
  }
  const local = { ...settings, rules: [unrelated, edited, receive] }
  const script = {
    ...original.preset.extensions.regex_scripts[0],
    promptOnly: true,
  }
  const next = {
    ...replacement,
    preset: { extensions: { regex_scripts: [script] } },
  }
  const review = reviewRegexCopies(JSON.stringify(local), original, next)
  expect.assert(review)
  expect(review.linked).toEqual([edited])
  expect(review.separate).toEqual([receive])
  expect(review.changed.has(edited.id)).toBe(true)
  const migrated = {
    ...local,
    rules: [unrelated, { ...edited, source_preset_id: 'next' }, receive],
  }
  expect(JSON.parse(review.relinkedValue)).toEqual(migrated)
  const again = mergePresetRegexScripts(
    review.relinkedValue,
    [script],
    ['send'],
    'next'
  )
  expect(again.added).toBe(0)
  expect(JSON.parse(again.value)).toEqual(migrated)
  expect(reviewRegexCopies(again.value, next, next)).toBeUndefined()
})

test('an occupied destination, duplicate source or missing provenance cannot claim the new rule', () => {
  const [send, receive] = stored
  const clash = { ...send, id: 'old-2' }
  const destination = { ...receive, id: 'other', source_preset_id: 'next' }
  const current = JSON.stringify({
    ...settings,
    rules: [send, receive, clash, destination],
  })
  const decision = reviewRegexCopies(current, original, replacement)
  expect.assert(decision)
  expect(decision.linked).toEqual([])
  expect(decision.separate).toEqual([send, receive, clash])
  expect(decision.relinkedValue).toBe(current)
  const legacy = JSON.stringify({
    ...settings,
    rules: [{ ...send, source_preset_id: undefined }],
  })
  const result = reviewRegexCopies(
    legacy,
    { preset: original.preset },
    replacement
  )
  expect.assert(result)
  expect(result.linked).toEqual([])
  expect(result.relinkedValue).toBe(legacy)
  expect(reviewRegexCopies(current, undefined, replacement)).toBeUndefined()
})

test('an unresolved SPreset conflict cannot silently rebind a copy but an explicit choice can', () => {
  const value = JSON.stringify(settings)
  const alt = {
    ...original.preset.extensions.regex_scripts[0],
    replaceString: 'updated',
  }
  const next = {
    ...replacement,
    preset: {
      extensions: {
        ...original.preset.extensions,
        SPreset: { RegexBinding: { regexes: [alt] } },
      },
    },
  }
  expect(reviewRegexCopies(value, original, next)?.linked).toEqual([])
  expect(planRegexImport(value, original, next)).toMatchObject({
    compare: true,
    scripts: [],
  })
  expect(planRegexImport('', undefined, next)).toMatchObject({
    compare: false,
    scripts: [],
  })
  expect(
    planRegexImport('', undefined, { ...next, enable_send_regex: true })
  ).toMatchObject({ compare: true, scripts: [] })
  expect(
    planRegexImport(value, original, {
      ...next,
      regex_conflict_source: 'spreset',
    })
  ).toMatchObject({ compare: false, source: 'spreset', scripts: [alt] })
  const chosen = reviewRegexCopies(value, original, {
    ...next,
    regex_conflict_source: 'spreset',
  })
  expect.assert(chosen)
  expect(chosen.linked).toEqual(stored)
  expect(chosen.changed.size).toBe(2)
  expect(
    JSON.parse(chosen.relinkedValue).rules.map(
      (r: { replacement: string }) => r.replacement
    )
  ).toEqual(['xx', 'xx'])
})

test('reimporting a legacy identical rule neither duplicates nor guesses its ownership', () => {
  const old = {
    id: 'legacy',
    stage: 'receive',
    action: 'replace',
    pattern: '/x/g',
    replacement: '',
    disabled: true,
  }
  const merged = mergePresetRegexScripts(
    JSON.stringify({ mode: 'rules', rules: [old] }),
    [
      {
        id: 'source',
        placement: [2],
        markdownOnly: true,
        findRegex: '/x/g',
        replaceString: '',
      },
    ]
  )
  expect(merged.added).toBe(0)
  expect(JSON.parse(merged.value).rules).toEqual([old])
})

test('preset regex merge keeps existing rules and selects receive and send independently', () => {
  const scripts = [
    {
      scriptName: 'Both',
      findRegex: '/x/g',
      replaceString: '<div>reply</div>',
      placement: [2],
    },
  ]
  const existing = JSON.stringify({
    mode: 'rules',
    enable_send: false,
    custom_option: 'keep',
    rules: [
      {
        id: 'old',
        stage: 'receive',
        action: 'replace',
        pattern: '/old/g',
        replacement: '',
      },
    ],
  })
  const receive = mergePresetRegexScripts(existing, scripts, ['receive'])
  const receiveConfig = JSON.parse(receive.value)
  expect(receive.added).toBe(1)
  expect(
    receiveConfig.rules.map((rule: { stage: string }) => rule.stage)
  ).toEqual(['receive', 'receive'])
  expect(receiveConfig.custom_option).toBe('keep')
  expect(
    mergePresetRegexScripts(receive.value, scripts, ['receive']).added
  ).toBe(0)
  const send = mergePresetRegexScripts(receive.value, scripts, ['send'])
  expect(send.added).toBe(1)
  expect(JSON.parse(send.value)).toMatchObject({ enable_send: true })
  expect(
    JSON.parse(send.value).rules.map((rule: { stage: string }) => rule.stage)
  ).toEqual(['receive', 'receive', 'send'])
  expect(() =>
    mergePresetRegexScripts('{"mode":"advanced"}', scripts, ['receive'])
  ).toThrow()
})

test('importing send rules preserves legacy disabled sending for existing rules', () => {
  const existing = JSON.stringify({
    mode: 'rules',
    enable_send: false,
    rules: [
      {
        id: 'old-send',
        stage: 'send',
        action: 'replace',
        pattern: 'old',
        replacement: '',
      },
    ],
  })
  const merged = mergePresetRegexScripts(
    existing,
    [{ findRegex: 'new', placement: [1], promptOnly: true }],
    ['send']
  )
  expect(JSON.parse(merged.value)).toMatchObject({
    enable_send: true,
    rules: [
      { id: 'old-send', disabled: true },
      { pattern: 'new', stage: 'send', disabled: false },
    ],
  })
})

test.each(['/x/v', '/x/y', '/x/gg'])(
  'unsupported or duplicate flags %s import disabled with warning',
  (pattern) => {
    const result = importRegexScripts({
      scriptName: 'Unsupported',
      findRegex: pattern,
      placement: [2],
      markdownOnly: true,
    })
    expect(result.warnings).toEqual(['Unsupported'])
    expect(result.rules).toMatchObject([{ disabled: true, pattern }])
    expect(
      regexRulesSchema.safeParse({ mode: 'rules', rules: result.rules }).success
    ).toBe(true)
  }
)

test('disabled empty pattern is preserved while oversized rules and payload fields are rejected', () => {
  const rule = {
    id: 'a',
    stage: 'receive',
    action: 'replace',
    pattern: '',
    replacement: '',
    disabled: true,
  }
  expect(
    regexRulesSchema.safeParse({ mode: 'rules', rules: [rule] }).success
  ).toBe(true)
  expect(
    regexRulesSchema.safeParse({
      mode: 'rules',
      rules: [{ ...rule, disabled: false }],
    }).success
  ).toBe(false)
  expect(
    regexRulesSchema.safeParse({
      mode: 'rules',
      rules: [{ ...rule, pattern: '体'.repeat(5462) }],
    }).success
  ).toBe(false)
  expect(
    regexRulesSchema.safeParse({
      mode: 'rules',
      rules: Array.from({ length: 101 }, (_, i) => ({
        ...rule,
        id: String(i),
      })),
    }).success
  ).toBe(false)
  expect(
    regexRulesSchema.safeParse({
      mode: 'rules',
      rules: [{ ...rule, replacement: 'x'.repeat(524289) }],
    }).success
  ).toBe(false)
})

test('standalone import maps prompt and display flags to independent directions without enabling sending', () => {
  const imported = importRegexScripts([
    {
      scriptName: 'Prompt',
      findRegex: '/x/g',
      replaceString: '',
      placement: [1, 2],
      promptOnly: true,
    },
    {
      scriptName: 'Display',
      findRegex: '/x/g',
      replaceString: '$1',
      placement: [2],
      markdownOnly: true,
    },
    {
      scriptName: 'Both',
      findRegex: 'x',
      placement: [2],
      promptOnly: true,
      markdownOnly: true,
    },
  ])
  expect(
    imported.rules.map((rule) => ({
      stage: rule.stage,
      roles: rule.roles,
      replacement: rule.replacement,
    }))
  ).toEqual([
    { stage: 'send', roles: ['user', 'assistant'], replacement: '' },
    { stage: 'receive', roles: undefined, replacement: '$1' },
    { stage: 'send', roles: ['assistant'], replacement: '' },
    { stage: 'receive', roles: undefined, replacement: '' },
  ])
  expect(imported.warnings).toEqual([])
})
test('unsupported world placement and trim behavior retain originals and disable converted rules', () => {
  const script = {
    scriptName: 'World',
    findRegex: 'x',
    placement: [2, 5],
    trimStrings: ['x'],
  }
  const imported = importRegexScripts(script)
  expect(imported.originals).toEqual([script])
  expect(imported.warnings).toEqual(['World'])
  expect(imported.rules.every((rule) => rule.disabled)).toBe(true)
})

test('plain capture trims and case-insensitive match macro import without losing behavior', () => {
  const imported = importRegexScripts({
    findRegex: '/(hello)/g',
    replaceString: '{{MATCH}} $1',
    placement: [2],
    markdownOnly: true,
    trimStrings: ['hello'],
  })
  expect(imported.warnings).toEqual([])
  expect(imported.rules).toMatchObject([
    {
      stage: 'receive',
      disabled: true,
      trim_strings: ['hello'],
      replacement: '{{MATCH}} $1',
    },
  ])
})

test('preset rule layouts are merged by ID and conflicting copies are rejected', () => {
  const rule = {
    id: 'shared',
    scriptName: 'Shared',
    findRegex: '/x/g',
    placement: [2],
  }
  expect(
    collectPresetRegexScripts({
      extensions: {
        regex_scripts: [rule],
        SPreset: {
          RegexBinding: {
            regexes: [
              {
                placement: [2],
                findRegex: '/x/g',
                scriptName: 'Shared',
                id: 'shared',
              },
              { ...rule, id: 'second' },
            ],
          },
        },
      },
    })
  ).toHaveLength(2)
  expect(() =>
    collectPresetRegexScripts({
      extensions: {
        regex_scripts: [rule],
        SPreset: {
          RegexBinding: { regexes: [{ ...rule, findRegex: '/y/g' }] },
        },
      },
    })
  ).toThrow('conflicting copies')
})
test('legacy import matching preserves different extraction behavior', () => {
  const current = {
    id: 'manual',
    stage: 'receive' as const,
    action: 'extract' as const,
    pattern: '/(body)/',
    replacement: '$1',
    missing_match: 'empty' as const,
    trim_capture: true,
  }
  const incoming = {
    ...current,
    id: 'imported',
    missing_match: 'passthrough' as const,
    trim_capture: false,
  }
  expect(mergeImportedRegexRules([current], [incoming])).toEqual([
    current,
    incoming,
  ])
})

test('rule validation accepts empty replacement but rejects invalid direction, duplicate IDs and reversed depth', () => {
  const rule = {
    id: 'a',
    stage: 'receive',
    action: 'replace',
    pattern: 'secret',
    replacement: '',
  }
  expect(
    regexRulesSchema.safeParse({ mode: 'rules', rules: [rule] }).success
  ).toBe(true)
  expect(
    regexRulesSchema.safeParse({
      mode: 'rules',
      rules: [{ ...rule, stage: 'display' }],
    }).success
  ).toBe(false)
  expect(
    regexRulesSchema.safeParse({ mode: 'rules', rules: [rule, rule] }).success
  ).toBe(false)
  expect(
    regexRulesSchema.safeParse({
      mode: 'rules',
      rules: [{ ...rule, min_depth: 5, max_depth: 2 }],
    }).success
  ).toBe(false)
})
