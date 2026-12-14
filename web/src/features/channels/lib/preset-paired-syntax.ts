import type { Expression, FunctionDeclaration, Statement } from 'acorn'

import {
  distinctNames,
  matchPanelStatement as match,
} from './preset-shortcut-syntax'

// Verify local writer implementations instead of accepting a matching name.
function validWriter(
  functions: Map<string, FunctionDeclaration>,
  prefix: string
) {
  const writer = functions.get(`${prefix}SetStates`)
  if (!writer) return false
  const write = match(
    writer,
    `async function $writer($states){
    $queue=$queue.catch(()=>{}).then(()=>$update($preset=>{
      const $prompts=new Map(($preset.prompts??[]).map($p=>[String($p.id??$p.identifier),$p]))
      for(const [$id,$enabled] of Object.entries($states)){
        if(!$prompts.has($id))throw new Error("$message"+$id)
        $prompts.get($id).enabled=$enabled===true
        $order($preset,$id,$enabled===true)
      }
      return $preset
    }))
    await $queue
  }`,
    { $update: `${prefix}UpdatePreset`, $order: `${prefix}SetOrder` }
  )
  if (
    !write ||
    !distinctNames(
      write.$queue,
      write.$update,
      write.$order,
      write.$preset,
      write.$prompts,
      write.$states,
      write.$id,
      write.$enabled,
      'Map',
      'String',
      'Object'
    )
  ) {
    return false
  }
  const order = match(
    functions.get(write.$order),
    `function $order($preset,$id,$enabled){
    for(const $group of $preset.prompt_order??[])
      for(const $item of $group.order??[])
        if(String($item.identifier??$item.id)==$id)$item.enabled=$enabled
  }`
  )
  return (
    !!order &&
    distinctNames(
      order.$group,
      order.$item,
      order.$preset,
      order.$id,
      order.$enabled,
      'String'
    )
  )
}

function toggleFor(
  functions: Map<string, FunctionDeclaration>,
  prefix: string
) {
  const toggle = match(
    functions.get(`${prefix}Toggle`),
    `async function $toggle($id){
    const $on=$read().get($id)===true
    await $write({[$id]:!$on})
  }`,
    { $read: `${prefix}States`, $write: `${prefix}SetStates` }
  )
  if (
    !toggle ||
    !distinctNames(toggle.$id, toggle.$on, toggle.$read, toggle.$write)
  ) {
    return
  }
  const read = functions.get(toggle.$read)
  if (
    read &&
    !match(
      read,
      `function $read(){
    return new Map(($current().prompts??[]).map($p=>[String($p.id??$p.identifier),$p.enabled===true]))
  }`,
      { $current: `${prefix}ReadPreset` }
    )
  ) {
    return
  }
  return toggle.$toggle
}

function uniqueFunctions(body: Statement[]) {
  const functions = new Map<string, FunctionDeclaration>()
  const repeated = new Set<string>()
  for (const stmt of body) {
    if (stmt.type !== 'FunctionDeclaration') continue
    if (functions.has(stmt.id.name)) repeated.add(stmt.id.name)
    functions.set(stmt.id.name, stmt)
  }
  return { functions, repeated }
}

function localAccess(body: Statement[], prefix: string) {
  const read = body.some((stmt) =>
    match(
      stmt,
      `const $read=()=>{
    if(typeof TavernHelper!=='undefined'&&typeof TavernHelper.getPreset==='function')return TavernHelper.getPreset('in_use')
    if(typeof getPreset==='function')return getPreset('in_use')
    throw new Error('$message')
  }`,
      { $read: `${prefix}ReadPreset` }
    )
  )
  const update = body.some((stmt) =>
    match(
      stmt,
      `const $update=$fn=>{
    if(typeof TavernHelper!=='undefined'&&typeof TavernHelper.updatePresetWith==='function')return TavernHelper.updatePresetWith('in_use',$fn,{render:'immediate'})
    if(typeof updatePresetWith==='function')return updatePresetWith('in_use',$fn,{render:'immediate'})
    throw new Error('$message')
  }`,
      { $update: `${prefix}UpdatePreset` }
    )
  )
  return { read, update }
}

// A delegated click may be gated by a whitelist. It is not the same as
// the dispatch table: buttons removed from this set are no longer reachable.
function registeredButtons(
  body: Statement[],
  declarations: Map<string, Expression>,
  handler: string
) {
  const listeners = body.flatMap((stmt) => {
    const binding = match(
      stmt,
      `$root.addEventListener('click',$event=>{
      const $target=$event.target?.closest?.('[id]')
      if(!$target||!$allowed.has($target.id))return
      $event.preventDefault()
      $event.stopImmediatePropagation()
      Promise.resolve($handler($target.id)).then($render).catch($error=>toastr.error($error.message,'$message'))
    },true)`,
      { $handler: handler }
    )
    return binding ? [binding] : []
  })
  if (listeners.length !== 1) return
  const listener = listeners[0]
  if (
    !distinctNames(
      listener.$event,
      listener.$target,
      listener.$handler,
      listener.$allowed
    )
  ) {
    return
  }
  const gate = declarations.get(listener.$allowed)
  if (
    gate?.type !== 'NewExpression' ||
    gate.callee.type !== 'Identifier' ||
    gate.callee.name !== 'Set' ||
    gate.arguments.length !== 1
  ) {
    return
  }
  const array = gate.arguments[0]
  if (array.type !== 'ArrayExpression' || array.elements.length > 500) return
  const buttons = new Set<string>()
  const maps = new Set<string>()
  for (const item of array.elements) {
    if (item?.type === 'SpreadElement') {
      const call = item.argument
      if (
        call.type !== 'CallExpression' ||
        call.callee.type !== 'MemberExpression' ||
        call.callee.computed ||
        call.callee.object.type !== 'Identifier' ||
        call.callee.object.name !== 'Object' ||
        call.callee.property.type !== 'Identifier' ||
        call.callee.property.name !== 'keys' ||
        call.arguments.length !== 1 ||
        call.arguments[0].type !== 'Identifier'
      ) {
        return
      }
      maps.add(call.arguments[0].name)
      continue
    }
    if (
      item?.type !== 'BinaryExpression' ||
      item.operator !== '+' ||
      item.left.type !== 'Identifier' ||
      item.right.type !== 'Literal' ||
      typeof item.right.value !== 'string'
    ) {
      return
    }
    const prefix = declarations.get(item.left.name)
    if (prefix?.type !== 'Literal' || typeof prefix.value !== 'string') return
    buttons.add(prefix.value + item.right.value)
  }
  return { buttons, maps }
}

export function pairedDispatch(
  body: Statement[],
  declarations: Map<string, Expression>
) {
  const { functions, repeated } = uniqueFunctions(body)
  const variables = new Set<string>()
  for (const stmt of body) {
    if (stmt.type === 'ReturnStatement' || stmt.type === 'ThrowStatement') {
      return
    }
    if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations) {
        if (decl.id.type !== 'Identifier') return
        variables.add(decl.id.name)
      }
    }
    if (
      stmt.type === 'ExpressionStatement' &&
      stmt.expression.type === 'AssignmentExpression' &&
      stmt.expression.left.type === 'Identifier'
    ) {
      repeated.add(stmt.expression.left.name)
    }
  }
  const candidates = []
  for (const fn of functions.values()) {
    if (
      !fn.async ||
      fn.generator ||
      fn.params.length !== 1 ||
      fn.params[0].type !== 'Identifier'
    ) {
      continue
    }
    const param = fn.params[0].name
    const statements = fn.body.body
    const routes = statements.flatMap((stmt) => {
      if (stmt.type !== 'ForOfStatement') return []
      const dispatch = match(
        stmt,
        `for(const [$buttons,$prompts] of $groups){
        const $index=$buttons.indexOf($id)
        if($index>=0){await $exclusive($prompts,$prompts[$index]);return}
      }`,
        { $id: param }
      )
      return dispatch ? [{ dispatch, position: stmt.start }] : []
    })
    if (routes.length !== 1) continue
    const { dispatch: route, position } = routes[0]
    if (
      !distinctNames(
        route.$buttons,
        route.$prompts,
        route.$groups,
        route.$index,
        param,
        route.$exclusive
      )
    ) {
      continue
    }
    const prefix = /^([\w$]+)Exclusive$/.exec(route.$exclusive)?.[1]
    if (!prefix) continue
    const setter = `${prefix}SetStates`
    const exclusive = match(
      functions.get(route.$exclusive),
      `async function $exclusive($ids,$chosen,$extra={}){
      const $states={...$extra}
      for(const $id of $ids)$states[$id]=$id===$chosen
      await $setter($states)
    }`,
      { $setter: setter }
    )
    if (
      !exclusive ||
      !distinctNames(
        exclusive.$ids,
        exclusive.$chosen,
        exclusive.$extra,
        exclusive.$states,
        exclusive.$id,
        setter
      )
    ) {
      continue
    }
    const required = [
      fn.id.name,
      route.$exclusive,
      setter,
      `${prefix}SetOrder`,
      `${prefix}UpdatePreset`,
    ]
    if (
      required.some(
        (key) =>
          repeated.has(key) ||
          (variables.has(key) && key !== `${prefix}UpdatePreset`)
      )
    ) {
      continue
    }
    const localWriter =
      functions.has(setter) ||
      functions.has(`${prefix}SetOrder`) ||
      variables.has(`${prefix}UpdatePreset`) ||
      variables.has(`${prefix.toUpperCase()}_CONTROL_IDS`)
    const registry = registeredButtons(body, declarations, fn.id.name)
    const access = localAccess(body, prefix)
    if (
      localWriter &&
      (!access.update || !validWriter(functions, prefix) || !registry)
    ) {
      continue
    }
    const local = new Set([param])
    let groups: Expression | undefined
    let invalid = false
    for (const stmt of statements) {
      if (stmt.type === 'VariableDeclaration') {
        for (const d of stmt.declarations) {
          if (d.id.type !== 'Identifier') {
            invalid = true
            break
          }
          local.add(d.id.name)
          if (
            d.id.name === route.$groups &&
            stmt.kind === 'const' &&
            stmt.start < position &&
            d.init?.type === 'ArrayExpression'
          ) {
            groups = d.init
          }
        }
      } else if (
        stmt.type !== 'IfStatement' &&
        stmt.type !== 'EmptyStatement' &&
        stmt.start !== position
      ) {
        invalid = true
      }
    }
    if (!groups || invalid || required.some((key) => local.has(key))) continue
    const toggle =
      localWriter && (!access.read || !functions.has(`${prefix}States`))
        ? undefined
        : toggleFor(functions, prefix)
    candidates.push({
      statements,
      groups,
      local,
      param,
      exclusive: route.$exclusive,
      setter,
      registry,
      toggle:
        toggle && !repeated.has(toggle) && !repeated.has(`${prefix}States`)
          ? toggle
          : undefined,
    })
  }
  return candidates.length === 1 ? candidates[0] : undefined
}
