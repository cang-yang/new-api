import { reservedPanelIds, type Editor } from './preset-controls'
import { panelBindings, type PanelText } from './preset-panel'
import { enabledHelpers } from './preset-script-preparation'
import { editPresetConfigEntry, parsePresetEditor } from './sillytavern-editor'

type Span = { start: number; end: number; value: string; raw: string }
export type TextControl = PanelText & {
  key: string
  entryName: string
  enabled: boolean
  value?: string
  span?: Span
}
export type LocatedTextControl = TextControl & { span: Span }

// Apply offsets from the incoming template once, then re-read every anchor.
// A value copied from an older template can collide with a new delimiter.
export function mergeTextValues(
  text: string,
  slots: LocatedTextControl[],
  values: ReadonlyMap<string, string>
) {
  let cursor = 0
  let content = ''
  const starts: number[] = []
  for (const { key, span } of slots) {
    content += text.slice(cursor, span.start)
    starts.push(content.length)
    content += values.get(key) ?? span.raw
    cursor = span.end
  }
  content += text.slice(cursor)
  for (const [index, field] of slots.entries()) {
    const after = locate(content, field)
    if (
      !after ||
      after.start !== starts[index] ||
      after.raw !== (values.get(field.key) ?? field.span.raw)
    ) {
      return
    }
  }
  return content
}

// Parse balanced top-level macros, not setvar examples nested in comments.
function macroSpan(text: string, variable: string) {
  const prefix = `{{setvar::${variable}::`
  let depth = 0
  let start = -1
  let result: Span | undefined
  for (let i = 0; i < text.length - 1; i++) {
    if (text.startsWith('{{', i)) {
      if (depth === 0 && text.startsWith(prefix, i)) {
        if (
          result ||
          text.lastIndexOf('<!--', i) > text.lastIndexOf('-->', i)
        ) {
          return
        }
        start = i + prefix.length
      }
      depth++
      i++
    } else if (text.startsWith('}}', i)) {
      if (--depth < 0) return
      if (!depth && start !== -1) {
        const raw = text.slice(start, i)
        result = { start, end: i, raw, value: raw }
        start = -1
      }
      i++
    }
  }
  if (depth === 0) return result
}

function outsideMacro(text: string, offset: number) {
  let depth = 0
  for (let i = 0; i < offset; i++) {
    if (text.startsWith('{{', i)) {
      depth++
      i++
    } else if (text.startsWith('}}', i)) {
      if (--depth < 0) return false
      i++
    }
  }
  return (
    depth === 0 &&
    text.lastIndexOf('<!--', offset) <= text.lastIndexOf('-->', offset)
  )
}

function locate(text: string, field: PanelText): Span | undefined {
  const target = field.target
  if (target.kind === 'macro') return macroSpan(text, field.variable)
  if (target.kind === 'panelMacro') {
    const span = macroSpan(text, field.variable)
    if (!span || span.raw.includes('{{') || span.raw.includes('}}')) return
    const leading = /^\r?\n/.exec(span.raw)?.[0] ?? ''
    const trailing = /\r?\n[ \t]*$/.exec(span.raw)?.[0]
    if (!trailing || leading.length + trailing.length > span.raw.length) return
    const start = span.start + leading.length
    const end = span.end - trailing.length
    const raw = text.slice(start, end)
    return { start, end, raw, value: raw.replaceAll('\r\n', '\n') }
  }
  if (target.kind === 'append') {
    const { before, marker, linePrefix } = target
    const end = text.indexOf(before)
    const opening = before.replace('</', '<')
    const begin = text.indexOf(opening)
    if (
      begin < 0 ||
      begin !== text.lastIndexOf(opening) ||
      begin >= end ||
      end < 0 ||
      end !== text.lastIndexOf(before) ||
      !outsideMacro(text, end)
    ) {
      return
    }
    const start = text.indexOf(marker)
    if (start === -1) return { start: end, end, raw: '', value: '' }
    if (
      start < begin + opening.length ||
      start > end ||
      start !== text.lastIndexOf(marker) ||
      !outsideMacro(text, start)
    ) {
      return
    }
    const raw = text.slice(start, end)
    const lines = raw.slice(marker.length).split(/\r?\n/)
    if (
      lines.shift() !== '' ||
      lines.pop() !== '' ||
      !lines.every((l) => l.startsWith(linePrefix))
    ) {
      return
    }
    return {
      start,
      end,
      raw,
      value: lines.map((l) => l.slice(linePrefix.length)).join('\n'),
    }
  }
  const anchor = text.indexOf(target.prefix)
  if (
    anchor < 0 ||
    anchor !== text.lastIndexOf(target.prefix) ||
    !outsideMacro(text, anchor)
  ) {
    return
  }
  let start = anchor + target.prefix.length
  let raw: string | undefined
  if (target.kind === 'line') {
    raw = /^[^\r\n{]*/.exec(text.slice(start))?.[0]
    if (raw && /[}<>]/.test(raw)) return
    const boundary = start + (raw?.length ?? 0)
    if (
      text[boundary] === '{' &&
      (!text.startsWith('{{', boundary) || !outsideMacro(text, text.length))
    ) {
      return
    }
  } else {
    const parts = /^(\s*)(\d+)\s*/.exec(text.slice(start))
    if (!parts || !text.startsWith(target.suffix, start + parts[0].length)) {
      return
    }
    start += parts[1].length
    raw = parts[2]
  }
  if (raw !== undefined) {
    return { start, end: start + raw.length, raw, value: raw }
  }
}

export function textControls(editor: Editor): TextControl[] {
  const reserved = reservedPanelIds(editor)
  const entries = new Map(editor.entries.map((e) => [e.identifier, e]))
  const fields = enabledHelpers(editor.config).flatMap(
    (s) => panelBindings(s).texts
  )
  const found: TextControl[] = []
  const unique = new Set<string>()
  const conflicts = new Set<string>()
  for (const declaration of fields) {
    let field = declaration
    const entry = entries.get(field.id)
    if (!entry || reserved.has(field.id) || typeof entry.content !== 'string') {
      continue
    }
    if (field.target.kind === 'panelMacro' && !field.variable) {
      const match = /\{\{setvar::([\p{L}\p{N}_.-]{1,240})::/u.exec(
        entry.content
      )
      if (
        !match ||
        entry.content.indexOf('{{setvar::') !==
          entry.content.lastIndexOf('{{setvar::')
      ) {
        continue
      }
      field = { ...field, variable: match[1] }
    }
    const key = JSON.stringify([field.id, field.variable])
    if (unique.has(key)) conflicts.add(key)
    unique.add(key)
    const span = locate(entry.content, field)
    found.push({
      ...field,
      key,
      entryName: entry.name,
      enabled: entry.enabled,
      value: span?.value,
      span,
    })
    if (found.length > 128) return []
  }
  return found
    .map((f) => {
      const overlap = found.some(
        (other) =>
          other !== f &&
          other.id === f.id &&
          other.span &&
          f.span &&
          f.span.start <= other.span.end &&
          other.span.start <= f.span.end
      )
      if (overlap || conflicts.has(f.key)) {
        return { ...f, span: undefined, value: undefined }
      }
      return f
    })
    .filter((f, i) => found.findIndex((item) => item.key === f.key) === i)
}

// The editor hides one list prefix per row. Preserve matched rows byte for
// byte, including their own newline, even if the user moves them. Only new
// rows use the paste convention (trim and accept an optional list prefix).
function appendReplacement(
  target: Extract<PanelText['target'], { kind: 'append' }>,
  previous: string,
  value: string,
  text: string
) {
  if (!value) return ''
  const { marker, linePrefix } = target
  const block = previous.slice(marker.length)
  const newline =
    /^\r?\n/.exec(block)?.[0] ?? (text.includes('\r\n') ? '\r\n' : '\n')
  const rows = block.slice(newline.length).match(/[^\n]*\n/g) ?? []
  const input = value.split(/\r?\n/)
  const keys = rows.map((raw) =>
    raw.slice(linePrefix.length, raw.endsWith('\r\n') ? -2 : -1)
  )
  // Anchor both ends before matching moved lines. Removing a duplicate at
  // the top must not steal the untouched last line's original line ending.
  const limit = Math.min(rows.length, input.length)
  let first = 0
  while (first < limit && input[first] === keys[first]) first++
  let tail = 0
  while (first + tail < limit && input.at(-1 - tail) === keys.at(-1 - tail)) {
    tail++
  }
  const existing = new Map<string, string[]>()
  // Consume equal rows in file order without a quadratic shift on duplicates.
  for (let i = rows.length - tail - 1; i >= first; i--) {
    const key = keys[i]
    const matches = existing.get(key) ?? []
    matches.push(rows[i])
    existing.set(key, matches)
  }
  const output = rows.slice(0, first)
  for (let i = first; i < input.length - tail; i++) {
    const row = input[i]
    const saved = existing.get(row)?.pop()
    if (saved !== undefined) {
      output.push(saved)
      continue
    }
    const line = row.trim()
    if (!line) continue
    output.push(
      (line.startsWith(linePrefix) ? line : linePrefix + line) + newline
    )
  }
  if (!output.length && !tail) return ''
  return (
    marker + newline + output.join('') + rows.slice(rows.length - tail).join('')
  )
}

// Use the same boundary check for the writer and the editor's selection.
// Offsets are UTF-16 positions, like textarea.selectionStart.
export function findListIssue(
  target: Extract<PanelText['target'], { kind: 'append' }>,
  value: string
) {
  const opening = target.before.replace('</', '<')
  const start = value.search(/[{}]/)
  let offset = start < 0 ? value.length : start
  let length = 1
  let tag = false
  for (const delimiter of [opening, target.before, target.marker]) {
    const index = value.indexOf(delimiter)
    if (index !== -1 && index <= offset) {
      offset = index
      length = delimiter.length
      tag = true
    }
  }
  if (offset === value.length) return
  return {
    offset,
    length,
    tag,
    line: value.slice(0, offset).split('\n').length,
  }
}

function replacement(field: TextControl, value: string, text: string) {
  const target = field.target
  if (target.kind === 'integer') {
    return /^\d+$/.test(value.trim()) && Number(value) > 0
      ? value.trim()
      : undefined
  }
  if (target.kind === 'line') {
    return value.trim() && !/[{}<>\r\n]/.test(value) ? value : undefined
  }
  if (target.kind === 'macro') return value
  if (target.kind === 'panelMacro') {
    if (value.includes('{{') || value.includes('}}')) return
    return value.replaceAll(/\r?\n/g, text.includes('\r\n') ? '\r\n' : '\n')
  }
  if (findListIssue(target, value)) return
  return appendReplacement(target, field.span?.raw ?? '', value, text)
}

function write(
  config: Editor['config'],
  expected: TextControl,
  value: string,
  original?: TextControl
) {
  const editor = parsePresetEditor(config)
  if (!editor || !expected.span) return
  const fields = textControls(editor).filter((f) => f.id === expected.id)
  const current = fields.find((f) => f.key === expected.key)
  const entry = editor.entries.find((e) => e.identifier === expected.id)
  if (
    !entry ||
    !current?.span ||
    current.span.raw !== expected.span.raw ||
    JSON.stringify(current.target) !== JSON.stringify(expected.target)
  ) {
    return
  }
  const { start, end, raw } = current.span
  const insert = original
    ? original.span?.raw
    : replacement(current, value, entry.content)
  if (insert === undefined) return
  if (insert === raw) return config
  const content =
    entry.content.slice(0, start) + insert + entry.content.slice(end)
  const next = editPresetConfigEntry(config, current.id, { content })
  const updated = parsePresetEditor(next)
  if (!updated) return
  const after = textControls(updated).filter((f) => f.id === expected.id)
  // A value cannot close its parent, introduce another anchor, or change
  // what any sibling control addresses. Undo splices only its own span.
  for (const field of fields) {
    const check = after.find((f) => f.key === field.key)
    if (
      !check ||
      check.span?.raw !== (field.key === current.key ? insert : field.span?.raw)
    ) {
      return
    }
  }
  return next
}

export function changeTextControl(
  config: Editor['config'],
  field: TextControl,
  value: string
) {
  return write(config, field, value)
}

export function restoreTextControl(
  config: Editor['config'],
  expected: TextControl,
  original: TextControl
) {
  if (
    original.key !== expected.key ||
    JSON.stringify(original.target) !== JSON.stringify(expected.target)
  ) {
    return
  }
  return write(config, expected, '', original)
}
