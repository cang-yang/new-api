/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Dialog } from '@/components/dialog'
import { Button } from '@/components/ui/button'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { getServerErrorMessage } from '@/lib/server-error-message'
import { useAuthStore } from '@/stores/auth-store'

import { getReplayTargets } from '../../api'
import { modeLabels } from '../../lib/audit-replay'
import type { AuditReplayMode, AuditReplayPreview } from '../../types'
import { ReplayComparison } from './replay-comparison'
import { ReplayHistory } from './replay-history'
import { ReplayPlanFields, ReplayReason } from './replay-plan'
import { type ReplayPlan, useReplayRun } from './use-replay-run'

type Props = {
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
}

export function ReplayPreviewDetails({
  preview: p,
}: {
  preview: AuditReplayPreview
}) {
  const { t } = useTranslation()
  if (!p.available) {
    return (
      <ReplayReason
        reason={p.unavailable_reason || 'This replay mode is unavailable'}
      />
    )
  }
  return (
    <section className='bg-muted/40 flex min-w-0 flex-col gap-2 rounded-lg border p-3 text-sm'>
      <strong>{t('Replay risks')}</strong>
      <ul className='list-disc pl-5'>
        {p.risks?.map((r) => (
          <li key={r}>{t(r)}</li>
        ))}
      </ul>
      <details>
        <summary className='cursor-pointer'>{t('Replay differences')}</summary>
        <p className='font-mono text-xs break-all'>
          {p.method} {p.target}
        </p>
        {p.differences?.map((d) => (
          <div key={d.path} className='text-muted-foreground text-xs'>
            {d.path} · {t(d.change)}
          </div>
        ))}
        {p.body != null && (
          <pre className='max-h-72 overflow-auto rounded-md border p-2 text-xs break-all whitespace-pre-wrap'>
            {JSON.stringify(p.body, null, 2)}
          </pre>
        )}
      </details>
    </section>
  )
}

export function AuditReplayDialog(props: Props) {
  const operator = useAuthStore((s) => s.auth.user?.id)
  if (!props.open) return null
  return (
    <ReplayWorkspace
      key={`${operator}:${props.requestId}:${props.attemptId}`}
      {...props}
    />
  )
}

function ReplayWorkspace(props: Props) {
  const { t } = useTranslation()
  const operator = useAuthStore((s) => s.auth.user?.id)
  const choices = useQuery({
    queryKey: ['audit-replay-targets', operator, props.requestId],
    queryFn: () => getReplayTargets(props.requestId),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const [custom, setCustom] = useState<ReplayPlan>()
  const [now, setNow] = useState(Date.now)
  const run = useReplayRun(props.requestId)
  const { prepared, result, busy } = run
  const summaryRef = useRef<HTMLElement>(null)
  const outcomeRef = useRef<HTMLElement>(null)
  useEffect(() => {
    if (prepared) summaryRef.current?.focus()
    if (result) outcomeRef.current?.focus()
  }, [prepared, result])
  const data = choices.data
  const initialChannel = props.preferredChannel ?? data?.original_channel_id
  const plan: ReplayPlan = custom ?? {
    mode:
      props.initialMode ??
      (props.clientTest ? 'client_pinned' : 'exact_upstream'),
    attempt: props.attemptId || data?.final_attempt_id || 0,
  }
  const target = plan.target ?? {
    target_channel_id: initialChannel ?? 0,
    model_override: '',
  }
  const pinned = plan.mode === 'client_pinned'
  const channel = data?.channels.find((c) => c.id === target.target_channel_id)
  const text = target.user_text
  const canCheck =
    !pinned ||
    (!data?.unavailable_reason &&
      !!channel &&
      (channel.accepts_original || !!target.model_override) &&
      (text === undefined ||
        (!!text.trim() && new TextEncoder().encode(text).length <= 65536)))
  const preview = prepared?.preview
  useEffect(() => {
    if (!preview?.expires_at) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [preview])
  const expired = !!preview?.expires_at && preview.expires_at <= now
  const check = () =>
    void run.check({
      mode: plan.mode,
      attempt: plan.mode === 'exact_upstream' ? plan.attempt : 0,
      target: pinned ? target : undefined,
    })
  const sending = busy === 'sending'
  let sendLabel = t('Confirm and send real upstream request')
  if (pinned && channel) {
    sendLabel = t('Run once on {{channel}}', { channel: channel.name })
  }
  if (preview?.repeatable && run.count === 3) {
    sendLabel = t('Confirm and send up to 3 paid requests')
  }
  const params = new URLSearchParams({
    request: props.requestId,
    attempt: String(plan.attempt),
    mode: plan.mode,
    origin: props.origin ?? 'common',
    ...(target.target_channel_id
      ? { channel: String(target.target_channel_id) }
      : {}),
  })
  const footer = (
    <>
      <Button variant='outline' onClick={() => props.onOpenChange(false)}>
        {t('Close')}
      </Button>
      {sending && run.count > 1 && (
        <Button variant='outline' disabled={run.stopping} onClick={run.stop}>
          {t('Stop remaining runs')}
        </Button>
      )}
      {busy && (
        <span role='status' className='self-center text-sm'>
          {sending
            ? t('Running {{current}} of {{total}}', {
                current: run.progress,
                total: run.count,
              })
            : t(
                busy === 'checking' ? 'Preparing replay preview' : 'Loading...'
              )}
        </span>
      )}
      {!busy && (result || run.pending) && (
        <Button variant='outline' onClick={run.reset}>
          {t('Prepare another replay')}
        </Button>
      )}
      {!busy &&
        !result &&
        !run.pending &&
        (preview?.available && !expired ? (
          <Button
            key='execute'
            disabled={!preview.confirmation_token}
            onClick={() => void run.send()}
          >
            {sendLabel}
          </Button>
        ) : (
          <Button key='check' disabled={!canCheck} onClick={check}>
            {t('Check before sending')}
          </Button>
        ))}
    </>
  )
  return (
    <Dialog
      open
      onOpenChange={props.onOpenChange}
      title={t('Replay and compare')}
      description={
        <>
          <span className='break-all'>{props.requestId}</span>
          {props.channelLabel && ` · ${props.channelLabel}`}
          {!props.standalone &&
            !target.model_override &&
            text === undefined && (
              <a
                className='ml-2 underline'
                href={`/usage-logs/replay?${params}`}
                target='_blank'
                rel='noreferrer'
              >
                {t('Open in new tab')}
              </a>
            )}
        </>
      }
      contentClassName='max-h-[94dvh] overflow-hidden sm:max-w-[min(86rem,96vw)]'
      headerClassName='pr-8'
      footerClassName='flex-wrap sm:py-3'
      footer={footer}
    >
      <div
        className='flex min-w-0 flex-col gap-4'
        key={result ? 'result' : 'setup'}
      >
        {sending && (
          <p role='status'>
            {t(
              'Closing does not cancel a sent request. Check history for the result.'
            )}
          </p>
        )}
        {run.error && (
          <div className='text-destructive text-sm break-words' role='alert'>
            {t(run.error)}
          </div>
        )}
        {run.pending && (
          <div className='flex flex-wrap items-center gap-2 text-sm'>
            #{run.pending} · {t('Check run history before sending again.')}
            <Button
              size='sm'
              variant='outline'
              disabled={!!busy}
              onClick={() => {
                if (run.pending) void run.read(run.pending)
              }}
            >
              {t('Refresh history')}
            </Button>
          </div>
        )}
        {!result && !run.pending && (
          <div className='grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]'>
            <div className='flex min-w-0 flex-col gap-3'>
              {props.summary && (
                <p className='line-clamp-2 break-words'>{props.summary}</p>
              )}
              <ReplayPlanFields
                requestId={props.requestId}
                plan={{ ...plan, target }}
                data={data}
                loading={choices.isPending}
                error={choices.error}
                retry={() => void choices.refetch()}
                disabled={!!busy}
                change={(next) => {
                  run.reset()
                  setCustom(next)
                }}
              />
            </div>
            <aside
              ref={summaryRef}
              tabIndex={-1}
              className='flex min-w-0 flex-col gap-3 rounded-xl border p-4 text-sm break-words outline-none has-[section]:max-lg:order-first'
            >
              <strong>
                {t(
                  preview?.available
                    ? 'Review this run before confirming'
                    : 'This replay'
                )}
              </strong>
              {pinned && !channel && !!data?.channels.length && (
                <p>{t('Select a channel to continue')}</p>
              )}
              <p>
                {t(modeLabels[plan.mode])}
                {pinned && ` · ${channel?.name || t('Select a channel')}`}
              </p>
              {!pinned && preview?.target && <code>{preview.target}</code>}
              {pinned && (
                <p>
                  {data?.model}
                  {target.model_override && ` → ${target.model_override}`}
                </p>
              )}
              {pinned && text !== undefined && (
                <div>
                  {t('Edited client input')}
                  <pre className='max-h-36 overflow-auto text-xs whitespace-pre-wrap'>
                    {text}
                  </pre>
                </div>
              )}
              {!preview && !busy && (
                <p className='text-muted-foreground'>
                  {t(
                    'Checking does not call a model. Only confirmation sends a request.'
                  )}
                </p>
              )}
              {preview && <ReplayPreviewDetails preview={preview} />}
              {pinned && preview?.available && (
                <p className='text-xs'>
                  {t(
                    'Sending once may invoke multiple stages on a composite channel.'
                  )}
                </p>
              )}
              {preview?.repeatable && (
                <ToggleGroup
                  variant='outline'
                  spacing={2}
                  aria-label={t('Run count')}
                  value={[String(run.count)]}
                  onValueChange={(v) => {
                    if (v[0]) run.setCount(Number(v[0]))
                  }}
                >
                  {[1, 3].map((n) => (
                    <ToggleGroupItem value={String(n)} key={n}>
                      {t('Run {{count}} time(s)', { count: n })}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              )}
              {expired && <p role='alert'>{t('Confirmation expired')}</p>}
            </aside>
          </div>
        )}
        {result && (
          <>
            <section
              ref={outcomeRef}
              tabIndex={-1}
              className='flex flex-wrap items-center gap-3 rounded-lg border p-3 text-sm break-all outline-none'
            >
              <strong>
                #{result.id} · {t(result.state)}
              </strong>
              {result.mode && <span>{t(modeLabels[result.mode])}</span>}
              {result.target_channel_name && (
                <span>
                  {result.target_channel_name} #{result.target_channel_id}
                </span>
              )}
              {(result.model_override || result.request_model) && (
                <span>{result.model_override || result.request_model}</span>
              )}
              {!!result.response_status && (
                <span>HTTP {result.response_status}</span>
              )}
              {result.replay_request_id && (
                <code>{result.replay_request_id}</code>
              )}
              {result.idempotent_replay &&
                t(
                  'This confirmation was already used; the existing result was returned without sending again'
                )}
              {result.error && (
                <span className='text-destructive'>{t(result.error)}</span>
              )}
              {result.state === 'executing' && result.id && (
                <Button
                  disabled={!!busy}
                  variant='outline'
                  onClick={() => {
                    if (result.id) void run.read(result.id)
                  }}
                >
                  {t('Refresh history')}
                </Button>
              )}
            </section>
            {result.state !== 'executing' && (
              <ReplayComparison
                key={result.id}
                requestId={props.requestId}
                result={result}
                baseline={run.baseline}
              />
            )}
          </>
        )}
        <ReplayHistory
          rows={run.history.data ?? []}
          busy={!!busy}
          loading={run.history.isPending}
          error={
            run.history.error ? getServerErrorMessage(run.history.error) : ''
          }
          refresh={() => void run.history.refetch()}
          read={run.read}
          result={result}
          baseline={run.baseline}
          clear={run.clearBaseline}
        />
      </div>
    </Dialog>
  )
}
