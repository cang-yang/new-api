export type RecordMeta = {
  id: string
  time: number
  model: string
  scope: number
  group?: string
  failed: boolean
  background?: boolean
  not_sent?: boolean
  response_id?: string
  thread?: string
  parent?: string
  possible?: string[]
  context_only?: boolean
  corrected?: boolean
}
export type Capture = RecordMeta & {
  input?: string
  output?: string
  complete: boolean
  input_complete: boolean
  signatures?: string[]
  answer_signature?: string
  preview?: boolean
  answer_excerpt?: boolean
  prompt_excerpt?: boolean
  history_count?: number
}
export type Message = { role: string; text: string; key?: string }
export type Turn = RecordMeta & {
  messages: Message[]
  answer: string
  complete: boolean
  inputComplete: boolean
  responseId: string
  previous: string
  conversation: string
  proof: boolean
  plainInput: boolean
  unavailable?: boolean
  signatures?: string[]
  answerSignature?: string
  preview?: boolean
  answerExcerpt?: boolean
  promptExcerpt?: boolean
  historyCount?: number
}
type Obj = Record<string, unknown>
const obj = (v: unknown): Obj =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {}
const str = (v: unknown) => (typeof v === 'string' ? v : '')
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
function json(v: string): Obj {
  try {
    return obj(JSON.parse(v))
  } catch {
    return {}
  }
}
function content(v: unknown): string {
  if (typeof v === 'string') return v
  return list(v)
    .map((item) => {
      const p = obj(item)
      if (
        p.thought === true ||
        p.type === 'thinking' ||
        p.type === 'redacted_thinking'
      ) {
        return ''
      }
      if (p.functionCall || p.functionResponse) {
        return JSON.stringify(p.functionCall ?? p.functionResponse)
      }
      if (typeof p.text === 'string') return p.text
      if (p.type === 'tool_result') return content(p.content)
      if (p.type === 'tool_use') {
        return JSON.stringify({ name: p.name, input: p.input })
      }
      // Do not render remote resources or inline large binary attachments.
      return `[${str(p.type) || 'attachment'}]`
    })
    .filter(Boolean)
    .join('\n')
}
function readMessage(item: unknown): Message {
  const m = obj(item)
  const role = str(m.role) || str(m.type)
  const parts = [content(m.content ?? m.parts)]
  if (m.tool_calls) parts.push(JSON.stringify(m.tool_calls))
  if (m.function_call) parts.push(JSON.stringify(m.function_call))
  if (m.type === 'function_call') {
    parts.push(JSON.stringify({ name: m.name, arguments: m.arguments }))
  }
  if (m.type === 'function_call_output') parts.push(str(m.output))
  return {
    role: role === 'model' ? 'assistant' : role,
    text: parts.filter(Boolean).join('\n'),
  }
}
function outputMessage(frame: Obj): string {
  if (frame.error) return str(obj(frame.error).message) || str(frame.error)
  const first = obj(list(frame.choices)[0])
  if (first.message) {
    return readMessage(first.message).text || str(obj(first.message).refusal)
  }
  if (frame.output) {
    return list(frame.output)
      .filter((v) => obj(v).type !== 'reasoning')
      .map(readMessage)
      .map((m) => m.text)
      .filter(Boolean)
      .join('\n')
  }
  if (frame.candidates) {
    return readMessage(obj(list(frame.candidates)[0]).content).text
  }
  return content(frame.content)
}
function streamAnswer(raw: string) {
  let text = '',
    id = '',
    done = false
  let plain = true,
    stopped = false,
    interrupted = false
  const tools = new Map<number, { name: string; arguments: string }>()
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (data === '[DONE]') {
      done = true
      continue
    }
    const f = json(data)
    if (f.candidates) {
      plain = false
      const candidate = obj(list(f.candidates)[0])
      text += readMessage(candidate.content).text
      id ||= str(f.responseId)
      if (candidate.finishReason) done = true
    }
    id ||= str(f.id) || str(obj(f.response).id) || str(obj(f.message).id)
    const choice = list(f.choices)
      .map(obj)
      .find((c) => c.index === 0 || c.index === undefined)
    if (choice) {
      if (list(f.choices).length > 1) plain = false
      const d = obj(choice.delta)
      if (d.tool_calls || d.function_call || d.refusal) plain = false
      if (choice.finish_reason === 'stop') stopped = true
      text += str(d.content) || str(d.refusal)
      for (const item of list(d.tool_calls)) {
        const call = obj(item),
          fn = obj(call.function),
          index = Number(call.index) || 0
        const tool = tools.get(index) ?? { name: '', arguments: '' }
        tool.name += str(fn.name)
        tool.arguments += str(fn.arguments)
        tools.set(index, tool)
      }
    }
    if (f.type === 'response.output_text.delta') {
      text += str(f.delta)
    }
    if (f.type === 'response.completed') {
      done = true
      text = outputMessage(obj(f.response)) || text
    }
    if (f.type === 'content_block_delta') {
      text += str(obj(f.delta).text) || str(obj(f.delta).partial_json)
    }
    if (
      f.type === 'content_block_start' &&
      obj(f.content_block).type === 'tool_use'
    ) {
      text += `${str(obj(f.content_block).name)}\n`
    }
    if (f.type === 'message_stop') done = true
    if (
      f.error ||
      f.type === 'response.failed' ||
      f.type === 'response.incomplete'
    ) {
      text += `\n${outputMessage(f)}`
      interrupted = true
    }
  }
  if (tools.size) text += `\n${JSON.stringify([...tools.values()])}`
  return {
    text,
    id,
    done: done && !interrupted,
    interrupted,
    plain: plain && done && stopped && !interrupted,
  }
}
export function transcript(c: Capture): Turn {
  const input = json(c.input ?? ''),
    raw = c.output ?? '',
    output = json(raw)
  const items = input.messages ?? input.input ?? input.contents
  const messages =
    typeof items === 'string'
      ? [{ role: 'user', text: items }]
      : list(items).map(readMessage)
  const stream = /^data:/m.test(raw)
  const s = stream ? streamAnswer(raw) : undefined
  const answer = s?.text ?? outputMessage(output)
  // Lossy projections (media, tools, alternative choices) are fine to read,
  // but never evidence of identical conversational history.
  const plainMessages =
    Array.isArray(items) &&
    items.every((v) => {
      const m = obj(v)
      return (
        typeof m.content === 'string' &&
        !m.tool_calls &&
        !m.function_call &&
        ['user', 'assistant', 'system', 'developer'].includes(str(m.role))
      )
    })
  const choice = obj(list(output.choices)[0]),
    assistant = obj(choice.message)
  const proof =
    plainMessages &&
    (s
      ? s.plain
      : list(output.choices).length === 1 &&
        choice.finish_reason === 'stop' &&
        typeof assistant.content === 'string' &&
        !assistant.tool_calls &&
        !assistant.function_call)
  return {
    id: c.id,
    scope: c.scope,
    group: c.group,
    time: c.time,
    model: c.model,
    failed: c.failed || !!s?.interrupted,
    background: c.background,
    not_sent: c.not_sent,
    thread: c.thread,
    parent: c.parent,
    possible: c.possible,
    context_only: c.context_only,
    corrected: c.corrected,
    plainInput: plainMessages,
    messages: messages.map((m, i) => ({ ...m, key: `${c.id}:${i}` })),
    answer,
    complete: c.complete && (!s || s.done),
    inputComplete: c.input_complete,
    conversation: str(input.conversation) || str(obj(input.conversation).id),
    previous: str(input.previous_response_id),
    responseId:
      c.response_id || s?.id || str(output.id) || str(output.responseId),
    proof,
    unavailable: !c.input && !c.output,
    signatures: c.signatures,
    answerSignature: c.answer_signature,
    preview: c.preview,
    answerExcerpt: c.answer_excerpt,
    promptExcerpt: c.prompt_excerpt,
    historyCount: c.history_count,
  }
}
export function dialogue(t: Turn) {
  return t.messages
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => ({ role: m.role, text: m.text }))
}
export function turnKind(group: Turn[]) {
  if (group.length > 1) return 'Continuous chats'
  if (group[0].background) return 'Channel test'
  return 'Single requests'
}
export const hasPriorContext = (t: Turn) => dialogue(t).length > 1
export function prompt(t: Turn) {
  return (
    [...t.messages]
      .reverse()
      .find(
        (m) =>
          m.role === 'user' ||
          m.role === 'tool' ||
          m.role === 'function_call_output'
      )?.text ?? ''
  )
}

// Build a forest, not a flat transcript: siblings are never one another's successor.
export function groupTurns(
  turns: Turn[],
  overrides: ReadonlyMap<string, string | null> = new Map()
) {
  if (turns.some((v) => v.thread !== undefined)) {
    const groups = new Map<string, Turn[]>()
    const parent = new Map<string, string>()
    for (const v of turns) {
      const key = JSON.stringify([v.scope, v.thread ?? v.id])
      const group = groups.get(key) ?? []
      group.push(v)
      groups.set(key, group)
      if (v.parent) parent.set(v.id, v.parent)
    }
    const ordered = [...groups.values()].map((g) =>
      g.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id))
    )
    return {
      groups: ordered.sort(
        (a, b) => (b.at(-1)?.time ?? 0) - (a.at(-1)?.time ?? 0)
      ),
      parent,
    }
  }
  const parent = new Map<string, string>(),
    groups = new Map<string, Turn[]>()
  const endings = new Map<string, Turn[]>(),
    responses = new Map<string, Turn[]>()
  const ordered = [...turns].sort(
    (a, b) => a.time - b.time || a.id.localeCompare(b.id)
  )
  function add(map: Map<string, Turn[]>, key: string, t: Turn) {
    const items = map.get(key) ?? []
    items.push(t)
    map.set(key, items)
  }
  for (const t of ordered) {
    if (t.background) continue
    const d = dialogue(t)
    let candidates: Turn[] = []
    if (t.previous) {
      candidates = responses.get(JSON.stringify([t.scope, t.previous])) ?? []
    } else if (
      t.plainInput &&
      t.inputComplete &&
      t.messages.at(-1)?.role === 'user' &&
      (t.signatures?.length ?? d.length) >= 3 &&
      (!t.preview || t.signatures)
    ) {
      candidates =
        endings.get(
          JSON.stringify([t.scope, (t.signatures ?? d).slice(0, -1)])
        ) ?? []
    }
    const p = candidates.length === 1 ? candidates[0] : undefined
    if (
      p &&
      !t.background &&
      !p.background &&
      !(p.conversation && t.conversation && p.conversation !== t.conversation)
    ) {
      parent.set(t.id, p.id)
    }
    if (t.responseId) add(responses, JSON.stringify([t.scope, t.responseId]), t)
    if (
      t.proof &&
      t.inputComplete &&
      t.complete &&
      !t.failed &&
      t.answer.trim() &&
      d.at(-1)?.role === 'user' &&
      (prompt(t) + t.answer).length >= 24 &&
      (!t.preview || (t.signatures && t.answerSignature))
    ) {
      add(
        endings,
        JSON.stringify([
          t.scope,
          t.signatures
            ? [...t.signatures, t.answerSignature]
            : [...d, { role: 'assistant', text: t.answer }],
        ]),
        t
      )
    }
  }
  // Give each explicitly named conversation its own component before adding
  // weaker links. An unnamed intermediate cannot bridge conflicting labels.
  const links = new Map<string, string>(),
    labels = new Map<string, string>()
  const visited = new Map<string, Turn>()
  const node = (id: string) => `turn:${id}`
  function root(key: string) {
    let result = key
    let next = links.get(result)
    while (next !== undefined) {
      result = next
      next = links.get(result)
    }
    if (key !== result) links.set(key, result)
    return result
  }
  for (const t of ordered) {
    if (!t.conversation || t.background || overrides.has(t.id)) continue
    const session = JSON.stringify([t.scope, t.conversation])
    links.set(node(t.id), session)
    labels.set(session, t.conversation)
  }
  for (const t of ordered) {
    const override = overrides.get(t.id)
    const prev = override === undefined ? parent.get(t.id) : override
    const p = prev ? visited.get(prev) : undefined
    visited.set(t.id, t)
    parent.delete(t.id)
    if (!p || p.scope !== t.scope || p.background || t.background) continue
    const a = root(node(p.id)),
      b = root(node(t.id))
    if (labels.has(a) && labels.has(b) && labels.get(a) !== labels.get(b)) {
      continue
    }
    parent.set(t.id, p.id)
    if (a !== b) {
      if (labels.has(b)) links.set(a, b)
      else links.set(b, a)
    }
  }
  for (const t of ordered) add(groups, root(node(t.id)), t)
  return {
    groups: [...groups.values()].sort(
      (a, b) => (b.at(-1)?.time ?? 0) - (a.at(-1)?.time ?? 0)
    ),
    parent,
  }
}
