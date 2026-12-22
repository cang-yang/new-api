import { z } from 'zod'

export const recoveryStep = z.object({
  action: z.enum(['same', 'auto', 'target']),
  channel: z.number().int().nonnegative().optional(),
  attempts: z.number().int().min(1).max(5),
  delay: z.number().int().min(0).max(60),
  backoff: z.boolean().optional(),
  rebuild: z.boolean().optional(),
  cooldown: z.number().int().min(0).max(3600).optional(),
})
export const recoveryRule = z.object({
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean(),
  models: z.array(z.string().min(1)).max(256),
  exclude: z.boolean().optional(),
  kind: z.enum([
    'status',
    'error',
    'transport',
    'contains',
    'preset_regex',
    'regex',
    'empty',
    'invalid_json',
    'field',
  ]),
  pattern: z.string().max(2048),
  code: z.string().max(128).optional(),
  statuses: z.string().max(256).optional(),
  field_type: z.string().optional(),
  structured_only: z.boolean().optional(),
  body: z.boolean().optional(),
  upstream: z.boolean().optional(),
  effect: z.enum(['retry', 'stop', 'observe']),
  steps: z.array(recoveryStep).max(6),
})
export const recoverySchema = z.object({
  mode: z.enum(['inherit', 'off', 'custom']),
  max_retries: z.number().int().min(1).max(8),
  max_wait: z.number().int().min(0).max(120),
  buffer_stream: z.boolean(),
  buffer_required_tools: z.boolean().optional(),
  rules: z.array(recoveryRule).max(32),
})

export type Recovery = Omit<z.infer<typeof recoverySchema>, 'rules'> & {
  rules: Rule[]
}
export type Rule = Omit<z.infer<typeof recoveryRule>, 'steps'> & {
  steps: Step[]
  rowId?: string
}
export type Step = z.infer<typeof recoveryStep> & { rowId?: string }
let row = 0
export function draftIds(rule: Rule): Rule {
  return {
    ...rule,
    rowId: `rule-${++row}`,
    steps: rule.steps.map((s) => ({ ...s, rowId: `step-${++row}` })),
  }
}
export type Backup = { id: number; name: string; models: string; group: string }
export const defaults: Recovery = {
  mode: 'inherit',
  max_retries: 3,
  max_wait: 30,
  buffer_stream: false,
  rules: [],
}
export function isContent(kind: Rule['kind']) {
  return !['status', 'error', 'transport'].includes(kind)
}
export function template(
  name: string,
  kind: Rule['kind'] = 'status',
  statuses = '502, 503'
): Rule {
  return {
    name,
    enabled: true,
    models: [],
    kind,
    pattern: '',
    statuses: kind === 'status' ? statuses : '',
    effect: 'retry',
    steps: [{ action: 'same', attempts: 1, delay: statuses === '429' ? 5 : 2 }],
  }
}

export function uniqueName(rules: Rule[], name: string) {
  let value = name
  for (let i = 2; rules.some((r) => r.name === value); i++) {
    value = `${name.slice(0, 74)} · ${i}`
  }
  return value
}

export function issues(config: Recovery, id?: number): string[] {
  return config.rules.map((rule, index) => {
    if (
      !rule.name.trim() ||
      config.rules.some(
        (other, i) => i !== index && other.name.trim() === rule.name.trim()
      )
    ) {
      return 'Rule names must be unique.'
    }
    if (
      rule.kind === 'status' ||
      (rule.kind === 'error' && rule.statuses?.trim())
    ) {
      const valid = rule.statuses?.split(/[,，]/).every((value) => {
        const m = /^([45]\d\d)(?:\s*-\s*([45]\d\d))?$/.exec(value.trim())
        return m && (!m[2] || Number(m[1]) <= Number(m[2]))
      })
      if (!valid) return 'Enter HTTP errors such as 429, 500-503.'
    }
    if (rule.kind === 'error' && !rule.code?.trim() && !rule.pattern) {
      return 'Enter an error code or a message pattern.'
    }
    if (
      ['contains', 'preset_regex', 'regex', 'field'].includes(rule.kind) &&
      !rule.pattern
    ) {
      return 'Enter a pattern.'
    }
    if (rule.effect !== 'retry') return ''
    const seen = new Set([id])
    let switched = false
    for (const step of rule.steps) {
      if (
        step.action === 'target' &&
        (!step.channel || seen.has(step.channel))
      ) {
        return 'Choose a different backup for each step.'
      }
      if (step.action === 'target') seen.add(step.channel)
      if (step.action === 'same' && switched) {
        return 'Retry this channel before switching.'
      }
      if (step.action !== 'same') switched = true
    }
    if (
      rule.steps.reduce((sum, s) => sum + s.attempts, 0) > config.max_retries
    ) {
      return 'Too many attempts for this retry limit.'
    }
    if (
      rule.steps.reduce(
        (sum, s) =>
          sum + s.delay * (s.backoff ? 2 ** s.attempts - 1 : s.attempts),
        0
      ) > config.max_wait
    ) {
      return 'Planned delays exceed the wait limit.'
    }
    return ''
  })
}
