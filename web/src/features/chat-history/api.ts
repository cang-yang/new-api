import { api } from '@/lib/api'
import { requireServerSuccess } from '@/lib/server-error-message'

import { transcript, type Capture } from './transcript'

type Envelope<T> = { success: boolean; data: T }
const base = '/api/log/self/chats'
export async function setHistoryParent(id: string, parent: string | null) {
  const { data } = await api.put(`${base}/${encodeURIComponent(id)}/parent`, {
    parent,
  })
  requireServerSuccess(data)
}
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
export async function loadExchanges(ids: string[], signal: AbortSignal) {
  const { data } = await api.post<Envelope<Capture[]>>(
    `${base}/export`,
    { ids },
    { signal }
  )
  return requireServerSuccess(data).data
}
export async function loadThreadContext(id: string, signal: AbortSignal) {
  const { data } = await api.get<Envelope<{ items: Capture[] }>>(
    `${base}/threads`,
    { params: { member: id }, signal, disableDuplicate: true }
  )
  return requireServerSuccess(data).data.items.map(transcript)
}
export async function loadHistory(
  page: number,
  until: number,
  signal: AbortSignal,
  q: string,
  filters: {
    start: number
    keys: string
    view?: 'threads' | 'grouped' | 'requests'
    end?: number
    models?: string[]
    groups?: string[]
  },
  cursor?: string
): Promise<{
  turns: ReturnType<typeof transcript>[]
  pending?: boolean
  next: { page: number; until: number; cursor?: string } | null
}> {
  const { data } = await api.get<
    Envelope<{
      items: Capture[]
      more: boolean
      until: number
      cursor: string
      pending?: boolean
    }>
  >(filters.view === 'threads' ? `${base}/threads` : base, {
    params: {
      page,
      until,
      cursor,
      start: filters.start,
      keys: filters.keys,
      end: filters.view === 'threads' ? filters.end : undefined,
      models:
        filters.view === 'threads' && filters.models?.length
          ? JSON.stringify(filters.models)
          : undefined,
      groups:
        filters.view === 'threads' && filters.groups?.length
          ? JSON.stringify(filters.groups)
          : undefined,
      grouped: filters.view === 'grouped' ? 1 : undefined,
    },
    headers: q ? { 'X-History-Query': encodeURIComponent(q) } : undefined,
    signal,
    disableDuplicate: true,
  })
  const result = requireServerSuccess(data).data
  const turns = result.items.map(transcript)
  return {
    turns,
    pending: result.pending,
    next: result.more
      ? { page: page + 1, until: result.until, cursor: result.cursor }
      : null,
  }
}
