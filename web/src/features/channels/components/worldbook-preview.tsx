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
import { useMutation } from '@tanstack/react-query'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { CopyButton } from '@/components/copy-button'
import { HistoryCheck } from '@/components/history-check'
import { RuleCheck } from '@/components/rule-check'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { diffText } from '@/features/task-plugins/lib/text-diff'
import { markServerErrorHandled } from '@/lib/handle-server-error'
import { getServerErrorMessage } from '@/lib/server-error-message'

import { previewWorldbook } from '../api'
import { findEntryText } from '../lib/preset-controls'
import type { PresetEntry } from '../lib/sillytavern-editor'
import {
  worldbookWarningLabel,
  type WorldbookConfig,
  type WorldbookPreviewResult,
} from '../lib/worldbook'
import { worldbookPositionLabels } from '../lib/worldbook-placement'

const placementRoleKeys: Record<string, string> = {
  assistant: 'Assistant',
  user: 'User',
  tool: 'Tool',
  system: 'System',
}

function RequestComparison(props: {
  before: unknown
  after: unknown
  baseline: string
}) {
  const { t } = useTranslation()
  const changes = useMemo(() => {
    const rows: {
      path: string
      before: string
      after: string
      kind: string
    }[] = []
    function visit(path: string, a: unknown, b: unknown, depth: number) {
      if (a === b || rows.length >= 101) return
      // An inserted system message shifts every later index. Trim identical
      // boundaries before comparing the unmatched window, without a quadratic
      // diff on large histories. Both complete previews remain available.
      if (
        depth < 6 &&
        Array.isArray(a) &&
        Array.isArray(b) &&
        a.length !== b.length
      ) {
        let start = 0
        const shortest = Math.min(a.length, b.length)
        while (
          start < shortest &&
          JSON.stringify(a[start]) === JSON.stringify(b[start])
        ) {
          start++
        }
        let end = 0
        while (
          start + end < shortest &&
          JSON.stringify(a.at(-1 - end)) === JSON.stringify(b.at(-1 - end))
        ) {
          end++
        }
        for (
          let i = start;
          i < Math.max(a.length, b.length) - end && rows.length < 101;
          i++
        ) {
          visit(
            `${path}/${i}`,
            i < a.length - end ? a[i] : undefined,
            i < b.length - end ? b[i] : undefined,
            depth + 1
          )
        }
        return
      }
      if (
        depth < 6 &&
        a &&
        b &&
        typeof a === 'object' &&
        typeof b === 'object' &&
        Array.isArray(a) === Array.isArray(b)
      ) {
        for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
          if (rows.length >= 101) break
          visit(
            `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`,
            Object.hasOwn(a, key) ? Reflect.get(a, key) : undefined,
            Object.hasOwn(b, key) ? Reflect.get(b, key) : undefined,
            depth + 1
          )
        }
        return
      }
      const bothStrings = typeof a === 'string' && typeof b === 'string'
      const text = (v: unknown) =>
        bothStrings && typeof v === 'string'
          ? v
          : (JSON.stringify(v, null, 2) ?? '—')
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        let kind = 'changed'
        if (a === undefined) kind = 'added'
        if (b === undefined) kind = 'removed'
        rows.push({ path, before: text(a), after: text(b), kind })
      }
    }
    visit('', props.before, props.after, 0)
    return rows
  }, [props.before, props.after])
  if (!props.before || !props.after) {
    return <p role='status'>{t('Comparison unavailable')}</p>
  }
  if (!changes.length) {
    return (
      <p role='status'>
        {t('Both previews produced the same request for this input.')}
      </p>
    )
  }
  return (
    <section className='flex min-w-0 flex-col gap-3'>
      {changes.slice(0, 100).map((row, index) => {
        let start = 0
        while (
          start < row.before.length &&
          row.before[start] === row.after[start]
        ) {
          start++
        }
        if (start > 0 && /[\uD800-\uDBFF]/.test(row.before[start - 1])) start--
        let end = 0
        while (
          end < Math.min(row.before.length, row.after.length) - start &&
          row.before.at(-1 - end) === row.after.at(-1 - end)
        ) {
          end++
        }
        if (
          end > 0 &&
          /[\uDC00-\uDFFF]/.test(row.before[row.before.length - end])
        ) {
          end--
        }
        // Keep the quadratic word diff off large changes and long field lists.
        const span = row.before.length + row.after.length - 2 * (start + end)
        const parts =
          row.kind === 'changed' && index < 16 && span <= 1200
            ? diffText(
                row.before.slice(start, row.before.length - end),
                row.after.slice(start, row.after.length - end)
              )
            : null
        return (
          <div key={row.path} className='min-w-0 rounded-lg border p-3'>
            <div className='flex flex-wrap items-center gap-2'>
              <Badge variant='outline'>
                {row.kind === 'added' && t('Added')}
                {row.kind === 'removed' && t('Removed')}
                {row.kind === 'changed' && t('Changed')}
              </Badge>
              <code className='text-xs break-all'>{row.path}</code>
            </div>
            <div className='mt-2 grid min-w-0 gap-3 md:grid-cols-2'>
              {(
                [
                  ['before', props.baseline],
                  ['after', t('Current edit')],
                ] as const
              ).map(([side, label]) => {
                const text = row[side]
                const from = Math.max(0, start - 90)
                const to = text.length - end + 90
                const left =
                  from > 0 && /[\uDC00-\uDFFF]/.test(text[from])
                    ? from - 1
                    : from
                const right =
                  to < text.length && /[\uDC00-\uDFFF]/.test(text[to])
                    ? to + 1
                    : to
                return (
                  <div className='min-w-0' key={side}>
                    <p className='text-muted-foreground mb-2 text-xs'>
                      {label}
                    </p>
                    <pre className='max-h-72 overflow-auto text-xs [overflow-wrap:anywhere] whitespace-pre-wrap'>
                      {!text && t('Empty')}
                      {left > 0 ? '…' : ''}
                      {text.slice(left, start)}
                      {parts ? (
                        parts.map((part, i) => {
                          if (part.kind === 'same') return part.text
                          if (
                            (side === 'before') !==
                            (part.kind === 'removed')
                          ) {
                            return null
                          }
                          const partKey = `${part.kind}:${i}`
                          return (
                            <mark
                              key={partKey}
                              className='bg-primary/15 text-foreground decoration-primary font-semibold underline underline-offset-2'
                            >
                              {part.text}
                            </mark>
                          )
                        })
                      ) : (
                        <mark className='bg-primary/15 text-foreground'>
                          {text.slice(start, text.length - end)}
                        </mark>
                      )}
                      {text.slice(text.length - end, right)}
                      {right < text.length ? '…' : ''}
                    </pre>
                    {(left > 0 || right < text.length) && (
                      <details>
                        <summary className='min-h-11 cursor-pointer py-3 text-xs'>
                          {t('View details')}
                        </summary>
                        <pre className='max-h-72 overflow-auto text-xs [overflow-wrap:anywhere] whitespace-pre-wrap'>
                          {text}
                        </pre>
                      </details>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )
      })}
      {changes.length > 100 && (
        <p role='status'>{t('First 100 differences shown')}</p>
      )}
    </section>
  )
}

type PreviewSide =
  | { data: WorldbookPreviewResult; error?: never }
  | { data?: never; error: unknown }

function SideError({ label, error }: { label: string; error: unknown }) {
  return (
    <>
      <Alert variant='destructive'>
        <AlertDescription>
          {label} · {getServerErrorMessage(error)}
        </AlertDescription>
      </Alert>
      <RuleCheck error={error} />
    </>
  )
}

function BypassNotice({
  value,
  label,
}: {
  value: WorldbookPreviewResult
  label?: string
}) {
  const { t } = useTranslation()
  const reason = value.bypass_reason
  let message = ''
  if (reason === 'request_passthrough') {
    message = t('Adaptation cancelled. The original request was retained.')
  } else if (reason === 'failure_policy') {
    message = t('Worldbook failed and was skipped; the preset still runs.')
  } else if (reason) {
    message = t(
      'This request is outside the selected processing scope. Presets, worldbooks and regex rules do not run.'
    )
  }
  return (
    <>
      {value.preset_model_mismatch && (
        <p role='status' className='rounded-lg border p-3 text-sm'>
          {label && `${label} · `}
          {t(
            'The model did not match the preset filter. The preset was skipped.'
          )}
        </p>
      )}
      {message && (
        <p role='status' className='rounded-lg border p-3 text-sm'>
          {label && `${label} · `}
          {message}
        </p>
      )}
    </>
  )
}

function parseSample(input: string): Record<string, unknown> | undefined {
  if (!/^\s*[[{]/.test(input)) {
    return { messages: [{ role: 'user', content: input }] }
  }
  try {
    return JSON.parse(input)
  } catch {
    return undefined
  }
}

export function WorldbookPreview(props: {
  channelType?: number
  defaultModel?: string
  config: WorldbookConfig
  presetValue?: string
  comparePreset?: string
  savedPreset?: string
  selectedEntry?: PresetEntry
  sendRulesValue?: string
  adaptationScope?: string
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const [input, setInput] = useState('')
  const [traceText, setTraceText] = useState('')
  const traceId = useId()
  const [modelOverride, setModelOverride] = useState<string>()
  const sample = useMemo(() => parseSample(input), [input])
  const jsonModel = typeof sample?.model === 'string' ? sample.model : undefined
  const model = jsonModel ?? modelOverride ?? props.defaultModel ?? ''
  const modelId = useId()
  const inputId = useId()
  const [preferSaved, setPreferSaved] = useState(false)
  const canCompareOpening =
    !!props.comparePreset && props.comparePreset !== props.presetValue
  const canCompareSaved =
    !!props.savedPreset &&
    props.savedPreset !== props.presetValue &&
    props.savedPreset !== props.comparePreset
  const useSaved = canCompareSaved && (!canCompareOpening || preferSaved)
  const baselineLabel = useSaved
    ? t('Saved when the channel opened')
    : t('When the editor opened')
  const comparePreset = useSaved ? props.savedPreset : props.comparePreset
  const key = `${props.channelType}\0${JSON.stringify(props.config)}\0${props.presetValue ?? ''}\0${props.sendRulesValue ?? ''}\0${props.adaptationScope ?? ''}\0${input}\0${comparePreset ?? ''}\0${useSaved}\0${model}\0${traceText}`
  const revision = useMemo(() => ({ key, id: crypto.randomUUID() }), [key]).id
  const active = useRef<AbortController | null>(null)
  useEffect(
    () => () => {
      active.current?.abort()
    },
    [revision]
  )
  const preview = useMutation({
    mutationFn: async (snapshot: {
      signal: AbortSignal
      revision: string
      config: WorldbookConfig
      presetValue?: string
      sendRulesValue?: string
      sample?: Record<string, unknown>
      model: string
      traceText: string
      finalRequest?: boolean
      compare?: string
      adaptationScope?: string
    }) => {
      function parseJSON(value: string) {
        try {
          return JSON.parse(value)
        } catch {
          throw new Error(t('Invalid JSON'))
        }
      }
      if (!snapshot.sample) throw new Error(t('Invalid JSON'))
      if (!Array.isArray(snapshot.sample.messages)) {
        throw new Error(
          t('Paste plain text or a Chat Completions request with messages.')
        )
      }
      const { _sillytavern_context: context, ...request } = snapshot.sample
      if (!Object.hasOwn(request, 'model') && snapshot.model) {
        request.model = snapshot.model
      }
      const options = {
        sendRules: snapshot.sendRulesValue?.trim()
          ? parseJSON(snapshot.sendRulesValue)
          : undefined,
        context,
        draftRevision: snapshot.revision,
        traceText: snapshot.traceText || undefined,
        finalRequest: snapshot.finalRequest,
        channelType: props.channelType,
        adaptationScope: snapshot.adaptationScope,
        signal: snapshot.signal,
      }
      async function load(raw?: string): Promise<PreviewSide> {
        try {
          snapshot.signal.throwIfAborted()
          let preset: unknown
          if (raw?.trim()) {
            try {
              preset = JSON.parse(raw)
            } catch {
              throw new Error(t('The channel preset is not valid JSON.'))
            }
          }
          const data = await previewWorldbook(
            snapshot.config,
            request,
            preset,
            options
          )
          if (data?.draft_revision !== snapshot.revision) {
            throw new Error(t('Comparison unavailable'))
          }
          return { data }
        } catch (error) {
          markServerErrorHandled(error)
          return { error }
        }
      }
      const [current, before] = await Promise.all([
        load(snapshot.presetValue),
        snapshot.compare ? load(snapshot.compare) : undefined,
      ])
      snapshot.signal.throwIfAborted()
      return { revision: snapshot.revision, current, before }
    },
    onError: (error) => markServerErrorHandled(error),
    meta: { errorToast: false },
  })
  const run = (finalRequest?: boolean, compare?: string) => {
    active.current?.abort()
    active.current = new AbortController()
    preview.mutate({
      signal: active.current.signal,
      revision,
      config: props.config,
      presetValue: props.presetValue,
      sendRulesValue: props.sendRulesValue,
      sample,
      traceText,
      model: model.trim(),
      adaptationScope: props.adaptationScope,
      finalRequest,
      compare,
    })
  }
  const pending = preview.isPending && preview.variables.revision === revision
  const pair = preview.data?.revision === revision ? preview.data : undefined
  const result = pair?.current.data
  const before = pair?.before?.data
  const locations = useMemo(
    () =>
      findEntryText(result?.final_request, props.selectedEntry?.content ?? ''),
    [result, props.selectedEntry]
  )
  const reasons: Record<string, string> = {
    included: t('Included'),
    disabled: t('Disabled'),
    invalid: t('Invalid data'),
    needs_review: t('Needs confirmation'),
    no_match: t('No keyword match'),
    budget: t('Content limit reached'),
    duplicate: t('Duplicate content'),
    position_unavailable: t('Insertion position unavailable; entry skipped'),
  }
  const placementNames: Record<string, string> = {
    inherit: t('Follow preset worldbook markers'),
    system_prelude: t('System prelude'),
    before_last_user: t('Before the latest user message'),
    at_depth: t('At a fixed conversation depth'),
  }
  return (
    <div className='space-y-4'>
      <p className='text-muted-foreground text-sm'>
        {t(
          'Matching preview includes send rules and expanded entry text, before preset scripts. Final request preview also runs enabled local scripts. Neither preview contacts the model or downloads scripts.'
        )}
      </p>
      <FieldGroup className='gap-3'>
        <div className='grid min-w-0 gap-3 sm:grid-cols-2'>
          <Field>
            <FieldLabel htmlFor={modelId}>{t('Test model')}</FieldLabel>
            <Input
              id={modelId}
              className='text-foreground min-h-11 sm:min-h-8'
              readOnly={jsonModel !== undefined}
              value={model}
              onChange={(event) => setModelOverride(event.target.value)}
            />
            <FieldDescription>
              {jsonModel !== undefined
                ? t('Model from request JSON')
                : t('Used when the request JSON does not specify a model.')}
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor={traceId}>
              {t('Trace text (optional)')}
            </FieldLabel>
            <Input
              id={traceId}
              className='text-foreground min-h-11 sm:min-h-8'
              value={traceText}
              maxLength={256}
              onChange={(event) => setTraceText(event.target.value)}
            />
            <FieldDescription>
              {t(
                'Count exact text at each stage. This does not change the request.'
              )}
            </FieldDescription>
          </Field>
        </div>
        <Field>
          <FieldLabel htmlFor={inputId}>
            {t('Conversation or request JSON')}
          </FieldLabel>
          <Textarea
            id={inputId}
            rows={6}
            value={input}
            onChange={(event) => setInput(event.target.value)}
          />
        </Field>
      </FieldGroup>
      {(canCompareOpening || canCompareSaved) && (
        <Field className='gap-2'>
          {canCompareOpening && canCompareSaved ? (
            <>
              <p className='text-sm font-medium'>{t('Compare against')}</p>
              <ToggleGroup
                aria-label={t('Compare against')}
                value={[useSaved ? 'saved' : 'opening']}
                variant='outline'
                spacing={2}
                className='max-w-full flex-wrap [&_button[aria-pressed=true]]:underline [&_button[aria-pressed=true]]:underline-offset-4'
                onValueChange={(values) => {
                  if (values.length) setPreferSaved(values[0] === 'saved')
                }}
              >
                <ToggleGroupItem
                  value='opening'
                  className='h-auto min-h-11 max-w-full whitespace-normal'
                >
                  {t('When the editor opened')}
                </ToggleGroupItem>
                <ToggleGroupItem
                  value='saved'
                  className='h-auto min-h-11 max-w-full whitespace-normal'
                >
                  {t('Saved when the channel opened')}
                </ToggleGroupItem>
              </ToggleGroup>
            </>
          ) : (
            <p className='text-sm font-medium'>
              {t('Compare against')}: {baselineLabel}
            </p>
          )}
          <FieldDescription>
            {t(
              'Only the preset changes. Both previews use the same input, current worldbooks and send rules. Time and random values may differ.'
            )}
          </FieldDescription>
        </Field>
      )}
      <div className='flex flex-wrap gap-2 [&_button]:min-h-11'>
        <Button
          type='button'
          disabled={props.disabled || pending || !input.trim()}
          onClick={() => run()}
        >
          {pending && !preview.variables.finalRequest
            ? t('Testing...')
            : t('Run matching test')}
        </Button>
        <Button
          type='button'
          variant='outline'
          disabled={props.disabled || pending || !input.trim()}
          onClick={() => run(true)}
        >
          {pending &&
          preview.variables.finalRequest &&
          !preview.variables.compare
            ? t('Testing...')
            : t('Preview final request')}
        </Button>
        {(canCompareOpening || canCompareSaved) && (
          <Button
            type='button'
            variant='outline'
            disabled={props.disabled || pending || !input.trim()}
            onClick={() => run(true, comparePreset)}
          >
            {pending && preview.variables.compare
              ? t('Testing...')
              : t('Compare requests')}
          </Button>
        )}
        {pending && (
          <Button
            type='button'
            variant='outline'
            onClick={() => {
              active.current?.abort()
              preview.reset()
            }}
          >
            {t('Cancel preview')}
          </Button>
        )}
      </div>
      {preview.isError && preview.variables.revision === revision && (
        <>
          <Alert variant='destructive'>
            <AlertDescription>
              {getServerErrorMessage(preview.error)}
            </AlertDescription>
          </Alert>
          <RuleCheck error={preview.error} />
        </>
      )}
      {(preview.data || preview.variables?.signal.aborted) &&
        !pair &&
        !pending && (
          <p role='status' className='text-muted-foreground text-sm'>
            {t(
              'Preview is out of date. Run it again to check the current settings.'
            )}
          </p>
        )}
      {pair && !result && (
        <SideError label={t('Current edit')} error={pair.current.error} />
      )}
      {pair?.before && !before && (
        <SideError label={baselineLabel} error={pair.before.error} />
      )}
      {before && (
        <div className='flex min-w-0 flex-col gap-3 text-sm' aria-live='polite'>
          <p className='font-medium'>
            {baselineLabel} → {t('Current edit')}
          </p>
          <BypassNotice value={before} label={baselineLabel} />
          {result && <BypassNotice value={result} label={t('Current edit')} />}
          {result && (
            <RequestComparison
              before={before.final_request}
              after={result.final_request}
              baseline={baselineLabel}
            />
          )}
          <details open={!result}>
            <summary className='min-h-11 cursor-pointer py-3'>
              {baselineLabel} · {t('Final request preview (no model call)')}
            </summary>
            <HistoryCheck value={before.history} />
            <RuleCheck value={before.send_rules} />
            <pre className='max-h-80 overflow-auto text-xs [overflow-wrap:anywhere] whitespace-pre-wrap'>
              {before.final_request
                ? JSON.stringify(before.final_request, null, 2)
                : t('Comparison unavailable')}
            </pre>
          </details>
        </div>
      )}
      {result && (
        <div className='space-y-4' aria-live='polite'>
          <HistoryCheck value={result.history} />
          <RuleCheck value={result.send_rules} />
          {!before && <BypassNotice value={result} />}
          {!!result.final_request &&
            !result.preset_model_mismatch &&
            (!result.bypass_reason ||
              result.bypass_reason === 'failure_policy') &&
            props.selectedEntry &&
            !props.selectedEntry.marker && (
              <div className='flex flex-col gap-1 rounded-lg border p-3 text-sm break-words'>
                <strong>
                  {props.selectedEntry.name} ·{' '}
                  {props.selectedEntry.enabled ? t('Enabled') : t('Disabled')}
                </strong>
                {locations.length > 0 ? (
                  <>
                    <p>
                      {t(
                        'Matching text found. This does not prove which entry supplied it.'
                      )}
                    </p>
                    {locations.map((path) => (
                      <code className='break-all' key={path}>
                        {path}
                      </code>
                    ))}
                  </>
                ) : (
                  <p>
                    {t(
                      'No exact match. Macros or scripts may have changed the text.'
                    )}
                  </p>
                )}
              </div>
            )}
          {result.phase === 'before_scripts' && !result.bypass_reason && (
            <p role='status' className='rounded-lg border p-3 text-sm'>
              {t('Matching complete. Preset scripts did not run.')}
            </p>
          )}
          {result.phase !== 'before_scripts' &&
            result.placement_phase === 'before_scripts' && (
              <p role='status' className='rounded-lg border p-3 text-sm'>
                {t(
                  'Positions are before script processing. A script changed the messages, so final positions are not claimed.'
                )}
              </p>
            )}
          {!!result.final_request && (
            <div className='space-y-2'>
              <p className='text-sm font-medium'>
                {t('Final request preview (no model call)')}
              </p>
              <pre className='bg-muted/30 max-h-80 overflow-auto rounded-lg border p-3 text-xs [overflow-wrap:anywhere] whitespace-pre-wrap'>
                {JSON.stringify(result.final_request, null, 2)}
              </pre>
            </div>
          )}
          {[
            ...new Set(
              result.warnings
                .filter(
                  (warning) =>
                    warning !==
                    'Positions shown before preset scripts; scripts were not executed'
                )
                .map(worldbookWarningLabel)
            ),
          ].map((warning) => (
            <p key={warning} role='status' className='text-sm break-words'>
              {t(warning)}
            </p>
          ))}
          {result.placement && (
            <div className='bg-muted/30 rounded-lg border p-3 text-sm'>
              <p className='font-medium'>{t('Insertion position')}</p>
              <p className='text-muted-foreground mt-1 text-xs'>
                {placementNames[result.placement.mode] ?? result.placement.mode}
                {result.placement.fallback ? ` · ${t('Fallback applied')}` : ''}
              </p>
            </div>
          )}
          {result.entries.length > 0 && (
            <div className='divide-y rounded-lg border px-3'>
              {result.entries.map((entry) => (
                <div
                  key={`${entry.book_id}:${entry.id}`}
                  className='flex flex-wrap items-center justify-between gap-2 py-2 text-sm'
                >
                  <span className='min-w-0 break-words'>
                    {entry.order ? `#${entry.order} ` : ''}
                    {entry.name}
                  </span>
                  <span className='text-muted-foreground text-xs'>
                    {reasons[entry.reason] || entry.reason}
                    {entry.placement && (
                      <span className='ml-2'>
                        {t(
                          worldbookPositionLabels[entry.placement.mode] ||
                            'Insertion position'
                        )}
                        {` · ${t('Message position {{index}} ({{role}})', {
                          index: entry.placement.index + 1,
                          role: t(
                            placementRoleKeys[entry.placement.role] ?? 'System'
                          ),
                        })}`}
                        {entry.placement.fallback
                          ? ` · ${t('Fallback applied')}`
                          : ''}
                      </span>
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}
          <div className='space-y-2'>
            <div className='flex items-center justify-between'>
              <h3 className='text-sm font-medium'>
                {t('Background to include')}
              </h3>
              <CopyButton value={result.text} tooltip={t('Copy')} size='sm' />
            </div>
            <pre className='bg-muted/30 max-h-80 overflow-y-auto rounded-lg border p-3 font-sans text-sm [overflow-wrap:anywhere] whitespace-pre-wrap'>
              {result.text || t('No background will be added.')}
            </pre>
          </div>
        </div>
      )}
    </div>
  )
}
