import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it } from 'vitest'

import { blocks, pages, displaySummary } from '../attachments'
import { chatLabel } from '../labels'
import { MessageParts } from '../media'
import { HistoryReader } from '../reader'
import { transcript } from '../transcript'

afterEach(cleanup)

it('recognizes multiple file formats without swallowing a trailing question or an unfinished tag', () => {
  const input = [
    '```',
    '<file path="C:\\dir\\book.md">',
    '# Book',
    '```',
    '```markdown title="notes.md"',
    'text',
    '```',
    '<attachment filename="other.txt">notes</attachment>',
    'What changed?',
  ].join('\r\n')
  expect(blocks(input).map((b) => [b.file, b.body])).toEqual([
    ['book.md', '# Book'],
    ['notes.md', 'text'],
    ['other.txt', 'notes'],
  ])
  expect(displaySummary(input)).toBe('What changed?')
  expect(displaySummary(input.slice(0, 45))).toBe('book.md')
  expect(blocks('<file name="example.md">\nThis is not closed')).toEqual([])
})

it('paginates long single lines without losing Unicode and opens the matching page', async () => {
  const body = `${'a'.repeat(23999)}🚀${'b'.repeat(1000)}needle`
  expect(pages(body)).toEqual([0, 23999])
  render(
    <MessageParts
      text={`<file name="long.md">${body}</file>`}
      query='needle'
      formatted
    />
  )
  await userEvent.click(screen.getByRole('button', { name: /long.md/ }))
  const dialog = await screen.findByRole('dialog')
  expect(within(dialog).getByText('needle', { selector: 'mark' })).toBeVisible()
  const second = dialog.querySelector('pre')?.textContent
  await userEvent.click(
    within(dialog).getByRole('button', { name: 'Previous page' })
  )
  expect([dialog.querySelector('pre')?.textContent, second].join('')).toBe(body)
})

it('keeps wrapped Markdown out of chat, preserves surrounding text and opens a safe preview', async () => {
  const body =
    '# Notes\n\n**Important**\n\n![secret](https://invalid.example/private)\n\n```js\nx()\n```'
  const file = [
    '```',
    '<file name="Notes.md" path="/private/uuid.md">',
    body,
    '</file>',
    '```',
  ].join('\n')
  const input = `${file}\nRead this`
  const turn = capture({ input }, {})
  const message = turn.messages[0]
  render(<MessageParts {...message} query='' formatted />)
  expect(screen.queryByText('Important')).not.toBeInTheDocument()
  expect(screen.getByText('Read this')).toBeVisible()
  expect(message.text).toBe(input)
  expect(chatLabel(turn, 'Image')).toBe('Read this')
  expect(chatLabel(capture({ input: file }, {}), 'Image')).toBe('Notes.md')
  await userEvent.click(screen.getByRole('button', { name: /Notes.md/ }))
  const modal = within(await screen.findByRole('dialog'))
  expect(modal.getByText('Important', { selector: 'strong' })).toBeVisible()
  expect(document.querySelector('img')).toBeNull()
  await userEvent.click(modal.getByRole('button', { name: 'Original text' }))
  expect(modal.getByText(/\*\*Important\*\*/)).toBeVisible()
  await userEvent.keyboard('{Escape}')
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it('shows assistant text files without fetching remote references or rendering binary bytes', async () => {
  const turn = capture(
    {},
    {
      output: [
        {
          type: 'message',
          content: [
            {
              type: 'output_file',
              filename: 'out.md',
              file_data: 'data:text/markdown;base64,IyBIZWxsbw==',
            },
            {
              type: 'file',
              file: {
                filename: 'binary.pdf',
                file_data: 'data:application/pdf;base64,JVBERg==',
              },
            },
            {
              type: 'input_file',
              filename: 'remote.txt',
              file_url: 'https://invalid.example/key',
            },
          ],
        },
      ],
    }
  )
  render(
    <MessageParts
      text={turn.answer}
      parts={turn.answerParts}
      query=''
      formatted
    />
  )
  expect(screen.getByText('binary.pdf')).toBeVisible()
  expect(screen.getByText('remote.txt')).toBeVisible()
  expect(document.body.textContent).not.toMatch(/JVBERg|invalid.example|Hello/)
  await userEvent.click(screen.getByRole('button', { name: /out.md/ }))
  expect(await screen.findByRole('heading', { name: 'Hello' })).toBeVisible()
})

it('bounds tall unmarked messages but leaves normal code examples in the timeline', async () => {
  render(
    <>
      <MessageParts
        text={`${'line\n'.repeat(500)}last line`}
        query=''
        formatted
      />
      <MessageParts text={'```js\nconst value = 1\n```'} query='' formatted />
    </>
  )
  expect(screen.queryByText(/last line/)).not.toBeInTheDocument()
  expect(document.querySelector('code')?.textContent).toContain('const value')
  await userEvent.click(screen.getByRole('button', { name: /Message/ }))
  expect((await screen.findByRole('dialog')).textContent).toContain('last line')
})

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNI+Q8AAcoBZBs5rIYAAAAASUVORK5CYII='
const source = `data:image/png;base64,${png}`
const image = { type: 'image_url', image_url: { url: source } }
const claude = {
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: png },
}
const gemini = { inlineData: { mimeType: 'image/png', data: png } }
const generated = { type: 'image_generation_call', result: png }

it('renders image-only user and assistant bubbles without missing capture or copy controls', () => {
  const turn = capture(
    { messages: [{ role: 'user', content: [image] }] },
    { choices: [{ message: { content: '', images: [image] } }] }
  )
  render(
    <QueryClientProvider client={new QueryClient()}>
      <HistoryReader
        turns={[turn]}
        parents={new Map()}
        active={turn.id}
        query=''
        onPick={() => {}}
        onDetails={() => {}}
      />
    </QueryClientProvider>
  )
  for (const name of ['You', 'Client response']) {
    const bubble = screen.getByRole('group', { name })
    expect(within(bubble).getByRole('img')).toHaveAttribute('src', source)
  }
  expect(
    screen.queryByText('Capture incomplete or unavailable')
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('button', { name: 'Copy to clipboard' })
  ).not.toBeInTheDocument()
})

function capture(input: unknown, output: unknown) {
  return transcript({
    scope: 1,
    time: 1,
    model: 'test',
    id: 'a',
    complete: true,
    input_complete: true,
    failed: false,
    continued: true,
    linked_by: 'context',
    input: JSON.stringify(input),
    output: Array.isArray(output)
      ? output
          .map(
            (frame) =>
              `data: ${frame === '[DONE]' ? frame : JSON.stringify(frame)}\n\n`
          )
          .join('')
      : JSON.stringify(output),
  })
}

it('keeps Chat images between text blocks on both sides and excludes them from copied text', () => {
  const content = [
    { type: 'text', text: 'first' },
    image,
    { type: 'text', text: 'last' },
  ]
  const turn = capture(
    { messages: [{ role: 'user', content }] },
    { choices: [{ message: { content } }] }
  )
  expect(turn.messages[0].parts).toEqual(['first', { source }, 'last'])
  expect(turn.answerParts).toEqual(turn.messages[0].parts)
  expect(turn.answer).toBe('first\nlast')
  expect(turn).toMatchObject({ continued: true, linked_by: 'context' })
})

it.each([
  [
    {
      input: [
        { role: 'user', content: [{ type: 'input_image', image_url: source }] },
      ],
    },
    { output: [generated] },
  ],
  [{ messages: [{ role: 'user', content: [claude] }] }, { content: [claude] }],
  [
    { contents: [{ role: 'user', parts: [gemini] }] },
    { candidates: [{ content: { parts: [gemini] } }] },
  ],
  [{ image: source }, { data: [{ b64_json: png }] }],
])(
  'retains image-only input and output without text placeholders #%#',
  (input, output) => {
    const turn = capture(input, output)
    expect(turn.messages[0]).toMatchObject({
      role: 'user',
      text: '',
      parts: [{ source }],
    })
    expect(turn.answerParts).toEqual([{ source }])
    expect(turn.answer).toBe('')
    expect(turn.proof).toBe(false)
  }
)

it.each(
  [
    [
      { choices: [{ delta: { content: 'first' } }] },
      { choices: [{ delta: { images: [image] } }] },
      { choices: [{ delta: { content: 'last' }, finish_reason: 'stop' }] },
      '[DONE]',
    ],
    [
      { type: 'content_block_delta', delta: { text: 'first' } },
      { type: 'content_block_start', content_block: claude },
      { type: 'content_block_delta', delta: { text: 'last' } },
      { type: 'message_stop' },
    ],
    [
      {
        candidates: [
          {
            content: {
              parts: [{ text: 'first' }, { ...gemini, thought: true }, gemini],
            },
          },
        ],
      },
      {
        candidates: [
          { finishReason: 'STOP', content: { parts: [{ text: 'last' }] } },
        ],
      },
    ],
    [
      { type: 'response.output_text.delta', delta: 'first', output_index: 0 },
      { type: 'response.output_item.done', output_index: 1, item: generated },
      { type: 'response.output_text.delta', delta: 'last', output_index: 2 },
      { type: 'response.completed', response: { output: [] } },
    ],
  ].map((events) => ({ events }))
)('keeps images and text in stream order #%#', ({ events }) => {
  const turn = capture(
    { messages: [{ role: 'user', content: 'paint' }] },
    events
  )
  expect(turn.answerParts).toEqual(['first', { source }, 'last'])
  expect(turn.proof).toBe(false)
  expect(turn.complete).toBe(true)
})

it('retains the image prompt and final output without duplicating partial images', () => {
  const turn = capture({ prompt: 'paint' }, [
    { type: 'image_generation.partial_image', b64_json: png },
    { type: 'image_generation.completed', b64_json: png },
  ])
  expect(turn.messages[0]).toMatchObject({ role: 'user', text: 'paint' })
  expect(turn.answerParts).toEqual([{ source }])
  expect(turn.complete).toBe(true)
})

it('keeps repeated final images in separate Responses slots without repeating the streamed snapshot', () => {
  const turn = capture({}, [
    { type: 'response.output_item.done', output_index: 0, item: generated },
    {
      type: 'response.completed',
      response: { output: [generated, generated] },
    },
  ])
  expect(turn.answerParts).toEqual([{ source }, { source }])
})

it('recognizes a WebP response with no MIME hint and blocks mismatched declarations', () => {
  const webp = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA'
  const reply = { output: [{ type: 'image_generation_call', result: webp }] }
  expect(
    capture({}, [{ type: 'response.completed', response: reply }]).answerParts
  ).toEqual(capture({}, reply).answerParts)
  const turn = capture(
    {},
    { data: [{ b64_json: webp }, { b64_json: webp, output_format: 'png' }] }
  )
  expect(turn.answerParts).toEqual([
    { source: `data:image/webp;base64,${webp}` },
    { source: '' },
  ])
})
it('distinguishes partial output from a successful reply', () => {
  expect(
    capture({}, { status: 'incomplete', output_text: 'partial' })
  ).toMatchObject({ complete: false, failed: true, answer: 'partial' })
  expect(capture({}, { status: 'failed', error: null })).toMatchObject({
    complete: false,
    failed: true,
  })
})

it('handles image-only SSE errors with the message and no successful completion', () => {
  const turn = capture({}, [
    { type: 'error', message: 'cannot render image' },
    '[DONE]',
  ])
  expect(turn).toMatchObject({
    answer: 'cannot render image',
    failed: true,
    complete: false,
  })
})

it('keeps text immediately following an inline image', () => {
  const turn = capture(
    { input: `${source}。原图` },
    { output_text: `${source}，修改后` }
  )
  expect(turn.messages[0].parts).toEqual([{ source }, '。原图'])
  expect(turn.answerParts).toEqual([{ source }, '，修改后'])
})

it('keeps the delivered image and error on interruption', () => {
  const turn = capture({}, [
    { choices: [{ delta: { content: [image] } }] },
    { error: { message: 'interrupted' } },
    '[DONE]',
  ])
  expect(turn.answerParts).toEqual([{ source }, 'interrupted'])
  expect(turn.failed).toBe(true)
  expect(turn.complete).toBe(false)
})

it('highlights prose around split Markdown images and lets the keyboard open the full image', async () => {
  const user = userEvent.setup()
  const turn = capture({}, [
    { choices: [{ delta: { content: 'first ![drawing](' } }] },
    { choices: [{ delta: { content: `${source}) last` } }] },
    '[DONE]',
  ])
  render(
    <MessageParts text={turn.answer} parts={turn.answerParts} query='first' />
  )
  expect(screen.getByText('first').tagName).toBe('MARK')
  expect(screen.getByText('last')).toBeVisible()
  expect(turn.answer).not.toContain(png)
  const img = screen.getByRole('img')
  expect(img).toHaveAttribute('src', source)
  fireEvent.load(img)
  await user.tab()
  await user.keyboard('{Enter}')
  expect(
    await screen.findByRole('dialog', { name: 'Original image' })
  ).toBeVisible()
})

it('requires consent per URL and never offers an unsafe image as a link or preview', async () => {
  const user = userEvent.setup()
  const renderImages = (host: string) => {
    const turn = capture(
      {},
      {
        data: [
          { url: `https://${host}/file?token=secret` },
          { url: 'javascript:alert(1)' },
          { url: 'data:image/svg+xml;base64,PHN2Zy8+' },
          { url: 'data:image/png;base64,PHN2Zy8+' },
        ],
      }
    )
    return <MessageParts text={turn.answer} parts={turn.answerParts} query='' />
  }
  const view = render(renderImages('images.example'))
  expect(screen.queryByRole('img')).not.toBeInTheDocument()
  expect(screen.queryByRole('link')).not.toBeInTheDocument()
  expect(screen.getAllByText('Image not available')).toHaveLength(3)
  expect(view.container.textContent).not.toContain('secret')
  await user.click(
    screen.getByRole('button', { name: /Load external image.*images.example/ })
  )
  expect(screen.getByRole('img')).toHaveAttribute(
    'referrerpolicy',
    'no-referrer'
  )
  view.rerender(renderImages('other.example'))
  expect(screen.queryByRole('img')).not.toBeInTheDocument()
})
