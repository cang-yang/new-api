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
import { describe, expect, test } from 'vitest'

import {
  auditStringSegments,
  displayValue,
  requestDocuments,
  responseDocuments,
  structuredText,
  valueAtPath,
} from '../audit-workspace'
import { parseBodyAuditResponse } from '../body-audit-response'

describe('body audit readable response parsing', () => {
  test('embedded JSON parsing is bounded and does not partially decode excessive wrapping', () => {
    let value = '{"content":"readable"}'
    for (let layer = 0; layer < 4; layer++) value = JSON.stringify(value)
    expect(structuredText(value)).toEqual({ value, decoded: false })
    const large = JSON.stringify({ text: 'x'.repeat(1024 * 1024) })
    expect(structuredText(large)).toEqual({ value: large, decoded: false })
    expect(
      valueAtPath(
        { payload: '{"__proto__":{"a.b":"literal"},"constructor":"own"}' },
        ['payload', '__proto__', 'a.b']
      )
    ).toBe('literal')
    expect(
      valueAtPath({ payload: '{}' }, ['payload', 'toString'])
    ).toBeUndefined()
  })

  test('formatted previews keep exact code and never interpret keys or incomplete string tokens', () => {
    const body = JSON.stringify(
      { 'a"key': 'Hello\nworld', nested: '{"ok":true}' },
      null,
      2
    )
    const segments = auditStringSegments(body, body.length)
    expect(segments.map((segment) => segment.text).join('')).toBe(body)
    expect(segments.flatMap((segment) => segment.stringValue ?? [])).toEqual([
      'Hello\nworld',
      '{"ok":true}',
    ])
    const partial = body.slice(0, body.indexOf('world'))
    const incomplete = auditStringSegments(partial, partial.length)
    expect(incomplete.map((segment) => segment.text).join('')).toBe(
      body.slice(0, body.indexOf('world'))
    )
    expect(
      incomplete.some((segment) => segment.stringValue !== undefined)
    ).toBe(false)
  })

  test('non-string roles remain in message metadata without being guessed', () => {
    const docs = requestDocuments({
      messages: [{ role: false, content: 'content' }],
    })
    expect(docs[0].metadata).toEqual({ role: false })
    expect(docs[0].name).toBeUndefined()
  })
  test('request sections retain unknown keys, empty collections and malformed roles', () => {
    const value = JSON.parse(
      '{"messages":[],"__proto__":{"kept":true},"input":[{"type":"function_call","role":null,"arguments":"{}"}],"system":false,"tools":[]}'
    )
    const sections = requestDocuments(value)
    expect(
      sections.find((section) => section.id === 'parameters')?.value
    ).toEqual(JSON.parse('{"messages":[],"__proto__":{"kept":true}}'))
    expect(
      sections.find((section) => section.id === 'input:0')?.name
    ).toBeUndefined()
    expect(sections.find((section) => section.id === 'input:0')?.value).toEqual(
      value.input[0]
    )
    expect(sections.find((section) => section.id === 'system')?.value).toBe(
      false
    )
    expect(sections.find((section) => section.id === 'tools')?.value).toEqual(
      []
    )
  })
  test('copies mixed answer, decoded tool fields and reasoning without internal parser metadata', () => {
    const result = parseBodyAuditResponse({
      encoding: 'utf-8',
      body: JSON.stringify({
        choices: [
          {
            message: {
              content: 'Answer',
              reasoning: 'Analysis',
              tool_calls: [
                {
                  function: {
                    name: 'game_content',
                    arguments: JSON.stringify({
                      content: 'Line one\nLine two',
                      path: String.raw`C:\new`,
                    }),
                  },
                },
              ],
            },
          },
        ],
      }),
    })
    const documents = responseDocuments(result)
    const copy = documents
      .map((document) => displayValue(document.value))
      .join('\n')
    expect(copy).toContain('Answer')
    expect(copy).toContain(JSON.stringify('Line one\nLine two'))
    expect(copy).toContain(JSON.stringify(String.raw`C:\new`))
    expect(copy).not.toContain('$["')
    expect(
      documents.find((document) => document.category === 'reasoning')?.value
    ).toBe('Analysis')
    expect(copy).not.toContain('choiceIndex')
    expect(
      requestDocuments({ 'a.b': 'one', a: { b: 'two' } })[0].value
    ).toEqual({ 'a.b': 'one', a: { b: 'two' } })
  })

  test('does not present a truncated JSON protocol as an answer', () => {
    const result = parseBodyAuditResponse({
      body: '{"choices":[{"message":{"content":"unfinished',
      encoding: 'utf-8',
      contentType: 'application/json; charset=utf-8',
    })
    expect(result.kind).toBe('structured')
    expect(result.text).toBe('')
    expect(result.warnings).toContain('invalid-json')
  })

  test('distinguishes a filtered reasoning-only response from an answer', () => {
    const result = parseBodyAuditResponse({
      body: JSON.stringify({
        choices: [
          {
            message: { reasoning_content: 'Analysis' },
            finish_reason: 'content_filter',
          },
        ],
      }),
      encoding: 'utf-8',
    })
    expect(result.warnings).toContain('content-filter')
    expect(result.reasoningOnly).toBe(true)
  })

  const eventStream = (...events: unknown[]) =>
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')

  test('reconciles streamed custom input with snapshots without treating text as function JSON', () => {
    const input = 'first line\nsecond line'
    const call = {
      type: 'custom_tool_call',
      id: 'ct',
      call_id: 'call-1',
      name: 'exec',
    }
    const summary = { type: 'reasoning', summary: [{ text: 'Plan' }] }
    const result = parseBodyAuditResponse({
      encoding: 'utf-8',
      body: eventStream(
        {
          type: 'response.output_item.added',
          output_index: 1,
          item: { ...call, input: '' },
        },
        ...Array.from(input, (delta) => ({
          type: 'response.custom_tool_call_input.delta',
          item_id: 'ct',
          output_index: 1,
          delta,
        })),
        {
          type: 'response.custom_tool_call_input.done',
          output_index: 1,
          input,
        },
        {
          type: 'response.output_item.done',
          output_index: 1,
          item: { ...call, input },
        },
        {
          type: 'response.completed',
          response: { output: [summary, { ...call, input }] },
        }
      ),
    })
    expect(result.reasoningOnly).toBe(false)
    expect(result.kind).toBe('tools')
    expect(result.toolCalls).toMatchObject([
      { name: 'exec', id: 'call-1', arguments: input, valid: true },
    ])
    expect(responseDocuments(result)).toMatchObject([
      { category: 'reasoning', value: 'Plan' },
      { category: 'tool', value: input, invalid: false },
    ])
  })

  test('keeps interleaved partial outputs in protocol order when the terminal event is absent', () => {
    const result = parseBodyAuditResponse({
      encoding: 'utf-8',
      body: eventStream(
        {
          type: 'response.output_item.added',
          output_index: 2,
          item: { type: 'custom_tool_call', id: 'ct', name: 'exec' },
        },
        {
          type: 'response.custom_tool_call_input.delta',
          item_id: 'ct',
          delta: 'A',
        },
        {
          type: 'response.function_call_arguments.delta',
          output_index: 1,
          delta: '{"nested":[1]}',
        },
        {
          type: 'response.reasoning_summary_part.done',
          output_index: 0,
          part: { text: 'Plan' },
        },
        {
          type: 'response.custom_tool_call_input.delta',
          item_id: 'ct',
          delta: 'B',
        }
      ),
    })
    expect(result.warnings).toContain('incomplete')
    expect(responseDocuments(result).map((doc) => doc.value)).toEqual([
      'Plan',
      { nested: [1] },
      'AB',
    ])
  })

  test('replaces provisional output with the complete snapshot, retaining omitted tool input by item id', () => {
    const item = { type: 'custom_tool_call', id: 'tool-id', name: 'exec' }
    const result = parseBodyAuditResponse({
      encoding: 'utf-8',
      body: eventStream(
        { type: 'response.output_text.delta', output_index: 0, delta: 'draft' },
        {
          type: 'response.output_item.done',
          output_index: 1,
          item: { ...item, input: 'preserved' },
        },
        {
          type: 'response.output_text.delta',
          output_index: 2,
          delta: 'obsolete',
        },
        { type: 'response.completed', response: { output: [item] } }
      ),
    })
    expect(result.text).toBe('')
    expect(responseDocuments(result)).toMatchObject([
      { category: 'tool', value: 'preserved' },
    ])
  })

  test('does not label native and unknown output following a summary as reasoning only', () => {
    const result = parseBodyAuditResponse({
      encoding: 'utf-8',
      body: JSON.stringify({
        output: [
          { type: 'reasoning', summary: [{ text: 'Plan' }] },
          { type: 'web_search_call', action: { query: 'example' } },
          {
            type: 'image_generation_call',
            output_format: 'webp',
            result: 'QUJD',
          },
          { type: 'message', content: [{ type: 'future_part', data: 34 }] },
        ],
      }),
    })
    expect(result.reasoningOnly).toBe(false)
    expect(responseDocuments(result)).toMatchObject([
      { category: 'reasoning' },
      { category: 'data', value: { action: { query: 'example' } } },
      {
        category: 'media',
        media: {
          kind: 'image',
          source: expect.stringContaining('webp;base64,QUJD'),
        },
      },
      { category: 'data', value: { data: 34 } },
    ])
  })

  test('retains empty tool input when a stream closes without argument deltas', () => {
    const result = parseBodyAuditResponse({
      body: eventStream(
        {
          type: 'content_block_start',
          index: 0,
          content_block: {
            type: 'tool_use',
            id: 'call',
            name: 'get_time',
            input: {},
          },
        },
        { type: 'content_block_stop', index: 0 }
      ),
      encoding: 'utf-8',
      contentType: 'text/event-stream',
    })
    expect(result.toolCalls?.[0]).toMatchObject({
      arguments: '{}',
      valid: true,
    })
  })

  test('replaces placeholder tool input with actual JSON deltas', () => {
    const result = parseBodyAuditResponse({
      body: eventStream(
        {
          type: 'content_block_start',
          index: 0,
          content_block: {
            type: 'tool_use',
            id: 'call',
            name: 'lookup',
            input: {},
          },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"city":' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '"Paris"}' },
        },
        { type: 'content_block_stop', index: 0 }
      ),
      encoding: 'utf-8',
      contentType: 'text/event-stream',
    })
    expect(result.toolCalls?.[0]).toMatchObject({
      arguments: '{"city":"Paris"}',
      valid: true,
    })
  })

  test('reads the response.done terminal snapshot used by compatible providers', () => {
    const result = parseBodyAuditResponse({
      body: eventStream({
        type: 'response.done',
        response: {
          output: [
            {
              type: 'message',
              content: [{ type: 'output_text', text: 'finished' }],
            },
          ],
        },
      }),
      encoding: 'utf-8',
      contentType: 'text/event-stream',
    })
    expect(result.text).toBe('finished')
  })

  test('does not mislabel a filtered incomplete response as an output limit', () => {
    const result = parseBodyAuditResponse({
      body: JSON.stringify({
        status: 'incomplete',
        incomplete_details: { reason: 'content_filter' },
        output: [],
      }),
      encoding: 'utf-8',
    })
    expect(result.warnings).not.toContain('length')
    expect(result.warnings).toContain('incomplete')
  })

  test('preserves unknown binary captures instead of presenting an empty result', () => {
    const result = parseBodyAuditResponse({
      body: '/w==',
      encoding: 'base64',
      contentType: 'application/octet-stream',
    })
    expect(result.kind).toBe('structured')
    expect(result.structured).toEqual({ encoding: 'base64', body: '/w==' })
  })

  test.each([
    {
      name: 'does not duplicate Responses done snapshots',
      body: eventStream(
        {
          type: 'response.output_text.delta',
          delta: 'Hello',
          output_index: 0,
          content_index: 0,
        },
        {
          type: 'response.output_text.done',
          text: 'Hello',
          output_index: 0,
          content_index: 0,
        }
      ),
      expected: 'Hello',
    },
    {
      name: 'reads a terminal-only Responses snapshot',
      body: eventStream({
        type: 'response.completed',
        response: {
          output: [
            {
              type: 'message',
              content: [{ type: 'output_text', text: 'Hello' }],
            },
          ],
        },
      }),
      expected: 'Hello',
    },
    {
      name: 'parses multiline SSE data',
      body: 'data: {"choices":\ndata: [{"delta":{"content":"Hello"}}]}\n\n',
      expected: 'Hello',
    },
    {
      name: 'parses CR-only SSE framing',
      body: 'data: {"choices":[{"delta":{"content":"Hello"}}]}\r\r',
      expected: 'Hello',
    },
    {
      name: 'keeps tool argument deltas out of prose',
      body: eventStream(
        {
          type: 'response.function_call_arguments.delta',
          delta: '{"city":"Paris"}',
          output_index: 1,
        },
        { type: 'response.output_text.delta', delta: 'Hello', output_index: 0 }
      ),
      expected: 'Hello',
    },
  ])('$name', ({ body, expected }) => {
    expect(
      parseBodyAuditResponse({
        body,
        encoding: 'utf-8',
        contentType: 'text/event-stream',
      }).text
    ).toBe(expected)
  })

  test('separates Gemini thoughts from answer parts', () => {
    const result = parseBodyAuditResponse({
      body: JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ thought: true, text: 'analysis' }, { text: 'answer' }],
            },
          },
        ],
      }),
      encoding: 'utf-8',
      contentType: 'application/json',
    })
    expect(result.text).toBe('answer')
    expect(result.reasoning).toBe('analysis')
  })

  test('reads Anthropic thinking-only content', () => {
    const result = parseBodyAuditResponse({
      body: JSON.stringify({
        content: [{ type: 'thinking', thinking: 'analysis' }],
      }),
      encoding: 'utf-8',
      contentType: 'application/json',
    })
    expect(result.text).toBe('analysis')
    expect(result.reasoningOnly).toBe(true)
  })

  test('preserves explicit plain text containing data lines and literal escapes', () => {
    const body = 'Example:\ndata: not SSE\nC:\\temp\\notes'
    expect(
      parseBodyAuditResponse({
        body,
        encoding: 'utf-8',
        contentType: 'text/plain',
      }).text
    ).toBe(body)
  })

  test('assembles tool arguments by index without hiding them behind reasoning', () => {
    const result = parseBodyAuditResponse({
      body: eventStream(
        {
          choices: [
            {
              index: 0,
              delta: {
                reasoning_content: 'analysis',
                tool_calls: [
                  {
                    index: 0,
                    id: 'a',
                    function: {
                      name: 'submit_image_plan',
                      arguments: '{"images":',
                    },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 1,
                    id: 'b',
                    function: { name: 'other', arguments: '{"x":1}' },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '[]}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        }
      ),
      encoding: 'utf-8',
      contentType: 'text/event-stream',
    })
    expect(result.kind).toBe('tools')
    expect(result.text).toBe('')
    expect(result.reasoning).toBe('analysis')
    expect(result.toolCalls).toEqual([
      expect.objectContaining({
        id: 'a',
        name: 'submit_image_plan',
        arguments: '{"images":[]}',
        valid: true,
      }),
      expect.objectContaining({
        id: 'b',
        name: 'other',
        arguments: '{"x":1}',
        valid: true,
      }),
    ])
  })

  test('preserves malformed upstream arguments and reports invalid JSON', () => {
    const args = '{"images":[}'
    const result = parseBodyAuditResponse({
      body: JSON.stringify({
        choices: [
          {
            message: {
              tool_calls: [
                {
                  id: 'a',
                  function: { name: 'submit_image_plan', arguments: args },
                },
              ],
            },
          },
        ],
      }),
      encoding: 'utf-8',
    })
    expect(result.toolCalls?.[0]).toMatchObject({
      arguments: args,
      valid: false,
    })
  })

  test('reports output length limits and malformed stream events while keeping valid text', () => {
    const result = parseBodyAuditResponse({
      body: `${eventStream({
        choices: [{ delta: { content: 'partial' }, finish_reason: 'length' }],
      })}data: {broken}\n\n`,
      encoding: 'utf-8',
      contentType: 'text/event-stream',
    })
    expect(result.text).toBe('partial')
    expect(result.warnings).toEqual(
      expect.arrayContaining(['length', 'malformed-event'])
    )
  })

  test('keeps independent choices separate instead of interleaving their tokens', () => {
    const result = parseBodyAuditResponse({
      body: eventStream(
        {
          choices: [
            { index: 1, delta: { content: 'B' } },
            { index: 0, delta: { content: 'A' } },
          ],
        },
        {
          choices: [
            { index: 0, delta: { content: '1' } },
            { index: 1, delta: { content: '2' } },
          ],
        }
      ),
      encoding: 'utf-8',
      contentType: 'text/event-stream',
    })
    expect(result.text).toBe('A1\n\nB2')
    expect(result.outputs?.map((output) => output.text)).toEqual(['A1', 'B2'])
  })

  const textCases: Array<{
    name: string
    body: string
    expected: string
    isStream?: boolean
  }> = [
    {
      name: 'OpenAI Chat',
      body: JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'chat text' } }],
      }),
      expected: 'chat text',
    },
    {
      name: 'OpenAI Responses',
      body: JSON.stringify({
        output: [
          {
            type: 'message',
            content: [{ type: 'output_text', text: 'responses text' }],
          },
        ],
      }),
      expected: 'responses text',
    },
    {
      name: 'Anthropic Messages',
      body: JSON.stringify({
        type: 'message',
        content: [{ type: 'text', text: 'claude text' }],
      }),
      expected: 'claude text',
    },
    {
      name: 'Gemini',
      body: JSON.stringify({
        candidates: [
          { content: { role: 'model', parts: [{ text: 'gemini text' }] } },
        ],
      }),
      expected: 'gemini text',
    },
    {
      name: 'legacy data wrapper',
      body: JSON.stringify({
        data: {
          choices: [{ message: { content: 'wrapped text' } }],
        },
        success: true,
      }),
      expected: 'wrapped text',
    },
    {
      name: 'OpenAI Chat SSE',
      body: [
        'data: {"choices":[{"delta":{"content":"stream "}}]}',
        '',
        'data: {"choices":[{"delta":{"content":"chat"}}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n'),
      expected: 'stream chat',
      isStream: true,
    },
    {
      name: 'OpenAI Responses SSE',
      body: [
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","delta":"response "}',
        '',
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","delta":"stream"}',
        '',
        'event: response.completed',
        'data: {"type":"response.completed"}',
        '',
      ].join('\n'),
      expected: 'response stream',
      isStream: true,
    },
    {
      name: 'Anthropic SSE',
      body: [
        'event: content_block_delta',
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"claude "}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"stream"}}',
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
      ].join('\n'),
      expected: 'claude stream',
      isStream: true,
    },
  ]

  for (const scenario of textCases) {
    test(`extracts ${scenario.name} text`, () => {
      const result = parseBodyAuditResponse({
        body: scenario.body,
        encoding: 'utf-8',
        contentType: scenario.isStream
          ? 'text/event-stream'
          : 'application/json',
      })

      expect(result.kind).toBe('text')
      expect(result.text).toBe(scenario.expected)
      expect(result.isStream).toBe(scenario.isStream ?? false)
    })
  }

  test('returns image items from OpenAI image responses', () => {
    const result = parseBodyAuditResponse({
      body: JSON.stringify({
        created: 1,
        data: [
          {
            url: 'https://cdn.example/generated.png',
            revised_prompt: 'a blue mountain',
          },
        ],
      }),
      encoding: 'utf-8',
      contentType: 'application/json',
      requestPath: '/v1/images/generations',
    })

    expect(result.kind).toBe('image')
    expect(result.media).toEqual([
      {
        kind: 'image',
        source: 'https://cdn.example/generated.png',
        label: 'a blue mountain',
      },
    ])
  })

  test('returns playable audio from a binary client response', () => {
    const result = parseBodyAuditResponse({
      body: 'SUQzBAAAAAA=',
      encoding: 'base64',
      contentType: 'audio/mpeg',
      requestPath: '/v1/audio/speech',
    })

    expect(result.kind).toBe('audio')
    expect(result.media).toEqual([
      {
        kind: 'audio',
        source: 'data:audio/mpeg;base64,SUQzBAAAAAA=',
      },
    ])
  })

  test('returns video items from task-style URL responses', () => {
    const result = parseBodyAuditResponse({
      body: JSON.stringify({
        status: 'succeeded',
        output: { url: 'https://cdn.example/generated.mp4' },
      }),
      encoding: 'utf-8',
      contentType: 'application/json',
      requestPath: '/v1/videos/generations',
    })

    expect(result.kind).toBe('video')
    expect(result.media).toEqual([
      {
        kind: 'video',
        source: 'https://cdn.example/generated.mp4',
      },
    ])
  })

  test('keeps embeddings as a structured result', () => {
    const body = {
      object: 'list',
      data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
    }
    const result = parseBodyAuditResponse({
      body: JSON.stringify(body),
      encoding: 'utf-8',
      contentType: 'application/json',
      requestPath: '/v1/embeddings',
    })

    expect(result.kind).toBe('structured')
    expect(result.structured).toEqual(body)
  })

  test('shows reasoning-only chat streams once instead of raw SSE', () => {
    const body = [
      'data: {"choices":[{"delta":{"role":"assistant"}}]}',
      '',
      'data: {"choices":[{"delta":{"reasoning":"我需要","reasoning_details":[{"type":"reasoning.text","text":"我需要"}]}}]}',
      '',
      'data: {"choices":[{"delta":{"reasoning":"先分析"}}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')

    const result = parseBodyAuditResponse({
      body,
      encoding: 'utf-8',
      contentType: 'text/event-stream',
    })

    expect(result.kind).toBe('text')
    expect(result.text).toBe('我需要先分析')
    expect(result.reasoningOnly).toBe(true)
  })

  test('prefers final content over reasoning in a mixed chat stream', () => {
    const body = [
      'data: {"choices":[{"delta":{"reasoning_content":"思考"}}]}',
      '',
      'data: {"choices":[{"delta":{"content":"最终答复"}}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')

    const result = parseBodyAuditResponse({
      body,
      encoding: 'utf-8',
      contentType: 'text/event-stream',
    })

    expect(result.kind).toBe('text')
    expect(result.text).toBe('最终答复')
    expect(result.reasoningOnly).toBe(false)
  })
})
