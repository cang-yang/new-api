import { useQuery } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { ErrorState } from '@/components/error-state'
import { ReviewPreparation } from '@/components/review-preparation'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'

import { getStageDelivery } from '../../api'
import {
  reviewAttemptDetails,
  type AuditCapture,
} from '../../lib/audit-workspace'
import { parseBodyAuditResponse } from '../../lib/body-audit-response'
import type { ReviewHistory } from '../../types'
import { HistoryComparison } from './history-comparison'
import { AuditPayload } from './payload'

export function WorkflowReplies({
  workflow,
  client,
  children,
  entry,
  onInspect,
}: {
  workflow: ReviewHistory
  client?: AuditCapture
  children: ReactNode
  entry?: 'compare'
  onInspect?: (id: number) => void
}) {
  const { t } = useTranslation()
  const [view, setView] = useState<
    'final' | 'draft' | 'review' | 'compare' | 'preparation'
  >(entry ?? 'final')
  const accepted = workflow.attempts.filter((a) => a.outcome === 'accepted')
  const last = workflow.attempts.at(-1)
  const failure =
    last &&
    (workflow.outcome === 'failed' || workflow.outcome === 'fallback') &&
    (workflow.outcome !== 'fallback' || last.stage === 'review') &&
    last.outcome === 'failed'
      ? last
      : undefined
  const stage = accepted.find(
    (a) => a.stage === (view === 'review' ? 'review' : 'draft')
  )
  const query = useQuery({
    queryKey: ['stage-delivery', stage?.output_id],
    queryFn: () =>
      stage?.output_id ? getStageDelivery(stage.output_id) : null,
    enabled: view !== 'final' && view !== 'preparation' && !!stage?.output_id,
    retry: false,
  })
  const options = [
    ['final', t('Final reply')],
    ...(accepted.some((a) => a.stage === 'draft')
      ? [['draft', t('Accepted draft')]]
      : []),
    ...(workflow.outcome === 'reviewed'
      ? [['compare', t('Compare draft')]]
      : []),
    ...(accepted.some((a) => a.stage === 'review')
      ? [['review', t('Review output')]]
      : []),
    ...(workflow.decision?.preparation
      ? [['preparation', t('Review preparation')]]
      : []),
  ] as const
  function content() {
    if (view === 'final') return children
    if (view === 'preparation') {
      return (
        <div className='min-h-0 flex-1 overflow-y-auto overscroll-contain p-3'>
          {workflow.decision?.preparation ? (
            <ReviewPreparation decision={workflow.decision} />
          ) : (
            t('Not recorded')
          )}
        </div>
      )
    }
    if (query.isLoading) return <Skeleton className='m-4 h-20' />
    if (query.isError) {
      return <ErrorState onRetry={() => void query.refetch()} />
    }
    if (!query.data) {
      return (
        <p role='status' className='p-4'>
          {t(
            'Stage output was not captured. The upstream response is available in execution details if recorded.'
          )}
        </p>
      )
    }
    if (view === 'compare') {
      return (
        <HistoryComparison
          left={query.data}
          right={client}
          titles={[t('Accepted draft'), t('Final reply')]}
        />
      )
    }
    const decision = workflow.decision
    const target = decision?.merge_target
    let excerpt: string | undefined
    if (
      view === 'draft' &&
      workflow.partial &&
      decision?.review &&
      target &&
      !query.data.incomplete &&
      !query.data.truncated
    ) {
      const text = parseBodyAuditResponse(query.data)
      if (text.kind === 'text' && !text.reasoningOnly) {
        const bytes = new TextEncoder().encode(text.text)
        if (
          Number.isSafeInteger(target.start_byte) &&
          Number.isSafeInteger(target.end_byte) &&
          target.start_byte >= 0 &&
          target.end_byte <= bytes.length &&
          target.start_byte < target.end_byte
        ) {
          try {
            excerpt = new TextDecoder('utf-8', { fatal: true }).decode(
              bytes.subarray(target.start_byte, target.end_byte)
            )
          } catch {
            /* Legacy offsets may not refer to code-point boundaries. */
          }
        }
      }
    }
    return (
      <>
        {excerpt && (
          <details className='max-h-40 shrink-0 overflow-auto border-b px-3 py-2 text-sm'>
            <summary>{t('Replace selected passage')}</summary>
            <p className='break-words whitespace-pre-wrap'>{excerpt}</p>
          </details>
        )}
        <AuditPayload key={view} capture={query.data} />
      </>
    )
  }
  return (
    <>
      <div className='max-h-[40%] shrink-0 space-y-2 overflow-auto border-b px-3 py-2'>
        <p className='text-muted-foreground text-sm'>
          {t(`review_outcome_${workflow.outcome}`)}
          {workflow.decision &&
            !workflow.decision.review &&
            ` · ${t(`review_reason_${workflow.decision.reason}`)}`}
          {workflow.decision?.merge_error === 'merge_limit' &&
            ` · ${t('review_reason_merge_limit')}`}
          {workflow.outcome === 'reviewed' &&
            workflow.partial &&
            workflow.decision?.review &&
            ` · ${t('Replace selected passage')}`}
        </p>
        {failure && (
          <div className='flex flex-wrap items-center gap-2 text-sm'>
            <span className='min-w-0 [overflow-wrap:anywhere]'>
              {[
                failure.stage === 'review'
                  ? t('Review channel')
                  : t('Draft channel'),
                `#${workflow[failure.stage].channel_id}`,
                reviewAttemptDetails(t, failure),
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
            {onInspect && !!failure.audit_id && (
              <Button
                type='button'
                size='sm'
                variant='outline'
                aria-label={`${t('Attempt response')} · #${workflow[failure.stage].channel_id}`}
                onClick={() => {
                  if (failure.audit_id) onInspect(failure.audit_id)
                }}
              >
                {t('Attempt response')}
              </Button>
            )}
          </div>
        )}
        <div className='flex flex-wrap gap-2'>
          {options.map(([id, label]) => (
            <Button
              key={id}
              size='sm'
              variant={view === id ? 'secondary' : 'ghost'}
              aria-pressed={view === id}
              onClick={() => setView(id as typeof view)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>
      {content()}
    </>
  )
}
