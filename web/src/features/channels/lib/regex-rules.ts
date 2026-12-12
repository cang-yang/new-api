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
import { z } from 'zod'

import { presetRecord } from './preset-script-preparation'
import { validReplyPointer } from './reply-adapter'

export type EmbeddedRegexScript = {
  id?: string
  scriptName?: string
  disabled?: boolean
  promptOnly?: boolean
  markdownOnly?: boolean
  placement?: number[]
  replaceString?: string
}

// Exporters may save the same rule in both extension layouts. Compare JSON
// content independently of property order and never silently choose a conflict.
export function collectPresetRegexScripts(
  preset: unknown,
  resolution?: { source: unknown; conflicts: string[] }
): EmbeddedRegexScript[] {
  const extensions = presetRecord(presetRecord(preset).extensions)
  const binding = presetRecord(presetRecord(extensions.SPreset).RegexBinding)
  const sources = [extensions.regex_scripts, binding.regexes]
  const seen = new Map<string, string>()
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
    if (source === undefined) continue
    if (!Array.isArray(source)) {
      throw new Error('Invalid SillyTavern regex script')
    }
    for (const item of source) {
      const script = presetRecord(item) as EmbeddedRegexScript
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
            if (!resolution.conflicts.includes(id)) {
              resolution.conflicts.push(id)
            }
            const pos = result.findIndex((rule) => rule.id === id)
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

const utf8Encoder = new TextEncoder()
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
} {
  const scripts = Array.isArray(value) ? value : [value]
  const rules: RegexRule[] = []
  const warnings: string[] = []
  for (const item of scripts) {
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
      ...(typeof script.id === 'string' &&
      script.id.length > 0 &&
      new TextEncoder().encode(script.id).length <= 128
        ? { source_script_id: script.id }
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
      rules.push({
        ...base,
        id: crypto.randomUUID(),
        stage: 'receive',
        disabled:
          base.disabled ||
          (script.markdownOnly === true && script.promptOnly !== true),
      })
    }
    if (!roles.length && !unsupported) warnings.push(name)
  }
  return { rules, warnings, originals: scripts }
}

// Share import identity rules between the preset dialog and standalone upload.
// Legacy matching copies are retained without inventing provenance.
export function mergeImportedRegexRules(
  current: RegexRule[],
  incoming: RegexRule[]
): RegexRule[] {
  const signature = (rule: RegexRule) =>
    JSON.stringify([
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
    current.filter((rule) => !rule.source_script_id).map(signature)
  )
  return [
    ...current,
    ...incoming.filter((rule) => {
      if (
        (rule.source_script_id && owned.has(sourceKey(rule))) ||
        (!rule.source_preset_id && unlinked.has(signature(rule)))
      ) {
        return false
      }
      if (rule.source_script_id) owned.add(sourceKey(rule))
      else unlinked.add(signature(rule))
      return true
    }),
  ]
}

export function mergePresetRegexScripts(
  currentValue: string,
  scripts: unknown[],
  stages: Array<'receive' | 'send'> = ['receive'],
  sourcePresetID?: string
): { value: string; added: number; warnings: string[] } {
  let current: RegexRulesConfig = {
    mode: 'rules',
    enable_send: false,
    failure_policy: 'error',
    rules: [],
  }
  if (currentValue.trim()) {
    const parsed = editableRegexRulesSchema.safeParse(JSON.parse(currentValue))
    if (!parsed.success) {
      throw new Error('Existing regex configuration cannot be merged safely.')
    }
    current = parsed.data
  }

  const imported = importRegexScripts(scripts, sourcePresetID)
  const rules = mergeImportedRegexRules(
    current.rules,
    imported.rules.filter((rule) => stages.includes(rule.stage))
  )
  const addedRules = rules.slice(current.rules.length)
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
    warnings: imported.warnings,
  }
}
