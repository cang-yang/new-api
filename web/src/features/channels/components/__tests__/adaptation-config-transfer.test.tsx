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
import { act, render, screen, within, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FormProvider, useForm } from 'react-hook-form'
import { afterEach, expect, test, vi } from 'vitest'

import { api } from '@/lib/api'

import { validAdaptationBundle } from '../../lib/adaptation-lifecycle'
import {
  transformChannelToFormDefaults,
  type ChannelFormValues,
} from '../../lib/channel-form'
import { channelSchema } from '../../types'
import { AdaptationConfigTransfer } from '../adaptation-config-transfer'

const channel = channelSchema.parse({
  id: 7,
  name: 'Test channel',
  type: 1,
  key: 'not-for-export',
  status: 1,
  created_time: 0,
  test_time: 0,
  response_time: 0,
  balance_updated_time: 0,
  models: 'test-model',
  settings: '{"adaptation_scope":"all_supported"}',
  adaptation_digest: 'baseline',
})
const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
})
function Harness(props: { disabled?: boolean; settings?: string }) {
  const form = useForm<ChannelFormValues>({
    defaultValues: transformChannelToFormDefaults({
      ...channel,
      settings: props.settings ?? channel.settings,
    }),
  })
  return (
    <QueryClientProvider client={client}>
      <FormProvider {...form}>
        <label>
          Scope
          <input {...form.register('adaptation_scope')} />
        </label>
        <label>
          Channel name
          <input {...form.register('name')} />
        </label>
        <label>
          Preset
          <input {...form.register('sillytavern_preset')} />
        </label>
        <AdaptationConfigTransfer channel={channel} disabled={props.disabled} />
      </FormProvider>
    </QueryClientProvider>
  )
}
afterEach(() => {
  cleanup()
  client.clear()
  vi.restoreAllMocks()
})

test('previous version loads on demand, compares and restores only editor settings with undo', async () => {
  const user = userEvent.setup()
  const config = {
    preset: {
      name: 'Earlier release',
      prompts: [{ identifier: 'old', content: 'not for preview' }],
      prompt_order: [{ order: [{ identifier: 'old', enabled: true }] }],
    },
    entry_overrides: { old: false },
    custom: 'preserved',
  }
  const get = vi.spyOn(api, 'get').mockResolvedValue({
    data: {
      success: true,
      data: {
        base_digest: 'baseline',
        previous: {
          adaptation_scope: 'plain_chat_only',
          sillytavern_preset: config,
        },
      },
    },
  })
  const post = vi.spyOn(api, 'post')
  render(<Harness />)
  await user.type(screen.getByLabelText('Channel name'), ' changed')
  expect(get).not.toHaveBeenCalled()
  await user.click(
    screen.getByRole('button', { name: 'Restore previous settings' })
  )
  const dialog = await screen.findByRole('alertdialog')
  expect(get).toHaveBeenCalledWith(
    '/api/channel/7/adaptation',
    expect.anything()
  )
  expect(within(dialog).getByText('Preset')).toBeVisible()
  expect(within(dialog).getByText('Earlier release')).toBeVisible()
  expect(
    within(dialog).getByText('Plain text chats only (recommended)')
  ).toBeVisible()
  expect(within(dialog).queryByText(/not for preview/)).toBeNull()
  expect(screen.getByLabelText('Scope')).toHaveValue('all_supported')
  await user.click(
    within(dialog).getByRole('button', { name: 'Load into editor' })
  )
  expect(screen.getByLabelText('Scope')).toHaveValue('plain_chat_only')
  expect(
    JSON.parse((screen.getByLabelText('Preset') as HTMLInputElement).value)
  ).toEqual(config)
  expect(screen.getByLabelText('Channel name')).toHaveValue(
    'Test channel changed'
  )
  await user.click(screen.getByRole('button', { name: 'Undo restore' }))
  expect(screen.getByLabelText('Preset')).toHaveValue('')
  expect(screen.getByLabelText('Scope')).toHaveValue('all_supported')
  expect(post).not.toHaveBeenCalled()
})

test.each([
  ['baseline', null, 'No previous settings are available.'],
  [
    'baseline',
    { sillytavern_preset: { preset: { prompts: [null], prompt_order: [] } } },
    'Invalid adaptation package.',
  ],
  [
    'changed',
    {},
    'Adaptation settings changed. Reload before saving; your changes have not been applied.',
  ],
  [
    'baseline',
    { sillytavern_preset: { preset: 'invalid' } },
    'Invalid adaptation package.',
  ],
] as const)(
  'unavailable or stale previous settings never replace edits: %s %j',
  async (digest, previous, message) => {
    vi.spyOn(api, 'get').mockResolvedValue({
      data: { success: true, data: { base_digest: digest, previous } },
    })
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(
      screen.getByRole('button', { name: 'Restore previous settings' })
    )
    expect(await screen.findByText(message)).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Load into editor' })
    ).toBeNull()
    expect(screen.getByLabelText('Scope')).toHaveValue('all_supported')
  }
)

test('a slow package cannot replace a newer manual preset edit or consume undo', async () => {
  const user = userEvent.setup()
  render(<Harness />)
  let finish!: (contents: string) => void
  const read = new Promise<string>((resolve) => {
    finish = resolve
  })
  const file = adaptationFile({ adaptation_scope: 'plain_chat_only' })
  const contents = await file.text()
  file.text = () => read
  await user.upload(screen.getByLabelText('Adaptation package file'), file)
  await user.type(screen.getByLabelText('Preset'), 'editing')
  await act(async () => {
    finish(contents)
    await read
  })
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(screen.getByLabelText('Preset')).toHaveValue('editing')
  expect(
    screen.getByText(
      'Configuration changed while importing. Import again to keep the latest edits.'
    )
  ).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Undo restore' })).toBeNull()
})

test('complete package import replaces only adaptation fields after confirmation without server activation', async () => {
  const user = userEvent.setup()
  render(<Harness />)
  const pack = {
    format: 'new_api_adaptation',
    version: 1,
    bundle: { adaptation_scope: 'plain_chat_only' },
  }
  const file = new File([JSON.stringify(pack)], 'package.json', {
    type: 'application/json',
  })
  file.text = async () => JSON.stringify(pack)
  await user.upload(screen.getByLabelText('Adaptation package file'), file)
  const dialog = await screen.findByRole('alertdialog')
  expect(screen.getByLabelText('Scope')).toHaveValue('all_supported')
  expect(within(dialog).getByText('All supported chat requests')).toBeVisible()
  expect(
    within(dialog).getByText('Plain text chats only (recommended)')
  ).toBeVisible()
  await user.click(
    within(dialog).getByRole('button', { name: 'Load into editor' })
  )
  expect(screen.getByLabelText('Scope')).toHaveValue('plain_chat_only')
  expect(screen.getByLabelText('Channel name')).toHaveValue('Test channel')
  expect(
    screen.queryByRole('button', { name: /draft/i })
  ).not.toBeInTheDocument()
})

const testPreset = {
  name: 'Editor sample',
  prompts: [{ identifier: 'hello', name: 'Greeting', content: 'private data' }],
  prompt_order: [{ order: [{ identifier: 'hello', enabled: true }] }],
}
function adaptationFile(bundle: unknown) {
  const text = JSON.stringify({
    format: 'new_api_adaptation',
    version: 1,
    bundle,
  })
  const file = new File([text], 'copy.json', { type: 'application/json' })
  file.text = async () => text
  return file
}

test('import shows removed rules, script mode and switches without exposing content; cancel and undo preserve current edits', async () => {
  const user = userEvent.setup()
  render(
    <Harness
      settings={JSON.stringify({
        adaptation_scope: 'all_supported',
        response_text_filter: {
          mode: 'regex_extract',
          pattern: 'private pattern',
        },
      })}
    />
  )
  const file = adaptationFile({
    adaptation_scope: 'all_supported',
    sillytavern_preset: {
      preset: testPreset,
      entry_overrides: { hello: false },
      script_runtime: 'tavern-v1',
    },
  })
  const input = screen.getByLabelText('Adaptation package file')
  await user.upload(input, file)
  const dialog = await screen.findByRole('alertdialog')
  expect(within(dialog).getByText('Removed')).toBeVisible()
  expect(within(dialog).getByText('Regex rules')).toBeVisible()
  expect(within(dialog).getByText('Editor sample')).toBeVisible()
  expect(within(dialog).getByText('Run bundled scripts')).toBeVisible()
  const changes = within(dialog).getByRole('region', { name: 'Review changes' })
  expect(changes).toHaveClass('overflow-y-auto')
  expect(changes).toHaveAttribute('tabindex', '0')
  expect(within(changes).queryByRole('button')).toBeNull()
  expect(within(dialog).queryByText(/private/)).toBeNull()
  await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(screen.getByLabelText('Preset')).toHaveValue('')
  await user.upload(input, file)
  await user.click(
    await screen.findByRole('button', { name: 'Load into editor' })
  )
  expect(screen.getByLabelText('Preset')).not.toHaveValue('')
  await user.click(screen.getByRole('button', { name: 'Undo restore' }))
  expect(screen.getByLabelText('Preset')).toHaveValue('')
})
test('a matching file cannot replace the editor or consume undo', async () => {
  const user = userEvent.setup()
  render(<Harness />)
  await user.upload(
    screen.getByLabelText('Adaptation package file'),
    adaptationFile({ adaptation_scope: 'all_supported' })
  )
  const dialog = await screen.findByRole('alertdialog')
  expect(within(dialog).getByText('No changes')).toBeVisible()
  expect(
    within(dialog).getByRole('button', { name: 'Load into editor' })
  ).toBeDisabled()
})
test.each([
  { user: 42 },
  { models: ['good', false] },
  { post_processing: 'unrecognized' },
  { entry_overrides: { hello: 'false' } },
  { entry_overrides: { removed: false } },
  { regex_overrides: { missing: false } },
  {
    preset: {
      ...testPreset,
      prompts: [...testPreset.prompts, ...testPreset.prompts],
    },
  },
  {
    preset: {
      ...testPreset,
      prompt_order: [
        {
          order: [
            { identifier: 'hello', enabled: true },
            { identifier: 'hello', enabled: false },
          ],
        },
      ],
    },
  },
  { preset: { ...testPreset, prompt_order: [] } },
  { patches: [{ find: 'x' }] },
  { preset: { prompts: [], prompt_order: [] } },
  { controls: { groups: [{ name: 'bad', ids: null }] } },
  { preset: { ...testPreset, prompts: [{ identifier: 'item', name: {} }] } },
  {
    preset: {
      ...testPreset,
      prompt_order: [{ order: [{ identifier: 'hello', enabled: 'false' }] }],
    },
  },
])(
  'invalid nested settings must not be promoted to full packages: %j',
  (invalid) => {
    expect(
      validAdaptationBundle({
        sillytavern_preset: { preset: testPreset, ...invalid },
      })
    ).toBe(false)
  }
)
test('export refuses an invalid preset even when its JSON parses', () => {
  render(
    <Harness
      settings={JSON.stringify({
        sillytavern_preset: {
          preset: testPreset,
          entry_overrides: { hello: 'false' },
        },
      })}
    />
  )
  expect(
    screen.getByRole('button', { name: 'Export complete adaptation package' })
  ).toBeDisabled()
  expect(
    screen.getByRole('button', { name: 'Import complete adaptation package' })
  ).toBeEnabled()
})

test('export includes unsaved editor changes but excludes channel credentials', async () => {
  const user = userEvent.setup()
  let blob: Blob | undefined
  vi.spyOn(URL, 'createObjectURL').mockImplementation((value) => {
    blob = value as Blob
    return 'blob:export'
  })
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(() => {})
  render(<Harness />)
  await user.clear(screen.getByLabelText('Scope'))
  await user.type(screen.getByLabelText('Scope'), 'plain_chat_only')
  await user.click(
    screen.getByRole('button', { name: 'Export complete adaptation package' })
  )
  expect(click).toHaveBeenCalledOnce()
  const text = await new Promise<string>((resolve) => {
    const reader = new FileReader()
    reader.addEventListener('load', () => resolve(String(reader.result)), {
      once: true,
    })
    if (!blob) throw new Error('Expected a configuration download')
    reader.readAsText(blob)
  })
  expect(JSON.parse(text)).toMatchObject({
    format: 'new_api_adaptation',
    version: 1,
    bundle: { adaptation_scope: 'plain_chat_only' },
  })
  expect(text).not.toContain('not-for-export')
  expect(text).not.toContain('Test channel')
})

test('read-only configuration disables import and export actions', () => {
  render(<Harness disabled />)
  expect(
    screen.getByRole('button', { name: 'Import complete adaptation package' })
  ).toBeDisabled()
  expect(
    screen.getByRole('button', { name: 'Export complete adaptation package' })
  ).toBeDisabled()
})
