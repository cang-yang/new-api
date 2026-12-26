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
import { useController, useFormContext, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldSet,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

import {
  type ChannelFormValues,
  defaultStreamGuard,
  STREAM_GUARD_TYPES,
  streamGuardError,
} from '../lib/channel-form'

export function ChannelStreamGuard(props: {
  disabled: boolean
  className?: string
}) {
  const { t, i18n } = useTranslation()
  const id = useId()
  const { control } = useFormContext<ChannelFormValues>()
  const { field } = useController({ control, name: 'stream_guard' })
  const [type, passthrough] = useWatch({
    control,
    name: ['type', 'pass_through_body_enabled'],
  })
  if (!STREAM_GUARD_TYPES.has(type)) return null
  const value = field.value ?? defaultStreamGuard
  const error = streamGuardError(value)
  const seconds = Number(value.timeout) - Number(value.reserve)
  const fields = [
    ['timeout', t('Downstream limit (seconds)')],
    ['reserve', t('Safety margin (seconds)')],
    ['tokens', t('Output token cap (optional)')],
  ] as const
  return (
    <FieldSet className={props.className} disabled={props.disabled}>
      <Field orientation='horizontal'>
        <FieldContent>
          <FieldLabel htmlFor={id}>
            {t('Downstream timeout protection')}
          </FieldLabel>
          <FieldDescription id={`${id}-scope`}>
            {t(
              'End streaming text before a proxy disconnects. Direct Chat Completions only; excludes tools, structured output and buffered replies.'
            )}
          </FieldDescription>
        </FieldContent>
        <Switch
          id={id}
          ref={field.ref}
          aria-describedby={`${id}-scope`}
          disabled={props.disabled}
          checked={value.enabled}
          onCheckedChange={(enabled) => field.onChange({ ...value, enabled })}
        />
      </Field>
      {value.enabled && (
        <FieldGroup className='gap-3'>
          <div className='grid gap-3 sm:grid-cols-3'>
            {fields.map(([key, label]) => {
              const invalid = error?.field === key
              return (
                <Field key={key} data-invalid={invalid}>
                  <FieldLabel htmlFor={`${id}-${key}`}>{label}</FieldLabel>
                  <Input
                    id={`${id}-${key}`}
                    inputMode='numeric'
                    autoComplete='off'
                    value={value[key]}
                    onChange={(e) =>
                      field.onChange({ ...value, [key]: e.target.value })
                    }
                    onBlur={field.onBlur}
                    disabled={props.disabled}
                    aria-invalid={invalid}
                    aria-describedby={invalid ? `${id}-error` : undefined}
                  />
                  {invalid && (
                    <FieldError id={`${id}-error`}>
                      {t(error.message)}
                    </FieldError>
                  )}
                </Field>
              )
            })}
          </div>
          <FieldDescription>
            {passthrough
              ? t(
                  'Body passthrough skips the token cap. The timer still applies.'
                )
              : t(
                  'A lower client limit always wins. Leave blank for time protection only.'
                )}
          </FieldDescription>
          <Field>
            <FieldLabel htmlFor={`${id}-notice`}>
              {t('Early stop message (optional)')}
            </FieldLabel>
            <Textarea
              id={`${id}-notice`}
              aria-describedby={`${id}-notice-help`}
              maxLength={500}
              value={value.notice}
              onChange={(e) =>
                field.onChange({ ...value, notice: e.target.value })
              }
              onBlur={field.onBlur}
              disabled={props.disabled}
            />
            <FieldDescription id={`${id}-notice-help`}>
              {t(
                'Appended to the reply only when the timer stops generation. Leave blank to send no message.'
              )}
            </FieldDescription>
          </Field>
          {!error && (
            <div
              role='status'
              className='bg-muted rounded-lg px-3 py-2 text-sm'
            >
              {t(
                'At {{seconds}} s from request start, stop the upstream and return available text with finish_reason=length. No text means a timeout.',
                {
                  seconds: formatNumber(
                    seconds,
                    toIntlLocale(i18n.resolvedLanguage || i18n.language)
                  ),
                }
              )}
            </div>
          )}
        </FieldGroup>
      )}
    </FieldSet>
  )
}
