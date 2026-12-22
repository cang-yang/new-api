import { Add01Icon, Delete02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'

import { MultiSelect } from '@/components/multi-select'
import { Button } from '@/components/ui/button'
import { ComboboxInput } from '@/components/ui/combobox-input'
import {
  Field,
  FieldLabel,
  FieldGroup,
  FieldDescription,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectGroup,
  SelectItem,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'

import {
  type Rule,
  type Step,
  type Backup,
  isContent,
  draftIds,
} from '../../lib/recovery'

export function PickOne<T extends string>(p: {
  label: string
  value: T
  items: [T, string][]
  change: (v: T) => void
}) {
  const id = useId()
  const items = p.items.map(([value, label]) => ({ value, label }))
  return (
    <Field>
      <FieldLabel htmlFor={id}>{p.label}</FieldLabel>
      <Select
        items={items}
        value={p.value}
        onValueChange={(v) => {
          if (v) p.change(v)
        }}
      >
        <SelectTrigger id={id} className='w-full'>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {items.map((x) => (
              <SelectItem key={x.value} value={x.value}>
                {x.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </Field>
  )
}
export function NumberInput(p: {
  label: string
  value: number
  max: number
  min?: number
  change: (n: number) => void
}) {
  const id = useId()
  const invalid =
    !Number.isInteger(p.value) || p.value < (p.min ?? 0) || p.value > p.max
  return (
    <Field data-invalid={invalid}>
      <FieldLabel htmlFor={id}>
        {p.label}{' '}
        <span className='text-muted-foreground text-xs'>
          {p.min ?? 0}–{p.max}
        </span>
      </FieldLabel>
      <Input
        type='number'
        id={id}
        min={p.min ?? 0}
        max={p.max}
        value={Number.isNaN(p.value) ? '' : p.value}
        aria-invalid={invalid}
        onChange={(e) => p.change(e.target.valueAsNumber)}
      />
    </Field>
  )
}
function useLabels() {
  const { t } = useTranslation()
  return {
    kinds: {
      status: t('HTTP status code'),
      error: t('Upstream error'),
      transport: t('Connection failure'),
      contains: t('Contains'),
      preset_regex: t('Regular expression'),
      regex: t('Regular expression (Go)'),
      empty: t('Empty reply'),
      invalid_json: t('Invalid JSON'),
      field: t('Missing or invalid field'),
    },
    actions: {
      same: t('Retry this channel'),
      auto: t('Try another channel'),
      target: t('Selected backup'),
    },
    effects: {
      retry: t('Retry'),
      stop: t('Stop Retry'),
      observe: t('Observe only'),
    },
  }
}

export function Summary(p: { rule: Rule; backups: Backup[] }) {
  const { t } = useTranslation()
  const { kinds, actions, effects } = useLabels()
  const r = p.rule
  const condition = [kinds[r.kind], r.statuses, r.code, r.pattern]
    .filter(Boolean)
    .join(' · ')
  const plan = r.steps
    .map((s) => {
      let name = actions[s.action]
      if (s.action === 'target' && s.channel) {
        name =
          p.backups.find((b) => b.id === s.channel)?.name ?? `#${s.channel}`
      }
      return `${name} × ${s.attempts} · ${s.delay} ${t('s')}${s.backoff ? ' ↗' : ''}`
    })
    .join(' → ')
  return (
    <div className='flex min-w-0 flex-col gap-1 text-sm'>
      <p
        className='text-muted-foreground line-clamp-2 wrap-anywhere'
        title={condition}
      >
        {condition}
      </p>
      <p className='text-foreground wrap-anywhere'>
        {r.effect === 'retry' ? plan : effects[r.effect]}
      </p>
    </div>
  )
}

export function RuleEditor(p: {
  rule: Rule
  models: string[]
  backups: Backup[]
  change: (v: Rule) => void
}) {
  const { t } = useTranslation()
  const { kinds, actions, effects } = useLabels()
  const id = useId()
  const r = p.rule
  const edit = (patch: Partial<Rule>) => p.change({ ...r, ...patch })
  const step = (index: number, patch: Partial<Step>) =>
    edit({
      steps: r.steps.map((s, i) => (i === index ? { ...s, ...patch } : s)),
    })
  const models = p.models.map((value) => ({ value, label: value }))
  return (
    <FieldGroup className='gap-5'>
      <div className='grid min-w-0 gap-4 sm:grid-cols-2'>
        <Field>
          <FieldLabel htmlFor={`${id}-name`}>{t('Rule name')}</FieldLabel>
          <Input
            id={`${id}-name`}
            maxLength={80}
            value={r.name}
            onChange={(e) => edit({ name: e.target.value })}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-models`}>{t('Client models')}</FieldLabel>
          <MultiSelect
            id={`${id}-models`}
            options={models}
            selected={r.models}
            onChange={(v) => edit({ models: v })}
            preserveSelectionOnEscape
            allowCreate={false}
            placeholder={t('All models on this channel')}
          />
        </Field>
      </div>
      {r.models.length > 0 && (
        <Field orientation='horizontal'>
          <Switch
            id={`${id}-exclude`}
            checked={!!r.exclude}
            onCheckedChange={(exclude) => edit({ exclude })}
          />
          <FieldLabel htmlFor={`${id}-exclude`}>
            {t('Exclude selected models')}
          </FieldLabel>
        </Field>
      )}
      <div className='grid gap-4 sm:grid-cols-2'>
        <PickOne
          label={t('Trigger')}
          value={r.kind}
          items={Object.entries(kinds) as [Rule['kind'], string][]}
          change={(kind) =>
            edit({
              kind,
              pattern: '',
              code: '',
              statuses: kind === 'status' ? '502, 503' : '',
              body: false,
              upstream: false,
              field_type: kind === 'field' ? 'any' : undefined,
              structured_only: false,
            })
          }
        />
        {(r.kind === 'status' || r.kind === 'error') && (
          <Field>
            <FieldLabel htmlFor={`${id}-status`}>
              {t('HTTP status code')}
              {r.kind === 'error' && ` · ${t('Optional')}`}
            </FieldLabel>
            <Input
              id={`${id}-status`}
              placeholder='429, 500-503'
              value={r.statuses ?? ''}
              onChange={(e) => edit({ statuses: e.target.value })}
            />
          </Field>
        )}
        {isContent(r.kind) && (
          <PickOne
            label={t('Check at')}
            value={r.upstream ? 'upstream' : 'final'}
            items={[
              ['upstream', t('Upstream response')],
              ['final', t('Before client delivery')],
            ]}
            change={(v) => edit({ upstream: v === 'upstream' })}
          />
        )}
      </div>
      {r.kind === 'error' && (
        <Field>
          <FieldLabel htmlFor={`${id}-code`}>{t('Error code')}</FieldLabel>
          <Input
            id={`${id}-code`}
            value={r.code ?? ''}
            placeholder='rate_limit_exceeded'
            onChange={(e) => edit({ code: e.target.value })}
          />
          <FieldDescription>
            {t('All filled conditions must match.')}
          </FieldDescription>
        </Field>
      )}
      {!['transport', 'status', 'empty', 'invalid_json'].includes(r.kind) && (
        <Field>
          <FieldLabel htmlFor={`${id}-pattern`}>
            {r.kind === 'error' ? t('Error message regex') : kinds[r.kind]}
          </FieldLabel>
          <Textarea
            id={`${id}-pattern`}
            rows={2}
            className='font-mono'
            value={r.pattern}
            onChange={(e) => edit({ pattern: e.target.value })}
          />
        </Field>
      )}
      {r.kind === 'field' && (
        <PickOne
          label={t('Type')}
          value={r.field_type ?? 'any'}
          items={[
            ['any', t('Any type')],
            ...['string', 'number', 'boolean', 'array', 'object'].map(
              (v): [string, string] => [v, v]
            ),
          ]}
          change={(field_type) => edit({ field_type })}
        />
      )}
      {isContent(r.kind) && (
        <div className='flex flex-wrap gap-4'>
          {r.kind !== 'empty' && (
            <Field orientation='horizontal' className='w-auto'>
              <Switch
                id={`${id}-raw`}
                checked={!!r.body}
                onCheckedChange={(body) => edit({ body })}
              />
              <FieldLabel htmlFor={`${id}-raw`}>
                {t('Match raw response')}
              </FieldLabel>
            </Field>
          )}
          <Field orientation='horizontal' className='w-auto'>
            <Switch
              id={`${id}-json`}
              checked={!!r.structured_only}
              onCheckedChange={(structured_only) => edit({ structured_only })}
            />
            <FieldLabel htmlFor={`${id}-json`}>
              {t('Structured requests only')}
            </FieldLabel>
          </Field>
        </div>
      )}
      <PickOne
        label={t('On match')}
        value={r.effect}
        items={Object.entries(effects) as [Rule['effect'], string][]}
        change={(effect) => edit({ effect })}
      />
      {r.effect === 'retry' && (
        <>
          {r.steps.map((s, index) => (
            <div
              key={s.rowId}
              className='bg-muted/40 flex min-w-0 flex-col gap-3 rounded-xl border p-3'
            >
              <div className='flex items-center justify-between gap-2'>
                <h4 className='text-sm font-medium'>
                  {index + 1} ·{' '}
                  {index
                    ? t('If still failing')
                    : t('First attempt after a match')}
                </h4>
                {r.steps.length > 1 && (
                  <Button
                    type='button'
                    size='icon-sm'
                    variant='ghost'
                    aria-label={t('Remove step')}
                    onClick={() =>
                      edit({ steps: r.steps.filter((_, i) => i !== index) })
                    }
                  >
                    <HugeiconsIcon icon={Delete02Icon} />
                  </Button>
                )}
              </div>
              <div className='grid grid-cols-2 gap-3 sm:grid-cols-[minmax(0,1.6fr)_1fr_1fr]'>
                <div className='col-span-2 min-w-0 sm:col-span-1'>
                  <PickOne
                    label={t('Action')}
                    value={s.action}
                    items={
                      Object.entries(actions) as [Step['action'], string][]
                    }
                    change={(action) =>
                      step(index, {
                        action,
                        channel: undefined,
                        cooldown: 0,
                        rebuild: false,
                      })
                    }
                  />
                </div>
                <NumberInput
                  label={t('Attempts')}
                  value={s.attempts}
                  min={1}
                  max={5}
                  change={(attempts) => step(index, { attempts })}
                />
                <NumberInput
                  label={t('Delay (s)')}
                  value={s.delay}
                  max={60}
                  change={(delay) => step(index, { delay })}
                />
              </div>
              {s.action === 'target' && (
                <Field>
                  <FieldLabel htmlFor={`${id}-backup-${index}`}>
                    {t('Selected backup')}
                  </FieldLabel>
                  <ComboboxInput
                    id={`${id}-backup-${index}`}
                    placeholder={t('Select channel')}
                    emptyText={t('No eligible backup channel')}
                    options={p.backups
                      .filter((b) =>
                        b.models
                          .split(',')
                          .some(
                            (m) =>
                              p.models.includes(m) &&
                              (!r.models.length ||
                                r.models.includes(m) !== !!r.exclude)
                          )
                      )
                      .map((b) => ({
                        label: `${b.name} #${b.id}`,
                        value: String(b.id),
                        description: b.group,
                      }))}
                    value={String(s.channel ?? '')}
                    onValueChange={(v) => step(index, { channel: Number(v) })}
                  />
                  <FieldDescription>
                    {t(
                      'The backup must accept the same client model and group.'
                    )}
                  </FieldDescription>
                </Field>
              )}
              {s.attempts > 1 && (
                <Field orientation='horizontal'>
                  <Switch
                    id={`${id}-delay-${index}`}
                    checked={!!s.backoff}
                    onCheckedChange={(backoff) => step(index, { backoff })}
                  />
                  <FieldLabel htmlFor={`${id}-delay-${index}`}>
                    {t('Double the delay each time')}
                  </FieldLabel>
                </Field>
              )}
              {s.action !== 'same' && (
                <Field>
                  <NumberInput
                    label={`${t('Cooldown')} (${t('s')})`}
                    value={s.cooldown ?? 0}
                    max={3600}
                    change={(cooldown) => step(index, { cooldown })}
                  />
                  <FieldDescription>
                    {t(
                      'On switch, immediately pause the previous channel for this model. 0 disables cooldown.'
                    )}
                  </FieldDescription>
                </Field>
              )}
              {s.action !== 'same' && (
                <Field orientation='horizontal'>
                  <Switch
                    id={`${id}-build-${index}`}
                    checked={!!s.rebuild}
                    onCheckedChange={(rebuild) => step(index, { rebuild })}
                  />
                  <FieldLabel htmlFor={`${id}-build-${index}`}>
                    {t('Rebuild original chat with backup presets')}
                  </FieldLabel>
                </Field>
              )}
            </div>
          ))}
          <Button
            type='button'
            variant='outline'
            className='self-start'
            disabled={r.steps.length >= 6}
            onClick={() =>
              edit({
                steps: draftIds({
                  ...r,
                  steps: [
                    ...r.steps,
                    { action: 'auto', attempts: 1, delay: 0 },
                  ],
                }).steps,
              })
            }
          >
            <HugeiconsIcon data-icon='inline-start' icon={Add01Icon} />
            {t('Add step')}
          </Button>
        </>
      )}
    </FieldGroup>
  )
}
