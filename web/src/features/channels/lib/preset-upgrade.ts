import {
  canRemoveEntry,
  controlGroups,
  insertEntry,
  presetControls,
  removeEntry,
  reservedPanelIds,
  setControls,
  type Editor,
} from './preset-controls'
import { prepareLargePanels } from './preset-panel-preparation'
import { runtimeChanges } from './preset-runtime-upgrade'
import {
  helperDigest,
  helperGroups,
  presetRecord as record,
} from './preset-script-preparation'
import {
  mergeTextValues,
  textControls,
  type LocatedTextControl,
} from './preset-text-controls'
import { planVariables, mergeVariables } from './preset-variable-upgrade'
import { parsePresetEditor, type EditablePreset } from './sillytavern-editor'

type Config = Editor['config']
type RadioMerge = {
  key: string
  name: string
  ids: string[]
  current?: string
  incoming?: string
  invalidDefault?: 'multiple' | 'browser'
}
type ClearedGroup = { name: string; ids: string[] }

// A selected entry or an explicit group clear is a decision about the
// whole menu. A lone disabled switch isn't. Never infer identity from a
// display label, the order of the options, or an unconfirmed ID transfer.
function inheritRadioChoices(
  old: Editor,
  candidate: Config,
  excluded: Set<string>
) {
  const merges: RadioMerge[] = []
  const cleared: ClearedGroup[] = []
  const prior = record(old.config.entry_overrides)
  if (!Object.keys(prior).length) return { candidate, merges, cleared }
  const next = parsePresetEditor(candidate)
  if (!next) return { candidate, merges, cleared }
  const overrides = new Map(Object.entries(record(candidate.entry_overrides)))
  const oldDefaults = new Map(
    old.entries.map((e) => [e.identifier, e.originalEnabled])
  )
  const invalid = new Set([
    ...reservedPanelIds(old),
    ...reservedPanelIds(next),
    ...excluded,
  ])
  const original = new Map(
    next.entries.map((entry) => [entry.identifier, entry.originalEnabled])
  )
  const newGroups = controlGroups(next).filter((g) => g.radio)
  const byId = new Map(
    newGroups.flatMap((group) =>
      group.items.map((item) => [item.id, group] as const)
    )
  )
  for (const previous of controlGroups(old)) {
    if (!previous.radio || previous.items.length < 2) continue
    const selected = previous.items.filter((item) => item.enabled)
    if (selected.length > 1 || selected[0]?.browserOnly) continue
    if (selected.length) {
      if (prior[selected[0].id] !== true) continue
    } else if (!previous.items.every((item) => prior[item.id] === false)) {
      continue
    } else {
      cleared.push({
        name: previous.name,
        ids: previous.items.map((item) => item.id),
      })
    }
    const group = byId.get(previous.items[0].id)
    if (
      !group ||
      group.selector !== previous.selector ||
      !!group.fromPanel !== !!previous.fromPanel ||
      (group.customIndex === undefined) !==
        (previous.customIndex === undefined) ||
      !previous.items.every((item) => byId.get(item.id) === group)
    ) {
      continue
    }
    const members = new Set(previous.items.map((item) => item.id))
    if (
      group.items.some(
        (item) =>
          invalid.has(item.id) ||
          (!members.has(item.id) &&
            (oldDefaults.has(item.id) || overrides.has(item.id)))
      )
    ) {
      continue
    }
    const local = group.items.find((item) => item.id === selected[0]?.id)
    if (local?.browserOnly) continue
    const differs = group.items.some(
      (item) => item.enabled !== (item === local)
    )
    const changedDefault = group.items.some(
      ({ id }) => !!oldDefaults.get(id) !== !!original.get(id)
    )
    if (!differs && !changedDefault && members.size === group.items.length) {
      continue
    }
    for (const item of group.items) overrides.set(item.id, item === local)
    if (!differs && !changedDefault) continue
    const defaults = group.items.filter((item) => original.get(item.id))
    if (defaults.length <= 1 && defaults[0] === local) continue
    let invalidDefault: RadioMerge['invalidDefault']
    if (defaults.length > 1) invalidDefault = 'multiple'
    else if (defaults[0]?.browserOnly) invalidDefault = 'browser'
    merges.push({
      key: previous.items[0].id,
      name: group.name,
      ids: group.items.map((item) => item.id),
      current: local?.label,
      incoming: defaults.map((item) => item.label).join(' · '),
      invalidDefault,
    })
  }
  return {
    candidate: { ...candidate, entry_overrides: Object.fromEntries(overrides) },
    merges,
    cleared,
  }
}
const fields = [
  'name',
  'role',
  'content',
  'injection_position',
  'injection_depth',
  'injection_order',
] as const
const parameters = [
  'temperature',
  'frequency_penalty',
  'presence_penalty',
  'top_p',
  'seed',
]

function activeOrder(preset: EditablePreset) {
  return (
    preset.prompt_order.find((group) => group.character_id === 100001) ??
    preset.prompt_order[0]
  )
}

// A changed ID is a suggestion, not permission to migrate switches. Only
// exact, unique nonempty prompt definitions are eligible, never script data.
function uniqueDefinitions(editor: Editor) {
  const result = new Map<string, string>()
  const raw = (editor.config.preset as EditablePreset).prompts
  for (const prompt of raw) {
    if (
      prompt.marker ||
      prompt.identifier === 'SPresetSettings' ||
      typeof prompt.content !== 'string' ||
      !prompt.content.trim()
    ) {
      continue
    }
    const signature = JSON.stringify(
      Object.keys(prompt)
        .filter((k) => k !== 'identifier')
        .sort()
        .map((k) => [k, prompt[k]])
    )
    result.set(signature, result.has(signature) ? '' : prompt.identifier)
  }
  return result
}

// Only remember digests of the editable fields. Never store a second copy
// of a user's prompts or treat the digests as script approval.
async function signatures(editor: Editor) {
  return Object.fromEntries(
    await Promise.all(
      editor.entries.map(
        async (entry) =>
          [
            entry.identifier,
            await helperDigest(JSON.stringify(fields.map((key) => entry[key]))),
          ] as const
      )
    )
  )
}

type TextMerge = {
  id: string
  name: string
  template: string
  slots: LocatedTextControl[]
  edits: {
    key: string
    label: string
    local: string
    before: string
    after: string
    conflict: boolean
  }[]
}

async function textBaselines(editor: Editor, source: Config) {
  const controls = textControls(editor)
  const rows = new Map<
    string,
    {
      slots: LocatedTextControl[]
      baseline: { template: string; values: string[] }
    }
  >()
  for (const entry of editor.entries) {
    const id = entry.identifier
    const slots = controls.filter((field) => field.id === id)
    if (
      !slots.length ||
      !slots.every((field): field is LocatedTextControl => !!field.span)
    ) {
      continue
    }
    slots.sort((a, b) => a.span.start - b.span.start)
    let cursor = 0
    const parts = slots.map(({ key, target, span }) => {
      const literal = entry.content.slice(cursor, span.start)
      cursor = span.end
      return [literal, key, target]
    })
    // Bind the shape, including slot order, to the previous author version.
    // A raw edit outside the identified spans invalidates the entire match.
    const template = await helperDigest(
      JSON.stringify([
        source[id],
        fields.filter((k) => k !== 'content').map((k) => entry[k]),
        parts,
        entry.content.slice(cursor),
      ])
    )
    const values = await Promise.all(
      slots.map(({ key, span }) =>
        helperDigest(JSON.stringify([key, span.raw]))
      )
    )
    rows.set(id, { slots, baseline: { template, values } })
  }
  return rows
}

function planTextMerge(
  entry: Editor['entries'][number],
  base: Config,
  local: Awaited<ReturnType<typeof textBaselines>>,
  incoming: Awaited<ReturnType<typeof textBaselines>>
): TextMerge | undefined {
  const id = entry.identifier
  const previous = local.get(id)
  const next = incoming.get(id)
  const saved = record(base[id])
  const values = saved.values
  if (
    !previous ||
    !next ||
    previous.baseline.template !== saved.template ||
    !Array.isArray(values) ||
    values.length !== previous.slots.length ||
    !values.every(
      (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
    )
  ) {
    return
  }
  const edits: TextMerge['edits'] = []
  for (const [index, field] of previous.slots.entries()) {
    if (previous.baseline.values[index] === values[index]) continue
    const target = next.slots.findIndex((slot) => slot.key === field.key)
    const updated = next.slots[target]
    if (
      !updated ||
      JSON.stringify(updated.target) !== JSON.stringify(field.target)
    ) {
      return
    }
    if (updated.span.raw === field.span.raw) continue
    edits.push({
      key: field.key,
      label: updated.label,
      local: field.span.raw,
      before: field.span.value,
      after: updated.span.value,
      conflict: next.baseline.values[target] !== values[index],
    })
  }
  const overrides = new Map(edits.map((e) => [e.key, e.local]))
  if (mergeTextValues(entry.content, next.slots, overrides) === undefined) {
    return
  }
  return {
    id,
    name: entry.name,
    template: entry.content,
    slots: next.slots,
    edits,
  }
}

export function mergedText(
  merge: TextMerge,
  choices: ReadonlyMap<string, boolean>
) {
  const values = new Map<string, string>()
  for (const edit of merge.edits) {
    const keep = choices.get(edit.key) ?? (edit.conflict ? undefined : true)
    if (keep === undefined) return
    if (keep) values.set(edit.key, edit.local)
  }
  return mergeTextValues(merge.template, merge.slots, values)
}

export async function planPresetUpgrade(
  previous: string,
  config: Config,
  signal?: AbortSignal
) {
  const old = parsePresetEditor(previous)
  const next = parsePresetEditor(config)
  if (!next) throw new Error('Invalid preset')
  await prepareLargePanels(old ? [old.config, config] : [config], signal)
  const hashes = await signatures(next)
  const incomingText = await textBaselines(next, hashes)
  const textMerges: TextMerge[] = []
  const variables = await planVariables(old?.config, config)
  const disabledCopies: string[] = []
  const lostCompanions: {
    id: string
    name: string
    reason: 'missing' | 'disabled' | 'changed' | 'ambiguous'
  }[] = []
  if (old) {
    const incoming = helperGroups(config)
    const previousHelpers = helperGroups(old.config)
    const retained = record(config.companion_scripts)
    if (old.config.script_runtime === 'spreset-v1') {
      for (const [id, digest] of Object.entries(
        record(old.config.companion_scripts)
      )) {
        if (!id || typeof digest !== 'string' || !digest) continue
        if (Object.hasOwn(retained, id) && retained[id] === digest) continue
        const group = incoming.get(id)
        const prior =
          previousHelpers.get(id)?.filter((row) => row.enabled) ?? []
        const name = prior.length === 1 ? prior[0].script.name : undefined
        let reason: (typeof lostCompanions)[number]['reason'] = 'changed'
        if (!group) reason = 'missing'
        else if (group.length > 1 || prior.length > 1) reason = 'ambiguous'
        else if (!group[0].enabled) reason = 'disabled'
        lostCompanions.push({
          id,
          name: typeof name === 'string' ? name : '',
          reason,
        })
      }
    }
    for (const [id, prior] of previousHelpers) {
      const group = incoming.get(id) ?? []
      if (prior.length < 2 && group.length < 2) continue
      if (lostCompanions.some((item) => item.id === id)) continue
      const enabled = group.filter((entry) => entry.enabled)
      if (prior.some((entry) => entry.enabled) && !enabled.length) {
        disabledCopies.push(id)
      }
    }
  }
  const candidate = setControls(config, {
    variable_source: variables.source,
    source: hashes,
    text_source: incomingText.size
      ? Object.fromEntries(
          [...incomingText].map(([id, row]) => [id, row.baseline])
        )
      : undefined,
  })
  const changes: {
    id: string
    name: string
    before: string
    after: string
    keep: boolean
    conflict: boolean
    unknownBase?: boolean
    deletedBy?: 'author' | 'local'
  }[] = []
  const removed: string[] = []
  const added: string[] = []
  let result = candidate
  const parametersChanged =
    !!old &&
    parameters.some(
      (key) => record(old.config.preset)[key] !== record(config.preset)[key]
    )
  const localIds: string[] = []
  const relinks: { from: string; to: string; name: string }[] = []
  let orderChanged = false
  if (old) {
    const source = record(presetControls(old.config).source)
    const textSource = record(presetControls(old.config).text_source)
    const localText = await textBaselines(old, source)
    const current = await signatures(old)
    const prior = new Map(old.entries.map((entry) => [entry.identifier, entry]))
    const originalIds = new Set(prior.keys())
    const previousDefinitions = uniqueDefinitions(old)
    const nextDefinitions = uniqueDefinitions(next)
    const previousOrder =
      activeOrder(old.config.preset as EditablePreset)?.order ?? []
    const incomingOrder =
      activeOrder(config.preset as EditablePreset)?.order ?? []
    const oldIds = new Set(previousOrder.map((e) => e.identifier))
    const newIds = new Set(incomingOrder.map((e) => e.identifier))
    const common = previousOrder
      .map((e) => e.identifier)
      .filter((id) => newIds.has(id))
    orderChanged = incomingOrder
      .filter((e) => oldIds.has(e.identifier))
      .some((item, i) => common[i] !== item.identifier)
    for (const entry of next.entries) {
      const id = entry.identifier
      const from = prior.get(id)
      if (!from) {
        if (Object.hasOwn(source, id) && canRemoveEntry(config, id)) {
          const unchanged = source[id] === hashes[id]
          changes.push({
            id,
            name: entry.name,
            before: '',
            after: entry.content,
            keep: unchanged,
            conflict: !unchanged,
            deletedBy: 'local',
          })
          continue
        }
        added.push(entry.name)
        continue
      }
      prior.delete(id)
      if (
        entry.marker ||
        from.marker ||
        id === 'SPresetSettings' ||
        hashes[id] === current[id]
      ) {
        continue
      }
      const known = Object.hasOwn(source, id) && typeof source[id] === 'string'
      const keep = known && source[id] === hashes[id]
      const conflict = known && !keep && source[id] !== current[id]
      if (conflict) {
        const merge = planTextMerge(entry, textSource, localText, incomingText)
        if (merge) {
          if (merge.edits.length) textMerges.push(merge)
          continue
        }
      }
      changes.push({
        id,
        name: entry.name,
        before: from.content,
        after: entry.content,
        keep,
        conflict,
        unknownBase: !known,
      })
    }
    for (const [signature, from] of previousDefinitions) {
      const to = nextDefinitions.get(signature)
      if (
        !from ||
        !to ||
        !prior.has(from) ||
        originalIds.has(to) ||
        from.startsWith('new-api-local-') ||
        Object.hasOwn(source, to)
      ) {
        continue
      }
      relinks.push({ from, to, name: prior.get(from)?.name ?? from })
    }
    for (const entry of prior.values()) {
      const id = entry.identifier
      const local = id.startsWith('new-api-local-') && !entry.marker
      const edited = Object.hasOwn(source, id) && source[id] !== current[id]
      const hasSwitch = Object.hasOwn(record(old.config.entry_overrides), id)
      const recoverable =
        !relinks.some((link) => link.from === id) &&
        (edited || hasSwitch) &&
        canRemoveEntry(old.config, id)
      if (local || recoverable) {
        localIds.push(entry.identifier)
        changes.push({
          id: entry.identifier,
          name: entry.name,
          before: entry.content,
          after: '',
          keep: local,
          conflict: !local,
          deletedBy: local ? undefined : 'author',
        })
      } else removed.push(entry.name)
    }
    const transferable = new Set([...Object.keys(hashes), ...localIds])
    const controls = presetControls(old.config)
    const inherited: Config = {}
    if (Array.isArray(controls.groups)) {
      inherited.groups = controls.groups.flatMap((raw) => {
        const g = record(raw)
        if (!Array.isArray(g.ids)) return []
        const ids = g.ids.filter(
          (id) => typeof id === 'string' && transferable.has(id)
        )
        return ids.length ? [{ ...g, ids }] : []
      })
    }
    if (controls.registry) inherited.registry = controls.registry
    result = setControls(candidate, inherited)
  }
  const radio = old
    ? inheritRadioChoices(
        old,
        result,
        new Set([
          ...relinks.map((link) => link.to),
          ...changes
            .filter((change) => change.deletedBy)
            .map((change) => change.id),
        ])
      )
    : { candidate: result, merges: [], cleared: [] }
  return {
    candidate: radio.candidate,
    runtimeChanges: old
      ? runtimeChanges(old.config, radio.candidate, disabledCopies)
      : [],
    clearedGroups: radio.cleared,
    hasRadioConflict:
      !!old && radioConflicts(radio.candidate, radio.cleared).length > 0,
    radioMerges: radio.merges,
    variables,
    lostCompanions,
    disabledCopies,
    textMerges,
    changes,
    removed,
    added,
    old,
    parametersChanged,
    localIds,
    relinks,
    orderChanged,
    capacity: 500 - (config.preset as EditablePreset).prompts.length,
  }
}

export type UpgradePlan = Awaited<ReturnType<typeof planPresetUpgrade>>

export function needsUpgradeReview(plan: UpgradePlan) {
  return !!(
    plan.old &&
    (plan.changes.length ||
      plan.variables.edits.length ||
      plan.variables.blocked.length ||
      plan.disabledCopies.length ||
      plan.lostCompanions.length ||
      plan.runtimeChanges.length ||
      plan.hasRadioConflict ||
      plan.radioMerges.length ||
      plan.textMerges.length ||
      plan.removed.length ||
      plan.added.length ||
      plan.orderChanged ||
      plan.parametersChanged)
  )
}

type UpgradeOptions = {
  relink?: boolean
  retainOrder?: boolean
  followPreset?: ReadonlySet<string>
  textChoices?: ReadonlyMap<string, boolean>
  variableChoices?: ReadonlyMap<string, boolean>
  acceptVariableLoss?: boolean
  acceptDisabledCopies?: boolean
  groupChoices?: ReadonlyMap<string, string | null>
}

// The definition of a group can change when an old prompt is restored or a
// script changes its menu. Always inspect the effective, merged configuration.
function radioConflicts(config: Config, previous: ClearedGroup[]) {
  const editor = parsePresetEditor(config)
  if (!editor) throw new Error('Invalid preset')
  const clearedById = new Map(
    previous.flatMap((group) =>
      group.ids.map((id) => [id, group.name] as const)
    )
  )
  const reserved = reservedPanelIds(editor)
  const defaults = new Set(
    editor.entries.filter((e) => e.originalEnabled).map((e) => e.identifier)
  )
  return controlGroups(editor).flatMap((group) => {
    if (!group.radio) return []
    const active = group.items.filter((item) => item.enabled)
    if (active.length === 0) return []
    const cleared = new Set<string>()
    for (const item of group.items) {
      const name = clearedById.get(item.id)
      if (name) cleared.add(name)
    }
    if (!cleared.size && active.length === 1) return []
    const labels = new Set(group.items.map((item) => item.label))
    const items = group.items.map((item) => ({
      ...item,
      label:
        labels.size === group.items.length
          ? item.label
          : `${item.label} · ${item.id}`,
      original: defaults.has(item.id),
    }))
    // A choice made before a membership or active-set change is stale.
    const blocked = items.some((item) => reserved.has(item.id))
    const key = JSON.stringify([
      group.name,
      blocked,
      [...cleared],
      items.map((i) => [i.id, i.label, i.enabled, i.original, i.browserOnly]),
    ])
    return [
      {
        key,
        name: group.name,
        items,
        blocked,
        cleared: [...cleared],
        multiple: active.length > 1,
      },
    ]
  })
}

export type RadioConflict = ReturnType<typeof radioConflicts>[number]

// A confirmed ID transfer carries the old switch with it. A deliberate
// "Follow preset" decision releases the corresponding group, not its peers.
function pendingClears(plan: UpgradePlan, options: UpgradeOptions) {
  const followed = new Set(
    plan.radioMerges
      .filter((g) => !g.invalidDefault && options.followPreset?.has(g.key))
      .map((g) => g.key)
  )
  const links = new Map(
    options.relink ? plan.relinks.map((link) => [link.from, link.to]) : []
  )
  return plan.clearedGroups
    .filter((group) => !followed.has(group.ids[0]))
    .map((group) => ({
      name: group.name,
      ids: group.ids.map((id) => links.get(id) ?? id),
    }))
}

export function upgradeConflicts(
  plan: UpgradePlan,
  keep: Set<string>,
  keepParameters: boolean,
  options: UpgradeOptions = {}
) {
  if (!plan.old) return []
  return radioConflicts(
    mergeUpgrade(plan, keep, keepParameters, options),
    pendingClears(plan, options)
  )
}

export function resolveUpgrade(
  plan: UpgradePlan,
  keep: Set<string>,
  keepParameters: boolean,
  options: UpgradeOptions = {}
): Config {
  const merged = mergeUpgrade(plan, keep, keepParameters, options)
  if (!plan.old) return merged
  const conflicts = radioConflicts(merged, pendingClears(plan, options))
  if (!conflicts.length) return merged
  const overrides = new Map(Object.entries(record(merged.entry_overrides)))
  for (const group of conflicts) {
    const selected = options.groupChoices?.get(group.key)
    if (
      group.blocked ||
      selected === undefined ||
      (selected !== null &&
        !group.items.some((item) => item.id === selected && !item.browserOnly))
    ) {
      throw new Error('Unresolved preset choice conflict')
    }
    for (const item of group.items) overrides.set(item.id, item.id === selected)
  }
  return { ...merged, entry_overrides: Object.fromEntries(overrides) }
}

function mergeUpgrade(
  plan: UpgradePlan,
  keep: Set<string>,
  keepParameters: boolean,
  options: UpgradeOptions
): Config {
  if (!plan.old) return plan.candidate
  if (
    (plan.disabledCopies.length || plan.lostCompanions.length) &&
    !options.acceptDisabledCopies
  ) {
    throw new Error('Unconfirmed script deactivation')
  }
  let candidate = plan.candidate
  for (const change of plan.changes) {
    if (change.deletedBy === 'local' && keep.has(change.id)) {
      candidate = removeEntry(candidate, change.id)
    }
  }
  const overrides = new Map(Object.entries(record(candidate.entry_overrides)))
  for (const group of plan.radioMerges) {
    if (!group.invalidDefault && options.followPreset?.has(group.key)) {
      for (const id of group.ids) overrides.delete(id)
    }
  }
  const idMap = new Map(
    options.relink ? plan.relinks.map((link) => [link.from, link.to]) : []
  )
  const oldSwitches = record(plan.old.config.entry_overrides)
  for (const [from, to] of idMap) {
    if (
      Object.hasOwn(oldSwitches, from) &&
      typeof oldSwitches[from] === 'boolean'
    ) {
      overrides.set(to, oldSwitches[from])
    }
  }
  for (const item of plan.old.entries) {
    if (
      !keep.has(item.identifier) ||
      !plan.localIds.includes(item.identifier)
    ) {
      continue
    }
    candidate = insertEntry(candidate, item.identifier, item.name)
    overrides.set(item.identifier, item.enabled)
  }
  const preset = candidate.preset as EditablePreset
  const previous = plan.old.config.preset as EditablePreset
  const originals = new Map(previous.prompts.map((p) => [p.identifier, p]))
  const allowed = new Set(plan.changes.map((c) => c.id))
  const texts = new Map(
    plan.textMerges.map((merge) => {
      const content = mergedText(merge, options.textChoices ?? new Map())
      if (content === undefined) {
        throw new Error('Unresolved preset field conflict')
      }
      return [merge.id, content] as const
    })
  )
  const prompts = preset.prompts.map((p) => {
    const content = texts.get(p.identifier)
    if (content !== undefined) return { ...p, content }
    const old = originals.get(p.identifier)
    if (!old || !allowed.has(p.identifier) || !keep.has(p.identifier)) return p
    if (plan.localIds.includes(p.identifier)) return { ...old }
    const updated = { ...p }
    for (const key of fields) {
      if (Object.hasOwn(old, key)) updated[key] = old[key]
      else delete updated[key]
    }
    return updated
  })
  const data: Config = { ...preset, prompts }
  const currentOrder = activeOrder(previous)
  const targetOrder = activeOrder(preset)
  if (options.retainOrder && currentOrder && targetOrder) {
    const ranking = new Map(
      currentOrder.order.map((item, index) => [
        idMap.get(item.identifier) ?? item.identifier,
        index,
      ])
    )
    const sorted = targetOrder.order
      .filter((item) => ranking.has(item.identifier))
      .sort(
        (a, b) =>
          (ranking.get(a.identifier) ?? 0) - (ranking.get(b.identifier) ?? 0)
      )
    let cursor = 0
    const order = targetOrder.order.map((item) =>
      ranking.has(item.identifier) ? sorted[cursor++] : item
    )
    data.prompt_order = preset.prompt_order.map((group) =>
      group === targetOrder ? { ...group, order } : group
    )
  }
  if (keepParameters) {
    for (const key of parameters) {
      if (Object.hasOwn(previous, key)) data[key] = record(previous)[key]
      else delete data[key]
    }
  }
  const controls = presetControls(plan.old.config)
  if (Array.isArray(controls.groups)) {
    const present = new Set(prompts.map((p) => p.identifier))
    candidate = setControls(candidate, {
      groups: controls.groups.flatMap((raw) => {
        const group = record(raw)
        if (!Array.isArray(group.ids)) return []
        const ids = group.ids
          .map((id) => idMap.get(id) ?? id)
          .filter((id) => present.has(id))
        return ids.length ? [{ ...group, ids }] : []
      }),
    })
  }
  const next = {
    ...candidate,
    preset: mergeVariables(
      data,
      plan.variables,
      options.variableChoices,
      options.acceptVariableLoss
    ),
  }
  return overrides.size || candidate.entry_overrides
    ? { ...next, entry_overrides: Object.fromEntries(overrides) }
    : next
}
