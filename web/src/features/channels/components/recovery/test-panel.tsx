import { useMutation } from '@tanstack/react-query'
import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { ComboboxInput } from '@/components/ui/combobox-input'
import {
  Field,
  FieldLabel,
  FieldDescription,
  FieldGroup,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { getPolicyConfig } from '@/features/system-settings/request-policies/api'
import { ROLE } from '@/lib/roles'
import { useAuthStore } from '@/stores/auth-store'

import { downloadConfiguration } from '../../lib/config-export'
import {
  recoverySchema,
  type Recovery,
  type Backup,
  type Rule,
  template,
  uniqueName,
} from '../../lib/recovery'
import { preview, type Sample } from '../../lib/recovery-preview'
import { PickOne, Summary } from './rule-editor'

export function TestPanel(p: {
  config: Recovery
  id: number | null
  models: string[]
  backups: Backup[]
  invalid: boolean
}) {
  const { t } = useTranslation()
  const id = useId()
  const [sample, set] = useState<Sample>({
    model: p.models[0] ?? '',
    status: 503,
    text: '',
    code: '',
    stage: 'error',
    structured: false,
  })
  const test = useMutation({
    mutationFn: () => preview(p.config, p.id, sample),
  })
  const edit = (v: Partial<Sample>) => {
    test.reset()
    set({ ...sample, ...v })
  }
  const rule = test.data && p.config.rules[test.data.index]
  return (
    <FieldGroup className='gap-4'>
      <FieldDescription>
        {t('Test this draft without sending requests or charging tokens.')}
      </FieldDescription>
      <div className='grid gap-4 sm:grid-cols-2'>
        <Field>
          <FieldLabel htmlFor={id}>{t('Client model')}</FieldLabel>
          <ComboboxInput
            id={id}
            value={sample.model}
            options={p.models.map((value) => ({ label: value, value }))}
            onValueChange={(model) => edit({ model })}
          />
        </Field>
        <PickOne
          label={t('Sample type')}
          value={sample.stage}
          change={(stage) => edit({ stage, text: '' })}
          items={[
            ['error', t('Upstream error')],
            ['transport', t('Connection failure')],
            ['final', t('Before client delivery')],
            ['upstream', t('Upstream response')],
          ]}
        />
        {sample.stage === 'error' && (
          <>
            <Field>
              <FieldLabel htmlFor={`${id}-status`}>
                {t('HTTP status code')}
              </FieldLabel>
              <Input
                type='number'
                id={`${id}-status`}
                value={sample.status || ''}
                onChange={(e) => edit({ status: Number(e.target.value) })}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-code`}>{t('Error code')}</FieldLabel>
              <Input
                id={`${id}-code`}
                value={sample.code}
                onChange={(e) => edit({ code: e.target.value })}
              />
            </Field>
          </>
        )}
      </div>
      {sample.stage !== 'transport' && (
        <Field>
          <FieldLabel htmlFor={`${id}-sample`}>
            {sample.stage === 'error'
              ? t('Error message')
              : t('Assistant text')}
          </FieldLabel>
          <Textarea
            id={`${id}-sample`}
            rows={4}
            value={sample.text}
            onChange={(e) => edit({ text: e.target.value })}
          />
        </Field>
      )}
      <Field orientation='horizontal'>
        <Switch
          id={`${id}-structured`}
          checked={sample.structured}
          onCheckedChange={(structured) => edit({ structured })}
        />
        <FieldLabel htmlFor={`${id}-structured`}>
          {t('Structured request')}
        </FieldLabel>
      </Field>
      <Button
        type='button'
        className='self-start'
        disabled={p.invalid || !sample.model || test.isPending}
        onClick={() => test.mutate()}
      >
        {t('Test rules')}
      </Button>
      {test.data && (
        <div role='status' className='bg-muted/40 rounded-xl border p-4'>
          {test.data.blocked && <p>{t('System retry exclusion')}</p>}
          {rule ? (
            <>
              <h4 className='font-medium'>
                {t('Rule matched')} · {rule.name}
              </h4>
              {!test.data.blocked && (
                <Summary rule={rule} backups={p.backups} />
              )}
            </>
          ) : (
            <p>{t('No matching rule')}</p>
          )}
        </div>
      )}
    </FieldGroup>
  )
}

export function Transfer(p: {
  config: Recovery
  models: string[]
  change: (config: Recovery) => void
}) {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)
  const root = useAuthStore((s) => s.auth.user?.role === ROLE.SUPER_ADMIN)
  const system = useMutation({
    mutationFn: getPolicyConfig,
    onSuccess: (data) => {
      const source = JSON.parse(data.options.ContentFailoverConfig || '{}') as {
        rules?: Array<
          Pick<
            Rule,
            | 'name'
            | 'kind'
            | 'models'
            | 'pattern'
            | 'field_type'
            | 'structured_only'
          > & {
            scope: string
            target: string
            action: string
            stages: string[]
          }
        >
      }
      const rules = [...p.config.rules]
      for (const item of source.rules ?? []) {
        const models = (item.models ?? []).filter((m) => p.models.includes(m))
        if (item.scope === 'include' && !models.length) continue
        for (const stage of item.stages) {
          rules.push({
            ...template(uniqueName(rules, item.name), item.kind),
            enabled: false,
            pattern: item.pattern ?? '',
            body: item.target === 'body',
            upstream: stage === 'upstream',
            models: item.scope === 'all' ? [] : models,
            exclude: item.scope === 'exclude',
            field_type: item.field_type,
            structured_only: item.structured_only,
            effect: item.action === 'observe' ? 'observe' : 'retry',
            steps: [
              {
                action: 'auto',
                attempts: 1,
                delay: 0,
                cooldown: item.action === 'cooldown' ? 30 : 0,
              },
            ],
          })
        }
      }
      if (rules.length === p.config.rules.length) {
        toast.info(t('No matching rule'))
        return
      }
      const next = recoverySchema.safeParse({ ...p.config, rules })
      if (!next.success) {
        toast.error(t('Invalid rule file'))
        return
      }
      p.change(next.data)
      toast.success(t('Imported rules are off until enabled.'))
    },
  })
  async function load(file: File) {
    try {
      if (file.size > 262144) throw new Error()
      const imported = recoverySchema.parse(JSON.parse(await file.text()))
      const rules = [...p.config.rules]
      for (const rule of imported.rules) {
        rules.push({
          ...rule,
          enabled: false,
          name: uniqueName(rules, rule.name),
        })
      }
      if (rules.length > 32 || !imported.rules.length) throw new Error()
      p.change({ ...p.config, rules })
      toast.success(t('Imported rules are off until enabled.'))
    } catch {
      toast.error(t('Invalid rule file'))
    }
  }
  return (
    <div className='flex flex-wrap gap-2'>
      {root && (
        <Button
          type='button'
          variant='ghost'
          size='sm'
          disabled={system.isPending}
          onClick={() => system.mutate()}
        >
          {t('Import rules')} · {t('Content failover')}
        </Button>
      )}
      <Input
        type='file'
        ref={input}
        accept='.json'
        className='hidden'
        onChange={(e) => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (file) void load(file)
        }}
      />
      <Button
        type='button'
        variant='ghost'
        size='sm'
        onClick={() => input.current?.click()}
      >
        {t('Import rules')}
      </Button>
      <Button
        type='button'
        variant='ghost'
        size='sm'
        disabled={
          !p.config.rules.length || !recoverySchema.safeParse(p.config).success
        }
        onClick={() =>
          downloadConfiguration(
            recoverySchema.parse(p.config),
            'channel-recovery.json'
          )
        }
      >
        {t('Export rules')}
      </Button>
    </div>
  )
}
