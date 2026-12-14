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
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { StatusBadge } from '@/components/status-badge'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuGroup,
} from '@/components/ui/dropdown-menu'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ROLE } from '@/lib/roles'
import { useAuthStore } from '@/stores/auth-store'

import {
  type AuditCapture,
  preparationSummary,
} from '../../lib/audit-workspace'
import type { BodyAudit, PreparationFailure, ReviewHistory } from '../../types'
import { AuditReplayDialog } from '../dialogs/audit-replay-dialog'
import { CapturedRequest } from './captured-request'
import { AuditExecution } from './execution'
import { AuditPayload } from './payload'
import { AuditResponse } from './response'
import { WorkflowReplies } from './workflow-replies'

export function AuditWorkspace(props: {
  audit: BodyAudit
  requestPath?: string
  workflow?: ReviewHistory
  preparationFailure?: PreparationFailure
  entry?: 'final' | 'compare' | number
}) {
  const { t } = useTranslation()
  const [source, setSource] = useState(
    typeof props.entry === 'number' ? 'execution' : 'result'
  )
  const [attemptId, setAttemptId] = useState(
    typeof props.entry === 'number' ? props.entry : undefined
  )
  const [replay, setReplay] = useState(false)
  const [testing, setTesting] = useState(false)
  const audit = props.audit
  const canEditRules = useAuthStore(
    (s) => s.auth.user?.role === ROLE.SUPER_ADMIN
  )
  const notSent = audit.trace?.client_terminal_kind === 'not_sent'
  const publicBoundary = notSent || audit.trace?.outcome === 'composite'
  const hasClient =
    audit.client_response_status > 0 ||
    audit.client_response_body_size > 0 ||
    audit.client_response_complete
  const sources = [
    { id: 'result', label: t('Reply') },
    {
      id: 'request',
      label: t('Request'),
    },
    { id: 'execution', label: t('Execution details') },
  ]
  const responseStatus = hasClient
    ? audit.client_response_status
    : audit.response_status
  const upstream: AuditCapture = {
    body: audit.response_body,
    size: audit.response_body_size,
    encoding: audit.response_body_encoding,
    contentType: audit.response_content_type,
    truncated: audit.response_body_truncated,
    incomplete: !audit.response_complete,
  }
  const client: AuditCapture | undefined = hasClient
    ? {
        body: audit.client_response_body,
        size: audit.client_response_body_size,
        encoding: audit.client_response_body_encoding,
        contentType: audit.client_response_content_type,
        truncated: audit.client_response_body_truncated,
        incomplete: !audit.client_response_complete,
      }
    : undefined
  const request: AuditCapture = publicBoundary
    ? {
        body: audit.original_request?.body ?? '',
        size: audit.original_request?.size,
        encoding: audit.original_request?.encoding ?? 'utf-8',
        truncated: audit.original_request?.truncated,
        incomplete: audit.original_request
          ? !audit.original_request.complete
          : false,
        request: true,
      }
    : {
        body: audit.request_body,
        size: audit.request_body_size,
        encoding: audit.request_body_encoding,
        truncated: audit.request_body_truncated,
        request: true,
      }
  const result = (
    <AuditResponse
      client={client}
      upstream={upstream}
      clientStatus={audit.client_response_status}
      upstreamStatus={audit.response_status}
      upstreamNotSent={notSent}
      composite={audit.trace?.outcome === 'composite'}
      requestPath={props.requestPath}
    />
  )
  return (
    <Tabs
      value={source}
      onValueChange={setSource}
      className='h-full min-h-0 min-w-0 gap-0 overflow-hidden rounded-lg border'
    >
      <div
        data-audit-chrome='source'
        className='bg-muted/30 flex shrink-0 items-center gap-2 border-b px-3 py-2'
      >
        <TabsList
          variant='line'
          aria-label={t('Audit source')}
          className='hidden max-w-full min-w-0 lg:flex lg:justify-start'
        >
          {sources.map((item) => (
            <TabsTrigger
              key={item.id}
              value={item.id}
              className='flex-none px-3'
            >
              {item.label}
            </TabsTrigger>
          ))}
        </TabsList>
        <Select
          value={source}
          onValueChange={(value) => {
            if (value) setSource(value)
          }}
          items={sources.map((item) => ({
            value: item.id,
            label: item.label,
          }))}
        >
          <SelectTrigger
            className='min-w-0 flex-1 lg:hidden'
            aria-label={t('Audit source')}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {sources.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className='ml-auto flex shrink-0 items-center gap-2'>
          {responseStatus > 0 &&
            source !== 'execution' &&
            source !== 'request' && (
              <StatusBadge
                label={`HTTP ${responseStatus}`}
                size='sm'
                copyable={false}
                variant={responseStatus < 400 ? 'green' : 'red'}
              />
            )}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button size='sm' variant='outline' />}
            >
              {t('Actions')}
            </DropdownMenuTrigger>
            <DropdownMenuContent align='end' className='w-auto'>
              <DropdownMenuGroup>
                <DropdownMenuItem onClick={() => setTesting(true)}>
                  {t('Replay this client request')}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setReplay(true)}>
                  {t('Replay and compare')}
                </DropdownMenuItem>
                {canEditRules && (
                  <DropdownMenuItem
                    render={
                      <a
                        target='_blank'
                        rel='noreferrer'
                        href={`/system-settings/request-policies/content?sample=${encodeURIComponent(audit.request_id)}`}
                      />
                    }
                  >
                    {t('Test a content rule')}
                  </DropdownMenuItem>
                )}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {replay && (
        <AuditReplayDialog
          open
          onOpenChange={setReplay}
          requestId={audit.request_id}
          attemptId={audit.trace?.final_attempt_id ?? 0}
          initialMode={
            audit.trace?.final_attempt_id ? 'client_pinned' : 'client_level'
          }
          channelLabel={
            audit.attempts?.find((a) => a.id === audit.trace?.final_attempt_id)
              ?.channel_name
          }
        />
      )}
      {testing && (
        <AuditReplayDialog
          clientTest
          open
          onOpenChange={setTesting}
          requestId={audit.request_id}
          attemptId={0}
        />
      )}
      <TabsContent
        value={source}
        className='flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'
      >
        {notSent && !(source === 'execution' && props.preparationFailure) && (
          <Alert className='shrink-0 rounded-none border-x-0 border-t-0'>
            <AlertDescription>
              {props.preparationFailure
                ? preparationSummary(t, props.preparationFailure)
                : t('This request failed before it was sent upstream.')}
            </AlertDescription>
          </Alert>
        )}
        {source === 'result' &&
          !notSent &&
          audit.response_status >= 200 &&
          audit.response_status < 300 &&
          audit.client_response_status >= 400 && (
            <Alert className='shrink-0 rounded-none border-x-0 border-t-0'>
              <AlertDescription>
                {t('The upstream replied, but the client received an error.')}
              </AlertDescription>
            </Alert>
          )}
        {source === 'execution' && (
          <AuditExecution
            audit={audit}
            preparationFailure={notSent ? props.preparationFailure : undefined}
            workflow={props.workflow}
            entry={attemptId}
          />
        )}
        {source === 'request' && (
          <CapturedRequest
            audit={audit}
            workflow={props.workflow}
            publicBoundary={publicBoundary}
          >
            <AuditPayload
              capture={request}
              requestPath={props.requestPath}
              emptyMessage={
                publicBoundary && !request.body
                  ? t('The original client request was not captured.')
                  : undefined
              }
            />
          </CapturedRequest>
        )}
        {source === 'result' &&
          (props.workflow ? (
            <WorkflowReplies
              workflow={props.workflow}
              client={client}
              entry={props.entry === 'compare' ? 'compare' : undefined}
              onInspect={
                audit.attempts?.some(
                  (a) => a.id === props.workflow?.attempts.at(-1)?.audit_id
                )
                  ? (id) => {
                      setAttemptId(id)
                      setSource('execution')
                    }
                  : undefined
              }
            >
              {result}
            </WorkflowReplies>
          ) : (
            result
          ))}
      </TabsContent>
    </Tabs>
  )
}
