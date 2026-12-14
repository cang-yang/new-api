import {
  applyRegexCopyOverrides,
  collectPresetRegexScripts,
  editableRegexRulesSchema,
  importRegexScripts,
  regexCopyID,
  regexOrigin,
  regexSignature,
  usesLocalRegexID,
  type RegexConflict,
  type RegexRule,
} from './regex-rules'

type Config = Record<string, unknown>
export type RegexSource = 'tavern' | 'spreset'
export function planRegexImport(
  value: string,
  previous: Config | undefined,
  config: Config
) {
  const copies: RegexConflict[] = []
  const selected = config.regex_conflict_source
  const source: RegexSource | undefined =
    selected === 'tavern' || selected === 'spreset' ? selected : undefined
  const embedded = collectPresetRegexScripts(config.preset, {
    source,
    copies,
    conflicts: [],
  })
  const review = reviewRegexCopies(value, previous, config)
  const unresolved = copies.length > 0 && !source
  // A first import with dormant rules can still be inspected in the editor.
  // Never skip source selection when existing copies would lose ownership.
  const compare =
    unresolved &&
    (!!review ||
      config.enable_send_regex === true ||
      config.enable_embedded_regex === true)
  return {
    copies,
    source,
    review,
    compare,
    scripts: unresolved
      ? []
      : applyRegexCopyOverrides(embedded, config.regex_overrides),
  }
}
export type RegexCopyReview = {
  recovered?: Set<string>
  linked: RegexRule[]
  separate: RegexRule[]
  changed: Set<string>
  relinkedValue: string
}

// A duplicate key has no unique match. Avoid comparing every legacy pair.
function uniqueRules(rules: RegexRule[], key: (rule: RegexRule) => string) {
  const index = new Map<string, RegexRule | undefined>()
  for (const rule of rules) {
    const k = key(rule)
    index.set(k, index.has(k) ? undefined : rule)
  }
  return index
}

// Only the currently installed preset can nominate its channel copies.
// Never infer ownership from the name, expression, or a matching script ID
// in a different preset. A missing origin is reviewable but not transferable.
export function reviewRegexCopies(
  value: string,
  previous: Config | undefined,
  next: Config
): RegexCopyReview | undefined {
  const from = previous?.source_preset_id
  const to = next.source_preset_id
  if (!previous || !value.trim() || typeof to !== 'string' || !to) {
    return
  }
  let raw: unknown
  try {
    raw = JSON.parse(value)
  } catch {
    return
  }
  const current = editableRegexRulesSchema.safeParse(raw)
  if (!current.success) return
  const rules = current.data.rules
  if (new Set(rules.map((r) => r.id)).size !== rules.length) return
  const key = (rule: RegexRule) =>
    JSON.stringify([rule.stage, rule.source_script_id])
  const previousConflicts: string[] = []
  const originals = collectPresetRegexScripts(previous.preset, {
    source: previous.regex_conflict_source,
    conflicts: previousConflicts,
  })
  const originalIds = new Map(
    originals.map((s) => [regexCopyID(s.id ?? ''), regexOrigin(s)])
  )
  const legacy = rules.filter(
    (r) => from && r.source_preset_id === from && !r.source_script_id
  )
  const recovery = new Map<string, string>()
  const candidates = originals.filter(
    (s) => usesLocalRegexID(s) && typeof s.findRegex === 'string'
  )
  if (legacy.length && candidates.length) {
    // A legacy copy may have lost a long ID. Offer a repair only if both
    // sides are unique, in this exact preset, including role and depth.
    const prior = importRegexScripts(
      originals.filter((s) => typeof s.findRegex === 'string')
    ).rules
    const eligible = new Set(
      candidates
        .filter(
          (s) =>
            previous.regex_conflict_source ||
            !previousConflicts.includes(s.id ?? '')
        )
        .map((s) => regexCopyID(s.id ?? ''))
    )
    const uniqueOriginals = uniqueRules(prior, regexSignature)
    const uniqueCopies = uniqueRules(legacy, regexSignature)
    const occupied = new Set(
      rules.filter((r) => r.source_preset_id === from).map(key)
    )
    for (const copy of legacy) {
      const signature = regexSignature(copy)
      const match = uniqueOriginals.get(signature)
      const id = match?.source_script_id
      if (
        match &&
        id &&
        eligible.has(id) &&
        uniqueCopies.get(signature) === copy &&
        !occupied.has(key(match))
      ) {
        recovery.set(copy.id, id)
      }
    }
  }
  const copies = rules.filter((rule) => {
    if (rule.source_preset_id !== from) return false
    if (!rule.source_script_id) return !!from && candidates.length > 0
    return from !== to && originalIds.has(rule.source_script_id)
  })
  if (!copies.length) return

  const conflicts: string[] = []
  const scripts = collectPresetRegexScripts(next.preset, {
    source: next.regex_conflict_source,
    conflicts,
  })
  const incoming = new Map<string, RegexRule>()
  for (const script of scripts) {
    if (!script.id || typeof script.findRegex !== 'string') continue
    if (originalIds.get(regexCopyID(script.id)) !== regexOrigin(script)) {
      continue
    }
    if (!next.regex_conflict_source && conflicts.includes(script.id)) continue
    for (const rule of importRegexScripts(script).rules) {
      incoming.set(key(rule), rule)
    }
  }
  const taken = new Set(rules.filter((r) => r.source_preset_id === to).map(key))
  const linked: RegexRule[] = []
  const separate: RegexRule[] = []
  const changed = new Set<string>()
  const recovered = new Set<string>()
  const uniqueSources = uniqueRules(copies, key)
  for (const copy of copies) {
    const restored = recovery.get(copy.id)
    const rule = restored ? { ...copy, source_script_id: restored } : copy
    const id = key(rule)
    const match = incoming.get(id)
    if (
      from &&
      match &&
      !taken.has(id) &&
      (restored || uniqueSources.get(id) === copy)
    ) {
      linked.push(rule)
      if (restored) recovered.add(rule.id)
      if (
        rule.action !== match.action ||
        rule.pattern !== match.pattern ||
        rule.replacement !== match.replacement ||
        !!rule.disabled !== !!match.disabled ||
        rule.min_depth !== match.min_depth ||
        rule.max_depth !== match.max_depth ||
        JSON.stringify(rule.roles ?? []) !==
          JSON.stringify(match.roles ?? []) ||
        JSON.stringify(rule.trim_strings ?? []) !==
          JSON.stringify(match.trim_strings ?? [])
      ) {
        changed.add(rule.id)
      }
    } else {
      separate.push(copy)
    }
  }
  const kept = new Map(linked.map((rule) => [rule.id, rule]))
  const relinkedValue = linked.length
    ? JSON.stringify(
        {
          ...current.data,
          rules: rules.map((rule) =>
            kept.has(rule.id)
              ? { ...kept.get(rule.id), source_preset_id: to }
              : rule
          ),
        },
        null,
        2
      )
    : value
  return { linked, separate, changed, relinkedValue, recovered }
}
