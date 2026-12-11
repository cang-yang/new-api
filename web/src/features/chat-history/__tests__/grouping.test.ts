import { expect, it } from 'vitest'

import { groupTurns, transcript } from '../transcript'

const u = {
  role: 'user',
  content: 'Where are the original five paintings stored?',
}
const a = { role: 'assistant', content: 'In the west collection.' }
function sample(id: string, time: number, messages: (typeof u)[], scope = 1) {
  return transcript({
    id,
    time,
    scope,
    model: 'demo',
    failed: false,
    complete: true,
    input_complete: true,
    input: JSON.stringify({ messages }),
    output: JSON.stringify({
      id: `reply-${id}`,
      choices: [{ finish_reason: 'stop', message: a }],
    }),
  })
}
it('joins a unique returned exchange but not two copies or another client identity', () => {
  const first = sample('a', 1, [u]),
    next = sample('b', 2, [u, a, { role: 'user', content: 'And the sixth?' }])
  expect(groupTurns([next, first]).parent.get('b')).toBe('a')
  expect(
    groupTurns([first, next, { ...first, id: 'copy' }]).parent.has('b')
  ).toBe(false)
  expect(groupTurns([first, { ...next, scope: 2 }]).groups).toHaveLength(2)
  expect(
    groupTurns([first, { ...next, inputComplete: false }]).groups
  ).toHaveLength(2)
})
it('does not use identical abbreviated previews as proof or output a half-finished stream as complete', () => {
  const first = { ...sample('a', 1, [u]), preview: true },
    next = { ...sample('b', 2, [u, a, u]), preview: true }
  expect(groupTurns([first, next]).groups).toHaveLength(2)
  expect(
    groupTurns([
      { ...first, signatures: ['user:key'], answerSignature: 'assistant:word' },
      { ...next, signatures: ['user:key', 'assistant:word', 'user:next'] },
    ]).groups
  ).toHaveLength(1)
  const partial = transcript({
    id: 's',
    time: 1,
    model: 'm',
    scope: 1,
    failed: false,
    input_complete: true,
    complete: true,
    output: 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
  })
  expect(partial.answer).toBe('partial')
  expect(partial.complete).toBe(false)
})
it('keeps alternate continuations attached to the same parent; a failed reply cannot become evidence', () => {
  const first = sample('a', 1, [u]),
    left = sample('b', 2, [u, a, u]),
    right = sample('c', 3, [
      u,
      a,
      { role: 'user', content: 'different continuation' },
    ])
  expect([...groupTurns([first, left, right]).parent.entries()]).toEqual([
    ['b', 'a'],
    ['c', 'a'],
  ])
  expect(groupTurns([{ ...first, failed: true }, left]).groups).toHaveLength(2)
})
it('can split a confirmed chain for this visit without changing the captured turns', () => {
  const first = sample('a', 1, [u]),
    next = sample('b', 2, [u, a, u])
  expect(groupTurns([first, next], new Map([['b', null]])).groups).toHaveLength(
    2
  )
  expect(groupTurns([first, next]).parent.get('b')).toBe('a')
})

it('does not bridge conflicting conversations through an unlabelled turn', () => {
  const first = { ...sample('a', 1, [u]), conversation: 'left' }
  const bridge = sample('b', 2, [u, a, u])
  const other = { ...sample('c', 3, [u, a, u, a, u]), conversation: 'right' }
  const result = groupTurns([first, bridge, other])
  expect(result.groups.map((g) => g.map((x) => x.id))).toEqual([
    ['c'],
    ['a', 'b'],
  ])
  expect(result.parent.has('c')).toBe(false)
})

it('keeps explicit conversation membership when its first parent had no identifier', () => {
  const first = sample('a', 1, [u])
  const second = { ...sample('b', 2, [u, a, u]), conversation: 'thread' }
  const third = { ...sample('c', 3, [u]), conversation: 'thread' }
  expect(groupTurns([first, second, third]).groups).toHaveLength(1)
  expect(
    groupTurns([second, { ...third, background: true }]).groups
  ).toHaveLength(2)
})

it('keeps server membership when only metadata is loaded and never infers a link across server groups', () => {
  const first = { ...sample('p', 1, [u]), thread: 'p' }
  const archived = {
    ...sample('old', 2, []),
    thread: 'p',
    context_only: true,
    parent: 'p',
  }
  const separate = { ...sample('separate', 3, [u, a, u]), thread: 'separate' }
  const grouped = groupTurns([first, archived, separate])
  expect(grouped.groups.map((g) => g.map((v) => v.id))).toEqual([
    ['separate'],
    ['p', 'old'],
  ])
  expect([...grouped.parent]).toEqual([['old', 'p']])
})

it('an upstream error followed by DONE is not a completed reply', () => {
  const turn = transcript({
    id: 's',
    scope: 1,
    time: 1,
    model: 'm',
    failed: false,
    complete: true,
    input_complete: true,
    output:
      'data: {"error":{"message":"delivery interrupted"}}\n\ndata: [DONE]\n',
  })
  expect(turn.answer).toContain('delivery interrupted')
  expect(turn.complete).toBe(false)
})

it('reads native streaming replies and tool calls without showing thought parts as the answer', () => {
  const turn = transcript({
    id: 'g',
    scope: 1,
    time: 1,
    model: 'g',
    failed: false,
    complete: true,
    input_complete: true,
    input: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: 'forecast' }] }],
    }),
    output:
      'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"private"},{"text":"Checking. "}]}}]}\n\ndata: {"candidates":[{"finishReason":"STOP","content":{"parts":[{"functionCall":{"name":"weather","args":{"city":"York"}}}]}}]}\n',
  })
  expect(turn.answer).toContain('weather')
  expect(turn.answer).toContain('Checking.')
  expect(turn.answer).not.toContain('private')
  expect(turn.complete).toBe(true)
  expect(turn.proof).toBe(false)
})
