/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import type { TFunction } from 'i18next'

import type { PreparationFailure, ReviewHistory } from '../types'
import type {
  BodyAuditMediaItem,
  ParsedBodyAuditResponse,
} from './body-audit-response'

type ReviewAttempt = ReviewHistory['attempts'][number]

export function preparationSummary(
  t: TFunction,
  failure: PreparationFailure
): string {
  const stages: Record<string, string> = {
    preflight: t('Preflight'),
    precompile: t('Send-side rules'),
    regex: t('Receive-side rules'),
    worldbook: t('Worldbook'),
    preset: t('Preset'),
    script: t('Preset script'),
    tool_resolution: t('Reply source'),
  }
  const script = failure.script
  const location =
    script?.module_line && script.module_column
      ? `${script.module_line}:${script.module_column}`
      : ''
  const rules =
    failure.stage === 'regex'
      ? failure.receive_rules?.rules
      : failure.send_rules?.rules
  const issue = Array.isArray(rules)
    ? rules.find((rule) =>
        ['required', 'invalid', 'failed', 'unsupported'].includes(rule?.status)
      )
    : undefined
  const parts = [
    t('Failed before sending upstream'),
    Object.hasOwn(stages, failure.stage)
      ? stages[failure.stage]
      : t('Preparation failed'),
  ]
  if (issue) {
    parts.push(
      `${issue.source === 'preset' ? t('Preset') : t('Channel')} · ${t('Rule')} #${issue.order}`
    )
    if (issue.status === 'required') parts.push(t('Required match missing'))
    if (issue.status === 'invalid') parts.push(t('Invalid data'))
    if (issue.status === 'unsupported') {
      parts.push(t('Unsupported preset macro'))
    }
  }
  return [...parts, script?.hook, script?.kind, location]
    .filter(Boolean)
    .join(' · ')
}

export function reviewAttemptLabel(
  t: TFunction,
  attempt: ReviewAttempt,
  outcome?: string
) {
  if (
    attempt.stage === 'review' &&
    attempt.outcome === 'accepted' &&
    (outcome === 'fallback' || outcome === 'failed')
  ) {
    return t('review_attempt_not_delivered')
  }
  if (attempt.outcome === 'accepted' && outcome && outcome !== 'failed') {
    if (attempt.stage === 'draft' && outcome === 'reviewed') {
      return t('review_attempt_source')
    }
    if (
      (attempt.stage === 'draft' &&
        ['draft_only', 'skipped', 'fallback'].includes(outcome)) ||
      (attempt.stage === 'review' && outcome === 'reviewed')
    ) {
      return t('review_attempt_delivered')
    }
  }
  return t(`review_attempt_${attempt.outcome}`)
}

export function reviewAttemptReason(t: TFunction, attempt: ReviewAttempt) {
  return [
    attempt.reason &&
      t(`audit_reason_${attempt.reason}`, { defaultValue: attempt.reason }),
    attempt.retry_stop &&
      t(`review_stop_${attempt.retry_stop}`, {
        defaultValue: attempt.retry_stop,
      }),
  ]
    .filter(Boolean)
    .join(' · ')
}

export function reviewAttemptDetails(t: TFunction, attempt: ReviewAttempt) {
  if (attempt.preparation_failure) {
    return preparationSummary(t, attempt.preparation_failure)
  }
  return [
    attempt.upstream_status &&
      `${t('Upstream response')} · HTTP ${attempt.upstream_status}`,
    attempt.status && `${t('Stage status')} ${attempt.status}`,
    (attempt.reason || attempt.retry_stop) &&
      `${t('Reason')}: ${reviewAttemptReason(t, attempt)}`,
    attempt.rule,
  ]
    .filter(Boolean)
    .join(' · ')
}

export interface AuditDocument {
  id: string
  category:
    | 'message'
    | 'context'
    | 'parameters'
    | 'definitions'
    | 'answer'
    | 'reasoning'
    | 'tool'
    | 'result'
    | 'data'
    | 'media'
  value: unknown
  name?: string
  ordinal?: number
  invalid?: boolean
  metadata?: Record<string, unknown>
  media?: BodyAuditMediaItem
  outputType?: string
}

export interface AuditCapture {
  body: string
  size?: number
  encoding: 'utf-8' | 'base64'
  contentType?: string
  truncated?: boolean
  incomplete?: boolean
  request?: boolean
  derived?: boolean
}

export function objectValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function attemptSendRules(
  value: unknown
): Record<string, unknown> | undefined {
  const stages = objectValue(value)?.stages
  if (!Array.isArray(stages)) return
  for (const entry of stages) {
    const stage = objectValue(entry)
    if (stage?.stage !== 'precompile') continue
    const details = objectValue(stage.details)
    if (details && Array.isArray(details.rules) && details.rules.length) {
      return details
    }
  }
}

export function displayValue(value: unknown): string {
  if (typeof value === 'string') return value
  return JSON.stringify(value, null, 2) ?? ''
}

// Decode complete JSON containers for reading only, never arbitrary escape
// sequences or scalar strings. Bound work and reject lossy numeric conversions.
export function structuredText(value: unknown): {
  value: unknown
  decoded: boolean
} {
  let candidate = value
  for (let layer = 0; layer < 4; layer++) {
    if (
      typeof candidate !== 'string' ||
      candidate.length > 1024 * 1024 ||
      !/^\s*[[{"]/.test(candidate)
    ) {
      break
    }
    try {
      candidate = JSON.parse(candidate, (_key, item: unknown) => {
        if (
          typeof item === 'number' &&
          (!Number.isFinite(item) ||
            (Number.isInteger(item) && !Number.isSafeInteger(item)))
        ) {
          throw new Error('Lossy JSON number')
        }
        return item
      })
      if (candidate !== null && typeof candidate === 'object') {
        return { value: candidate, decoded: true }
      }
    } catch {
      break
    }
  }
  return { value, decoded: false }
}

// Keep the formatted JSON intact. Only complete value tokens gain a reading
// action; keys, incomplete tokens and large captures stay ordinary code.
export function auditStringSegments(
  text: string,
  limit: number
): { text: string; offset: number; stringValue?: string }[] {
  const visible = text.slice(0, limit)
  if (text.length > 1024 * 1024) return [{ text: visible, offset: 0 }]
  const segments: { text: string; offset: number; stringValue?: string }[] = []
  let cursor = 0
  let search = 0
  while (search < visible.length) {
    const start = text.indexOf('"', search)
    if (start < 0 || start >= visible.length) break
    let end = start + 1
    let complete = false
    while (end < text.length) {
      const character = text[end++]
      if (character === '\\') end++
      else if (character === '"') {
        complete = true
        break
      }
    }
    if (!complete) break
    search = end
    if (/^\s*:/.test(text.slice(end, end + 32))) continue
    const literal = text.slice(start, end)
    try {
      const stringValue: unknown = JSON.parse(literal)
      if (
        typeof stringValue !== 'string' ||
        (!literal.includes('\\') && !structuredText(stringValue).decoded)
      ) {
        continue
      }
      if (start > cursor) {
        segments.push({ text: text.slice(cursor, start), offset: cursor })
      }
      const shownEnd = Math.min(end, visible.length)
      segments.push({
        text: text.slice(start, shownEnd),
        offset: start,
        stringValue,
      })
      cursor = shownEnd
    } catch {
      // An invalid token remains visible verbatim.
    }
  }
  if (cursor < visible.length) {
    segments.push({ text: visible.slice(cursor), offset: cursor })
  }
  return segments
}

export function requestDocuments(value: unknown): AuditDocument[] {
  const root = objectValue(value)
  if (!root) return [{ id: 'data', category: 'data', value }]
  const documents: AuditDocument[] = []
  const parameters: Record<string, unknown> = Object.create(null)
  for (const [field, item] of Object.entries(root)) {
    if (['messages', 'contents', 'input'].includes(field) && item !== null) {
      const messages = Array.isArray(item) ? item : [item]
      if (!messages.length) parameters[field] = item
      messages.forEach((message, index) => {
        const record = objectValue(message)
        let content: unknown = message
        let metadata: Record<string, unknown> | undefined
        if (
          record &&
          (Object.hasOwn(record, 'content') || Object.hasOwn(record, 'parts'))
        ) {
          const contentField = Object.hasOwn(record, 'content')
            ? 'content'
            : 'parts'
          content = record[contentField]
          metadata = Object.fromEntries(
            Object.entries(record).filter(
              ([key]) =>
                key !== contentField &&
                (key !== 'role' || typeof record.role !== 'string')
            )
          )
        }
        documents.push({
          id: `${field}:${index}`,
          category: 'message',
          value: content,
          name: typeof record?.role === 'string' ? record.role : undefined,
          ordinal: index + 1,
          metadata,
        })
      })
    } else if (
      ['system', 'instructions', 'systemInstruction'].includes(field)
    ) {
      documents.push({
        id: field,
        category: 'context',
        value: item,
        name: field,
      })
    } else if (['tools', 'functions'].includes(field)) {
      documents.push({
        id: field,
        category: 'definitions',
        value: item,
        name: field,
      })
    } else {
      parameters[field] = item
    }
  }
  if (Object.keys(parameters).length || !documents.length) {
    documents.push({
      id: 'parameters',
      category: 'parameters',
      value: parameters,
    })
  }
  return documents
}

// An assistant can echo arbitrary user-controlled Markdown. Only fetch the
// image gateway's exact capability URLs, never arbitrary links or HTML.
const previewURL =
  /^https:\/\/codex\.canggo\.com\/v1\/images\/preview\?id=[a-f0-9]{64}$/
const raster = /^data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/]+={0,2}$/

export function imageAnswerParts(answer: string) {
  if (!answer.includes('/images/preview?') && !answer.includes('data:image/')) {
    return
  }
  const parts: Array<{ offset: number; text: string; source?: string }> = []
  let offset = 0
  let count = 0
  for (const match of answer.matchAll(
    /^[ \t]*(?:!\[[^\]\r\n]{0,256}\]\(([^()\s]+)\)|(\S+))[ \t]*$/gm
  )) {
    const source = match[1] ?? match[2]
    if (!previewURL.test(source) && !raster.test(source)) continue
    const before = answer.slice(offset, match.index)
    if (before.trim()) parts.push({ offset, text: before })
    parts.push({ offset: match.index, text: match[0], source })
    offset = match.index + match[0].length
    if (++count === 16) break
  }
  if (!count) return
  const tail = answer.slice(offset)
  if (tail.trim()) parts.push({ offset, text: tail })
  return parts
}

export function responseDocuments(
  result: ParsedBodyAuditResponse
): AuditDocument[] {
  const documents: AuditDocument[] = []
  const outputs = result.outputs?.length
    ? result.outputs
    : [
        {
          index: 0,
          text: result.reasoningOnly ? '' : result.text,
          reasoning: result.reasoning || '',
        },
      ]
  for (const output of outputs) {
    if (output.text) {
      documents.push({
        id: `answer:${output.index}`,
        category: 'answer',
        ordinal: output.index + 1,
        value: output.text,
      })
    }
  }
  for (const tool of result.toolCalls ?? []) {
    let value: unknown = tool.arguments
    let invalid = !tool.valid
    if (tool.valid && !tool.freeText) {
      try {
        value = JSON.parse(tool.arguments)
      } catch {
        invalid = true
      }
    }
    documents.push({
      id: `tool:${tool.key}`,
      category: 'tool',
      name: tool.name,
      ordinal: tool.choiceIndex + 1,
      value,
      invalid,
      metadata: { id: tool.id, choice: tool.choiceIndex + 1 },
    })
  }
  if (result.responseParts?.length) {
    const tools = new Map(
      documents
        .filter((doc) => doc.category === 'tool')
        .map((doc) => [doc.id, doc])
    )
    return result.responseParts.map((part): AuditDocument => {
      const tool = tools.get(`tool:${part.key}`)
      if (tool) {
        return {
          ...tool,
          outputType: part.type,
          metadata: { id: part.callId, type: part.type },
        }
      }
      const doc: AuditDocument = {
        id: part.key,
        outputType: part.type,
        category: part.kind === 'image' ? 'data' : part.kind,
        value: part.value,
        name: part.name,
        metadata: { id: part.callId, type: part.type },
      }
      if (
        part.kind === 'image' &&
        typeof part.value === 'string' &&
        raster.test(part.value)
      ) {
        doc.category = 'media'
        doc.media = { kind: 'image', source: part.value }
      }
      return doc
    })
  }
  for (const output of outputs) {
    if (output.reasoning) {
      documents.push({
        id: `reasoning:${output.index}`,
        category: 'reasoning',
        ordinal: output.index + 1,
        value: output.reasoning,
      })
    }
  }
  result.media.forEach((media, index) =>
    documents.push({
      id: `media:${index}`,
      category: 'media',
      ordinal: index + 1,
      name: media.kind,
      value: media.source,
      media,
    })
  )
  if (
    !documents.length &&
    (result.kind === 'structured' || result.structured !== null)
  ) {
    documents.push({ id: 'data', category: 'data', value: result.structured })
  }
  return documents
}

export function documentTitle(document: AuditDocument, t: TFunction): string {
  const labels = {
    message: t('Message'),
    context: t('Context'),
    parameters: t('Parameters'),
    definitions: t('Tool definitions'),
    answer: t('Answer'),
    reasoning: t('Reasoning'),
    tool: t('Tool call'),
    result: t('Tool result'),
    data: t('Structured content'),
    media: t('Media'),
  }
  if (document.category === 'message') {
    const roles: Record<string, string> = {
      system: t('System'),
      user: t('User'),
      assistant: t('Assistant'),
      developer: t('Developer'),
      tool: t('Tool'),
      model: t('Assistant'),
    }
    const role =
      document.name && Object.hasOwn(roles, document.name)
        ? roles[document.name]
        : document.name
    return `${document.ordinal} · ${role || labels.message}`
  }
  return [labels[document.category], document.name, document.ordinal]
    .filter(Boolean)
    .join(' · ')
}

// Formatting is a view only. Captured bytes never pass through this function
// when copied as raw data; strings are never recursively unescaped.
export function formatCapture(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body), null, 2)
  } catch {
    /* not JSON */
  }
  if (!/^data:/m.test(body)) return body
  return body
    .replaceAll(/\r\n?/g, '\n')
    .split('\n\n')
    .map((block) => {
      const lines = block.split('\n')
      const data = lines.filter((line) => line.startsWith('data:'))
      if (!data.length) return block
      try {
        const formatted = JSON.stringify(
          JSON.parse(
            data.map((line) => line.slice(5).replace(/^ /, '')).join('\n')
          ),
          null,
          2
        )
        return [
          ...lines.filter((line) => !line.startsWith('data:')),
          `data: ${formatted}`,
        ].join('\n')
      } catch {
        return block
      }
    })
    .join('\n\n')
}

export function valueAtPath(root: unknown, path: string[]): unknown {
  return path.reduce<unknown>((value, key) => {
    value = structuredText(value).value
    if (
      value === null ||
      typeof value !== 'object' ||
      !Object.hasOwn(value, key)
    ) {
      return undefined
    }
    return (value as Record<string, unknown>)[key]
  }, root)
}
