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
import { useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ErrorState } from '@/components/error-state'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'

import { getReplayCapture } from '../../api'
import {
  type AuditCapture,
  reviewAttemptLabel,
  reviewAttemptReason,
} from '../../lib/audit-workspace'
import { diffJsonText } from '../../lib/json-diff'
import type { BodyAudit, ReviewHistory } from '../../types'
import { AuditReplayDialog } from '../dialogs/audit-replay-dialog'
import { AttemptHistoryCheck, AuditDiagnostics } from './diagnostics'
import { HistoryComparison } from './history-comparison'
import { AuditPayload } from './payload'
import { ReadingViewport } from './reader'

export function AuditExecution(props: {
  audit: BodyAudit
  workflow?: ReviewHistory
  entry?: number
}) {
  const { t } = useTranslation()
  const [selectedId, setSelectedId] = useState(
    props.entry ??
      (props.audit.trace?.final_attempt_id || props.audit.attempts?.at(-1)?.id)
  )
  const [part, setPart] = useState('response')
  const [compareId, setCompareId] = useState<number>()
  const [replayOpen, setReplayOpen] = useState(false)
  const [testOpen, setTestOpen] = useState(false)
  const count = props.audit.attempts?.length ?? 0
  const multiple =
    count > 1 || (count === 1 && props.audit.trace?.outcome === 'composite')
  const attempts = props.audit.attempts ?? []
  const selected =
    attempts.find((item) => item.id === selectedId) ?? attempts.at(-1)
  const previous =
    selected &&
    attempts.find((item) => item.attempt_no === selected.attempt_no - 1)
  const attempt = props.workflow?.attempts.find(
    (a) => a.audit_id === selected?.id
  )
  const stage =
    part === 'request' || part === 'diff' ? 'request_body' : 'response_body'
  const query = useQuery({
    queryKey: ['audit-capture', props.audit.request_id, stage, selected?.id],
    queryFn: () =>
      selected
        ? getReplayCapture(props.audit.request_id, stage, selected.id)
        : null,
    enabled:
      !!selected && multiple && ['request', 'response', 'diff'].includes(part),
    retry: false,
  })
  let otherId = part === 'response' ? compareId : undefined
  if (part === 'diff') otherId = previous?.id
  const compared = attempts.find((a) => a.id === compareId)
  const other = useQuery({
    queryKey: ['audit-capture', props.audit.request_id, stage, otherId],
    queryFn: () =>
      otherId ? getReplayCapture(props.audit.request_id, stage, otherId) : null,
    enabled: !!otherId,
    retry: false,
  })
  const diagnostic = (() => {
    const snapshot = selected?.config_snapshot?.canonical_json
    if (!snapshot) return undefined
    const preset = snapshot.sillytavern_preset
    if (preset === null || typeof preset !== 'object') return undefined
    return (preset as Record<string, unknown>).diagnostics
  })()
  const diff = useMemo(() => {
    if (
      part !== 'diff' ||
      !query.data ||
      !other.data ||
      query.data.truncated ||
      other.data.truncated ||
      query.data.incomplete ||
      other.data.incomplete ||
      query.data.encoding !== 'utf-8' ||
      other.data.encoding !== 'utf-8'
    ) {
      return null
    }
    return diffJsonText(other.data.body, query.data.body)
  }, [part, query.data, other.data])
  if (!selected) {
    return (
      <ReadingViewport>
        <p>
          {props.audit.trace?.client_terminal_kind === 'not_sent'
            ? t(
                'No upstream attempt was made. See the reply for the local error.'
              )
            : t('No execution attempts were recorded')}
        </p>
      </ReadingViewport>
    )
  }
  let notice: string | undefined
  let emptyMessage: string | undefined
  const duration =
    attempt?.elapsed_ms ??
    (selected.duration_ms > 0 ? selected.duration_ms : undefined)
  const states: Record<string, string> = {
    succeeded: t('Success'),
    failed: t('Failed'),
  }
  let capture: AuditCapture = {
    body: JSON.stringify({
      [t('Channel')]: `${selected.channel_name} #${selected.channel_id}`,
      HTTP: selected.http_status,
      [t('Status')]: states[selected.state] ?? selected.state,
      [t('Outcome')]: attempt
        ? reviewAttemptLabel(t, attempt, props.workflow?.outcome)
        : selected.outcome || undefined,
      [t('Response Time')]:
        duration === undefined ? undefined : `${duration} ms`,
      [t('Request Model')]: selected.request_model,
      [t('Actual Model')]: selected.upstream_model,
      [t('Request Conversion')]:
        `${selected.request_format} → ${selected.upstream_format}`,
      [t('Target')]: selected.target,
      [t('End Reason')]:
        selected.terminal_kind === 'upstream_error'
          ? t('audit_reason_upstream_error')
          : selected.terminal_kind,
      [t('Stage status')]: attempt?.status,
      [t('Reason')]: attempt
        ? reviewAttemptReason(t, attempt) || undefined
        : undefined,
      [t('Error')]: selected.error_message || selected.error_code || undefined,
    }),
    encoding: 'utf-8',
    derived: true,
  }
  if (part === 'request') {
    const data = props.audit
    capture = multiple
      ? (query.data ?? { body: '', encoding: 'utf-8', request: true })
      : {
          body: data.request_body,
          encoding: data.request_body_encoding,
          truncated: data.request_body_truncated,
          request: true,
        }
  } else if (part === 'response') {
    const data = props.audit
    capture = multiple
      ? (query.data ?? { body: '', encoding: 'utf-8' })
      : {
          body: data.response_body,
          encoding: data.response_body_encoding,
          truncated: data.response_body_truncated,
          incomplete: !selected.complete,
        }
    notice = t('Upstream response')
    if (!capture.body) emptyMessage = t('Not recorded')
  } else if (part === 'config') {
    capture.body = JSON.stringify(
      selected.config_snapshot?.canonical_json ?? null
    )
    notice = selected.config_snapshot
      ? `${t('Immutable execution config')} · schema v${selected.config_snapshot.schema_version} · ${selected.config_snapshot.digest}`
      : t('No configuration snapshot was recorded')
    if (!selected.config_snapshot) emptyMessage = notice
  } else if (part === 'diff') {
    capture.body = JSON.stringify(diff)
    if (!previous) {
      notice = t('The first attempt has no previous request to compare.')
    } else if (!diff) {
      notice = t('These request bodies cannot be compared as JSON.')
    } else if (!diff.length) notice = t('No differences')
    else if (diff.length >= 500) {
      notice = t(
        'Difference limit reached; compare the raw requests for the full data.'
      )
    } else notice = t('JSON changes from the previous attempt')
    if (!diff?.length) emptyMessage = notice
  }
  return (
    <div
      className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${attempts.length > 1 ? 'lg:flex-row' : ''}`}
    >
      <nav
        aria-label={t('Upstream attempt timeline')}
        className={`flex max-h-36 shrink-0 gap-2 overflow-auto border-b p-2 ${attempts.length > 1 ? 'lg:max-h-none lg:w-44 lg:flex-col lg:border-r lg:border-b-0' : ''}`}
      >
        {attempts.map((item) => {
          const step = props.workflow?.attempts.find(
            (a) => a.audit_id === item.id
          )
          return (
            <Button
              key={item.id}
              size='sm'
              className='h-auto shrink-0 flex-col items-start gap-0.5 py-1.5 text-left'
              variant={selected.id === item.id ? 'secondary' : 'outline'}
              aria-pressed={selected.id === item.id}
              onClick={() => {
                setSelectedId(item.id)
                setCompareId(undefined)
                setPart('response')
              }}
            >
              <span>
                {step ? `${step.stage === 'draft' ? 'A' : 'B'} · ` : ''}
                {t('Attempt {{number}}', {
                  number: step?.attempt ?? item.attempt_no + 1,
                })}
              </span>
              <span className='text-muted-foreground text-xs'>
                #{item.channel_id}
                {item.http_status > 0 && ` · HTTP ${item.http_status}`}
              </span>
              {step && (
                <span className='text-xs'>
                  {reviewAttemptLabel(t, step, props.workflow?.outcome)}
                </span>
              )}
            </Button>
          )
        })}
      </nav>
      <div className='flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'>
        <div
          data-audit-chrome='execution'
          className='flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2'
        >
          {part !== 'diagnostics' && <AttemptHistoryCheck value={diagnostic} />}
          {attempt && (
            <p className='w-full text-sm'>
              {reviewAttemptLabel(t, attempt, props.workflow?.outcome)}
              {attempt.status
                ? ` · ${t('Stage status')} ${attempt.status}`
                : ''}
              {(attempt.reason || attempt.retry_stop) &&
                ` · ${reviewAttemptReason(t, attempt)}`}
            </p>
          )}
          {['response', 'request'].map((id) => (
            <Button
              key={id}
              variant={id === part ? 'secondary' : 'ghost'}
              size='sm'
              aria-pressed={id === part}
              onClick={() => {
                setPart(id)
                setCompareId(undefined)
              }}
            >
              {t(id === 'request' ? 'Attempt request' : 'Attempt response')}
            </Button>
          ))}
          {part === 'response' && attempts.length > 1 && (
            <Select
              value={String(compareId ?? 0)}
              onValueChange={(value) =>
                setCompareId(Number(value) || undefined)
              }
            >
              <SelectTrigger aria-label={t('Compare responses')}>
                <SelectValue>{t('Compare responses')}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='0'>{t('None')}</SelectItem>
                {attempts
                  .filter((a) => a.id !== selected.id)
                  .map((a) => (
                    <SelectItem key={a.id} value={String(a.id)}>
                      {t('Attempt {{number}}', { number: a.attempt_no + 1 })} ·
                      #{a.channel_id}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          )}
          <Select
            value={
              ['overview', 'diff', 'config', 'diagnostics'].includes(part)
                ? part
                : ''
            }
            onValueChange={(value) => {
              if (value) setPart(value)
            }}
            items={[
              { value: 'overview', label: t('Overview') },
              { value: 'request', label: t('Attempt request') },
              { value: 'response', label: t('Attempt response') },
              { value: 'diff', label: t('Changes from previous attempt') },
              { value: 'config', label: t('Execution config') },
              { value: 'diagnostics', label: t('Adaptation diagnostics') },
            ]}
          >
            <SelectTrigger
              className='w-full sm:w-auto'
              aria-label={t('Attempt content')}
            >
              <SelectValue placeholder={t('Technical details')} />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value='overview'>{t('Overview')}</SelectItem>
                <SelectItem value='diff'>
                  {t('Changes from previous attempt')}
                </SelectItem>
                <SelectItem value='config'>{t('Execution config')}</SelectItem>
                <SelectItem value='diagnostics'>
                  {t('Adaptation diagnostics')}
                </SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
          {part === 'overview' && (
            <div className='flex flex-wrap gap-2'>
              <Button
                size='sm'
                variant='outline'
                onClick={() => setReplayOpen(true)}
              >
                {t('Resend captured upstream input')}
              </Button>
              <Button
                size='sm'
                variant='outline'
                onClick={() => setTestOpen(true)}
              >
                {t('Replay this client request')}
              </Button>
            </div>
          )}
        </div>
        {(query.isLoading || other.isLoading) && (
          <Skeleton className='m-4 min-h-24 flex-1' />
        )}
        {(query.isError || other.isError) && (
          <ErrorState
            className='min-h-0 flex-1'
            onRetry={() => {
              if (query.isError) void query.refetch()
              if (other.isError) void other.refetch()
            }}
          />
        )}
        {part === 'diagnostics' && (
          <AuditDiagnostics
            key={`${selected.id}:diagnostics`}
            value={diagnostic}
          />
        )}
        {!query.isLoading &&
          !query.isError &&
          !other.isLoading &&
          !other.isError &&
          part !== 'diagnostics' &&
          (part === 'response' && compared ? (
            <HistoryComparison
              left={capture}
              right={other.data}
              titles={
                [selected, compared].map(
                  (a) =>
                    `${t('Attempt {{number}}', { number: a.attempt_no + 1 })} · #${a.channel_id}`
                ) as [string, string]
              }
            />
          ) : (
            <AuditPayload
              key={`${selected.id}:${part}`}
              capture={capture}
              notice={notice}
              emptyMessage={emptyMessage}
            />
          ))}
        {replayOpen && (
          <AuditReplayDialog
            open={replayOpen}
            onOpenChange={setReplayOpen}
            requestId={props.audit.request_id}
            attemptId={selected.id}
            channelLabel={`${selected.channel_name} #${selected.channel_id} · ${selected.request_model} → ${selected.upstream_model}`}
          />
        )}
        {testOpen && (
          <AuditReplayDialog
            clientTest
            open
            onOpenChange={setTestOpen}
            requestId={props.audit.request_id}
            attemptId={0}
            preferredChannel={selected.channel_id}
          />
        )}
      </div>
    </div>
  )
}
