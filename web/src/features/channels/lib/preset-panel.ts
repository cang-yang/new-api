import {
  parse,
  type Expression,
  type SpreadElement,
  type Statement,
} from 'acorn'

import {
  readCategoryPanel,
  type CategoryPanel,
  type CategoryNotice,
} from './preset-categories'
import { pairedDispatch } from './preset-paired-syntax'
import {
  shortcutScope,
  shortcutMode,
  choiceContract,
  hasTextEditor,
  textExclusions,
} from './preset-shortcut-syntax'

type Item = Expression | SpreadElement | undefined | null
type Binding = {
  id: string
  label: string
  editOnly?: boolean
  browserOnly?: boolean
}
export type PanelGroup = {
  name: string
  category?: string
  notice?: CategoryNotice
  radio: boolean
  items: Binding[]
  titleKey?: 'Quick options' | 'Writing filters'
  selector?: 'entries' | 'mode'
}
export type PanelAction = {
  name: string
  label: string
  states: Map<string, boolean>
}
export type PanelText = {
  id: string
  variable: string
  label: string
  title: string
  placeholder: string
  target:
    | { kind: 'macro' }
    | { kind: 'panelMacro' }
    | { kind: 'line'; prefix: string }
    | { kind: 'integer'; prefix: string; suffix: string }
    | { kind: 'append'; marker: string; before: string; linePrefix: string }
}
type Constants = Map<string, Expression>

// Read only literal declarations. Never evaluate a script, simulate a DOM,
// apply onboarding defaults, or run any actions supplied by the author.
function field(node: Item, name: string) {
  if (node?.type !== 'ObjectExpression') return
  let value: Expression | undefined
  for (const prop of node.properties) {
    if (prop.type !== 'Property' || prop.computed || prop.kind !== 'init') {
      return
    }
    const key =
      prop.key.type === 'Identifier' ? prop.key.name : literal(prop.key)
    if (key !== name) continue
    if (value) return
    value = prop.value
  }
  return value
}

function literal(node: Item) {
  if (node?.type === 'Literal') return node.value
}

function elements(node: Item) {
  return node?.type === 'ArrayExpression' ? node.elements : []
}

function propertyText(node: Item, name: string) {
  const value = literal(field(node, name))
  return typeof value === 'string' && value.length <= 240 ? value : ''
}

function constants(body: ReturnType<typeof parse>['body']) {
  const declarations: Constants = new Map()
  for (const statement of body) {
    if (
      statement.type !== 'VariableDeclaration' ||
      statement.kind !== 'const'
    ) {
      continue
    }
    for (const decl of statement.declarations) {
      if (decl.id.type === 'Identifier' && decl.init) {
        declarations.set(decl.id.name, decl.init)
      }
    }
  }
  return declarations
}

function identifier(
  node: { type: string; name?: string } | null | undefined,
  name: string
) {
  return node?.type === 'Identifier' && node.name === name
}

// Recognise only ...keys.map(key => ({...})), never arbitrary callbacks.
function mappedObjects(node: Item, declarations: Constants) {
  if (
    node?.type !== 'SpreadElement' ||
    node.argument.type !== 'CallExpression'
  ) {
    return
  }
  const { callee, arguments: args } = node.argument
  const fn = args[0]
  if (
    callee.type !== 'MemberExpression' ||
    callee.computed ||
    !identifier(callee.property, 'map') ||
    callee.object.type !== 'Identifier' ||
    args.length !== 1 ||
    fn.type !== 'ArrowFunctionExpression' ||
    fn.async ||
    fn.params.length !== 1 ||
    fn.params[0].type !== 'Identifier' ||
    fn.body.type !== 'ObjectExpression'
  ) {
    return
  }
  const keys = elements(declarations.get(callee.object.name)).map(literal)
  if (
    !keys.length ||
    keys.length > 500 ||
    new Set(keys).size !== keys.length ||
    !keys.every((key): key is string => typeof key === 'string' && !!key)
  ) {
    return
  }
  return { keys, param: fn.params[0].name, value: fn.body }
}

function setsEnabled(node: Item, enabled: boolean) {
  return (
    propertyText(node, 'type') === 'setPromptEnabled' &&
    literal(field(node, 'enabled')) === enabled
  )
}

// A missing property and a duplicated or computed property are not equivalent.
// Reject unclear declarations before deciding a write is unconditional.
function plainKeys(node: Item) {
  if (node?.type !== 'ObjectExpression') return
  const keys = new Set<string>()
  for (const p of node.properties) {
    if (p.type !== 'Property' || p.computed || p.kind !== 'init' || p.method) {
      return
    }
    const key = p.key.type === 'Identifier' ? p.key.name : literal(p.key)
    if (typeof key !== 'string' || keys.has(key) || key === '__proto__') return
    keys.add(key)
  }
  return keys
}

// Recognise a small grammar of literal anchors, not arbitrary author regex.
// No code, regex, callbacks, or default answers from the panel run here.
function textTarget(node: Item): PanelText['target'] | undefined {
  const keys = plainKeys(node)
  if (
    !keys ||
    [...keys].some(
      (k) => !['name', 'displayName', 'kind', 'pattern', 'appendTo'].includes(k)
    )
  ) {
    return
  }
  const kind = propertyText(node, 'kind')
  if (keys.has('appendTo')) {
    const spec = field(node, 'appendTo')
    const marker = propertyText(spec, 'marker')
    const before = propertyText(spec, 'before')
    const linePrefix = propertyText(spec, 'linePrefix')
    if (
      kind !== 'block' ||
      keys.has('pattern') ||
      plainKeys(spec)?.size !== 3 ||
      !/^\{\{\/\/[^{}\r\n]+\}\}$/.test(marker) ||
      !/^<\/[\w-]+>$/.test(before) ||
      !/^[-*+] $/.test(linePrefix)
    ) {
      return
    }
    return { kind: 'append', marker, before, linePrefix }
  }
  if (!keys.has('pattern')) {
    return keys.has('kind') ? undefined : { kind: 'macro' }
  }
  const pattern = field(node, 'pattern')
  if (plainKeys(pattern)?.size !== 1) return
  const source = propertyText(pattern, 'source')
  const safe = (text: string) => text && !/[\\.*+?^${}()|[\]\r\n]/.test(text)
  const tail = String.raw`([^\n{]*)`
  if (kind === 'line' && source.endsWith(tail)) {
    const prefix = source.slice(0, -tail.length)
    if (safe(prefix)) return { kind: 'line', prefix }
  }
  if (kind === 'integer') {
    const parts = source.split(String.raw`\s*(\d+)\s*`)
    if (
      parts.length === 2 &&
      parts.every(safe) &&
      !/\d$/.test(parts[0]) &&
      !/^\d/.test(parts[1])
    ) {
      return { kind: 'integer', prefix: parts[0], suffix: parts[1] }
    }
  }
}

function textBindings(
  prompts: Item[],
  questions: Item[],
  rules: Item[]
): PanelText[] {
  const result: PanelText[] = []
  const actions = rules.flatMap((r) => elements(field(r, 'actions')))
  if (actions.length > 1000) return []
  for (const q of questions) {
    const key = propertyText(q, 'id')
    const seed = field(q, 'seedFromPromptVariable')
    const promptKey = propertyText(seed, 'promptKey')
    const variable = propertyText(seed, 'variable')
    const qKeys = plainKeys(q)
    if (
      !qKeys ||
      qKeys.has('showWhen') ||
      propertyText(q, 'type') !== 'question' ||
      !['text', 'textarea'].includes(propertyText(q, 'inputType')) ||
      !key ||
      !promptKey ||
      !variable ||
      !/^[\p{L}\p{N}_.-]+$/u.test(variable) ||
      plainKeys(seed)?.size !== 2 ||
      questions.filter((other) => propertyText(other, 'id') === key).length !==
        1
    ) {
      continue
    }
    const matches = prompts.filter((p) => propertyText(p, 'key') === promptKey)
    const prompt = matches[0]
    const id = propertyText(prompt, 'stableId')
    const vars = elements(field(prompt, 'variables')).filter(
      (v) => propertyText(v, 'name') === variable
    )
    if (
      !id ||
      matches.length !== 1 ||
      !plainKeys(prompt) ||
      field(prompt, 'createFrom') ||
      prompts.filter((p) => propertyText(p, 'stableId') === id).length !== 1 ||
      vars.length !== 1
    ) {
      continue
    }
    const target = textTarget(vars[0])
    if (!target) continue
    const writes = actions.filter(
      (a) =>
        propertyText(field(a, 'value'), 'fromAnswer') === key ||
        ([id, promptKey].includes(propertyText(a, 'promptId')) &&
          propertyText(a, 'variable') === variable)
    )
    const action = writes[0]
    if (
      writes.length !== 1 ||
      plainKeys(action)?.size !== 4 ||
      propertyText(action, 'type') !== 'setPromptVariable' ||
      propertyText(action, 'promptId') !== promptKey ||
      propertyText(action, 'variable') !== variable ||
      plainKeys(field(action, 'value'))?.size !== 1 ||
      propertyText(field(action, 'value'), 'fromAnswer') !== key
    ) {
      continue
    }
    const rule = rules.find((r) =>
      elements(field(r, 'actions')).includes(action)
    )
    const ruleKeys = plainKeys(rule)
    if (
      !ruleKeys ||
      [...ruleKeys].some(
        (k) => !['id', 'description', 'actions'].includes(k)
      ) ||
      elements(field(rule, 'actions')).length !== 1
    ) {
      continue
    }
    const title = propertyText(q, 'title').trim()
    const label = propertyText(vars[0], 'displayName').trim() || title
    if (!label) continue
    result.push({
      id,
      variable,
      title,
      label,
      target,
      placeholder: propertyText(q, 'placeholder'),
    })
    if (result.length > 64) return []
  }
  return result
}

function readBindings(
  source: string,
  linked: PanelAction[],
  texts: PanelText[],
  categories: CategoryPanel[]
): PanelGroup[] {
  const tree = parse(source, { ecmaVersion: 2022 })
  let body: typeof tree.body = tree.body.filter(
    (statement) => statement.type !== 'EmptyStatement'
  )
  const first = body[0]
  if (
    body.length === 1 &&
    first?.type === 'ExpressionStatement' &&
    first.expression.type === 'CallExpression'
  ) {
    const fn = first.expression.callee
    const wrapper = first.expression.arguments[0]
    if (
      identifier(fn, '$') &&
      first.expression.arguments.length === 1 &&
      wrapper?.type === 'CallExpression' &&
      wrapper.arguments.length === 1 &&
      identifier(wrapper.callee, 'errorCatched')
    ) {
      const callback = wrapper.arguments[0]
      if (
        callback?.type === 'ArrowFunctionExpression' &&
        callback.async &&
        callback.params.length === 0 &&
        callback.body.type === 'BlockStatement'
      ) {
        return pairedButtons(callback.body.body, linked)
      }
    }
    if (
      (fn.type === 'FunctionExpression' ||
        fn.type === 'ArrowFunctionExpression') &&
      fn.body.type === 'BlockStatement'
    ) {
      body = fn.body.body
      if (source.includes('REORG_V3') && source.includes('RADIO_RULES')) {
        const panel = readCategoryPanel(fn.body.body, source)
        if (panel) categories.push(panel)
      }
    }
  }
  const declarations = constants(body)
  const profiles = [...declarations.values()].filter(
    (v) =>
      field(v, 'configurationRules') &&
      field(v, 'onboardingSteps') &&
      field(v, 'configurablePrompts')
  )
  if (profiles.length !== 1) return []
  const list = (name: string) => {
    const node = field(profiles[0], name)
    return elements(
      node?.type === 'Identifier' ? declarations.get(node.name) : node
    )
  }
  const prompts = list('configurablePrompts')
  const questions = list('onboardingSteps')
  const rules = list('configurationRules')
  if (
    [prompts, questions, rules].some(
      (items) => !items.length || items.length > 500
    )
  ) {
    return []
  }
  texts.push(...textBindings(prompts, questions, rules))
  const baseline = rules.filter((r) => propertyText(r, 'id') === 'baseline')
  if (baseline.length !== 1 || field(baseline[0], 'when')) return []
  const initial: string[] = []
  for (const action of elements(field(baseline[0], 'actions'))) {
    if (action?.type === 'SpreadElement') {
      const mapped = mappedObjects(action, declarations)
      if (
        !mapped ||
        !setsEnabled(mapped.value, false) ||
        !identifier(field(mapped.value, 'promptId'), mapped.param)
      ) {
        return []
      }
      initial.push(...mapped.keys)
    } else {
      if (!setsEnabled(action, false) || !propertyText(action, 'promptId')) {
        return []
      }
      initial.push(propertyText(action, 'promptId'))
    }
    if (initial.length > 500) return []
  }
  const writes: string[] = []
  const mappings = new Map<string, Map<string | true, string[]>>()
  const blocked = new Set<string>()
  function bind(key: string, answer: string | true, targets: string[]) {
    const options = mappings.get(key) ?? new Map<string | true, string[]>()
    if (options.has(answer)) blocked.add(key)
    options.set(answer, targets)
    mappings.set(key, options)
  }
  for (const rule of rules) {
    if (rule === baseline[0]) continue
    const mapped = mappedObjects(rule, declarations)
    if (rule?.type === 'SpreadElement' && !mapped) return []
    const value = mapped?.value ?? rule
    const when = field(value, 'when')
    const actions = elements(field(value, 'actions'))
    const action = actions[0]
    if (mapped) writes.push(...mapped.keys)
    else writes.push(...actions.map((a) => propertyText(a, 'promptId')))
    if (writes.length > 1000) return []
    if (when?.type !== 'ObjectExpression') continue
    for (const prop of when.properties) {
      if (prop.type !== 'Property' || prop.computed) return []
      const key =
        prop.key.type === 'Identifier' ? prop.key.name : literal(prop.key)
      if (typeof key !== 'string') return []
      if (
        when.properties.length !== 1 ||
        !actions.length ||
        actions.length > 32 ||
        !actions.every(
          (a) =>
            setsEnabled(a, true) &&
            a?.type === 'ObjectExpression' &&
            a.properties.length === 3
        )
      ) {
        blocked.add(key)
        continue
      }
      if (mapped) {
        if (
          actions.length !== 1 ||
          !identifier(prop.value, mapped.param) ||
          !identifier(field(action, 'promptId'), mapped.param)
        ) {
          return []
        }
        for (const choice of mapped.keys) bind(key, choice, [choice])
      } else {
        const answer = literal(prop.value)
        if (answer === true || typeof answer === 'string') {
          bind(
            key,
            answer,
            actions.map((a) => propertyText(a, 'promptId'))
          )
        } else blocked.add(key)
      }
    }
  }
  const result: PanelGroup[] = []
  const toggles: Binding[] = []
  for (const question of questions) {
    const type = propertyText(question, 'inputType')
    if (
      propertyText(question, 'type') !== 'question' ||
      !['toggle', 'single', 'multi'].includes(type) ||
      field(question, 'showWhen')
    ) {
      continue
    }
    const key = propertyText(question, 'id')
    const label = propertyText(question, 'title').trim()
    if (
      !key ||
      !label ||
      questions.filter((q) => propertyText(q, 'id') === key).length !== 1
    ) {
      continue
    }
    const map = mappings.get(key)
    if (
      !map ||
      blocked.has(key) ||
      questions.some((q) => field(field(q, 'showWhen'), key))
    ) {
      continue
    }
    const options =
      type === 'toggle'
        ? [{ answer: true as const, label }]
        : elements(field(question, 'options')).map((o) => ({
            answer: propertyText(o, 'id'),
            label: propertyText(o, 'label').trim(),
          }))
    if (
      options.length !== map.size ||
      new Set(options.map((o) => o.label)).size !== options.length ||
      new Set(options.map((o) => o.answer)).size !== options.length ||
      (type === 'single' && options.length < 2)
    ) {
      continue
    }
    const multiple = [...map.values()].some((ids) => ids.length > 1)
    if (multiple && (type !== 'single' || rules[0] !== baseline[0])) continue
    const items: Binding[] = []
    const bundles: string[][] = []
    for (const option of options) {
      const targets = map.get(option.answer)
      if (!targets?.length || !option.answer || !option.label) break
      const ids: string[] = []
      for (const target of targets) {
        if (
          !target ||
          (type === 'toggle' && target !== key) ||
          initial.filter((k) => k === target).length !== 1 ||
          writes.filter((k) => k === target).length !== 1
        ) {
          break
        }
        const matches = prompts.filter((p) => propertyText(p, 'key') === target)
        const id = propertyText(matches[0], 'stableId')
        if (
          !id ||
          matches.length !== 1 ||
          prompts.filter((p) => propertyText(p, 'stableId') === id).length !== 1
        ) {
          break
        }
        ids.push(id)
      }
      if (ids.length !== targets.length) break
      bundles.push(ids)
      items.push({ id: ids[0], label: option.label })
    }
    if (items.length !== options.length) continue
    if (multiple) {
      const all = bundles.flat()
      if (all.length > 64) continue
      for (const [i, item] of items.entries()) {
        linked.push({
          name: label,
          label: item.label,
          states: new Map(all.map((id) => [id, bundles[i].includes(id)])),
        })
      }
      continue
    }
    if (type === 'toggle') toggles.push(...items)
    else result.push({ name: label, radio: type === 'single', items })
  }
  if (toggles.length) result.push({ name: '', radio: false, items: toggles })
  return result
}

// Some panels pair an array of button IDs with an array of prompt IDs.
// Require both the exact index dispatch and a plain exclusive state update.
// Other groups in the same constants table can have unrelated side effects.
function pairedButtons(body: Statement[], linked: PanelAction[]): PanelGroup[] {
  const declarations = constants(body)
  const route = pairedDispatch(body, declarations)
  if (!route) return []
  const { statements, local, exclusive, setter, toggle, param, registry } =
    route
  const groups = elements(route.groups)
  if (!groups.length || groups.length > 100) return []
  const result: PanelGroup[] = []
  const used = new Set<string>()
  const resolveButton = (button: Item) => {
    if (
      button?.type !== 'BinaryExpression' ||
      button.operator !== '+' ||
      button.left.type !== 'Identifier' ||
      local.has(button.left.name)
    ) {
      return
    }
    const prefix = literal(declarations.get(button.left.name))
    const suffix = literal(button.right)
    if (typeof prefix === 'string' && typeof suffix === 'string' && suffix) {
      return prefix + suffix
    }
  }
  const actions = new Map<string, PanelAction>()
  for (const statement of statements) {
    if (statement.type !== 'IfStatement') continue
    const test = statement.test
    // Reserve the button even when the branch is not supported. Another
    // branch with the same button could be shadowed by this one.
    const button =
      test.type === 'BinaryExpression' &&
      test.operator === '===' &&
      identifier(test.left, param)
        ? resolveButton(test.right)
        : undefined
    if (button) {
      if (used.has(button)) return []
      used.add(button)
    }
    if (statement.alternate || statement.consequent.type !== 'BlockStatement') {
      continue
    }
    const block = statement.consequent.body
    const first = block[0]
    if (
      block.length !== 2 ||
      block[1].type !== 'ReturnStatement' ||
      block[1].argument ||
      first.type !== 'ExpressionStatement' ||
      first.expression.type !== 'AwaitExpression' ||
      first.expression.argument.type !== 'CallExpression'
    ) {
      continue
    }
    const { callee, arguments: args } = first.expression.argument
    if (callee.type !== 'Identifier' || local.has(callee.name)) continue
    if (
      callee.name === toggle &&
      test.type === 'MemberExpression' &&
      test.computed &&
      test.object.type === 'Identifier' &&
      !local.has(test.object.name) &&
      (!registry || registry.maps.has(test.object.name)) &&
      identifier(test.property, param) &&
      args.length === 1 &&
      args[0].type === 'MemberExpression' &&
      args[0].computed &&
      identifier(args[0].object, test.object.name) &&
      identifier(args[0].property, param)
    ) {
      const table = declarations.get(test.object.name)
      if (table?.type !== 'ObjectExpression' || table.properties.length > 100) {
        continue
      }
      const toggles: Binding[] = []
      for (const p of table.properties) {
        if (p.type !== 'Property' || !p.computed || p.kind !== 'init') break
        const button = resolveButton(p.key)
        const id = literal(p.value)
        if (button && used.has(button)) return []
        if (!button || !id || typeof id !== 'string') {
          break
        }
        used.add(button)
        toggles.push({ id, label: '' })
      }
      if (toggles.length && toggles.length === table.properties.length) {
        result.push({ name: '', radio: false, items: toggles })
      }
      continue
    }
    if (!button) continue
    if (registry && !registry.buttons.has(button)) continue
    if (callee.name !== exclusive && callee.name !== setter) continue
    const states = buttonStates(
      args,
      callee.name === exclusive,
      declarations,
      local
    )
    if (states && actions.size < 100) {
      actions.set(button, { name: '', label: '', states })
    }
  }
  for (const pair of groups) {
    const [list, ref] = elements(pair)
    if (
      elements(pair).length !== 2 ||
      ref?.type !== 'MemberExpression' ||
      ref.computed ||
      ref.object.type !== 'Identifier' ||
      ref.property.type !== 'Identifier' ||
      local.has(ref.object.name)
    ) {
      return []
    }
    const name = ref.property.name
    const ids = elements(field(declarations.get(ref.object.name), name)).map(
      literal
    )
    const buttons = elements(list)
    if (
      ids.length < 2 ||
      ids.length !== buttons.length ||
      ids.length > 500 ||
      new Set(ids).size !== ids.length ||
      !ids.every((id): id is string => typeof id === 'string' && !!id)
    ) {
      continue
    }
    let registered = true
    for (const button of buttons) {
      const key = resolveButton(button)
      if (!key || used.has(key)) return []
      if (registry && !registry.buttons.has(key)) registered = false
      used.add(key)
    }
    if (!registered) continue
    result.push({
      name,
      radio: true,
      items: ids.map((id) => ({ id, label: '' })),
    })
  }
  linked.push(...actions.values())
  return result
}

// Accept only complete boolean vectors over one or more literal prompt lists.
// A missing index or a partial secondary list invalidates the whole action.
function buttonStates(
  args: Item[],
  exclusive: boolean,
  declarations: Constants,
  local: ReadonlySet<string>
) {
  const states = new Map<string, boolean>()
  const required = new Set<string>()
  const arrays = new Map<string, string[]>()
  function list(ref: Item) {
    if (
      ref?.type !== 'MemberExpression' ||
      ref.computed ||
      ref.object.type !== 'Identifier' ||
      ref.property.type !== 'Identifier' ||
      local.has(ref.object.name)
    ) {
      return
    }
    const key = `${ref.object.name}.${ref.property.name}`
    if (arrays.has(key)) return arrays.get(key)
    const ids = elements(
      field(declarations.get(ref.object.name), ref.property.name)
    ).map(literal)
    if (
      ids.length < 2 ||
      ids.length > 64 ||
      !ids.every(
        (id): id is string => typeof id === 'string' && !!id && id.length <= 240
      )
    ) {
      return
    }
    for (const id of ids) {
      if (required.has(id)) return
      required.add(id)
    }
    arrays.set(key, ids)
    return ids
  }
  function entry(ref: Item, expected?: string[]) {
    if (
      ref?.type !== 'MemberExpression' ||
      !ref.computed ||
      ref.object.type !== 'MemberExpression'
    ) {
      return
    }
    const ids = list(ref.object)
    if (ref.property.type !== 'Literal') return
    const index = literal(ref.property)
    if (
      !ids ||
      (expected && expected !== ids) ||
      typeof index !== 'number' ||
      !Number.isSafeInteger(index)
    ) {
      return
    }
    return ids[index]
  }
  if (exclusive) {
    if (args.length !== 2 && args.length !== 3) return
    const ids = list(args[0])
    const chosen = entry(args[1], ids)
    if (!ids || !chosen) return
    for (const id of ids) states.set(id, id === chosen)
  } else if (args.length !== 1) return
  const extra = args[exclusive ? 2 : 0]
  if (extra) {
    if (extra.type !== 'ObjectExpression' || extra.properties.length > 64) {
      return
    }
    for (const p of extra.properties) {
      if (p.type !== 'Property' || !p.computed || p.kind !== 'init') return
      const id = entry(p.key)
      const value = literal(p.value)
      if (!id || states.has(id) || typeof value !== 'boolean') return
      states.set(id, value)
    }
  }
  if (
    states.size !== required.size ||
    states.size > 64 ||
    ![...states.values()].includes(true)
  ) {
    return
  }
  return states
}

type MenuScope = NonNullable<ReturnType<typeof shortcutScope>>

// Only read the literal groups wired to an exclusive entry update. The
// browser's mode manager is not available in the gateway. Its special
// native-mode action is not an ordinary entry selection.
function shortcutChoices(scope: MenuScope): PanelGroup[] {
  const rows = elements(field(scope.table, 'SELECT_GROUPS'))
  if (!rows.length || rows.length > 64) return []
  const contract = choiceContract(scope)
  if (!contract) return []
  const { locks, browserID, special } = contract
  const result: PanelGroup[] = []
  for (const row of rows) {
    const name = propertyText(row, 'label')
    const options = elements(field(row, 'options'))
    if (
      !name.trim() ||
      plainKeys(row)?.size !== 2 ||
      options.length < 2 ||
      options.length > 64
    ) {
      continue
    }
    const items: Binding[] = []
    for (const option of options) {
      const id = propertyText(option, 'id')
      const label = propertyText(option, 'name')
      if (!id.trim() || !label.trim() || plainKeys(option)?.size !== 2) break
      items.push({
        id,
        label,
        ...(id === browserID ? { browserOnly: true } : {}),
      })
    }
    if (
      items.length !== options.length ||
      (name === special && !items.some((item) => item.browserOnly))
    ) {
      continue
    }
    result.push({
      name,
      radio: true,
      selector: locks.has(name) ? 'mode' : 'entries',
      items,
    })
  }
  return result.filter(
    (group) => result.filter((g) => g.name === group.name).length === 1
  )
}

function shortcutTexts(scope: MenuScope): PanelText[] {
  const rows = elements(field(scope.table, 'CUSTOM_EDIT_IDS'))
  if (!rows.length || rows.length > 64 || !hasTextEditor(scope)) return []
  const excluded = textExclusions(scope)
  if (!excluded) return []
  return rows.flatMap((row) => {
    const keys = plainKeys(row)
    const id = propertyText(row, 'id')
    const label = propertyText(row, 'name')
    const variable = propertyText(row, 'knownVar')
    if (
      !id.trim() ||
      excluded.has(id) ||
      !label.trim() ||
      !keys ||
      keys.size !== (keys.has('knownVar') ? 3 : 2) ||
      (keys.has('knownVar') && !/^[\p{L}\p{N}_.-]+$/u.test(variable)) ||
      rows.filter((other) => propertyText(other, 'id') === id).length !== 1
    ) {
      return []
    }
    return [
      {
        id,
        label,
        variable,
        title: label,
        placeholder: '',
        target: { kind: 'panelMacro' as const },
      },
    ]
  })
}

function shortcutBindings(source: string, texts: PanelText[]): PanelGroup[] {
  const scope = shortcutScope(source)
  if (
    !scope ||
    !plainKeys(scope.table) ||
    field(scope.table, 'SELECT_GROUPS')?.type !== 'ArrayExpression' ||
    field(scope.table, 'CUSTOM_EDIT_IDS')?.type !== 'ArrayExpression'
  ) {
    return []
  }
  // The three-way selector also writes text and reads browser state. Only
  // link to its prompt; a boolean would not implement the original behavior.
  const mode = shortcutMode(scope)
  if (!mode) return []
  const result: PanelGroup[] = []
  const ids = new Set<string>()
  for (const [key, titleKey] of [
    ['QUICK_TOGGLE_IDS', 'Quick options'],
    ['KILL_TOGGLES', 'Writing filters'],
  ] as const) {
    const values = field(scope.table, key)
    if (values?.type !== 'ArrayExpression' || values.elements.length > 64) {
      return []
    }
    if (!values.elements.length) continue
    if (!scope.loops.has(key)) return []
    const items: Binding[] = []
    for (const row of values.elements) {
      const id = propertyText(row, 'id')
      const label = propertyText(row, 'name').trim()
      if (plainKeys(row)?.size !== 2 || !id.trim() || ids.has(id) || !label) {
        return []
      }
      ids.add(id)
      items.push(id === mode ? { id, label, editOnly: true } : { id, label })
    }
    result.push({ name: titleKey, titleKey, radio: false, items })
  }
  if (!ids.has(mode)) return []
  try {
    result.push(...shortcutChoices(scope))
  } catch {
    // Unknown selector syntax must not hide unrelated switches.
  }
  try {
    texts.push(...shortcutTexts(scope))
  } catch {
    // Fall back to the original entry editor for unrecognised text menus.
  }
  return result
}

export type Bindings = {
  items: PanelGroup[]
  linked: PanelAction[]
  texts: PanelText[]
  categories: CategoryPanel[]
}
const bindings = new WeakMap<object, Bindings & { source: string }>()
// Parsing a saved form produces fresh objects. Keep weak references only:
// neither a script nor its source should outlive the editor because of this index.
const recent: WeakRef<Bindings & { source: string }>[] = []
export function rememberPanel(
  script: Record<string, unknown>,
  source: string,
  result: Bindings
) {
  if (script.content !== source) return
  const cached = { source, ...result }
  bindings.set(script, cached)
  if (source.length >= 512 * 1024 && typeof WeakRef !== 'undefined') {
    recent.unshift(new WeakRef(cached))
    if (recent.length > 4) recent.pop()
  }
}
export function cachedPanel(
  script: Record<string, unknown>,
  source: string
): Bindings | undefined {
  const cached = bindings.get(script)
  if (cached?.source === source) return cached
  if (source.length < 512 * 1024) return
  for (const ref of recent) {
    const item = ref.deref()
    if (item?.source !== source) continue
    bindings.set(script, item)
    return item
  }
}
export function panelBindings(script: Record<string, unknown>): Bindings {
  const source = script.content
  if (typeof source !== 'string' || source.length > 6 * 1024 * 1024) {
    return { items: [], linked: [], texts: [], categories: [] }
  }
  const cached = cachedPanel(script, source)
  if (cached) return cached
  let items: PanelGroup[] = []
  const linked: PanelAction[] = []
  const texts: PanelText[] = []
  const categories: CategoryPanel[] = []
  try {
    if (
      source.length <= 512 * 1024 &&
      ((source.includes('configurablePrompts') &&
        source.includes('onboardingSteps')) ||
        source.includes('Exclusive'))
    ) {
      items = readBindings(source, linked, texts, categories)
    }
    if (!items.length && !linked.length && !texts.length) {
      items = shortcutBindings(source, texts)
    }
  } catch {
    // An unrecognised script must never prevent editing ordinary entries.
    linked.length = 0
    texts.length = 0
    categories.length = 0
  }
  const result = { items, linked, texts, categories }
  rememberPanel(script, source, result)
  return result
}
