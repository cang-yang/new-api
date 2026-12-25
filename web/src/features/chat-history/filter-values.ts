import type { Turn } from './transcript'

export const dimensions = ['keys', 'models', 'groups'] as const
export const ranges = [
  'All',
  'Today',
  'Yesterday',
  'Last 7 days',
  'Last 30 days',
  'Custom',
] as const
export type HistoryFilters = Record<(typeof dimensions)[number], string[]> & {
  range: (typeof ranges)[number]
  from: string
  to: string
  failed?: boolean
  tests?: boolean
  prior?: boolean
}
export const emptyFilters: HistoryFilters = {
  keys: [],
  models: [],
  groups: [],
  range: 'All',
  from: '',
  to: '',
}
const offsets = {
  Today: [0, 0],
  Yesterday: [-1, -1],
  'Last 7 days': [-6, 0],
  'Last 30 days': [-29, 0],
} as const
export function bounds(f: HistoryFilters, now = new Date()) {
  if (f.range === 'All') return { start: 0, end: 0 }
  if (f.range === 'Custom') {
    return {
      start: f.from ? new Date(`${f.from}T00:00:00`).getTime() / 1000 : 0,
      end: f.to ? new Date(`${f.to}T23:59:59`).getTime() / 1000 : 0,
    }
  }
  const [first, last] = offsets[f.range]
  const midnight = (offset: number) =>
    new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + offset
    ).getTime() / 1000
  return { start: midnight(first), end: midnight(last + 1) - 1 }
}
export function matchesTurn(
  v: Turn,
  f: HistoryFilters,
  start: number,
  end: number
) {
  return (
    (!f.keys.length || f.keys.includes(String(v.scope))) &&
    (!f.models.length || f.models.includes(v.model)) &&
    (!f.groups.length || f.groups.includes(v.group ?? '')) &&
    (!start || v.time >= start) &&
    (!end || v.time <= end)
  )
}
