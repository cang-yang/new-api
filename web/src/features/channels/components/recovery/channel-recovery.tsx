import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  Copy01Icon,
  Delete02Icon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useState, useId, useEffect, useRef } from 'react'
import { useController, useFormContext } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Dialog } from '@/components/dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Field,
  FieldLabel,
  FieldDescription,
  FieldGroup,
} from '@/components/ui/field'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { api } from '@/lib/api'
import { requireServerSuccess } from '@/lib/server-error-message'
import { cn } from '@/lib/utils'

import type { ChannelFormValues } from '../../lib/channel-form'
import {
  defaults,
  draftIds,
  issues,
  recoverySchema,
  template,
  uniqueName,
  type Recovery,
  type Rule,
  type Backup,
} from '../../lib/recovery'
import { preview } from '../../lib/recovery-preview'
import { RuleEditor, Summary, NumberInput, PickOne } from './rule-editor'
import { TestPanel, Transfer } from './test-panel'

type Props = {
  className?: string
  disabled?: boolean
  name: string
  id: number | null
  models: string[]
  groups: string[]
}

function useModes() {
  const { t } = useTranslation()
  return {
    inherit: t('Use system defaults'),
    custom: t('Channel rules'),
    off: t('Never retry'),
  }
}

function Editor(
  p: Props & {
    saved: Recovery
    close: () => void
    apply: (v: Recovery) => void
  }
) {
  const { t } = useTranslation()
  const modes = useModes()
  const id = useId()
  const [draft, setDraft] = useState(() => ({
    ...p.saved,
    rules: p.saved.rules.map(draftIds),
  }))
  const [selected, select] = useState(-1)
  const [remove, setRemove] = useState(-1)
  const [discard, setDiscard] = useState(false)
  const [tab, setTab] = useState('rules')
  const [templatesOpen, showTemplates] = useState(false)
  const current = useRef<HTMLElement>(null)
  useEffect(() => {
    if (selected >= 0 && tab === 'rules') {
      current.current?.scrollIntoView?.({ block: 'start' })
    }
  }, [selected, tab])
  const candidates = useQuery({
    queryKey: ['channel-recovery-candidates'],
    enabled: draft.mode === 'custom',
    queryFn: async () =>
      requireServerSuccess(
        (
          await api.get<{ success: boolean; data: Backup[] }>(
            '/api/channel/recovery/candidates'
          )
        ).data
      ).data,
  })
  const backups = (candidates.data ?? []).filter(
    (b) =>
      b.id !== p.id &&
      b.group.split(',').some((g) => p.groups.includes(g)) &&
      b.models.split(',').some((m) => p.models.includes(m))
  )
  const warnings = issues(draft, p.id ?? undefined)
  if (candidates.isSuccess && draft.mode === 'custom') {
    draft.rules.forEach((r, i) => {
      if (!r.enabled || r.effect !== 'retry') return
      if (
        r.steps.some(
          (s) =>
            s.action === 'target' &&
            s.channel &&
            !backups.some(
              (b) =>
                b.id === s.channel &&
                b.models
                  .split(',')
                  .some(
                    (m) =>
                      p.models.includes(m) &&
                      (!r.models.length || r.models.includes(m) !== !!r.exclude)
                  )
            )
        )
      ) {
        warnings[i] = 'No eligible backup channel'
      }
    })
  }
  const validate = useMutation({
    mutationFn: (v: Recovery) => preview(v, p.id),
    onSuccess: (_, v) => p.apply(v),
  })
  function update(change: Partial<Recovery>) {
    validate.reset()
    setDraft({ ...draft, ...change })
  }
  function add(rule: Rule) {
    update({
      mode: 'custom',
      rules: [
        ...draft.rules,
        draftIds({ ...rule, name: uniqueName(draft.rules, rule.name) }),
      ],
    })
    select(draft.rules.length)
    showTemplates(false)
    setTab('rules')
  }
  function move(i: number, offset: number) {
    const copy = [...draft.rules]
    copy.splice(i + offset, 0, ...copy.splice(i, 1))
    update({ rules: copy })
    select(-1)
  }
  function change(i: number, patch: Partial<Rule>) {
    update({
      rules: draft.rules.map((r, j) => (j === i ? { ...r, ...patch } : r)),
    })
  }
  function cancel() {
    if (validate.isPending) return
    if (
      JSON.stringify(valid.success ? valid.data : draft) !==
      JSON.stringify(recoverySchema.parse(p.saved))
    ) {
      setDiscard(true)
    } else p.close()
  }
  const custom = draft.mode === 'custom'
  const valid = recoverySchema.safeParse(draft)
  const error =
    warnings.find(Boolean) ||
    (!valid.success ? t('Check the highlighted values.') : null)
  const templates = [
    template(t('Temporary server error')),
    template(t('Rate limit'), 'status', '429'),
    template(t('Empty reply'), 'empty'),
    template(t('Regular expression'), 'preset_regex'),
  ]
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) cancel()
      }}
      title={t('Retries and failover')}
      description={`${p.name || t('New channel')} ${p.id ? `#${p.id}` : ''}`}
      contentClassName='max-h-[92dvh] gap-3 sm:max-w-4xl'
      bodyClassName='flex flex-col gap-4'
      footerClassName='flex-row flex-wrap items-center justify-end sm:py-4'
      footer={
        <>
          <div className='min-w-0 text-xs sm:mr-auto sm:flex-1'>
            {error ? (
              <span className='text-destructive' role='alert'>
                {t(error)}
              </span>
            ) : (
              <span className='text-muted-foreground hidden sm:inline'>
                {t('Changes take effect after saving the channel.')}
              </span>
            )}
          </div>
          <Button
            type='button'
            variant='outline'
            disabled={validate.isPending}
            onClick={cancel}
          >
            {t('Cancel')}
          </Button>
          <Button
            type='button'
            disabled={!!error || p.disabled || validate.isPending}
            onClick={() => {
              if (valid.success) validate.mutate(valid.data)
            }}
          >
            {t('Apply to channel')}
          </Button>
        </>
      }
    >
      <fieldset
        className='flex min-w-0 flex-col gap-4'
        disabled={p.disabled || validate.isPending}
      >
        <div className='grid items-center gap-2 sm:grid-cols-[13rem_1fr] sm:gap-5'>
          <PickOne
            label={t('Retry policy')}
            value={draft.mode}
            items={Object.entries(modes) as [Recovery['mode'], string][]}
            change={(mode) => update({ mode })}
          />
          <p className='text-muted-foreground text-sm leading-relaxed'>
            {custom
              ? t(
                  'First match wins. Unmatched failures stop. Retry-After counts toward the wait limit.'
                )
              : t(
                  'Switch to channel rules to customize retries. Saved rules are kept when inactive.'
                )}
          </p>
        </div>
        {!custom && draft.mode === 'inherit' && (
          <Button
            type='button'
            variant='outline'
            className='self-start'
            onClick={() => update({ mode: 'custom' })}
          >
            {t('Configure channel rules')}
          </Button>
        )}
        {custom && (
          <Tabs value={tab} onValueChange={(v) => setTab(String(v))}>
            <TabsList
              variant='line'
              className='mb-2 max-w-full overflow-x-auto'
            >
              <TabsTrigger value='rules'>
                {t('Rules')} · {draft.rules.length}
              </TabsTrigger>
              <TabsTrigger value='limits'>{t('Retry limits')}</TabsTrigger>
              <TabsTrigger value='test'>{t('Test rules')}</TabsTrigger>
            </TabsList>
            <TabsContent value='rules' className='flex flex-col gap-3'>
              <div className='flex flex-wrap items-center justify-between gap-2'>
                <span className='text-muted-foreground text-sm'>
                  {t('{{rules}} active rules · Up to {{max}} retries', {
                    rules: draft.rules.filter((r) => r.enabled).length,
                    max: draft.max_retries,
                  })}{' '}
                  · {draft.max_wait} {t('s')}
                </span>
                <Button
                  type='button'
                  size='sm'
                  disabled={draft.rules.length >= 32}
                  aria-expanded={templatesOpen || !draft.rules.length}
                  onClick={() => {
                    if (!draft.rules.length) add(template(t('New rule')))
                    else showTemplates(!templatesOpen)
                  }}
                >
                  <HugeiconsIcon icon={Add01Icon} data-icon='inline-start' />
                  {t('Add rule')}
                </Button>
              </div>
              {(templatesOpen || !draft.rules.length) && (
                <div className='bg-muted/40 flex flex-wrap gap-2 rounded-xl p-3'>
                  {[...templates, template(t('New rule'))].map((r) => (
                    <Button
                      key={r.name}
                      type='button'
                      variant='outline'
                      size='sm'
                      disabled={draft.rules.length >= 32}
                      onClick={() => add(r)}
                    >
                      + {r.name}
                    </Button>
                  ))}
                </div>
              )}
              {draft.rules.map((r, i) => (
                <section
                  key={r.rowId}
                  ref={selected === i ? current : null}
                  className={cn(
                    'min-w-0 rounded-xl border p-3',
                    selected === i && 'border-primary/50',
                    warnings[i] && 'border-destructive'
                  )}
                >
                  <div className='flex flex-wrap items-center gap-2'>
                    <Badge variant='secondary'>
                      {String(i + 1).padStart(2, '0')}
                    </Badge>
                    <Button
                      type='button'
                      className='min-w-0 flex-1 justify-start'
                      variant='ghost'
                      aria-expanded={selected === i}
                      onClick={() => select(selected === i ? -1 : i)}
                    >
                      <span className='truncate'>
                        {r.name || t('Rule name')}
                      </span>
                      <HugeiconsIcon
                        icon={selected === i ? ArrowUp01Icon : ArrowDown01Icon}
                      />
                    </Button>
                    <Switch
                      aria-label={`${t('Enabled')} ${r.name}`}
                      checked={r.enabled}
                      onCheckedChange={(enabled) => change(i, { enabled })}
                    />
                    <div
                      className={cn(
                        'w-full justify-end gap-1 sm:flex sm:w-auto',
                        selected === i ? 'flex' : 'hidden'
                      )}
                    >
                      {[
                        {
                          label: t('Move up'),
                          icon: ArrowUp01Icon,
                          disabled: i === 0,
                          run: () => move(i, -1),
                        },
                        {
                          label: t('Move down'),
                          icon: ArrowDown01Icon,
                          disabled: i === draft.rules.length - 1,
                          run: () => move(i, 1),
                        },
                        {
                          label: t('Duplicate'),
                          icon: Copy01Icon,
                          disabled: draft.rules.length >= 32,
                          run: () => add(r),
                        },
                        {
                          label: t('Delete'),
                          icon: Delete02Icon,
                          disabled: false,
                          run: () => setRemove(i),
                        },
                      ].map((a) => (
                        <Button
                          type='button'
                          key={a.label}
                          variant='ghost'
                          size='icon-sm'
                          title={a.label}
                          aria-label={`${a.label} ${r.name}`}
                          disabled={a.disabled}
                          onClick={a.run}
                        >
                          <HugeiconsIcon icon={a.icon} />
                        </Button>
                      ))}
                    </div>
                  </div>
                  <div className='mt-1 sm:pl-11'>
                    <Summary rule={r} backups={backups} />
                    {!!r.models.length && (
                      <p className='text-muted-foreground mt-1 line-clamp-2 text-xs wrap-anywhere'>{`${r.exclude ? t('Exclude selected models') : t('Client models')} · ${r.models.join(', ')}`}</p>
                    )}
                    {warnings[i] && (
                      <p className='text-destructive mt-1 text-sm'>
                        {t(warnings[i])}
                      </p>
                    )}
                  </div>
                  {selected === i && (
                    <div className='mt-4 border-t pt-4'>
                      <RuleEditor
                        rule={r}
                        models={p.models}
                        backups={backups}
                        change={(v) => change(i, v)}
                      />
                    </div>
                  )}
                </section>
              ))}
              <Transfer
                config={draft}
                models={p.models}
                change={(v) => {
                  select(-1)
                  update({ ...v, rules: v.rules.map(draftIds) })
                }}
              />
            </TabsContent>
            <TabsContent value='limits'>
              <FieldGroup className='gap-5'>
                <div className='grid gap-4 sm:grid-cols-2'>
                  <NumberInput
                    label={t('Max Retries')}
                    value={draft.max_retries}
                    min={1}
                    max={8}
                    change={(max_retries) => update({ max_retries })}
                  />
                  <NumberInput
                    label={t('Total wait (s)')}
                    value={draft.max_wait}
                    max={120}
                    change={(max_wait) => update({ max_wait })}
                  />
                </div>
                <Field>
                  <Field orientation='horizontal'>
                    <Switch
                      id={`${id}-required`}
                      checked={draft.buffer_required_tools ?? false}
                      onCheckedChange={(buffer_required_tools) =>
                        update({ buffer_required_tools })
                      }
                    />
                    <FieldLabel htmlFor={`${id}-required`}>
                      {t('Protect required tool calls')}
                    </FieldLabel>
                  </Field>
                  <FieldDescription>
                    {t(
                      'Hold required or named function streams until completion so errors can be retried. Single choice only, up to 1 MiB or 7 minutes.'
                    )}
                  </FieldDescription>
                </Field>
                <Field>
                  <Field orientation='horizontal'>
                    <Switch
                      id={id}
                      checked={draft.buffer_stream}
                      onCheckedChange={(buffer_stream) =>
                        update({ buffer_stream })
                      }
                    />
                    <FieldLabel htmlFor={id}>
                      {t('Inspect complete chat streams')}
                    </FieldLabel>
                  </Field>
                  <FieldDescription>
                    {t(
                      'Holds the reply until completion. This delays the first token. Only final chat text is checked for streams.'
                    )}
                  </FieldDescription>
                </Field>
              </FieldGroup>
            </TabsContent>
            <TabsContent value='test'>
              <TestPanel
                config={draft}
                models={p.models}
                id={p.id}
                backups={backups}
                invalid={!!error}
              />
            </TabsContent>
            <p className='text-muted-foreground mt-3 text-xs leading-relaxed'>
              {t(
                'Replies: Chat Completions only. No retry after delivery starts or on HTTP 401, 403, 504 or 524.'
              )}
            </p>
          </Tabs>
        )}
      </fieldset>
      <ConfirmDialog
        open={remove !== -1}
        onOpenChange={(v) => {
          if (!v) setRemove(-1)
        }}
        title={t('Delete rule')}
        desc={draft.rules[remove]?.name ?? ''}
        destructive
        confirmText={t('Delete')}
        handleConfirm={() => {
          update({ rules: draft.rules.filter((_, i) => i !== remove) })
          select(-1)
          setRemove(-1)
        }}
      />
      <ConfirmDialog
        open={discard}
        onOpenChange={setDiscard}
        title={t('Discard changes?')}
        desc={t('Retries and failover')}
        handleConfirm={p.close}
      />
    </Dialog>
  )
}

export function ChannelRecovery(p: Props) {
  const { control } = useFormContext<ChannelFormValues>()
  const { field } = useController({ control, name: 'recovery' })
  const [open, setOpen] = useState(false)
  const { t } = useTranslation()
  const modes = useModes()
  const saved = field.value ?? defaults
  return (
    <section
      className={cn(
        'flex flex-wrap items-center justify-between gap-3',
        p.className
      )}
    >
      <div className='flex min-w-0 flex-1 items-center gap-3'>
        <div className='bg-muted hidden size-10 shrink-0 items-center justify-center rounded-xl sm:flex'>
          <HugeiconsIcon icon={RefreshIcon} size={20} />
        </div>
        <div className='flex min-w-0 flex-col gap-1'>
          <div className='flex flex-wrap items-center gap-2'>
            <h3 className='text-sm font-medium'>{t('Retries and failover')}</h3>
            <Badge variant='secondary'>{modes[saved.mode]}</Badge>
          </div>
          <p className='text-muted-foreground text-sm'>
            {saved.mode === 'custom'
              ? t('{{rules}} active rules · Up to {{max}} retries', {
                  rules: saved.rules.filter((r) => r.enabled).length,
                  max: saved.max_retries,
                })
              : t(
                  'Handle upstream errors and unexpected replies on this channel.'
                )}
          </p>
        </div>
      </div>
      <Button
        type='button'
        variant='outline'
        size='sm'
        disabled={p.disabled}
        onClick={() => setOpen(true)}
      >
        {t('Manage rules')}
      </Button>
      {open && (
        <Editor
          {...p}
          saved={saved}
          close={() => setOpen(false)}
          apply={(value) => {
            field.onChange(value)
            setOpen(false)
          }}
        />
      )}
    </section>
  )
}
