import { expect, test } from 'vitest'

import { summarizeRecovery, recoveryLabel } from '../recovery'

function row(
  id: number,
  request_id: string,
  type: number,
  action: string,
  attempt = 1
) {
  const event = {
    attempt,
    elapsed_ms: 1,
    decision: {
      action,
      source: 'channel',
      reason: action === 'success' ? 'request_completed' : 'recovery_same',
    },
  }
  return {
    id,
    request_id,
    type,
    other: JSON.stringify({ admin_info: { request_policy: [event] } }),
  }
}

test('two attempts on one request report one recovery even with newest row first', () => {
  const result = summarizeRecovery([
    row(2, 'a', 2, 'success', 2),
    row(1, 'a', 5, 'retry'),
  ])
  expect(result).toMatchObject({
    success: 1,
    recovered: 1,
    failed: 0,
    pending: 0,
  })
})

test('a retry with no visible final row is not counted as failed or recovered', () => {
  expect(summarizeRecovery([row(1, 'a', 5, 'retry')])).toMatchObject({
    failed: 0,
    recovered: 0,
    pending: 1,
  })
})

test('failed retry, two unlinked errors and local rejection remain separate', () => {
  const result = summarizeRecovery([
    row(1, 'a', 5, 'retry'),
    row(2, 'a', 5, 'stop', 2),
    row(3, '', 5, 'stop'),
    row(4, '', 5, 'stop'),
    {
      ...row(5, 'b', 5, 'stop'),
      other:
        '{"error_code":"LOCAL_INTERCEPT_INPUT_TOO_LARGE","input_token_rejection":{"estimated":4,"limit":3}}',
    },
  ])
  expect(result).toMatchObject({ failed: 3, blocked: 1, retryFailed: 1 })
})

test('policy messages and required-tool errors have different outcomes even with identical HTTP codes', () => {
  const other = { status_code: 502, error_code: 'upstream_error' }
  expect(
    recoveryLabel(5, other, 'AI Studio ended generation for content policy')
  ).toBe('Safety rejection')
  expect(
    recoveryLabel(
      5,
      other,
      'Internal server error: Upstream did not return required tool call'
    )
  ).toBe('Missing tool call')
  expect(
    recoveryLabel(2, other, 'Upstream did not return required tool call')
  ).toBeUndefined()
})
