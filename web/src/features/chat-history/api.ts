import { api } from '@/lib/api'
import { requireServerSuccess } from '@/lib/server-error-message'

import { transcript, type Capture } from './transcript'

type Envelope<T> = { success: boolean; data: T }
const base = '/api/log/self/chats'
export type HistoryOptions = {
  tokens: { id: number; name: string }[]
  models: string[]
  groups: string[]
}
export async function loadHistoryOptions(signal: AbortSignal) {
  const { data } = await api.get<Envelope<HistoryOptions>>(`${base}/options`, {
    signal,
    disableDuplicate: true,
  })
  return requireServerSuccess(data).data
}
export async function loadCapture(id: string, signal: AbortSignal) {
  const { data } = await api.get<Envelope<Capture>>(
    `${base}/${encodeURIComponent(id)}`,
    { signal, disableDuplicate: true }
  )
  return requireServerSuccess(data).data
}
export async function loadHistory(
  page: number,
  until: number,
  signal: AbortSignal,
  q: string,
  filters: { start: number; keys: string }
) {
  const { data } = await api.get<
    Envelope<{ items: Capture[]; more: boolean; until: number }>
  >(base, {
    params: { page, until, ...filters },
    headers: q ? { 'X-History-Query': encodeURIComponent(q) } : undefined,
    signal,
    disableDuplicate: true,
  })
  const result = requireServerSuccess(data).data
  const turns = result.items.map(transcript)
  return {
    turns,
    next: result.more ? { page: page + 1, until: result.until } : null,
  }
}
