import { api } from '@/lib/api'
import { requireServerSuccess } from '@/lib/server-error-message'

export type PolicyConfig = {
  options: Record<string, string>
}
export type PolicyDecision = {
  action: string
  reason: string
  source: string
  wait_ms?: number
  target?: number
}
export type PolicyEvent = {
  attempt: number
  channel_id?: number
  group?: string
  rule?: string
  status?: number
  error_code?: string
  error_source?: string
  elapsed_ms: number
  decision: PolicyDecision
  health?: string
}
type Response<T> = { success: boolean; message?: string; data: T }
export async function getPolicyConfig() {
  const response = await api.get<Response<PolicyConfig>>(
    '/api/option/request_policy'
  )
  return requireServerSuccess(response.data).data
}
export type CoolingRow = {
  structured: boolean
  channel: number
  model: string
  until: number
  probe: boolean
}
export async function getCooldowns(offset: number) {
  const r = await api.get<
    Response<{ rows: CoolingRow[]; more: boolean; available: boolean }>
  >('/api/option/request_policy/content_cooldowns', { params: { offset } })
  return requireServerSuccess(r.data).data
}
export async function changeCooldown(row: CoolingRow, action: 'try' | 'reset') {
  const r = await api.post<Response<void>>(
    '/api/option/request_policy/content_cooldowns',
    {
      channel: row.channel,
      model: row.model,
      structured: row.structured,
      action,
    }
  )
  requireServerSuccess(r.data)
}
export async function savePolicyConfig(
  options: Record<string, string>,
  previousContent?: string
) {
  const response = await api.patch<Response<PolicyConfig>>(
    '/api/option/request_policy',
    { options, previous_content_config: previousContent }
  )
  return requireServerSuccess(response.data).data
}

export async function previewContentRule(
  rule: unknown,
  model: string,
  stage: string,
  sample: string,
  structured = false,
  mode: 'condition' | 'response' = 'response'
) {
  const response = await api.post<
    Response<{
      in_scope: boolean
      matched: boolean
      incomplete?: boolean
      reason?: string
      excerpt?: string
    }>
  >('/api/option/request_policy/content_preview', {
    rule,
    model,
    stage,
    sample,
    structured,
    mode,
  })
  return requireServerSuccess(response.data).data
}
