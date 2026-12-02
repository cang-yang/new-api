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
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { beforeEach, expect, test, vi } from 'vitest'

import { usageLogSchema } from '../../data/schema'
import type { BodyAudit } from '../../types'
import { BodyAuditSection } from '../dialogs/body-audit-section'
import { DetailsDialog } from '../dialogs/details-dialog'

const { getAudit, executeReplay, previewReplay } = vi.hoisted(() => ({
  getAudit: vi.fn(),
  executeReplay: vi.fn(),
  previewReplay: vi.fn(),
}))
vi.mock('../../api', () => ({
  getBodyAudit: getAudit,
  executeBodyAuditReplay: executeReplay,
  previewBodyAuditReplay: previewReplay,
}))
const i18n = createInstance()
let audit: BodyAudit

async function chooseSelectOption(
  user: ReturnType<typeof userEvent.setup>,
  trigger: HTMLElement,
  option: string
) {
  await user.click(trigger)
  await user.click(await screen.findByRole('option', { name: option }))
}

beforeEach(async () => {
  vi.clearAllMocks()
  await i18n.init({
    lng: 'en',
    resources: { en: { translation: {} } },
    interpolation: { escapeValue: false },
  })
  const body = JSON.stringify({
    choices: [{ message: { content: 'Delivered answer' } }],
  })
  audit = {
    request_id: 'request-1',
    created_at: 1,
    updated_at: 1,
    model_name: 'fixture',
    channel_id: 1,
    request_body: JSON.stringify({
      messages: [{ role: 'user', content: 'Question' }],
      temperature: 0,
    }),
    request_body_encoding: 'utf-8',
    request_body_size: 90,
    request_body_truncated: false,
    response_body: JSON.stringify({
      choices: [{ message: { content: 'Upstream answer' } }],
    }),
    response_body_encoding: 'utf-8',
    response_body_size: 90,
    response_body_truncated: false,
    response_content_type: 'application/json',
    response_status: 200,
    response_complete: true,
    client_response_body: body,
    client_response_body_encoding: 'utf-8',
    client_response_body_size: body.length,
    client_response_body_truncated: false,
    client_response_content_type: 'application/json',
    client_response_status: 200,
    client_response_complete: true,
  }
  getAudit.mockImplementation(async () => audit)
})
function mount(enabled = true) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <BodyAuditSection requestId='request-1' enabled={enabled} />
      </QueryClientProvider>
    </I18nextProvider>
  )
}
test('upstream success does not mask a client delivery error', async () => {
  audit.client_response_status = 500
  mount()
  expect(
    await screen.findByText(
      'The upstream replied, but the client received an error.'
    )
  ).toBeVisible()
  expect(screen.getByText('HTTP 500')).toBeVisible()
})

test('local failures show the client request and error without inventing an upstream response', async () => {
  const original =
    '{"model":"fixture","messages":[{"role":"user","content":"Original client input"}]}'
  Object.assign(audit, {
    request_body: '',
    request_body_size: 0,
    response_body: '',
    response_body_size: 0,
    response_status: 0,
    response_complete: false,
    client_response_body:
      '{"error":{"message":"FinalRequestProcessing: preset script raised TypeError"}}',
    client_response_status: 400,
    original_request: {
      body: original,
      encoding: 'utf-8',
      size: original.length,
      truncated: false,
      complete: true,
    },
    trace: {
      id: 1,
      status: 'failed',
      outcome: 'local_error',
      source: 'relay',
      final_attempt_id: 0,
      client_terminal_kind: 'not_sent',
      completed_at: 1,
    },
    attempts: [],
  })
  const user = userEvent.setup()
  mount()
  expect(
    await screen.findByText('This request failed before it was sent upstream.')
  ).toBeVisible()
  expect(
    screen.queryByRole('tab', { name: 'Compare with upstream' })
  ).toBeNull()
  expect(
    screen.getByRole('region', { name: 'Reading content' })
  ).toHaveTextContent('FinalRequestProcessing')
  await user.click(screen.getByRole('tab', { name: 'Client Request' }))
  expect(
    screen.getByRole('region', { name: 'Reading content' })
  ).toHaveTextContent('Original client input')
  await user.click(screen.getByRole('button', { name: 'Copy raw body' }))
  expect(await navigator.clipboard.readText()).toBe(original)
  await user.click(screen.getByRole('tab', { name: 'Execution details' }))
  expect(
    screen.getByText(
      'No upstream attempt was made. See the reply for the local error.'
    )
  ).toBeVisible()
  expect(
    screen.queryByRole('button', { name: 'Replay selected attempt' })
  ).toBeNull()
})
test('opens one reply entry without duplicate response source tabs', async () => {
  mount()
  expect(await screen.findByRole('tab', { name: 'Reply' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  expect(screen.queryByRole('tab', { name: 'Client Response' })).toBeNull()
  expect(screen.queryByRole('tab', { name: 'Upstream Response' })).toBeNull()
  expect(screen.getByText('Delivered answer')).toBeVisible()
  expect(
    screen.queryByRole('tab', { name: 'Response' })
  ).not.toBeInTheDocument()
})
test('keeps all navigation outside the single reading viewport', async () => {
  mount()
  const viewport = await screen.findByRole('region', {
    name: 'Reading content',
  })
  expect(
    screen.getAllByRole('region', { name: 'Reading content' })
  ).toHaveLength(1)
  for (const tab of screen.getAllByRole('tab')) {
    expect(viewport).not.toContainElement(tab)
  }
  expect(viewport).not.toContainElement(
    screen.getByRole('button', { name: 'Copy raw body' })
  )
  expect(viewport).toHaveClass('overflow-y-auto', 'min-h-0')
})
test('copies captured bytes even while displaying a decoded final answer', async () => {
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('button', { name: 'Copy raw body' }))
  expect(await navigator.clipboard.readText()).toBe(audit.client_response_body)
})
test('comparison keeps upstream and delivered payloads distinct and raw view preserves client bytes', async () => {
  const user = userEvent.setup()
  mount()
  await user.click(
    await screen.findByRole('tab', { name: 'Compare with upstream' })
  )
  expect(screen.getByText('The captured responses differ.')).toBeVisible()
  expect(
    screen.getByRole('region', { name: 'Before processing · Upstream' })
  ).toHaveTextContent('Upstream answer')
  expect(
    screen.getByRole('region', { name: 'After processing · Client' })
  ).toHaveTextContent('Delivered answer')
  await user.click(screen.getByRole('tab', { name: 'Raw data' }))
  expect(
    screen.getByRole('region', { name: 'Reading content' })
  ).toHaveTextContent(audit.client_response_body)
})
test('missing client capture explicitly marks the upstream fallback', async () => {
  audit.client_response_status = 0
  audit.client_response_body_size = 0
  audit.client_response_complete = false
  const user = userEvent.setup()
  mount()
  expect(
    await screen.findByText(/delivery to the client is unverified/)
  ).toBeVisible()
  await user.click(screen.getByRole('tab', { name: 'Raw data' }))
  expect(screen.getByText(/legacy record/)).toBeVisible()
})
test('comparison decodes nested tool arguments without changing copied upstream bytes', async () => {
  const raw = JSON.stringify({
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          tool_calls: [
            {
              id: 'reply-1',
              type: 'function',
              function: {
                name: 'reply',
                arguments: JSON.stringify({
                  body: '第一行\n第二行 <game> C:\\notes\\new.txt',
                }),
              },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
  })
  audit.response_body = raw
  const user = userEvent.setup()
  mount()
  await user.click(
    await screen.findByRole('tab', { name: 'Compare with upstream' })
  )
  const upstream = screen.getByRole('region', {
    name: 'Before processing · Upstream',
  })
  expect(upstream).toHaveTextContent('第一行 第二行 <game> C:\\notes\\new.txt')
  expect(upstream.textContent).not.toContain('\\"body\\"')
  await user.click(
    within(upstream).getByRole('button', { name: 'Copy raw body' })
  )
  expect(await navigator.clipboard.readText()).toBe(raw)
  await user.click(screen.getByRole('button', { name: 'Raw data' }))
  expect(upstream).toHaveTextContent(raw)
})
test('identical complete captures show one shared payload with an explicit comparison result', async () => {
  audit.response_body = audit.client_response_body
  const user = userEvent.setup()
  mount()
  await user.click(
    await screen.findByRole('tab', { name: 'Compare with upstream' })
  )
  expect(
    screen.getByText('Upstream and client responses are identical.')
  ).toBeVisible()
  expect(
    screen.getAllByRole('region', { name: 'Reading content' })
  ).toHaveLength(1)
})
test('matching partial captures never claim full response equality', async () => {
  audit.response_body = audit.client_response_body
  audit.response_body_truncated = true
  const user = userEvent.setup()
  mount()
  await user.click(
    await screen.findByRole('tab', { name: 'Compare with upstream' })
  )
  expect(
    screen.getByText(
      'Capture is missing or incomplete; a full comparison is unavailable.'
    )
  ).toBeVisible()
  expect(
    screen.queryByText('Upstream and client responses are identical.')
  ).toBeNull()
})
test('truncated and interrupted captures show separate warnings', async () => {
  audit.client_response_complete = false
  audit.client_response_body_truncated = true
  mount()
  expect(await screen.findByText(/Partial capture/)).toBeVisible()
  expect(screen.getByText(/delivery may have been interrupted/)).toBeVisible()
})
test('sent request opens a single formatted view with messages and parameters together', async () => {
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('tab', { name: 'Sent Request' }))
  const content = screen.getByRole('region', { name: 'Reading content' })
  expect(content.querySelector('pre')?.textContent).toBe(
    JSON.stringify(JSON.parse(audit.request_body), null, 2)
  )
  expect(screen.queryByRole('tablist', { name: 'Display mode' })).toBeNull()
  expect(screen.queryByRole('combobox', { name: 'Reading section' })).toBeNull()
})
test('disabled audit never fetches or displays content', () => {
  mount(false)
  expect(getAudit).not.toHaveBeenCalled()
  expect(screen.queryByRole('region')).not.toBeInTheDocument()
})
test('failed retrieval can be retried without enabling replay', async () => {
  getAudit.mockRejectedValueOnce(new Error('unavailable'))
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('button', { name: /Retry/ }))
  expect(await screen.findByText('Delivered answer')).toBeVisible()
  expect(executeReplay).not.toHaveBeenCalled()
})
test('execution loads attempt bodies on demand and preserves configuration provenance', async () => {
  const first = {
    id: 1,
    attempt_no: 0,
    routing_retry_index: 0,
    channel_id: 1,
    channel_type: 1,
    channel_name: 'one',
    request_model: 'a',
    upstream_model: 'b',
    request_format: 'openai',
    upstream_format: 'openai',
    target: '/chat',
    state: 'succeeded',
    outcome: 'complete',
    http_status: 200,
    error_code: '',
    error_message: '',
    retry_action: '',
    terminal_kind: 'stop',
    complete: true,
    duration_ms: 3,
    request_body: '{"x":1}',
    request_body_encoding: 'utf-8' as const,
    request_body_size: 7,
    request_body_truncated: false,
    response_body: '{}',
    response_body_encoding: 'utf-8' as const,
    response_body_size: 2,
    response_body_truncated: false,
    config_snapshot: {
      id: 1,
      digest: 'test-digest',
      schema_version: 2,
      canonical_json: { limit: 4 },
    },
  }
  audit.attempts = [
    first,
    { ...first, id: 2, attempt_no: 1, request_body: '{"x":2}' },
  ]
  const user = userEvent.setup()
  mount()
  await screen.findByText('Delivered answer')
  expect(getAudit).toHaveBeenCalledTimes(1)
  await user.click(screen.getByRole('tab', { name: 'Execution details' }))
  await waitFor(() => expect(getAudit).toHaveBeenCalledWith('request-1', true))
  await chooseSelectOption(
    user,
    screen.getByRole('combobox', { name: 'Attempt content' }),
    'Attempt request'
  )
  expect(screen.queryByRole('tablist', { name: 'Display mode' })).toBeNull()
  expect(
    screen.getByRole('region', { name: 'Reading content' }).querySelector('pre')
      ?.textContent
  ).toBe('{\n  "x": 2\n}')
  await chooseSelectOption(
    user,
    screen.getByRole('combobox', { name: 'Attempt content' }),
    'Execution config'
  )
  expect(await screen.findByText(/test-digest/)).toBeVisible()
  expect(screen.getByRole('button', { name: 'Copy data' })).toBeVisible()
  expect(
    screen.queryByRole('button', { name: 'Copy raw body' })
  ).not.toBeInTheDocument()
  expect(executeReplay).not.toHaveBeenCalled()
  expect(previewReplay).not.toHaveBeenCalled()
})

test('the real log dialog enters one workspace and returns focus to its entry', async () => {
  const user = userEvent.setup()
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const log = usageLogSchema.parse({
    id: 1,
    user_id: 1,
    created_at: 1,
    type: 2,
    content: '',
    request_id: 'request-1',
  })
  render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <DetailsDialog log={log} open onOpenChange={() => {}} isAdmin isRoot />
      </QueryClientProvider>
    </I18nextProvider>
  )
  const entry = screen.getByRole('button', { name: 'Open audit workspace' })
  expect(getAudit).not.toHaveBeenCalled()
  await user.click(entry)
  expect(await screen.findByText('Delivered answer')).toBeVisible()
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  expect(screen.getByRole('button', { name: 'Log Details' })).toHaveFocus()
  expect(
    screen.queryByRole('button', { name: 'Open audit workspace' })
  ).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Log Details' }))
  expect(entry).toHaveFocus()
  expect(
    screen.queryByRole('region', { name: 'Body Audit' })
  ).not.toBeInTheDocument()
})
