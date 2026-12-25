import type { Turn } from './transcript'

// A continuation must belong to its actual parent. Concurrent requests may
// be interleaved in time and siblings are alternatives, never consecutive.
export function readingRounds(turns: Turn[]) {
  const rounds: Turn[][] = []
  const owners = new Map<string, Turn[]>()
  for (const turn of turns) {
    let row =
      turn.continued && turn.parent ? owners.get(turn.parent) : undefined
    if (!row || row.at(-1)?.id !== turn.parent) {
      row = []
      rounds.push(row)
    }
    row.push(turn)
    owners.set(turn.id, row)
  }
  return rounds
}
