import { z } from 'zod'

import { channelSchema, type Channel } from '../types'
import {
  transformChannelToFormDefaults,
  transformFormDataToUpdatePayload,
  channelFormSchema,
  type ChannelFormValues,
} from './channel-form'
import { orderedConfig } from './ordered-config'
import { parsePresetEditor } from './sillytavern-editor'

export const adaptationKeys = [
  'adaptation_scope',
  'sillytavern_preset',
  'worldbook',
  'response_text_filter',
] as const

export type AdaptationBundle = Partial<
  Record<(typeof adaptationKeys)[number], unknown>
>
export type AdaptationState = {
  revision: number
  active_revision: number
  active: AdaptationBundle
  draft?: AdaptationBundle | null
  previous?: AdaptationBundle | null
  known_good?: AdaptationBundle | null
  checked: boolean
  base_digest: string
}
export type AdaptationAction =
  | 'save_draft'
  | 'check'
  | 'activate'
  | 'restore_previous'
  | 'restore_known_good'
  | 'mark_known_good'

export function pickAdaptationBundle(settings?: string): AdaptationBundle {
  const parsed = JSON.parse(settings || '{}') as Record<string, unknown>
  return Object.fromEntries(
    adaptationKeys
      .filter((key) => key in parsed)
      .map((key) => [key, parsed[key]])
  )
}

export function adaptationBundleFromForm(
  values: ChannelFormValues
): AdaptationBundle {
  return pickAdaptationBundle(
    transformFormDataToUpdatePayload(values, 0).settings
  )
}

export function adaptationBundleSignature(bundle: AdaptationBundle): string {
  return orderedConfig(bundle)
}

export function adaptationFormFields(
  bundle: AdaptationBundle,
  channel?: Channel
) {
  const base =
    channel ??
    channelSchema.parse({
      id: 0,
      name: '',
      type: 1,
      key: '',
      status: 1,
      created_time: 0,
      test_time: 0,
      response_time: 0,
      balance_updated_time: 0,
      models: '',
    })
  const values = transformChannelToFormDefaults({
    ...base,
    settings: JSON.stringify(bundle),
  })
  return {
    adaptation_scope: values.adaptation_scope,
    worldbook: values.worldbook,
    response_text_filter: values.response_text_filter,
    sillytavern_preset: values.sillytavern_preset,
    sillytavern_preset_patches: values.sillytavern_preset_patches,
    sillytavern_user: values.sillytavern_user,
    sillytavern_char: values.sillytavern_char,
    sillytavern_models: values.sillytavern_models,
    sillytavern_parameter_policy: values.sillytavern_parameter_policy,
    sillytavern_post_processing: values.sillytavern_post_processing,
    sillytavern_reference_source: values.sillytavern_reference_source,
    sillytavern_context_mode: values.sillytavern_context_mode,
  }
}

export type AdaptationFields = ReturnType<typeof adaptationFormFields>

// A standalone preset export includes fields also edited alongside the editor.
// A raw Tavern file, or an older pack missing any of these keys, must not
// override the user's current channel choices.
export function importedPresetFields(config: Record<string, unknown>) {
  const defaults = adaptationFormFields({ sillytavern_preset: config })
  const fields = {
    user: 'sillytavern_user',
    char: 'sillytavern_char',
    models: 'sillytavern_models',
    parameter_policy: 'sillytavern_parameter_policy',
    post_processing: 'sillytavern_post_processing',
    context_mode: 'sillytavern_context_mode',
    reference_source: 'sillytavern_reference_source',
  } as const
  return Object.entries(fields).flatMap(([key, field]) =>
    Object.hasOwn(config, key) ? [[field, defaults[field]] as const] : []
  )
}

// Only validate the shapes consumed by the editor. Never use the parsed
// projection for replacement: the author's unknown extension fields matter.
const switches = z.record(z.string(), z.boolean()).nullish()
const sources = z.record(z.string(), z.string()).nullish()
const textDigest = z.string().regex(/^[a-f0-9]{64}$/i)
const presetPackage = z.object({
  user: z.string().nullish(),
  char: z.string().nullish(),
  models: z.array(z.string().trim().min(1)).nullish(),
  parameter_policy: z.enum(['', 'client', 'preset']).nullish(),
  post_processing: z
    .enum([
      '',
      'none',
      'merge',
      'semi_strict',
      'strict',
      'single_user',
      'claude',
      'semi',
      'single',
    ])
    .nullish(),
  reference_source: z.enum(['', 'custom', 'openai', 'newapi']).nullish(),
  context_mode: z.enum(['', 'compatibility', 'exact']).nullish(),
  script_runtime: z.enum(['', 'spreset-v1', 'tavern-v1']).nullish(),
  entry_overrides: switches,
  regex_overrides: switches,
  companion_scripts: sources,
  script_modules: sources,
  controls: z
    .object({
      groups: z
        .array(
          z.object({
            name: z.string().trim().min(1),
            ids: z.array(z.string()).max(500),
            radio: z.boolean().optional(),
          })
        )
        .max(500)
        .nullish(),
      source: sources,
      variable_source: z
        .record(textDigest, textDigest)
        .refine((entries) => Object.keys(entries).length <= 512)
        .nullish(),
      text_source: z
        .record(
          z.string(),
          z.object({
            template: textDigest,
            values: z.array(textDigest).min(1).max(128),
          })
        )
        .refine(
          (entries) =>
            Object.values(entries).reduce(
              (count, entry) => count + entry.values.length,
              0
            ) <= 128
        )
        .nullish(),
    })
    .nullish(),
  preset: z.object({
    prompts: z
      .array(
        z.object({
          identifier: z.string().min(1),
          name: z.string().nullish(),
          content: z.string().nullish(),
          marker: z.boolean().nullish(),
          role: z.enum(['', 'system', 'user', 'assistant']).nullish(),
          injection_depth: z.number().int().min(0).max(1000).nullish(),
          injection_position: z.number().int().min(0).max(1).nullish(),
        })
      )
      .min(1)
      .max(500),
    prompt_order: z
      .array(
        z.object({
          order: z.array(
            z.object({
              identifier: z.string().min(1),
              enabled: z.boolean().optional(),
            })
          ),
        })
      )
      .min(1),
  }),
})

// Validate the complete replacement before touching the first form field.
// Existing legacy settings outside the adaptation area are not part of this check.
export function validAdaptationBundle(bundle: AdaptationBundle) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    return false
  }
  for (const [key, value] of Object.entries(bundle)) {
    if (key === 'adaptation_scope') {
      if (!channelFormSchema.shape.adaptation_scope.safeParse(value).success) {
        return false
      }
      continue
    }
    if (
      key !== 'sillytavern_preset' &&
      key !== 'worldbook' &&
      key !== 'response_text_filter'
    ) {
      return false
    }
    if (key === 'sillytavern_preset' && value !== null) {
      const validated = presetPackage.safeParse(value)
      if (!validated.success) return false
      const { preset, entry_overrides, regex_overrides } = validated.data
      const ids = new Set(preset.prompts.map((p) => p.identifier))
      if (
        ids.size !== preset.prompts.length ||
        Object.keys(entry_overrides ?? {}).some((id) => !ids.has(id))
      ) {
        return false
      }
      for (const { order } of preset.prompt_order) {
        if (new Set(order.map((e) => e.identifier)).size !== order.length) {
          return false
        }
      }
      const parsed = parsePresetEditor(value as Record<string, unknown>)
      if (!parsed) return false
      const regexIds = new Set(parsed.regexScripts.map((r) => r.id))
      if (
        regexIds.has('') ||
        Object.keys(regex_overrides ?? {}).some((id) => !regexIds.has(id))
      ) {
        return false
      }
      const patches = parsed.config.patches
      if (
        patches != null &&
        !channelFormSchema.shape.sillytavern_preset_patches.safeParse(
          JSON.stringify(patches)
        ).success
      ) {
        return false
      }
    }
    if (
      value !== null &&
      !channelFormSchema.shape[key].safeParse(JSON.stringify(value)).success
    ) {
      return false
    }
  }
  return true
}

export function changedAdaptationKeys(
  before: AdaptationBundle,
  after: AdaptationBundle
) {
  // Older snapshots omit the default scope and use null for removed modules.
  const value = (
    bundle: AdaptationBundle,
    key: (typeof adaptationKeys)[number]
  ) => bundle[key] ?? (key === 'adaptation_scope' ? 'all_supported' : undefined)
  return adaptationKeys.filter(
    (key) =>
      adaptationBundleSignature({ [key]: value(before, key) }) !==
      adaptationBundleSignature({ [key]: value(after, key) })
  )
}
