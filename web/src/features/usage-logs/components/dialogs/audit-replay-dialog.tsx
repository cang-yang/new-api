import { useQuery } from '@tanstack/react-query'
/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/
import { AlertTriangle, Loader2, RotateCcw } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import {
  Sheet,
  SheetContent,
  SheetTitle,
  SheetDescription,
} from '@/components/ui/sheet'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'

import {
  executeBodyAuditReplay,
  previewBodyAuditReplay,
  getReplayHistory,
  getReplayResult,
  getReplayTargets,
  getReplayCapture,
} from '../../api'
import { summarizeReplayBody } from '../../lib/audit-replay'
import type {
  AuditReplayMode,
  AuditReplayPreview,
  AuditReplayReceipt,
  AuditReplayResult,
} from '../../types'
import { AuditPayload } from '../audit-workspace/payload'
import { ReplayComparison } from './replay-comparison'

function readableReason(reason?: string): string {
  return reason || 'unknown_reason'
}

function requestErrorMessage(reason: unknown): string {
  if (reason instanceof Error) {
    const responseMessage = (
      reason as Error & { response?: { data?: { message?: unknown } } }
    ).response?.data?.message
    if (typeof responseMessage === 'string' && responseMessage) {
      return responseMessage
    }
    return reason.message
  }
  return String(reason)
}

export function ReplayPreviewDetails(props: { preview: AuditReplayPreview }) {
  const { t } = useTranslation()
  const bodySummary = useMemo(
    () => summarizeReplayBody(props.preview.body),
    [props.preview.body]
  )

  if (!props.preview.available) {
    return (
      <div className='rounded-md border border-dashed px-3 py-3 text-xs'>
        <div className='font-medium'>
          {t('This replay mode is unavailable')}
        </div>
        <div className='text-muted-foreground mt-1 font-mono'>
          {t(readableReason(props.preview.unavailable_reason))}
        </div>
      </div>
    )
  }

  return (
    <div className='min-w-0 space-y-3 text-xs'>
      <div className='grid min-w-0 gap-1 rounded-md border p-3 font-mono'>
        <span>{props.preview.method || 'POST'}</span>
        {props.preview.historical_target &&
          props.preview.historical_target !== props.preview.target && (
            <span className='text-muted-foreground break-all'>
              {props.preview.historical_target}
            </span>
          )}
        <span className='break-all'>{props.preview.target || '—'}</span>
      </div>
      {(props.preview.differences?.length ?? 0) > 0 && (
        <div>
          <div className='mb-1.5 font-medium'>{t('Replay differences')}</div>
          <ul className='text-muted-foreground list-disc space-y-1 pl-5'>
            {props.preview.differences?.map((difference) => (
              <li key={`${difference.path}-${difference.change}`}>
                <span className='text-foreground font-mono'>
                  {difference.path}
                </span>{' '}
                · {t(difference.change)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {bodySummary && (
        <div>
          <div className='mb-1.5 font-medium'>{t('Request body summary')}</div>
          <pre className='bg-muted/35 max-h-44 max-w-full overflow-auto rounded-md border p-3 font-mono text-[11px] break-words whitespace-pre-wrap'>
            {bodySummary}
          </pre>
        </div>
      )}
      <div className='border-destructive/30 bg-destructive/5 rounded-md border p-3'>
        <div className='text-destructive mb-1.5 flex items-center gap-1.5 font-medium'>
          <AlertTriangle className='size-3.5' aria-hidden='true' />
          {t('Replay risks')}
        </div>
        <ul className='text-muted-foreground list-disc space-y-1 pl-5'>
          {props.preview.risks?.map((risk) => (
            <li key={risk}>{t(risk)}</li>
          ))}
        </ul>
      </div>
    </div>
  )
}

function ResultPanel(props: { result: AuditReplayResult }) {
  const { t } = useTranslation()
  return (
    <div className='space-y-2 rounded-md border p-3 text-xs'>
      <div className='flex flex-wrap gap-x-4 gap-y-1 font-mono'>
        <span>
          {t('State')}: {t(props.result.state)}{' '}
          {props.result.id && `· #${props.result.id}`}
        </span>
        <span>HTTP {props.result.response_status || '—'}</span>
      </div>
      {props.result.replay_request_id && (
        <div>
          {t('Replay request ID')}:{' '}
          <code className='break-all'>{props.result.replay_request_id}</code>
        </div>
      )}
      {props.result.idempotent_replay && (
        <div className='text-amber-700 dark:text-amber-300'>
          {t(
            'This confirmation was already used; the existing result was returned without sending again'
          )}
        </div>
      )}
      {props.result.error && (
        <div className='text-destructive break-words'>
          {t(props.result.error)}
        </div>
      )}
    </div>
  )
}

export function AuditReplayDialog(props: {
  open: boolean
  onOpenChange: (open: boolean) => void
  requestId: string
  attemptId: number
  initialMode?: AuditReplayMode
  channelLabel?: string
  standalone?: boolean
  clientTest?: boolean
  summary?: string
  preferredChannel?: number
  origin?: 'chats' | 'common'
}) {
  const { t } = useTranslation()
  const [selected, setSelected] = useState<AuditReplayPreview>()
  const [selectedMode, setSelectedMode] = useState<AuditReplayMode>(
    props.clientTest ? 'client_pinned' : (props.initialMode ?? 'exact_upstream')
  )
  const [chosen, setChosen] = useState<number>()
  const [override, setOverride] = useState('')
  const [showInput, setShowInput] = useState(false)
  const operator = useAuthStore((s) => s.auth.user?.id)
  const choices = useQuery({
    queryKey: ['audit-replay-targets', operator, props.requestId],
    queryFn: () => getReplayTargets(props.requestId),
    enabled: !!props.clientTest && props.open,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  })
  const input = useQuery({
    queryKey: ['audit-replay-input', operator, props.requestId],
    queryFn: () => getReplayCapture(props.requestId, 'original_request'),
    enabled: !!props.clientTest && showInput,
    retry: false,
    gcTime: 0,
  })
  const target = choices.data?.channels.find(
    (ch) =>
      ch.id ===
      (chosen ?? props.preferredChannel ?? choices.data.original_channel_id)
  )
  const targetId = target?.id
  const needsModel =
    !!props.clientTest && !target?.accepts_original && !override
  const [revision, setRevision] = useState(0)
  const [historyRevision, setHistoryRevision] = useState(0)
  const [history, setHistory] = useState<AuditReplayReceipt[]>([])
  const [historyError, setHistoryError] = useState('')
  const [baseline, setBaseline] = useState<AuditReplayResult>()
  const [count, setCount] = useState(1)
  const [progress, setProgress] = useState(0)
  const locked = useRef(false)
  const stop = useRef(false)
  const generation = useRef(0)
  const readGeneration = useRef(0)
  const [loading, setLoading] = useState(false)
  const [executing, setExecuting] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<AuditReplayResult | null>(null)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!props.open) return
    if (props.clientTest && (!targetId || needsModel)) {
      setSelected(undefined)
      setLoading(false)
      return
    }
    const epoch = ++generation.current
    setLoading(true)
    setError('')
    setSelected(undefined)
    void (
      props.clientTest && targetId
        ? previewBodyAuditReplay(props.requestId, 0, 'client_pinned', {
            target_channel_id: targetId,
            model_override: override,
          })
        : previewBodyAuditReplay(props.requestId, props.attemptId, selectedMode)
    )
      .then((p) => {
        if (generation.current === epoch) setSelected(p)
      })
      .catch((e) => {
        if (generation.current === epoch) setError(requestErrorMessage(e))
      })
      .finally(() => {
        if (generation.current === epoch) setLoading(false)
      })
    return () => {
      generation.current = epoch + 1
      readGeneration.current = -epoch
      stop.current = true
    }
  }, [
    props.attemptId,
    props.open,
    props.requestId,
    selectedMode,
    revision,
    props.clientTest,
    targetId,
    override,
    needsModel,
  ])
  useEffect(() => {
    if (!props.open) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try {
        const rows = await getReplayHistory(props.requestId)
        if (active) {
          setHistory(rows)
          setHistoryError('')
          if (
            rows.some(
              (r) =>
                r.state === 'executing' && Date.now() - r.consumed_at < 150000
            )
          ) {
            timer = setTimeout(load, 3000)
          }
        }
      } catch (e) {
        if (active) setHistoryError(requestErrorMessage(e))
      }
    }
    void load()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [props.open, props.requestId, historyRevision])
  const read = async (id: number, asBaseline = false) => {
    const version = ++readGeneration.current
    try {
      const item = await getReplayResult(props.requestId, id)
      if (readGeneration.current !== version) return
      if (asBaseline) setBaseline(item)
      else {
        setResult(item)
        setBaseline(undefined)
      }
    } catch (e) {
      if (readGeneration.current === version) setError(requestErrorMessage(e))
    }
  }

  useEffect(() => {
    if (!props.open) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [props.open])

  const expiresInSeconds = selected?.expires_at
    ? Math.max(0, Math.floor((selected.expires_at - now) / 1000))
    : null
  const expired = expiresInSeconds === 0

  const execute = async () => {
    if (locked.current || !selected?.confirmation_token || expired) return
    locked.current = true
    stop.current = false
    const epoch = generation.current
    const times = selected.repeatable ? count : 1
    setExecuting(true)
    setError('')
    setBaseline(undefined)
    try {
      for (let i = 0; i < times; i++) {
        if (stop.current || epoch !== generation.current) break
        setProgress(i + 1)
        const preview =
          i === 0
            ? selected
            : await previewBodyAuditReplay(
                props.requestId,
                props.attemptId,
                selectedMode
              )
        if (stop.current || epoch !== generation.current) break
        if (
          !preview.confirmation_token ||
          !preview.available ||
          (i > 0 &&
            (!preview.repeatable ||
              preview.body_digest !== selected.body_digest ||
              preview.channel_revision !== selected.channel_revision ||
              preview.target !== selected.target))
        ) {
          throw new Error(
            t(
              'Replay configuration changed. Refresh the preview before continuing.'
            )
          )
        }
        const item = await executeBodyAuditReplay(
          props.requestId,
          preview.confirmation_token
        )
        if (epoch !== generation.current) break
        setResult({
          ...item,
          mode: item.mode ?? selectedMode,
          attempt_id: item.attempt_id ?? props.attemptId,
        })
        setHistoryRevision((n) => n + 1)
        if (
          item.state !== 'completed' ||
          item.response_complete === false ||
          item.response_truncated
        ) {
          break
        }
      }
    } catch (reason) {
      if (epoch === generation.current) {
        setError(
          `${requestErrorMessage(reason)} · ${t('Check run history before sending again.')}`
        )
      }
    } finally {
      locked.current = false
      setExecuting(false)
      setHistoryRevision((n) => n + 1)
    }
  }

  let previewContent: React.ReactNode = null
  if (loading) {
    previewContent = (
      <div className='text-muted-foreground flex min-h-32 items-center justify-center gap-2 text-sm'>
        <Loader2 className='size-4 animate-spin' />{' '}
        {t('Preparing replay preview')}
      </div>
    )
  } else if (selected) {
    previewContent = <ReplayPreviewDetails preview={selected} />
  }

  const Root = props.clientTest ? Sheet : AlertDialog
  const visibleHistory = history.filter(
    (r) => !props.clientTest || r.mode === 'client_pinned'
  )
  let sendLabel = t('Confirm and send real upstream request')
  if (props.clientTest) {
    sendLabel = t('Run once on {{channel}}', { channel: target?.name ?? '—' })
  } else if (count === 3 && selected?.repeatable) {
    sendLabel = t('Confirm and send up to 3 paid requests')
  }
  const Content = props.clientTest ? SheetContent : AlertDialogContent
  const Title = props.clientTest ? SheetTitle : AlertDialogTitle
  const Description = props.clientTest
    ? SheetDescription
    : AlertDialogDescription
  return (
    <Root open={props.open} onOpenChange={props.onOpenChange}>
      <Content
        className={
          props.clientTest
            ? 'h-dvh w-full gap-0 sm:w-[min(90vw,76rem)] sm:max-w-none'
            : 'flex max-h-[94dvh] w-[calc(100vw-1.5rem)] !max-w-[88rem] grid-rows-none flex-col gap-0 overflow-hidden !p-0'
        }
      >
        <AlertDialogHeader className='shrink-0 grid-cols-[2.5rem_minmax(0,1fr)] place-items-start px-4 pt-4 pb-3 text-left sm:px-6 sm:pt-6'>
          <AlertDialogMedia className='row-span-2 mb-0'>
            <RotateCcw aria-hidden='true' />
          </AlertDialogMedia>
          <Title className='col-start-2'>
            {props.clientTest
              ? t('Replay this client request')
              : t('Replay and compare')}
          </Title>
          <Description className='col-start-2 min-w-0 break-all'>
            {props.requestId} {props.channelLabel && ` · ${props.channelLabel}`}
            {!props.standalone && (
              <a
                className='ml-2 underline'
                target='_blank'
                rel='noreferrer'
                href={`/usage-logs/replay?${new URLSearchParams({ request: props.requestId, attempt: String(props.attemptId), mode: selectedMode, ...(props.clientTest ? { view: 'client', origin: props.origin ?? 'common', ...(targetId ? { channel: String(targetId) } : {}) } : {}) })}`}
              >
                {t('Open in new tab')}
              </a>
            )}
          </Description>
        </AlertDialogHeader>
        <div
          data-slot='audit-replay-scroll-area'
          className='min-h-0 min-w-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto px-4 pb-4 sm:px-6'
        >
          {props.clientTest && (
            <>
              {props.summary && <p className='line-clamp-2'>{props.summary}</p>}
              <Button
                variant='link'
                aria-expanded={showInput}
                onClick={() => setShowInput(!showInput)}
              >
                {t('View original client request')}
              </Button>
              {showInput && (
                <div className='flex h-72 flex-col'>
                  {input.data ? (
                    <AuditPayload capture={input.data} />
                  ) : (
                    t(
                      input.isPending
                        ? 'Loading...'
                        : 'No capture available for comparison'
                    )
                  )}
                </div>
              )}
              {choices.isPending && <p role='status'>{t('Loading...')}</p>}
              {choices.error && (
                <p role='alert'>
                  {t(requestErrorMessage(choices.error))}{' '}
                  <Button variant='link' onClick={() => void choices.refetch()}>
                    {t('Retry')}
                  </Button>
                </p>
              )}
              {choices.data && (
                <FieldGroup>
                  <Field>
                    <FieldLabel htmlFor='replay-target'>
                      {t('Test channel')}
                    </FieldLabel>
                    <Combobox
                      id='replay-target'
                      disabled={executing}
                      placeholder={t('Select a channel')}
                      options={choices.data.channels.map((ch) => ({
                        value: String(ch.id),
                        label: [
                          `${ch.name} #${ch.id}`,
                          ch.id === choices.data.original_channel_id &&
                            t('Original channel'),
                        ]
                          .filter(Boolean)
                          .join(' · '),
                      }))}
                      value={targetId ? String(targetId) : null}
                      onValueChange={(v) => {
                        setSelected(undefined)
                        setChosen(Number(v))
                        setOverride('')
                        setResult(null)
                        setBaseline(undefined)
                        setError('')
                      }}
                    />
                    {!choices.data.channels.length && (
                      <p>{t('No eligible channels for the original key')}</p>
                    )}
                  </Field>
                  {target && !target.accepts_original && (
                    <Field>
                      <FieldLabel htmlFor='replay-model'>
                        {t(
                          'Target does not accept {{model}}. Choose a model for this run.',
                          { model: choices.data.model }
                        )}
                      </FieldLabel>
                      <Combobox
                        id='replay-model'
                        disabled={executing}
                        options={(target.models ?? []).map((m) => ({
                          value: m,
                          label: m,
                        }))}
                        value={override || null}
                        onValueChange={(v) => {
                          setSelected(undefined)
                          setResult(null)
                          setBaseline(undefined)
                          setOverride(v ?? '')
                        }}
                      />
                    </Field>
                  )}
                </FieldGroup>
              )}
            </>
          )}
          {!props.clientTest && (
            <div className='flex flex-wrap gap-2'>
              {(
                ['exact_upstream', 'client_pinned', 'client_level'] as const
              ).map((mode) => (
                <Button
                  key={mode}
                  type='button'
                  size='sm'
                  variant={
                    (result?.mode ?? selectedMode) === mode
                      ? 'default'
                      : 'outline'
                  }
                  aria-pressed={(result?.mode ?? selectedMode) === mode}
                  disabled={executing}
                  onClick={() => {
                    setSelectedMode(mode)
                    setSelected(undefined)
                    setResult(null)
                    setBaseline(undefined)
                    setCount(1)
                    setRevision((n) => n + 1)
                  }}
                >
                  {
                    {
                      exact_upstream: t('Resend captured upstream input'),
                      client_pinned: t('Test current preset on this channel'),
                      client_level: t('Replay using live routing'),
                    }[mode]
                  }
                </Button>
              ))}
            </div>
          )}
          <p className='text-muted-foreground text-sm'>
            {
              {
                exact_upstream: t(
                  'Same upstream body; no preset processing. Provider charges may apply.'
                ),
                client_pinned: t(
                  'Original client input, current preset, selected channel only. Normal token charges apply.'
                ),
                client_level: t(
                  'Original client input and current routing. May switch channels, affect cooldowns and incur charges.'
                ),
              }[result?.mode ?? selectedMode]
            }
          </p>
          {!result &&
            (!props.clientTest || loading || selected?.available === false) &&
            previewContent}
          {props.clientTest && override && (
            <p>
              {choices.data?.model} → {override}
            </p>
          )}
          {selected?.repeatable && !result && (
            <div className='flex gap-2'>
              {[1, 3].map((n) => (
                <Button
                  size='sm'
                  key={n}
                  disabled={executing}
                  aria-pressed={n === count}
                  variant={n === count ? 'secondary' : 'outline'}
                  onClick={() => setCount(n)}
                >
                  {t('Run {{count}} time(s)', { count: n })}
                </Button>
              ))}
            </div>
          )}
          {selected?.available && expiresInSeconds != null && !result && (
            <div
              className={cn(
                'text-xs',
                expired ? 'text-destructive' : 'text-muted-foreground'
              )}
            >
              {expired
                ? t('Confirmation expired')
                : t('One-time confirmation expires in {{seconds}} seconds', {
                    seconds: expiresInSeconds,
                  })}
            </div>
          )}
          {result && (
            <>
              <ResultPanel result={result} />
              <ReplayComparison
                key={result.id ?? result.replay_request_id}
                requestId={props.requestId}
                result={result}
                baseline={baseline}
              />
            </>
          )}
          <details
            className='rounded-lg border p-3'
            open={result || props.clientTest ? undefined : true}
          >
            <summary className='cursor-pointer text-sm font-medium'>
              {t('Recent replay runs')} · {visibleHistory.length}
            </summary>
            <Button
              size='sm'
              variant='link'
              onClick={() => setHistoryRevision((n) => n + 1)}
            >
              {t('Refresh history')}
            </Button>
            {historyError && <p role='alert'>{historyError}</p>}
            {visibleHistory.map((r) => (
              <div
                key={r.id}
                className='flex flex-wrap items-center gap-2 border-t py-1 text-xs'
              >
                <Button
                  size='sm'
                  variant='ghost'
                  disabled={executing}
                  onClick={() => void read(r.id)}
                >
                  #{r.id} ·{' '}
                  {r.target_channel_name &&
                    `${r.target_channel_name} #${r.target_channel_id} · `}
                  {r.model_override && `${r.model_override} · `}
                  {
                    {
                      exact_upstream: t('Resend captured upstream input'),
                      client_pinned: t('Test current preset on this channel'),
                      client_level: t('Replay using live routing'),
                    }[r.mode]
                  }
                </Button>
                <span>
                  {r.state === 'executing' &&
                  Date.now() - r.consumed_at > 150000
                    ? t('Outcome unknown')
                    : t(r.state)}{' '}
                  · HTTP {r.response_status || '—'}
                </span>
                {result &&
                  result.id !== r.id &&
                  (r.mode === 'exact_upstream') ===
                    (result.mode === 'exact_upstream') &&
                  r.state !== 'executing' && (
                    <Button
                      disabled={executing}
                      size='sm'
                      variant='link'
                      onClick={() => void read(r.id, true)}
                    >
                      {t('Use as baseline')}
                    </Button>
                  )}
              </div>
            ))}
            {baseline && (
              <Button
                size='sm'
                variant='outline'
                onClick={() => setBaseline(undefined)}
              >
                {t('Compare with original record')}
              </Button>
            )}
          </details>
          {executing && (
            <p role='status'>
              {t('Running {{current}} of {{total}}', {
                current: progress,
                total: selected?.repeatable ? count : 1,
              })}
            </p>
          )}
          {error && <div className='text-destructive text-xs'>{error}</div>}
        </div>
        <AlertDialogFooter className='mx-0 mb-0 shrink-0 flex-wrap rounded-b-xl border-t p-3 sm:p-4'>
          {props.clientTest ? (
            <Button variant='outline' onClick={() => props.onOpenChange(false)}>
              {t('Close')}
            </Button>
          ) : (
            <AlertDialogCancel>{t('Close')}</AlertDialogCancel>
          )}
          {executing && count > 1 && (
            <Button
              onClick={() => {
                stop.current = true
              }}
              variant='outline'
            >
              {t('Stop remaining runs')}
            </Button>
          )}
          {!executing && (result || expired || error) && (
            <Button
              variant='outline'
              onClick={() => {
                if (result?.mode) setSelectedMode(result.mode)
                setResult(null)
                setBaseline(undefined)
                setSelected(undefined)
                setRevision((n) => n + 1)
              }}
            >
              {t('Prepare another replay')}
            </Button>
          )}
          {!result && (
            <AlertDialogAction
              variant='destructive'
              disabled={
                !selected?.available ||
                !selected.confirmation_token ||
                expired ||
                executing
              }
              onClick={execute}
            >
              {executing && <Loader2 className='size-4 animate-spin' />}
              {sendLabel}
            </AlertDialogAction>
          )}
        </AlertDialogFooter>
      </Content>
    </Root>
  )
}
