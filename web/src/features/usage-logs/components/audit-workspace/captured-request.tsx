import { useQuery } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { ErrorState } from '@/components/error-state'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'

import { getReplayCapture } from '../../api'
import type { BodyAudit, ReviewHistory } from '../../types'
import { AuditPayload } from './payload'

export function CapturedRequest({
  audit,
  workflow,
  publicBoundary,
  children,
}: {
  audit: BodyAudit
  workflow?: ReviewHistory
  publicBoundary: boolean
  children: ReactNode
}) {
  const { t } = useTranslation()
  const [id, setId] = useState(0)
  const query = useQuery({
    queryKey: [
      'audit-capture',
      audit.request_id,
      id < 0 ? 'original_request' : 'request_body',
      id,
    ],
    queryFn: () =>
      getReplayCapture(
        audit.request_id,
        id < 0 ? 'original_request' : 'request_body',
        id > 0 ? id : undefined
      ),
    enabled: !!id,
    retry: false,
  })
  const options: [number, string][] = [
    [0, publicBoundary ? t('Client Request') : t('Sent Request')],
  ]
  if (!publicBoundary && audit.trace) options.push([-1, t('Client Request')])
  if (publicBoundary) {
    for (const attempt of audit.attempts ?? []) {
      const a = workflow?.attempts.find((s) => s.audit_id === attempt.id)
      options.push([
        attempt.id,
        `${a ? `${a.stage === 'draft' ? 'A' : 'B'} · ` : ''}${t('Attempt {{number}}', { number: a?.attempt ?? attempt.attempt_no + 1 })} · #${attempt.channel_id}`,
      ])
    }
  }
  function content() {
    if (!id) return children
    if (query.isLoading) return <Skeleton className='m-4 h-20' />
    if (query.isError) {
      return <ErrorState onRetry={() => void query.refetch()} />
    }
    if (query.data) return <AuditPayload key={id} capture={query.data} />
    return <p className='p-4'>{t('Not recorded')}</p>
  }
  return (
    <>
      <div className='flex shrink-0 flex-wrap gap-2 border-b p-2'>
        {options.map(([key, name]) => (
          <Button
            key={key}
            size='sm'
            variant={id === key ? 'secondary' : 'ghost'}
            aria-pressed={id === key}
            onClick={() => setId(key)}
          >
            {name}
          </Button>
        ))}
      </div>
      {content()}
    </>
  )
}
