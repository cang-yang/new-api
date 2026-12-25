export type MessagePart = string | { source: string; host?: string }
export type Obj = Record<string, unknown>
export const obj = (v: unknown): Obj =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {}
export const str = (v: unknown) => (typeof v === 'string' ? v : '')
export const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

export function hasImages(parts?: MessagePart[]): boolean {
  return parts?.some((part) => typeof part !== 'string') ?? false
}

// Only pass recognized raster bytes to the browser. A declared MIME type
// alone is untrusted; links need a separate, explicit action in the reader.
function image(source: string, mime = ''): Exclude<MessagePart, string> {
  const unavailable = { source: '' }
  if (/^https?:\/\//i.test(source)) {
    try {
      const url = new URL(source)
      if (url.username || url.password || /\.svgz?$/i.test(url.pathname)) {
        return unavailable
      }
      return { source: url.href, host: url.host }
    } catch {
      return unavailable
    }
  }
  const data = /^data:([^;,]+);base64,/i.exec(source)
  const bytes = source.slice(data?.[0].length ?? 0)
  if (
    !/^[a-zA-Z0-9+/]+={0,2}$/.test(bytes) ||
    bytes.length % 4 === 1 ||
    (bytes.endsWith('=') && bytes.length % 4 !== 0)
  ) {
    return unavailable
  }
  let format = ''
  const header = atob(bytes.slice(0, 16))
  if (header.startsWith('\x89PNG\r\n\x1a\n')) format = 'png'
  else if (header.startsWith('\xff\xd8\xff')) format = 'jpeg'
  else if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) {
    format = 'gif'
  } else if (header.startsWith('RIFF') && header.slice(8) === 'WEBP') {
    format = 'webp'
  }
  const declared = (data?.[1] || mime)
    .toLowerCase()
    .replace(/^image\//, '')
    .replace(/^jpg$/, 'jpeg')
  if (!format || (declared && declared !== format)) return unavailable
  return { source: `data:image/${format};base64,${bytes}` }
}

export function imagePart(item: unknown, format = ''): MessagePart {
  const p = obj(item)
  const data = obj(
    p.source ?? p.inlineData ?? p.inline_data ?? p.fileData ?? p.file_data
  )
  const source =
    str(item) ||
    str(p.image_url) ||
    str(obj(p.image_url).url) ||
    str(p.url) ||
    str(data.url) ||
    str(data.fileUri ?? data.file_uri) ||
    str(data.data) ||
    str(p.b64_json) ||
    str(p.result) ||
    str(p.data)
  return image(
    source,
    str(
      data.media_type ?? data.mimeType ?? data.mime_type ?? p.output_format
    ) || format
  )
}

export function content(value: unknown, depth = 0): MessagePart[] {
  if (typeof value === 'string') return value ? [value] : []
  if (depth > 12) return []
  return list(value)
    .flatMap<MessagePart>((item) => {
      if (typeof item === 'string') return item
      const p = obj(item)
      if (
        p.thought === true ||
        ['thinking', 'redacted_thinking', 'reasoning'].includes(str(p.type))
      ) {
        return []
      }
      if (p.functionCall || p.functionResponse) {
        return JSON.stringify(p.functionCall ?? p.functionResponse)
      }
      if (p.type === 'tool_result') return content(p.content, depth + 1)
      if (p.type === 'tool_use') {
        return JSON.stringify({ name: p.name, input: p.input })
      }
      if (typeof p.text === 'string') return p.text
      if (typeof p.refusal === 'string') return p.refusal
      const data = obj(
        p.inlineData ?? p.inline_data ?? p.fileData ?? p.file_data
      )
      if (
        p.image_url ||
        str(data.mimeType ?? data.mime_type).startsWith('image/') ||
        [
          'image',
          'image_url',
          'input_image',
          'output_image',
          'image_generation_call',
        ].includes(str(p.type))
      ) {
        return imagePart(item)
      }
      return `[${str(p.type) || 'attachment'}]`
    })
    .filter(Boolean)
}

// Parse after joining deltas: a data URI or Markdown image may span events.
function inlineImages(text: string): MessagePart[] {
  const parts: MessagePart[] = []
  let start = 0
  for (const m of text.matchAll(
    /!\[[^\]\r\n]{0,256}\]\(([^)\s]+)\)|data:image\/[\w+.-]+;base64,[a-z0-9+/]+={0,2}|^https:\/\/[^\s]+\/images\/preview\?[^\s]+$/gim
  )) {
    const before = text.slice(start, m.index)
    if (before.trim()) parts.push(before)
    parts.push(image(m[1] ?? m[0]))
    start = m.index + m[0].length
  }
  const tail = text.slice(start)
  if (!parts.length || tail.trim()) parts.push(tail)
  return parts
}

export function project(parts: MessagePart[]): {
  text: string
  parts?: MessagePart[]
} {
  const expanded = parts.flatMap((part) =>
    typeof part === 'string' ? inlineImages(part) : [part]
  )
  return {
    text: expanded.filter((p) => typeof p === 'string').join('\n'),
    parts: hasImages(expanded) ? expanded : undefined,
  }
}
