import { orderedConfig } from './ordered-config'
import {
  helperDigest,
  helperEntries,
  helperGroups,
  presetRecord as record,
} from './preset-script-preparation'
import {
  variableId,
  variableGroups,
  variableLabel,
} from './preset-variable-path'

type Config = Record<string, unknown>
type Scalar = boolean | number | string
type Variable = {
  key: string
  name: string
  script?: string
  copy?: number
  ownerIndex?: number
  value: Scalar
  path: string[]
  property: string
  opaque?: boolean
  compatible: boolean
}
type Edit = Variable & {
  incoming: Scalar
  reason: 'local' | 'unknown' | 'conflict'
}

// Collect author defaults even before the administrator selects a runtime.
// This is editor metadata, never permission to run a helper.
async function snapshot(config: Config) {
  const ext = record(record(config.preset).extensions)
  const helper = record(ext.tavern_helper)
  const entries = helperEntries(config).filter(
    ({ script }) => script.type === 'script'
  )
  const groups = helperGroups(config)
  const copies = new Map<
    Config,
    { number: number; token: string | number; ambiguous: boolean }
  >()
  let valid = true
  for (const [id, group] of groups) {
    if (
      !id ||
      group.some((e) => typeof e.script.content !== 'string') ||
      group.filter((e) => e.enabled).length > 1
    ) {
      valid = false
    }
    if (id && group.length === 1) continue
    const sources = new Map<unknown, number>()
    for (const { script } of group) {
      sources.set(script.content, (sources.get(script.content) ?? 0) + 1)
    }
    await Promise.all(
      group.map(async ({ script }, index) => {
        const number = index + 1
        const source = script.content
        const ambiguous =
          !id || typeof source !== 'string' || sources.get(source) !== 1
        // Numbered copies are only for reporting losses. Only a unique
        // source digest may match a repeated ID across versions.
        copies.set(script, {
          number,
          ambiguous,
          token: ambiguous ? number : await helperDigest(source),
        })
      })
    )
  }
  // Keep execution order significant. A disabled duplicate can move without
  // changing who reads the values. Keep the old key for ordinary presets.
  const signature = entries.map(({ script, enabled }) => [
    script.id,
    enabled,
    script.content,
  ])
  const readersKey = copies.size
    ? [
        signature.filter(
          (_, i) => entries[i].enabled || !copies.has(entries[i].script)
        ),
        signature
          .filter(
            (_, i) => !entries[i].enabled && copies.has(entries[i].script)
          )
          .map((row) => orderedConfig(row))
          .sort(),
      ]
    : signature
  // A new reader of shared variables must not inherit private local data.
  const readers = await helperDigest(
    orderedConfig([readersKey, ext.SPreset, record(config.script_modules)])
  )
  const fields = new Map<string, Variable>()
  for (const [index, script] of [
    undefined,
    ...entries.map((e) => e.script),
  ].entries()) {
    const copy = script && copies.get(script)
    const owner = record(script ? script.data : helper.variables)
    for (const { path, data, keys, opaque } of variableGroups(owner)) {
      const hiddenKeys = new Set(opaque)
      for (const property of [...keys, ...opaque]) {
        const key = variableId(script, property, path, copy?.token)
        const raw = data[property]
        const hidden = hiddenKeys.has(property)
        fields.set(key, {
          key,
          path,
          property,
          name: variableLabel(path, property),
          value: hidden
            ? await helperDigest(orderedConfig(raw))
            : (raw as Scalar),
          opaque: hidden,
          script: script ? String(script.id) : undefined,
          copy: copy?.number,
          ownerIndex: script ? index - 1 : undefined,
          compatible: valid && !copy?.ambiguous && !hidden,
        })
      }
    }
  }
  // Bound the persisted metadata. Further differences require explicit review.
  const hashes = new Map<string, { id: string; digest: string }>()
  await Promise.all(
    [...fields.values()].slice(0, 512).map(async (field) => {
      const id = await helperDigest(JSON.stringify([readers, field.key]))
      const digest = await helperDigest(JSON.stringify([id, field.value]))
      hashes.set(field.key, { id, digest })
    })
  )
  // The review may outlive its input object. Keep this comparison local:
  // never include source text in the display rows or persisted digests.
  const matchesScripts = (preset: Config) => {
    const current = helperEntries({ preset }).filter(
      ({ script }) => script.type === 'script'
    )
    return (
      current.length === signature.length &&
      current.every(({ script, enabled }, i) => {
        const [id, active, content] = signature[i]
        return (
          script.id === id && enabled === active && script.content === content
        )
      })
    )
  }
  return { fields, readers, hashes, matchesScripts }
}

export async function planVariables(
  previous: Config | undefined,
  config: Config
) {
  const incoming = await snapshot(config)
  const edits: Edit[] = []
  const blocked: Variable[] = []
  const source = incoming.hashes.size
    ? Object.fromEntries(
        [...incoming.hashes.values()]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map(({ id, digest }) => [id, digest])
      )
    : undefined
  if (previous) {
    const local = await snapshot(previous)
    const base = record(record(previous.controls).variable_source)
    for (const item of local.fields.values()) {
      const next = incoming.fields.get(item.key)
      if (next?.opaque === item.opaque && next?.value === item.value) continue
      const hash = local.hashes.get(item.key)
      const original = hash && base[hash.id]
      if (hash && hash.digest === original) continue
      if (
        !item.compatible ||
        !next?.compatible ||
        local.readers !== incoming.readers ||
        typeof next.value !== typeof item.value
      ) {
        blocked.push(item)
        continue
      }
      let reason: Edit['reason'] = 'unknown'
      if (typeof original === 'string' && /^[a-f0-9]{64}$/.test(original)) {
        reason =
          incoming.hashes.get(item.key)?.digest === original
            ? 'local'
            : 'conflict'
      }
      edits.push({
        ...item,
        ownerIndex: next.ownerIndex,
        reason,
        incoming: next.value,
      })
    }
  }
  return { source, edits, blocked, matchesScripts: incoming.matchesScripts }
}

export function mergeVariables(
  preset: Config,
  plan: Awaited<ReturnType<typeof planVariables>>,
  choices?: ReadonlyMap<string, boolean>,
  acceptLoss?: boolean
) {
  if (plan.blocked.length && !acceptLoss) {
    throw new Error('Unconfirmed variable removal')
  }
  if (!plan.edits.length) return preset
  if (!plan.matchesScripts(preset)) throw new Error('Variable target changed')
  const result = structuredClone(preset)
  const helper = record(record(result.extensions).tavern_helper)
  // ownerIndex refers to the matched row of this exact incoming tree,
  // never the position of the local script.
  const owners = helperEntries({ preset: result }).filter(
    ({ script }) => script.type === 'script'
  )
  for (const edit of plan.edits) {
    const keep =
      choices?.get(edit.key) ?? (edit.reason === 'local' ? true : undefined)
    if (keep === undefined) throw new Error('Unresolved variable conflict')
    if (!keep) continue
    let owner =
      edit.script === undefined
        ? record(helper.variables)
        : record(owners[edit.ownerIndex ?? -1]?.script.data)
    for (const part of edit.path) {
      if (!owner || !Object.hasOwn(owner, part)) {
        throw new Error('Variable target changed')
      }
      owner = record(owner[part])
    }
    if (
      !owner ||
      !Object.hasOwn(owner, edit.property) ||
      owner[edit.property] !== edit.incoming
    ) {
      throw new Error('Variable target changed')
    }
    owner[edit.property] = edit.value
  }
  return result
}
