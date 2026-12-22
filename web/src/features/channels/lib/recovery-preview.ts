import { api } from '@/lib/api'
import { requireServerSuccess } from '@/lib/server-error-message'

import type { Recovery } from './recovery'

export type Sample = {
  model: string
  status: number
  text: string
  code: string
  stage: string
  structured: boolean
}
export async function preview(
  config: Recovery,
  channel: number | null,
  sample?: Sample
) {
  const result = await api.post<{
    success: boolean
    data: { index: number; blocked: boolean }
  }>('/api/channel/recovery/preview', { config, channel: channel ?? 0, sample })
  return requireServerSuccess(result.data).data
}
