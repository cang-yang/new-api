import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { Field, FieldLabel } from '@/components/ui/field'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { getServerErrorMessage } from '@/lib/server-error-message'
import { useAuthStore } from '@/stores/auth-store'

import { getReplayCapture, type ReplayTargets } from '../../api'
import { modeLabels } from '../../lib/audit-replay'
import type { AuditReplayMode } from '../../types'
import { AuditPayload } from '../audit-workspace/payload'
import type { ReplayPlan } from './use-replay-run'

export function ReplayReason({ reason }: { reason: string }) {
  const { t } = useTranslation()
  return (
    <Alert>
      <AlertTitle>{t('This replay mode is unavailable')}</AlertTitle>
      <AlertDescription>
        <span className='break-words'>{t(reason)}</span>
        {/not_captured|incomplete|missing or expired|not_selected|attempt_not_found/.test(
          reason
        ) && (
          <span className='text-muted-foreground'>
            {t(
              'Choose a complete record or another mode. Missing input cannot be reconstructed.'
            )}
          </span>
        )}
      </AlertDescription>
    </Alert>
  )
}

export function ReplayPlanFields(props: {
  requestId: string
  data?: ReplayTargets
  loading: boolean
  error: unknown
  retry: () => void
  plan: ReplayPlan
  change: (next: ReplayPlan) => void
  disabled: boolean
}) {
  const { t } = useTranslation()
  const { plan, data, disabled, change } = props
  const pinned = plan.mode === 'client_pinned'
  const exact = plan.mode === 'exact_upstream'
  const [show, setShow] = useState(false)
  const operator = useAuthStore((s) => s.auth.user?.id)
  const [editing, setEditing] = useState(false)
  const input = useQuery({
    queryKey: ['audit-replay-input', operator, props.requestId],
    queryFn: () => getReplayCapture(props.requestId, 'original_request'),
    enabled: (show || editing) && !exact,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const target = plan.target
  const channel = data?.channels.find((c) => c.id === target?.target_channel_id)
  const models = [
    ...new Set([
      ...(channel?.accepts_original && data?.model ? [data.model] : []),
      ...(channel?.models ?? []),
    ]),
  ]
  const attempts = data?.attempts ?? []
  const text = target?.user_text
  const editable = pinned && !!target && !!data?.text_path
  useEffect(() => {
    if (!editing || !target || !data?.text_path || !pinned || disabled) {
      if (editing) setEditing(false)
      return
    }
    if (input.isPending) return
    setEditing(false)
    try {
      const cap = input.data
      if (!cap || cap.incomplete || cap.truncated) {
        setShow(true)
        return
      }
      const raw = JSON.parse(cap.body)
      const value =
        data.text_path === 'prompt'
          ? raw.prompt
          : raw.messages?.[Number(data.text_path.split('.')[1])]?.content
      if (typeof value === 'string') {
        change({ ...plan, target: { ...target, user_text: value } })
      }
    } catch {
      setShow(true)
    }
  }, [
    editing,
    target,
    data,
    pinned,
    disabled,
    input.isPending,
    input.data,
    change,
    plan,
  ])
  return (
    <div className='flex min-w-0 flex-col gap-4'>
      <ToggleGroup
        spacing={2}
        variant='outline'
        value={[plan.mode]}
        disabled={disabled}
        className='max-w-full flex-wrap'
        aria-label={t('Replay mode')}
        onValueChange={(v) => {
          if (v[0]) change({ ...plan, mode: v[0] as AuditReplayMode })
        }}
      >
        {(Object.keys(modeLabels) as AuditReplayMode[]).map((mode) => (
          <ToggleGroupItem key={mode} value={mode}>
            {t(modeLabels[mode])}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <p className='text-muted-foreground text-sm'>
        {
          {
            client_pinned: t(
              'Original client input, current preset, selected channel only. Normal token charges apply.'
            ),
            client_level: t(
              'Original client input and current routing. May switch channels, affect cooldowns and incur charges.'
            ),
            exact_upstream: t(
              'Same upstream body; no preset processing. Provider charges may apply.'
            ),
          }[plan.mode]
        }
      </p>
      {pinned && props.loading && (
        <LoadingState inline message={t('Loading...')} />
      )}
      {pinned && !!props.error && (
        <ErrorState
          className='min-h-24'
          description={getServerErrorMessage(props.error)}
          onRetry={props.retry}
        />
      )}
      {pinned && data?.unavailable_reason && (
        <ReplayReason reason={data.unavailable_reason} />
      )}
      {pinned &&
        data &&
        !data.unavailable_reason &&
        (data.channels.length ? (
          <div className='grid min-w-0 gap-3 sm:grid-cols-2'>
            <Field className='min-w-0'>
              <FieldLabel htmlFor='replay-target'>
                {t('Test channel')}
              </FieldLabel>
              <Combobox
                id='replay-target'
                disabled={disabled}
                placeholder={t('Select a channel')}
                options={data.channels.map((c) => ({
                  value: String(c.id),
                  label: `${c.name} #${c.id}${c.id === data.original_channel_id ? ` · ${t('Original channel')}` : ''}`,
                }))}
                value={channel ? String(channel.id) : null}
                onValueChange={(v) =>
                  change({
                    ...plan,
                    target: {
                      ...target,
                      target_channel_id: Number(v),
                      model_override: '',
                    },
                  })
                }
              />
            </Field>
            <Field className='min-w-0'>
              <FieldLabel htmlFor='replay-model'>
                {t('Model')} · {data.model}
              </FieldLabel>
              <Combobox
                id='replay-model'
                disabled={!channel || disabled}
                placeholder={t('Select a model')}
                options={models.map((m) => ({ value: m, label: m }))}
                value={
                  target?.model_override ||
                  (channel?.accepts_original ? data.model : null)
                }
                onValueChange={(v) => {
                  if (target) {
                    change({
                      ...plan,
                      target: {
                        ...target,
                        model_override: v === data.model ? '' : (v ?? ''),
                      },
                    })
                  }
                }}
              />
              {channel &&
                !channel.accepts_original &&
                !target?.model_override && (
                  <span className='text-muted-foreground text-xs'>
                    {t(
                      'Target does not accept {{model}}. Choose a model for this run.',
                      { model: data.model }
                    )}
                  </span>
                )}
            </Field>
          </div>
        ) : (
          <ReplayReason reason='No eligible channels for the original key' />
        ))}
      {exact && attempts.length > 0 && (
        <Field>
          <FieldLabel htmlFor='replay-attempt'>
            {t('Replay selected attempt')}
          </FieldLabel>
          <Combobox
            id='replay-attempt'
            disabled={disabled}
            value={plan.attempt ? String(plan.attempt) : null}
            placeholder={t('Select a recorded channel attempt first')}
            options={attempts.map((a, i) => ({
              value: String(a.id),
              label: [
                t('Attempt {{number}}', { number: i + 1 }),
                `${a.channel_name} #${a.channel_id}`,
                a.model,
                a.status ? `HTTP ${a.status}` : '',
                !a.captured && t('Not recorded'),
              ]
                .filter(Boolean)
                .join(' · '),
            }))}
            onValueChange={(v) => change({ ...plan, attempt: Number(v) })}
          />
        </Field>
      )}
      {!exact && (
        <div className='flex flex-col gap-2'>
          <div className='flex flex-wrap items-center gap-2'>
            <Button
              size='sm'
              variant='outline'
              aria-expanded={show}
              onClick={() => setShow(!show)}
            >
              {t('View original client request')}
            </Button>
            {editable && text === undefined && (
              <Button
                size='sm'
                variant='secondary'
                disabled={disabled || editing}
                onClick={() => setEditing(true)}
              >
                {t(editing ? 'Loading...' : 'Edit last input')}
              </Button>
            )}
            {pinned && data && !data.text_path && !data.unavailable_reason && (
              <span className='text-muted-foreground text-xs'>
                {t('Only a final plain text user message can be edited.')}
              </span>
            )}
          </div>
          {editable && text !== undefined && (
            <Field>
              <FieldLabel htmlFor='replay-text'>
                {t('Last input for this run only')}
              </FieldLabel>
              <Textarea
                id='replay-text'
                value={text}
                disabled={disabled}
                onChange={(e) =>
                  change({
                    ...plan,
                    target: { ...target, user_text: e.target.value },
                  })
                }
              />
              {(!text.trim() ||
                new TextEncoder().encode(text).length > 65536) && (
                <p role='alert'>
                  {t(
                    'Only a non-empty final text input up to 64 KiB can be edited'
                  )}
                </p>
              )}
              <Button
                size='sm'
                className='self-start'
                variant='outline'
                disabled={disabled}
                onClick={() =>
                  change({
                    ...plan,
                    target: { ...target, user_text: undefined },
                  })
                }
              >
                {t('Restore original input')}
              </Button>
            </Field>
          )}
          {show && input.isPending && (
            <LoadingState inline message={t('Loading...')} />
          )}
          {show && input.error && (
            <ErrorState
              className='min-h-24'
              description={getServerErrorMessage(input.error)}
              onRetry={() => void input.refetch()}
            />
          )}
          {show && input.isSuccess && !input.data && (
            <ReplayReason reason='original_client_request_not_captured' />
          )}
          {show && input.data && (
            <div className='flex h-72 min-w-0 flex-col'>
              <AuditPayload capture={input.data} />
            </div>
          )}
        </div>
      )}
    </div>
  )
}
