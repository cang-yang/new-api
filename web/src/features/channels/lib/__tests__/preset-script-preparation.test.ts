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
import { afterEach, expect, test, vi } from 'vitest'

import { api } from '@/lib/api'

import {
  applyScriptPreparation,
  discoverPresetScripts,
  enabledHelpers,
  preparePresetScripts,
} from '../preset-script-preparation'

afterEach(() => vi.restoreAllMocks())

const config = {
  preset: {
    extensions: {
      tavern_helper: {
        scripts: [
          {
            type: 'script',
            id: 'active',
            name: 'Active script',
            enabled: true,
            content: '1',
          },
          {
            type: 'folder',
            enabled: false,
            scripts: [
              {
                type: 'script',
                id: 'nested',
                name: 'Nested script',
                enabled: true,
                content: '2',
              },
            ],
          },
        ],
      },
    },
  },
}
const result = {
  modules: { helper: 'export const a = 1' },
  scripts: [
    {
      id: 'active',
      name: 'Active script',
      enabled: true,
      status: 'prepared' as const,
      issues: [],
    },
    {
      id: 'nested',
      name: 'Nested script',
      enabled: false,
      status: 'disabled' as const,
      issues: [],
    },
  ],
}

test('discovering scripts retains names and inherited folder disablement', () => {
  expect(discoverPresetScripts(config)).toMatchObject([
    { id: 'active', name: 'Active script', enabled: true, status: 'manual' },
    { id: 'nested', name: 'Nested script', enabled: false, status: 'disabled' },
  ])
})

test('editing shared and per-script variables keeps file errors across JSON round trips', () => {
  const helper = {
    scripts: [
      {
        ...config.preset.extensions.tavern_helper.scripts[0],
        data: { count: 1 },
      },
    ],
    variables: { panel: { enabled: false } },
  }
  const next = applyScriptPreparation(
    { preset: { extensions: { tavern_helper: helper } } },
    {
      modules: { z: 'z', a: 'a' },
      scripts: [
        {
          ...result.scripts[0],
          status: 'failed',
          issues: [{ code: 'missing_module' }],
        },
      ],
    }
  )
  const exported = JSON.stringify(next.config)
  expect(exported).not.toContain('missing_module')
  const changed = JSON.parse(exported)
  changed.preset.extensions.tavern_helper.variables.panel.enabled = true
  changed.preset.extensions.tavern_helper.scripts[0].data.count = 2
  changed.script_modules = { a: 'a', z: 'z' }
  expect(discoverPresetScripts(changed, next.report)[0].issues).toEqual([
    { code: 'missing_module' },
  ])
  expect(discoverPresetScripts(changed)[0].issues).toEqual([])
})

test('changing file inputs invalidates preparation even for a disabled folder', () => {
  const { config: checked, report } = applyScriptPreparation(config, result)
  expect(discoverPresetScripts(checked, report)[0].status).toBe('prepared')
  const [script, folder] = config.preset.extensions.tavern_helper.scripts
  for (const scripts of [
    [folder, script],
    [{ ...script, content: 'changed' }, folder],
    [{ ...script, name: 'renamed' }, folder],
    [{ ...script, id: 'new' }, folder],
    [script, { ...folder, enabled: true }],
    [script, { ...folder, scripts: [] }],
  ]) {
    const edited = {
      ...checked,
      preset: { extensions: { tavern_helper: { scripts } } },
    }
    expect(
      discoverPresetScripts(edited, report).some((s) => s.status === 'prepared')
    ).toBe(false)
  }
  expect(
    discoverPresetScripts(
      { ...checked, script_modules: { helper: 'changed' } },
      report
    )[0].status
  ).toBe('manual')
})

test('mixed trees preserve unsupported rows without promoting them to executable scripts', async () => {
  const unknown = { type: 'widget', enabled: true, name: 'Panel', id: 'panel' }
  const mixed = {
    preset: {
      extensions: {
        tavern_helper: {
          scripts: [...config.preset.extensions.tavern_helper.scripts, unknown],
        },
      },
    },
  }
  const report = {
    ...result,
    scripts: [
      ...result.scripts,
      {
        ...unknown,
        status: 'failed' as const,
        issues: [{ code: 'unsupported_entry' }],
      },
    ],
  }
  vi.spyOn(api, 'post').mockResolvedValue({
    data: { success: true, data: report },
  })
  expect(enabledHelpers(mixed).map((s) => s.id)).toEqual(['active'])
  expect(discoverPresetScripts(mixed)).toMatchObject([
    { id: 'active', status: 'manual' },
    { id: 'nested', status: 'disabled' },
    { id: 'panel', status: 'failed', issues: [{ code: 'unsupported_entry' }] },
  ])
  const checked = await preparePresetScripts(mixed)
  const { config: next, report: files } = applyScriptPreparation(mixed, checked)
  expect(next.script_runtime).toBeUndefined()
  expect(discoverPresetScripts(next, files)).toMatchObject([
    { status: 'prepared' },
    { status: 'disabled' },
    { status: 'failed' },
  ])
})

test('a partial report cannot erase disabled rows or authorize an unchecked tree', async () => {
  const incomplete = { modules: {}, scripts: [result.scripts[0]] }
  vi.spyOn(api, 'post').mockResolvedValue({
    data: { success: true, data: incomplete },
  })
  await expect(preparePresetScripts(config)).rejects.toThrow()
  const { config: next, report } = applyScriptPreparation(config, incomplete)
  expect(report).toBeUndefined()
  expect(next.script_runtime).toBeUndefined()
  expect(discoverPresetScripts(next)).toHaveLength(2)
})

test('an oversized inline helper is detected before checking files, but not under a disabled folder', () => {
  const big = {
    type: 'script',
    enabled: true,
    id: 'large',
    content: '界'.repeat(44000),
  }
  const input = {
    preset: {
      extensions: {
        tavern_helper: {
          scripts: [big, { type: 'folder', enabled: false, scripts: [big] }],
        },
      },
    },
  }
  expect(discoverPresetScripts(input)).toMatchObject([
    { status: 'failed', issues: [{ code: 'source_limit' }] },
    { status: 'disabled', issues: [] },
  ])
})

test('file preparation preserves transport and author flags without choosing a runtime', () => {
  const { config: next, report } = applyScriptPreparation(
    { ...config, tool_text: { enabled: true } },
    result
  )
  expect(next).toMatchObject({
    script_modules: result.modules,
    tool_text: { enabled: true },
  })
  expect(next.script_runtime).toBeUndefined()
  expect(next.preset).toEqual(config.preset)
  expect(discoverPresetScripts(next, report)).toEqual(result.scripts)
  expect(discoverPresetScripts(next)[0].status).toBe('manual')
})

test.each([
  { ...config, script_runtime: '' },
  { ...config, script_runtime: 'spreset-v1' },
  {
    preset: {
      extensions: { ...config.preset.extensions, SPreset: { enabled: true } },
    },
  },
])(
  'preparation preserves explicit runtime choices and leaves mixed families for selection',
  (input) => {
    expect(applyScriptPreparation(input, result).config.script_runtime).toBe(
      (input as Record<string, unknown>).script_runtime
    )
  }
)

test('failed enabled scripts do not autoenable and failed snapshots preserve good sources', () => {
  const { config: next, report } = applyScriptPreparation(
    { ...config, script_modules: { saved: 'good' } },
    {
      modules: {},
      scripts: [
        {
          ...result.scripts[0],
          status: 'failed',
          issues: [{ code: 'download_failed' }],
        },
        result.scripts[1],
      ],
    }
  )
  expect(next.script_runtime).toBeUndefined()
  expect(next.script_modules).toEqual({ saved: 'good' })
  expect(discoverPresetScripts(next, report)[0].status).toBe('failed')
})

test('preparation uses the shared API and rejects business failures', async () => {
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValueOnce({ data: { success: true, data: result } })
  expect(await preparePresetScripts(config)).toEqual(result)
  expect(post).toHaveBeenCalledWith(
    '/api/channel/preset/scripts/prepare',
    { config },
    expect.any(Object)
  )
  post.mockResolvedValueOnce({
    data: { success: false, message: 'Preparation failed' },
  })
  await expect(preparePresetScripts(config)).rejects.toThrow(
    'Preparation failed'
  )
})

test.each([
  { data: [] },
  { data: { scripts: null, modules: {} } },
  { data: { scripts: [], modules: {} } },
  { data: { ...result, scripts: [{ ...result.scripts[0], id: 'another' }] } },
  { data: { ...result, modules: { module: 7 } } },
  { data: { ...result, scripts: [{ ...result.scripts[0], issues: null }] } },
])(
  'invalid or mismatched script checks cannot be applied to the preset',
  async ({ data }) => {
    vi.spyOn(api, 'post').mockResolvedValueOnce({
      data: { success: true, data },
    })
    await expect(preparePresetScripts(config)).rejects.toThrow()
  }
)
