import { useQuery } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { ErrorState } from '@/components/error-state'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'

import { getStageDelivery } from '../../api'
import type { AuditCapture } from '../../lib/audit-workspace'
import { parseBodyAuditResponse } from '../../lib/body-audit-response'
import type { ReviewHistory } from '../../types'
import { HistoryComparison } from './history-comparison'
import { AuditPayload } from './payload'

export function WorkflowReplies({
  workflow,
  client,
  children,
  entry,
}: {
  workflow: ReviewHistory
  client?: AuditCapture
  children: ReactNode
  entry?: 'compare'
}) {
  const { t } = useTranslation()
  const [view, setView] = useState<'final' | 'draft' | 'review' | 'compare'>(
    entry ?? 'final'
  )
  const accepted = workflow.attempts.filter((a) => a.outcome === 'accepted')
  const stage = accepted.find(
    (a) => a.stage === (view === 'review' ? 'review' : 'draft')
  )
  const query = useQuery({
    queryKey: ['stage-delivery', stage?.output_id],
    queryFn: () =>
      stage?.output_id ? getStageDelivery(stage.output_id) : null,
    enabled: view !== 'final' && !!stage?.output_id,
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
  ] as const
  function content() {
    if (view === 'final') return children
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
    let excerpt: string | undefined
    if (
      view === 'draft' &&
      workflow.partial &&
      decision?.review &&
      !query.data.incomplete &&
      !query.data.truncated
    ) {
      const text = parseBodyAuditResponse(query.data)
      if (text.kind === 'text' && !text.reasoningOnly) {
        const bytes = new TextEncoder().encode(text.text)
        if (
          decision.start_byte >= 0 &&
          decision.end_byte <= bytes.length &&
          decision.start_byte < decision.end_byte
        ) {
          try {
            excerpt = new TextDecoder('utf-8', { fatal: true }).decode(
              bytes.subarray(decision.start_byte, decision.end_byte)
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
      <div className='shrink-0 space-y-2 border-b px-3 py-2'>
        <p className='text-muted-foreground text-sm'>
          {t(`review_outcome_${workflow.outcome}`)}
          {workflow.decision &&
            !workflow.decision.review &&
            ` · ${t(`review_reason_${workflow.decision.reason}`)}`}
          {workflow.partial &&
            workflow.decision?.review &&
            ` · ${t('Replace selected passage')}`}
        </p>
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
