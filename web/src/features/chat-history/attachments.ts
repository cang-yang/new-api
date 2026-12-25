export type Attachment = { file: string; body?: string; originalText?: string }

export function basename(path: string) {
  return path.split(/[?#]/, 1)[0].split(/[\\/]/).at(-1)?.trim() ?? ''
}

function filename(attributes: string) {
  const names = new Map<string, string>()
  for (const m of attributes.matchAll(
    /(?:^|\s)(filename|file_name|name|title|path|file_path|url)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))/gi
  )) {
    names.set(m[1].toLowerCase(), basename(m[2] ?? m[3] ?? m[4]))
  }
  return (
    names.get('filename') ||
    names.get('file_name') ||
    names.get('name') ||
    names.get('title') ||
    names.get('path') ||
    names.get('file_path') ||
    names.get('url')
  )
}

// Only treat explicitly named blocks as files. An inner Markdown fence can
// be part of the document, so the paired file tag takes precedence.
const opening =
  /^[ \t]*(?:(`{3,}|~{3,})[ \t]*(?:\w+[ \t]*)?(?:\r?\n[ \t]*)?)?<(file|file_content|file-content|attachment|document)\b([^>\r\n]{1,2048})>/gim
const namedFence = /^[ \t]*(`{3,}|~{3,})[ \t]*([^\r\n`~]{1,512})\r?\n/gm

function fenceName(info: string) {
  return (
    filename(info) ||
    (/^[^\s<>]+\.[a-z0-9]{1,12}$/i.test(info.trim()) ? basename(info) : '')
  )
}

type Block = Attachment & { start: number; end: number }

export function blocks(text: string): Block[] {
  const found: Block[] = []
  const missing = new Set<string>()
  let end = 0
  for (const m of text.matchAll(opening)) {
    if (m.index < end || m[3].endsWith('/')) continue
    const file = filename(m[3])
    const tag = m[2].toLowerCase()
    if (!file) continue
    const from = m.index + m[0].length
    const close = new RegExp(`</${tag}\\s*>`, 'ig')
    close.lastIndex = from
    const match = missing.has(tag) ? null : close.exec(text)
    if (!match) {
      missing.add(tag)
      // Some clients use a file header inside a fence without an XML end tag.
      // Require an explicit closing fence; don't consume the rest of a request.
      if (m[1] && !missing.has('fence')) {
        const fence = /^[ \t]*(`{3,}|~{3,})[ \t]*\r?$/gm
        fence.lastIndex = from
        const stop = fence.exec(text)
        if (!stop) missing.add('fence')
        if (stop?.[1] === m[1]) {
          end = fence.lastIndex
          found.push({
            file,
            body: text.slice(from, stop.index).replaceAll(/^\r?\n|\r?\n$/g, ''),
            start: m.index,
            end,
          })
        }
      }
      continue
    }
    end = close.lastIndex
    if (m[1]) {
      const fence =
        /^[ \t]*(?:\r?\n[ \t]*)?(`{3,}|~{3,})[ \t]*(?=\r?\n|$)/.exec(
          text.slice(end, end + 512)
        )
      if (fence?.[1] === m[1]) end += fence[0].length
    }
    const body = text.slice(from, match.index).replaceAll(/^\r?\n|\r?\n$/g, '')
    found.push({ file, body, start: m.index, end })
  }
  if (!text.includes('```') && !text.includes('~~~')) return found
  let index = 0
  end = 0
  const fences: Block[] = []
  for (const m of text.matchAll(namedFence)) {
    if (m.index < end) continue
    while (found[index] && found[index].end <= m.index) index++
    if (found[index]?.start <= m.index) continue
    const file = fenceName(m[2])
    if (!file) continue
    const from = m.index + m[0].length
    const close = /^[ \t]*(`{3,}|~{3,})[ \t]*\r?$/gm
    close.lastIndex = from
    const match = close.exec(text)
    if (!match) break
    if (match[1] !== m[1] || match.index > found[index]?.start) continue
    // A closing fence immediately before another file belongs to this one.
    if (match.index === found[index]?.start)
      found[index].start = close.lastIndex
    end = close.lastIndex
    fences.push({
      file,
      body: text.slice(from, match.index).replace(/\r?\n$/, ''),
      start: m.index,
      end,
    })
  }
  return fences.length
    ? [...found, ...fences].sort((a, b) => a.start - b.start)
    : found
}

export function displaySummary(text: string) {
  const files = blocks(text)
  if (!files.length) {
    // Conversation list previews can end before the closing tag.
    const tag = text.matchAll(opening).next().value
    if (tag?.index === 0) return filename(tag[3]) || text
    const fence = text.matchAll(namedFence).next().value
    return (fence?.index === 0 && fenceName(fence[2])) || text
  }
  let start = 0
  for (const file of files) {
    const outside = text.slice(start, file.start).trim()
    if (outside) return outside
    start = file.end
  }
  return text.slice(start).trim() || files[0].file
}

// Bound the amount handed to the Markdown renderer. Keep page boundaries
// lossless even for enormous lines without spaces or a final newline.
export function pages(text: string) {
  const offsets = [0]
  let start = 0
  const limit = 24_000
  while (start + limit < text.length) {
    let end = start + limit
    const tail = text.slice(end - 6000, end)
    const paragraph = tail.lastIndexOf('\n\n')
    const line = tail.lastIndexOf('\n')
    if (paragraph >= 0) end += paragraph + 2 - tail.length
    else if (line >= 0) end += line + 1 - tail.length
    else if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--
    offsets.push(end)
    start = end
  }
  return offsets
}
