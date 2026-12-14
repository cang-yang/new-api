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
import { useMutation, useQuery } from '@tanstack/react-query'
import { useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@/components/confirm-dialog'
import {
  ReviewPreparation,
  type ReviewDecision,
} from '@/components/review-preparation'
import { Button } from '@/components/ui/button'
import { ComboboxInput } from '@/components/ui/combobox-input'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { api } from '@/lib/api'
import { requireServerSuccess } from '@/lib/server-error-message'

import { RegexRuleList } from '../regex-rules-editor'
import {
  nextRowId,
  readConfig,
  type Config,
  type Match,
  type Ref,
  type Retry,
} from './review-workflow-config'

type Child = {
  id: number
  name: string
  models: string
  group: string
  type: number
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

export function ReviewWorkflowFields(p: {
  value: string
  change: (value: string) => void
  groups: string[]
  models: string[]
}) {
  const { t } = useTranslation()
  const cfg = useMemo(() => readConfig(p.value), [p.value])
  const setCfg = (next: Config) => p.change(JSON.stringify(next))
  const sampleId = useId()
  const [sample, setSample] = useState('')
  const [beforeRegex, setBeforeRegex] = useState('')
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
  const preview = useMutation({
    mutationFn: async () => {
      const data = requireServerSuccess(
        (
          await api.post('/api/channel/composite/preview', {
            config: cfg?.rules,
            draft: {
              text: sample,
              before_regex: beforeRegex || undefined,
              status: aStatus,
            },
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
          decision?: ReviewDecision & {
            reason: string
            changes?: boolean[]
          }
          attempts: {
            stage: string
            attempt: number
            outcome: string
            rule?: string
          }[]
        }
        material: string
        candidate?: string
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
  const rules = cfg?.rules
  if (!cfg || !rules) return <p role='alert'>{t('Invalid configuration')}</p>
  const activeRules = [...rules.draft_rules, ...rules.material_rules].filter(
    (rule) => !rule.disabled
  )
  return (
    <section className='grid gap-5'>
      <p className='text-muted-foreground text-sm'>
        {t('Channel workflow introduction')}
      </p>
      <div className='grid gap-3 border-t pt-4 sm:grid-cols-2'>
        {(['draft', 'review'] as const).map((s) => (
          <StageInput
            key={s}
            label={s === 'draft' ? t('Draft channel') : t('Review channel')}
            value={cfg[s]}
            other={cfg[s === 'draft' ? 'review' : 'draft'].channel_id}
            channels={(children.data ?? []).filter((ch) =>
              p.groups.every((g) => ch.group.split(',').includes(g))
            )}
            change={(ref) => setCfg({ ...cfg, [s]: ref })}
          />
        ))}
      </div>
      {children.isError && <p role='alert'>{children.error.message}</p>}
      {children.data?.some(
        (ch) =>
          ch.models.split(',').some((m) => p.models.includes(m)) &&
          ch.group.split(',').some((g) => p.groups.includes(g))
      ) && (
        <p role='status' className='text-muted-foreground text-sm'>
          {t('Shared workflow alias warning')}
        </p>
      )}
      <section
        className='grid min-w-0 gap-3 border-t pt-4'
        aria-label={t('Draft regex rules')}
      >
        <h3 className='text-sm font-semibold'>{t('Draft regex rules')}</h3>
        <RegexRuleList
          review
          compact
          rules={rules.draft_rules}
          onChange={(draft_rules) => amend({ draft_rules })}
        />
      </section>
      <details open={!!rules.capture_pattern || undefined}>
        <summary>{t('Review a selected passage')}</summary>
        <FieldGroup className='gap-3 py-3'>
          <Field>
            <FieldLabel htmlFor={`${sampleId}-capture`}>
              {t('Capture pattern')}
            </FieldLabel>
            <Input
              id={`${sampleId}-capture`}
              value={rules.capture_pattern}
              placeholder='(?<=<game>)[\s\S]*?(?=</game>)'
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
            <p className='text-muted-foreground text-xs'>
              {t('Review capture syntax')}
            </p>
          </Field>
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
        </FieldGroup>
      </details>
      <Field>
        <FieldLabel htmlFor={`${sampleId}-wrapper`}>
          {t('Draft wrapper')}
        </FieldLabel>
        <Textarea
          id={`${sampleId}-wrapper`}
          value={rules.template}
          placeholder={t('Default review template')}
          onChange={(e) => amend({ template: e.target.value })}
        />
      </Field>
      <section
        className='grid min-w-0 gap-3'
        aria-label={t('Review message regex rules')}
      >
        <h3 className='text-sm font-semibold'>
          {t('Review message regex rules')}
        </h3>
        <RegexRuleList
          review
          compact
          rules={rules.material_rules}
          onChange={(material_rules) => amend({ material_rules })}
        />
      </section>
      <div className='grid gap-2 border-t pt-4'>
        <Label>{t('When to review')}</Label>
        <p className='text-muted-foreground text-sm'>
          {t('Review condition input')}
        </p>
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
                  conditions: rules.conditions.map((x, k) => (k === i ? v : x)),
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
        <FieldGroup className='gap-3 py-3'>
          <Field>
            <FieldLabel htmlFor={`${sampleId}-final`}>
              {t('Final text from draft channel')}
            </FieldLabel>
            <Textarea
              id={`${sampleId}-final`}
              value={sample}
              onChange={(e) => {
                setSample(e.target.value)
                preview.reset()
              }}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${sampleId}-source`}>
              {t('Draft before receive rules (optional)')}
            </FieldLabel>
            <Textarea
              id={`${sampleId}-source`}
              placeholder={t('Leave blank to use the same draft for both.')}
              value={beforeRegex}
              onChange={(e) => {
                setBeforeRegex(e.target.value)
                preview.reset()
              }}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${sampleId}-review`}>
              {t('Sample review reply')}
            </FieldLabel>
            <Textarea
              id={`${sampleId}-review`}
              value={bSample}
              onChange={(e) => {
                setBSample(e.target.value)
                preview.reset()
              }}
            />
          </Field>
        </FieldGroup>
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
                  {t(`review_reason_${preview.data.result.decision.reason}`)}
                </p>
                {preview.data.result.decision.preparation ? (
                  <ReviewPreparation
                    decision={preview.data.result.decision}
                    names={{
                      draft: rules.draft_rules,
                      material: rules.material_rules,
                    }}
                  />
                ) : (
                  <>
                    {preview.data.result.decision.changes?.map((changed, i) => (
                      <p key={activeRules[i]?.id ?? i}>
                        {activeRules[i]?.name || `${t('Regex rule')} ${i + 1}`}{' '}
                        · {changed ? t('Changed') : t('Unchanged')}
                      </p>
                    ))}
                    {t('Character count')}:{' '}
                    {preview.data.result.decision.characters}
                    {preview.data.result.decision.matches?.map((hit, i) => (
                      <p key={rules.conditions[i]?.row_id}>
                        {t('Rule')} {i + 1} ·{' '}
                        {hit ? t('Matched') : t('Not matched')}
                      </p>
                    ))}
                  </>
                )}
              </div>
            )}
            {preview.data.excerpt && !!rules.capture_pattern && (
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
            {(preview.data.candidate || preview.data.material) && (
              <>
                <strong>{t('Review candidate')}</strong>
                <pre className='max-h-60 overflow-auto break-words whitespace-pre-wrap'>
                  {preview.data.candidate || preview.data.material}
                </pre>
              </>
            )}
            {preview.data.result.text && (
              <>
                <strong>{t('Final reply')}</strong>
                <pre className='max-h-60 overflow-auto break-words whitespace-pre-wrap'>
                  {preview.data.result.text}
                </pre>
              </>
            )}
            {preview.data.reason && <p role='alert'>{preview.data.reason}</p>}
          </div>
        )}
        {preview.isError && <p role='alert'>{preview.error.message}</p>}
      </details>
    </section>
  )
}
