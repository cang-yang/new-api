/* SPDX-License-Identifier: AGPL-3.0-or-later */
import { z } from 'zod'

import { regexRuleSchema } from '../../lib/regex-rules'

const refSchema = z.object({ channel_id: z.number().int(), model: z.string() })
let sequence = 0
export const nextRowId = () => `row-${Date.now().toString(36)}-${++sequence}`
const matchSchema = z.object({
  row_id: z.string().default(nextRowId),
  type: z.string(),
  pattern: z.string().optional(),
  op: z.string().optional(),
  value: z.number().optional(),
  ignore_case: z.boolean().optional(),
})
const retrySchema = z.object({
  status_codes: z.array(z.number()).optional(),
  extra: z.number().int().min(0).max(2).default(1),
  text_rules: z
    .array(
      matchSchema.extend({
        name: z.string(),
        action: z.string(),
        enabled: z.boolean().optional(),
      })
    )
    .default([]),
})
const ruleSchema = z.object({
  draft_rules: z.array(regexRuleSchema).default([]),
  material_rules: z.array(regexRuleSchema).default([]),
  trigger_mode: z.enum(['always', 'all', 'any']).default('always'),
  conditions: z.array(matchSchema).default([]),
  capture_pattern: z.string().default(''),
  capture_group: z.number().default(0),
  replace_capture: z.boolean().default(false),
  template: z.string().default(''),
  draft_retry: retrySchema.prefault({}),
  review_retry: retrySchema.optional(),
  fail_on_review_error: z.boolean().default(false),
})
const configSchema = z.object({
  version: z.literal(1),
  draft: refSchema,
  review: refSchema,
  rules: ruleSchema,
})
export type Ref = z.infer<typeof refSchema>
export type Match = z.infer<typeof matchSchema>
export type Retry = z.infer<typeof retrySchema>
export type Config = z.infer<typeof configSchema>
export const fresh = (): Config => ({
  version: 1,
  draft: { channel_id: 0, model: '' },
  review: { channel_id: 0, model: '' },
  rules: ruleSchema.parse({}),
})
export function readConfig(value: string) {
  if (!value) return fresh()
  try {
    return configSchema.parse(JSON.parse(value))
  } catch {
    return null
  }
}
export function workflowReady(value: string) {
  const cfg = readConfig(value)
  return !!(
    cfg &&
    cfg.draft.channel_id &&
    cfg.draft.model &&
    cfg.review.channel_id &&
    cfg.review.model &&
    cfg.draft.channel_id !== cfg.review.channel_id
  )
}
