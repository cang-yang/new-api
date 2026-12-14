import {
  parse,
  type Expression,
  type ForOfStatement,
  type FunctionDeclaration,
  type Node,
  type Statement,
} from 'acorn'

// Match a small set of *parsed* expressions/statements. $names in the
// pattern bind identifiers, not source text. Repeated references have to
// resolve to the same local spelling. Literals (including IDs) stay exact.
type Names = Record<string, string>
const templates = new Map<string, Statement>()
function matches(node: unknown, pattern: unknown, names: Names): boolean {
  if (pattern === null || typeof pattern !== 'object') return node === pattern
  if (node === null || typeof node !== 'object') return false
  if (Array.isArray(pattern)) {
    return (
      Array.isArray(node) &&
      node.length === pattern.length &&
      pattern.every((p, i) => matches(node[i], p, names))
    )
  }
  const expected = pattern as Record<string, unknown>
  const actual = node as Record<string, unknown>
  if (expected.type !== actual.type) return false
  if (expected.type === 'Literal' && expected.value === '$message') {
    return typeof actual.value === 'string'
  }
  if (expected.type === 'Literal' && expected.value === '$label') {
    return actual.value === names.$label
  }
  if (
    expected.type === 'Identifier' &&
    typeof expected.name === 'string' &&
    expected.name.startsWith('$')
  ) {
    const value = actual.name
    if (typeof value !== 'string') return false
    if (names[expected.name] === undefined) names[expected.name] = value
    return names[expected.name] === value
  }
  return Object.keys(expected).every(
    (key) =>
      key === 'start' ||
      key === 'end' ||
      key === 'raw' ||
      matches(actual[key], expected[key], names)
  )
}

function match(
  node: Node | undefined,
  pattern: string,
  known: Names = {}
): Names | undefined {
  if (!node) return
  let template = templates.get(pattern)
  if (!template) {
    template = parse(pattern, {
      ecmaVersion: 2022,
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
    }).body[0] as Statement
    templates.set(pattern, template)
  }
  const names = { ...known }
  return matches(node, template, names) ? names : undefined
}

function distinct(...names: string[]) {
  return new Set(names).size === names.length
}

export { match as matchPanelStatement, distinct as distinctNames }

function variableName(node: Node | undefined) {
  return node?.type === 'Identifier' &&
    'name' in node &&
    typeof node.name === 'string'
    ? node.name
    : undefined
}

function shadows(body: Statement[], ...names: string[]) {
  return body.some((stmt) => {
    if (
      stmt.type === 'FunctionDeclaration' ||
      stmt.type === 'ClassDeclaration'
    ) {
      return names.includes(stmt.id.name)
    }
    if (stmt.type !== 'VariableDeclaration') return false
    return stmt.declarations.some(
      (d) => d.id.type !== 'Identifier' || names.includes(d.id.name)
    )
  })
}

function handler(statement: Statement, event: string) {
  if (statement.type !== 'ExpressionStatement') return
  const assign = statement.expression
  if (
    assign.type !== 'AssignmentExpression' ||
    assign.operator !== '=' ||
    assign.left.type !== 'MemberExpression' ||
    assign.left.computed ||
    variableName(assign.left.property) !== event
  ) {
    return
  }
  const fn = assign.right
  if (fn.type !== 'ArrowFunctionExpression' || fn.params.length) return
  return { receiver: assign.left.object, body: fn.body }
}

function eventBody(
  body: Expression | Extract<Statement, { type: 'BlockStatement' }>
): Statement[] {
  if (body.type === 'BlockStatement') return body.body
  return [
    {
      type: 'ExpressionStatement',
      expression: body,
      start: body.start,
      end: body.end,
    },
  ]
}

function validSwitch(fn: FunctionDeclaration | undefined) {
  if (
    !fn ||
    fn.generator ||
    fn.params.some(
      (p) => !variableName(p) || variableName(p) === 'togglePromptById'
    )
  ) {
    return false
  }
  const id = variableName(fn.params[0])
  if (
    !id ||
    id === 'togglePromptById' ||
    shadows(fn.body.body, 'togglePromptById', id)
  ) {
    return false
  }
  let on: string | undefined, off: string | undefined
  for (const stmt of fn.body.body) {
    if (stmt.type === 'ThrowStatement') return false
    if (stmt.type === 'ReturnStatement') {
      if (stmt.argument?.type === 'ArrowFunctionExpression') {
        return !!match(stmt, 'return () => togglePromptById($id,true)', {
          $id: id,
        })
      }
      break
    }
    const click = handler(stmt, 'onclick')
    if (!click) continue
    const body = eventBody(click.body)
    if (shadows(body, id, 'togglePromptById')) return false
    if (match(body[0], 'await togglePromptById($id,true)', { $id: id })) {
      on = variableName(click.receiver)
    }
    if (match(body[0], 'await togglePromptById($id,false)', { $id: id })) {
      off = variableName(click.receiver)
    }
  }
  return !!on && !!off && on !== off
}

function presetUpdate(fn: FunctionDeclaration | undefined) {
  if (!fn?.async || fn.generator || fn.params.length !== 2) return
  const id = variableName(fn.params[0])
  const value = variableName(fn.params[1])
  const body = fn.body.body
  const last = body.at(-1)
  if (
    !id ||
    !value ||
    !distinct(id, value, 'updatePresetWith') ||
    shadows(body, 'updatePresetWith', id, value) ||
    last?.type !== 'ExpressionStatement' ||
    last.expression.type !== 'AwaitExpression' ||
    body
      .slice(0, -1)
      .some(
        (stmt) =>
          stmt.type !== 'VariableDeclaration' && stmt.type !== 'IfStatement'
      )
  ) {
    return
  }
  const call = last.expression.argument
  if (
    call.type !== 'CallExpression' ||
    call.optional ||
    variableName(call.callee) !== 'updatePresetWith' ||
    call.arguments.length !== 2
  ) {
    return
  }
  const [scope, fnBody] = call.arguments
  if (
    scope.type !== 'Literal' ||
    scope.value !== 'in_use' ||
    fnBody.type !== 'ArrowFunctionExpression' ||
    fnBody.async ||
    fnBody.params.length !== 1 ||
    fnBody.body.type !== 'BlockStatement'
  ) {
    return
  }
  const config = variableName(fnBody.params[0])
  if (!config || !distinct(id, value, config)) return
  const statements = fnBody.body.body
  const names = { $id: id, $value: value, $config: config }
  if (!match(statements.at(-1), 'return $config', names)) return
  return { statements, names }
}

function validToggleWrite(fn: FunctionDeclaration | undefined) {
  const update = presetUpdate(fn)
  if (!update || update.statements.length !== 3) return false
  const { statements, names } = update
  const lookup = match(
    statements[0],
    'const $row=$config.prompts.find($p=>$p.id===$id||$p.identifier===$id)',
    names
  )
  return (
    !!lookup &&
    distinct(lookup.$row, names.$id, names.$value, names.$config) &&
    lookup.$p !== names.$id &&
    !!match(statements[1], 'if($row)$row.enabled=$value', lookup)
  )
}

function loopAction(loop: ForOfStatement, key: string) {
  if (
    loop.left.type !== 'VariableDeclaration' ||
    loop.left.kind !== 'const' ||
    loop.body.type !== 'BlockStatement'
  ) {
    return false
  }
  const id = variableName(loop.left.declarations[0]?.id)
  if (
    !id ||
    loop.right.type !== 'MemberExpression' ||
    variableName(loop.right.object) === id
  ) {
    return false
  }
  const body = loop.body.body
  const actions = [
    'createToggleSwitch',
    'selectPromptInGroup',
    'openCustomEditPanel',
  ]
  if (actions.includes(id) || shadows(body, id, ...actions)) return false
  for (const stmt of body) {
    if (
      stmt.type === 'ReturnStatement' ||
      stmt.type === 'ThrowStatement' ||
      stmt.type === 'ContinueStatement' ||
      stmt.type === 'BreakStatement'
    ) {
      break
    }
    if (key === 'SELECT_GROUPS' || key === 'CUSTOM_EDIT_IDS') {
      const choice = key === 'SELECT_GROUPS'
      const event = handler(stmt, choice ? 'onchange' : 'onclick')
      const control = variableName(event?.receiver)
      if (!event || !control || control === id) continue
      const names = { $id: id, $control: control }
      const setup = choice
        ? 'const $control=$doc.createElement("select")'
        : 'const $control=$doc.createElement("button")'
      if (!body.some((s) => s.start < stmt.start && match(s, setup, names))) {
        continue
      }
      const callback = eventBody(event.body)
      if (
        shadows(callback, id, control, ...actions) ||
        callback.slice(0, -1).some((s) => s.type !== 'IfStatement')
      ) {
        continue
      }
      const action = choice
        ? 'await selectPromptInGroup($id,$control.value)'
        : 'openCustomEditPanel($id.id,$id.name,$id.knownVar||"")'
      if (match(callback.at(-1), action, names)) return true
    } else if (
      match(stmt, 'createToggleSwitch($id.id)', { $id: id }) ||
      match(stmt, 'const $control=createToggleSwitch($id.id)', { $id: id })
    ) {
      return true
    }
  }
  return false
}

type MenuScope = {
  table: Expression
  name: string
  functions: Map<string, FunctionDeclaration>
  constants: Map<string, Expression>
  loops: Set<string>
  statements: Statement[]
}

export function shortcutScope(source: string): MenuScope | undefined {
  if (!source.slice(0, 64 * 1024).includes('QUICK_TOGGLE_IDS')) return
  let tokens = 0
  const tree = parse(source, {
    ecmaVersion: 2022,
    onToken: () => {
      if (++tokens > 750000) throw new Error('Panel token limit')
    },
  })
  const wrappers = tree.body.flatMap((stmt) => {
    if (
      stmt.type !== 'ExpressionStatement' ||
      stmt.expression.type !== 'CallExpression' ||
      stmt.expression.arguments.length
    ) {
      return []
    }
    const fn = stmt.expression.callee
    return fn.type === 'FunctionExpression' && fn.async && !fn.params.length
      ? [fn.body.body]
      : []
  })
  if (wrappers.length !== 1) return
  const statements = wrappers[0]
  const functions = new Map<string, FunctionDeclaration>()
  const ambiguous = new Set<string>()
  const constants = new Map<string, Expression>()
  let table: Expression | undefined
  let name = ''
  for (const stmt of statements) {
    if (stmt.type === 'FunctionDeclaration') {
      if (functions.has(stmt.id.name)) ambiguous.add(stmt.id.name)
      functions.set(stmt.id.name, stmt)
    }
    if (stmt.type !== 'VariableDeclaration' || stmt.kind !== 'const') continue
    for (const d of stmt.declarations) {
      if (d.id.type !== 'Identifier' || !d.init) continue
      constants.set(d.id.name, d.init)
      if (
        d.init.type !== 'ObjectExpression' ||
        !d.init.properties.some(
          (p) =>
            p.type === 'Property' &&
            (variableName(p.key) === 'QUICK_TOGGLE_IDS' ||
              (p.key.type === 'Literal' && p.key.value === 'QUICK_TOGGLE_IDS'))
        )
      ) {
        continue
      }
      if (table || d.init.end > 64 * 1024 || d.init.properties.length > 256) {
        return
      }
      table = d.init
      name = d.id.name
    }
  }
  if (!table) return
  for (const id of ambiguous) functions.delete(id)
  const loops = new Set<string>()
  const keys = new Set([
    'QUICK_TOGGLE_IDS',
    'KILL_TOGGLES',
    'SELECT_GROUPS',
    'CUSTOM_EDIT_IDS',
  ])
  for (const scope of [undefined, ...functions.values()]) {
    const body = scope?.body.body ?? statements
    const blocked = [
      name,
      'createToggleSwitch',
      'selectPromptInGroup',
      'openCustomEditPanel',
    ]
    if (
      scope &&
      (scope.generator ||
        scope.params.some(
          (p) => p.type !== 'Identifier' || blocked.includes(p.name)
        ) ||
        shadows(body, ...blocked))
    ) {
      continue
    }
    for (const stmt of body) {
      if (stmt.type === 'ThrowStatement' || stmt.type === 'ReturnStatement') {
        break
      }
      if (
        stmt.type !== 'ForOfStatement' ||
        stmt.await ||
        stmt.right.type !== 'MemberExpression' ||
        stmt.right.computed ||
        variableName(stmt.right.object) !== name
      ) {
        continue
      }
      const key = variableName(stmt.right.property)
      if (
        key &&
        keys.has(key) &&
        stmt.end - stmt.start <= 8192 &&
        loopAction(stmt, key)
      ) {
        loops.add(key)
      }
    }
  }
  return { table, name, functions, constants, loops, statements }
}

export function shortcutMode(scope: MenuScope) {
  const fn = scope.functions.get('novelGetConflictToggleId')
  const stmt = fn?.body.body[0]
  if (
    !fn ||
    fn.async ||
    fn.generator ||
    fn.params.length ||
    fn.body.body.length !== 1 ||
    stmt?.type !== 'ReturnStatement' ||
    stmt.argument?.type !== 'Literal' ||
    typeof stmt.argument.value !== 'string' ||
    stmt.argument.value.length > 240 ||
    !scope.functions.has('createFoxStrategyTriSwitch') ||
    !validSwitch(scope.functions.get('createToggleSwitch')) ||
    !validToggleWrite(scope.functions.get('togglePromptById'))
  ) {
    return
  }
  return stmt.argument.value
}

function strings(expr: Expression | null | undefined) {
  if (expr?.type !== 'ArrayExpression' || expr.elements.length > 128) return
  const result: string[] = []
  for (const item of expr.elements) {
    if (
      item?.type !== 'Literal' ||
      typeof item.value !== 'string' ||
      !item.value ||
      item.value.length > 240
    ) {
      return
    }
    result.push(item.value)
  }
  return result
}

// A mode-managed option must remain distinguishable from editable entries.
// Missing or dynamic guard metadata invalidates this selector, not the panel.
export function choiceContract(scope: MenuScope) {
  const fn = scope.functions.get('selectPromptInGroup')
  const update = presetUpdate(fn)
  if (!fn || !update || !scope.loops.has('SELECT_GROUPS')) return
  const { statements, names } = update
  const off = match(statements[0], 'const $off=$value===$none', names)
  if (
    !off ||
    !distinct(off.$off, off.$none, names.$id, names.$value, names.$config)
  ) {
    return
  }
  const choice = match(
    statements[1],
    `for(const $item of $id.options){
    const $row=$config.prompts.find($p=>$p.id===$item.id||$p.identifier===$item.id)
    if($row)$row.enabled=!$off&&$item.id===$value
  }`,
    off
  )
  if (
    !choice ||
    !distinct(
      choice.$item,
      choice.$row,
      off.$off,
      names.$value,
      names.$config
    ) ||
    choice.$p === choice.$item ||
    choice.$item === names.$id
  ) {
    return
  }
  const locks = new Set<string>()
  const novel = scope.functions.get('novelGetConflictGroupLabels')
  if (novel) {
    const [ret] = novel.body.body
    const labels =
      ret?.type === 'ReturnStatement' && novel.body.body.length === 1
        ? strings(ret.argument)
        : undefined
    if (!labels) return
    for (const label of labels) locks.add(label)
  }
  let special: string | undefined
  let browserID: string | undefined
  for (const stmt of fn.body.body) {
    if (stmt.type !== 'IfStatement') continue
    const test = stmt.test
    if (
      test.type === 'CallExpression' &&
      variableName(test.callee) === 'novelLocksGroupLabel'
    ) {
      if (!novel) return
      continue
    }
    if (test.type !== 'LogicalExpression' || test.operator !== '&&') return
    const { left, right } = test
    if (
      right.type === 'CallExpression' &&
      right.callee.type === 'MemberExpression' &&
      variableName(right.callee.property) === 'includes'
    ) {
      const labels =
        right.callee.object.type === 'ArrayExpression'
          ? strings(right.callee.object)
          : undefined
      if (!labels) return
      for (const label of labels) locks.add(label)
    } else if (
      left.type === 'BinaryExpression' &&
      left.operator === '===' &&
      left.left.type === 'ChainExpression' &&
      left.left.expression.type === 'MemberExpression' &&
      variableName(left.left.expression.object) === names.$id &&
      variableName(left.left.expression.property) === 'label'
    ) {
      if (
        special ||
        left.right.type !== 'Literal' ||
        typeof left.right.value !== 'string' ||
        right.type !== 'BinaryExpression' ||
        right.operator !== '===' ||
        variableName(right.left) !== names.$value
      ) {
        return
      }
      const constant = scope.constants.get(variableName(right.right) ?? '')
      if (
        constant?.type !== 'Literal' ||
        typeof constant.value !== 'string' ||
        !constant.value
      ) {
        return
      }
      special = left.right.value
      browserID = constant.value
      locks.add(special)
    } else if (
      !(
        right.type === 'BinaryExpression' &&
        right.operator === '!==' &&
        special &&
        variableName(right.left) === names.$value
      )
    ) {
      return
    }
  }
  if (statements.length !== 3) {
    const extra = statements[2]
    if (
      statements.length !== 4 ||
      !special ||
      extra.type !== 'IfStatement' ||
      extra.test.type !== 'BinaryExpression' ||
      extra.test.right.type !== 'Literal' ||
      extra.test.right.value !== special
    ) {
      return
    }
    if (
      !match(
        extra,
        `if($id.label==="$label"){
      for(const $item of $others||[]){
        const $row=$config.prompts.find($p=>$p.id===$item||$p.identifier===$item)
        if($row&&($off||$item!==$value))$row.enabled=false
      }
    }`,
        { ...off, $label: special }
      )
    ) {
      return
    }
  }
  return { locks, browserID, special }
}

function writesMacro(body: Statement[], vars: Names) {
  if (
    shadows(
      body,
      vars.$key,
      vars.$id,
      'getPromptContentByRef',
      'replaceSetvarInner',
      'setPromptContentByRef'
    )
  ) {
    return false
  }
  for (let i = 0; i < body.length - 1; i++) {
    if (
      body[i].type === 'ThrowStatement' ||
      body[i].type === 'ReturnStatement'
    ) {
      break
    }
    const write = match(
      body[i],
      'const $new=replaceSetvarInner($old,$key,$input)',
      vars
    )
    if (
      !write ||
      !distinct(write.$new, write.$id, write.$key, write.$old, write.$input)
    ) {
      continue
    }
    if (
      write.$old !== vars.$original &&
      !match(body[i - 1], 'const $old=getPromptContentByRef($id)', write)
    ) {
      continue
    }
    if (
      match(body[i + 1], 'await setPromptContentByRef($id,$new)', write) ||
      match(body[i + 1], 'setPromptContentByRef($id,$new)', write)
    ) {
      return true
    }
  }
  return false
}

export function hasTextEditor(scope: MenuScope) {
  const fn = scope.functions.get('openCustomEditPanel')
  if (!fn || !scope.loops.has('CUSTOM_EDIT_IDS')) return false
  const [id, value, param] = fn.params
  if (
    fn.generator ||
    fn.params.length !== 3 ||
    id?.type !== 'Identifier' ||
    value?.type !== 'Identifier' ||
    param?.type !== 'AssignmentPattern' ||
    param.left.type !== 'Identifier' ||
    param.right.type !== 'Literal' ||
    param.right.value !== ''
  ) {
    return false
  }
  const body = fn.body.body
  if (
    body.length > 256 ||
    shadows(
      body,
      'getPromptContentByRef',
      'detectFirstSetvarName',
      'replaceSetvarInner',
      'setPromptContentByRef'
    )
  ) {
    return false
  }
  for (let i = 0; i < body.length - 1; i++) {
    if (
      body[i].type === 'ReturnStatement' ||
      body[i].type === 'ThrowStatement'
    ) {
      return false
    }
    const read = match(body[i], 'const $original=getPromptContentByRef($id)', {
      $id: id.name,
      $name: param.left.name,
    })
    if (!read) continue
    const vars = match(
      body[i + 1],
      'const $key=$name||detectFirstSetvarName($original)',
      read
    )
    if (!vars || !distinct(vars.$id, vars.$key, vars.$name, vars.$original)) {
      return false
    }
    if (writesMacro(body.slice(i + 2), { ...vars, $input: value.name })) {
      return true
    }
    for (const stmt of body.slice(i + 2)) {
      const click = handler(stmt, 'onclick')
      if (!click || click.body.type !== 'BlockStatement') continue
      for (const action of click.body.body) {
        if (action.type !== 'TryStatement') continue
        const statements = action.block.body
        if (shadows(statements, vars.$key, vars.$id)) continue
        const input = match(
          statements[0],
          'const $input=$doc.getElementById("ss-ce-text")?.value||""',
          vars
        )
        if (!input) continue
        for (const branch of statements) {
          if (
            branch.type === 'IfStatement' &&
            branch.consequent.type === 'BlockStatement' &&
            writesMacro(branch.consequent.body, input)
          ) {
            return true
          }
        }
      }
    }
  }
  return false
}

export function textExclusions(scope: MenuScope) {
  let exclusions: string[] | undefined
  let filters = false
  for (const stmt of scope.statements) {
    if (
      stmt.type !== 'ExpressionStatement' ||
      stmt.expression.type !== 'AssignmentExpression'
    ) {
      continue
    }
    const { left, right } = stmt.expression
    if (
      left.type !== 'MemberExpression' ||
      variableName(left.object) !== scope.name
    ) {
      continue
    }
    if (variableName(left.property) === 'NOVEL') {
      if (right.type !== 'ObjectExpression' || exclusions) return
      for (const prop of right.properties) {
        if (prop.type !== 'Property' || prop.computed) return
        if (
          variableName(prop.key) === 'ALL_IDS' ||
          (prop.key.type === 'Literal' && prop.key.value === 'ALL_IDS')
        ) {
          if (exclusions) return
          exclusions = strings(prop.value)
          if (!exclusions) return
        }
      }
    }
    if (variableName(left.property) !== 'CUSTOM_EDIT_IDS') continue
    const names = { $table: scope.name }
    if (
      match(
        stmt,
        '$table.CUSTOM_EDIT_IDS=$table.CUSTOM_EDIT_IDS.filter($e=>!$table.NOVEL.ALL_IDS.includes($e.id))',
        names
      )
    ) {
      filters = true
    } else if (
      !match(
        stmt,
        '$table.CUSTOM_EDIT_IDS=$table.CUSTOM_EDIT_IDS.filter(($e,$i,$arr)=>$arr.findIndex($item=>$item.id===$e.id)===$i)',
        names
      )
    ) {
      return
    }
  }
  if (filters && !exclusions) return
  return new Set(filters ? exclusions : [])
}
