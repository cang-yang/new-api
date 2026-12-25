import { ArrowDown01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'

import { StatusBadge, type StatusVariant } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { policyLabel } from '@/features/system-settings/request-policies/policy-label'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

import type { UsageLog } from '../data/schema'
import {
  reviewAttemptLabel,
  reviewAttemptDetails,
} from '../lib/audit-workspace'
import { failureLabel } from '../lib/failure-label'
import { requestOutcome } from '../lib/recovery'

export function RetrySummary(props: {
  log: UsageLog
  expanded?: boolean
  toggle?: () => void
}) {
  const { t } = useTranslation()
  const { last, retries, workflow } = requestOutcome(props.log)
  if (!last) return null
  let title = failureLabel(t, last.category)
  let variant: StatusVariant = 'danger'
  if (last.result === 'success') {
    title = retries ? t('Recovered on retry') : t('Success')
    variant = 'success'
  } else if (last.result === 'scheduled') {
    title = t('Retry outcome unknown')
    variant = 'warning'
  } else if (last.result === 'disconnected') {
    variant = 'neutral'
  } else if (retries) title = t('Retry failed')
  if (workflow?.outcome && last.result !== 'disconnected') {
    title = t(`review_outcome_${workflow.outcome}`)
    if (workflow.outcome === 'fallback') variant = 'warning'
  }
  const badge = (
    <StatusBadge label={title} variant={variant} size='sm' copyable={false} />
  )
  if (
    !props.toggle ||
    (!retries && !workflow?.attempts?.length && last.result === 'success')
  ) {
    return badge
  }
  return (
    <Button
      type='button'
      variant='ghost'
      size='sm'
      className='h-auto max-w-full flex-wrap justify-start gap-1 px-0 py-1 whitespace-normal'
      aria-expanded={props.expanded}
      onClick={props.toggle}
    >
      <HugeiconsIcon
        icon={ArrowDown01Icon}
        aria-hidden
        data-icon='inline-start'
        className={props.expanded ? 'rotate-180' : ''}
      />
      <span
        className='data-[result=danger]:text-destructive data-[result=success]:text-success data-[result=warning]:text-warning'
        data-result={variant}
      >
        {title}
      </span>
      {retries > 0 && (
        <span className='text-muted-foreground'>
          {t('Retry Times')} {retries}
        </span>
      )}
    </Button>
  )
}

export function RetryTimeline({ log }: { log: UsageLog }) {
  const { t, i18n } = useTranslation()
  const { workflow, last } = requestOutcome(log)
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  if (!last) return null
  const style =
    'grid min-w-0 items-baseline gap-x-4 gap-y-1 py-2 @lg:grid-cols-[8rem_minmax(0,1fr)_minmax(0,1fr)] [overflow-wrap:anywhere]'
  return (
    <ol
      aria-label={t('Execution details')}
      className='divide-border bg-muted/30 @container grid min-w-0 divide-y rounded-lg px-3 text-sm whitespace-normal'
    >
      {workflow?.attempts?.length
        ? workflow.attempts.map((step) => (
            <li className={style} key={`${step.stage}:${step.attempt}`}>
              <span className='font-medium'>
                {step.stage === 'draft' ? 'A' : 'B'} ·{' '}
                {t('Attempt {{number}}', { number: step.attempt })} · #
                {workflow[step.stage]?.channel_id ?? '—'}
              </span>
              <span
                className={
                  step.outcome === 'accepted'
                    ? 'text-success'
                    : 'text-destructive'
                }
              >
                {reviewAttemptLabel(t, step, workflow.outcome)}{' '}
                {step.elapsed_ms != null && ` · ${step.elapsed_ms} ms`}
              </span>
              <span className='text-muted-foreground'>
                {reviewAttemptDetails(t, step)}
              </span>
            </li>
          ))
        : log.attempts?.map((step, index) => {
            const success = step.result === 'success'
            const next = log.attempts?.[index + 1]
            let decision = ''
            if (next) {
              decision = t('Retry')
              if (next.channel && step.channel) {
                decision =
                  next.channel === step.channel
                    ? t('Retry this channel')
                    : `${t('Switch channel')} → #${next.channel}`
              }
            } else if (step.result === 'scheduled') {
              decision = t('Retry outcome unknown')
            } else if (!success) decision = t('Stop')
            const reason =
              !success && step.reason && policyLabel(t, step.reason)
            const notes = [
              decision,
              reason !== decision && reason,
              step.rule,
              step.wait_ms &&
                `${t('Planned wait')} ${formatNumber(step.wait_ms, locale)} ms`,
            ].filter(Boolean)
            const metrics = [
              step.upstream &&
                `${t('Upstream response')} HTTP ${step.upstream}`,
              step.status &&
                step.status !== step.upstream &&
                `${t('Gateway status')} ${step.status}`,
              step.code,
              step.events &&
                `${t('Received events')} ${formatNumber(step.events, locale)}`,
            ].filter(Boolean)
            const number = step.number || index + 1
            return (
              <li key={`${number}:${step.channel ?? ''}`} className={style}>
                <div className='flex flex-col'>
                  <span className='font-medium'>
                    {t('Attempt {{number}}', {
                      number,
                    })}
                  </span>
                  <span className='text-muted-foreground'>
                    {[
                      step.channel && `#${step.channel}`,
                      step.duration_ms &&
                        `${formatNumber(step.duration_ms, locale)} ms`,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </div>
                <div className='min-w-0'>
                  <span
                    className='text-destructive data-[result=disconnected]:text-muted-foreground data-[result=success]:text-success'
                    data-result={step.result}
                  >
                    {success ? t('Success') : failureLabel(t, step.category)}
                  </span>
                  {metrics.length > 0 && (
                    <div className='text-muted-foreground text-xs'>
                      {metrics.join(' · ')}
                    </div>
                  )}
                </div>
                <span>{notes.join(' · ')}</span>
              </li>
            )
          })}
    </ol>
  )
}
