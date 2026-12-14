import { tokenizer, type Expression, type Statement } from 'acorn'

import type { EditablePreset, PresetEntry } from './sillytavern-editor'

type Match = { text: string; starts: boolean }
type Cluster = { label: string; tests: Match[] }
type Category = { name: string; names: string[]; clusters?: Cluster[] }
export type CategoryPanel = {
  categories: Category[]
  exempt: Set<string>
  managed: Set<string>
}

export type CategoryNotice = {
  missing: string[]
  ambiguous: string[]
  managed: string[]
}

// Decode only the literal subset used by the menu, never evaluate a helper
// function, user regex, property getter or dynamic category expression.
function dictionary(node?: Expression | null) {
  if (node?.type !== 'ObjectExpression') {
    throw new Error('Expected literal table')
  }
  const result = new Map<string, Expression>()
  for (const p of node.properties) {
    if (
      p.type !== 'Property' ||
      p.computed ||
      p.kind !== 'init' ||
      p.method ||
      p.shorthand
    ) {
      throw new Error('Dynamic table')
    }
    const name = p.key.type === 'Identifier' ? p.key.name : text(p.key)
    if (result.has(name)) throw new Error('Duplicate key')
    result.set(name, p.value)
  }
  return result
}

function text(node?: { type: string; value?: unknown } | null) {
  if (
    node?.type !== 'Literal' ||
    typeof node.value !== 'string' ||
    !node.value.trim() ||
    node.value.length > 320
  ) {
    throw new Error('Expected literal name')
  }
  return node.value
}

function list(node?: Expression | null) {
  if (node?.type !== 'ArrayExpression' || node.elements.length > 500) {
    throw new Error('Expected literal list')
  }
  return node.elements.map((item) => {
    if (!item || item.type === 'SpreadElement') throw new Error('Dynamic list')
    return item
  })
}

// Only n.indexOf(<literal>) === 0, >= 0, and their disjunctions.
function tests(node: Expression, depth = 0): Match[] {
  if (depth > 24) throw new Error('Cluster expression too deep')
  if (node.type === 'LogicalExpression' && node.operator === '||') {
    return [...tests(node.left, depth + 1), ...tests(node.right, depth + 1)]
  }
  if (
    node.type !== 'BinaryExpression' ||
    (node.operator !== '===' && node.operator !== '>=') ||
    node.right.type !== 'Literal' ||
    node.right.value !== 0 ||
    node.left.type !== 'CallExpression' ||
    node.left.arguments.length !== 1
  ) {
    throw new Error('Unsupported cluster')
  }
  const call = node.left.callee
  if (
    call.type !== 'MemberExpression' ||
    call.computed ||
    call.object.type !== 'Identifier' ||
    call.object.name !== 'n' ||
    call.property.type !== 'Identifier' ||
    call.property.name !== 'indexOf'
  ) {
    throw new Error('Unsupported matcher')
  }
  return [
    { text: text(node.left.arguments[0]), starts: node.operator === '===' },
  ]
}

function clusters(rule: Expression) {
  const spec = dictionary(rule)
  const def = spec.get('def')
  if (def?.type !== 'Literal' || def.value !== true) {
    throw new Error('Unsupported switch')
  }
  if (spec.size === 1) return [{ label: '', tests: [] }]
  const fn = spec.get('cluster')
  if (
    fn?.type !== 'FunctionExpression' ||
    fn.params.length !== 1 ||
    fn.params[0].type !== 'Identifier' ||
    fn.params[0].name !== 'name' ||
    [...spec.keys()].some(
      (k) => !['def', 'cluster', 'clusterLabel', 'partial'].includes(k)
    )
  ) {
    throw new Error('Missing cluster')
  }
  const labels = dictionary(spec.get('clusterLabel'))
  const body = fn.body.body
  const first = body[0]
  const last = body.at(-1)
  if (
    first?.type !== 'VariableDeclaration' ||
    first.declarations.length !== 1 ||
    last?.type !== 'ReturnStatement' ||
    last.argument?.type !== 'Literal' ||
    last.argument.value !== '' ||
    body.length < 3
  ) {
    throw new Error('Unknown default')
  }
  const { id, init } = first.declarations[0]
  if (
    id.type !== 'Identifier' ||
    id.name !== 'n' ||
    init?.type !== 'CallExpression' ||
    init.callee.type !== 'Identifier' ||
    init.callee.name !== 'normText' ||
    init.arguments.length !== 1 ||
    init.arguments[0].type !== 'Identifier' ||
    init.arguments[0].name !== 'name'
  ) {
    throw new Error('Unknown normalization')
  }
  const result = body.slice(1, -1).map((statement) => {
    if (
      statement.type !== 'IfStatement' ||
      statement.alternate ||
      statement.consequent.type !== 'ReturnStatement'
    ) {
      throw new Error('Unknown cluster branch')
    }
    return {
      label: text(labels.get(text(statement.consequent.argument))),
      tests: tests(statement.test),
    }
  })
  if (new Set(result.map((c) => c.label)).size !== result.length) {
    throw new Error('Duplicate cluster labels')
  }
  return result
}

function key(value: string) {
  return value
    .normalize('NFKC')
    .replace(/@\s*\d+\s*$/, '')
    .replaceAll(/\s+/g, '')
    .toLowerCase()
}

export function readCategoryPanel(
  body: Statement[],
  source: string
): CategoryPanel | undefined {
  const declarations = new Map<string, Expression>()
  const writers = new Map<string, string>()
  for (const statement of body) {
    if (statement.type === 'VariableDeclaration') {
      for (const item of statement.declarations) {
        if (item.id.type !== 'Identifier' || !item.init) continue
        if (
          ![
            'REORG_V3',
            'RADIO_RULES',
            'RADIO_EXEMPT',
            'EXCLUSIVE_PAIRS',
            'promptEntries',
            'CONDITIONAL_RULES',
          ].includes(item.id.name)
        ) {
          continue
        }
        if (declarations.has(item.id.name)) return
        declarations.set(item.id.name, item.init)
      }
    }
    if (
      statement.type === 'FunctionDeclaration' &&
      ['radioSiblingsToClose', 'applyRadioExclusive'].includes(
        statement.id.name
      )
    ) {
      if (writers.has(statement.id.name)) return
      // Don't accept a code sample in a string or comment as the write path.
      const fragment = source.slice(statement.start, statement.end)
      if (fragment.length > 16384) return
      const parts: string[] = []
      for (const token of tokenizer(fragment, { ecmaVersion: 2022 })) {
        const kind = token.type.label
        if (kind === 'string' || kind === 'regexp' || kind === 'template') {
          parts.push('#')
        } else parts.push(fragment.slice(token.start, token.end))
      }
      writers.set(statement.id.name, parts.join(''))
    }
  }
  const siblings = writers.get('radioSiblingsToClose')
  const write = writers.get('applyRadioExclusive')
  if (
    !siblings?.includes(
      'if(radioIsExempt(r))return;if(radioClusterOf(slug,r.name)!==cluster)return;out.push(r)'
    ) ||
    !write?.includes(
      'varsibs=radioSiblingsToClose(row,slug)||[];varrows=[row].concat(sibs);'
    ) ||
    !write.includes('desired[r.id]=(r===row)') ||
    !write.includes('PresetAdapter.applyEnabledEntries(entries,desired)')
  ) {
    return
  }
  if (list(declarations.get('EXCLUSIVE_PAIRS')).length) return
  const exempt = new Set<string>()
  const managed = new Set<string>()
  for (const item of list(declarations.get('RADIO_EXEMPT'))) {
    const row = dictionary(item)
    exempt.add(text(row.get('id')))
    exempt.add(key(text(row.get('key'))))
  }
  for (const prompt of dictionary(declarations.get('promptEntries')).values()) {
    const row = dictionary(prompt)
    managed.add(text(row.get('id')))
    managed.add(key(text(row.get('name'))))
    for (const alias of list(row.get('aliases'))) managed.add(key(text(alias)))
  }
  for (const item of list(declarations.get('CONDITIONAL_RULES'))) {
    for (const name of list(dictionary(item).get('names'))) {
      managed.add(key(text(name)))
    }
  }
  const rules = dictionary(declarations.get('RADIO_RULES'))
  const categories: Category[] = []
  const namesSeen = new Set<string>()
  for (const item of list(
    dictionary(declarations.get('REORG_V3')).get('groups')
  )) {
    const row = dictionary(item)
    const name = text(row.get('name'))
    const slug = text(row.get('slug'))
    const names = list(row.get('items')).map(text)
    for (const value of names) {
      if (!key(value) || namesSeen.has(key(value)) || namesSeen.size >= 500) {
        return
      }
      namesSeen.add(key(value))
    }
    const rule = rules.get(slug)
    if (categories.some((g) => g.name === name) || categories.length >= 64) {
      return
    }
    try {
      categories.push({
        name,
        names,
        clusters: rule && slug !== 'thinking' ? clusters(rule) : undefined,
      })
    } catch {
      // Never turn an unrecognised exclusive group into independent switches.
      continue
    }
  }
  return { categories, exempt, managed }
}

type Row = { id: string; label: string }
type NamedGroup = {
  name: string
  category: string
  notice: CategoryNotice
  radio: boolean
  selector?: 'entries'
  items: Row[]
}

// Resolve names against the current order on each edit. Caching resolved
// identifiers with script code would bind a second preset to the wrong rows.
export function resolveCategoryPanel(
  panel: CategoryPanel,
  preset: EditablePreset,
  entries: PresetEntry[]
): NamedGroup[] {
  const order = preset.prompt_order.find((o) => o.character_id === 100001)
  if (
    !order ||
    preset.prompt_order.filter((o) => o.character_id === 100001).length !== 1
  ) {
    return []
  }
  const ids = new Set(order.order.map((o) => o.identifier))
  const index = new Map<string, PresetEntry[]>()
  for (const entry of entries) {
    if (!ids.has(entry.identifier) || typeof entry.name !== 'string') continue
    const name = key(entry.name)
    if (!index.has(name)) index.set(name, [])
    index.get(name)?.push(entry)
  }
  const result: NamedGroup[] = []
  for (const group of panel.categories) {
    const previous = result.length
    const notice: CategoryNotice = { missing: [], ambiguous: [], managed: [] }
    const options = new Map<string, Row[]>()
    const excluded = new Set<string>()
    const switches: Row[] = []
    for (const label of group.names) {
      const matches = index.get(key(label)) ?? []
      const entry = matches.length === 1 ? matches[0] : undefined
      const actual = entry?.name ?? label
      const normalized = actual.normalize('NFKC')
      const cluster = group.clusters?.find(
        (c) =>
          !c.tests.length ||
          c.tests.some((test) =>
            test.starts
              ? normalized.startsWith(test.text)
              : normalized.includes(test.text)
          )
      )
      if (!entry || entry.marker) {
        if (matches.length > 1) notice.ambiguous.push(label)
        else notice.missing.push(label)
        if (cluster) excluded.add(cluster.label)
        continue
      }
      const id = entry.identifier
      if (
        panel.managed.has(id) ||
        panel.managed.has(key(actual)) ||
        /^(🔒丨(?:文风|Prism)|⚫|👤|┏|┗)|AI对话|大总结模式|嘤嘤札记(?!字段解释)|系统提示词|使用指南|Chat History|Agent System Prompt/.test(
          normalized
        )
      ) {
        notice.managed.push(label)
        continue
      }
      if (/[┌┏]/.test(actual.slice(0, 8))) continue
      const item = { id, label: actual }
      if (!cluster || panel.exempt.has(id) || panel.exempt.has(key(actual))) {
        switches.push(item)
        continue
      }
      if (!options.has(cluster.label)) options.set(cluster.label, [])
      options.get(cluster.label)?.push(item)
    }
    for (const [suffix, items] of options) {
      if (excluded.has(suffix) || items.length < 2) continue
      result.push({
        category: group.name,
        name: suffix ? `${group.name} · ${suffix}` : group.name,
        notice,
        radio: true,
        selector: 'entries',
        items,
      })
    }
    if (
      switches.length ||
      (previous === result.length &&
        Object.values(notice).some((names) => names.length))
    ) {
      result.push({
        category: group.name,
        name: group.name,
        notice,
        radio: false,
        items: switches,
      })
    }
  }
  return result
}
