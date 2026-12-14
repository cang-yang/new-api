import type { TFunction } from 'i18next'

import { resolveCategoryPanel, type CategoryNotice } from './preset-categories'
import { panelBindings, type PanelGroup } from './preset-panel'
import {
  enabledHelpers,
  helperGroups,
  presetRecord as record,
} from './preset-script-preparation'
import {
  variableId,
  variableGroups,
  variableLabel,
} from './preset-variable-path'
import { parsePresetEditor, type EditablePreset } from './sillytavern-editor'

export { variableId }

type Config = Record<string, unknown>
export function registryAvailable(config: Config) {
  const ext = record(record(config.preset).extensions)
  const hook = record(record(ext.SPreset).FinalRequestProcessing)
  return (
    config.script_runtime === 'spreset-v1' &&
    hook.enabled === true &&
    typeof hook.script === 'string' &&
    ['catgod_oracle', 'init_world', 'oracleState'].every((key) =>
      String(hook.script).includes(key)
    )
  )
}

export function variableScopes(config: Config) {
  const companions = record(config.companion_scripts)
  const tavern = config.script_runtime === 'tavern-v1'
  const helper = record(record(record(config.preset).extensions).tavern_helper)
  const copies = new Map<Config, number>()
  for (const [id, entries] of helperGroups(config)) {
    if (!id || entries.length > 1) {
      entries.forEach(({ script }, index) => copies.set(script, index + 1))
    }
  }
  const scripts = enabledHelpers(config).filter(
    (item) =>
      tavern ||
      (config.script_runtime === 'spreset-v1' &&
        Object.hasOwn(companions, String(item.id)))
  )
  return [undefined, ...scripts]
    .flatMap((script) => {
      // Only a display label within this open editor, never a migration key.
      const copy = script && copies.get(script)
      const root = record(script ? script.data : helper.variables)
      return variableGroups(root)
        .filter((group) => group.keys.length)
        .map((group) => ({
          ...group,
          script,
          copy,
          root,
          identity: JSON.stringify([
            script?.id ?? null,
            copy ?? null,
            ...group.path,
          ]),
        }))
    })
    .map((scope, index) => ({ ...scope, index }))
}

export type PendingNumbers = ReadonlySet<string>
export type EditNumber = (id: string, invalid: boolean) => void

// Compare only editable values of the same type and owner. Keep all other
// helper changes visible as script changes, including new or removed fields.
export function variableChanges(before: Config, after: Config, t: TFunction) {
  const old = new Map(variableScopes(before).map((s) => [s.identity, s.data]))
  const substitutions = new Map<unknown, Config>()
  const changes: { label: string; kind: string; key: string }[] = []
  for (const scope of variableScopes(after)) {
    const script = scope.script
    const original = old.get(scope.identity)
    if (!original) continue
    const name = script
      ? [script.name, script.id, scope.copy && `#${scope.copy}`]
          .filter(Boolean)
          .join(' · ')
      : t('Preset variables')
    for (const key of scope.keys) {
      if (
        !Object.hasOwn(original, key) ||
        typeof original[key] !== typeof scope.data[key] ||
        original[key] === scope.data[key]
      ) {
        continue
      }
      let restored = substitutions.get(scope.data)
      if (!restored) {
        restored = { ...scope.data }
        substitutions.set(scope.data, restored)
      }
      restored[key] = original[key]
      changes.push({
        kind: 'Variables',
        label: `${name} · ${variableLabel(scope.path, key)}`,
        key: variableId(script, key, scope.path, scope.copy),
      })
    }
  }
  return { changes, substitutions }
}

export function runtimeResults(config: Config, term: string, t: TFunction) {
  const matches = (name: string) => name.toLowerCase().includes(term)
  const fields = registryAvailable(config)
    ? [
        {
          key: 'mode',
          name: t('Interaction mode'),
          values: [
            ['chat', t('Chat')],
            ['theater', t('Theater')],
          ],
        },
        {
          key: 'deepThink',
          name: t('Deep thinking'),
          values: [
            ['true', t('Enabled')],
            ['false', t('Disabled')],
          ],
        },
      ].filter((field) => matches(field.name) || matches(field.key))
    : []
  const scopes = variableScopes(config).flatMap((scope) => {
    const script = scope.script
    const owner = script
      ? String(script.name || script.id)
      : t('Preset variables')
    const name = [
      scope.copy ? `${owner} #${scope.copy}` : owner,
      ...scope.path,
    ].join(' › ')
    const all =
      matches(name) ||
      matches(t('Variables')) ||
      (script && typeof script.id === 'string' && matches(script.id))
    const keys = all
      ? scope.keys
      : scope.keys.filter((key) => matches(variableLabel(scope.path, key)))
    return keys.length ? [{ ...scope, name, keys }] : []
  })
  if (!scopes.length && !fields.length) return null
  return { fields, scopes, searching: Boolean(term) }
}

export type Editor = NonNullable<ReturnType<typeof parsePresetEditor>>
export type ControlGroup = {
  name: string
  category?: string
  notice?: CategoryNotice
  selector?: 'entries' | 'mode'
  titleKey?: 'Quick options' | 'Writing filters'
  radio: boolean
  fromPanel?: boolean
  customIndex?: number
  items: {
    id: string
    label: string
    enabled: boolean
    editOnly?: boolean
    browserOnly?: boolean
    entryName?: string
  }[]
}

// Only a declaration at the start of a prompt is authoritative. Tutorials,
// script strings and examples containing the syntax are not menu entries.
const declaration =
  /^\s*<<<\|\s*catgodml\s*\|\s*(menu|radio):([^:\r\n]{1,100}):([^\r\n]{1,240}?)>>>[ \t]*(?:\r?\n|$)/i

// An exact match is evidence of text, not of its source or model compliance.
// Only inspect messages/tools, never the preset configuration or audit data.
export function findEntryText(request: unknown, content: string): string[] {
  const needle = content.replace(declaration, '').trim()
  if (!needle) return []
  const escaped = JSON.stringify(needle).slice(1, -1)
  const locations: string[] = []
  function visit(value: unknown, path: string, depth: number) {
    if (locations.length >= 10 || depth > 16) return
    if (
      typeof value === 'string' &&
      (value.includes(needle) || value.includes(escaped))
    ) {
      locations.push(path)
    } else if (value && typeof value === 'object') {
      for (const [key, part] of Object.entries(value)) {
        visit(
          part,
          `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`,
          depth + 1
        )
      }
    }
  }
  visit(record(request).messages, '/messages', 0)
  visit(record(request).tools, '/tools', 0)
  return locations
}

export function presetControls(config: Config) {
  return record(config.controls)
}

export function setControls(config: Config, change: Config): Config {
  return { ...config, controls: { ...presetControls(config), ...change } }
}

export function reservedPanelIds(editor: Editor) {
  const reserved = new Set([
    'SPresetSettings',
    'chatHistory',
    'dialogueExamples',
  ])
  const seen = new Set<string>()
  for (const prompt of (editor.config.preset as EditablePreset).prompts) {
    if (
      seen.has(prompt.identifier) ||
      (prompt.id != null && prompt.id !== prompt.identifier)
    ) {
      reserved.add(prompt.identifier)
    }
    if (typeof prompt.id === 'string' && prompt.id !== prompt.identifier) {
      reserved.add(prompt.id)
    }
    seen.add(prompt.identifier)
  }
  seen.clear()
  for (const entry of editor.entries) {
    if (
      entry.marker ||
      seen.has(entry.identifier) ||
      typeof entry.name !== 'string' ||
      !entry.name.trim()
    ) {
      reserved.add(entry.identifier)
    }
    seen.add(entry.identifier)
  }
  return reserved
}

export function controlGroups(editor: Editor): ControlGroup[] {
  const groups = new Map<string, ControlGroup>()
  const claimed = new Set<string>()
  for (const entry of editor.entries) {
    if (entry.marker || typeof entry.content !== 'string') continue
    const match = declaration.exec(entry.content)
    if (!match || !match[2].trim() || !match[3].trim()) continue
    const name = match[2].trim()
    const radio = match[1].toLowerCase() === 'radio'
    const key = `${radio}:${name}`
    const group: ControlGroup = groups.get(key) ?? { name, radio, items: [] }
    group.items.push({
      id: entry.identifier,
      label: match[3].trim(),
      enabled: entry.enabled,
    })
    groups.set(key, group)
    claimed.add(entry.identifier)
  }
  const custom = presetControls(editor.config).groups
  if (Array.isArray(custom)) {
    const entries = new Map(editor.entries.map((e) => [e.identifier, e]))
    for (const [index, raw] of custom.slice(0, 500).entries()) {
      const g = record(raw)
      if (
        !Array.isArray(g.ids) ||
        typeof g.name !== 'string' ||
        !g.name.trim()
      ) {
        continue
      }
      const group: ControlGroup = {
        name: g.name,
        radio: g.radio === true,
        customIndex: index,
        items: [],
      }
      for (const id of g.ids) {
        const entry = entries.get(id)
        if (!entry || entry.marker || claimed.has(id)) continue
        group.items.push({ id, label: entry.name, enabled: entry.enabled })
        claimed.add(id)
      }
      groups.set(`custom:${index}`, group)
    }
  }
  // Explicit author declarations and manual groups take priority over
  // shortcuts inferred from a panel. A duplicate ID is never guessed.
  const scripts = enabledHelpers(editor.config)
  const mapped = scripts.flatMap((script) => {
    const bindings = panelBindings(script)
    const named = bindings.categories.flatMap((panel) =>
      resolveCategoryPanel(
        panel,
        editor.config.preset as EditablePreset,
        editor.entries
      )
    )
    return [...bindings.items, ...named].map((group: PanelGroup) => ({
      group,
      script,
    }))
  })
  const targets = new Map<string, number>()
  const entries = new Map(editor.entries.map((e) => [e.identifier, e]))
  for (const id of reservedPanelIds(editor)) claimed.add(id)
  for (const { group } of mapped) {
    for (const { id } of group.items) {
      targets.set(id, (targets.get(id) ?? 0) + 1)
    }
  }
  for (const [index, { group, script }] of mapped.entries()) {
    let name = group.name || String(script.name || script.id || '').trim()
    if (!name) continue
    const links = group.items.flatMap(
      ({ id, label, editOnly, browserOnly }) => {
        const entry = entries.get(id)
        if (!entry || claimed.has(id) || targets.get(id) !== 1) return []
        return [
          {
            id,
            label: label || entry.name,
            enabled: entry.enabled,
            ...(editOnly ? { editOnly: true } : {}),
            ...(browserOnly ? { browserOnly: true } : {}),
            ...(group.titleKey || group.selector
              ? { entryName: entry.name }
              : {}),
          },
        ]
      }
    )
    if (
      (!links.length &&
        !(group.category && group.notice && group.items.length === 0)) ||
      (group.radio && links.length !== group.items.length)
    ) {
      continue
    }
    if (links.length && group.items.every((i) => !i.label)) {
      const prefix = links[0].label.match(/^(.+?)[｜|]/)?.[0]
      if (
        prefix &&
        links.every(
          (i) =>
            i.label.startsWith(prefix) && i.label.slice(prefix.length).trim()
        )
      ) {
        name = prefix.slice(0, -1).trim() || name
        for (const item of links) {
          item.label = item.label.slice(prefix.length).trim()
        }
      }
    }
    if (new Set(links.map((i) => i.label)).size !== links.length) continue
    groups.set(`panel:${index}`, {
      name,
      ...(group.category
        ? { category: group.category, notice: group.notice }
        : {}),
      ...(group.titleKey ? { titleKey: group.titleKey } : {}),
      ...(group.selector ? { selector: group.selector } : {}),
      radio: group.radio,
      fromPanel: true,
      items: links,
    })
  }
  return [...groups.values()]
}

export type LinkedControl = {
  name: string
  label: string
  targets: { id: string; name: string; enabled: boolean }[]
}

// An action is not a radio group. It can set several independent groups in
// one transaction. Only accept the full mapping, never a surviving subset.
export function linkedControls(
  editor: Editor,
  groups: ControlGroup[]
): LinkedControl[] {
  const entries = new Map(editor.entries.map((e) => [e.identifier, e]))
  const reserved = reservedPanelIds(editor)
  for (const group of groups) {
    if (!group.fromPanel) for (const { id } of group.items) reserved.add(id)
  }
  const candidates: LinkedControl[] = []
  const owners = new Map<string, object>()
  const scripts = enabledHelpers(editor.config)
  for (const script of scripts) {
    const { items, linked } = panelBindings(script)
    for (const id of [
      ...items.flatMap((g) => g.items.map((i) => i.id)),
      ...linked.flatMap((l) => [...l.states.keys()]),
    ]) {
      if (owners.has(id) && owners.get(id) !== script) reserved.add(id)
      owners.set(id, script)
    }
  }
  const counts = new Map<string, number>()
  for (const script of scripts) {
    for (const action of panelBindings(script).linked) {
      const targets: LinkedControl['targets'] = []
      for (const [id, enabled] of action.states) {
        const entry = entries.get(id)
        if (!entry || reserved.has(id)) {
          break
        }
        targets.push({ id, name: entry.name, enabled })
      }
      if (targets.length !== action.states.size) continue
      if (
        groups.some((g) => {
          if (!g.radio) return false
          const affected = g.items.filter((i) => action.states.has(i.id))
          return (
            affected.length > 0 &&
            (affected.length !== g.items.length ||
              affected.filter((i) => action.states.get(i.id)).length > 1)
          )
        })
      ) {
        continue
      }
      const selected = targets.filter((t) => t.enabled)
      const name = action.name || String(script.name || script.id || '')
      const shortNames = targets.map((item) =>
        item.name.replace(/^[^|｜]+[|｜]/, '').trim()
      )
      const unique =
        shortNames.every(Boolean) &&
        new Set(shortNames).size === shortNames.length
      const label =
        action.label ||
        selected
          .map((item) =>
            unique ? shortNames[targets.indexOf(item)] : item.name
          )
          .join(' + ')
      if (!label || !name) continue
      const key = JSON.stringify([name, label])
      counts.set(key, (counts.get(key) ?? 0) + 1)
      candidates.push({ name, label, targets })
    }
  }
  return candidates.filter(
    (item) => counts.get(JSON.stringify([item.name, item.label])) === 1
  )
}

export function applyLinkedControl(
  editor: Editor,
  action: LinkedControl
): Config {
  const current = new Map(editor.entries.map((e) => [e.identifier, e.enabled]))
  const overrides = new Map(
    Object.entries(record(editor.config.entry_overrides))
  )
  let changed = false
  for (const item of action.targets) {
    if (!current.has(item.id)) return editor.config
    if (current.get(item.id) !== item.enabled) {
      overrides.set(item.id, item.enabled)
      changed = true
    }
  }
  return changed
    ? { ...editor.config, entry_overrides: Object.fromEntries(overrides) }
    : editor.config
}

export function toggleEntries(
  config: Config,
  ids: string[],
  enabled: boolean
): Config {
  const editor = parsePresetEditor(config)
  if (!editor) return config
  const selected = new Set(ids)
  const overrides = new Map(Object.entries(record(config.entry_overrides)))
  if (enabled) {
    for (const group of controlGroups(editor)) {
      if (!group.radio) continue
      const targets = group.items.filter((i) => selected.has(i.id))
      if (targets.length === 1) {
        for (const item of group.items) {
          if (item.enabled && !selected.has(item.id)) {
            overrides.set(item.id, false)
          }
        }
        if (targets[0].enabled) selected.delete(targets[0].id)
      }
      // A bulk action must never pick an arbitrary winner.
      if (targets.length > 1) {
        for (const target of targets) selected.delete(target.id)
      }
    }
  }
  for (const entry of editor.entries) {
    if (selected.has(entry.identifier)) overrides.set(entry.identifier, enabled)
  }
  return { ...config, entry_overrides: Object.fromEntries(overrides) }
}

// A menu decision includes the inactive siblings. Otherwise a later author
// default can silently undo "Off" or activate a second choice on reimport.
export function selectPanelOption(
  config: Config,
  group: ControlGroup,
  id: string
) {
  if (
    !group.selector ||
    !group.radio ||
    (id && !group.items.some((item) => item.id === id && !item.browserOnly))
  ) {
    return config
  }
  const overrides = new Map(Object.entries(record(config.entry_overrides)))
  for (const item of group.items) overrides.set(item.id, item.id === id)
  return { ...config, entry_overrides: Object.fromEntries(overrides) }
}

export function restoreGroupOverrides(
  config: Config,
  baseline: Config | undefined,
  items: ControlGroup['items']
) {
  const before = record(baseline?.entry_overrides)
  const restored = new Map(Object.entries(record(config.entry_overrides)))
  for (const { id } of items) {
    if (Object.hasOwn(before, id)) restored.set(id, before[id])
    else restored.delete(id)
  }
  const next = { ...config }
  if (restored.size || baseline?.entry_overrides) {
    next.entry_overrides = Object.fromEntries(restored)
  } else delete next.entry_overrides
  return next
}

export function insertEntry(
  config: Config,
  id: string,
  name: string,
  source?: string
): Config {
  const preset = config.preset as EditablePreset
  const active =
    preset.prompt_order.find((g) => g.character_id === 100001) ??
    preset.prompt_order[0]
  const from = preset.prompts.find((p) => p.identifier === source)
  if (
    !id ||
    preset.prompts.length >= 500 ||
    from?.marker ||
    preset.prompts.some((p) => p.identifier === id)
  ) {
    return config
  }
  const prompt = {
    ...from,
    identifier: id,
    name,
    content:
      typeof from?.content === 'string'
        ? from.content.replace(declaration, '')
        : '',
    role: from?.role || 'system',
    enabled: false,
  }
  const order = [...(active?.order ?? [])]
  let at = order.findIndex((p) => p.identifier === (source ?? 'chatHistory'))
  if (at < 0) at = order.length
  else if (source) at++
  order.splice(at, 0, { identifier: id, enabled: false })
  return {
    ...config,
    preset: {
      ...preset,
      prompts: [...preset.prompts, prompt],
      prompt_order: active
        ? preset.prompt_order.map((g) => (g === active ? { ...g, order } : g))
        : [{ character_id: 100001, order }],
    },
  }
}

export function canRemoveEntry(config: Config, id: string) {
  const preset = config.preset as EditablePreset
  const prompt = preset.prompts.find((p) => p.identifier === id)
  const script = record(preset.extensions?.SPreset)
  return (
    preset.prompts.length > 1 &&
    !!prompt &&
    !prompt.marker &&
    !prompt.system_prompt &&
    ![
      'chatHistory',
      'dialogueExamples',
      'SPresetSettings',
      'main',
      'nsfw',
      'jailbreak',
      'enhanceDefinitions',
    ].includes(id) &&
    ![script.ToolBindings, script.MessageInjections].some((map) =>
      Object.hasOwn(record(map), id)
    ) &&
    !preset.prompt_order.some(
      (g) =>
        g !==
          (preset.prompt_order.find((x) => x.character_id === 100001) ??
            preset.prompt_order[0]) && g.order.some((i) => i.identifier === id)
    )
  )
}

export function removeEntry(config: Config, id: string): Config {
  if (!canRemoveEntry(config, id)) return config
  const preset = config.preset as EditablePreset
  const overrides = { ...record(config.entry_overrides) }
  delete overrides[id]
  const next = {
    ...config,
    entry_overrides: overrides,
    preset: {
      ...preset,
      prompts: preset.prompts.filter((p) => p.identifier !== id),
      prompt_order: preset.prompt_order.map((g) => ({
        ...g,
        order: g.order.filter((i) => i.identifier !== id),
      })),
    },
  }
  const groups = presetControls(config).groups
  if (!Array.isArray(groups)) return next
  return setControls(next, {
    groups: groups.map((g) =>
      Array.isArray(g?.ids)
        ? { ...g, ids: g.ids.filter((v: unknown) => v !== id) }
        : g
    ),
  })
}
