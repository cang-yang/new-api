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
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { afterEach, expect, test, vi } from 'vitest'

import { api } from '@/lib/api'

import type { WorldbookConfig } from '../../lib/worldbook'
import { WorldbookPreview } from '../worldbook-preview'
import { WorldbookSettings } from '../worldbook-settings'

afterEach(() => vi.restoreAllMocks())

test('cancelling a worldbook import aborts the server request and ignores a late book after reopening', async () => {
  const user = userEvent.setup()
  let finish!: (value: { data: unknown }) => void
  const pending = new Promise<{ data: unknown }>((done) => {
    finish = done
  })
  const post = vi.spyOn(api, 'post').mockImplementation(() => pending)
  const onChange = mount()
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  const file = new File(['{}'], 'test.json', { type: 'application/json' })
  file.text = async () => '{"entries":[]}'
  await user.upload(screen.getByLabelText('Import worldbook file'), file)
  await waitFor(() => expect(post).toHaveBeenCalled())
  expect(screen.getByRole('button', { name: 'Apply changes' })).toBeDisabled()
  const cancel = screen.getByRole('button', { name: 'Cancel import' })
  expect(cancel).toHaveClass('min-h-8', 'max-md:min-h-11')
  await user.click(cancel)
  expect(post.mock.calls[0][2]?.signal?.aborted).toBe(true)
  await user.click(screen.getByRole('button', { name: 'Cancel' }))
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  await act(async () => {
    finish({
      data: {
        success: true,
        data: { ...config.books[0], id: 'late', name: 'Late' },
      },
    })
    await pending
  })
  await user.click(screen.getByRole('button', { name: 'Apply changes' }))
  expect(JSON.parse(onChange.mock.lastCall?.[0]).books).toEqual(config.books)
})

test.each(['short', 'reordered'] as const)(
  'a %s worldbook recheck cannot replace entries with unrelated diagnostics',
  async (kind) => {
    const user = userEvent.setup()
    const book = structuredClone(config.books[0])
    book.entries.push({
      ...book.entries[0],
      id: 'second',
      enabled: false,
      content: 'Second',
    })
    const entries =
      kind === 'short' ? book.entries.slice(1) : [...book.entries].reverse()
    const error = vi.spyOn(toast, 'error')
    vi.spyOn(api, 'post').mockResolvedValue({
      data: { success: true, data: { ...book, entries } },
    })
    const onChange = mount(JSON.stringify({ ...config, books: [book] }))
    await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
    await user.click(
      screen.getByRole('button', { name: 'Recheck imported entries' })
    )
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith(
        'Recheck results do not match the worldbook. No entries were changed.'
      )
    )
    await user.click(screen.getByRole('button', { name: 'Apply changes' }))
    expect(JSON.parse(onChange.mock.lastCall?.[0]).books).toEqual([book])
  }
)

test('recheck updates diagnostics while preserving unknown fields, prior decisions and author data', async () => {
  const user = userEvent.setup()
  const book = {
    ...config.books[0],
    custom: 'local',
    entries: [
      {
        ...config.books[0].entries[0],
        enabled: false,
        custom: 'entry',
        accepted_risks: { legacy: 'keep' },
      },
    ],
  }
  const refreshed = {
    ...config.books[0],
    id: 'generated',
    entries: [
      {
        ...config.books[0].entries[0],
        id: 'new',
        normalized_rules: [{ field: 'position', action: 'mapped' }],
      },
    ],
  }
  vi.spyOn(api, 'post').mockResolvedValue({
    data: { success: true, data: refreshed },
  })
  const onChange = mount(JSON.stringify({ ...config, books: [book] }))
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  await user.click(
    screen.getByRole('button', { name: 'Recheck imported entries' })
  )
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Apply changes' })).toBeEnabled()
  )
  await user.click(screen.getByRole('button', { name: 'Apply changes' }))
  expect(JSON.parse(onChange.mock.lastCall?.[0]).books).toEqual([
    {
      ...book,
      entries: [
        {
          ...book.entries[0],
          normalized_rules: refreshed.entries[0].normalized_rules,
        },
      ],
    },
  ])
})

test('stopping a worldbook recheck retains unsaved edits and discards later server results', async () => {
  const user = userEvent.setup()
  let finish!: (value: { data: unknown }) => void
  const pending = new Promise<{ data: unknown }>((done) => {
    finish = done
  })
  const post = vi.spyOn(api, 'post').mockImplementation(() => pending)
  const change = mount()
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  await user.click(screen.getByRole('switch', { name: 'Required background' }))
  await user.click(
    screen.getByRole('button', { name: 'Recheck imported entries' })
  )
  await waitFor(() => expect(post).toHaveBeenCalled())
  await user.click(screen.getByRole('button', { name: 'Stop' }))
  expect(post.mock.calls[0][2]?.signal?.aborted).toBe(true)
  await act(async () => {
    finish({
      data: {
        success: true,
        data: { ...config.books[0], warnings: ['stale'] },
      },
    })
    await pending
  })
  await user.click(screen.getByRole('button', { name: 'Apply changes' }))
  expect(JSON.parse(change.mock.lastCall?.[0]).books).toEqual([
    { ...config.books[0], required: true },
  ])
})

test('a cancelled local worldbook read never sends the file to the server', async () => {
  const user = userEvent.setup()
  const post = vi.spyOn(api, 'post')
  mount()
  const file = new File(['{}'], 'local.json', { type: 'application/json' })
  let finish!: (text: string) => void
  const pending = new Promise<string>((done) => {
    finish = done
  })
  file.text = () => pending
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  await user.upload(screen.getByLabelText('Import worldbook file'), file)
  await user.click(screen.getByRole('button', { name: 'Cancel import' }))
  await act(async () => {
    finish('{"entries":[]}')
    await pending
  })
  expect(post).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Apply changes' })).toBeEnabled()
})

test('worldbook imports and applies every keyword in long primary and secondary lists', async () => {
  const user = userEvent.setup()
  const keys = Array.from({ length: 65 }, (_, i) => `primary-${i + 1}`)
  const secondaryKeys = Array.from(
    { length: 66 },
    (_, i) => `secondary-${i + 1}`
  )
  const book = {
    ...config.books[0],
    entries: [
      {
        ...config.books[0].entries[0],
        keys,
        secondary_keys: secondaryKeys,
        secondary_logic: 'any',
      },
    ],
  }
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: { success: true, data: book },
  })
  const onChange = mount(JSON.stringify({ ...config, books: [] }))
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  const source = { entries: [{ key: keys, keysecondary: secondaryKeys }] }
  const text = JSON.stringify(source)
  const file = new File([text], 'places.json', { type: 'application/json' })
  file.text = async () => text
  await user.upload(screen.getByLabelText('Import worldbook file'), file)
  const dialog = screen.getByRole('dialog', { name: 'Manage worldbooks' })
  await within(dialog).findByRole('button', { name: 'Edit City' })
  await user.click(
    within(dialog).getByRole('button', { name: 'Apply changes' })
  )
  expect(post).toHaveBeenCalledWith(
    '/api/channel/worldbook/import',
    {
      name: 'places',
      book: source,
    },
    { signal: expect.any(AbortSignal) }
  )
  expect(JSON.parse(onChange.mock.lastCall?.[0]).books).toEqual([book])
})

test('worldbook export and reimport preserve disabled entries, order and insertion settings', async () => {
  const user = userEvent.setup()
  let exported: Blob | undefined
  vi.spyOn(URL, 'createObjectURL').mockImplementation((value) => {
    exported = value as Blob
    return 'blob:worldbook'
  })
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  const source = {
    ...config,
    semantics_version: 2,
    scan_depth: 8,
    injection_mode: 'at_depth',
    injection_depth: 3,
    placement_fallback: 'skip',
    books: [
      {
        ...config.books[0],
        enabled: false,
        required: true,
        entries: [
          {
            ...config.books[0].entries[0],
            enabled: false,
            priority: 250,
            injection_mode: 'before_last_user',
            keys: Array.from({ length: 65 }, (_, i) => `place-${i + 1}`),
          },
          {
            ...config.books[0].entries[0],
            id: 'second',
            name: 'Second',
            priority: 10,
          },
        ],
      },
    ],
  }
  const onChange = mount(JSON.stringify(source))
  await user.click(
    screen.getByRole('button', { name: 'Export worldbook configuration' })
  )
  const text = await new Promise<string>((resolve) => {
    const reader = new FileReader()
    reader.addEventListener('load', () => resolve(String(reader.result)), {
      once: true,
    })
    if (!exported) throw new Error('Expected a configuration download')
    reader.readAsText(exported)
  })
  expect(JSON.parse(text)).toEqual(source)
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  const file = new File([text], 'worldbooks.json', { type: 'application/json' })
  file.text = async () => text
  const post = vi.spyOn(api, 'post')
  await user.upload(screen.getByLabelText('Import worldbook file'), file)
  await user.click(
    within(await screen.findByRole('alertdialog')).getByRole('button', {
      name: 'Continue',
    })
  )
  expect(onChange).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Apply changes' }))
  expect(JSON.parse(onChange.mock.calls[0][0])).toEqual(source)
  expect(post).not.toHaveBeenCalled()
})

test('stable placement settings expose an explicit missing-position policy and preserve it when applied', async () => {
  const user = userEvent.setup()
  const value = { ...config, semantics_version: 2 }
  const onChange = mount(JSON.stringify(value))
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  await user.click(screen.getByRole('tab', { name: 'Matching settings' }))
  await user.click(
    screen.getByRole('combobox', {
      name: 'When the insertion position is unavailable',
    })
  )
  await user.click(
    screen.getByRole('option', {
      name: 'Skip entries without an available position',
    })
  )
  await user.click(screen.getByRole('button', { name: 'Apply changes' }))
  expect(JSON.parse(onChange.mock.calls[0][0])).toMatchObject({
    placement_fallback: 'skip',
    semantics_version: 2,
  })
})

const config: WorldbookConfig = {
  enabled: true,
  scan_depth: 4,
  max_chars: 12000,
  recursive: false,
  injection_mode: 'inherit',
  injection_depth: 0,
  books: [
    {
      id: 'book',
      name: 'Places',
      enabled: true,
      entries: [
        {
          id: 'city',
          name: 'City',
          content: 'City background',
          keys: ['city'],
          secondary_keys: [],
          secondary_logic: 'none',
          constant: false,
          enabled: true,
          priority: 100,
          whole_words: false,
          case_sensitive: false,
        },
      ],
    },
  ],
}
function mount(value = JSON.stringify(config)) {
  const onChange = vi.fn()
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { mutations: { retry: false } } })
      }
    >
      <WorldbookSettings
        channelType={1}
        scopeKey='channel-1'
        value={value}
        onChange={onChange}
      />
    </QueryClientProvider>
  )
  return onChange
}

test('worldbook edits apply only on confirmation and preserve other entries', async () => {
  const user = userEvent.setup()
  const onChange = mount()
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  const dialog = screen.getByRole('dialog', { name: 'Manage worldbooks' })
  await user.click(
    within(dialog).getByRole('switch', { name: 'Required background' })
  )
  await user.click(within(dialog).getByRole('button', { name: 'Edit City' }))
  await user.clear(within(dialog).getByLabelText('Entry content'))
  await user.type(
    within(dialog).getByLabelText('Entry content'),
    'Edited background'
  )
  expect(onChange).not.toHaveBeenCalled()
  await user.click(
    within(dialog).getByRole('button', { name: 'Apply changes' })
  )
  expect(JSON.parse(onChange.mock.lastCall?.[0]).books[0].required).toBe(true)
  expect(
    JSON.parse(onChange.mock.lastCall?.[0]).books[0].entries[0]
  ).toMatchObject({ content: 'Edited background', keys: ['city'] })
})

test('trace shows rule outcomes and separate counts without adding the needle to messages', async () => {
  const user = userEvent.setup()
  const post = vi
    .spyOn(api, 'post')
    .mockImplementation(async (_url, payload) => ({
      data: {
        success: true,
        data: {
          draft_revision: (payload as { draft_revision: string })
            .draft_revision,
          phase: 'final_request',
          entries: [],
          warnings: [],
          text: '',
          send_rules: {
            text: {
              input: 2,
              filtered: 0,
              worldbook: 1,
              assembled: 1,
              final: 2,
              tool_descriptions: 0,
            },
            rules: [
              {
                name: 'Clean',
                source: 'channel',
                status: 'changed',
                matches: 2,
                checked: 1,
                changed: 1,
              },
              {
                name: 'Clean',
                source: 'preset',
                status: 'owned',
                matches: 0,
                checked: 0,
                changed: 0,
              },
              {
                name: 'Same',
                source: 'channel',
                status: 'matched',
                matches: 1,
                checked: 1,
                changed: 0,
              },
            ],
          },
        },
      },
    }))
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorldbookPreview config={config} />
    </QueryClientProvider>
  )
  await user.type(
    screen.getByLabelText('Conversation or request JSON'),
    'sample'
  )
  const trace = screen.getByRole('textbox', { name: 'Trace text (optional)' })
  await user.type(trace, 'MARK')
  await user.click(
    screen.getByRole('button', { name: 'Preview final request' })
  )
  const report = await screen.findByRole('region', { name: 'Send-side rules' })
  expect(within(report).getByText('After send rules')).toBeVisible()
  expect(within(report).getAllByText('Clean')).toHaveLength(2)
  expect(within(report).getByText('Managed by the channel copy')).toBeVisible()
  expect(within(report).getByText('Matched without changes')).toBeVisible()
  expect(post.mock.calls[0][1]).toMatchObject({
    trace_text: 'MARK',
    request: { messages: [{ role: 'user', content: 'sample' }] },
  })
  await user.clear(trace)
  expect(screen.queryByRole('region', { name: 'Send-side rules' })).toBeNull()
  expect(screen.getByText(/Preview is out of date/)).toBeVisible()
})

test.each(['current', 'opening'])(
  'comparison keeps the successful side when %s fails',
  async (failure) => {
    const user = userEvent.setup()
    const post = vi
      .spyOn(api, 'post')
      .mockImplementation(async (_url, body) => {
        const data = body as {
          draft_revision: string
          sillytavern_preset: { user: string }
        }
        if (data.sillytavern_preset.user === failure) {
          throw new Error('Sample failed')
        }
        return {
          data: {
            success: true,
            data: {
              draft_revision: data.draft_revision,
              entries: [],
              warnings: [],
              final_request: { user: 'available-side' },
            },
          },
        }
      })
    render(
      <QueryClientProvider client={new QueryClient()}>
        <WorldbookPreview
          config={config}
          presetValue='{"user":"current"}'
          comparePreset='{"user":"opening"}'
        />
      </QueryClientProvider>
    )
    await user.type(
      screen.getByLabelText('Conversation or request JSON'),
      'sample'
    )
    await user.click(screen.getByRole('button', { name: 'Compare requests' }))
    expect(await screen.findByText(/available-side/)).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent(
      failure === 'opening' ? 'When the editor opened' : 'Current edit'
    )
    expect(screen.queryByText('No changes')).toBeNull()
    expect(post).toHaveBeenCalledTimes(2)
  }
)
test('comparison aborts both previews on cancel and accepts a new run even when old responses arrive late', async () => {
  const user = userEvent.setup()
  const pending: Array<() => void> = []
  const post = vi.spyOn(api, 'post').mockImplementation(async (_url, body) => {
    const data = body as {
      draft_revision: string
      sillytavern_preset: { user: string }
    }
    const old = pending.length < 2
    if (old) await new Promise<void>((resolve) => pending.push(resolve))
    return {
      data: {
        success: true,
        data: {
          draft_revision: data.draft_revision,
          entries: [],
          warnings: [],
          final_request: {
            [old ? 'old' : 'fresh']: data.sillytavern_preset.user,
          },
        },
      },
    }
  })
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorldbookPreview
        config={config}
        presetValue='{"user":"current"}'
        comparePreset='{"user":"opening"}'
      />
    </QueryClientProvider>
  )
  await user.type(
    screen.getByLabelText('Conversation or request JSON'),
    'sample'
  )
  const compare = () => screen.getByRole('button', { name: 'Compare requests' })
  await user.click(compare())
  await user.click(
    await screen.findByRole('button', { name: 'Cancel preview' })
  )
  expect(pending).toHaveLength(2)
  for (const call of post.mock.calls) {
    expect((call[2] as { signal: AbortSignal }).signal.aborted).toBe(true)
  }
  await user.click(compare())
  expect(await screen.findByText('/fresh')).toBeVisible()
  pending.forEach((resolve) => resolve())
  await user.tab()
  expect(screen.queryByText('/old')).toBeNull()
  expect(screen.getByText('/fresh')).toBeVisible()
})
test.each(['added', 'removed'])(
  'one %s instruction does not mark 150 unchanged messages as modified',
  async (direction) => {
    const history = Array.from({ length: 150 }, (_, index) => ({
      role: 'user',
      content: `history-${index}`,
    }))
    const full = [{ role: 'system', content: 'one instruction' }, ...history]
    const user = userEvent.setup()
    vi.spyOn(api, 'post').mockImplementation(async (_url, body) => {
      const data = body as {
        draft_revision: string
        sillytavern_preset: { user: string }
      }
      const messages =
        (data.sillytavern_preset.user === 'current') === (direction === 'added')
          ? full
          : history
      return {
        data: {
          success: true,
          data: {
            draft_revision: data.draft_revision,
            entries: [],
            warnings: [],
            final_request: { messages },
          },
        },
      }
    })
    render(
      <QueryClientProvider client={new QueryClient()}>
        <WorldbookPreview
          config={config}
          presetValue='{"user":"current"}'
          comparePreset='{"user":"opening"}'
        />
      </QueryClientProvider>
    )
    await user.type(
      screen.getByLabelText('Conversation or request JSON'),
      'sample'
    )
    await user.click(screen.getByRole('button', { name: 'Compare requests' }))
    await screen.findByText('Final request preview (no model call)')
    expect(screen.queryByText('First 100 differences shown')).toBeNull()
    expect(screen.getByText('/messages/0')).toBeVisible()
    expect(
      screen.getByText(direction === 'added' ? 'Added' : 'Removed')
    ).toBeVisible()
  }
)
test('request comparison rejects a mismatched baseline revision without hiding the current request', async () => {
  const user = userEvent.setup()
  vi.spyOn(api, 'post').mockImplementation(async (_url, body) => {
    const data = body as {
      draft_revision: string
      sillytavern_preset: { user: string }
    }
    const fresh = data.sillytavern_preset.user === 'current'
    return {
      data: {
        success: true,
        data: {
          draft_revision: fresh ? data.draft_revision : 'expired',
          entries: [],
          warnings: [],
          final_request: { user: fresh ? 'live-value' : 'outdated-value' },
        },
      },
    }
  })
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorldbookPreview
        config={config}
        presetValue='{"user":"current"}'
        comparePreset='{"user":"opening"}'
      />
    </QueryClientProvider>
  )
  await user.type(
    screen.getByLabelText('Conversation or request JSON'),
    'sample'
  )
  await user.click(screen.getByRole('button', { name: 'Compare requests' }))
  expect(await screen.findByText(/live-value/)).toBeVisible()
  expect(screen.getByRole('alert')).toHaveTextContent('Comparison unavailable')
  expect(screen.queryByText(/outdated-value/)).toBeNull()
})
test('strict send failures identify the rule without displaying an applied or final result', async () => {
  vi.spyOn(api, 'post').mockRejectedValue({
    response: {
      data: {
        message: 'Regex test failed',
        send_rules: {
          stopped: true,
          rules: [
            {
              name: 'Broken',
              source: 'channel',
              status: 'invalid',
              changed: 0,
              checked: 0,
              matches: 0,
            },
          ],
        },
      },
    },
  })
  const user = userEvent.setup()
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorldbookPreview config={config} />
    </QueryClientProvider>
  )
  await user.type(
    screen.getByLabelText('Conversation or request JSON'),
    'sample'
  )
  await user.click(
    screen.getByRole('button', { name: 'Preview final request' })
  )
  expect(await screen.findByText('Broken')).toBeVisible()
  expect(screen.queryByText('Final request preview (no model call)')).toBeNull()
})

test('matching before scripts never reports a script change or an unknown worldbook issue', async () => {
  const user = userEvent.setup()
  vi.spyOn(api, 'post').mockImplementation(async (_url, body) => ({
    data: {
      success: true,
      data: {
        draft_revision: (body as { draft_revision: string }).draft_revision,
        phase: 'before_scripts',
        placement_phase: 'before_scripts',
        text: '',
        entries: [],
        warnings: [
          'Positions shown before preset scripts; scripts were not executed',
        ],
      },
    },
  }))
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorldbookPreview config={config} />
    </QueryClientProvider>
  )
  await user.type(screen.getByLabelText('Conversation or request JSON'), 'city')
  await user.click(screen.getByRole('button', { name: 'Run matching test' }))
  expect(await screen.findByText('No background will be added.')).toBeVisible()
  expect(screen.queryByText(/A script changed the messages/)).toBeNull()
  expect(
    screen.queryByText(/worldbook reported a compatibility issue/)
  ).toBeNull()
  expect(
    screen.getByText('Matching complete. Preset scripts did not run.')
  ).toBeVisible()
})

test('preview sends the chosen model but never overrides a JSON model or duplicates the context', async () => {
  const user = userEvent.setup()
  const post = vi.spyOn(api, 'post').mockImplementation(async (_url, body) => ({
    data: {
      success: true,
      data: {
        draft_revision: (body as { draft_revision: string }).draft_revision,
        phase: 'final_request',
        text: '',
        entries: [],
        warnings: [],
        preset_model_mismatch: true,
        final_request: { messages: [] },
      },
    },
  }))
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorldbookPreview config={config} defaultModel='example' />
    </QueryClientProvider>
  )
  const input = screen.getByLabelText('Conversation or request JSON')
  await user.type(input, 'a')
  await user.click(
    screen.getByRole('button', { name: 'Preview final request' })
  )
  expect(
    await screen.findByText(
      'The model did not match the preset filter. The preset was skipped.'
    )
  ).toBeVisible()
  expect(post.mock.calls[0][1]).toMatchObject({ request: { model: 'example' } })
  const model = screen.getByRole('textbox', { name: 'Test model' })
  await user.clear(model)
  await user.type(model, 'second')
  expect(screen.getByText(/Preview is out of date/)).toBeVisible()
  await user.click(
    screen.getByRole('button', { name: 'Preview final request' })
  )
  await waitFor(() =>
    expect(post.mock.calls[1][1]).toMatchObject({
      request: { model: 'second' },
    })
  )
  await user.clear(input)
  const json = {
    model: 'explicit',
    messages: [{ role: 'user', content: 'test' }],
  }
  await user.paste(
    JSON.stringify({ ...json, _sillytavern_context: { user: 'reader' } })
  )
  expect(model).toHaveValue('explicit')
  expect(model).toHaveAttribute('readonly')
  await user.click(
    screen.getByRole('button', { name: 'Preview final request' })
  )
  await waitFor(() =>
    expect(post.mock.calls[2][1]).toMatchObject({
      request: json,
      context: { user: 'reader' },
    })
  )
  expect(post.mock.calls[2][1]).not.toHaveProperty(
    'request._sillytavern_context'
  )
  await user.clear(input)
  expect(model).toHaveValue('second')
  expect(model).not.toHaveAttribute('readonly')
})

test('invalid preview samples stay local and explain how to recover without exposing the payload', async () => {
  const user = userEvent.setup()
  const post = vi.spyOn(api, 'post')
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorldbookPreview config={config} />
    </QueryClientProvider>
  )
  const input = screen.getByLabelText('Conversation or request JSON')
  await user.click(input)
  await user.paste('{"model":"private-sample",')
  await user.click(
    screen.getByRole('button', { name: 'Preview final request' })
  )
  expect(await screen.findByText('Invalid JSON')).toBeVisible()
  expect(screen.getByRole('alert')).not.toHaveTextContent('private-sample')
  expect(input).toHaveValue('{"model":"private-sample",')
  expect(post).not.toHaveBeenCalled()
  await user.clear(input)
  expect(screen.queryByText('Invalid JSON')).toBeNull()
})

test('preview uses backend results and disappears when input changes', async () => {
  const user = userEvent.setup()
  const post = vi
    .spyOn(api, 'post')
    .mockImplementation(async (_url, payload) => ({
      data: {
        success: true,
        data: {
          draft_revision: (payload as { draft_revision: string })
            .draft_revision,
          text: 'Selected background',
          entries: [
            {
              book_id: 'book',
              id: 'city',
              name: 'City',
              status: 'included',
              reason: 'included',
              order: 1,
              placement: {
                mode: 'system_prelude',
                index: 2,
                role: 'system',
                fallback: true,
              },
            },
          ],
          warnings: [],
          placement: {
            mode: 'system_prelude',
            index: 0,
            role: 'system',
            fallback: false,
          },
        },
      },
    }))
  mount()
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  await user.click(screen.getByRole('tab', { name: 'Test matching' }))
  await user.type(screen.getByLabelText('Conversation or request JSON'), 'city')
  await user.click(screen.getByRole('button', { name: 'Run matching test' }))
  expect(await screen.findByText('Selected background')).toBeVisible()
  expect(screen.getByText('Insertion position')).toBeVisible()
  expect(screen.getByText('System prelude')).toBeVisible()
  expect(screen.getByText(/Message position 3 \(System\)/)).toBeVisible()
  expect(screen.getByText(/Fallback applied/)).toBeVisible()
  expect(screen.getByText(/#1 City/)).toBeVisible()
  expect(screen.queryByText(/system_prelude/)).not.toBeInTheDocument()
  expect(post).toHaveBeenCalledWith(
    '/api/channel/worldbook/preview',
    expect.objectContaining({
      channel_type: 1,
      config,
      request: { messages: [{ role: 'user', content: 'city' }] },
      draft_revision: expect.any(String),
    }),
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  )
  await user.type(
    screen.getByLabelText('Conversation or request JSON'),
    ' changed'
  )
  await waitFor(() =>
    expect(screen.queryByText('Selected background')).toBeNull()
  )
  post.mockRestore()
})

test('normalized worldbook entries remain directly toggleable', async () => {
  const user = userEvent.setup()
  const normalized = structuredClone(config)
  normalized.books[0].entries[0].normalized_rules = [
    { field: 'probability', action: 'ignored', detail: 'always eligible' },
  ]
  const onChange = mount(JSON.stringify(normalized))
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  const toggle = screen.getByRole('switch', { name: 'Enable City' })
  expect(toggle).toBeEnabled()
  await user.click(toggle)
  await user.click(screen.getByRole('button', { name: 'Apply changes' }))
  expect(
    JSON.parse(onChange.mock.lastCall?.[0]).books[0].entries[0].enabled
  ).toBe(false)
})

test('invalid worldbook entries show the issue and keep the toggle editable', async () => {
  const user = userEvent.setup()
  const invalid = structuredClone(config)
  invalid.books[0].entries[0].issues = ['regex']
  mount(JSON.stringify(invalid))
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  await user.click(screen.getByRole('button', { name: 'Edit City' }))
  expect(screen.getByText(/Invalid data/)).toBeVisible()
  expect(screen.getByText('regex')).toBeVisible()
  expect(screen.getByRole('switch', { name: 'Enable entry' })).toBeEnabled()
})

test('an invalid worldbook entry cannot be enabled from the editor', async () => {
  const user = userEvent.setup()
  const invalid = structuredClone(config)
  invalid.books[0].entries[0].enabled = false
  invalid.books[0].entries[0].issues = ['invalid regular expression']
  const onChange = mount(JSON.stringify(invalid))
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  await user.click(screen.getByRole('button', { name: 'Edit City' }))
  const toggle = screen.getByRole('switch', { name: 'Enable entry' })
  expect(toggle).toBeEnabled()
  await user.click(toggle)
  expect(toggle).not.toBeChecked()
  await user.click(screen.getByRole('button', { name: 'Apply changes' }))
  const saved = JSON.parse(onChange.mock.lastCall?.[0] ?? '{}')
  expect(saved.books?.[0]?.entries?.[0]?.enabled).toBe(false)
})

test('searches the overview and opens an entry with the keyboard', async () => {
  const user = userEvent.setup()
  const multiple = structuredClone(config)
  multiple.books[0].entries.push({
    ...multiple.books[0].entries[0],
    id: 'tower',
    name: 'Tower district',
    content: 'Tower background',
    keys: ['tower'],
  })
  mount(JSON.stringify(multiple))
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))

  await user.type(
    screen.getByRole('textbox', { name: 'Search entries...' }),
    'tower'
  )
  expect(
    screen.queryByRole('button', { name: 'Edit City' })
  ).not.toBeInTheDocument()
  screen.getByRole('button', { name: 'Edit Tower district' }).focus()
  await user.keyboard('{Enter}')

  await waitFor(() =>
    expect(screen.getByLabelText('Entry content')).toHaveValue(
      'Tower background'
    )
  )
})

test('overview shows enabled and disabled entries and toggles without opening the editor', async () => {
  const user = userEvent.setup()
  const multiple = structuredClone(config)
  multiple.books[0].entries.push({
    ...multiple.books[0].entries[0],
    id: 'tower',
    name: 'Tower',
    enabled: false,
  })
  const onChange = mount(JSON.stringify(multiple))
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  expect(screen.getByRole('switch', { name: 'Enable City' })).toBeChecked()
  expect(screen.getByRole('switch', { name: 'Enable Tower' })).not.toBeChecked()
  await user.click(screen.getByRole('switch', { name: 'Enable Tower' }))
  await user.click(screen.getByRole('button', { name: 'Apply changes' }))
  expect(
    JSON.parse(onChange.mock.lastCall?.[0]).books[0].entries[1].enabled
  ).toBe(true)
})

test('entry position and search survive returning from the editor', async () => {
  const user = userEvent.setup()
  const onChange = mount()
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  await user.type(
    screen.getByRole('textbox', { name: 'Search entries...' }),
    'City'
  )
  await user.click(screen.getByRole('button', { name: 'Edit City' }))
  await user.click(
    screen.getByRole('combobox', { name: 'Entry insertion position' })
  )
  await user.click(
    screen.getByRole('option', { name: 'Before the latest user message' })
  )
  await user.click(screen.getByRole('button', { name: 'Back to all entries' }))
  expect(
    screen.getByRole('textbox', { name: 'Search entries...' })
  ).toHaveValue('City')
  expect(screen.getByText('Before the latest user message')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Apply changes' }))
  expect(
    JSON.parse(onChange.mock.lastCall?.[0]).books[0].entries[0].injection_mode
  ).toBe('before_last_user')
})

test('import summary uses current issues rather than legacy blocking warning prose', async () => {
  const user = userEvent.setup()
  const old = structuredClone(config)
  old.books[0].warnings = [
    'Entry 0 is blocked by unsupported rules: depth, groupWeight',
  ]
  old.books[0].entries[0].normalized_rules = [
    {
      field: 'groupWeight',
      action: 'ignored',
      detail: 'field is not used by the gateway',
    },
  ]
  mount(JSON.stringify(old))
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  expect(screen.queryByText(/blocked by unsupported/)).not.toBeInTheDocument()
  expect(
    screen.getByText(
      'Some advanced Tavern options are not used. Keyword matching remains available.'
    )
  ).toBeVisible()
})

test('import summary reports attention entries and filters to them', async () => {
  const user = userEvent.setup()
  const multiple = structuredClone(config)
  multiple.books[0].entries.push({
    ...multiple.books[0].entries[0],
    id: 'broken',
    name: 'Broken entry',
    issues: ['regex'],
  })
  mount(JSON.stringify(multiple))
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))

  expect(screen.getByText('Imported 2 entries.')).toBeVisible()
  expect(screen.getByText('1 need attention.')).toBeVisible()
  await user.click(
    screen.getByRole('button', { name: 'Review entries needing attention' })
  )
  expect(
    screen.queryByRole('button', { name: 'Edit City' })
  ).not.toBeInTheDocument()
  expect(
    screen.getByRole('button', { name: 'Edit Broken entry' })
  ).toBeVisible()
})

test('enabling an entry with unsupported behavior asks once and keeps the supported parts', async () => {
  const user = userEvent.setup()
  const risky = structuredClone(config)
  const entry = risky.books[0].entries[0]
  entry.enabled = false
  entry.normalized_rules = [
    {
      field: 'sticky',
      action: 'risk',
      detail: 'activation timing cannot be reproduced',
      fingerprint: 'source-revision',
    },
  ]
  const onChange = mount(JSON.stringify(risky))
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  expect(screen.getByText('1 need review before they can run.')).toBeVisible()
  const toggle = screen.getByRole('switch', { name: 'Enable City' })
  expect(toggle).toHaveAttribute('aria-checked', 'false')
  await user.click(toggle)
  expect(screen.getByRole('alertdialog')).toBeVisible()
  expect(screen.getByText(/Sticky activation/)).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Confirm and enable' }))
  await user.click(screen.getByRole('button', { name: 'Apply changes' }))
  expect(
    JSON.parse(onChange.mock.lastCall?.[0]).books[0].entries[0]
  ).toMatchObject({
    enabled: true,
    normalized_rules: entry.normalized_rules,
    accepted_risks: { sticky: 'source-revision|inherit|0|1' },
  })
})

test('import summary confirms every risky entry at once', async () => {
  const user = userEvent.setup()
  const risky = structuredClone(config)
  const entry = risky.books[0].entries[0]
  entry.enabled = false
  entry.normalized_rules = [
    {
      field: 'probability',
      action: 'risk',
      detail: 'random activation cannot be reproduced',
      fingerprint: 'source-revision',
    },
  ]
  const onChange = mount(JSON.stringify(risky))
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))
  await user.click(
    screen.getByRole('button', { name: 'Confirm and enable 1 entries' })
  )
  await user.click(screen.getByRole('button', { name: 'Apply changes' }))
  expect(
    JSON.parse(onChange.mock.lastCall?.[0]).books[0].entries[0]
  ).toMatchObject({
    enabled: true,
    normalized_rules: entry.normalized_rules,
    accepted_risks: { probability: 'source-revision|inherit|0|1' },
  })
})

test('overview clearly reports when the book cannot run', async () => {
  const user = userEvent.setup()
  const disabled = structuredClone(config)
  disabled.enabled = false
  mount(JSON.stringify(disabled))
  await user.click(screen.getByRole('button', { name: 'Manage worldbooks' }))

  expect(
    screen.getByText(
      'Worldbooks or this book are turned off. Entry switches are preserved but no entries will run.'
    )
  ).toBeVisible()
})
