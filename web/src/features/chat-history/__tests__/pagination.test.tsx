import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import * as replayApi from '@/features/usage-logs/api'
import { useAuthStore } from '@/stores/auth-store'

import ChatHistory from '..'
import * as historyApi from '../api'
import { transcript } from '../transcript'

afterEach(() => {
  cleanup()
  useAuthStore.getState().auth.setUser(null)
  vi.restoreAllMocks()
})

function record(id: string, time: number, conversation?: string) {
  return {
    id,
    time,
    scope: 1,
    model: 'demo',
    complete: true,
    input_complete: true,
    failed: false,
    input: JSON.stringify({
      conversation,
      messages: [{ role: 'user', content: id }],
    }),
  }
}

async function openHistory(role = 1) {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  vi.spyOn(historyApi, 'loadCapture').mockImplementation(async (id) =>
    record(id, 1)
  )
  useAuthStore.getState().auth.setUser({ id: 1, username: 'reader', role })
  const root = createRootRoute()
  const auth = createRoute({
    getParentRoute: () => root,
    id: '_authenticated',
  })
  const chats = createRoute({
    getParentRoute: () => auth,
    path: '/usage-logs/$section',
    component: ChatHistory,
  })
  const router = createRouter({
    routeTree: root.addChildren([auth.addChildren([chats])]),
    history: createMemoryHistory({ initialEntries: ['/usage-logs/chats'] }),
  })
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  await act(() => router.load())
}

const latest = Array.from({ length: 16 }, (_, i) =>
  transcript(record(`Latest ${i}`, 100 + i, i === 0 ? 'thread' : undefined))
)

it('offers an independent export from the selected chat and closes it without replaying', async () => {
  vi.spyOn(historyApi, 'loadHistory').mockResolvedValue({
    turns: [transcript(record('Export example', 1))],
    next: null,
  })
  await openHistory()
  await userEvent.click(
    await screen.findByRole('button', { name: /Export example/ })
  )
  await userEvent.click(screen.getByRole('button', { name: 'Export chat' }))
  const dialog = within(
    await screen.findByRole('dialog', { name: 'Export chat' })
  )
  expect(dialog.getByRole('radio', { name: 'TXT' })).toBeChecked()
  await userEvent.click(dialog.getByRole('radio', { name: 'JSON' }))
  expect(dialog.getByRole('radio', { name: 'JSON' })).toBeChecked()
  expect(dialog.getByRole('button', { name: 'Download' })).toBeEnabled()
  await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(historyApi.loadCapture).not.toHaveBeenCalled()
})

it('opens details as a side panel and returns to the original question with its scroll position', async () => {
  const input =
    '<additional_settings>client template</additional_settings><user_input>View the map</user_input>'
  const turn = transcript(record(input, 1))
  vi.spyOn(historyApi, 'loadHistory').mockResolvedValue({
    turns: [turn],
    next: null,
  })
  await openHistory()
  const entry = await screen.findByRole('button', { name: /View the map/ })
  expect(entry).not.toHaveTextContent('client template')
  await userEvent.click(entry)
  const reader = screen
    .getByRole('group', { name: 'You' })
    .closest('[data-history-reader]')
  if (!reader) throw new Error('missing reading pane')
  expect(reader).toHaveTextContent(input)
  reader.scrollTop = 127
  await userEvent.click(screen.getByRole('button', { name: 'Request details' }))
  expect(
    await screen.findByRole('dialog', { name: 'Request details' })
  ).toBeVisible()
  await userEvent.keyboard('{Escape}')
  expect(screen.getByRole('group', { name: 'You' })).toBeVisible()
  expect(reader).toBeInTheDocument()
  expect(reader.scrollTop).toBe(127)
})

it('restores an older page and its selection after leaving search', async () => {
  const media = window.matchMedia('(min-width: 768px)')
  vi.spyOn(window, 'matchMedia').mockReturnValue({ ...media, matches: true })
  vi.spyOn(historyApi, 'loadHistory').mockImplementation(async (page) => ({
    turns: page ? [transcript(record('Earlier trip', 1))] : latest,
    next: page ? null : { page: 1, until: 200 },
  }))
  await openHistory()
  await screen.findByRole('button', { name: /Latest 15/ })
  const list = screen.getByRole('region', { name: 'Chat history' })
  fireEvent.scroll(list)
  await userEvent.click(
    await within(list).findByRole('button', { name: /Earlier trip/ })
  )
  await userEvent.type(screen.getByRole('searchbox'), 'Latest 15{Enter}')
  await screen.findByText('Latest 15', { selector: 'strong' })
  await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
  expect(
    await screen.findByText('Earlier trip', { selector: 'strong' })
  ).toBeVisible()
  expect(
    await screen.findByRole('button', { name: /Earlier trip/ })
  ).toHaveAttribute('aria-current', 'true')
})

it('keeps one row per chat while searching and navigates matching requests in the reader', async () => {
  vi.spyOn(historyApi, 'loadHistory').mockResolvedValue({
    turns: [
      transcript(record('Map again', 2, 'route')),
      transcript(record('Map please', 1, 'route')),
    ],
    next: null,
  })
  await openHistory()
  const search = screen.getByRole('searchbox')
  await userEvent.type(search, 'Map{Enter}')
  const list = within(screen.getByRole('region', { name: 'Chat history' }))
  await userEvent.click(await list.findByRole('button', { name: /Map please/ }))
  expect(list.getAllByRole('button')).toHaveLength(1)
  expect(
    await screen.findByRole('button', { name: 'Previous match' })
  ).toBeEnabled()
  await userEvent.click(screen.getByRole('button', { name: 'Previous match' }))
  expect(screen.getByRole('button', { name: 'Previous match' })).toBeDisabled()
})

it('does not change the selected conversation while composing a search and restores it when cleared', async () => {
  const media = window.matchMedia('(min-width: 768px)')
  vi.spyOn(window, 'matchMedia').mockReturnValue({ ...media, matches: true })
  vi.spyOn(historyApi, 'loadHistory').mockResolvedValue({
    turns: latest,
    next: null,
  })
  await openHistory()
  await userEvent.click(
    await screen.findByRole('button', { name: /Latest 13/ })
  )
  const search = screen.getByRole('searchbox')
  await userEvent.type(search, 'Latest 15')
  expect(screen.getByText('Latest 13', { selector: 'strong' })).toBeVisible()
  await userEvent.keyboard('{Enter}')
  expect(
    await screen.findByText('Latest 15', { selector: 'strong' })
  ).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
  expect(
    await screen.findByText('Latest 13', { selector: 'strong' })
  ).toBeVisible()
})

it('opens the standard detail dialog from the selected chat turn and closes back to the same reader without executing', async () => {
  const id = '2026121123595900000000replay'
  vi.spyOn(historyApi, 'loadHistory').mockResolvedValue({
    turns: [],
    next: null,
  })
  vi.spyOn(historyApi, 'loadThreadContext').mockResolvedValue([])
  vi.spyOn(replayApi, 'getReplayTargets').mockResolvedValue({
    channels: [],
    model: 'demo',
    original_channel_id: 0,
  })
  vi.spyOn(replayApi, 'getReplayHistory').mockResolvedValue([])
  const execute = vi.spyOn(replayApi, 'executeBodyAuditReplay')
  await openHistory(10)
  await userEvent.type(screen.getByRole('searchbox'), `${id}{Enter}`)
  const action = await screen.findByRole('button', { name: 'Replay test' })
  await userEvent.click(action)
  const dialog = await screen.findByRole('dialog', {
    name: 'Replay and compare',
  })
  expect(dialog).toHaveAttribute('data-slot', 'dialog-content')
  expect(
    within(dialog).getByRole('link', { name: 'Open in new tab' })
  ).toHaveAttribute('href', expect.stringContaining(`request=${id}`))
  await userEvent.keyboard('{Escape}')
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(await screen.findByText(id, { selector: 'strong' })).toBeVisible()
  expect(execute).not.toHaveBeenCalled()
})

it('opens a precise request ID even from an empty continuous conversation filter', async () => {
  vi.spyOn(historyApi, 'loadThreadContext').mockRejectedValue(
    new Error('History index offline')
  )
  vi.spyOn(historyApi, 'loadHistory').mockResolvedValue({
    turns: [],
    next: null,
  })
  await openHistory()
  await userEvent.click(
    screen.getByRole('button', { name: 'Continuous chats' })
  )
  const id = '2026121123595900000000test'
  await userEvent.type(screen.getByRole('searchbox'), `${id}{Enter}`)
  expect(await screen.findByText(id, { selector: 'strong' })).toBeVisible()
})

it('opens an older request together with its thread even with no loaded list rows', async () => {
  const id = '2026121123595900000000older'
  vi.spyOn(historyApi, 'loadHistory').mockResolvedValue({
    turns: [],
    next: null,
  })
  vi.spyOn(historyApi, 'loadThreadContext').mockResolvedValue([
    transcript({ ...record('Earlier turn', 0), thread: 'Earlier turn' }),
    transcript({
      ...record(id, 1),
      thread: 'Earlier turn',
      parent: 'Earlier turn',
    }),
  ])
  await openHistory()
  await userEvent.type(screen.getByRole('searchbox'), `${id}{Enter}`)
  expect(
    await screen.findByRole('button', {
      name: /Earlier turn.*Continuous chats.*2/,
    })
  ).toBeVisible()
})

it('retries failed context before enabling chat export for a direct request', async () => {
  const id = '2026121123595900000000older'
  vi.spyOn(historyApi, 'loadHistory').mockResolvedValue({
    turns: [],
    next: null,
  })
  vi.spyOn(historyApi, 'loadThreadContext')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce([])
  await openHistory()
  await userEvent.type(screen.getByRole('searchbox'), `${id}{Enter}`)
  const retry = await screen.findByRole('button', { name: 'Retry' })
  expect(screen.getByRole('button', { name: 'Export chat' })).toBeDisabled()
  await userEvent.click(retry)
  await screen.findByRole('button', { name: 'Export chat' })
  expect(screen.getByRole('button', { name: 'Export chat' })).toBeEnabled()
})

it.each([
  ['All', false],
  ['Continuous chats', false],
  ['All', true],
] as const)(
  'selects a middle failed branch after filtering %s (clear search: %s)',
  async (kind, search) => {
    const media = window.matchMedia('(min-width: 768px)')
    vi.spyOn(window, 'matchMedia').mockReturnValue({ ...media, matches: true })
    const turns = ['root', 'failure', 'success'].map((id, i) =>
      transcript({
        ...record(id, i + 1),
        thread: 'root',
        parent: i ? 'root' : undefined,
        failed: i === 1,
        output: JSON.stringify({ output_text: `reply ${id}` }),
      })
    )
    vi.spyOn(historyApi, 'loadHistoryOptions').mockResolvedValue({
      tokens: [],
      models: [],
      groups: [],
    })
    vi.spyOn(historyApi, 'loadHistory').mockImplementation(
      async (_, __, ___, ____, filters) => ({
        turns: turns.map((turn, i) => ({
          ...turn,
          context_only: filters?.view === 'threads' && i === 1,
        })),
        next: null,
      })
    )
    await openHistory()
    if (kind !== 'All') {
      await userEvent.click(screen.getByRole('button', { name: kind }))
    }
    const replies = () =>
      screen
        .getAllByRole('group', { name: 'Client response' })
        .map((el) => el.textContent)
        .join('\n')
    await screen.findByRole('button', { name: /root.*Continuous chats/ })
    expect(replies()).toContain('reply success')
    if (search) {
      await userEvent.type(screen.getByRole('searchbox'), 'failure{Enter}')
      await screen.findByRole('button', { name: /root.*Continuous chats/ })
      expect(replies()).toContain('reply failure')
    }
    await userEvent.click(screen.getByRole('button', { name: 'Filters' }))
    await userEvent.click(screen.getByRole('button', { name: 'Failed' }))
    await userEvent.click(screen.getByRole('button', { name: 'Apply' }))
    if (search) {
      await userEvent.click(
        screen.getByRole('button', { name: 'Clear search' })
      )
    }
    await screen.findByRole('button', { name: /root.*Continuous chats/ })
    expect(replies()).toContain('reply failure')
    expect(replies()).not.toContain('reply success')
  }
)

it('applies model and group to the same turn without breaking continuous chats', async () => {
  vi.spyOn(historyApi, 'loadHistoryOptions').mockResolvedValue({
    tokens: [{ id: 1, name: 'Work' }],
    models: ['alpha', 'beta'],
    groups: ['blue', 'green'],
  })
  vi.spyOn(historyApi, 'loadHistory').mockResolvedValue({
    turns: [
      transcript({
        ...record('Turn B', 101, 'thread'),
        model: 'beta',
        group: 'green',
      }),
      transcript({
        ...record('Turn A', 100, 'thread'),
        model: 'alpha',
        group: 'blue',
      }),
    ],
    next: null,
  })
  await openHistory()
  await userEvent.click(screen.getByRole('button', { name: 'Filters' }))
  await userEvent.click(screen.getByLabelText('Models'))
  await userEvent.click(await screen.findByRole('option', { name: 'alpha' }))
  await userEvent.keyboard('{Escape}')
  await userEvent.click(screen.getByRole('button', { name: 'Apply' }))
  await userEvent.click(
    screen.getByRole('button', { name: 'Continuous chats' })
  )
  expect(
    await screen.findByRole('button', { name: /Turn A.*Continuous chats.*2/ })
  ).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: /^Filters/ }))
  await userEvent.click(screen.getByLabelText('Groups'))
  await userEvent.click(await screen.findByRole('option', { name: 'green' }))
  await userEvent.keyboard('{Escape}')
  await userEvent.click(screen.getByRole('button', { name: 'Apply' }))
  expect(
    screen.queryByRole('button', { name: /Turn A.*Continuous chats/ })
  ).not.toBeInTheDocument()
})

it('pauses an empty sparse scan and continues from its cursor on a downward gesture', async () => {
  const pages: number[] = []
  let older = false
  vi.spyOn(historyApi, 'loadHistory').mockImplementation(async (page) => {
    pages.push(page)
    if (page > 20) throw new Error('unbounded scan')
    if (older) {
      return {
        turns: [transcript(record('Archived exchange', 1, 'thread'))],
        next: null,
      }
    }
    return { turns: page ? [] : latest, next: { page: page + 1, until: 200 } }
  })
  await openHistory()
  await screen.findByRole('button', { name: /Latest 15/ })
  await userEvent.click(
    screen.getByRole('button', { name: 'Continuous chats' })
  )
  expect(
    await screen.findByText(
      'No matches in this batch. Older records are still available.'
    )
  ).toBeVisible()
  const before = pages.at(-1) ?? -1
  older = true
  fireEvent.wheel(screen.getByRole('region', { name: 'Chat history' }), {
    deltaY: 90,
  })
  expect(
    await screen.findByRole('button', {
      name: /Archived exchange.*Continuous chats/,
    })
  ).toBeVisible()
  expect(pages.at(-1)).toBe(before + 1)
})

it('opens Continuous chats directly and joins a turn found beyond the first raw log page', async () => {
  vi.spyOn(historyApi, 'loadHistory').mockImplementation(async (page) => ({
    turns: page
      ? [transcript(record('Earlier question', 1, 'thread'))]
      : latest,
    next: page ? null : { page: 1, until: 200 },
  }))
  await openHistory()
  await screen.findByRole('button', { name: /Latest 15/ })
  await userEvent.click(
    screen.getByRole('button', { name: 'Continuous chats' })
  )
  const list = within(screen.getByRole('complementary'))
  expect(
    await list.findByRole('button', {
      name: /Earlier question.*Continuous chats/,
    })
  ).toBeVisible()
  expect(
    list.queryByRole('button', { name: 'Load older records' })
  ).not.toBeInTheDocument()
})

it('loads the next page at the bottom and retries only that page after a network failure', async () => {
  const pages: number[] = []
  vi.spyOn(historyApi, 'loadHistory').mockImplementation(async (page) => {
    pages.push(page)
    if (page === 1 && pages.length === 2) throw new Error('offline')
    return {
      turns: page ? [transcript(record('Oldest result', 1))] : latest,
      next: page ? null : { page: 1, until: 200 },
    }
  })
  await openHistory()
  await screen.findByRole('button', { name: /Latest 15/ })
  const list = screen.getByRole('region', { name: 'Chat history' })
  fireEvent.scroll(list)
  await userEvent.click(
    await within(list).findByRole('button', { name: 'Retry' })
  )
  expect(
    await within(list).findByRole('button', { name: /Oldest result/ })
  ).toBeVisible()
  fireEvent.wheel(list, { deltaY: 120 })
  expect(pages).toEqual([0, 1, 1])
})
