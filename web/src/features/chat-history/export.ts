import { loadExchanges } from './api'
import type { MessagePart } from './media-content'
import { readingRounds } from './rounds'
import { exchangeInputs, transcript, type Turn } from './transcript'

type Labels = Record<
  'user' | 'assistant' | 'tool' | 'image' | 'failed' | 'incomplete',
  string
>
export type ChatFormat = 'txt' | 'json'

function redactImages(text: string, message: string) {
  // Titled and reference-style Markdown can remain in text after media projection.
  if (!message.includes('![')) return text
  const refs = new Set<string>()
  for (const m of message.matchAll(/!\[([^\]\r\n]*)\](?:\[([^\]\r\n]*)\])?/g)) {
    refs.add((m[2] || m[1]).trim().toLowerCase())
  }
  return text
    .replaceAll(/(!\[[^\]\r\n]*\]\(\s*<?)https?:\/\/[^\s>]+/gi, '$1[image]')
    .replaceAll(
      /^([ \t]*\[([^\]\r\n]+)\]:\s*)<?https?:\/\/[^\s>]+>?/gim,
      (line, prefix: string, key: string) =>
        refs.has(key.trim().toLowerCase()) ? `${prefix}[image]` : line
    )
}

function content(text: string, parts?: MessagePart[]) {
  if (!parts) return text ? [redactImages(text, text)] : []
  return parts.map((part) => {
    if (typeof part === 'string') return redactImages(part, text)
    if ('file' in part) {
      if (part.originalText) {
        return redactImages(part.originalText, part.originalText)
      }
      return `[${part.file || 'file'}]`
    }
    // Remote URLs can contain signed credentials. Never fetch or embed them.
    return {
      type: 'image',
      data: part.source.startsWith('data:image/') ? part.source : null,
    }
  })
}

function exportStep(turn: Turn) {
  const inputs = exchangeInputs(turn).map((m) => ({
    role: m.role === 'user' ? 'user' : 'tool',
    content: content(m.text, m.parts),
  }))
  const answer = content(turn.answer, turn.answerParts)
  return {
    time: new Date(turn.time * 1000).toISOString(),
    model: turn.model,
    failed: turn.failed,
    incomplete:
      !turn.inputComplete ||
      !turn.complete ||
      !inputs.length ||
      inputs.some((m) => !m.content.length) ||
      !answer.length,
    precedingTools: inputs.length > 1 ? inputs.slice(0, -1) : undefined,
    input: inputs.at(-1) ?? { role: 'unknown', content: [] },
    output: { role: 'assistant', content: answer },
  }
}

function stepText(step: ReturnType<typeof exportStep>, labels: Labels) {
  const lines = [`${step.time} · ${step.model}`]
  if (step.failed) lines.push(`[${labels.failed}]`)
  if (step.incomplete) lines.push(`[${labels.incomplete}]`)
  for (const m of [...(step.precedingTools ?? []), step.input, step.output]) {
    if (!m.content.length) continue
    let role = labels.assistant
    if (m.role === 'user') role = labels.user
    if (m.role === 'tool') role = labels.tool
    lines.push(
      `${role}:`,
      m.content
        .map((p) => (typeof p === 'string' ? p : `[${labels.image}]`))
        .join('\n')
    )
  }
  return `${lines.join('\n')}\n\n`
}

export async function chatFile(
  path: Turn[],
  format: ChatFormat,
  labels: Labels,
  signal: AbortSignal,
  progress: (done: number) => void
): Promise<Blob> {
  if (!path.length) throw new Error('Empty chat')
  const rounds = readingRounds(path)
  const steps = rounds.flat()
  const starts = new Set(rounds.map((row) => row[0].id))
  const json = format === 'json'
  const chunks: BlobPart[] = [json ? '{"version":1,"rounds":[[' : '\uFEFF']
  let offset = 0
  while (offset < steps.length) {
    signal.throwIfAborted()
    const ids = steps.slice(offset, offset + 12).map((v) => v.id)
    const batch = await loadExchanges(ids, signal)
    signal.throwIfAborted()
    if (!batch.length || batch.length > ids.length) {
      throw new Error('Invalid chat page')
    }
    const page: string[] = []
    for (const item of batch) {
      const expected = steps[offset]
      if (
        item.id !== expected.id ||
        item.scope !== expected.scope ||
        item.preview ||
        item.answer_excerpt ||
        item.prompt_excerpt
      ) {
        throw new Error('Unexpected chat record')
      }
      const step = exportStep(transcript(item))
      if (json && offset) page.push(starts.has(item.id) ? '],[' : ',')
      page.push(json ? JSON.stringify(step) : stepText(step, labels))
      offset++
    }
    chunks.push(new Blob(page))
    progress(offset)
  }
  if (json) chunks.push(']]}')
  return new Blob(chunks, {
    type: json ? 'application/json;charset=utf-8' : 'text/plain;charset=utf-8',
  })
}
