import type { Turn } from './transcript'

// Both the reader and the download follow the selected branch, including
// its latest continuation, rather than flattening parallel regenerations.
export function readingPath(
  turns: Turn[],
  active: string,
  parents: ReadonlyMap<string, string>
) {
  const latestChild = new Map<string, string>()
  let fork = false
  for (const x of turns) {
    const p = parents.get(x.id)
    if (!p) continue
    if (latestChild.has(p)) fork = true
    latestChild.set(p, x.id)
  }
  if (!fork) return turns
  // Prefer the selected continuation at each fork on its ancestry. Other
  // session-only roots are independent, not alternative answers to that turn.
  const seen = new Set<string>()
  let id: string | undefined = active
  while (id && !seen.has(id)) {
    seen.add(id)
    const parent = parents.get(id)
    if (parent) latestChild.set(parent, id)
    id = parent
  }
  const path = new Set<string>()
  const members = new Set(turns.map((v) => v.id))
  for (const v of turns) {
    const p = parents.get(v.id)
    if (p && (members.has(p) || latestChild.get(p) !== v.id)) continue
    id = v.id
    while (id && !path.has(id)) {
      path.add(id)
      id = latestChild.get(id)
    }
  }
  return turns.filter((x) => path.has(x.id))
}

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
