import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'

import { getReplayCapture } from '../../api'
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
  const [source, setSource] = useState<AuditCapture | null>(null)
  const [fresh, setFresh] = useState<AuditCapture | null>(null)
  const [error, setError] = useState('')
  const [diff, setDiff] = useState(false)
  const [revision, setRevision] = useState(0)
  const baseId = props.baseline
    ? props.baseline.replay_request_id
    : props.requestId
  const baseAttempt = props.baseline ? undefined : props.result.attempt_id
  const needBase = !(props.baseline && stage === final)
  const newId = props.result.replay_request_id
  useEffect(() => {
    let active = true
    setError('')
    setSource(null)
    setFresh(null)
    const fail = (e: unknown) => {
      if (active) setError(e instanceof Error ? e.message : String(e))
    }
    if (baseId && needBase) {
      void getReplayCapture(baseId, stage, baseAttempt)
        .then((data) => {
          if (active) setSource(data)
        })
        .catch(fail)
    }
    if (stage !== final && newId) {
      void getReplayCapture(newId, stage)
        .then((data) => {
          if (active) setFresh(data)
        })
        .catch(fail)
    }
    return () => {
      active = false
    }
  }, [baseId, baseAttempt, needBase, newId, stage, final, revision])
  const left = useMemo(
    () => (props.baseline && stage === final ? output(props.baseline) : source),
    [props.baseline, stage, source, final]
  )
  const right = useMemo(
    () => (stage === final ? output(props.result) : fresh),
    [stage, final, props.result, fresh]
  )
  const changes = useMemo(
    () => (diff && left && right ? diffJsonText(left.body, right.body) : null),
    [diff, left, right]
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
      {error && (
        <p role='alert'>
          {error}{' '}
          <Button variant='link' onClick={() => setRevision((n) => n + 1)}>
            {t('Retry')}
          </Button>
        </p>
      )}
      <div className='grid gap-3 @3xl:grid-cols-2'>
        {(
          [
            [
              props.baseline
                ? `${t('Previous replay')} #${props.baseline.id} ${props.baseline.target_channel_name ?? ''} ${props.baseline.model_override ?? ''}`
                : t('Original record'),
              left,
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
            ],
          ] as const
        ).map(([label, cap]) => (
          <section
            className='flex min-w-0 flex-col rounded-lg border'
            key={label}
          >
            <h3 className='border-b px-3 py-2 text-sm font-medium'>{label}</h3>
            {cap ? (
              <div className='flex h-[45dvh] min-h-64 flex-col'>
                <AuditPayload capture={cap} />
              </div>
            ) : (
              <p className='text-muted-foreground p-3 text-sm'>
                {t('No capture available for comparison')}
              </p>
            )}
          </section>
        ))}
      </div>
      {left && right && (
        <div className='text-sm'>
          <span>
            {left.truncated ||
            right.truncated ||
            left.incomplete ||
            right.incomplete
              ? t('Partial capture: this result may be incomplete')
              : t(
                  left.body === right.body
                    ? 'Captured bodies are identical'
                    : 'Captured bodies differ'
                )}
          </span>
          {left.body !== right.body && (
            <Button
              size='sm'
              variant='link'
              onClick={() => setDiff((v) => !v)}
              aria-expanded={diff}
            >
              {t('Compare JSON fields')}
            </Button>
          )}
          {diff && (
            <div className='max-h-80 overflow-auto'>
              {changes === null &&
                t('These request bodies cannot be compared as JSON.')}
              {changes?.length === 0 && t('No differences')}
              {!!changes?.length && (
                <>
                  <ul>
                    {changes.map((d) => (
                      <li key={`${d.path}:${d.kind}`}>
                        <code>{d.path}</code> · {t(d.kind)}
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
