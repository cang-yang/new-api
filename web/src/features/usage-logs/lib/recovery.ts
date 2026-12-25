import type { UsageLog } from '../data/schema'
import type { LogOtherData } from '../types'
import { parseLogOther } from './format'

type Row = Pick<UsageLog, 'id' | 'type' | 'request_id' | 'other' | 'attempts'> &
  Partial<Pick<UsageLog, 'user_id' | 'token_id'>>

export function requestOutcome(row: Row) {
  const steps = row.attempts ?? []
  const last = steps.at(-1)
  const workflow = parseLogOther(row.other)?.admin_info?.draft_review
  const retries =
    workflow?.attempts?.filter((a) => a.attempt > 1).length ??
    Math.max(0, steps.length - 1, (last?.number ?? 1) - 1)
  return { last, retries, workflow }
}

function lastEvent(other?: LogOtherData | null) {
  const events = other?.admin_info?.request_policy
  return Array.isArray(events) ? events.at(-1) : undefined
}

export function recoveryLabel(
  type: number,
  other?: LogOtherData | null,
  content = ''
) {
  const event = lastEvent(other)
  const action = event?.decision?.action
  if (type === 2 && action === 'success' && event && event.attempt > 1) {
    return 'Recovered on retry'
  }
  if (type !== 5) return
  if (action === 'retry') return 'Retry scheduled'
  if (
    other?.input_token_rejection &&
    other.error_code === 'LOCAL_INTERCEPT_INPUT_TOO_LARGE'
  ) {
    return 'Blocked'
  }
  if (
    event?.decision?.reason === 'client_canceled' ||
    other?.status_code === 499 ||
    /outcome client_gone/i.test(content)
  ) {
    return 'Client disconnected'
  }
  if (other?.error_code === 'invalid_prompt') return 'Upstream rejected input'
  if (
    /^(content_policy_violation|safety|content_filter|moderation_blocked)$/i.test(
      other?.error_code ?? ''
    ) ||
    /ended generation for content policy/i.test(content)
  ) {
    return 'Safety rejection'
  }
  if (
    other?.error_code === 'missing_required_tool_call' ||
    /did not return required tool call/i.test(content)
  ) {
    return 'Missing tool call'
  }
  if (
    other?.status_code === 429 ||
    other?.error_code === 'rate_limit_exceeded'
  ) {
    return 'Rate limit'
  }
  if (event && event.attempt > 1 && action === 'stop') return 'Retry failed'
}

// Only count outcomes on the loaded page. A scheduled retry is not proof of
// another dispatch: the caller may disconnect while waiting.
export function summarizeRecovery(rows: Row[]) {
  const totals = {
    success: 0,
    failed: 0,
    recovered: 0,
    retryFailed: 0,
    blocked: 0,
    pending: 0,
    disconnected: 0,
    started: 0,
  }
  const requests = new Map<string, Row>()
  for (const row of rows) {
    if (row.type !== 2 && row.type !== 5) continue
    const key = row.request_id
      ? `${row.user_id}:${row.token_id}:${row.request_id}`
      : `row:${row.id}`
    const previous = requests.get(key)
    if (!previous || previous.id < row.id) requests.set(key, row)
  }
  for (const row of requests.values()) {
    const { last, retries, workflow } = requestOutcome(row)
    if (last) {
      if (last.result === 'scheduled') totals.pending++
      else if (last.result === 'disconnected') totals.disconnected++
      else if (last.result === 'success' && workflow?.outcome !== 'failed') {
        totals.success++
        if (retries && workflow?.outcome !== 'fallback') totals.recovered++
      } else if (last.code === 'LOCAL_INTERCEPT_INPUT_TOO_LARGE') {
        totals.blocked++
      } else {
        totals.failed++
        if (retries) totals.retryFailed++
        if (last.reason === 'downstream_started') totals.started++
      }
      continue
    }
    const other = parseLogOther(row.other)
    const event = lastEvent(other)
    const action = event?.decision?.action
    if (action === 'retry') {
      totals.pending++
    } else if (row.type === 2 && action === 'success') {
      totals.success++
      if (event && event.attempt > 1) totals.recovered++
    } else if (
      row.type === 5 &&
      other?.input_token_rejection &&
      other.error_code === 'LOCAL_INTERCEPT_INPUT_TOO_LARGE'
    ) {
      totals.blocked++
    } else if (
      row.type === 5 ||
      event?.decision?.reason === 'stream_not_successful'
    ) {
      totals.failed++
      if (event && event.attempt > 1) totals.retryFailed++
      if (event?.decision?.reason === 'downstream_started') totals.started++
    }
  }
  return totals
}
