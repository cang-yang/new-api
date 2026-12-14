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
import { t } from 'i18next'
import { z } from 'zod'

import { api } from '@/lib/api'
import {
  getServerErrorSources,
  requireServerSuccess,
} from '@/lib/server-error-message'

const preparationSchema = z.object({
  modules: z.record(z.string(), z.string()),
  scripts: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      enabled: z.boolean(),
      status: z.enum(['prepared', 'disabled', 'manual', 'failed']),
      issues: z.array(
        z.object({ code: z.string(), module: z.string().optional() })
      ),
    })
  ),
})
export type ScriptPreparation = z.infer<typeof preparationSchema>
export type PreparedScript = ScriptPreparation['scripts'][number]

export function blocksBundledMode(script: PreparedScript): boolean {
  return (
    script.enabled &&
    script.issues.some(({ code }) =>
      [
        'unsupported_entry',
        'invalid_script_id',
        'script_limit',
        'source_limit',
      ].includes(code)
    )
  )
}

export function scriptPreparationIssueMessage(
  code: string,
  t: (key: string) => string
): string {
  switch (code) {
    case 'computed_import':
      return t(
        'This script builds file names while running. Ask the author for a compatible version and the required files; retrying the download alone will not fix it.'
      )
    case 'missing_module':
      return t(
        'A required file is missing. Check and download files, or ask the author for a file bundle.'
      )
    case 'invalid_javascript':
      return t(
        'This script contains an error. Ask the author for a corrected version.'
      )
    case 'unsupported_javascript':
      return t(
        'This script uses features that are unavailable here. Ask the author for a compatible version.'
      )
    case 'source_limit':
      return t(
        'This script is too large to check. Ask the author for a smaller version.'
      )
    case 'dependency_limit':
      return t(
        'This script needs too many linked files. Ask the author for a simplified version.'
      )
    case 'download_failed':
      return t(
        'A required file could not be downloaded. Check the connection and try again, or ask the author for the file.'
      )
    case 'preparation_cancelled':
      return t(
        'The file check was cancelled or took too long. Try checking the files again.'
      )
    case 'unsupported_entry':
      return t(
        'This script is saved in an unsupported format. Ask the author for a compatible preset.'
      )
    case 'invalid_script_id':
      return t(
        'This script has a missing or duplicate identifier. Ask the author to correct the preset.'
      )
    case 'script_limit':
      return t(
        'This preset has too many scripts. Ask the author for a version with fewer scripts.'
      )
    default:
      return t(
        'This script could not be checked. Try again or ask the author for a compatible version.'
      )
  }
}

export function scriptCheckIssues(error: unknown): unknown {
  return getServerErrorSources(error).find((source) =>
    Array.isArray(source.script_diagnostics)
  )?.script_diagnostics
}

export function presetRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function hasSPreset(config: Record<string, unknown>): boolean {
  return (
    Object.keys(
      presetRecord(presetRecord(presetRecord(config.preset).extensions).SPreset)
    ).length > 0
  )
}

// Only the current editor owns this report. It is not a channel field,
// permission to execute code, or a result of running a sample request.
export type ScriptFileReport = {
  files: string
  scripts: PreparedScript[]
}

export function helperEntries(config: Record<string, unknown>) {
  const scripts: { script: Record<string, unknown>; enabled: boolean }[] = []
  function visit(value: unknown, parent: boolean, depth: number) {
    if (!Array.isArray(value)) return
    for (const raw of value) {
      const item = presetRecord(raw)
      const enabled = parent && item.enabled === true
      if (item.type === 'folder' && depth < 8) {
        visit(item.scripts, enabled, depth + 1)
      } else scripts.push({ script: item, enabled })
    }
  }
  visit(
    presetRecord(
      presetRecord(presetRecord(config.preset).extensions).tavern_helper
    ).scripts,
    true,
    0
  )
  return scripts
}

export function enabledHelpers(config: Record<string, unknown>) {
  return helperEntries(config)
    .filter(({ script, enabled }) => enabled && script.type === 'script')
    .map(({ script }) => script)
}

// Include disabled copies and inherited folder state. An ID alone is not
// enough to identify a script when authors keep multiple versions together.
export function helperGroups(config: Record<string, unknown>) {
  const groups = new Map<string, ReturnType<typeof helperEntries>>()
  for (const entry of helperEntries(config)) {
    if (entry.script.type !== 'script') continue
    const id = typeof entry.script.id === 'string' ? entry.script.id : ''
    const group = groups.get(id) ?? []
    group.push(entry)
    groups.set(id, group)
  }
  return groups
}

export async function helperDigest(source: string) {
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(source)
  )
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('')
}

function scriptFileKey(config: Record<string, unknown>): string {
  const helper = presetRecord(
    presetRecord(presetRecord(config.preset).extensions).tavern_helper
  )
  // The host walks folders in order. Variables, buttons and script.data
  // affect execution, not dependency preparation.
  function tree(value: unknown, depth: number): unknown[] | null {
    if (!Array.isArray(value) || depth > 8) return null
    return value.map((raw) => {
      const item = presetRecord(raw)
      return [
        item.type,
        item.id,
        item.name,
        item.enabled,
        item.content,
        item.type === 'folder' ? tree(item.scripts, depth + 1) : null,
      ]
    })
  }
  const modules = presetRecord(config.script_modules)
  return JSON.stringify([
    tree(helper.scripts, 0),
    Object.keys(modules)
      .sort()
      .map((name) => [name, modules[name]]),
  ])
}

function inspectHelperEntries(
  config: Record<string, unknown>
): PreparedScript[] {
  const encoder = new TextEncoder()
  const seen = new Set<string>()
  let active = 0
  return helperEntries(config).map(({ script, enabled }) => {
    const id = typeof script.id === 'string' ? script.id : ''
    const name =
      typeof script.name === 'string' && script.name ? script.name : id
    const item: PreparedScript = {
      id,
      name,
      enabled,
      status: enabled ? 'manual' : 'disabled',
      issues: [],
    }
    if (!enabled) return item
    // Mirror the host's per-script byte and ID limits without evaluating any code.
    active++
    let code = ''
    if (script.type !== 'script') code = 'unsupported_entry'
    else if (!id || seen.has(id) || encoder.encode(id).length > 128) {
      code = 'invalid_script_id'
    } else if (active > 32) code = 'script_limit'
    else if (
      typeof script.content === 'string' &&
      encoder.encode(script.content).length > 128 * 1024
    ) {
      code = 'source_limit'
    }
    seen.add(id)
    if (code) {
      item.status = 'failed'
      item.issues.push({ code })
    }
    return item
  })
}

export function discoverPresetScripts(
  config: Record<string, unknown>,
  report?: ScriptFileReport
): PreparedScript[] {
  return report && report.files === scriptFileKey(config)
    ? report.scripts
    : inspectHelperEntries(config)
}

export function firstScriptIssue(scripts: PreparedScript[]) {
  return (
    scripts.find(blocksBundledMode) ??
    scripts.find((script) => script.enabled && script.issues.length > 0)
  )
}

function matchesScriptTree(
  config: Record<string, unknown>,
  scripts: PreparedScript[]
) {
  const expected = inspectHelperEntries(config)
  return (
    expected.length === scripts.length &&
    expected.every((entry, index) => {
      const actual = scripts[index]
      if (actual.id !== entry.id || actual.enabled !== entry.enabled) {
        return false
      }
      if (!entry.enabled) return actual.status === 'disabled'
      if (actual.status === 'disabled') return false
      if (entry.status === 'failed') {
        return (
          actual.status === 'failed' &&
          actual.issues.some((issue) => issue.code === entry.issues[0].code)
        )
      }
      return actual.status !== 'prepared' || actual.issues.length === 0
    })
  )
}

export function applyScriptPreparation(
  config: Record<string, unknown>,
  result: ScriptPreparation
): { config: Record<string, unknown>; report?: ScriptFileReport } {
  if (!matchesScriptTree(config, result.scripts)) return { config }
  const next: Record<string, unknown> = {
    ...config,
    script_modules: {
      ...presetRecord(config.script_modules),
      ...result.modules,
    },
  }
  // A successful dependency check says nothing about execution or trust.
  // Only an explicit choice may change the runtime or transport.
  return {
    config: next,
    report: { files: scriptFileKey(next), scripts: result.scripts },
  }
}

export async function preparePresetScripts(
  config: Record<string, unknown>,
  signal?: AbortSignal
): Promise<ScriptPreparation> {
  const response = await api.post<{
    success: boolean
    data: ScriptPreparation
  }>('/api/channel/preset/scripts/prepare', { config }, { signal })
  const result = preparationSchema.safeParse(
    requireServerSuccess(response.data).data
  )
  if (!result.success) throw new Error(t('Invalid response'))
  if (!matchesScriptTree(config, result.data.scripts)) {
    throw new Error(t('This script could not be prepared automatically.'))
  }
  return result.data
}
