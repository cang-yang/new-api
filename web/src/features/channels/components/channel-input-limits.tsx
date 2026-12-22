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
import { useId } from 'react'
import { useController, useFormContext } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { ComboboxInput } from '@/components/ui/combobox-input'
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

import {
  type ChannelFormValues,
  inputTokenLimitValue,
} from '../lib/channel-form'

function LimitRow(props: {
  label: string
  value: string
  disabled?: boolean
  missing?: boolean
  onChange: (value: string) => void
  onReset?: () => void
}) {
  const { t, i18n } = useTranslation()
  const id = useId()
  const valid =
    (!props.onReset && !props.value) ||
    inputTokenLimitValue.safeParse(props.value).success
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  return (
    <Field
      orientation='responsive'
      data-invalid={!valid}
      data-disabled={props.disabled}
    >
      <FieldContent className='min-w-0 flex-1'>
        <FieldLabel htmlFor={id} className='break-all'>
          {props.label}
        </FieldLabel>
        {props.missing && (
          <FieldDescription>{t('No longer on this channel')}</FieldDescription>
        )}
        {!valid && (
          <FieldError id={`${id}-error`}>
            {t('Enter a whole number from 0 to 2147483647.')}
          </FieldError>
        )}
      </FieldContent>
      <div className='flex flex-wrap items-center gap-2'>
        <Input
          id={id}
          inputMode='numeric'
          className='w-36 tabular-nums'
          placeholder={props.onReset ? t('Input tokens') : t('Unlimited')}
          disabled={props.disabled}
          aria-invalid={!valid}
          aria-describedby={!valid ? `${id}-error` : undefined}
          value={props.value}
          onChange={(e) => props.onChange(e.target.value.trim())}
        />
        <span className='text-muted-foreground min-w-28 text-sm tabular-nums'>
          {valid &&
            (Number(props.value)
              ? `${formatNumber(Number(props.value), locale)} ${t('Tokens')}`
              : t('Unlimited'))}
        </span>
        {props.onReset && (
          <Button
            type='button'
            variant='ghost'
            size='sm'
            disabled={props.disabled}
            aria-label={`${t('Use default')} · ${props.label}`}
            onClick={props.onReset}
          >
            {t('Use default')}
          </Button>
        )}
      </div>
    </Field>
  )
}

export function ChannelInputLimits(props: {
  models: string[]
  disabled?: boolean
  className?: string
}) {
  const { t } = useTranslation()
  const { control } = useFormContext<ChannelFormValues>()
  const { field } = useController({ control, name: 'input_token_limits' })
  const limits = field.value ?? { default: '', models: [] }
  const active = new Set(props.models)
  const assigned = new Set(limits.models.map((row) => row.model))
  const choices = [...active]
    .filter((model) => !assigned.has(model))
    .map((model) => ({ label: model, value: model }))
  const picker = useId()
  return (
    <FieldSet className={props.className} disabled={props.disabled}>
      <FieldLegend>{t('Input tokens per request')}</FieldLegend>
      <FieldDescription>
        {t(
          'The gateway estimates the full input, including history and tools. Requests above the limit are rejected before forwarding. Output tokens do not count.'
        )}
      </FieldDescription>
      <FieldGroup className='gap-3'>
        <LimitRow
          label={t('Channel default')}
          disabled={props.disabled}
          value={limits.default}
          onChange={(value) => field.onChange({ ...limits, default: value })}
        />
        <Field>
          <FieldLabel htmlFor={picker}>{t('Model overrides')}</FieldLabel>
          <FieldDescription>
            {t(
              'Select a client model to override the default. Enter 0 for unlimited. All other models inherit the channel default.'
            )}
          </FieldDescription>
          <ComboboxInput
            id={picker}
            options={choices}
            placeholder={
              choices.length ? t('Search models') : t('No models available')
            }
            disabled={props.disabled || choices.length === 0}
            onValueChange={(model) => {
              if (active.has(model) && !assigned.has(model)) {
                field.onChange({
                  ...limits,
                  models: [
                    { model, limit: limits.default || '0' },
                    ...limits.models,
                  ],
                })
              }
            }}
          />
        </Field>
        {limits.models.map((row) => (
          <LimitRow
            key={row.model}
            label={row.model}
            value={row.limit}
            disabled={props.disabled}
            missing={!active.has(row.model)}
            onChange={(limit) =>
              field.onChange({
                ...limits,
                models: limits.models.map((item) =>
                  item.model === row.model ? { ...item, limit } : item
                ),
              })
            }
            onReset={() =>
              field.onChange({
                ...limits,
                models: limits.models.filter(
                  (item) => item.model !== row.model
                ),
              })
            }
          />
        ))}
      </FieldGroup>
    </FieldSet>
  )
}
