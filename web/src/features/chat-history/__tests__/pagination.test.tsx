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
    name: 'Replay this client request',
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
