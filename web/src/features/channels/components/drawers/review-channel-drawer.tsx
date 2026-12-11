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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'

import { ConfirmDialog } from '@/components/confirm-dialog'
import {
  sideDrawerContentClassName,
  sideDrawerHeaderClassName,
  sideDrawerFooterClassName,
} from '@/components/drawer-layout'
import { Button } from '@/components/ui/button'
import { ComboboxInput } from '@/components/ui/combobox-input'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { api } from '@/lib/api'
import { requireServerSuccess } from '@/lib/server-error-message'

import { createChannel, updateChannel } from '../../api'
import { CHANNEL_TYPE_DRAFT_REVIEW } from '../../constants'
import { channelsQueryKeys } from '../../lib'
import type { Channel } from '../../types'

const refSchema = z.object({ channel_id: z.number().int(), model: z.string() })
let ruleSequence = 0
const nextRowId = () => `row-${Date.now().toString(36)}-${++ruleSequence}`
const matchSchema = z.object({
  row_id: z.string().default(nextRowId),
  type: z.string(),
  pattern: z.string().optional(),
  op: z.string().optional(),
  value: z.number().optional(),
  ignore_case: z.boolean().optional(),
})
const errorSchema = matchSchema.extend({
  name: z.string(),
  action: z.string(),
  enabled: z.boolean().optional(),
})
const retrySchema = z.object({
  status_codes: z.array(z.number()).optional(),
  extra: z.number().int().min(0).max(2).default(1),
  text_rules: z.array(errorSchema).default([]),
})
const ruleSchema = z.object({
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
type Ref = z.infer<typeof refSchema>
type Match = z.infer<typeof matchSchema>
type Retry = z.infer<typeof retrySchema>
type Config = z.infer<typeof configSchema>
type Child = {
  id: number
  name: string
  models: string
  group: string
  type: number
}
const fresh = (): Config => ({
  version: 1,
  draft: { channel_id: 0, model: '' },
  review: { channel_id: 0, model: '' },
  rules: ruleSchema.parse({}),
})
function readConfig(channel?: Channel | null) {
  if (!channel) return fresh()
  try {
    return configSchema.parse(JSON.parse(channel.other))
  } catch {
    return null
  }
}

function Choices(p: {
  label: string
  value: string
  options: [string, string][]
  change: (value: string) => void
}) {
  return (
    <ComboboxInput
      aria-label={p.label}
      value={p.value}
      options={p.options.map(([value, label]) => ({ value, label }))}
      onValueChange={p.change}
    />
  )
}
function StageInput(p: {
  label: string
  value: Ref
  other: number
  channels: Child[]
  change: (r: Ref) => void
}) {
  const { t } = useTranslation()
  const models =
    p.channels
      .find((c) => c.id === p.value.channel_id)
      ?.models.split(',')
      .filter(Boolean) ?? []
  return (
    <div className='grid gap-2'>
      <Label>{p.label}</Label>
      <ComboboxInput
        aria-label={p.label}
        value={p.value.channel_id ? String(p.value.channel_id) : ''}
        options={p.channels.map((c) => ({
          value: String(c.id),
          label: `${c.name} (#${c.id})`,
          description: c.models,
          disabled: c.id === p.other,
        }))}
        onValueChange={(id) => {
          const ch = p.channels.find((x) => x.id === Number(id))
          if (ch) {
            const list = ch.models.split(',').filter(Boolean)
            p.change({
              channel_id: ch.id,
              model: list.length === 1 ? list[0] : '',
            })
          }
        }}
      />
      <Choices
        label={`${p.label} · ${t('Model')}`}
        value={p.value.model}
        options={models.map((m) => [m, m])}
        change={(model) => p.change({ ...p.value, model })}
      />
    </div>
  )
}
function MatchEditor(p: {
  row: Match
  error?: boolean
  change: (r: Match) => void
}) {
  const { t } = useTranslation()
  const types: [string, string][] = [
    ['contains', t('Contains')],
    ['regex', t('Regular expression')],
  ]
  if (p.error) types.unshift(['equals', t('Exact reply')])
  else {
    types.unshift(
      ['length', t('Character count')],
      ['not_contains', t('Does not contain')]
    )
  }
  return (
    <div className='flex flex-wrap items-center gap-2'>
      <Choices
        label={t('Match type')}
        value={p.row.type}
        options={types}
        change={(type) =>
          p.change({
            row_id: p.row.row_id,
            type,
            pattern: '',
            op: 'gt',
            value: 800,
          })
        }
      />
      {p.row.type === 'length' ? (
        <>
          <Choices
            label={t('Comparison')}
            value={p.row.op ?? 'gt'}
            options={[
              ['gt', '>'],
              ['gte', '≥'],
              ['lt', '<'],
              ['lte', '≤'],
            ]}
            change={(op) => p.change({ ...p.row, op })}
          />
          <Input
            className='max-w-28'
            aria-label={t('Character count')}
            type='number'
            min={0}
            value={p.row.value ?? 0}
            onChange={(e) =>
              p.change({ ...p.row, value: Number(e.target.value) })
            }
          />
        </>
      ) : (
        <Input
          className='min-w-36 flex-1'
          aria-label={t('Pattern')}
          value={p.row.pattern ?? ''}
          onChange={(e) => p.change({ ...p.row, pattern: e.target.value })}
        />
      )}
    </div>
  )
}
function RetryFields(p: {
  label: string
  value: Retry
  change: (r: Retry) => void
}) {
  const { t } = useTranslation()
  return (
    <fieldset className='grid gap-2'>
      <legend>{p.label}</legend>
      <Label className='grid gap-1.5'>
        {t('Retry HTTP codes')}
        <Input
          defaultValue={p.value.status_codes?.join(', ') ?? ''}
          placeholder={t('Use platform retry rules')}
          onChange={(e) =>
            p.change({
              ...p.value,
              status_codes: e.target.value.trim()
                ? e.target.value
                    .trim()
                    .split(/[\s,，]+/)
                    .filter(Boolean)
                    .map(Number)
                : undefined,
            })
          }
        />
      </Label>
      <Choices
        label={t('Maximum extra attempts')}
        value={String(p.value.extra)}
        options={['0', '1', '2'].map((n) => [n, n])}
        change={(n) => p.change({ ...p.value, extra: Number(n) })}
      />
      {p.value.text_rules.map((r, i) => {
        const edit = (v: typeof r) =>
          p.change({
            ...p.value,
            text_rules: p.value.text_rules.map((old, k) => (k === i ? v : old)),
          })
        return (
          <div key={r.row_id} className='grid gap-2 border-l pl-3'>
            <Label>
              <Switch
                checked={r.enabled !== false}
                onCheckedChange={(enabled) => edit({ ...r, enabled })}
              />
              {t('Enabled')}
            </Label>
            <Input
              aria-label={t('Rule name')}
              value={r.name}
              onChange={(e) => edit({ ...r, name: e.target.value })}
            />
            <MatchEditor error row={r} change={(v) => edit({ ...r, ...v })} />
            <div className='flex gap-2'>
              <Choices
                label={t('Action')}
                value={r.action}
                options={[
                  ['retry', t('Retry this stage')],
                  ['observe', t('Record only')],
                ]}
                change={(action) => edit({ ...r, action })}
              />
              <Button
                type='button'
                variant='ghost'
                onClick={() =>
                  p.change({
                    ...p.value,
                    text_rules: p.value.text_rules.filter((_, k) => k !== i),
                  })
                }
              >
                {t('Remove')}
              </Button>
            </div>
          </div>
        )
      })}
      <Button
        type='button'
        variant='outline'
        disabled={p.value.text_rules.length >= 16}
        onClick={() =>
          p.change({
            ...p.value,
            text_rules: [
              ...p.value.text_rules,
              {
                type: 'equals',
                row_id: nextRowId(),
                pattern: '',
                name: `${t('Rule')} ${p.value.text_rules.length + 1}`,
                action: 'retry',
              },
            ],
          })
        }
      >
        {t('Add error reply rule')}
      </Button>
    </fieldset>
  )
}

export function ReviewChannelDrawer(p: {
  channel?: Channel | null
  close: () => void
}) {
  const { t } = useTranslation()
  const cache = useQueryClient()
  const [cfg, setCfg] = useState(() => readConfig(p.channel))
  const [name, setName] = useState(p.channel?.name ?? '')
  const [model, setModel] = useState(p.channel?.models ?? '')
  const [group, setGroup] = useState(p.channel?.group ?? 'default')
  const [priority, setPriority] = useState(p.channel?.priority ?? 0)
  const [weight, setWeight] = useState(p.channel?.weight ?? 0)
  const [sample, setSample] = useState('')
  const [bSample, setBSample] = useState('')
  const [restore, setRestore] = useState(false)
  const [aStatus, setAStatus] = useState(200),
    [bStatus, setBStatus] = useState(200)
  const children = useQuery({
    queryKey: ['draft-review-children'],
    queryFn: async () =>
      requireServerSuccess(
        (
          await api.get<{ success: boolean; data: Child[] }>(
            '/api/channel/composite/candidates'
          )
        ).data
      ).data,
  })
  const save = useMutation({
    mutationFn: async () => {
      if (!cfg) throw new Error(t('Invalid configuration'))
      const channel = {
        name: name.trim(),
        models: model.trim(),
        group: group.trim(),
        priority,
        weight,
        type: CHANNEL_TYPE_DRAFT_REVIEW,
        other: JSON.stringify(cfg),
      }
      return requireServerSuccess(
        p.channel
          ? await updateChannel(p.channel.id, {
              ...channel,
              previous_workflow: p.channel.other,
            })
          : await createChannel({ mode: 'single', channel })
      )
    },
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: channelsQueryKeys.lists() })
      if (p.channel) {
        void cache.invalidateQueries({
          queryKey: channelsQueryKeys.detail(p.channel.id),
        })
      }
      p.close()
    },
  })
  const preview = useMutation({
    mutationFn: async () => {
      const data = requireServerSuccess(
        (
          await api.post('/api/channel/composite/preview', {
            config: cfg?.rules,
            draft: { text: sample, status: aStatus },
            review:
              bSample || bStatus !== 200
                ? { text: bSample, status: bStatus }
                : undefined,
          })
        ).data
      )
      return data.data as {
        result: {
          outcome: string
          text: string
          decision?: { characters: number; reason: string; matches?: boolean[] }
          attempts: {
            stage: string
            attempt: number
            outcome: string
            rule?: string
          }[]
        }
        material: string
        excerpt?: { before: string; selected: string; after: string }
        reason?: string
      }
    },
  })
  const amend = (patch: Partial<Config['rules']>) => {
    if (cfg) {
      setCfg({ ...cfg, rules: { ...cfg.rules, ...patch } })
      preview.reset()
    }
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    save.mutate()
  }
  const rules = cfg?.rules
  return (
    <Sheet
      open
      onOpenChange={(v) => {
        if (!v && !save.isPending) p.close()
      }}
    >
      <SheetContent className={sideDrawerContentClassName('sm:max-w-7xl')}>
        <SheetHeader className={sideDrawerHeaderClassName()}>
          <SheetTitle>
            {p.channel ? t('Edit Channel') : t('Create Channel')}
          </SheetTitle>
          <SheetDescription>{t('Draft and review channel')}</SheetDescription>
        </SheetHeader>
        {!cfg || !rules ? (
          <p role='alert'>{t('Invalid configuration')}</p>
        ) : (
          <form
            id='review-channel-form'
            onSubmit={submit}
            className='min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-3 sm:px-6'
          >
            <div className='grid gap-3 sm:grid-cols-2'>
              <Label className='grid gap-1.5'>
                {t('Channel Name')}
                <Input
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </Label>
              <Label className='grid gap-1.5'>
                {t('Public workflow model')}
                <Input
                  required
                  placeholder='writing-reviewed'
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                />
              </Label>
              <Label>
                {t('Group')}
                <Input
                  required
                  value={group}
                  onChange={(e) => setGroup(e.target.value)}
                />
              </Label>
              <div className='flex gap-2'>
                <Label>
                  {t('Priority')}
                  <Input
                    type='number'
                    value={priority}
                    onChange={(e) => setPriority(Number(e.target.value))}
                  />
                </Label>
                <Label>
                  {t('Weight')}
                  <Input
                    min={0}
                    type='number'
                    value={weight}
                    onChange={(e) => setWeight(Number(e.target.value))}
                  />
                </Label>
              </div>
            </div>
            <p className='text-muted-foreground text-sm'>
              {t('Channel workflow introduction')}
            </p>
            <div className='grid gap-3 border-t pt-4 sm:grid-cols-2'>
              {(['draft', 'review'] as const).map((s) => (
                <StageInput
                  key={s}
                  label={
                    s === 'draft' ? t('Draft channel') : t('Review channel')
                  }
                  value={cfg[s]}
                  other={cfg[s === 'draft' ? 'review' : 'draft'].channel_id}
                  channels={(children.data ?? []).filter((ch) =>
                    group
                      .split(',')
                      .map((g) => g.trim())
                      .filter(Boolean)
                      .every((g) => ch.group.split(',').includes(g))
                  )}
                  change={(ref) => setCfg({ ...cfg, [s]: ref })}
                />
              ))}
            </div>
            {children.isError && <p role='alert'>{children.error.message}</p>}
            {model.trim() &&
              children.data?.some(
                (ch) =>
                  ch.models.split(',').includes(model.trim()) &&
                  ch.group.split(',').some((g) =>
                    group
                      .split(',')
                      .map((x) => x.trim())
                      .includes(g)
                  )
              ) && (
                <p role='status' className='text-muted-foreground text-sm'>
                  {t('Shared workflow alias warning')}
                </p>
              )}
            <div className='grid gap-2 border-t pt-4'>
              <Label>{t('When to review')}</Label>
              <Choices
                label={t('When to review')}
                value={rules.trigger_mode}
                options={[
                  ['always', t('All eligible replies')],
                  ['all', t('Match all conditions')],
                  ['any', t('Match any condition')],
                ]}
                change={(v) => {
                  let conditions = rules.conditions
                  if (v === 'always') conditions = []
                  else if (!conditions.length) {
                    conditions = [
                      {
                        row_id: nextRowId(),
                        type: 'length',
                        op: 'gt',
                        value: 800,
                      },
                    ]
                  }
                  amend({
                    trigger_mode: v as typeof rules.trigger_mode,
                    conditions,
                  })
                }}
              />
              {rules.conditions.map((r, i) => (
                <div key={r.row_id} className='flex flex-wrap gap-2'>
                  <MatchEditor
                    row={r}
                    change={(v) =>
                      amend({
                        conditions: rules.conditions.map((x, k) =>
                          k === i ? v : x
                        ),
                      })
                    }
                  />
                  <Button
                    type='button'
                    variant='ghost'
                    onClick={() =>
                      amend({
                        conditions: rules.conditions.filter((_, k) => k !== i),
                      })
                    }
                  >
                    {t('Remove')}
                  </Button>
                </div>
              ))}
              {rules.trigger_mode !== 'always' && (
                <Button
                  type='button'
                  variant='outline'
                  disabled={rules.conditions.length >= 16}
                  onClick={() =>
                    amend({
                      conditions: [
                        ...rules.conditions,
                        { row_id: nextRowId(), type: 'contains', pattern: '' },
                      ],
                    })
                  }
                >
                  {t('Add condition')}
                </Button>
              )}
            </div>
            <details>
              <summary>{t('Review a selected passage')}</summary>
              <div className='grid gap-2 py-2'>
                <Label>
                  {t('Capture pattern')}
                  <Input
                    value={rules.capture_pattern}
                    placeholder='(?s)<game>(.*?)</game>'
                    onChange={(e) =>
                      amend({
                        capture_pattern: e.target.value,
                        ...(!e.target.value && {
                          replace_capture: false,
                          capture_group: 0,
                        }),
                      })
                    }
                  />
                </Label>
                {rules.capture_pattern && (
                  <>
                    <Label>
                      {t('Capture group')}
                      <Input
                        type='number'
                        min={0}
                        value={rules.capture_group}
                        onChange={(e) =>
                          amend({ capture_group: Number(e.target.value) })
                        }
                      />
                    </Label>
                    <Label>
                      <Switch
                        checked={rules.replace_capture}
                        onCheckedChange={(v) => amend({ replace_capture: v })}
                      />
                      {t('Replace only the captured passage')}
                    </Label>
                  </>
                )}
                <Label>
                  {t('Draft wrapper')}
                  <Textarea
                    value={rules.template}
                    placeholder='{{draft}}'
                    onChange={(e) => amend({ template: e.target.value })}
                  />
                </Label>
              </div>
            </details>
            <details>
              <summary>{t('Failure handling')}</summary>
              <div className='grid gap-3 py-2'>
                <RetryFields
                  label={t('Draft stage retries')}
                  value={rules.draft_retry}
                  change={(draft_retry) => amend({ draft_retry })}
                />
                <Label>
                  <Switch
                    checked={!rules.review_retry}
                    onCheckedChange={(v) => {
                      if (v) setRestore(true)
                      else {
                        amend({
                          review_retry: structuredClone(rules.draft_retry),
                        })
                      }
                    }}
                  />
                  {t('Use the same retry rules for both stages')}
                </Label>
                <ConfirmDialog
                  open={restore}
                  onOpenChange={setRestore}
                  title={t('Use the same retry rules for both stages')}
                  desc={t('Discard separate review rules?')}
                  handleConfirm={() => {
                    amend({ review_retry: undefined })
                    setRestore(false)
                  }}
                />
                {rules.review_retry && (
                  <RetryFields
                    label={t('Review stage retries')}
                    value={rules.review_retry}
                    change={(review_retry) => amend({ review_retry })}
                  />
                )}
                <Choices
                  label={t('If review fails')}
                  value={rules.fail_on_review_error ? 'error' : 'draft'}
                  options={[
                    ['draft', t('Return the valid draft')],
                    ['error', t('Return an error')],
                  ]}
                  change={(v) => amend({ fail_on_review_error: v === 'error' })}
                />
              </div>
            </details>
            <p className='text-muted-foreground text-sm'>
              {rules.replace_capture
                ? t('Only the selected passage is replaced.')
                : t('The complete review is returned.')}{' '}
              {rules.fail_on_review_error
                ? t('A failed review returns an error.')
                : t('A failed review returns the valid draft.')}
            </p>
            <details>
              <summary>{t('Try rules without calling a model')}</summary>
              <Label>
                {t('Final text from draft channel')}
                <Textarea
                  value={sample}
                  onChange={(e) => {
                    setSample(e.target.value)
                    preview.reset()
                  }}
                />
              </Label>
              <Label>
                {t('Sample review reply')}
                <Textarea
                  value={bSample}
                  onChange={(e) => {
                    setBSample(e.target.value)
                    preview.reset()
                  }}
                />
              </Label>
              <div className='grid gap-3 sm:grid-cols-2'>
                {(['A', 'B'] as const).map((stage) => (
                  <Label key={stage}>
                    {stage} HTTP
                    <Input
                      min={200}
                      max={599}
                      type='number'
                      value={stage === 'A' ? aStatus : bStatus}
                      onChange={(e) => {
                        ;(stage === 'A' ? setAStatus : setBStatus)(
                          Number(e.target.value)
                        )
                        preview.reset()
                      }}
                    />
                  </Label>
                ))}
              </div>
              <Button
                type='button'
                variant='outline'
                disabled={preview.isPending || (!sample && aStatus === 200)}
                onClick={() => preview.mutate()}
              >
                {t('Preview')}
              </Button>
              {preview.data && (
                <div aria-live='polite'>
                  <strong>
                    {t(`review_outcome_${preview.data.result.outcome}`)}
                  </strong>
                  {preview.data.result.decision && (
                    <div>
                      <p>
                        {t(
                          `review_reason_${preview.data.result.decision.reason}`
                        )}
                      </p>
                      {t('Character count')}:{' '}
                      {preview.data.result.decision.characters}
                      {preview.data.result.decision.matches?.map((hit, i) => (
                        <p key={rules.conditions[i]?.row_id}>
                          {t('Rule')} {i + 1} ·{' '}
                          {hit ? t('Matched') : t('Not matched')}
                        </p>
                      ))}
                    </div>
                  )}
                  {preview.data.excerpt && (
                    <pre className='max-h-40 overflow-auto whitespace-pre-wrap'>
                      {preview.data.excerpt.before}
                      <mark>{preview.data.excerpt.selected}</mark>
                      {preview.data.excerpt.after}
                    </pre>
                  )}
                  {preview.data.result.attempts.map((a) => (
                    <p key={`${a.stage}${a.attempt}`}>
                      {a.stage === 'draft' ? 'A' : 'B'} · {a.attempt} ·{' '}
                      {t(`review_attempt_${a.outcome}`)} {a.rule}
                    </p>
                  ))}
                  <pre className='break-words whitespace-pre-wrap'>
                    {preview.data.result.text ||
                      preview.data.material ||
                      preview.data.reason}
                  </pre>
                </div>
              )}
              {preview.isError && <p role='alert'>{preview.error.message}</p>}
            </details>
            {save.isError && <p role='alert'>{save.error.message}</p>}
          </form>
        )}
        <SheetFooter className={sideDrawerFooterClassName()}>
          <Button variant='outline' disabled={save.isPending} onClick={p.close}>
            {t('Cancel')}
          </Button>
          <Button
            form='review-channel-form'
            type='submit'
            disabled={
              save.isPending || !cfg?.draft.channel_id || !cfg.review.channel_id
            }
          >
            {t('Save')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
