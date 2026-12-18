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
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  act,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, expect, test, vi } from 'vitest'

import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { api } from '@/lib/api'

import {
  applyScriptPreparation,
  type ScriptFileReport,
} from '../../lib/preset-script-preparation'
import { planPresetUpgrade } from '../../lib/preset-upgrade'
import { PresetUpgradeDialog } from '../dialogs/preset-upgrade-dialog'
import { PresetImportCheck } from '../preset-import-check'
import { PresetRegexSettings } from '../preset-regex-settings'
import { PresetScriptSettings } from '../preset-script-settings'
import { SillyTavernPresetEditor } from '../sillytavern-preset-editor'

async function chooseSelectOption(
  user: ReturnType<typeof userEvent.setup>,
  trigger: HTMLElement,
  option: string
) {
  await user.click(trigger)
  await user.click(await screen.findByRole('option', { name: option }))
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

test('import check explicitly renews only the stale approval, preserving the original delivery settings', async () => {
  const old = {
    name: 'reply',
    output_kind: 'text',
    formatter: true,
    source_prompt_id: 'source',
    source_fingerprint_version: 2,
    source_fingerprint: 'a'.repeat(64),
  }
  const config = {
    reply_adapter: { version: 2, require_container: true, containers: [old] },
    entry_overrides: { menu: false },
  }
  const newHash = 'b'.repeat(64)
  vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: {
        reply_source_issue: 'changed',
        reply_sources: [{ ...old, source_fingerprint: newHash }],
      },
    },
  })
  const change = vi.fn()
  render(<PresetImportCheck config={config} onChange={change} />)
  const confirm = await screen.findByRole('button', {
    name: 'Confirm reply source',
  })
  expect(change).not.toHaveBeenCalled()
  await userEvent.click(confirm)
  expect(JSON.parse(change.mock.calls[0][0])).toEqual({
    ...config,
    reply_adapter: {
      ...config.reply_adapter,
      containers: [{ ...old, source_fingerprint: newHash }],
    },
  })
})

test('a stalled preset check can be retried and a late first result cannot replace the retry', async () => {
  vi.useFakeTimers()
  try {
    let release!: (value: unknown) => void
    const post = vi
      .spyOn(api, 'post')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve
          })
      )
      .mockResolvedValueOnce({
        data: {
          success: true,
          data: {
            probe_status: 'completed',
            has_script_runtime: true,
            script_runtime: 'tavern-v1',
          },
        },
      })
    const status = vi.fn()
    render(
      <PresetImportCheck
        config={{ script_runtime: 'tavern-v1' }}
        onChange={vi.fn()}
        onStatus={status}
      />
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000)
    })
    expect(status).toHaveBeenLastCalledWith('unavailable')
    expect(
      (post.mock.calls[0][2] as { signal: AbortSignal }).signal.aborted
    ).toBe(true)
    const retry = screen.getByRole('button', { name: 'Retry' })
    expect(retry).toHaveClass('min-h-11')
    await act(async () => retry.click())
    expect(status).toHaveBeenLastCalledWith('ready')
    await act(async () => {
      release({ data: { success: false, message: 'Late error' } })
    })
    expect(screen.queryByText('Late error')).toBeNull()
    expect(status).toHaveBeenLastCalledWith('ready')
  } finally {
    vi.useRealTimers()
  }
})

test('import check explains its request-only scope and clears a failed script after retry', async () => {
  const user = userEvent.setup()
  const post = vi
    .spyOn(api, 'post')
    .mockRejectedValueOnce({
      response: {
        data: {
          message: 'Preset check did not finish successfully.',
          script_diagnostics: [
            {
              script_name: 'Widget',
              phase: 'import',
              capability: 'browser-dom',
            },
          ],
        },
      },
    })
    .mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          probe_status: 'completed',
          has_script_runtime: true,
          script_runtime: 'tavern-v1',
        },
      },
    })
  render(
    <PresetImportCheck
      config={{ script_runtime: 'tavern-v1' }}
      onChange={vi.fn()}
    />
  )
  expect(await screen.findByText('Widget')).toBeVisible()
  expect(screen.getByText('This operation requires a browser.')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Retry' }))
  expect(
    await screen.findByText(
      'Only the request was checked. Use Check capabilities to test a sample reply.'
    )
  ).toBeVisible()
  expect(screen.queryByText('Widget')).toBeNull()
  expect(post.mock.calls[1][1]).not.toHaveProperty('check_history')
})

test('the import summary opens script checks directly without running a reply hook on navigation', async () => {
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: {
        probe_status: 'completed',
        has_script_runtime: true,
        script_runtime: 'tavern-v1',
      },
    },
  })
  const value = JSON.stringify({
    script_runtime: 'tavern-v1',
    preset: {
      prompts: [{ identifier: 'chatHistory', marker: true }],
      prompt_order: [{ order: [{ identifier: 'chatHistory', enabled: true }] }],
    },
  })
  render(<SillyTavernPresetEditor value={value} onChange={vi.fn()} />)
  const shortcut = await screen.findByRole('button', {
    name: 'Capability report',
  })
  await userEvent.click(shortcut)
  const dialog = await screen.findByRole('dialog', { name: 'Edit preset' })
  expect(
    within(dialog).getByRole('tab', { name: 'Script compatibility' })
  ).toHaveAttribute('aria-selected', 'true')
  expect(
    within(dialog).getByRole('button', { name: 'Check capabilities' })
  ).toBeVisible()
  expect(
    post.mock.calls.every(
      (call) => !Object.hasOwn(call[1] as object, 'check_history')
    )
  ).toBe(true)
})

test('an explicit script choice checks the sample and can be undone without losing the imported files', async () => {
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: {
        probe_status: 'completed',
        has_script_runtime: true,
        script_runtime: 'tavern-v1',
      },
    },
  })
  const script = {
    id: 'reply-only',
    name: 'Format reply',
    enabled: true,
    type: 'script',
    content: 'eventOn(tavern_events.MESSAGE_RECEIVED,()=>{})',
  }
  const { config, report } = applyScriptPreparation(
    {
      preset: {
        ...preset,
        extensions: { tavern_helper: { scripts: [script] } },
      },
    },
    {
      scripts: [
        {
          id: script.id,
          name: script.name,
          enabled: true,
          status: 'prepared',
          issues: [],
        },
      ],
      modules: { example: 'export const name="example"' },
    }
  )
  const user = userEvent.setup()
  render(<Editor initialValue={JSON.stringify(config)} fileReport={report} />)
  expect(screen.getByText('Format reply')).toBeVisible()
  expect(post).not.toHaveBeenCalled()
  await user.click(
    screen.getByRole('button', { name: 'Enable and check scripts' })
  )
  expect(
    await screen.findByRole('button', { name: 'Capability report' })
  ).toBeVisible()
  expect(post).toHaveBeenCalledTimes(1)
  expect(post.mock.calls[0][1]).toEqual({
    sillytavern_preset: { ...config, script_runtime: 'tavern-v1' },
  })
  await user.click(
    screen.getByRole('button', { name: 'Undo script selection' })
  )
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent || '{}')
  ).toEqual(config)
  expect(post).toHaveBeenCalledTimes(1)
})

test('unresolved files and conflicting transport lead to settings instead of silently switching mode', async () => {
  const post = vi.spyOn(api, 'post')
  const script = {
    id: 'dynamic',
    name: 'Dynamic loader',
    enabled: true,
    type: 'script',
    content: 'import(variable)',
  }
  const { config, report } = applyScriptPreparation(
    {
      tool_text: { enabled: true },
      preset: {
        ...preset,
        extensions: { tavern_helper: { scripts: [script] } },
      },
    },
    {
      scripts: [
        {
          id: script.id,
          name: script.name,
          enabled: true,
          status: 'manual',
          issues: [{ code: 'computed_import' }],
        },
      ],
      modules: {},
    }
  )
  const change = vi.fn()
  render(
    <SillyTavernPresetEditor
      fileReport={report}
      value={JSON.stringify(config)}
      onChange={change}
    />
  )
  expect(screen.getByText(/This script builds file names/)).toBeVisible()
  expect(
    screen.queryByRole('button', { name: 'Enable and check scripts' })
  ).toBeNull()
  await userEvent.click(
    screen.getByRole('button', { name: 'Script compatibility' })
  )
  const dialog = await screen.findByRole('dialog', { name: 'Edit preset' })
  await waitFor(() =>
    expect(
      within(dialog).getByText('Dynamic loader').closest('li')
    ).toHaveFocus()
  )
  expect(
    within(dialog).getByText(/This script builds file names/)
  ).toBeVisible()
  expect(within(dialog).getByText('Needs review')).toBeVisible()
  expect(
    within(dialog).getByText(
      'Enabling a script mode turns off native tool-text transport.'
    )
  ).toBeVisible()
  expect(change).not.toHaveBeenCalled()
  expect(post).not.toHaveBeenCalled()
})

test('a prepared helper cannot bypass existing choices, tool transport or mixed mode selection', async () => {
  const script = {
    id: 'mode',
    name: 'Request hook',
    type: 'script',
    enabled: true,
    content: 'eventOn(tavern_events.GENERATION_STARTED,()=>{})',
  }
  const { config, report } = applyScriptPreparation(
    {
      preset: {
        ...preset,
        extensions: { tavern_helper: { scripts: [script] } },
      },
    },
    {
      scripts: [
        {
          id: script.id,
          name: script.name,
          enabled: true,
          status: 'prepared',
          issues: [],
        },
      ],
      modules: {},
    }
  )
  const change = vi.fn()
  const view = (value: unknown, disabled = false) => (
    <SillyTavernPresetEditor
      fileReport={report}
      value={JSON.stringify(value)}
      onChange={change}
      disabled={disabled}
    />
  )
  const { rerender } = render(view(config, true))
  const quick = () =>
    screen.queryByRole('button', { name: 'Enable and check scripts' })
  expect(quick()).toBeDisabled()
  rerender(view({ ...config, script_runtime: '' }))
  expect(quick()).toBeNull()
  rerender(view({ ...config, tool_text: { enabled: true } }))
  expect(quick()).toBeNull()
  expect(
    screen.getByText(
      'Enabling a script mode turns off native tool-text transport.'
    )
  ).toBeVisible()
  const mixed = {
    ...config,
    preset: {
      ...preset,
      extensions: {
        tavern_helper: { scripts: [script] },
        SPreset: { ChatSquash: {} },
      },
    },
  }
  rerender(view(mixed))
  expect(quick()).toBeNull()
  await userEvent.click(
    screen.getByRole('button', { name: 'Use preset settings (SPreset)' })
  )
  expect(change).toHaveBeenCalledTimes(1)
  expect(JSON.parse(change.mock.calls[0][0])).toEqual({
    ...mixed,
    script_runtime: 'spreset-v1',
  })
})

test('preparation issues display readable explanations and safely handle unknown codes', () => {
  const { config, report } = applyScriptPreparation(
    {
      preset: {
        extensions: {
          tavern_helper: {
            scripts: [{ type: 'script', id: 'issues', enabled: true }],
          },
        },
      },
    },
    {
      modules: {},
      scripts: [
        {
          id: 'issues',
          name: 'Issue hook',
          enabled: true,
          status: 'failed',
          issues: [
            { code: 'computed_import' },
            { code: 'download_failed' },
            { code: 'future_code' },
          ],
        },
      ],
    }
  )
  render(
    <PresetScriptSettings
      scripts={report?.scripts}
      config={config}
      onChange={vi.fn()}
    />
  )
  expect(
    screen.getByText(
      'This script builds file names while running. Ask the author for a compatible version and the required files; retrying the download alone will not fix it.'
    )
  ).toBeVisible()
  expect(
    screen.getByText(
      'A required file could not be downloaded. Check the connection and try again, or ask the author for the file.'
    )
  ).toBeVisible()
  expect(
    screen.getByText(
      'This script could not be checked. Try again or ask the author for a compatible version.'
    )
  ).toBeVisible()
  expect(
    screen.queryByText(/future_code|download_failed|computed_import/)
  ).toBeNull()
})

test('script compatibility is explicit, preserves the preset and disables the conflicting transport', async () => {
  const user = userEvent.setup()
  const withHooks = {
    ...preset,
    extensions: {
      SPreset: {
        FinalRequestProcessing: {
          enabled: true,
          script: '({request}) => request',
        },
      },
    },
  }
  render(
    <Editor
      initialValue={JSON.stringify({
        preset: withHooks,
        tool_text: { enabled: true, name: 'reply', argument: 'text' },
      })}
    />
  )
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('tab', { name: 'Script compatibility' }))
  const toggle = screen.getByRole('radio', {
    name: 'Use preset settings (SPreset)',
  })
  expect(toggle).toHaveAttribute('aria-checked', 'false')
  await user.click(toggle)
  expect(screen.getByRole('radiogroup')).toBeVisible()
  expect(
    screen.getByRole('radio', { name: 'Do not use preset extras' })
  ).toHaveAttribute('aria-checked', 'false')
  expect(screen.queryByText('Compatibility boundaries')).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  const saved = JSON.parse(
    screen.getByLabelText('Saved config').textContent || '{}'
  )
  expect(saved.script_runtime).toBe('spreset-v1')
  expect(saved.tool_protocol).toBeUndefined()
  expect(saved.tool_text.enabled).toBe(false)
  expect(saved.preset).toEqual(withHooks)
})

test('reply sources save an explicit field without inferring business-tool phases', async () => {
  const user = userEvent.setup()
  const withHooks = {
    ...preset,
    extensions: {
      SPreset: {
        ToolBindings: {
          reply: { enabled: true, code: 'return {name:"soliumbra_reply"}' },
          context: { enabled: true, code: 'return {name:"context"}' },
        },
      },
    },
  }
  render(
    <Editor
      initialValue={JSON.stringify({
        preset: withHooks,
      })}
    />
  )
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('tab', { name: 'Script compatibility' }))
  await user.click(
    screen.getByRole('radio', { name: 'Use preset settings (SPreset)' })
  )
  await user.click(screen.getByRole('button', { name: 'Add reply source' }))
  expect(
    screen.getByRole('button', { name: 'Apply to channel' })
  ).toBeDisabled()
  await user.type(screen.getByLabelText('Reply tool name'), 'soliumbra_reply')
  await chooseSelectOption(
    user,
    screen.getByRole('combobox', { name: 'Reply format' }),
    'JSON object'
  )
  await user.clear(screen.getByLabelText('Reply field'))
  await user.type(screen.getByLabelText('Reply field'), '/extra')
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  const saved = JSON.parse(
    screen.getByLabelText('Saved config').textContent || '{}'
  )
  expect(saved.reply_adapter).toEqual({
    version: 2,
    containers: [
      {
        name: 'soliumbra_reply',
        argument_pointer: '/extra',
        output_kind: 'json_object',
      },
    ],
  })
  expect(saved.tool_protocol).toBeUndefined()
})

test('script compatibility hides the legacy adapter when the preset has no supported adapter', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('tab', { name: 'Script compatibility' }))
  expect(
    screen.queryByRole('radio', { name: 'Use preset settings (SPreset)' })
  ).toBeNull()
})

test('script names and inherited disabled states appear without fetching existing presets and retry prepares explicitly', async () => {
  const user = userEvent.setup()
  const onChange = vi.fn()
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: {
        modules: {},
        scripts: [
          {
            id: 'local',
            name: 'Local hook',
            enabled: true,
            status: 'prepared',
            issues: [],
          },
          {
            id: 'off',
            name: 'Hidden hook',
            enabled: false,
            status: 'disabled',
            issues: [],
          },
        ],
      },
    },
  })
  render(
    <PresetScriptSettings
      onChange={onChange}
      config={{
        preset: {
          extensions: {
            tavern_helper: {
              scripts: [
                {
                  type: 'script',
                  id: 'local',
                  name: 'Local hook',
                  enabled: true,
                },
                {
                  type: 'folder',
                  enabled: false,
                  scripts: [
                    {
                      type: 'script',
                      id: 'off',
                      name: 'Hidden hook',
                      enabled: true,
                    },
                  ],
                },
              ],
            },
          },
        },
      }}
    />
  )
  expect(
    screen.getByRole('list', { name: 'Preset scripts' })
  ).toHaveTextContent('Local hook')
  expect(
    screen.getByRole('list', { name: 'Preset scripts' })
  ).toHaveTextContent('Hidden hook')
  expect(screen.getByText('Disabled by author')).toBeVisible()
  expect(post).not.toHaveBeenCalled()
  await user.click(
    screen.getByRole('button', { name: 'Check and download files' })
  )
  await waitFor(() => expect(onChange).toHaveBeenCalled())
  expect(onChange.mock.calls[0][0].script_runtime).toBeUndefined()
})

test('unsupported active helper entries explain why the bundled mode is blocked without disabling SPreset', async () => {
  const onChange = vi.fn()
  const user = userEvent.setup()
  render(
    <PresetScriptSettings
      config={{
        preset: {
          extensions: {
            SPreset: { ChatSquash: {} },
            tavern_helper: {
              scripts: [
                {
                  type: 'script',
                  enabled: true,
                  id: 'safe',
                  name: 'Text',
                  content: '1',
                },
                {
                  type: 'widget',
                  enabled: true,
                  id: 'extra',
                  name: 'New format',
                },
              ],
            },
          },
        },
      }}
      onChange={onChange}
    />
  )
  expect(
    screen.getByRole('list', { name: 'Preset scripts' })
  ).toHaveTextContent('New format')
  expect(
    screen.getByRole('radio', { name: 'Run bundled scripts' })
  ).toHaveAttribute('aria-disabled', 'true')
  expect(
    screen.getByText(
      'Some enabled scripts cannot run here. Their files are preserved.'
    )
  ).toBeVisible()
  await user.click(
    screen.getByRole('radio', { name: 'Use preset settings (SPreset)' })
  )
  expect(onChange).toHaveBeenCalledWith(
    expect.objectContaining({ script_runtime: 'spreset-v1' })
  )
})

test('a saved bundled mode with an oversized helper is flagged on the channel before editing', async () => {
  const value = JSON.stringify({
    script_runtime: 'tavern-v1',
    preset: {
      ...preset,
      extensions: {
        tavern_helper: {
          scripts: [
            {
              type: 'script',
              enabled: true,
              id: 'large',
              name: 'Panel',
              content: '界'.repeat(44000),
            },
          ],
        },
      },
    },
  })
  const onChange = vi.fn()
  render(<SillyTavernPresetEditor value={value} onChange={onChange} />)
  expect(
    screen.getByText(
      'Some enabled scripts cannot run here. Their files are preserved.'
    )
  ).toBeVisible()
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'Script compatibility' }))
  await waitFor(() =>
    expect(screen.getByText('Panel').closest('li')).toHaveFocus()
  )
  // Centering the flagged script must leave the header and actions in place.
  expect(screen.getByRole('dialog', { name: 'Edit preset' })).toHaveClass(
    'overflow-clip'
  )
  expect(screen.getByRole('tabpanel')).toHaveClass(
    'relative',
    'overflow-y-auto'
  )
  expect(screen.getByText('Preserved only · cannot run')).toBeVisible()
  expect(screen.getByText('The selected option is unavailable')).toBeVisible()
  expect(
    screen.queryByText('Current draft: run bundled scripts')
  ).not.toBeInTheDocument()
  expect(
    screen.getByRole('radio', { name: 'Do not use preset extras' })
  ).not.toHaveAttribute('aria-disabled', 'true')
  expect(onChange).not.toHaveBeenCalled()
})

test('preparation completing after a preset switch does not overwrite the new draft', async () => {
  const user = userEvent.setup()
  const onChange = vi.fn()
  let resolve!: (value: unknown) => void
  vi.spyOn(api, 'post').mockImplementation(
    () =>
      new Promise((finish) => {
        resolve = finish
      })
  )
  const config = {
    preset: {
      extensions: {
        tavern_helper: {
          scripts: [
            { type: 'script', id: 'old', name: 'Old hook', enabled: true },
          ],
        },
      },
    },
  }
  const { rerender } = render(
    <PresetScriptSettings config={config} onChange={onChange} />
  )
  await user.click(
    screen.getByRole('button', { name: 'Check and download files' })
  )
  rerender(<PresetScriptSettings config={{ preset: {} }} onChange={onChange} />)
  resolve({
    data: { success: true, data: { modules: { stale: '1' }, scripts: [] } },
  })
  await waitFor(() =>
    expect(screen.queryByText('Checking and downloading files…')).toBeNull()
  )
  expect(onChange).not.toHaveBeenCalled()
})

test('generic Tavern scripts select a distinct runtime and preserve pinned dependencies', async () => {
  const user = userEvent.setup()
  const modules = {
    'https://example.invalid/helper.js': 'export const value = 1',
  }
  render(
    <Editor
      initialValue={JSON.stringify({
        preset: {
          ...preset,
          extensions: {
            tavern_helper: {
              scripts: [
                {
                  type: 'script',
                  id: 'generic',
                  enabled: true,
                  content: 'eventOn("local",()=>{})',
                },
              ],
            },
          },
        },
        script_runtime: 'spreset-v1',
        script_modules: modules,
        tool_text: { enabled: true, name: 'reply', argument: 'text' },
      })}
    />
  )
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('tab', { name: 'Script compatibility' }))
  await user.click(screen.getByRole('radio', { name: 'Run bundled scripts' }))
  expect(
    screen.queryByRole('radio', { name: 'Use preset settings (SPreset)' })
  ).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  const saved = JSON.parse(
    screen.getByLabelText('Saved config').textContent || '{}'
  )
  expect(saved.script_runtime).toBe('tavern-v1')
  expect(saved.script_modules).toEqual(modules)
  expect(saved.tool_text.enabled).toBe(false)
})

test.each([
  'invalid JSON',
  'invalid shape',
  'oversized file',
  'oversized source',
])(
  'an advanced bundle with %s cancels preparation, clears loading and preserves the existing modules',
  async (kind) => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    let resolve!: (value: unknown) => void
    const post = vi.spyOn(api, 'post').mockImplementation(
      () =>
        new Promise((finish) => {
          resolve = finish
        })
    )
    render(
      <PresetScriptSettings
        config={{
          preset: {
            extensions: {
              tavern_helper: {
                scripts: [
                  { type: 'script', id: 'pending-bundle', enabled: true },
                ],
              },
            },
          },
          script_modules: { saved: 'export const a=1' },
        }}
        onChange={onChange}
      />
    )
    await user.click(
      screen.getByRole('button', { name: 'Check and download files' })
    )
    expect(
      screen.getByRole('button', { name: 'Checking and downloading files…' })
    ).toBeDisabled()
    await user.click(
      screen.getByRole('button', { name: 'Advanced details and manual files' })
    )
    const file = new File(['{}'], 'invalid.json', { type: 'application/json' })
    let source = '{'
    if (kind === 'invalid shape') source = '[]'
    if (kind === 'oversized file') {
      Object.defineProperty(file, 'size', { value: 2 * 1024 * 1024 + 1 })
    }
    if (kind === 'oversized source') {
      source = JSON.stringify({ example: 'a'.repeat(128 * 1024 + 1) })
    }
    Object.defineProperty(file, 'text', { value: async () => source })
    await user.upload(
      screen.getByLabelText('Import module bundle', { selector: 'input' }),
      file
    )
    expect(await screen.findByText(/^Invalid module bundle/)).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Check and download files' })
    ).toBeEnabled()
    expect(screen.getByText('saved')).toBeVisible()
    await act(async () => {
      resolve({
        data: { success: true, data: { modules: { stale: '1' }, scripts: [] } },
      })
    })
    expect(onChange).not.toHaveBeenCalled()
    const signal = (post.mock.calls[0][2] as { signal: AbortSignal }).signal
    expect(signal.aborted).toBe(true)
  }
)

test('a pending module bundle blocks Apply across tabs and never replaces existing files after cancellation', async () => {
  const user = userEvent.setup()
  const initialValue = JSON.stringify({
    preset,
    script_modules: { original: 'export const keep=1' },
  })
  render(<Editor initialValue={initialValue} />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('tab', { name: 'Script compatibility' }))
  await user.click(
    screen.getByRole('button', { name: 'Advanced details and manual files' })
  )
  let resolve!: (text: string) => void
  const read = new Promise<string>((done) => {
    resolve = done
  })
  const file = new File(['{}'], 'modules.json', { type: 'application/json' })
  Object.defineProperty(file, 'text', { value: () => read })
  await user.upload(
    screen.getByLabelText('Import module bundle', { selector: 'input' }),
    file
  )
  const apply = screen.getByRole('button', { name: 'Apply to channel' })
  expect(apply).toBeDisabled()
  await user.click(screen.getByRole('tab', { name: 'Preset entries' }))
  await user.click(screen.getByRole('button', { name: 'Cancel import' }))
  expect(apply).toBeEnabled()
  await act(async () => {
    resolve('{"late":"export const changed=1"}')
    await read
  })
  await user.click(apply)
  expect(screen.getByLabelText('Saved config').textContent).toBe(initialValue)
})

test('module imports validate input and cannot overwrite a newer channel draft', async () => {
  const user = userEvent.setup()
  const onChange = vi.fn()
  const initial = { preset, script_runtime: '' }
  const { rerender } = render(
    <PresetScriptSettings config={initial} onChange={onChange} />
  )
  await user.click(screen.getByText('Advanced details and manual files'))
  const input = screen.getByLabelText('Import module bundle', {
    selector: 'input',
  })
  const invalid = new File(['[]'], 'invalid.json', {
    type: 'application/json',
  })
  Object.defineProperty(invalid, 'text', { value: async () => '[]' })
  await user.upload(input, invalid)
  expect(await screen.findByText(/^Invalid module bundle/)).toBeVisible()
  expect(onChange).not.toHaveBeenCalled()
  let resolveRead!: (value: string) => void
  const pending = new File(['{}'], 'modules.json', {
    type: 'application/json',
  })
  Object.defineProperty(pending, 'text', {
    value: () =>
      new Promise<string>((resolve) => {
        resolveRead = resolve
      }),
  })
  await user.upload(input, pending)
  const newer = { ...initial, script_runtime: 'tavern-v1' }
  rerender(<PresetScriptSettings config={newer} onChange={onChange} />)
  resolveRead('{"example":"export const a=1"}')
  await waitFor(() =>
    expect(screen.getByText(/^Invalid module bundle/)).toBeVisible()
  )
  expect(onChange).not.toHaveBeenCalled()
  const valid = new File(['{}'], 'valid.json', { type: 'application/json' })
  Object.defineProperty(valid, 'text', {
    value: async () => '{"example":"export const a=1"}',
  })
  await user.upload(input, valid)
  await waitFor(() =>
    expect(onChange).toHaveBeenCalledWith({
      ...newer,
      script_modules: { example: 'export const a=1' },
    })
  )
})

test('editing an entry applies the draft and preserves marker content protection', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('button', { name: /^Main instruction/ }))
  await user.clear(screen.getByRole('textbox', { name: 'Prompt content' }))
  await user.type(
    screen.getByRole('textbox', { name: 'Prompt content' }),
    'Revised content'
  )
  await chooseSelectOption(user, screen.getByLabelText('Message role'), 'user')
  expect(screen.getByLabelText('Saved config').textContent).not.toContain(
    'Revised content'
  )
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  const saved = JSON.parse(
    screen.getByLabelText('Saved config').textContent || '{}'
  )
  expect(saved.preset.prompts[0]).toMatchObject({
    content: 'Revised content',
    role: 'user',
  })
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('button', { name: /^Conversation/ }))
  expect(screen.queryByRole('textbox', { name: 'Prompt content' })).toBeNull()
  expect(
    screen.getByText('This marker is filled from the request context.')
  ).toBeVisible()
})

test('preset failure policy remains inherited on unrelated changes and explicit changes preserve preset options', async () => {
  const user = userEvent.setup()
  render(
    <Editor initialValue={JSON.stringify({ preset, custom_option: 'keep' })} />
  )
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('tab', { name: 'Embedded regex scripts' }))
  expect(
    screen.getByLabelText('Embedded regex failure policy')
  ).toHaveTextContent('Inherited / legacy behavior (strict)')
  await user.click(
    screen.getByRole('switch', { name: 'Enable embedded send-side regex' })
  )
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent || '{}')
      .regex_failure_policy
  ).toBeUndefined()
  await chooseSelectOption(
    user,
    screen.getByLabelText('Embedded regex failure policy'),
    'Keep original on failure (recommended for availability)'
  )
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent || '{}')
  ).toMatchObject({
    preset,
    custom_option: 'keep',
    regex_failure_policy: 'passthrough',
  })
})

test('embedded sending stays off by default and independently enables prompt-only scripts', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('tab', { name: 'Embedded regex scripts' }))
  const master = screen.getByRole('switch', {
    name: 'Enable embedded send-side regex',
  })
  const script = screen.getByRole('switch', {
    name: 'Enable regex script Render panel',
  })
  expect(master).toHaveAttribute('aria-checked', 'false')
  expect(script).toHaveAttribute('aria-disabled', 'true')
  await user.click(master)
  expect(script).not.toHaveAttribute('aria-disabled', 'true')
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  const saved = JSON.parse(
    screen.getByLabelText('Saved config').textContent || '{}'
  )
  expect(saved.enable_send_regex).toBe(true)
  expect(saved.enable_embedded_regex).toBeUndefined()
})

test('native tool transport is opt-in and preserves embedded browser scripts', async () => {
  const user = userEvent.setup()
  const scriptedPreset = {
    ...preset,
    extensions: {
      ...preset.extensions,
      tavern_helper: {
        scripts: [{ type: 'script', enabled: true, content: 'window.fetch' }],
      },
    },
  }
  render(<Editor initialValue={JSON.stringify({ preset: scriptedPreset })} />)
  expect(
    screen.getByText(
      'Some enabled scripts cannot run here. Their files are preserved.'
    )
  ).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Script compatibility' }))
  expect(
    screen.getByText(
      'This script has a missing or duplicate identifier. Ask the author to correct the preset.'
    )
  ).toBeVisible()
  expect(screen.getByText('Preserved only · cannot run')).toBeVisible()
  await user.click(screen.getByRole('tab', { name: 'Macro values and time' }))
  expect(screen.getByRole('note')).toHaveTextContent(
    'Built-in macros run automatically'
  )
  expect(screen.getByRole('note')).toHaveTextContent('{{roll 1999999}}')
  const toggle = screen.getByRole('switch', {
    name: 'Enable native tool-text transport',
  })
  expect(toggle).toHaveAttribute('aria-checked', 'false')
  await user.click(toggle)
  expect(screen.getByLabelText('Transport tool name')).toHaveValue(
    'newapi_text'
  )
  expect(screen.getByLabelText('Transport text argument')).toHaveValue(
    'display_stream'
  )
  await user.clear(screen.getByLabelText('Transport tool name'))
  await user.type(screen.getByLabelText('Transport tool name'), 'custom_text')
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  const saved = JSON.parse(
    screen.getByLabelText('Saved config').textContent || '{}'
  )
  expect(saved.tool_text).toEqual({
    enabled: true,
    name: 'custom_text',
    argument: 'display_stream',
  })
  expect(saved.preset).toEqual(scriptedPreset)
})

const preset = {
  prompts: [
    {
      identifier: 'main',
      name: 'Main instruction',
      content: 'Full prompt text',
      role: 'system',
    },
    { identifier: 'history', name: 'Conversation', marker: true },
    {
      identifier: 'orphan',
      name: 'Unordered instruction',
      content: 'Optional',
    },
  ],
  prompt_order: [
    { character_id: 0, order: [{ identifier: 'main', enabled: false }] },
    {
      character_id: 100001,
      order: [
        { identifier: 'main', enabled: true },
        { identifier: 'history', enabled: false },
      ],
    },
  ],
  extensions: {
    regex_scripts: [
      {
        id: 'send',
        scriptName: 'Clean text',
        findRegex: 'clean',
        placement: [2],
      },
      {
        id: 'display',
        scriptName: 'Render panel',
        findRegex: 'panel',
        promptOnly: true,
        placement: [1],
      },
      {
        id: 'html',
        scriptName: 'HTML status panel',
        findRegex: 'status',
        markdownOnly: true,
        promptOnly: true,
        placement: [2],
        replaceString: '<div><style>.status{color:red}</style>$1</div>',
      },
      {
        id: 'display-html',
        scriptName: 'Tavern visual panel',
        markdownOnly: true,
        placement: [2],
      },
    ],
  },
}

test('conflicting regex copies keep both originals and require an explicit execution source', async () => {
  const rule = {
    id: 'r',
    scriptName: 'Clean',
    placement: [2],
    findRegex: 'top',
  }
  const config = {
    preset: {
      ...preset,
      extensions: {
        regex_scripts: [rule],
        SPreset: {
          RegexBinding: {
            regexes: [{ ...rule, findRegex: 'bound', disabled: true }],
          },
        },
      },
    },
  }
  const onChange = vi.fn()
  render(<PresetRegexSettings config={config} onChange={onChange} />)
  const toggle = screen.getByRole('switch', {
    name: 'Enable embedded regex scripts',
  })
  expect(toggle).toHaveAttribute('aria-disabled', 'true')
  await userEvent.click(toggle)
  expect(onChange).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'SPreset' }))
  expect(JSON.parse(onChange.mock.calls[0][0])).toEqual({
    ...config,
    regex_conflict_source: 'spreset',
  })
})

test('import opens both regex sources before choosing, without enabling either direction', async () => {
  const user = userEvent.setup()
  const rule = {
    id: 'history',
    scriptName: 'History',
    placement: [2],
    findRegex: 'basePattern',
  }
  const visual = {
    ...rule,
    id: 'visual',
    scriptName: 'Panel',
    markdownOnly: true,
  }
  const config = {
    preset: {
      ...preset,
      extensions: {
        regex_scripts: [{ ...rule, disabled: true }, visual],
        SPreset: {
          RegexBinding: {
            regexes: [
              { ...rule, findRegex: 'otherPattern', minDepth: 10 },
              { ...visual, disabled: true },
            ],
          },
        },
      },
    },
  }
  render(<Editor initialValue={JSON.stringify(config)} />)
  await user.click(
    screen.getByRole('button', { name: 'Compare regex sources' })
  )
  const dialog = within(
    await screen.findByRole('dialog', { name: 'Edit preset' })
  )
  expect(
    dialog.getByRole('tab', { name: 'Embedded regex scripts' })
  ).toHaveAttribute('aria-selected', 'true')
  const comparison = within(
    dialog.getByRole('region', { name: 'Compare regex sources' })
  )
  expect(comparison.getByText('Minimum depth: 10')).toBeVisible()
  expect(comparison.getByText('Excludes the current reply')).toBeVisible()
  expect(
    comparison.getAllByText('Tavern display only · not run on API messages')
  ).toHaveLength(2)
  const details = comparison.getByRole('button', {
    name: 'Compare JSON fields · History',
  })
  expect(details).toHaveAttribute('aria-expanded', 'false')
  await user.click(details)
  expect(comparison.getByText('"basePattern"')).toBeVisible()
  expect(comparison.getByText('"otherPattern"')).toBeVisible()
  const select = comparison.getByRole('button', { name: 'SPreset' })
  await user.click(select)
  expect(select).toHaveAttribute('aria-pressed', 'true')
  await user.click(dialog.getByRole('button', { name: 'Apply to channel' }))
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent ?? '')
  ).toEqual({
    ...config,
    regex_conflict_source: 'spreset',
  })
})

test('a depth-limited rule needs send enabled and can stop overriding the selected copy', async () => {
  const user = userEvent.setup()
  const rule = {
    id: 'history',
    scriptName: 'History',
    minDepth: 10,
    placement: [2],
    findRegex: 'text',
  }
  const config = {
    preset: {
      ...preset,
      extensions: {
        regex_scripts: [
          { ...rule, disabled: true },
          { ...rule, id: 'empty', scriptName: 'Empty', findRegex: '' },
        ],
        SPreset: { RegexBinding: { regexes: [rule] } },
      },
    },
    regex_conflict_source: 'spreset',
    enable_embedded_regex: true,
    regex_overrides: { history: false, empty: true },
  }
  render(<Editor initialValue={JSON.stringify(config)} />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('tab', { name: 'Embedded regex scripts' }))
  const history = screen.getByRole('switch', {
    name: 'Enable regex script History',
  })
  expect(history).toHaveAttribute('aria-disabled', 'true')
  await user.click(
    screen.getByRole('switch', { name: 'Enable embedded send-side regex' })
  )
  expect(history).not.toHaveAttribute('aria-disabled', 'true')
  expect(history).not.toBeChecked()
  expect(screen.getAllByText('With current switches: None')).toHaveLength(2)
  expect(
    screen.getByRole('switch', { name: 'Enable regex script Empty' })
  ).toHaveAttribute('aria-disabled', 'true')
  await user.click(
    screen.getByRole('button', { name: 'Use default · History' })
  )
  expect(history).toBeChecked()
  expect(screen.getByText('With current switches: Send')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'SillyTavern' }))
  expect(history).not.toBeChecked()
  await user.click(screen.getByRole('button', { name: 'SPreset' }))
  expect(history).toBeChecked()
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent ?? '')
  ).toEqual({
    ...config,
    enable_send_regex: true,
    regex_overrides: { empty: true },
  })
})

test('upgrade offers opt-in ID migration and ordering without changing the source', async () => {
  const old = JSON.stringify({ preset, entry_overrides: { main: false } })
  const incoming = structuredClone(preset)
  incoming.prompts[0].identifier = 'replacement'
  for (const group of incoming.prompt_order) {
    group.order[0].identifier = 'replacement'
  }
  const plan = await planPresetUpgrade(old, { preset: incoming })
  const apply = vi.fn()
  render(<PresetUpgradeDialog plan={plan} onClose={() => {}} onApply={apply} />)
  const user = userEvent.setup()
  const transfer = screen.getByRole('checkbox', {
    name: /Transfer switches and groups/,
  })
  expect(transfer).not.toBeChecked()
  await user.click(transfer)
  await user.click(
    screen.getByRole('checkbox', { name: /Keep the current order/ })
  )
  await user.click(screen.getByRole('button', { name: 'Apply' }))
  expect(apply.mock.calls[0][0].entry_overrides).toEqual({ replacement: false })
  expect(apply.mock.calls[0][0].preset).toEqual(incoming)
})

test('upgrading without history requires an explicit choice and allows entry exceptions', async () => {
  const user = userEvent.setup()
  const next = {
    preset: {
      ...preset,
      prompts: preset.prompts.map((p) =>
        p.marker ? p : { ...p, content: 'incoming' }
      ),
    },
  }
  const plan = await planPresetUpgrade(JSON.stringify({ preset }), next)
  const apply = vi.fn()
  render(<PresetUpgradeDialog plan={plan} onClose={() => {}} onApply={apply} />)
  const confirm = screen.getByRole('button', { name: 'Apply' })
  expect(confirm).toBeDisabled()
  const main = within(
    screen.getByRole('radiogroup', { name: 'Main instruction' })
  )
  await user.click(main.getByRole('radio', { name: 'Keep current version' }))
  await user.click(
    screen.getByRole('button', { name: /Use incoming for unresolved entries/ })
  )
  await user.click(confirm)
  expect(
    apply.mock.calls[0][0].preset.prompts.map(
      (p: { content: string }) => p.content
    )
  ).toContain('Full prompt text')
  expect(
    apply.mock.calls[0][0].preset.prompts.map(
      (p: { content: string }) => p.content
    )
  ).toContain('incoming')
})

test('an upgrade with a repeated ID that loses its active copy asks before applying', async () => {
  const user = userEvent.setup()
  const script = {
    id: 'report',
    type: 'script',
    enabled: true,
    name: 'Reader',
    content: 'const a=1',
  }
  const raw = (enabled: boolean) => ({
    preset: {
      ...preset,
      extensions: {
        tavern_helper: {
          scripts: [
            { ...script, enabled },
            { ...script, enabled: false },
          ],
        },
      },
    },
  })
  const plan = await planPresetUpgrade(JSON.stringify(raw(true)), raw(false))
  const apply = vi.fn()
  render(<PresetUpgradeDialog plan={plan} onClose={vi.fn()} onApply={apply} />)
  const dialog = within(screen.getByRole('alertdialog'))
  const confirm = dialog.getByRole('button', { name: 'Apply' })
  expect(confirm).toBeDisabled()
  expect(dialog.getByText('report')).toBeVisible()
  await user.click(
    dialog.getByRole('checkbox', { name: 'Continue with these scripts off' })
  )
  await user.click(confirm)
  expect(apply.mock.calls[0][0].preset).toEqual(raw(false).preset)
})

test('upgrade requires a decision for unknown variables and explicit acceptance for removed fields', async () => {
  const user = userEvent.setup()
  const current = {
    ...preset,
    extensions: {
      tavern_helper: {
        variables: { mood: 'private preference', obsolete: 42 },
      },
    },
  }
  const incoming = {
    ...preset,
    extensions: { tavern_helper: { variables: { mood: 'default tone' } } },
  }
  const plan = await planPresetUpgrade(JSON.stringify({ preset: current }), {
    preset: incoming,
  })
  const apply = vi.fn()
  render(<PresetUpgradeDialog plan={plan} onApply={apply} onClose={() => {}} />)
  const button = screen.getByRole('button', { name: 'Apply' })
  expect(button).toBeDisabled()
  expect(screen.queryByText(/private preference/)).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Show variable values' }))
  expect(screen.getByText(/private preference/)).toBeVisible()
  await user.click(screen.getByRole('radio', { name: /Current value/ }))
  expect(button).toBeDisabled()
  await user.click(
    screen.getByRole('checkbox', {
      name: /Continue without these local values/,
    })
  )
  await user.click(button)
  expect(
    apply.mock.calls[0][0].preset.extensions.tavern_helper.variables
  ).toEqual({ mood: 'private preference' })
})

test('a script edit alongside variable changes still warns without revealing the values', async () => {
  const config = (content: string, tone: string) =>
    JSON.stringify({
      script_runtime: 'tavern-v1',
      preset: {
        ...preset,
        extensions: {
          tavern_helper: {
            scripts: [
              {
                id: 'reader',
                name: 'Reader',
                type: 'script',
                enabled: true,
                content,
                data: { tone },
              },
            ],
          },
        },
      },
    })
  render(
    <SillyTavernPresetEditor
      savedValue={config('const v=1', 'old private value')}
      value={config('const v=2', 'new private value')}
      onChange={vi.fn()}
    />
  )
  await userEvent.click(screen.getByText('Compared with saved preset'))
  expect(screen.getByText('Reader · reader · tone')).toBeVisible()
  expect(screen.getByText('Preset script')).toBeVisible()
  expect(screen.queryByText(/private value/)).toBeNull()
})

test('upgrade compares effective switches and entry removal without printing the prompt or applying changes', async () => {
  const savedValue = JSON.stringify({ preset })
  const next = JSON.stringify({
    preset: { ...preset, prompts: preset.prompts.slice(0, 2) },
    entry_overrides: { main: false },
  })
  const onChange = vi.fn()
  const view = render(
    <SillyTavernPresetEditor
      savedValue={savedValue}
      value={next}
      onChange={onChange}
    />
  )
  await userEvent.click(screen.getByText('Compared with saved preset'))
  expect(screen.getByText('Main instruction')).toBeVisible()
  expect(screen.getByText('Unordered instruction')).toBeVisible()
  expect(screen.queryByText('Full prompt text')).toBeNull()
  expect(onChange).not.toHaveBeenCalled()
  view.rerender(
    <SillyTavernPresetEditor
      savedValue={next}
      value={next}
      onChange={onChange}
    />
  )
  expect(screen.queryByText('Compared with saved preset')).toBeNull()
})

function Editor(props: {
  disabled?: boolean
  initialValue?: string
  fileReport?: ScriptFileReport
}) {
  const [report, setReport] = useState(props.fileReport)
  const [value, setValue] = useState(
    props.initialValue ?? JSON.stringify({ preset })
  )
  return (
    <>
      <SillyTavernPresetEditor
        fileReport={report}
        onFileReport={setReport}
        value={value}
        onChange={setValue}
        disabled={props.disabled}
      />
      <output aria-label='Saved config'>{value}</output>
    </>
  )
}

function textPanelConfig(body: string, list = false) {
  const variables = [
    { name: 'tone', displayName: 'Tone' },
    {
      name: 'length',
      displayName: 'Words',
      kind: 'integer',
      pattern: { source: 'Min\\s*(\\d+)\\s*words' },
    },
    ...(list
      ? [
          {
            name: 'extra',
            displayName: 'Extra',
            kind: 'block',
            appendTo: {
              marker: '{{//custom}}',
              before: '</terms>',
              linePrefix: '- ',
            },
          },
        ]
      : []),
  ]
  const profile = {
    configurablePrompts: [
      { key: 'settings', stableId: 'settings-id', variables },
    ],
    onboardingSteps: variables.map((v) => ({
      type: 'question',
      inputType: 'textarea',
      id: v.name,
      title: v.displayName,
      seedFromPromptVariable: { promptKey: 'settings', variable: v.name },
    })),
    configurationRules: variables.map((v) => ({
      actions: [
        {
          type: 'setPromptVariable',
          promptId: 'settings',
          variable: v.name,
          value: { fromAnswer: v.name },
        },
      ],
    })),
  }
  return {
    preset: {
      prompts: [
        { identifier: 'settings-id', name: 'Editor settings', content: body },
      ],
      prompt_order: [
        { order: [{ identifier: 'settings-id', enabled: false }] },
      ],
      extensions: {
        tavern_helper: {
          scripts: [
            {
              type: 'script',
              enabled: true,
              name: 'Fixture',
              content: `const profile=${JSON.stringify(profile)}`,
            },
          ],
        },
      },
    },
  }
}
test('field conflicts require a choice but retain other personal values in the new template', async () => {
  const user = userEvent.setup()
  const initial = textPanelConfig('{{setvar::tone::gentle}}\nMin 100 words')
  const base = (await planPresetUpgrade('', initial)).candidate
  const local = {
    ...base,
    ...textPanelConfig('{{setvar::tone::direct}}\nMin 750 words'),
  }
  const incoming = textPanelConfig('{{setvar::tone::calm}}\nNew: Min 100 words')
  const plan = await planPresetUpgrade(JSON.stringify(local), incoming)
  const apply = vi.fn()
  render(<PresetUpgradeDialog plan={plan} onClose={() => {}} onApply={apply} />)
  const confirm = screen.getByRole('button', { name: 'Apply' })
  expect(confirm).toBeDisabled()
  expect(screen.getByRole('radio', { name: /750/ })).toBeChecked()
  await user.click(screen.getByRole('radio', { name: /calm/ }))
  await user.click(confirm)
  expect(apply.mock.calls[0][0].preset).toEqual(
    textPanelConfig('{{setvar::tone::calm}}\nNew: Min 750 words').preset
  )
})
test('text shortcuts edit only the selected field, validate before applying and reopen with the saved value', async () => {
  const user = userEvent.setup()
  const original = '{{setvar::tone::gentle}}{{//comment}}\nMin 100 words'
  render(<Editor initialValue={JSON.stringify(textPanelConfig(original))} />)
  const button = (name: string) => screen.getByRole('button', { name })
  await user.click(button('Edit preset'))
  expect(
    screen.getByRole('region', { name: 'Editable text' })
  ).toHaveTextContent('Disabled')
  await user.click(button('Edit · Words'))
  const words = screen.getByRole('textbox', { name: 'Words' })
  expect(words).toHaveValue('100')
  await waitFor(() => expect(words).toHaveFocus())
  await user.clear(words)
  await user.type(words, '0')
  expect(words).toHaveAttribute('aria-invalid', 'true')
  expect(button('Apply changes')).toBeDisabled()
  await user.clear(words)
  await user.type(words, '400')
  await user.click(button('Apply changes'))
  await user.click(button('Edit · Tone'))
  const tone = screen.getByRole('textbox', { name: 'Tone' })
  await user.clear(tone)
  await user.type(tone, 'direct')
  await user.click(button('Apply changes'))
  await waitFor(() => expect(button('Edit · Tone')).toHaveFocus())
  button('Undo · Tone').focus()
  await user.keyboard('{Enter}')
  expect(button('Edit · Tone')).toHaveFocus()
  expect(button('Edit · Tone')).toHaveClass('min-h-11')
  expect(button('Undo · Words')).toHaveClass('min-h-11')
  await user.click(button('Apply to channel'))
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent ?? '')
  ).toEqual(textPanelConfig(original.replace('100', '400')))
  await user.click(button('Edit preset'))
  await user.click(button('Edit · Words'))
  expect(screen.getByRole('textbox', { name: 'Words' })).toHaveValue('400')
  expect(button('Apply changes')).toHaveClass('min-h-11')
  await user.keyboard('{Escape}')
  await waitFor(() =>
    expect(screen.queryByRole('textbox', { name: 'Words' })).toBeNull()
  )
  expect(screen.queryByRole('button', { name: 'Undo · Words' })).toBeNull()
  await waitFor(() => expect(button('Edit · Words')).toHaveFocus())
})
test('list validation keeps the cursor until the user selects the first offending marker, then updates in place', async () => {
  const user = userEvent.setup()
  const initial = textPanelConfig('<terms>\n- original\n</terms>', true)
  render(<Editor initialValue={JSON.stringify(initial)} />)
  const button = (name: string) => screen.getByRole('button', { name })
  await user.click(button('Edit preset'))
  await user.click(button('Edit · Extra'))
  const field = screen.getByRole<HTMLTextAreaElement>('textbox', {
    name: 'Extra',
  })
  await user.click(field)
  const input = '😀\nsecond </terms>\nthird {'
  await user.paste(input)
  expect(field).toHaveFocus()
  expect(field.selectionStart).toBe(input.length)
  expect(field).toHaveAccessibleDescription('Line 2: Remove the template tag.')
  const error = screen.getByRole('alert')
  expect(error.closest('[data-slot="dialog-footer"]')).not.toBeNull()
  expect(button('Apply changes')).toBeDisabled()
  await user.click(button('Select issue'))
  expect(field).toHaveFocus()
  expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe(
    '</terms>'
  )
  await user.keyboard('{Backspace}')
  expect(field).toHaveAccessibleDescription('Line 3: Remove curly braces.')
  await user.click(button('Select issue'))
  await user.keyboard('{Backspace}')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(button('Apply changes')).toBeEnabled()
  await user.keyboard('{Escape}')
  await user.click(button('Edit · Extra'))
  expect(screen.getByRole('textbox', { name: 'Extra' })).toHaveValue('')
})

test('broken field stays read-only with a path to the original entry', async () => {
  const user = userEvent.setup()
  render(
    <Editor initialValue={JSON.stringify(textPanelConfig('Min 100 words'))} />
  )
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.type(screen.getByRole('searchbox', { name: 'Search' }), 'Tone')
  expect(screen.getByRole('button', { name: 'Edit · Tone' })).toBeDisabled()
  await user.click(
    screen.getByRole('button', { name: 'Entry · Editor settings' })
  )
  expect(screen.getByLabelText('Prompt content')).toHaveValue('Min 100 words')
  await user.click(
    screen.getByRole('button', { name: 'Preset controls · Words' })
  )
  expect(screen.getByRole('searchbox', { name: 'Search' })).toHaveValue('Words')
  expect(screen.getByRole('button', { name: 'Edit · Words' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Edit · Tone' })).toBeNull()
})

test.each(['undo', 'filtered undo', 'manual override'])(
  'linked options preserve edits and return focus after %s',
  async (operation) => {
    const user = userEvent.setup()
    const content = `const configurablePrompts=[{key:'brief',stableId:'a'},{key:'full',stableId:'b'},{key:'example',stableId:'c'}]
  const onboardingSteps=[{type:'question',id:'mode',title:'Length',inputType:'single',options:[{id:'short',label:'Brief'},{id:'long',label:'Detailed'}]}]
  const configurationRules=[
    {id:'baseline',actions:[{type:'setPromptEnabled',promptId:'brief',enabled:false},{type:'setPromptEnabled',promptId:'full',enabled:false},{type:'setPromptEnabled',promptId:'example',enabled:false}]},
    {when:{mode:'short'},actions:[{type:'setPromptEnabled',promptId:'brief',enabled:true}]},
    {when:{mode:'long'},actions:[{type:'setPromptEnabled',promptId:'full',enabled:true},{type:'setPromptEnabled',promptId:'example',enabled:true}]}
  ]; const profile={configurablePrompts,onboardingSteps,configurationRules};throw Error('DO NOT RUN')`
    const prompts = ['a', 'b', 'c', 'd'].map((identifier, i) => ({
      identifier,
      name: ['Outline', 'Body', 'Example', 'Notes'][i],
      content: identifier === 'd' ? '<<<|catgodml|menu:Extra:Notes>>>' : 'item',
    }))
    const initial = {
      preset: {
        prompts,
        prompt_order: [
          {
            order: prompts.map((p) => ({
              identifier: p.identifier,
              enabled: false,
            })),
          },
        ],
        extensions: {
          tavern_helper: {
            scripts: [
              { type: 'script', enabled: true, name: 'Fixture', content },
            ],
          },
        },
      },
      entry_overrides: { a: true },
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Editor initialValue={JSON.stringify(initial)} />
      </QueryClientProvider>
    )
    await user.click(screen.getByRole('button', { name: 'Edit preset' }))
    const detailed = () => screen.getByRole('button', { name: 'Detailed' })
    expect(screen.getByRole('button', { name: 'Brief' })).toBeDisabled()
    const search = screen.getByRole('searchbox', { name: 'Search' })
    await user.type(search, 'Example')
    await user.click(detailed())
    const preview = await screen.findByRole('alertdialog')
    expect(preview).toHaveClass('grid-rows-[auto_minmax(0,1fr)_auto]')
    expect(within(preview).getByRole('list')).toHaveClass(
      'min-h-0',
      'overflow-y-auto'
    )
    for (const label of ['Outline', 'Example', 'Body']) {
      expect(within(preview).getByText(label)).toBeVisible()
    }
    expect(within(preview).queryByText('Notes')).toBeNull()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(detailed()).toHaveFocus())
    expect(detailed()).toBeEnabled()
    expect(detailed()).toHaveAttribute('aria-pressed', 'false')
    await user.keyboard('{Enter}')
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Apply changes',
      })
    )
    await waitFor(() => expect(detailed()).toBeDisabled())
    expect(detailed()).toHaveAttribute('aria-pressed', 'true')
    const undo = () => screen.getByRole('button', { name: 'Undo · Detailed' })
    await waitFor(() => expect(undo()).toHaveFocus())
    expect(undo()).toHaveClass('min-h-11')
    await user.click(screen.getByRole('button', { name: 'Clear search' }))
    await user.click(screen.getByRole('switch', { name: 'Notes' }))
    if (operation === 'manual override') {
      await user.click(screen.getByRole('tab', { name: 'Preset entries' }))
      await user.click(
        screen.getByRole('switch', { name: 'Enable preset entry Example' })
      )
      await user.click(screen.getByRole('tab', { name: 'Preset controls' }))
      expect(
        screen.queryByRole('button', { name: 'Undo · Detailed' })
      ).toBeNull()
      expect(detailed()).toBeEnabled()
      await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
      expect(
        JSON.parse(screen.getByLabelText('Saved config').textContent ?? '')
      ).toEqual({
        ...initial,
        entry_overrides: { a: false, b: true, c: false, d: true },
      })
      return
    }
    if (operation === 'filtered undo') {
      await user.type(search, 'Notes')
      expect(screen.queryByRole('button', { name: 'Detailed' })).toBeNull()
      await user.click(undo())
      expect(search).toHaveFocus()
      expect(search).toHaveValue('Notes')
    } else {
      await user.click(screen.getByRole('button', { name: 'Preview' }))
      await user.click(screen.getByRole('button', { name: 'Back' }))
      await user.click(undo())
      expect(detailed()).toBeEnabled()
      expect(detailed()).toHaveFocus()
    }
    await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
    expect(
      JSON.parse(screen.getByLabelText('Saved config').textContent ?? '')
    ).toEqual({ ...initial, entry_overrides: { a: true, d: true } })
  }
)

function toneMenu(names: string[]) {
  return {
    prompts: names.map((name) => ({
      identifier: name,
      name,
      content: `<<<|catgodml|radio:Tone:${name}>>>\n${name}`,
    })),
    prompt_order: [
      {
        character_id: 100001,
        order: names.map((identifier, i) => ({ identifier, enabled: i === 0 })),
      },
    ],
  }
}

test('clearing a choice records an explicit off decision for the entire group', async () => {
  const user = userEvent.setup()
  render(
    <Editor
      initialValue={JSON.stringify({ preset: toneMenu(['Bright', 'Calm']) })}
    />
  )
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('button', { name: 'Clear selection' }))
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent ?? '')
      .entry_overrides
  ).toEqual({ Bright: false, Calm: false })
})

test('upgrade presents the local and new choices; following the preset releases only this group', async () => {
  const user = userEvent.setup()
  const initial = await planPresetUpgrade('', {
    preset: toneMenu(['Bright', 'Calm']),
  })
  const switches = { Bright: false, Calm: true, other: false }
  const plan = await planPresetUpgrade(
    JSON.stringify({ ...initial.candidate, entry_overrides: switches }),
    {
      preset: toneMenu(['Quiet', 'Bright', 'Calm']),
      entry_overrides: switches,
    }
  )
  const apply = vi.fn()
  render(<PresetUpgradeDialog plan={plan} onApply={apply} onClose={vi.fn()} />)
  const group = within(screen.getByRole('radiogroup', { name: 'Tone' }))
  expect(group.getByRole('radio', { name: /Calm/ })).toBeChecked()
  await user.click(group.getByRole('radio', { name: /Quiet/ }))
  await user.click(screen.getByRole('button', { name: 'Apply' }))
  expect(apply.mock.calls[0][0].entry_overrides).toEqual({ other: false })
  expect(plan.candidate.entry_overrides).toEqual({ ...switches, Quiet: false })
})

test('splitting a cleared group explains the new selection without silently reactivating it', async () => {
  const user = userEvent.setup()
  const initial = await planPresetUpgrade('', {
    preset: toneMenu(['Bright', 'Calm', 'Light']),
  })
  const switches = { Bright: false, Calm: false, Light: false }
  const incoming = toneMenu(['Quiet', 'Bright', 'Calm', 'Light'])
  incoming.prompts[3].content = '<<<|catgodml|radio:Other:Light>>>\nLight'
  const plan = await planPresetUpgrade(
    JSON.stringify({ ...initial.candidate, entry_overrides: switches }),
    { preset: incoming, entry_overrides: switches }
  )
  const apply = vi.fn()
  render(<PresetUpgradeDialog plan={plan} onApply={apply} onClose={vi.fn()} />)
  const confirm = screen.getByRole('button', { name: 'Apply' })
  expect(confirm).toBeDisabled()
  expect(screen.getByText(/Previously off/)).toHaveTextContent(/Tone/)
  expect(screen.queryByText(/Multiple active entries/)).toBeNull()
  await user.click(screen.getByRole('radio', { name: 'Off' }))
  await user.click(confirm)
  expect(apply.mock.calls[0][0].entry_overrides).toEqual({
    ...switches,
    Quiet: false,
  })
})

test('restoring an old active choice requires an explicit choice and changing the entry decision recomputes the result', async () => {
  const user = userEvent.setup()
  const initial = await planPresetUpgrade('', {
    preset: toneMenu(['Bright', 'Calm']),
  })
  const saved = JSON.stringify({
    ...initial.candidate,
    entry_overrides: { Bright: false, Calm: true },
  })
  const plan = await planPresetUpgrade(saved, {
    preset: toneMenu(['Quiet', 'Bright']),
    entry_overrides: { Bright: false },
  })
  const apply = vi.fn()
  render(<PresetUpgradeDialog plan={plan} onApply={apply} onClose={vi.fn()} />)
  const confirm = screen.getByRole('button', { name: 'Apply' })
  const restore = screen.getByRole('radio', { name: 'Keep current version' })
  await user.click(restore)
  expect(confirm).toBeDisabled()
  const group = screen.getByRole('radiogroup', { name: 'Tone' })
  expect(group).toHaveAttribute('aria-invalid', 'true')
  expect(within(group).queryByRole('radio', { checked: true })).toBeNull()
  await user.click(screen.getByRole('radio', { name: 'Accept deletion' }))
  expect(screen.queryByRole('radiogroup', { name: 'Tone' })).toBeNull()
  expect(confirm).toBeEnabled()
  await user.click(restore)
  await user.click(screen.getByRole('radio', { name: /Calm/ }))
  expect(confirm).toBeEnabled()
  await user.click(confirm)
  expect(apply.mock.calls[0][0].entry_overrides).toEqual({
    Bright: false,
    Calm: true,
    Quiet: false,
  })
})

test('declared controls open first and edit the same switches as the entry list', async () => {
  const user = userEvent.setup()
  const prompts = ['Bright', 'Calm'].map((name) => ({
    identifier: name,
    name,
    content: `<<<|catgodml|radio:Tone:${name}>>>\n${name}`,
  }))
  const initialValue = JSON.stringify({
    preset: {
      prompts,
      prompt_order: [
        {
          order: prompts.map((p) => ({
            identifier: p.name,
            enabled: p.name === 'Bright',
          })),
        },
      ],
    },
  })
  render(<Editor initialValue={initialValue} />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  expect(screen.getByRole('radio', { name: 'Bright' })).toBeChecked()
  await user.click(screen.getByRole('radio', { name: 'Calm' }))
  await user.click(screen.getByRole('button', { name: 'Edit · Calm' }))
  expect(
    screen.getByRole('switch', { name: 'Enable preset entry Bright' })
  ).not.toBeChecked()
  expect(
    screen.getByRole('switch', { name: 'Enable preset entry Calm' })
  ).toBeChecked()
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent ?? '')
  ).toMatchObject({
    entry_overrides: { Bright: false, Calm: true },
    preset: { prompts },
  })
})

test('control search survives editing and preview; restoring a group keeps other pending changes', async () => {
  const user = userEvent.setup()
  const prompts = ['Tone', 'Detail'].map((name) => ({
    identifier: name,
    name,
    content: `<<<|catgodml|menu:${name}:${name}>>>\n${name}`,
  }))
  const initialValue = JSON.stringify({
    preset: {
      prompts,
      prompt_order: [
        { order: prompts.map((p) => ({ identifier: p.name, enabled: false })) },
      ],
    },
    entry_overrides: { Tone: true },
  })
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Editor initialValue={initialValue} />
    </QueryClientProvider>
  )
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('switch', { name: 'Detail' }))
  await user.type(screen.getByRole('searchbox', { name: 'Search' }), 'Ton')
  await user.click(screen.getByRole('switch', { name: 'Tone' }))
  await user.click(screen.getByRole('button', { name: 'Edit · Tone' }))
  await user.click(screen.getByRole('tab', { name: 'Preset controls' }))
  expect(screen.getByRole('searchbox', { name: 'Search' })).toHaveValue('Ton')
  await user.click(screen.getByRole('button', { name: 'Preview' }))
  expect(screen.getByText('Compared with editor opening')).toBeVisible()
  expect(within(screen.getByRole('tabpanel')).getByText('Detail')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Back' }))
  await user.click(screen.getByRole('button', { name: 'Undo · Tone' }))
  expect(screen.getByRole('switch', { name: 'Tone' })).toBeChecked()
  expect(screen.getByRole('searchbox', { name: 'Search' })).toHaveValue('Ton')
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent ?? '')
  ).toEqual({
    preset: {
      prompts,
      prompt_order: [
        { order: prompts.map((p) => ({ identifier: p.name, enabled: false })) },
      ],
    },
    entry_overrides: { Tone: true, Detail: true },
  })
})

test('narrow editor exposes the section picker and preview without horizontal scrolling', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  const nav = screen.getByRole('navigation', { name: 'Preset settings' })
  expect(
    screen.getByRole('dialog', { name: 'Edit preset' }).children[1]
  ).toHaveClass('mx-0', 'overflow-hidden')
  const picker = within(nav).getByRole('combobox', { name: 'More' })
  expect(
    within(nav).getByRole('button', { name: 'Preset entries' })
  ).toHaveClass('aria-pressed:underline')
  expect(
    within(nav).getByRole('button', { name: 'Preset entries' })
  ).toHaveAttribute('aria-pressed', 'true')
  await user.click(within(nav).getByRole('button', { name: 'Preset controls' }))
  expect(screen.getByRole('searchbox', { name: 'Search' })).toBeVisible()
  await user.click(within(nav).getByRole('button', { name: 'Preset entries' }))
  expect(screen.getByRole('textbox', { name: 'Prompt content' })).toBeVisible()
  await chooseSelectOption(user, picker, 'Generation parameters')
  expect(picker).toHaveTextContent('Generation parameters')
  expect(picker).toHaveClass('underline')
  expect(within(picker).getByText('Generation parameters')).toHaveClass(
    'whitespace-normal'
  )
  expect(screen.getByRole('spinbutton', { name: 'Seed' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Preview' })).toBeEnabled()
})

test('a quick menu can search by original name, undo one group and open a multi-mode entry without running scripts', async () => {
  const user = userEvent.setup()
  const content = `(async function(){
    const ui={QUICK_TOGGLE_IDS:[{id:'main',name:'Summary'},{id:'orphan',name:'Modes'}],SELECT_GROUPS:[],KILL_TOGGLES:[],CUSTOM_EDIT_IDS:[]};
    function novelGetConflictToggleId(){return "orphan"}
    function createFoxStrategyTriSwitch(){}
    function createToggleSwitch(e){return ()=>togglePromptById(e,true)}
    async function togglePromptById(e,t){await updatePresetWith("in_use",n=>{const o=n.prompts.find(t=>t.id===e||t.identifier===e);if(o)o.enabled=t;return n})}
    for(const e of ui.QUICK_TOGGLE_IDS){if(e.id===novelGetConflictToggleId()){createFoxStrategyTriSwitch();continue}createToggleSwitch(e.id)}
  })();`
  const input = {
    preset: {
      ...preset,
      extensions: {
        tavern_helper: {
          scripts: [
            {
              id: 'panel',
              type: 'script',
              enabled: true,
              name: 'Menu',
              content,
            },
          ],
        },
      },
    },
  }
  const post = vi.spyOn(api, 'post')
  render(<Editor initialValue={JSON.stringify(input)} />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  const dialog = within(screen.getByRole('dialog', { name: 'Edit preset' }))
  const search = dialog.getByRole('searchbox')
  expect(dialog.queryByRole('switch', { name: 'Modes' })).toBeNull()
  await user.type(search, 'Main instruction')
  expect(dialog.queryByRole('button', { name: 'Edit · Modes' })).toBeNull()
  const toggle = dialog.getByRole('switch', { name: 'Summary' })
  expect(toggle).toBeChecked()
  await user.click(toggle)
  await user.click(dialog.getByRole('button', { name: 'Undo · Quick options' }))
  expect(toggle).toBeChecked()
  await user.clear(search)
  await user.click(dialog.getByRole('button', { name: 'Edit · Modes' }))
  expect(dialog.getByRole('textbox', { name: 'Prompt content' })).toHaveValue(
    'Optional'
  )
  expect(post).not.toHaveBeenCalled()
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent || '{}')
  ).toEqual(input)
})

function categoryFixture() {
  const content = `;(function(){
    var REORG_V3={groups:[{name:'Pacing',slug:'pace',items:['Slow','Fast','Note']},{name:'Extras',slug:'misc',items:['Flag','Missing row','Managed']}]};
    var RADIO_RULES={pace:{def:true,partial:true,cluster:function(name){
      var n=normText(name);if(n.indexOf('Slow')===0||n.indexOf('Fast')===0)return 'speed';return '';
    },clusterLabel:{speed:'Speed'}}};
    var RADIO_EXEMPT=[];var EXCLUSIVE_PAIRS=[];
    var promptEntries={mode:{id:'managed',name:'Managed',aliases:[]}};var CONDITIONAL_RULES=[];
    function radioSiblingsToClose(row,slug){var cluster=radioClusterOf(slug,row.name);if(radioIsExempt(r))return;if(radioClusterOf(slug,r.name)!==cluster)return;out.push(r)}
    function applyRadioExclusive(row,slug){var sibs=radioSiblingsToClose(row,slug)||[];var rows=[row].concat(sibs);rows.forEach(function(r){desired[r.id]=(r===row)});return PresetAdapter.applyEnabledEntries(entries,desired)}
  })();`
  const prompts = ['Slow', 'Fast', 'Note', 'Flag', 'Managed'].map((name) => ({
    identifier: name.toLowerCase(),
    name,
    content: 'text',
  }))
  return {
    preset: {
      prompts,
      prompt_order: [
        {
          character_id: 100001,
          order: prompts.map((p) => ({
            identifier: p.identifier,
            enabled: p.name === 'Slow',
          })),
        },
      ],
      extensions: {
        tavern_helper: {
          scripts: [{ type: 'script', id: 'menu', enabled: true, content }],
        },
      },
    },
  }
}

test('category controls precede variables and group management; the variables shortcut opens its destination', async () => {
  const user = userEvent.setup()
  const input = categoryFixture()
  Object.assign(input.preset.extensions.tavern_helper, {
    variables: { offset: 5 },
  })
  render(<Editor initialValue={JSON.stringify(input)} />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  const panel = within(screen.getByRole('tabpanel'))
  const speed = panel.getByRole('combobox', { name: 'Pacing · Speed' })
  const variables = panel.getByText('Preset variables', { selector: 'summary' })
  const add = panel.getByText('Add group', { selector: 'summary' })
  expect(
    speed.compareDocumentPosition(variables) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()
  expect(
    variables.compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()
  const shortcut = panel.getByRole('button', { name: 'Variables' })
  await user.click(shortcut)
  expect(variables).toHaveFocus()
  expect(panel.getByRole('spinbutton', { name: 'offset' })).toBeVisible()
  expect(panel.getByRole('searchbox')).toHaveValue('')
  expect(speed).toHaveTextContent('Slow')
})

test('clearing a cross-category search restores the selected category and search focus', async () => {
  const user = userEvent.setup()
  render(<Editor initialValue={JSON.stringify(categoryFixture())} />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  const panel = within(screen.getByRole('tabpanel'))
  const category = panel.getByRole('combobox', { name: 'Category' })
  await chooseSelectOption(user, category, 'Extras')
  const search = panel.getByRole('searchbox')
  await user.type(search, 'Slow')
  expect(panel.getByRole('combobox', { name: 'Pacing · Speed' })).toBeVisible()
  await user.click(panel.getByRole('button', { name: 'Clear search' }))
  expect(search).toHaveFocus()
  expect(category).toHaveTextContent('Extras')
  expect(panel.getByRole('switch', { name: 'Flag' })).toBeVisible()
})

test('named categories show the appropriate switches, explain missing entries and preserve independent changes on undo', async () => {
  const user = userEvent.setup()
  const input = categoryFixture()
  render(<Editor initialValue={JSON.stringify(input)} />)
  const button = (name: string) => screen.getByRole('button', { name })
  await user.click(button('Edit preset'))
  const speed = () => screen.getByRole('combobox', { name: 'Pacing · Speed' })
  expect(speed()).toHaveTextContent('Slow')
  await user.click(screen.getByRole('switch', { name: 'Note' }))
  await chooseSelectOption(user, speed(), 'Fast')
  await user.click(button('Undo · Pacing · Speed'))
  expect(speed()).toHaveTextContent('Slow')
  expect(screen.getByRole('switch', { name: 'Note' })).toBeChecked()
  const category = screen.getByRole('combobox', { name: 'Category' })
  await user.click(category)
  await user.click(await screen.findByRole('option', { name: 'Extras' }))
  expect(screen.getByText('Missing row')).toBeVisible()
  expect(screen.queryByRole('switch', { name: 'Managed' })).toBeNull()
  await user.click(screen.getByRole('switch', { name: 'Flag' }))
  await user.type(screen.getByRole('searchbox'), 'Fast')
  await chooseSelectOption(user, speed(), 'Fast')
  await user.click(button('Apply to channel'))
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent ?? '')
  ).toEqual({
    ...input,
    entry_overrides: { flag: true, note: true, slow: false, fast: true },
  })
})

test('panel choices preserve off groups and changes to a shared custom field across search, clear and undo', async () => {
  const user = userEvent.setup()
  const content = `(async function(){
    const ui={QUICK_TOGGLE_IDS:[{id:'orphan',name:'Modes'}],SELECT_GROUPS:[{label:'Length',options:[{id:'tiny',name:'Tiny'},{id:'mine',name:'Personal'}]}],KILL_TOGGLES:[],CUSTOM_EDIT_IDS:[{id:'mine',name:'Length note',knownVar:'note'}]};
    function novelGetConflictToggleId(){return "orphan"}
    function createFoxStrategyTriSwitch(){}
    function createToggleSwitch(e){return ()=>togglePromptById(e,true)}
    async function togglePromptById(e,t){await updatePresetWith("in_use",n=>{const o=n.prompts.find(t=>t.id===e||t.identifier===e);if(o)o.enabled=t;return n})}
    for(const e of ui.QUICK_TOGGLE_IDS){createToggleSwitch(e.id)}
    for(const e of ui.SELECT_GROUPS){const o=R.createElement("select");o.onchange=async()=>{await selectPromptInGroup(e,o.value)}}
    async function selectPromptInGroup(e,t){await updatePresetWith("in_use",n=>{const o=t===Je;for(const a of e.options){const e=n.prompts.find(e=>e.id===a.id||e.identifier===a.id);if(e)e.enabled=!o&&a.id===t}return n})}
    for(const e of ui.CUSTOM_EDIT_IDS){const t=R.createElement("button");t.onclick=()=>openCustomEditPanel(e.id,e.name,e.knownVar||"")}
    function openCustomEditPanel(e,t,n=""){const a=getPromptContentByRef(e);const r=n||detectFirstSetvarName(a);const o=replaceSetvarInner(a,r,t);setPromptContentByRef(e,o)}
  })();`
  const input = {
    preset: {
      ...preset,
      prompts: [
        ...preset.prompts,
        { identifier: 'tiny', name: 'Short entry', content: 'short' },
        {
          identifier: 'mine',
          name: 'Local length',
          content: '{{setvar::note::\nold\n}}',
        },
      ],
      extensions: {
        tavern_helper: {
          scripts: [{ type: 'script', id: 'menu', enabled: true, content }],
        },
      },
    },
  }
  render(<Editor initialValue={JSON.stringify(input)} />)
  const button = (name: string) => screen.getByRole('button', { name })
  await user.click(button('Edit preset'))
  const choice = () => screen.getByRole('combobox', { name: 'Length' })
  await user.click(button('Preset choices'))
  expect(choice()).toHaveTextContent('Off')
  await user.click(button('Editable text'))
  expect(screen.queryByRole('combobox', { name: 'Length' })).toBeNull()
  await user.click(button('Edit · Length note'))
  const box = screen.getByRole('textbox', { name: 'Length note' })
  expect(box).toHaveValue('old')
  await user.clear(box)
  await user.type(box, 'new')
  await user.click(button('Apply changes'))
  await user.click(button('Preset choices'))
  expect(choice()).toHaveTextContent('Off')
  await user.type(screen.getByRole('searchbox'), 'Short entry')
  await chooseSelectOption(user, choice(), 'Personal')
  expect(choice()).toHaveTextContent('Personal')
  await chooseSelectOption(user, choice(), 'Off')
  expect(choice()).toHaveTextContent('Off')
  await user.click(button('Undo · Length'))
  await user.click(button('Apply to channel'))
  input.preset.prompts[preset.prompts.length + 1].content =
    '{{setvar::note::\nnew\n}}'
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent ?? '')
  ).toEqual(input)
})

test('search limits independent undo to visible switches but keeps radio alternatives visible', async () => {
  const user = userEvent.setup()
  const prompts = ['Alpha', 'Beta', 'Short', 'Long'].map((name, index) => ({
    identifier: name,
    name,
    content: `<<<|catgodml|${index < 2 ? 'menu:Options' : 'radio:Style'}:${name}>>>\nText`,
  }))
  const raw = {
    prompts,
    prompt_order: [
      {
        order: prompts.map((p) => ({
          identifier: p.name,
          enabled: p.name === 'Long',
        })),
      },
    ],
  }
  render(<Editor initialValue={JSON.stringify({ preset: raw })} />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  const dialog = within(screen.getByRole('dialog', { name: 'Edit preset' }))
  const search = dialog.getByRole('searchbox')
  await user.click(dialog.getByRole('switch', { name: 'Alpha' }))
  await user.click(dialog.getByRole('switch', { name: 'Beta' }))
  await user.type(search, 'Alpha')
  expect(dialog.queryByRole('switch', { name: 'Beta' })).toBeNull()
  await user.click(dialog.getByRole('button', { name: 'Undo · Options' }))
  await user.clear(search)
  expect(dialog.getByRole('switch', { name: 'Beta' })).toBeChecked()
  expect(dialog.getByRole('switch', { name: 'Alpha' })).not.toBeChecked()
  await user.type(search, 'Short')
  expect(dialog.getByRole('radio', { name: 'Long' })).toBeChecked()
  await user.click(dialog.getByRole('radio', { name: 'Short' }))
  expect(dialog.getByRole('radio', { name: 'Long' })).not.toBeChecked()
})

test('browser actions inside enabled folders are disclosed without offering execution', async () => {
  const user = userEvent.setup()
  const item = {
    type: 'script',
    id: 'example',
    name: 'Browser menu',
    enabled: true,
    content: '',
    button: { enabled: true, buttons: [{ visible: true, name: 'Show panel' }] },
  }
  const initialValue = JSON.stringify({
    preset: {
      ...preset,
      extensions: {
        tavern_helper: {
          scripts: [{ type: 'folder', enabled: true, scripts: [item] }],
        },
      },
    },
  })
  render(<Editor initialValue={initialValue} />)
  expect(screen.getByText('Preset extras are off')).toBeVisible()
  expect(screen.getByText('Browser menu')).toBeVisible()
  expect(
    screen.queryByRole('button', { name: 'Enable and check scripts' })
  ).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('tab', { name: 'Preset controls' }))
  await user.type(screen.getByRole('searchbox', { name: 'Search' }), 'panel')
  expect(
    screen.getByText(/Browser-only buttons \(not executed\): Show panel/)
  ).toBeVisible()
  expect(screen.queryByText('No matching preset entries')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Show panel' })).toBeNull()
})

test('nested variables can be edited while extras are off without exposing character maps or enabling scripts', async () => {
  const user = userEvent.setup()
  const variables = {
    panel: {
      enabled: false,
      template: 'first\nsecond',
      _version: 1,
      items: [1],
    },
    st_tagfixer_chars: { 'private.png': { enabled: true } },
  }
  const value = {
    preset: { ...preset, extensions: { tavern_helper: { variables } } },
  }
  render(<Editor initialValue={JSON.stringify(value)} />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  const search = screen.getByRole('searchbox', { name: 'Search' })
  await user.type(search, 'panel')
  const editor = within(screen.getByRole('dialog', { name: 'Edit preset' }))
  expect(editor.queryByText(/private.png|_version/)).toBeNull()
  await user.clear(search)
  await user.type(search, 'private.png')
  expect(editor.getByText('No matching preset entries')).toBeVisible()
  await user.clear(search)
  await user.type(search, 'panel')
  expect(
    editor.getByText(/Editing these values does not enable scripts/)
  ).toBeVisible()
  const toggle = screen.getByRole('switch', { name: 'enabled' })
  await user.click(toggle)
  const field = screen.getByRole('textbox', { name: 'template' })
  expect(field).toHaveValue('first\nsecond')
  await user.type(field, '{enter}third')
  await user.click(screen.getByRole('button', { name: 'Reset · enabled' }))
  expect(toggle).not.toBeChecked()
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  variables.panel.template = 'first\nsecond\nthird'
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent ?? '')
  ).toEqual(value)
})

test('variable settings explain a blocked helper and open its compatibility details without enabling it', async () => {
  const user = userEvent.setup()
  const helper = {
    variables: { panel: { enabled: true } },
    scripts: [
      {
        id: 'large',
        type: 'script',
        enabled: true,
        content: 'x'.repeat(131073),
      },
    ],
  }
  const value = JSON.stringify({
    preset: { ...preset, extensions: { tavern_helper: helper } },
  })
  render(<Editor initialValue={value} />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  const editor = within(screen.getByRole('dialog', { name: 'Edit preset' }))
  expect(
    within(editor.getByRole('alert')).getByText(
      'Some enabled scripts cannot run here. Their files are preserved.'
    )
  ).toBeVisible()
  await user.type(editor.getByRole('searchbox'), 'panel')
  await user.click(editor.getByRole('switch', { name: 'enabled' }))
  await user.click(editor.getByRole('button', { name: 'Script compatibility' }))
  expect(
    editor.getByRole('tab', { name: 'Script compatibility' })
  ).toHaveAttribute('aria-selected', 'true')
  expect(editor.getByText('Current draft: preset extras off')).toBeVisible()
  await user.click(editor.getByRole('tab', { name: 'Preset controls' }))
  expect(editor.getByRole('switch', { name: 'enabled' })).not.toBeChecked()
  expect(screen.getByLabelText('Saved config').textContent).toBe(value)
})

test('a missing dependency stays visible from the edited variable until the file check succeeds', async () => {
  const user = userEvent.setup()
  const script = {
    id: 'filter',
    name: 'Filter',
    type: 'script',
    enabled: true,
    content: 'import "filter"',
  }
  const initialValue = JSON.stringify({
    preset: {
      ...preset,
      extensions: {
        tavern_helper: {
          variables: { panel: { active: true } },
          scripts: [script],
        },
      },
    },
  })
  const post = vi.spyOn(api, 'post')
  for (const failed of [true, false]) {
    post.mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          modules: failed ? {} : { filter: 'export default 1' },
          scripts: [
            {
              ...script,
              status: failed ? 'failed' : 'prepared',
              issues: failed ? [{ code: 'missing_module' }] : [],
            },
          ],
        },
      },
    })
  }
  render(<Editor initialValue={initialValue} />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  const editor = within(screen.getByRole('dialog', { name: 'Edit preset' }))
  const check = () =>
    user.click(editor.getByRole('button', { name: 'Check and download files' }))
  const controls = () =>
    user.click(editor.getByRole('tab', { name: 'Preset controls' }))
  await user.click(editor.getByRole('tab', { name: 'Script compatibility' }))
  await check()
  const files = within(editor.getByRole('list', { name: 'Preset scripts' }))
  expect(await files.findByText(/A required file is missing/)).toBeVisible()
  expect(files.getByText('Check failed')).toBeVisible()
  expect(files.getByText('Not used in this mode')).toBeVisible()
  await controls()
  await user.click(editor.getByRole('switch', { name: 'active' }))
  expect(
    within(editor.getByRole('alert')).getByText(/A required file is missing/)
  ).toBeVisible()
  await user.click(editor.getByRole('button', { name: 'Script compatibility' }))
  await waitFor(() =>
    expect(files.getByText('Filter').closest('li')).toHaveFocus()
  )
  await check()
  expect(await editor.findByText('Files checked')).toBeVisible()
  await controls()
  expect(editor.queryByText(/A required file is missing/)).toBeNull()
  expect(editor.getByRole('switch', { name: 'active' })).not.toBeChecked()
  expect(post).toHaveBeenCalledTimes(2)
  expect(screen.getByLabelText('Saved config').textContent).toBe(initialValue)
})

test('reviewing a new dependency bundle clears the old check and cancelling restores only the original report', async () => {
  const user = userEvent.setup()
  const script = {
    type: 'script',
    id: 'reader',
    name: 'Reader',
    enabled: true,
    content: 'import "reader"',
  }
  const { config, report } = applyScriptPreparation(
    {
      preset: {
        ...preset,
        extensions: { tavern_helper: { scripts: [script] } },
      },
    },
    {
      modules: { reader: 'export default 1' },
      scripts: [{ ...script, status: 'prepared', issues: [] }],
    }
  )
  render(<Editor initialValue={JSON.stringify(config)} fileReport={report} />)
  await user.click(screen.getByRole('button', { name: 'Script compatibility' }))
  const editor = within(
    await screen.findByRole('dialog', { name: 'Edit preset' })
  )
  const files = within(editor.getByRole('list', { name: 'Preset scripts' }))
  expect(files.getByText('Files checked')).toBeVisible()
  await user.click(
    editor.getByRole('button', { name: 'Advanced details and manual files' })
  )
  await user.upload(
    editor.getByLabelText('Import module bundle'),
    new File(['{"reader":"export default 2"}'], 'changed.json', {
      type: 'application/json',
    })
  )
  expect(await files.findByText('Not checked')).toBeVisible()
  await user.click(editor.getByRole('button', { name: 'Cancel' }))
  await user.click(
    within(await screen.findByRole('alertdialog')).getByRole('button', {
      name: 'Discard changes',
    })
  )
  expect(
    await screen.findByRole('button', { name: 'Enable and check scripts' })
  ).toBeEnabled()
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent || '{}')
  ).toEqual(config)
})

test('the numeric error and reset belong only to the edited script copy', async () => {
  const user = userEvent.setup()
  const scripts = [7, 2].map((level) => ({
    type: 'script',
    name: 'Reader',
    id: 'reader',
    enabled: true,
    content: `const n=${level}`,
    data: { level },
  }))
  vi.spyOn(api, 'post').mockResolvedValue({ data: { success: true, data: {} } })
  render(
    <Editor
      initialValue={JSON.stringify({
        script_runtime: 'tavern-v1',
        preset: { ...preset, extensions: { tavern_helper: { scripts } } },
      })}
    />
  )
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  const editor = within(screen.getByRole('dialog', { name: 'Edit preset' }))
  await user.type(editor.getByRole('searchbox'), 'level')
  const [one, two] = editor.getAllByRole('spinbutton', { name: 'level' })
  expect(editor.getByText(/Reader #1/)).toBeVisible()
  expect(editor.getByText(/Reader #2/)).toBeVisible()
  await user.clear(one)
  expect(one).toHaveAttribute('aria-invalid', 'true')
  expect(two).toHaveValue(2)
  expect(two).toHaveAttribute('aria-invalid', 'false')
  await user.click(editor.getByRole('button', { name: 'Reset · level' }))
  expect(one).toHaveValue(7)
  expect(two).toHaveValue(2)
})

test('runtime-only presets open controls and search edits the right variable without losing hidden data', async () => {
  const user = userEvent.setup()
  const item = {
    type: 'script',
    id: 'reader',
    name: 'Reader settings',
    enabled: true,
    content: '',
    data: { myTone: 'quiet', hidden: 7, metadata: { saved: true } },
  }
  const helper = {
    variables: { myTone: 'preset', extra: true },
    scripts: [
      { type: 'folder', enabled: true, scripts: [item] },
      {
        ...item,
        data: { ...item.data },
        id: 'off',
        name: 'Other',
        enabled: false,
      },
    ],
  }
  vi.spyOn(api, 'post').mockResolvedValue({ data: { success: true, data: {} } })
  render(
    <Editor
      initialValue={JSON.stringify({
        script_runtime: 'tavern-v1',
        preset: { ...preset, extensions: { tavern_helper: helper } },
      })}
    />
  )
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  expect(screen.getByRole('tab', { name: 'Preset controls' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  expect(screen.queryByText(/No groups declared/)).toBeNull()
  const search = screen.getByRole('searchbox', { name: 'Search' })
  await user.type(search, ' MYtone ')
  expect(screen.queryByText('No matching preset entries')).toBeNull()
  const inputs = screen.getAllByRole('textbox', { name: 'myTone' })
  expect(inputs).toHaveLength(2)
  expect(inputs[0]).toBeVisible()
  expect(inputs[1]).toBeVisible()
  expect(screen.queryByText('hidden')).toBeNull()
  await user.type(inputs[1], 'er')
  await user.clear(search)
  await user.type(search, 'quiet')
  expect(screen.getByText('No matching preset entries')).toBeVisible()
  await user.clear(search)
  await user.type(search, 'reader settings')
  expect(screen.getByRole('textbox', { name: 'myTone' })).toHaveValue('quieter')
  expect(screen.getByRole('spinbutton', { name: 'hidden' })).toHaveValue(7)
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  item.data.myTone = 'quieter'
  const config = JSON.parse(
    screen.getByLabelText('Saved config').textContent ?? ''
  )
  expect(config.preset.extensions.tavern_helper).toEqual(helper)
})

test('an unfinished numeric variable prevents stale apply and preview even after filtering, then accepts negative decimals and zero', async () => {
  const user = userEvent.setup()
  const helper = {
    variables: { offset: 7 },
    scripts: [
      {
        type: 'script',
        id: 'reader',
        enabled: true,
        content: '',
        data: { offset: 9 },
      },
    ],
  }
  vi.spyOn(api, 'post').mockResolvedValue({ data: { success: true, data: {} } })
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Editor
        initialValue={JSON.stringify({
          script_runtime: 'tavern-v1',
          preset: { ...preset, extensions: { tavern_helper: helper } },
        })}
      />
    </QueryClientProvider>
  )
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  const search = screen.getByRole('searchbox', { name: 'Search' })
  await user.type(search, 'offset')
  const numbers = () => screen.getAllByRole('spinbutton', { name: 'offset' })
  const apply = screen.getByRole('button', { name: 'Apply to channel' })
  await user.clear(numbers()[1])
  expect(numbers()[1]).toHaveValue(null)
  expect(numbers()[1]).toBeInvalid()
  expect(numbers()[1]).toHaveAccessibleDescription(
    'Please enter a valid number'
  )
  expect(numbers()[0]).toHaveValue(7)
  await user.type(search, '-missing')
  expect(apply).toBeDisabled()
  await user.click(screen.getByRole('tab', { name: 'Preview' }))
  expect(
    screen.queryByRole('button', { name: 'Preview final request' })
  ).toBeNull()
  await user.click(
    screen.getByRole('button', { name: /Please enter a valid number/ })
  )
  await waitFor(() => expect(numbers()[1]).toHaveFocus())
  await user.type(numbers()[1], '-1.25')
  expect(numbers()[1]).toHaveValue(-1.25)
  expect(numbers()[1]).toBeValid()
  await user.clear(numbers()[1])
  await user.click(screen.getByRole('button', { name: 'Reset · offset' }))
  expect(numbers()[1]).toHaveValue(9)
  await user.clear(numbers()[1])
  await user.type(numbers()[1], '-1.25')
  await user.clear(numbers()[0])
  await user.type(numbers()[0], '0')
  expect(apply).toBeEnabled()
  await user.click(screen.getByRole('tab', { name: 'Preview' }))
  expect(screen.getByText('reader · offset')).toBeVisible()
  expect(screen.getByText('Preset variables · offset')).toBeVisible()
  expect(screen.queryByText('Preset script')).toBeNull()
  await user.click(apply)
  const config = JSON.parse(
    screen.getByLabelText('Saved config').textContent ?? ''
  )
  expect(config.preset.extensions.tavern_helper).toMatchObject({
    variables: { offset: 0 },
    scripts: [{ data: { offset: -1.25 } }],
  })
})

test('author menus open only on demand, isolated from the channel and without inferred controls', async () => {
  const user = userEvent.setup()
  const value = JSON.stringify({
    script_runtime: 'spreset-v1',
    preset: {
      prompts: [
        {
          identifier: 'think',
          name: 'Steps',
          content: '<<<|catgodml|deepthink>>>',
        },
      ],
      prompt_order: [{ order: [{ identifier: 'think', enabled: true }] }],
      extensions: {
        tavern_helper: {
          scripts: [
            {
              type: 'script',
              id: 'ui',
              name: 'Author menu',
              enabled: true,
              content: 'document.body.textContent="demo"',
            },
            {
              type: 'script',
              id: 'other',
              name: 'Inactive',
              enabled: false,
              content: 'throw Error()',
            },
          ],
        },
        SPreset: {
          FinalRequestProcessing: {
            enabled: true,
            script: 'catgod_oracle init_world oracleState',
          },
        },
      },
    },
  })
  vi.spyOn(api, 'post').mockResolvedValue({ data: { success: true, data: {} } })
  render(<Editor initialValue={value} />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  expect(screen.queryByRole('combobox', { name: 'Deep thinking' })).toBeNull()
  expect(
    screen.queryByRole('combobox', { name: 'Interaction mode' })
  ).toBeNull()
  expect(screen.queryByTitle('Author menu')).toBeNull()
  expect(screen.queryByRole('button', { name: /Inactive/ })).toBeNull()
  await user.click(
    screen.getByRole('button', { name: /Open script panel · Author menu/ })
  )
  const frame = screen.getByTitle('Author menu')
  expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
  expect(frame.getAttribute('srcdoc')).toContain("default-src 'none'")
  expect(frame.getAttribute('srcdoc')).not.toContain('init_world')
  await user.click(
    within(screen.getByRole('dialog', { name: 'Author menu' })).getByRole(
      'button',
      { name: 'Cancel' }
    )
  )
  expect(screen.getByLabelText('Saved config').textContent).toBe(value)
})

test('new entries start disabled and deletion requires confirmation', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('button', { name: 'New entry' }))
  expect(
    screen.getByRole('switch', { name: 'Enable preset entry New entry' })
  ).not.toBeChecked()
  await user.click(screen.getByRole('button', { name: 'Delete' }))
  const dialog = screen.getByRole('alertdialog')
  await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
  expect(
    screen.queryByRole('switch', { name: 'Enable preset entry New entry' })
  ).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Undo' }))
  expect(
    screen.getByRole('switch', { name: 'Enable preset entry New entry' })
  ).not.toBeChecked()
})

test('request comparison uses the same input and shows only current differences after editing', async () => {
  const user = userEvent.setup()
  const calls = vi.spyOn(api, 'post').mockImplementation(async (_url, body) => {
    const data = body as {
      draft_revision: string
      sillytavern_preset: { entry_overrides?: { main: boolean } }
    }
    return {
      data: {
        success: true,
        data: {
          draft_revision: data.draft_revision,
          entries: [],
          warnings: [],
          final_request: {
            messages: [
              {
                content:
                  data.sillytavern_preset.entry_overrides?.main === false
                    ? 'after'
                    : 'before',
              },
            ],
          },
        },
      },
    }
  })
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Editor />
    </QueryClientProvider>
  )
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(
    screen.getByRole('switch', { name: 'Enable preset entry Main instruction' })
  )
  await user.click(screen.getByRole('tab', { name: 'Preview' }))
  await user.type(
    screen.getByLabelText('Conversation or request JSON'),
    'sample'
  )
  await user.click(screen.getByRole('button', { name: 'Compare requests' }))
  expect(await screen.findByText('/messages/0/content')).toBeVisible()
  expect(calls.mock.calls).toHaveLength(2)
  for (const call of calls.mock.calls) {
    expect(call[1]).toMatchObject({
      request: { messages: [{ content: 'sample' }] },
      final_request: true,
    })
  }
  await user.click(screen.getByRole('tab', { name: 'Preset entries' }))
  await user.click(
    screen.getByRole('switch', { name: 'Enable preset entry Main instruction' })
  )
  await user.click(screen.getByRole('tab', { name: 'Preview' }))
  expect(screen.getByLabelText('Conversation or request JSON')).toHaveValue(
    'sample'
  )
  expect(screen.queryByText('/messages/0/content')).toBeNull()
  expect(
    screen.getByText(
      'Preview is out of date. Run it again to check the current settings.'
    )
  ).toBeVisible()
})

test('entry switches override the selected order without altering imported preset and can restore defaults', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  const toggle = screen.getByRole('switch', {
    name: 'Enable preset entry Main instruction',
  })
  expect(toggle.getAttribute('aria-checked')).toBe('true')
  await user.click(toggle)
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  const saved = JSON.parse(
    screen.getByLabelText('Saved config').textContent || '{}'
  )
  expect(saved.entry_overrides).toEqual({ main: false })
  expect(saved.preset).toEqual(preset)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(
    screen.getByRole('button', { name: 'Restore entry switches' })
  )
  expect(
    screen.getByRole('switch', {
      name: 'Enable preset entry Main instruction',
    })
  ).toHaveAttribute('aria-checked', 'true')
})

test('unordered prompts are visible disabled and can be enabled without changing the imported order', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  const toggle = screen.getByRole('switch', {
    name: 'Enable preset entry Unordered instruction',
  })
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  await user.click(toggle)
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  const saved = JSON.parse(
    screen.getByLabelText('Saved config').textContent || '{}'
  )
  expect(saved.entry_overrides).toEqual({ orphan: true })
  expect(saved.preset).toEqual(preset)
})

test('text search is opt-in, finds disabled entries, and clear returns focus without leaving the editor', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  const search = screen.getByRole('textbox', { name: 'Search preset entries' })
  await user.type(search, 'OPTIONAL')
  expect(screen.getByText('No matching preset entries')).toBeVisible()
  const include = screen.getByRole('switch', { name: 'Search prompt text too' })
  expect(include).not.toBeChecked()
  await user.click(include)
  expect(screen.getByText('Optional', { selector: 'mark' })).toBeVisible()
  expect(
    screen.getByRole('button', { name: /^Unordered instruction/ })
  ).toBeVisible()
  expect(screen.queryByRole('button', { name: /^Main instruction/ })).toBeNull()
  await user.click(
    screen.getByRole('button', { name: 'Enable visible entries' })
  )
  await user.click(screen.getByRole('button', { name: 'Clear search' }))
  expect(search).toHaveFocus()
  expect(search).toHaveValue('')
  expect(
    screen.getByRole('button', { name: 'Reorder Main instruction' })
  ).toBeEnabled()
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent || '{}')
      .entry_overrides
  ).toEqual({ orphan: true })
})

test('returning from focus writing retains the text filter and does not show unrelated results', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(
    screen.getByRole('switch', { name: 'Search prompt text too' })
  )
  await user.type(
    screen.getByRole('textbox', { name: 'Search preset entries' }),
    'prompt'
  )
  await user.click(screen.getByRole('button', { name: /^Main instruction/ }))
  const text = screen.getByRole('textbox', {
    name: 'Prompt content',
  }) as HTMLTextAreaElement
  await waitFor(() => expect(text).toHaveFocus())
  expect(text.selectionStart).toBe('Full prompt'.length)
  expect(text.selectionEnd).toBe(text.selectionStart)
  await user.click(screen.getByRole('button', { name: 'Focus writing' }))
  await user.click(screen.getByRole('button', { name: 'Show entry list' }))
  expect(
    screen.getByRole('switch', { name: 'Search prompt text too' })
  ).toBeChecked()
  expect(screen.getByText('prompt', { selector: 'mark' })).toBeVisible()
  expect(
    screen.queryByRole('button', { name: /^Unordered instruction/ })
  ).toBeNull()
})

test('filtering limits bulk toggles to visible entries and disables sorting', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('button', { name: /^Main instruction/ }))
  expect(screen.getByText('Full prompt text')).toBeTruthy()
  await user.type(
    screen.getByRole('textbox', { name: 'Search preset entries' }),
    'Conversation'
  )
  await user.click(
    screen.getByRole('button', { name: 'Enable visible entries' })
  )
  expect(
    screen.getByRole('button', { name: 'Reorder Conversation' })
  ).toBeDisabled()
  expect(screen.getByText('Clear search to reorder entries.')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent || '{}')
      .entry_overrides
  ).toEqual({ history: true })
})

test('legacy saved presets keep regex disabled until explicitly enabled and sending scripts remain disabled', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('tab', { name: 'Embedded regex scripts' }))
  expect(
    screen
      .getByRole('switch', { name: 'Enable regex script Clean text' })
      .getAttribute('aria-disabled')
  ).toBe('true')
  await user.click(
    screen.getByRole('switch', { name: 'Enable embedded regex scripts' })
  )
  expect(
    screen
      .getByRole('switch', { name: 'Enable regex script Clean text' })
      .getAttribute('aria-disabled')
  ).not.toBe('true')
  expect(
    screen
      .getByRole('switch', { name: 'Enable regex script Render panel' })
      .getAttribute('aria-disabled')
  ).toBe('true')
  await user.click(
    screen.getByRole('switch', { name: 'Enable regex script Clean text' })
  )
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent || '{}')
      .regex_overrides
  ).toEqual({ send: false })
})

test('editing entries preserves saved regex opt-out and unknown configuration', async () => {
  const user = userEvent.setup()
  render(
    <Editor
      initialValue={JSON.stringify({
        preset,
        enable_embedded_regex: false,
        future_option: { mode: 'preserve' },
      })}
    />
  )
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(
    screen.getByRole('switch', {
      name: 'Enable preset entry Main instruction',
    })
  )
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  const saved = JSON.parse(
    screen.getByLabelText('Saved config').textContent || '{}'
  )
  expect(saved.enable_embedded_regex).toBe(false)
  expect(saved.future_option).toEqual({ mode: 'preserve' })
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('tab', { name: 'Embedded regex scripts' }))
  expect(
    screen
      .getByRole('switch', { name: 'Enable embedded regex scripts' })
      .getAttribute('aria-checked')
  ).toBe('false')
})

test('locked channel prevents preset and regex mutations', () => {
  render(<Editor disabled />)
  expect(screen.getByRole('button', { name: 'Edit preset' })).toBeDisabled()
})

test('HTML-generating receive rules are marked and remain independently controllable', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('tab', { name: 'Embedded regex scripts' }))
  expect(screen.getByRole('alert').textContent).toContain(
    'Some response rules generate HTML'
  )
  expect(screen.getByText('May generate HTML')).toBeTruthy()
  expect(
    screen.getByText('Tavern display only · not run on API messages')
  ).toBeVisible()
  const displayOnly = screen.getByRole('switch', {
    name: 'Enable regex script Tavern visual panel',
  })
  expect(displayOnly).toHaveAttribute('aria-disabled', 'true')
  expect(displayOnly).toHaveAttribute('aria-checked', 'false')
  await user.click(
    screen.getByRole('switch', { name: 'Enable embedded regex scripts' })
  )
  const htmlRule = screen.getByRole('switch', {
    name: 'Enable regex script HTML status panel',
  })
  expect(htmlRule.getAttribute('aria-disabled')).not.toBe('true')
  expect(htmlRule.getAttribute('aria-checked')).toBe('true')
  await user.click(htmlRule)
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent || '{}')
      .regex_overrides
  ).toEqual({ html: false })
})

test('custom macro values and time zone persist without changing the preset', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('tab', { name: 'Macro values and time' }))
  await user.type(
    screen.getByRole('textbox', { name: 'New macro name' }),
    'storyTime'
  )
  await user.click(screen.getByRole('button', { name: 'Add macro value' }))
  await user.type(
    screen.getByRole('textbox', { name: 'Value for macro storyTime' }),
    'Spring morning'
  )
  await user.type(
    screen.getByRole('textbox', { name: 'Preset time zone' }),
    'Asia/Shanghai'
  )
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  const config = JSON.parse(
    screen.getByLabelText('Saved config').textContent || '{}'
  )
  expect(config.macro_values).toEqual({ storyTime: 'Spring morning' })
  expect(config.time_zone).toBe('Asia/Shanghai')
  expect(config.preset).toEqual(preset)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.click(screen.getByRole('tab', { name: 'Macro values and time' }))
  await user.click(
    screen.getByRole('button', { name: 'Remove macro storyTime' })
  )
  expect(
    screen.queryByRole('textbox', { name: 'Value for macro storyTime' })
  ).toBeNull()
})

test('opening selects the first entry and edits survive switching entries and tabs before one apply', async () => {
  const user = userEvent.setup()
  const onChange = vi.fn()
  render(
    <SillyTavernPresetEditor
      value={JSON.stringify({ preset })}
      onChange={onChange}
    />
  )
  expect(screen.queryByRole('textbox', { name: 'Prompt content' })).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  expect(screen.getByRole('textbox', { name: 'Prompt content' })).toHaveValue(
    'Full prompt text'
  )
  await user.type(
    screen.getByRole('textbox', { name: 'Prompt content' }),
    ' draft'
  )
  await user.click(screen.getByRole('button', { name: /^Conversation/ }))
  await user.click(screen.getByRole('tab', { name: 'Macro values and time' }))
  await user.click(screen.getByRole('tab', { name: 'Preset entries' }))
  await user.click(screen.getByRole('button', { name: /^Main instruction/ }))
  expect(screen.getByRole('textbox', { name: 'Prompt content' })).toHaveValue(
    'Full prompt text draft'
  )
  expect(onChange).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  expect(onChange).toHaveBeenCalledTimes(1)
})

test('cancel confirms dirty drafts and reopening restores the parent value', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.type(
    screen.getByRole('textbox', { name: 'Prompt content' }),
    ' discarded'
  )
  await user.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.getByRole('alertdialog')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Keep editing' }))
  expect(screen.getByRole('textbox', { name: 'Prompt content' })).toHaveValue(
    'Full prompt text discarded'
  )
  await user.keyboard('{Escape}')
  await user.click(screen.getByRole('button', { name: 'Discard changes' }))
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  expect(screen.getByRole('textbox', { name: 'Prompt content' })).toHaveValue(
    'Full prompt text'
  )
  await user.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('alertdialog')).toBeNull()
})

test('background parent changes preserve the open draft and block stale application', async () => {
  const user = userEvent.setup()
  const onChange = vi.fn()
  const view = render(
    <SillyTavernPresetEditor
      value={JSON.stringify({ preset })}
      onChange={onChange}
    />
  )
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.type(
    screen.getByRole('textbox', { name: 'Prompt content' }),
    ' draft'
  )
  view.rerender(
    <SillyTavernPresetEditor
      value={JSON.stringify({ preset, external: true })}
      onChange={onChange}
    />
  )
  expect(screen.getByRole('textbox', { name: 'Prompt content' })).toHaveValue(
    'Full prompt text draft'
  )
  expect(
    screen.getByRole('button', { name: 'Apply to channel' })
  ).toBeDisabled()
  expect(screen.getByRole('alert')).toHaveTextContent(
    'The channel preset changed while this editor was open.'
  )
  expect(onChange).not.toHaveBeenCalled()
})

test('depth fields are conditional and focus mode retains edited content', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  expect(screen.queryByLabelText('Chat depth')).toBeNull()
  await chooseSelectOption(
    user,
    screen.getByLabelText('Injection placement'),
    'At chat depth'
  )
  expect(screen.getByLabelText('Chat depth')).toHaveValue(0)
  expect(
    screen.getByText(
      'Chat depth controls injection into the conversation; list position does not.'
    )
  ).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Focus writing' }))
  expect(
    screen.queryByRole('textbox', { name: 'Search preset entries' })
  ).toBeNull()
  await user.type(
    screen.getByRole('textbox', { name: 'Prompt content' }),
    ' focused'
  )
  await user.click(screen.getByRole('button', { name: 'Show entry list' }))
  expect(screen.getByRole('textbox', { name: 'Prompt content' })).toHaveValue(
    'Full prompt text focused'
  )
})

test('empty preset and empty search retain usable tabs and actions', async () => {
  const user = userEvent.setup()
  render(
    <Editor
      initialValue={JSON.stringify({
        preset: { prompts: [], prompt_order: [] },
      })}
    />
  )
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  expect(screen.getByText('No preset entries')).toBeVisible()
  expect(
    screen.getByRole('button', { name: 'Enable visible entries' })
  ).toBeDisabled()
  await user.click(screen.getByRole('tab', { name: 'Embedded regex scripts' }))
  expect(screen.getByText('No embedded regex scripts')).toBeVisible()
})

test('legacy patches stay untouched on open and require explicit conversion before content edits', async () => {
  const user = userEvent.setup()
  render(
    <Editor
      initialValue={JSON.stringify({
        preset,
        patches: [{ identifier: 'main', find: 'Full', replace: 'Converted' }],
      })}
    />
  )
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  expect(screen.getByRole('textbox', { name: 'Prompt content' })).toBeDisabled()
  await user.click(
    screen.getByRole('button', { name: 'Convert to editable entries' })
  )
  expect(screen.getByRole('textbox', { name: 'Prompt content' })).toHaveValue(
    'Converted prompt text'
  )
  expect(screen.getByLabelText('Saved config').textContent).toContain('patches')
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent || '{}')
      .patches
  ).toBeUndefined()
})

test('keyboard grab move drop updates ordering while Escape cancels without closing the editor', async () => {
  const user = userEvent.setup()
  const onDrawerChange = vi.fn()
  render(
    <Sheet open onOpenChange={onDrawerChange}>
      <SheetContent>
        <SheetTitle>Channel</SheetTitle>
        <Editor />
      </SheetContent>
    </Sheet>
  )
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  const list = screen.getByRole('list', { name: 'Preset entries' })
  // jsdom has no layout. Supply only the browser geometry used by the real DnD sensor.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      const row = this.closest('li')
      const index = row ? [...list.children].indexOf(row) : -1
      const transform = this.style.transform.match(
        /translate3d\([^,]+,\s*([\d.-]+)px/
      )
      const offset = transform ? Number(transform[1]) : 0
      return new DOMRect(0, Math.max(index, 0) * 60 + offset, 280, 60)
    }
  )
  const handle = screen.getByRole('button', {
    name: 'Reorder Main instruction',
  })
  handle.focus()
  await user.keyboard(' ')
  expect(handle).toHaveAttribute('aria-pressed', 'true')
  await user.keyboard('{ArrowDown}')
  await user.keyboard('{Escape}')
  expect(handle).not.toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('dialog', { name: 'Edit preset' })).toBeVisible()
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(onDrawerChange).not.toHaveBeenCalled()
  expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent(
    'Main instruction'
  )
  handle.focus()
  await user.keyboard(' ')
  await user.keyboard('{ArrowDown}')
  await user.keyboard(' ')
  await waitFor(() =>
    expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent(
      'Conversation'
    )
  )
  expect(screen.getByRole('textbox', { name: 'Prompt content' })).toHaveValue(
    'Full prompt text'
  )
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  const config = JSON.parse(
    screen.getByLabelText('Saved config').textContent || '{}'
  )
  expect(
    config.preset.prompt_order[1].order.map(
      (item: { identifier: string }) => item.identifier
    )
  ).toEqual(['history', 'main', 'orphan'])
  expect(config.preset.prompt_order[0]).toEqual(preset.prompt_order[0])
})

test('no matches leaves the selected draft intact and disables bulk actions', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.type(
    screen.getByRole('textbox', { name: 'Search preset entries' }),
    'no match'
  )
  expect(screen.getByText('No matching preset entries')).toBeVisible()
  expect(
    screen.getByRole('button', { name: 'Enable visible entries' })
  ).toBeDisabled()
  expect(screen.getByRole('textbox', { name: 'Prompt content' })).toHaveValue(
    'Full prompt text'
  )
})

test('replacing an entry name does not insert its identifier into the new name', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  await user.clear(screen.getByRole('textbox', { name: 'Entry name' }))
  await user.type(
    screen.getByRole('textbox', { name: 'Entry name' }),
    'Revised name'
  )
  await user.click(screen.getByRole('button', { name: 'Apply to channel' }))
  expect(
    JSON.parse(screen.getByLabelText('Saved config').textContent || '{}').preset
      .prompts[0].name
  ).toBe('Revised name')
})

test('preset tabs constrain narrow layouts and scroll independently while retaining all navigation', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  const tabs = screen.getByRole('tablist', { name: 'Preset settings' })
  expect(tabs.parentElement).toHaveClass(
    'min-w-0',
    'max-w-full',
    'overflow-x-auto'
  )
  expect(tabs.parentElement?.parentElement).toHaveClass('min-w-0', 'w-full')
  expect(tabs).toHaveClass('w-max')
  await user.click(screen.getByRole('tab', { name: 'Script compatibility' }))
  expect(
    screen.getByRole('tab', { name: 'Script compatibility' })
  ).toHaveAttribute('aria-selected', 'true')
  await user.click(screen.getByRole('tab', { name: 'Preset entries' }))
  expect(screen.getByRole('textbox', { name: 'Prompt content' })).toBeVisible()
})

test('entry editing keeps a wrapping expanding text area and returning to the list preserves the draft', async () => {
  const user = userEvent.setup()
  render(<Editor />)
  await user.click(screen.getByRole('button', { name: 'Edit preset' }))
  expect(screen.getByRole('dialog', { name: 'Edit preset' })).toHaveClass(
    'h-dvh',
    'sm:h-[85dvh]'
  )
  await user.click(screen.getByRole('button', { name: /^Main instruction/ }))
  const content = screen.getByRole('textbox', { name: 'Prompt content' })
  expect(content).toHaveAttribute('wrap', 'soft')
  expect(content).toHaveClass('flex-1', 'max-h-none')
  await user.type(content, ' draft')
  await user.click(screen.getByRole('button', { name: 'Back to entries' }))
  await user.click(screen.getByRole('button', { name: /^Main instruction/ }))
  expect(screen.getByRole('textbox', { name: 'Prompt content' })).toHaveValue(
    'Full prompt text draft'
  )
})
