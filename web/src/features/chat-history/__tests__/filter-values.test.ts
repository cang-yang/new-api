import { expect, it } from 'vitest'

import { bounds, emptyFilters, matchesTurn } from '../filter-values'
import { transcript } from '../transcript'

it('uses inclusive local calendar dates across month and year boundaries', () => {
  const now = new Date(2026, 0, 1, 14)
  const stamp = (day: number) => new Date(2026, 0, day).getTime() / 1000
  expect(bounds({ ...emptyFilters, range: 'Yesterday' }, now)).toEqual({
    start: stamp(0),
    end: stamp(1) - 1,
  })
  expect(bounds({ ...emptyFilters, range: 'Last 7 days' }, now)).toEqual({
    start: stamp(-5),
    end: stamp(2) - 1,
  })
  expect(
    bounds({ ...emptyFilters, range: 'Custom', to: '2026-01-01' }, now)
  ).toEqual({
    start: 0,
    end: stamp(2) - 1,
  })
})

it('compares exact key IDs and model aliases; combines facets on a single turn', () => {
  const v = transcript({
    id: '1',
    time: 30,
    model: 'work/flash',
    group: 'green',
    scope: 12,
    failed: false,
    complete: false,
    input_complete: false,
  })
  const f = {
    ...emptyFilters,
    keys: ['12', '13'],
    models: ['demo', 'work/flash'],
    groups: ['green'],
  }
  expect(matchesTurn(v, f, 30, 30)).toBe(true)
  expect(matchesTurn(v, { ...f, keys: ['1'] }, 0, 0)).toBe(false)
  expect(matchesTurn(v, { ...f, groups: ['blue'] }, 0, 0)).toBe(false)
  expect(matchesTurn(v, { ...f, models: ['flash'] }, 0, 0)).toBe(false)
  expect(matchesTurn(v, f, 31, 0)).toBe(false)
})
