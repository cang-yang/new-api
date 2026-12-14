import { orderedConfig } from './ordered-config'
import {
  enabledHelpers,
  helperGroups,
  presetRecord as record,
} from './preset-script-preparation'

type Config = Record<string, unknown>
export type RuntimeChange = {
  step:
    | 'spreset'
    | 'history'
    | 'request'
    | 'reply'
    | 'formatter'
    | 'tools'
    | 'consume'
    | 'helper'
    | 'order'
    | 'modules'
  state: 'enabled' | 'disabled' | 'changed' | 'missing'
  name?: string
  id?: string
}

// Compare configured stages, not whether a hook ran for a particular input.
// Never return source, arguments, data values or module URLs to the summary.
function script(value: unknown) {
  const hook = record(value)
  return hook.enabled === true ? [hook.script] : null
}

function history(value: unknown) {
  const s = record(value)
  if (s.enabled !== true) return null
  return [
    s.role,
    s.parse_clewd === true,
    s.user_role_system === true,
    s.separate_chat_history === true,
    s.re_split === true,
    s.squashed_separator_regex === true,
    s.enable_stop_string === true,
    s.user_prefix ?? '',
    s.user_suffix ?? '',
    s.char_prefix ?? '',
    s.char_suffix ?? '',
    s.prefix_system ?? '',
    s.suffix_system ?? '',
    s.conditional_enabled === true ? [s.conditional_tag] : null,
    s.enable_squashed_separator === true ? [s.squashed_separator_string] : null,
    s.squashed_post_script_enable === true ? [s.squashed_post_script] : null,
  ]
}

function spresetStages(config: Config) {
  const preset = record(config.preset)
  const ext = record(preset.extensions)
  const settings = record(ext.SPreset)
  const output = record(settings.OutputPreprocessing)
  const bindings = record(settings.ToolBindings)
  const enabled = new Map<string, unknown>()
  const order = Array.isArray(preset.prompt_order)
    ? preset.prompt_order.map(record)
    : []
  const active = order.find((g) => g.character_id === 100001) ?? order[0]
  if (Array.isArray(active?.order)) {
    for (const row of active.order.map(record)) {
      if (typeof row.identifier === 'string') {
        enabled.set(row.identifier, row.enabled)
      }
    }
  }
  for (const [id, on] of Object.entries(record(config.entry_overrides))) {
    enabled.set(id, on)
  }
  // Bindings run in prompt file order, not prompt_order or object key order.
  const tools: unknown[] = []
  for (const item of Array.isArray(preset.prompts) ? preset.prompts : []) {
    const row = record(item)
    const id = row.identifier
    if (
      typeof id !== 'string' ||
      enabled.get(id) !== true ||
      !Object.hasOwn(bindings, id)
    ) {
      continue
    }
    const trigger = row.injection_trigger
    if (
      Array.isArray(trigger) &&
      trigger.length &&
      !trigger.includes('normal')
    ) {
      continue
    }
    const binding = record(bindings[id])
    if (binding.enabled === true) tools.push([id, binding.code])
  }
  return {
    spreset: ext.SPreset != null,
    history: history(settings.ChatSquash),
    tools: tools.length ? tools : null,
    request: script(settings.FinalRequestProcessing),
    consume: output.consumeToolCalls === true ? true : null,
    formatter: script(output.toolCallFormatter),
    reply: script(output),
  }
}

function activeSources(config: Config, excluded: Set<string>) {
  const sources = new Map<string, { name: string; code: unknown[] }>()
  const order: string[] = []
  for (const helper of enabledHelpers(config)) {
    const id = typeof helper.id === 'string' ? helper.id : ''
    if (excluded.has(id)) continue
    const item = sources.get(id) ?? {
      name: typeof helper.name === 'string' ? helper.name : '',
      code: [],
    }
    item.code.push(helper.content)
    sources.set(id, item)
    order.push(id)
  }
  return { sources, order }
}

export function runtimeChanges(
  before: Config,
  after: Config,
  disabledCopies: string[] = []
): RuntimeChange[] {
  const changes: RuntimeChange[] = []
  if (before.script_runtime === 'spreset-v1') {
    const prev = spresetStages(before)
    const next = spresetStages(after)
    if (prev.spreset !== next.spreset) {
      changes.push({
        step: 'spreset',
        state: next.spreset ? 'enabled' : 'missing',
      })
    }
    for (const step of [
      'history',
      'tools',
      'request',
      'consume',
      'formatter',
      'reply',
    ] as const) {
      if (orderedConfig(prev[step]) === orderedConfig(next[step])) continue
      let state: RuntimeChange['state'] = 'changed'
      if (next[step] === null) state = 'disabled'
      else if (prev[step] === null) state = 'enabled'
      changes.push({ step, state })
    }
    return changes
  }
  if (before.script_runtime !== 'tavern-v1') return []
  // Duplicate IDs already requiring a separate deactivation decision are not
  // also presented as independent choices.
  const excluded = new Set(disabledCopies)
  const prev = activeSources(before, excluded)
  const next = activeSources(after, excluded)
  const files = helperGroups(after)
  for (const id of new Set([...prev.sources.keys(), ...next.sources.keys()])) {
    const old = prev.sources.get(id)
    const item = next.sources.get(id)
    if (
      orderedConfig(old?.code ?? null) === orderedConfig(item?.code ?? null)
    ) {
      continue
    }
    let state: RuntimeChange['state'] = 'changed'
    if (!old) state = 'enabled'
    else if (!item) state = files.has(id) ? 'disabled' : 'missing'
    changes.push({
      step: 'helper',
      state,
      id,
      name: item?.name || old?.name || id,
    })
  }
  const prevOrder = prev.order.filter((id) => next.sources.has(id))
  const nextOrder = next.order.filter((id) => prev.sources.has(id))
  if (orderedConfig(prevOrder) !== orderedConfig(nextOrder)) {
    changes.push({ step: 'order', state: 'changed' })
  }
  if (
    orderedConfig(record(before.script_modules)) !==
    orderedConfig(record(after.script_modules))
  ) {
    changes.push({ step: 'modules', state: 'changed' })
  }
  return changes
}
