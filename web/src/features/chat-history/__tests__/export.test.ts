import { afterEach, expect, it, vi } from 'vitest'

import * as api from '../api'
import { chatFile } from '../export'
import { readingPath } from '../rounds'
import { transcript } from '../transcript'

afterEach(() => {
  vi.restoreAllMocks()
})

function capture(id: string, answer: string) {
  return {
    id,
    model: 'demo',
    time: 100,
    failed: false,
    scope: 1,
    input_complete: true,
    complete: true,
    input: JSON.stringify({
      messages: [
        { role: 'system', content: 'hidden instructions' },
        { role: 'assistant', content: 'prior context' },
        { role: 'user', content: id },
      ],
    }),
    output: JSON.stringify({ choices: [{ message: { content: answer } }] }),
  }
}
const labels = {
  user: 'User',
  assistant: 'Assistant',
  tool: 'Tool',
  image: 'Image',
  failed: 'Request failed',
  incomplete: 'Incomplete',
}

it('downloads only the active continuation, filling clipped text without repeating client history', async () => {
  const turns = ['root', 'left', 'right'].map((id) =>
    transcript(capture(id, `${id} answer`))
  )
  turns[1].answerExcerpt = true
  const long = '你好'.repeat(6000)
  vi.spyOn(api, 'loadExchanges').mockResolvedValue([
    capture('root', 'root answer'),
    capture('left', long),
  ])
  const path = readingPath(
    turns,
    'left',
    new Map([
      ['left', 'root'],
      ['right', 'root'],
    ])
  )
  const file = await chatFile(
    path,
    'txt',
    labels,
    new AbortController().signal,
    () => {}
  )
  const text = await file.text()
  expect(text).toContain(long)
  expect(text).toContain('root answer')
  expect(text.indexOf('root answer')).toBeLessThan(text.indexOf(long))
  expect(text).not.toMatch(
    /prior context|hidden instructions|right|left answer/
  )
})

it('preserves tool grouping over short pages and flags missing and failed responses', async () => {
  const input = capture('start', 'tool call')
  const end = {
    ...capture('step', 'result'),
    input: JSON.stringify({
      input: [{ type: 'function_call_output', output: 'lookup' }],
    }),
    parent: 'start',
    continued: true,
  }
  const missing = {
    ...capture('later', ''),
    failed: true,
    output: '',
    complete: false,
  }
  vi.spyOn(api, 'loadExchanges')
    .mockResolvedValueOnce([input])
    .mockResolvedValueOnce([end, missing])
  const file = await chatFile(
    [input, end, missing].map(transcript),
    'json',
    labels,
    new AbortController().signal,
    () => {}
  )
  expect(JSON.parse(await file.text()).rounds).toMatchObject([
    [
      { input: { role: 'user', content: ['start'] } },
      { input: { role: 'tool', content: ['lookup'] } },
    ],
    [{ failed: true, incomplete: true }],
  ])
})

it.each(['failed', 'incomplete', 'cancelled', undefined])(
  'does not certify response.done with status %s',
  async (status) => {
    const item = {
      ...capture('test', ''),
      output: `data: ${JSON.stringify({ type: 'response.done', response: { status, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'partial' }] }] } })}\n\ndata: [DONE]\n\n`,
    }
    const turn = transcript(item)
    expect(turn.complete).toBe(false)
    vi.spyOn(api, 'loadExchanges').mockResolvedValue([item])
    const file = await chatFile(
      [turn],
      'json',
      labels,
      new AbortController().signal,
      () => {}
    )
    expect(JSON.parse(await file.text()).rounds[0][0].incomplete).toBe(true)
  }
)

it.each(['txt', 'json'] as const)(
  'keeps parallel tool outputs and removes signed image destinations in %s',
  async (format) => {
    const item = {
      ...capture(
        'test',
        '![private][img]\n\n[img]: https://example.org/img?sig=secret\n\n![photo](https://example.org/img?sig=secret "label")'
      ),
      input: JSON.stringify({
        messages: [
          { role: 'assistant', content: 'prior' },
          { role: 'tool', content: 'first-result' },
          { role: 'tool', content: 'second-result' },
          { role: 'user', content: 'new-question' },
        ],
      }),
    }
    vi.spyOn(api, 'loadExchanges').mockResolvedValue([item])
    const file = await chatFile(
      [transcript(item)],
      format,
      labels,
      new AbortController().signal,
      () => {}
    )
    const text = await file.text()
    expect(text).toMatch(/first-result[\s\S]*second-result[\s\S]*new-question/)
    expect(text).not.toMatch(/secret|prior|example.org/)
  }
)

it('refuses out-of-order data instead of attaching text to a different turn', async () => {
  vi.spyOn(api, 'loadExchanges').mockResolvedValue([
    capture('different', 'unsafe'),
  ])
  await expect(
    chatFile(
      [transcript(capture('selected', ''))],
      'txt',
      labels,
      new AbortController().signal,
      () => {}
    )
  ).rejects.toThrow('Unexpected chat record')
})

it('retains inline images in JSON but excludes signed remote URLs, hidden context and unrelated fields', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgo='
  const item = capture(
    'prompt',
    `Here ![img](${png}) ![img](https://example.org/image?sig=secret)`
  )
  vi.spyOn(api, 'loadExchanges').mockResolvedValue([item])
  const image = transcript(item)
  const file = await chatFile(
    [image],
    'json',
    labels,
    new AbortController().signal,
    () => {}
  )
  const text = await file.text()
  expect(JSON.parse(text).rounds).toHaveLength(1)
  expect(text).toContain(png)
  expect(text).not.toMatch(
    /example.org|secret|hidden instructions|prior context|scope/
  )
})

it('does not emit a partial file if fetching a missing round fails or is cancelled', async () => {
  const turn = transcript({ ...capture('abc', 'excerpt'), context_only: true })
  const controller = new AbortController()
  vi.spyOn(api, 'loadExchanges').mockRejectedValueOnce(new Error('offline'))
  await expect(
    chatFile([turn], 'txt', labels, controller.signal, () => {})
  ).rejects.toThrow('offline')
  controller.abort()
  await expect(
    chatFile([turn], 'txt', labels, controller.signal, () => {})
  ).rejects.toMatchObject({ name: 'AbortError' })
})
