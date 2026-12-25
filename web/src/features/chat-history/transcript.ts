import { readAuditStream } from '@/features/usage-logs/lib/body-audit-content'

import {
  content,
  filePart,
  imagePart,
  list,
  obj,
  project,
  str,
  type MessagePart,
  type Obj,
} from './media-content'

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
  continued?: boolean
  linked_by?: string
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
export type Message = {
  role: string
  text: string
  key?: string
  parts?: MessagePart[]
}
export type Turn = RecordMeta & {
  messages: Message[]
  answer: string
  answerParts?: MessagePart[]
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
function json(v: string): Obj {
  try {
    return obj(JSON.parse(v))
  } catch {
    return {}
  }
}
function messageParts(item: unknown): MessagePart[] {
  const m = obj(item)
  const file = filePart(m)
  if (file) return [file]
  if (m.type === 'image_generation_call' || m.type === 'output_image') {
    return [imagePart(m)]
  }
  const parts = content(m.content ?? m.parts)
  if (!parts.length && m.refusal) parts.push(str(m.refusal))
  for (const img of list(m.images)) parts.push(imagePart(img))
  if (m.tool_calls) parts.push(JSON.stringify(m.tool_calls))
  if (m.function_call) parts.push(JSON.stringify(m.function_call))
  if (m.type === 'function_call' || m.type === 'custom_tool_call') {
    parts.push(
      JSON.stringify({ name: m.name, arguments: m.arguments ?? m.input })
    )
  }
  if (
    m.type === 'function_call_output' ||
    m.type === 'custom_tool_call_output'
  ) {
    parts.push(...content(m.output))
  }
  return parts
}
function readMessage(item: unknown): Message {
  const m = obj(item)
  const role = str(m.role) || str(m.type)
  return {
    role: role === 'model' ? 'assistant' : role,
    ...project(messageParts(m)),
  }
}
function outputMessage(frame: Obj): MessagePart[] {
  if (frame.error) return [str(obj(frame.error).message) || str(frame.error)]
  const first = obj(list(frame.choices)[0])
  if (first.message) return messageParts(first.message)
  if (frame.output) {
    return list(frame.output)
      .filter((v) => obj(v).type !== 'reasoning')
      .flatMap(messageParts)
  }
  if (frame.candidates) {
    return messageParts(obj(list(frame.candidates)[0]).content)
  }
  if (Array.isArray(frame.data)) {
    return frame.data
      .filter((item) => 'b64_json' in obj(item) || 'url' in obj(item))
      .map((item) => imagePart(item, str(frame.output_format)))
  }
  return content(frame.content ?? frame.output_text)
}
function streamAnswer(raw: string) {
  let id = '',
    done = false
  let parts: MessagePart[] = []
  let responses = false
  const errors: string[] = []
  function append(delta: MessagePart[]) {
    for (const part of delta) {
      const last = parts.at(-1)
      if (typeof part === 'string' && typeof last === 'string') {
        parts[parts.length - 1] = last + part
      } else if (part) parts.push(part)
    }
  }
  let plain = true,
    stopped = false,
    interrupted = false
  const tools = new Map<number, { name: string; arguments: string }>()
  let eventName = ''
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('event:')) eventName = line.slice(6).trim()
    if (!line) eventName = ''
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (data === '[DONE]') {
      done = true
      continue
    }
    const f = json(data)
    f.type ??= eventName
    if (f.candidates) {
      plain = false
      const candidate = obj(list(f.candidates)[0])
      append(messageParts(candidate.content))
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
      if (
        d.tool_calls ||
        d.function_call ||
        d.refusal ||
        d.images ||
        Array.isArray(d.content)
      ) {
        plain = false
      }
      if (choice.finish_reason === 'stop') stopped = true
      append(
        messageParts({
          content: d.content,
          refusal: d.refusal,
          images: d.images,
        })
      )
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
    if (str(f.type).startsWith('response.')) {
      responses = true
      plain = false
      const response = obj(f.response)
      if (f.type === 'response.completed' || f.type === 'response.done') {
        const status = str(response.status)
        done =
          status === 'completed' || (!status && f.type === 'response.completed')
        // A trailing [DONE] is transport framing, not proof of success.
        if (!done) interrupted = true
      }
      if (response.error) f.error ??= response.error
    }
    if (
      f.type === 'image_generation.completed' ||
      f.type === 'image_edit.completed'
    ) {
      parts.push(imagePart(f))
      done = true
      plain = false
    }
    if (f.type === 'content_block_delta') {
      append([str(obj(f.delta).text) || str(obj(f.delta).partial_json)])
    }
    if (f.type === 'content_block_start') {
      const block = obj(f.content_block)
      if (block.type === 'tool_use') append([`${str(block.name)}\n`])
      else append(content([block]))
    }
    if (f.type === 'message_stop') done = true
    if (
      f.error ||
      f.type === 'error' ||
      f.type === 'response.failed' ||
      f.type === 'response.cancelled' ||
      f.type === 'response.incomplete'
    ) {
      const error = f.error ?? obj(f.response).error
      errors.push(str(obj(error).message) || str(error) || str(f.message))
      interrupted = true
    }
  }
  if (responses) {
    // Reuse the audit accumulator to reconcile interleaved deltas, item.done
    // and the final snapshot by protocol index, never by matching text.
    parts = readAuditStream(
      `${raw.trimEnd()}\n\n`
    ).responseParts.flatMap<MessagePart>((part) => {
      if (part.kind === 'image') return imagePart(part.value)
      if (part.kind === 'answer') return str(part.value)
      if (part.kind === 'tool') {
        return JSON.stringify({ name: part.name, arguments: part.value })
      }
      if (part.kind === 'result') return content(part.value)
      if (
        part.kind === 'data' &&
        ['image', 'image_url', 'output_image'].includes(part.type)
      ) {
        return imagePart(part.value)
      }
      return []
    })
  }
  if (tools.size) parts.push(JSON.stringify([...tools.values()]))
  parts.push(...errors.filter(Boolean))
  return {
    ...project(parts),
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
  const messages: Message[] =
    typeof items === 'string'
      ? [{ role: 'user', ...project([items]) }]
      : list(items).map(readMessage)
  if (!items && (input.prompt || input.image || input.images)) {
    const images = input.image ?? input.images
    const attachments = Array.isArray(images) ? images : [images]
    const parts = content(input.prompt)
    for (const item of [...attachments, input.mask]) {
      if (item) parts.push(imagePart(item))
    }
    messages.push({ role: 'user', ...project(parts) })
  }
  const stream = /^data:/m.test(raw)
  const s = stream ? streamAnswer(raw) : undefined
  const answer = s ?? project(outputMessage(output))
  // Lossy projections (media, tools, alternative choices) are fine to read,
  // but never evidence of identical conversational history.
  const plainMessages =
    Array.isArray(items) &&
    items.every((v, index) => {
      const m = obj(v)
      return (
        typeof m.content === 'string' &&
        !messages[index].parts &&
        !m.tool_calls &&
        !m.function_call &&
        ['user', 'assistant', 'system', 'developer'].includes(str(m.role))
      )
    })
  const choice = obj(list(output.choices)[0]),
    assistant = obj(choice.message)
  const proof =
    plainMessages &&
    !answer.parts &&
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
    failed:
      c.failed ||
      !!s?.interrupted ||
      !!output.error ||
      ['failed', 'incomplete', 'cancelled'].includes(str(output.status)),
    background: c.background,
    not_sent: c.not_sent,
    thread: c.thread,
    parent: c.parent,
    possible: c.possible,
    context_only: c.context_only,
    corrected: c.corrected,
    continued: c.continued,
    linked_by: c.linked_by,
    plainInput: plainMessages,
    messages: messages.map((m, i) => ({ ...m, key: `${c.id}:${i}` })),
    answer: answer.text,
    answerParts: answer.parts,
    complete:
      c.complete &&
      (!s || s.done) &&
      !['failed', 'incomplete', 'cancelled'].includes(str(output.status)),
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
export function promptIndex(t: Turn) {
  for (let i = t.messages.length - 1; i >= 0; i--) {
    const role = t.messages[i].role
    if (
      role === 'user' ||
      role === 'tool' ||
      role === 'function_call_output' ||
      role === 'custom_tool_call_output'
    ) {
      return i
    }
  }
  return -1
}
export function prompt(t: Turn) {
  return t.messages[promptIndex(t)]?.text ?? ''
}

export function exchangeInputs(turn: Turn) {
  const end = promptIndex(turn)
  if (end < 0) return []
  let start = end
  while (
    start > 0 &&
    ['tool', 'function_call_output', 'custom_tool_call_output'].includes(
      turn.messages[start - 1].role
    )
  ) {
    start--
  }
  return turn.messages.slice(start, end + 1)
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
