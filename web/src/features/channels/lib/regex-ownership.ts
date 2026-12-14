import {
  editableRegexRulesSchema,
  regexCopyID,
  type RegexRule,
} from './regex-rules'
import { parsePresetEditor, type PresetRegex } from './sillytavern-editor'

export type RegexOwnership = {
  copies: { rule: RegexRule; position: number }[]
  models: string[]
  full: boolean
  legacy: boolean
  sendOff: boolean
}

// Mirror compilePresetRules, not the individual rule matcher. A disabled
// channel copy still owns this direction, before depth and override checks.
export function regexOwnership(
  config: Record<string, unknown>,
  value?: string,
  presetModels: unknown = config.models
): RegexOwnership | undefined {
  if (!value?.trim()) return
  try {
    const parsed = editableRegexRulesSchema.safeParse(JSON.parse(value))
    if (!parsed.success) return
    const channel = parsed.data
    const scoped = channel.models ?? []
    const preset = Array.isArray(presetModels)
      ? presetModels.filter((v): v is string => typeof v === 'string')
      : []
    let models = scoped.length ? scoped : preset
    if (scoped.length && preset.length) {
      models = preset.filter((name) => scoped.includes(name))
    }
    if (scoped.length && preset.length && !models.length) return
    const origin = config.source_preset_id ?? ''
    const copies = channel.rules
      .map((rule, index) => ({ rule, position: index + 1 }))
      .filter(
        ({ rule }) =>
          rule.source_script_id && (rule.source_preset_id ?? '') === origin
      )
    if (!copies.length) return
    return {
      copies,
      models,
      legacy: origin === '',
      sendOff: channel.enable_send !== true,
      full:
        !scoped.length ||
        (preset.length > 0 && models.length === preset.length),
    }
  } catch {
    return
  }
}

export function scriptCopies(
  owner: RegexOwnership | undefined,
  script: PresetRegex
) {
  if (!owner) return []
  const copyID = regexCopyID(script.id)
  return owner.copies.filter(({ rule }) => {
    if (rule.source_script_id !== copyID) return false
    if (rule.stage === 'send') {
      return (
        script.roles.length > 0 && (!script.markdownOnly || script.promptOnly)
      )
    }
    return script.roles.includes(2) && script.promptOnly === script.markdownOnly
  })
}

export function channelOwnership(
  value: string,
  presetValue?: string,
  presetModels?: string
) {
  if (!presetValue) return
  const parsed = parsePresetEditor(presetValue)
  if (!parsed) return
  const models = presetModels
    ?.split(',')
    .map((name) => name.trim())
    .filter(Boolean)
  const owner = regexOwnership(parsed.config, value, models)
  const linked = new Map<string, string>()
  const unresolved =
    parsed.config.regex_conflict_source !== 'spreset' &&
    parsed.config.regex_conflict_source !== 'tavern'
  if (owner) {
    for (const script of parsed.regexScripts) {
      if (unresolved && parsed.regexConflicts.includes(script.id)) continue
      for (const { rule } of scriptCopies(owner, script)) {
        linked.set(rule.id, script.name)
      }
    }
  }
  return {
    owner,
    linked,
    config: parsed.config,
    unresolved: unresolved ? parsed.regexConflicts.map(regexCopyID) : [],
  }
}
