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

const { getAudit, getStageDelivery, executeReplay, previewReplay } = vi.hoisted(
  () => ({
    getAudit: vi.fn(),
    getStageDelivery: vi.fn(async () => ({
      body: '{"choices":[{"message":{"content":"Accepted manuscript"}}]}',
      encoding: 'utf-8',
    })),
    executeReplay: vi.fn(),
    previewReplay: vi.fn(),
  })
)
vi.mock('../../api', () => ({
  getBodyAudit: getAudit,
  getReplayCapture: async (_id: string, stage: string, attempt: number) => {
    const record = audit.attempts?.find((a) => a.id === attempt)
    return record
      ? {
          body:
            stage === 'request_body'
              ? record.request_body
              : record.response_body,
          encoding: 'utf-8',
          request: stage === 'request_body',
        }
      : null
  },
  getStageDelivery,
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
function mount(
  enabled = true,
  workflow?: React.ComponentProps<typeof BodyAuditSection>['workflow']
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <BodyAuditSection
          requestId='request-1'
          enabled={enabled}
          workflow={workflow}
        />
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
  await user.click(screen.getByRole('tab', { name: 'Request' }))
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
  await user.click(await screen.findByRole('tab', { name: 'Request' }))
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
    {
      ...first,
      id: 2,
      attempt_no: 1,
      request_body: '{"x":2}',
      config_snapshot: {
        ...first.config_snapshot,
        canonical_json: {
          sillytavern_preset: {
            diagnostics: {
              stages: [
                {
                  stage: 'precompile',
                  status: 'completed',
                  details: {
                    rules: [
                      {
                        order: 3,
                        source: 'channel',
                        status: 'no_match',
                        checked: 1,
                        matches: 0,
                        changed: 0,
                      },
                    ],
                  },
                },
                {
                  stage: 'output_processing',
                  status: 'completed',
                  details: { changed: true },
                },
                {
                  stage: 'regex',
                  status: 'fallback',
                  details: {
                    checkpoint: 'before_receive',
                    rolled_back: true,
                    reason: 'unsupported_macro',
                    rules: [{ order: 7, source: 'preset', status: 'invalid' }],
                  },
                },
              ],
            },
          },
        },
      },
    },
  ]
  const user = userEvent.setup()
  mount()
  await screen.findByText('Delivered answer')
  expect(getAudit).toHaveBeenCalledTimes(1)
  await user.click(screen.getByRole('tab', { name: 'Execution details' }))
  await user.click(
    await screen.findByRole('button', { name: 'Attempt request' })
  )
  await waitFor(() =>
    expect(
      screen
        .getByRole('region', { name: 'Reading content' })
        .querySelector('pre')?.textContent
    ).toContain('"x": 2')
  )
  expect(getAudit).not.toHaveBeenCalledWith('request-1', true)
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
  await user.click(screen.getByRole('button', { name: 'Send-side rules' }))
  expect(screen.getByText('3 · Channel')).toBeVisible()
  expect(screen.getByText('No match')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Receive-side rules' }))
  expect(screen.getByText('7 · Preset')).toBeVisible()
  expect(screen.getByText('Output processing changed the reply.')).toBeVisible()
  expect(screen.getByText('Unsupported preset macro')).toBeVisible()
  expect(screen.queryByText('Intermediate steps (reverted)')).toBeNull()
  expect(
    screen
      .getByText('Unsupported preset macro')
      .compareDocumentPosition(
        screen.getByText('Output processing changed the reply.')
      ) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()
  expect(
    screen.getByText('Kept the reply from before receive rules.')
  ).toBeVisible()
  expect(screen.queryByText('3 · Channel')).toBeNull()
  await user.click(screen.getByRole('button', { name: /Attempt 1 .*#1/ }))
  expect(
    screen.queryByRole('button', { name: 'Receive-side rules' })
  ).toBeNull()
  expect(screen.queryByText('7 · Preset')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Send-side rules' })).toBeNull()
  expect(screen.queryByText('3 · Channel')).toBeNull()
  expect(executeReplay).not.toHaveBeenCalled()
  expect(previewReplay).not.toHaveBeenCalled()
})

test('review preparation shows historical rule outcomes without fetching or replaying a draft', async () => {
  const user = userEvent.setup()
  const workflow = {
    outcome: 'skipped',
    draft: { channel_id: 1, model: 'A' },
    review: { channel_id: 2, model: 'B' },
    decision: {
      review: false,
      reason: 'conditions_not_met',
      characters: 13,
      start_byte: 0,
      end_byte: 17,
      matches: [true, false],
      preparation: {
        mode: 'all',
        conditions: 2,
        draft: [
          { order: 1, status: 'disabled', matches: 0 },
          { order: 2, status: 'matched', matches: 3 },
        ],
        material: [{ order: 1, status: 'no_match', matches: 0 }],
      },
    },
    attempts: [
      {
        stage: 'draft' as const,
        attempt: 1,
        outcome: 'accepted',
        output_id: 'accepted',
      },
    ],
  }
  mount(true, workflow)
  await user.click(
    await screen.findByRole('button', { name: 'Review preparation' })
  )
  expect(screen.getByText('Matched without changes')).toBeVisible()
  expect(screen.getByText('No match')).toBeVisible()
  expect(screen.getByText('Match all conditions')).toBeVisible()
  expect(screen.getByText('Not matched')).toBeVisible()
  expect(screen.queryByText('Accepted manuscript')).toBeNull()
  expect(getStageDelivery).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Final reply' }))
  expect(await screen.findByText('Delivered answer')).toBeVisible()
  expect(previewReplay).not.toHaveBeenCalled()
  expect(executeReplay).not.toHaveBeenCalled()
})

test('empty review output stops before conditions and does not display a false zero character count', async () => {
  mount(true, {
    outcome: 'skipped',
    draft: { channel_id: 1, model: 'A' },
    review: { channel_id: 2, model: 'B' },
    attempts: [{ stage: 'draft', attempt: 1, outcome: 'accepted' }],
    decision: {
      review: false,
      reason: 'review_regex_failed',
      characters: 0,
      start_byte: 0,
      end_byte: 0,
      preparation: {
        mode: 'any',
        conditions: 1,
        stopped_at: 'material',
        empty: true,
        material: [{ order: 1, status: 'changed', matches: 0 }],
      },
    },
  })
  const user = userEvent.setup()
  await user.click(
    await screen.findByRole('button', { name: 'Review preparation' })
  )
  expect(
    screen.getByText('The review copy was empty after this step.')
  ).toBeVisible()
  expect(screen.queryByText(/Character count/)).toBeNull()
  expect(screen.queryByText('Not matched')).toBeNull()
})

test.each([true, false])(
  'partial review uses only an explicit client draft range, present=%s',
  async (recorded) => {
    const user = userEvent.setup()
    mount(true, {
      outcome: 'fallback',
      partial: true,
      draft: { channel_id: 1, model: 'A' },
      review: { channel_id: 2, model: 'B' },
      decision: {
        review: true,
        reason: 'matched',
        characters: 4,
        start_byte: 0,
        end_byte: 4,
        ...(recorded
          ? {
              merge_target: { start_byte: 9, end_byte: 19 },
              merge_error: 'merge_limit',
            }
          : {}),
      },
      attempts: [
        {
          stage: 'draft',
          attempt: 1,
          outcome: 'accepted',
          output_id: 'accepted',
        },
        { stage: 'review', attempt: 1, outcome: 'accepted' },
      ],
    })
    await user.click(
      await screen.findByRole('button', { name: 'Accepted draft' })
    )
    expect(await screen.findByText('Accepted manuscript')).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Review preparation' })
    ).toBeNull()
    expect(screen.queryByText('Acce')).toBeNull()
    if (recorded) {
      expect(screen.getByText('manuscript')).toBeInTheDocument()
      expect(screen.getByText(/review_reason_merge_limit/)).toBeVisible()
    }
  }
)
test('reads the accepted draft or compares it to delivery without replaying', async () => {
  const user = userEvent.setup()
  mount(true, {
    outcome: 'reviewed',
    draft: { channel_id: 1, model: 'd' },
    review: { channel_id: 2, model: 'r' },
    attempts: [
      {
        stage: 'draft',
        attempt: 2,
        outcome: 'accepted',
        output_id: 'accepted',
      },
    ],
  })
  expect(await screen.findByText('Delivered answer')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Accepted draft' }))
  expect(await screen.findByText('Accepted manuscript')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Compare draft' }))
  expect(await screen.findByText(/Accepted/, { selector: 'del' })).toBeVisible()
  expect(screen.getByText(/Delivered/, { selector: 'ins' })).toBeVisible()
  expect(previewReplay).not.toHaveBeenCalled()
  expect(executeReplay).not.toHaveBeenCalled()
})

test('a missing review capture never opens an unrelated attempt or reports a previous retry as the final cause', async () => {
  mount(true, {
    outcome: 'fallback',
    draft: { channel_id: 1, model: 'd' },
    review: { channel_id: 2, model: 'r' },
    attempts: [
      {
        stage: 'review',
        attempt: 1,
        outcome: 'retry',
        reason: 'previous_failure',
        status: 502,
      },
      {
        stage: 'review',
        attempt: 2,
        outcome: 'failed',
        reason: 'response_validation',
        audit_id: 99,
      },
    ],
  })
  expect(
    await screen.findByText(/Review channel.*response_validation/)
  ).toBeVisible()
  expect(screen.queryByText(/previous_failure/)).toBeNull()
  expect(screen.queryByRole('button', { name: /Attempt response/ })).toBeNull()
})

test('a review transport success does not hide a subsequent stage failure', async () => {
  const user = userEvent.setup()
  audit.trace = {
    id: 1,
    status: 'succeeded',
    outcome: 'composite',
    source: 'relay',
    final_attempt_id: 0,
    client_terminal_kind: 'protocol_terminal',
    completed_at: 1,
  }
  audit.attempts = [
    {
      id: 12,
      attempt_no: 1,
      channel_id: 2141,
      http_status: 200,
      state: 'succeeded',
      complete: true,
      response_body: '{"choices":[{"message":{"content":"Wire manuscript"}}]}',
    } as NonNullable<BodyAudit['attempts']>[number],
  ]
  mount(true, {
    outcome: 'fallback',
    draft: { channel_id: 2140, model: 'A' },
    review: { channel_id: 2141, model: 'B' },
    attempts: [
      {
        stage: 'review',
        attempt: 1,
        audit_id: 12,
        outcome: 'failed',
        upstream_status: 200,
        status: 500,
        reason: 'response_validation',
        retry_stop: 'time_budget',
      },
    ],
  })
  expect(await screen.findByText('Delivered answer')).toBeVisible()
  expect(
    screen.getByText(
      /Upstream response.*HTTP 200.*Stage status 500.*response_validation.*time_budget/
    )
  ).toBeVisible()
  expect(screen.queryByText('Wire manuscript')).not.toBeInTheDocument()
  await user.click(
    screen.getByRole('button', { name: /Attempt response.*2141/ })
  )
  expect(await screen.findByText('Wire manuscript')).toBeVisible()
  expect(previewReplay).not.toHaveBeenCalled()
  expect(executeReplay).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: /2141.*HTTP 200/ })).toBeVisible()
  expect(
    screen.getByText(/Stage status 500.*response_validation.*time_budget/)
  ).toBeVisible()
})

test.each([true, false])(
  'a failed review preparation stays distinct from the only real upstream call, receive=%s',
  async (receive) => {
    const user = userEvent.setup()
    audit.trace = {
      id: 1,
      status: 'succeeded',
      outcome: 'composite',
      source: 'relay',
      final_attempt_id: 0,
      client_terminal_kind: 'protocol_terminal',
      completed_at: 1,
    }
    audit.attempts = [
      {
        id: 12,
        attempt_no: 0,
        channel_id: 10,
        http_status: 200,
        state: 'succeeded',
        complete: true,
        response_body: '{"choices":[{"message":{"content":"A response"}}]}',
      } as NonNullable<BodyAudit['attempts']>[number],
    ]
    mount(true, {
      outcome: 'fallback',
      dispatches: 1,
      draft: { channel_id: 10, model: 'a' },
      review: { channel_id: 20, model: 'b' },
      attempts: [
        { stage: 'draft', attempt: 1, outcome: 'accepted', audit_id: 12 },
        {
          stage: 'review',
          attempt: 1,
          outcome: 'failed',
          preparation_failure: receive
            ? {
                stage: 'regex',
                receive_rules: {
                  stopped: true,
                  rules: [
                    {
                      source: 'channel',
                      order: 4,
                      status: 'unsupported',
                      checked: 0,
                      matches: 0,
                      changed: 0,
                    },
                  ],
                },
              }
            : {
                stage: 'precompile',
                send_rules: {
                  stopped: true,
                  rules: [
                    {
                      source: 'channel',
                      order: 4,
                      status: 'required',
                      matches: 0,
                      checked: 1,
                      changed: 0,
                    },
                  ],
                },
              },
        },
      ],
    })
    expect(
      await screen.findByText(
        receive
          ? /Review channel.*Failed before sending upstream.*Receive-side rules.*Rule #4.*Unsupported preset macro/
          : /Review channel.*Failed before sending upstream.*Rule #4.*Required match missing/
      )
    ).toBeVisible()
    expect(screen.getByText('Delivered answer')).toBeVisible()
    await user.click(screen.getByRole('tab', { name: 'Execution details' }))
    expect(screen.getByText('4 · Channel')).toBeVisible()
    expect(
      screen.getByRole('button', {
        name: /B .*#20.*Failed before sending upstream/,
      })
    ).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('button', { name: /#20.*HTTP/ })).toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Resend captured upstream input' })
    ).toBeNull()
    await user.click(screen.getByRole('button', { name: /A .*#10.*HTTP 200/ }))
    expect(await screen.findByText('A response')).toBeVisible()
    expect(screen.queryByText('4 · Channel')).toBeNull()
    expect(executeReplay).not.toHaveBeenCalled()
    expect(previewReplay).not.toHaveBeenCalled()
  }
)

test.each([true, false])(
  'local script preparation is explained only on admin surfaces, admin=%s',
  async (isAdmin) => {
    const user = userEvent.setup()
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const log = usageLogSchema.parse({
      id: 1,
      user_id: 1,
      created_at: 1,
      type: 5,
      content: '',
      request_id: 'request-1',
      other: JSON.stringify({
        admin_info: {
          preparation_failure: {
            stage: 'script',
            script: {
              hook: 'FinalRequestProcessing',
              kind: 'TypeError',
              module_line: 42,
              module_column: 7,
            },
          },
        },
      }),
    })
    audit.trace = {
      id: 1,
      status: 'failed',
      outcome: 'local_error',
      source: 'relay',
      final_attempt_id: 0,
      client_terminal_kind: 'not_sent',
      completed_at: 1,
    }
    audit.attempts = []
    render(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <DetailsDialog
            log={log}
            open
            onOpenChange={() => {}}
            isAdmin={isAdmin}
            isRoot={isAdmin}
          />
        </QueryClientProvider>
      </I18nextProvider>
    )
    if (!isAdmin) {
      expect(screen.queryByText(/FinalRequestProcessing/)).toBeNull()
      return
    }
    expect(
      screen.getByText(/Preset script.*FinalRequestProcessing.*TypeError.*42:7/)
    ).toBeVisible()
    await user.click(
      screen.getByRole('button', { name: 'Open audit workspace' })
    )
    await user.click(
      await screen.findByRole('tab', { name: 'Execution details' })
    )
    expect(
      within(screen.getByRole('region', { name: 'Body Audit' })).getByText(
        /FinalRequestProcessing.*TypeError/
      )
    ).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Attempt response' })
    ).toBeNull()
    expect(executeReplay).not.toHaveBeenCalled()
  }
)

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
