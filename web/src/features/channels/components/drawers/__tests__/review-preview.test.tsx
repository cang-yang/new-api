/* SPDX-License-Identifier: AGPL-3.0-or-later */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, test, vi } from 'vitest'

import { api } from '@/lib/api'

import { ReviewWorkflowFields } from '../review-workflow-fields'

afterEach(() => {
  vi.restoreAllMocks()
})

function ReviewEditor() {
  const [value, change] = useState('')
  return (
    <ReviewWorkflowFields
      value={value}
      change={change}
      groups={[]}
      models={[]}
    />
  )
}

test('review regex rules retain order and switches and show the candidate even on a skip', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ data: { success: true, data: [] } })
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: {
        candidate: 'Review: example',
        material: '',
        result: {
          outcome: 'skipped',
          attempts: [],
          text: 'client copy',
          decision: {
            reason: 'conditions_not_met',
            characters: 14,
            matches: [false],
            changes: [false, true],
            preparation: {
              mode: 'all',
              conditions: 1,
              draft: [
                { order: 1, status: 'matched', matches: 2 },
                { order: 2, status: 'disabled', matches: 0 },
              ],
              material: [{ order: 1, status: 'changed', matches: 1 }],
            },
          },
        },
      },
    },
  })
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ReviewEditor />
    </QueryClientProvider>
  )
  const draft = within(
    screen.getByRole('region', { name: 'Draft regex rules' })
  )
  const message = within(
    screen.getByRole('region', { name: 'Review message regex rules' })
  )
  for (const [area, pattern] of [
    [draft, 'first'],
    [draft, 'second'],
    [message, 'third'],
  ] as const) {
    fireEvent.click(area.getByRole('button', { name: 'Add regex rule' }))
    const field = area.getAllByLabelText('Find pattern').at(-1)
    if (!field) throw new Error('Missing editor for the added regex rule')
    fireEvent.change(field, {
      target: { value: pattern },
    })
    expect(area.queryByLabelText('Direction')).toBeNull()
  }
  fireEvent.click(draft.getAllByRole('switch', { name: 'Enable rule' })[0])
  fireEvent.click(draft.getAllByRole('button', { name: 'Move rule up' })[1])
  fireEvent.click(screen.getByText('Try rules without calling a model'))
  fireEvent.change(screen.getByLabelText('Final text from draft channel'), {
    target: { value: 'client copy' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
  expect(await screen.findByText('Review: example')).toBeTruthy()
  expect(screen.getByText('client copy', { selector: 'pre' })).toBeTruthy()
  expect(screen.getByText('Matched without changes')).toBeVisible()
  expect(screen.getByText('Disabled')).toBeVisible()
  expect(screen.getByText('Not matched')).toBeVisible()
  expect(screen.queryByText(/· Unchanged/)).toBeNull()
  expect(post).toHaveBeenCalledWith(
    '/api/channel/composite/preview',
    expect.objectContaining({
      config: expect.objectContaining({
        draft_rules: [
          expect.objectContaining({ pattern: 'second' }),
          expect.objectContaining({ pattern: 'first', disabled: true }),
        ],
        material_rules: [expect.objectContaining({ pattern: 'third' })],
      }),
    })
  )
})

test('preview separates the review input from the final reply and clears stale results', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ data: { success: true, data: [] } })
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: {
        material: 'Review: <draft>original</draft>',
        result: { outcome: 'reviewed', attempts: [], text: 'final copy' },
      },
    },
  })
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ReviewWorkflowFields
        value=''
        change={() => {}}
        groups={[]}
        models={[]}
      />
    </QueryClientProvider>
  )
  fireEvent.click(screen.getByText('Try rules without calling a model'))
  fireEvent.change(screen.getByLabelText('Final text from draft channel'), {
    target: { value: 'clean' },
  })
  const source = screen.getByLabelText('Draft before receive rules (optional)')
  fireEvent.change(source, { target: { value: '<draft>original</draft>' } })
  fireEvent.change(screen.getByLabelText('Sample review reply'), {
    target: { value: 'final copy' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
  expect(
    await screen.findByText('Review: <draft>original</draft>')
  ).toBeTruthy()
  expect(screen.getByText('final copy', { selector: 'pre' })).toBeTruthy()
  expect(post).toHaveBeenCalledWith(
    '/api/channel/composite/preview',
    expect.objectContaining({
      draft: {
        text: 'clean',
        before_regex: '<draft>original</draft>',
        status: 200,
      },
    })
  )
  fireEvent.change(source, { target: { value: '' } })
  expect(screen.queryByText('Review: <draft>original</draft>')).toBeNull()
})
