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
import sha256 from 'node-forge/lib/sha256'
import { z } from 'zod'

import { presetRecord } from './preset-script-preparation'
import { validReplyPointer } from './reply-adapter'

const generatedID = Symbol('generated regex identity')
const disabledOverride = Symbol('disabled preset override')
export type EmbeddedRegexScript = {
  [generatedID]?: boolean
  [disabledOverride]?: boolean
  id?: string
  scriptName?: string
  disabled?: boolean
  promptOnly?: boolean
  markdownOnly?: boolean
  placement?: number[]
  replaceString?: string
  findRegex?: string
  minDepth?: number | null
  maxDepth?: number | null
}

export type RegexConflict = {
  id: string
  tavern: EmbeddedRegexScript
  spreset: EmbeddedRegexScript
  fields: string[]
}

const utf8Encoder = new TextEncoder()

export function usesLocalRegexID(script: EmbeddedRegexScript): boolean {
  return (
    !!script[generatedID] ||
    typeof script.id !== 'string' ||
    !script.id ||
    utf8Encoder.encode(script.id).length > 128
  )
}
export function regexOrigin(script: EmbeddedRegexScript): string {
  return JSON.stringify([!!script[generatedID], script.id])
}

export function applyRegexCopyOverrides(
  scripts: EmbeddedRegexScript[],
  overrides: unknown
) {
  const switches = presetRecord(overrides)
  return scripts.map((script) =>
    script.id &&
    Object.hasOwn(switches, script.id) &&
    switches[script.id] === false
      ? { ...script, disabled: true, [disabledOverride]: true }
      : script
  )
}

// Shared wire contract with relaykit/dto. Keep the original ID for editing
// and overrides; only the bounded channel reference needs a digest.
export function regexCopyID(id: string): string {
  if (utf8Encoder.encode(id).length <= 128) return id
  return `st:long:${sha256.create().update(id, 'utf8').digest().toHex()}`
}

// The fingerprint describes the executable rule, not the order of object
// keys. Lengths are UTF-8 bytes, so neither delimiters nor HTML escaping
// affect the identity. Equal anonymous occurrences are counted per layout.
function effectiveScript(
  item: unknown,
  occurrences: Map<string, number>
): EmbeddedRegexScript {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error('Invalid SillyTavern regex script')
  }
  const raw = presetRecord(item)
  const id = raw.id
  if (typeof id === 'string' && id) return raw as EmbeddedRegexScript
  if (typeof id === 'number' && Number.isSafeInteger(id)) {
    return { ...raw, id: `st:number:${id}`, [generatedID]: true }
  }
  if (id !== undefined && id !== null && id !== '') {
    throw new Error('Invalid SillyTavern regex script')
  }
  if (typeof raw.findRegex !== 'string') {
    throw new Error('Invalid SillyTavern regex script')
  }
  const hash = sha256.create()
  const fields = [
    raw.scriptName ?? '',
    raw.findRegex,
    raw.replaceString ?? '',
    raw.disabled === true,
    raw.promptOnly === true,
    raw.markdownOnly === true,
    raw.substituteRegex ?? 0,
    raw.minDepth ?? '',
    raw.maxDepth ?? '',
  ]
  for (const list of [raw.placement ?? [], raw.trimStrings ?? []]) {
    if (!Array.isArray(list)) {
      throw new Error('Invalid SillyTavern regex script')
    }
    fields.push(list.length)
    for (const entry of list) fields.push(entry)
  }
  for (const field of fields) {
    const text = String(field)
    hash.update(`${utf8Encoder.encode(text).length}:`).update(text, 'utf8')
  }
  const digest = hash.digest().toHex()
  const n = (occurrences.get(digest) ?? 0) + 1
  occurrences.set(digest, n)
  return { ...raw, id: `st:auto:${digest}:${n}`, [generatedID]: true }
}

// Exporters may save the same rule in both extension layouts. Compare JSON
// content independently of property order and never silently choose a conflict.
export function collectPresetRegexScripts(
  preset: unknown,
  resolution?: {
    source: unknown
    conflicts: string[]
    copies?: RegexConflict[]
  }
): EmbeddedRegexScript[] {
  const extensions = presetRecord(presetRecord(preset).extensions)
  const binding = presetRecord(presetRecord(extensions.SPreset).RegexBinding)
  const sources = [extensions.regex_scripts, binding.regexes]
  const seen = new Map<string, string>()
  const owners = new Map<string, string>()
  const result: EmbeddedRegexScript[] = []
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical)
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => [key, canonical(item)])
      )
    }
    return value
  }
  for (const [index, source] of sources.entries()) {
    const local = new Map<string, string>()
    const occurrences = new Map<string, number>()
    if (source === undefined) continue
    if (!Array.isArray(source)) {
      throw new Error('Invalid SillyTavern regex script')
    }
    for (const item of source) {
      const script = effectiveScript(item, occurrences)
      if (script.id) {
        const key = regexCopyID(script.id)
        const identity = regexOrigin(script)
        if (owners.has(key) && owners.get(key) !== identity) {
          throw new Error(
            'Preset contains conflicting copies of the same regex rule.'
          )
        }
        owners.set(key, identity)
      }
      const identity = JSON.stringify(canonical(script))
      if (
        script.id &&
        local.has(script.id) &&
        local.get(script.id) !== identity
      ) {
        throw new Error(
          'Preset contains conflicting copies of the same regex rule.'
        )
      }
      if (script.id) local.set(script.id, identity)
      if (script.id && seen.has(script.id)) {
        if (seen.get(script.id) !== identity) {
          if (index === 1 && resolution) {
            const id = script.id
            if (resolution.conflicts.includes(id)) continue
            resolution.conflicts.push(id)
            const pos = result.findIndex((rule) => rule.id === id)
            if (resolution.copies) {
              const tavern = result[pos]
              const left = presetRecord(tavern)
              const right = presetRecord(script)
              const keys = new Set([
                ...Object.keys(left),
                ...Object.keys(right),
              ])
              const fields = [...keys].filter(
                (key) =>
                  JSON.stringify(canonical(left[key])) !==
                  JSON.stringify(canonical(right[key]))
              )
              resolution.copies.push({ id, tavern, spreset: script, fields })
            }
            if (resolution.source === 'spreset') result[pos] = script
            else if (resolution.source !== 'tavern') {
              result[pos] = { ...result[pos], disabled: true }
            }
            continue
          }
          throw new Error(
            'Preset contains conflicting copies of the same regex rule.'
          )
        }
        continue
      }
      if (script.id) seen.set(script.id, identity)
      result.push(script)
    }
  }
  return result
}

const byteLimitedString = (limit: number) =>
  z.string().refine((value) => utf8Encoder.encode(value).length <= limit)

export const regexRuleSchema = z
  .object({
    id: byteLimitedString(128).refine((value) => value.length > 0),
    source_script_id: byteLimitedString(128)
      .refine((value) => value.length > 0)
      .optional(),
    source_preset_id: byteLimitedString(128).min(1).optional(),
    name: byteLimitedString(256).optional(),
    disabled: z.boolean().optional(),
    stage: z.enum(['receive', 'send']),
    action: z.enum(['replace', 'extract']),
    pattern: byteLimitedString(16384),
    replacement: byteLimitedString(524288),
    roles: z
      .array(z.enum(['user', 'assistant', 'system', 'developer']))
      .optional(),
    min_depth: z.number().int().nonnegative().optional(),
    max_depth: z.number().int().nonnegative().optional(),
    missing_match: z.enum(['passthrough', 'empty', 'error']).optional(),
    trim_capture: z.boolean().optional(),
    trim_strings: z.array(byteLimitedString(16384)).max(100).optional(),
  })
  .passthrough()
export const editableRegexRulesSchema = z
  .object({
    mode: z.literal('rules'),
    json_text_pointers: z
      .array(z.string().min(1).refine(validReplyPointer))
      .max(32)
      .refine((paths) =>
        paths.every((path, index) =>
          paths
            .slice(0, index)
            .every(
              (other) =>
                path !== other &&
                !path.startsWith(`${other}/`) &&
                !other.startsWith(`${path}/`)
            )
        )
      )
      .optional(),
    failure_policy: z.enum(['passthrough', 'error']).optional(),
    enable_send: z.boolean().optional(),
    models: z.array(z.string()).optional(),
    rules: z.array(regexRuleSchema).max(100),
  })
  .passthrough()
export const regexRulesSchema = editableRegexRulesSchema.refine(
  (config) =>
    config.rules.every(
      (rule) =>
        (rule.disabled === true || rule.pattern.length > 0) &&
        (rule.stage !== 'send' ||
          rule.roles === undefined ||
          rule.roles.length > 0) &&
        (rule.min_depth === undefined ||
          rule.max_depth === undefined ||
          rule.min_depth <= rule.max_depth)
    ) &&
    new Set(config.rules.map((rule) => rule.id)).size === config.rules.length
)
export type RegexRule = z.infer<typeof regexRuleSchema>
export type RegexRulesConfig = z.infer<typeof regexRulesSchema>

export function materializeRegexRuleSwitches(
  config: RegexRulesConfig
): RegexRulesConfig {
  return {
    ...config,
    enable_send: true,
    rules: config.rules.map((rule) =>
      rule.stage === 'send' && config.enable_send !== true
        ? { ...rule, disabled: true }
        : rule
    ),
  }
}

export function regexReplacementGeneratesHtml(value: string): boolean {
  return /<!doctype\s+html|<\/?(?:html|head|body|script|style|div|span|iframe|svg|table|details|button|input|img|a|p|link|meta|section|article|canvas|video|audio)(?:\s|\/?>)/i.test(
    value
  )
}

export function importRegexScripts(
  value: unknown,
  sourcePresetID?: string
): {
  rules: RegexRule[]
  warnings: string[]
  originals: unknown[]
  unsupportedIds: Set<string>
  displayOnlyIds: Set<string>
  overrideIds: Set<string>
  skipped: string[]
} {
  const scripts = Array.isArray(value) ? value : [value]
  const rules: RegexRule[] = []
  const warnings: string[] = []
  const unsupportedIds = new Set<string>()
  const displayOnlyIds = new Set<string>()
  const overrideIds = new Set<string>()
  const skipped: string[] = []
  for (const item of scripts) {
    const first = rules.length
    if (
      !item ||
      typeof item !== 'object' ||
      typeof item.findRegex !== 'string'
    ) {
      throw new Error('Invalid SillyTavern regex script')
    }
    const script = item as Record<string, unknown>
    const placements = Array.isArray(script.placement) ? script.placement : []
    const name =
      typeof script.scriptName === 'string' ? script.scriptName : 'Regex'
    const delimiter = item.findRegex.startsWith('/')
      ? item.findRegex.lastIndexOf('/')
      : -1
    const flags = delimiter > 0 ? item.findRegex.slice(delimiter + 1) : ''
    const unsupported =
      !/^[gimsu]*$/.test(flags) ||
      new Set(flags).size !== flags.length ||
      placements.some((p) => p !== 1 && p !== 2) ||
      !!script.substituteRegex ||
      (typeof script.replaceString === 'string' &&
        /\{\{(?!match\}\})/i.test(script.replaceString)) ||
      (Array.isArray(script.trimStrings) &&
        script.trimStrings.some(
          (trim) => typeof trim !== 'string' || trim.includes('{{')
        ))
    if (unsupported) warnings.push(name)
    const base = {
      name,
      ...(sourcePresetID ? { source_preset_id: sourcePresetID } : {}),
      ...(typeof script.id === 'string' && script.id.length > 0
        ? { source_script_id: regexCopyID(script.id) }
        : {}),
      pattern: item.findRegex,
      replacement:
        typeof script.replaceString === 'string' ? script.replaceString : '',
      action: 'replace' as const,
      disabled: script.disabled === true || unsupported,
      ...(Array.isArray(script.trimStrings) &&
      script.trimStrings.every((trim) => typeof trim === 'string')
        ? { trim_strings: script.trimStrings as string[] }
        : {}),
      ...(typeof script.minDepth === 'number' && script.minDepth >= 0
        ? { min_depth: script.minDepth }
        : {}),
      ...(typeof script.maxDepth === 'number' && script.maxDepth >= 0
        ? { max_depth: script.maxDepth }
        : {}),
    }
    const send = script.promptOnly === true || !script.markdownOnly
    const receive = script.markdownOnly === true || !script.promptOnly
    const roles: RegexRule['roles'] = []
    if (placements.includes(1)) roles.push('user')
    if (placements.includes(2)) roles.push('assistant')
    if (send && roles.length) {
      rules.push({ ...base, id: crypto.randomUUID(), stage: 'send', roles })
    }
    if (receive && placements.includes(2)) {
      const id = crypto.randomUUID()
      if (script.markdownOnly === true && script.promptOnly !== true) {
        displayOnlyIds.add(id)
      }
      rules.push({
        ...base,
        id,
        stage: 'receive',
        disabled: base.disabled || displayOnlyIds.has(id),
      })
    }
    if (!roles.length && !unsupported) warnings.push(name)
    if (rules.length === first) skipped.push(name)
    if ((item as EmbeddedRegexScript)[disabledOverride]) {
      for (const rule of rules.slice(first)) overrideIds.add(rule.id)
    }
    if (unsupported) {
      for (const rule of rules.slice(first)) unsupportedIds.add(rule.id)
    }
  }
  return {
    rules,
    warnings,
    originals: scripts,
    unsupportedIds,
    displayOnlyIds,
    overrideIds,
    skipped,
  }
}

export function regexSignature(rule: RegexRule): string {
  return JSON.stringify([
    rule.stage,
    rule.action,
    rule.pattern,
    rule.replacement,
    rule.roles || [],
    rule.min_depth,
    rule.max_depth,
    rule.trim_strings || [],
    rule.missing_match || 'passthrough',
    rule.trim_capture === true,
  ])
}

// Share import identity rules between the preset dialog and standalone upload.
// Legacy matching copies are retained without inventing provenance.
export function mergeImportedRegexRules(
  current: RegexRule[],
  incoming: RegexRule[]
): RegexRule[] {
  const sourceKey = (rule: RegexRule) =>
    JSON.stringify([
      rule.source_preset_id ?? '',
      rule.source_script_id,
      rule.stage,
    ])
  const owned = new Set(
    current.filter((rule) => rule.source_script_id).map(sourceKey)
  )
  const unlinked = new Set(
    current
      .filter((rule) => !rule.source_script_id && !rule.source_preset_id)
      .map(regexSignature)
  )
  // Anonymous rules cannot be relinked. For the very same preset, consume
  // one existing equivalent copy per occurrence; preserve intentional repeats.
  const anonymous = new Map<string, number>()
  const anonymousKey = (rule: RegexRule) =>
    JSON.stringify([rule.source_preset_id, regexSignature(rule)])
  for (const rule of current) {
    if (!rule.source_preset_id || rule.source_script_id) continue
    const key = anonymousKey(rule)
    anonymous.set(key, (anonymous.get(key) ?? 0) + 1)
  }
  return [
    ...current,
    ...incoming.filter((rule) => {
      if (rule.source_preset_id && !rule.source_script_id) {
        const key = anonymousKey(rule)
        const remaining = anonymous.get(key) ?? 0
        if (!remaining) return true
        anonymous.set(key, remaining - 1)
        return false
      }
      if (
        (rule.source_script_id && owned.has(sourceKey(rule))) ||
        (!rule.source_preset_id && unlinked.has(regexSignature(rule)))
      ) {
        return false
      }
      if (rule.source_script_id) owned.add(sourceKey(rule))
      else unlinked.add(regexSignature(rule))
      return true
    }),
  ]
}

export function preparePresetRegexCopies(
  currentValue: string,
  scripts: unknown[],
  sourcePresetID?: string
) {
  let current: RegexRulesConfig = {
    mode: 'rules',
    enable_send: false,
    failure_policy: 'error',
    rules: [],
  }
  if (currentValue.trim()) {
    try {
      current = editableRegexRulesSchema.parse(JSON.parse(currentValue))
    } catch {
      throw new Error('Existing regex configuration cannot be merged safely.')
    }
  }

  const imported = importRegexScripts(scripts, sourcePresetID)
  const available = mergeImportedRegexRules(
    current.rules,
    imported.rules
  ).slice(current.rules.length)
  return {
    current,
    imported,
    available,
    existing: imported.rules.length - available.length,
  }
}

export function mergePresetRegexScripts(
  currentValue: string,
  scripts: unknown[],
  stages: Array<'receive' | 'send'> = ['receive'],
  sourcePresetID?: string
): { value: string; added: number; warnings: string[]; skipped: string[] } {
  const plan = preparePresetRegexCopies(currentValue, scripts, sourcePresetID)
  const { imported } = plan
  let current = plan.current
  const addedRules = plan.available.filter((rule) =>
    stages.includes(rule.stage)
  )
  if (!addedRules.length && currentValue.trim()) {
    return {
      value: currentValue,
      added: 0,
      warnings: [],
      skipped: imported.skipped,
    }
  }
  if (addedRules.some((rule) => rule.stage === 'send')) {
    current = materializeRegexRuleSwitches(current)
  }
  const next = { ...current, rules: [...current.rules, ...addedRules] }
  if (!editableRegexRulesSchema.safeParse(next).success) {
    throw new Error('Regex import exceeds rule count or text size limits.')
  }
  return {
    value: JSON.stringify(next, null, 2),
    added: addedRules.length,
    warnings: [
      ...new Set(
        addedRules
          .filter((rule) => imported.unsupportedIds.has(rule.id))
          .map((rule) => rule.name || rule.source_script_id || 'Regex')
      ),
    ],
    skipped: imported.skipped,
  }
}
