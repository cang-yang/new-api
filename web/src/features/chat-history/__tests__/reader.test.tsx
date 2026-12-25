import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render as renderUI, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import { useAuthStore } from '@/stores/auth-store'

import * as api from '../api'
import { HistoryReader } from '../reader'
import { transcript } from '../transcript'

const render = (ui: ReactElement) =>
  renderUI(
    <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>
  )
afterEach(() => {
  cleanup()
  useAuthStore.getState().auth.setUser(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
it('shows the question and final answer together without fetching every tool step', async () => {
  const base = {
    scope: 1,
    time: 1,
    model: 'demo',
    failed: false,
    input_complete: true,
    complete: true,
  }
  const turns = [
    transcript({
      ...base,
      id: 'a',
      input: '{"input":"Read the map"}',
      output:
        '{"output":[{"type":"function_call","name":"loadMap","arguments":"{}"}]}',
    }),
    transcript({
      ...base,
      id: 'b',
      continued: true,
      parent: 'a',
      input:
        '{"input":[{"type":"function_call_output","output":"intermediate tool value"}]}',
      output:
        '{"output":[{"type":"function_call","name":"checkMap","arguments":"{}"}]}',
    }),
    transcript({
      ...base,
      id: 'c',
      continued: true,
      parent: 'b',
      input:
        '{"input":[{"type":"function_call_output","output":"private tool value"}]}',
      output:
        '{"output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Head north."}]}]}',
    }),
  ]
  render(
    <HistoryReader
      turns={turns}
      active='c'
      query=''
      parents={
        new Map([
          ['b', 'a'],
          ['c', 'b'],
        ])
      }
      onDetails={() => {}}
      onPick={() => {}}
    />
  )
  expect(screen.getByText('Read the map')).toBeVisible()
  expect(screen.getByText('Head north.')).toBeVisible()
  expect(screen.queryByText('intermediate tool value')).not.toBeInTheDocument()
  expect(screen.queryByText('private tool value')).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: /Execution steps/ }))
  expect(screen.getByText('intermediate tool value')).toBeVisible()
  expect(screen.getByText('private tool value')).toBeVisible()
  expect(
    screen.getAllByRole('button', { name: 'Request details' })
  ).toHaveLength(3)
  const anchor = screen.getByText('Read the map').closest('[data-round]')
  expect(anchor).toHaveAttribute('data-round', 'a')
  expect(anchor).toContainElement(screen.getByText('Head north.'))
})
it('identifies speakers for assistive technology without printing names above the bubbles', () => {
  const turn = transcript({
    id: 'read',
    scope: 1,
    model: 'demo',
    time: 1,
    failed: false,
    complete: true,
    input_complete: true,
    input: '{"messages":[{"role":"user","content":"Where is it?"}]}',
    output: '{"choices":[{"message":{"content":"The west gallery."}}]}',
  })
  render(
    <HistoryReader
      turns={[turn]}
      active='read'
      query=''
      parents={new Map()}
      onDetails={() => {}}
      onPick={() => {}}
    />
  )
  expect(screen.getByRole('group', { name: 'You' })).toHaveTextContent(
    'Where is it?'
  )
  expect(
    screen.getByRole('group', { name: 'Client response' })
  ).toHaveTextContent('The west gallery.')
  expect(screen.queryByText('You', { exact: true })).not.toBeInTheDocument()
  expect(
    screen.queryByText('Client response', { exact: true })
  ).not.toBeInTheDocument()
})
it('keeps supplied context collapsed and shows a failed delivery as an error rather than an assistant success', async () => {
  const turn = transcript({
    id: 'req',
    scope: 1,
    model: 'demo',
    time: 1,
    failed: true,
    complete: true,
    input_complete: true,
    input: JSON.stringify({
      messages: [
        { role: 'assistant', content: 'from an earlier client exchange' },
        { role: 'user', content: 'show the last receipt' },
      ],
    }),
    output: '{"error":{"message":"Request declined"}}',
  })
  const open = vi.fn()
  const replay = vi.fn()
  render(
    <HistoryReader
      turns={[turn]}
      active='req'
      query=''
      parents={new Map()}
      onDetails={open}
      onReplay={replay}
      onPick={() => {}}
    />
  )
  expect(screen.getByText('show the last receipt')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Replay test' }))
  expect(replay).toHaveBeenCalledWith(turn)
  expect(open).not.toHaveBeenCalled()
  expect(screen.getByText('Request declined')).toBeVisible()
  const prior = screen
    .getByText(/Context supplied by the client/)
    .closest('details')
  expect(prior).not.toHaveAttribute('open')
  expect(
    screen.queryByText('from an earlier client exchange')
  ).not.toBeInTheDocument()
  await userEvent.click(screen.getByText(/Context supplied by the client/))
  expect(prior).toHaveAttribute('open')
  expect(
    await screen.findByText('from an earlier client exchange')
  ).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Request details' }))
  expect(open).toHaveBeenCalledWith('req')
})

it('retains the excerpt on failure and hydrates it on retry without navigating', async () => {
  useAuthStore.getState().auth.setUser({ id: 1, username: 'reader', role: 1 })
  vi.stubGlobal('IntersectionObserver', undefined)
  const pick = vi.fn()
  const open = vi
    .spyOn(api, 'loadCapture')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({
      id: 'p',
      scope: 1,
      time: 1,
      model: 'm',
      failed: false,
      input_complete: true,
      complete: true,
      output:
        '{"choices":[{"message":{"content":"preview only — final line"}}]}',
    })
  const turn = transcript({
    id: 'p',
    scope: 1,
    model: 'm',
    time: 1,
    failed: false,
    complete: true,
    input_complete: true,
    preview: true,
    answer_excerpt: true,
    output: '{"choices":[{"message":{"content":"preview only"}}]}',
  })
  render(
    <HistoryReader
      turns={[turn]}
      active='p'
      query=''
      parents={new Map()}
      onDetails={() => {}}
      onPick={pick}
    />
  )
  const retry = await screen.findByRole('button', { name: 'Retry' })
  expect(screen.getByText('preview only')).toBeVisible()
  expect(
    screen.queryByRole('button', { name: 'Copy to clipboard' })
  ).not.toBeInTheDocument()
  await userEvent.click(retry)
  expect(await screen.findByText('preview only — final line')).toBeVisible()
  expect(open).toHaveBeenCalledTimes(2)
  expect(pick).not.toHaveBeenCalled()
  expect(
    screen.queryByRole('button', { name: 'Read full turn' })
  ).not.toBeInTheDocument()
})
