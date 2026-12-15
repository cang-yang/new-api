import { useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
import { Button } from '@/components/ui/button'
import { getServerErrorMessage } from '@/lib/server-error-message'
import { useAuthStore } from '@/stores/auth-store'

import { getReplayCapture } from '../../api'
import { summarizeReplayBody } from '../../lib/audit-replay'
import type { AuditCapture } from '../../lib/audit-workspace'
import { diffJsonText } from '../../lib/json-diff'
import type { AuditReplayResult } from '../../types'
import { AuditPayload } from '../audit-workspace/payload'

type Stage =
  | 'original_request'
  | 'request_body'
  | 'response_body'
  | 'client_response_body'

function output(result: AuditReplayResult): AuditCapture | undefined {
  if (result.response_body === undefined) return
  return {
    body: result.response_body,
    encoding: result.response_body_encoding ?? 'utf-8',
    contentType: result.response_content_type,
    truncated: result.response_truncated,
    incomplete: result.response_complete === false,
  }
}

export function ReplayComparison(props: {
  requestId: string
  result: AuditReplayResult
  baseline?: AuditReplayResult
}) {
  const { t } = useTranslation()
  const exact = props.result.mode === 'exact_upstream'
  const final = exact ? 'response_body' : 'client_response_body'
  const [stage, setStage] = useState<Stage>(final)
  const operator = useAuthStore((s) => s.auth.user?.id)
  const [diff, setDiff] = useState(false)
  const baseId = props.baseline
    ? props.baseline.replay_request_id
    : props.requestId
  const baseAttempt = props.baseline ? undefined : props.result.attempt_id
  const needBase = !(props.baseline && stage === final)
  const newId = props.result.replay_request_id
  const source = useQuery({
    queryKey: ['replay-capture', operator, baseId, stage, baseAttempt],
    queryFn: () =>
      baseId ? getReplayCapture(baseId, stage, baseAttempt) : null,
    enabled: !!baseId && needBase,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const fresh = useQuery({
    queryKey: ['replay-capture', operator, newId, stage],
    queryFn: () => (newId ? getReplayCapture(newId, stage) : null),
    enabled: !!newId && stage !== final,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const left = useMemo(
    () =>
      props.baseline && stage === final ? output(props.baseline) : source.data,
    [props.baseline, stage, source.data, final]
  )
  const right = useMemo(
    () => (stage === final ? output(props.result) : fresh.data),
    [stage, final, props.result, fresh.data]
  )
  const partial =
    left?.truncated || left?.incomplete || right?.truncated || right?.incomplete
  const changes = useMemo(
    () =>
      diff && !partial && left && right
        ? diffJsonText(left.body, right.body)
        : null,
    [diff, left, right, partial]
  )
  const stages: [Stage, string][] = [
    ['original_request', t('Client Request')],
    ['request_body', t('Attempt request')],
    ['response_body', t('Attempt response')],
    ['client_response_body', t('Gateway delivery')],
  ]
  return (
    <section className='@container min-w-0 space-y-3'>
      <div className='flex flex-wrap gap-1'>
        {stages
          .filter(
            ([s]) => !exact || s === 'request_body' || s === 'response_body'
          )
          .map(([s, label]) => (
            <Button
              key={s}
              size='sm'
              variant={s === stage ? 'secondary' : 'ghost'}
              aria-pressed={s === stage}
              onClick={() => {
                setStage(s)
                setDiff(false)
              }}
            >
              {label}
            </Button>
          ))}
      </div>
      <div className='grid gap-3 @3xl:grid-cols-2'>
        {(
          [
            [
              props.baseline
                ? `${t('Previous replay')} #${props.baseline.id} ${props.baseline.target_channel_name ?? ''} ${props.baseline.model_override ?? ''}`
                : t('Original record'),
              left,
              needBase ? source : undefined,
            ],
            [
              [
                t('This replay'),
                props.result.target_channel_name,
                props.result.model_override,
              ]
                .filter(Boolean)
                .join(' · '),
              right,
              stage !== final ? fresh : undefined,
            ],
          ] as const
        ).map(([label, cap, query]) => (
          <section
            className='flex min-w-0 flex-col rounded-lg border'
            key={label}
          >
            <h3 className='border-b px-3 py-2 text-sm font-medium break-all'>
              {label}
            </h3>
            {query?.isLoading && <LoadingState message={t('Loading...')} />}
            {query?.error && (
              <ErrorState
                className='min-h-32'
                description={getServerErrorMessage(query.error)}
                onRetry={() => void query.refetch()}
              />
            )}
            {cap ? (
              <div className='flex h-[45dvh] min-h-64 flex-col'>
                <AuditPayload capture={cap} />
              </div>
            ) : (
              !query?.isLoading &&
              !query?.error && (
                <p className='text-muted-foreground p-3 text-sm'>
                  {t('No capture available for comparison')}
                </p>
              )
            )}
          </section>
        ))}
      </div>
      {left && right && (
        <div className='text-sm'>
          <span>
            {partial
              ? t('Partial capture: this result may be incomplete')
              : t(
                  left.body === right.body
                    ? 'Captured bodies are identical'
                    : 'Captured bodies differ'
                )}
          </span>
          {!partial && left.body !== right.body && (
            <Button
              size='sm'
              variant='link'
              onClick={() => setDiff((v) => !v)}
              aria-expanded={diff}
            >
              {t('Compare JSON fields')}
            </Button>
          )}
          {diff && !partial && (
            <div className='max-h-80 overflow-auto'>
              {changes === null &&
                t('These request bodies cannot be compared as JSON.')}
              {changes?.length === 0 && t('No differences')}
              {!!changes?.length && (
                <>
                  <ul>
                    {changes.map((d) => (
                      <li key={`${d.path}:${d.kind}`}>
                        <details className='break-all'>
                          <summary className='cursor-pointer'>
                            <code>{d.path}</code> · {t(d.kind)}
                          </summary>
                          <div className='grid gap-2 @3xl:grid-cols-2'>
                            <pre className='bg-muted p-2 text-xs whitespace-pre-wrap'>
                              {summarizeReplayBody(
                                d.before === null ? 'null' : d.before
                              ) || '—'}
                            </pre>
                            <pre className='bg-muted p-2 text-xs whitespace-pre-wrap'>
                              {summarizeReplayBody(
                                d.after === null ? 'null' : d.after
                              ) || '—'}
                            </pre>
                          </div>
                        </details>
                      </li>
                    ))}
                  </ul>
                  {changes.length >= 500 &&
                    t(
                      'Difference limit reached; compare the raw requests for the full data.'
                    )}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
