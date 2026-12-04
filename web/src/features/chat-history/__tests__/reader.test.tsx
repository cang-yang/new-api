import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import { HistoryReader } from '../reader'
import { transcript } from '../transcript'

afterEach(cleanup)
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
  render(
    <HistoryReader
      turns={[turn]}
      active='req'
      query=''
      parents={new Map()}
      onDetails={open}
      onPick={() => {}}
    />
  )
  expect(screen.getByText('show the last receipt')).toBeVisible()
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

it('offers to expand an excerpt instead of silently copying it as the full reply', () => {
  const turn = transcript({
    id: 'p',
    scope: 1,
    model: 'm',
    time: 1,
    failed: false,
    complete: true,
    input_complete: true,
    preview: true,
    output: '{"choices":[{"message":{"content":"preview only"}}]}',
  })
  render(
    <HistoryReader
      turns={[turn]}
      active='p'
      query=''
      parents={new Map()}
      onDetails={() => {}}
      onPick={() => {}}
    />
  )
  expect(screen.getByRole('button', { name: 'Read full turn' })).toBeVisible()
  expect(
    screen.queryByRole('button', { name: 'Copy to clipboard' })
  ).not.toBeInTheDocument()
})
