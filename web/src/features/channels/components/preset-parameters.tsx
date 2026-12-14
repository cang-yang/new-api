import { useId } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'

import type { Editor } from '../lib/preset-controls'
import { presetRecord } from '../lib/preset-script-preparation'

export function PresetParameters(props: {
  config: Editor['config']
  disabled?: boolean
  onChange: (config: Editor['config']) => void
}) {
  const { t } = useTranslation()
  const id = useId()
  const preset = presetRecord(props.config.preset)
  const fields = [
    ['temperature', t('Temperature'), 0, 2],
    ['top_p', t('Top P'), 0, 1],
    ['frequency_penalty', t('Frequency Penalty'), -2, 2],
    ['presence_penalty', t('Presence Penalty'), -2, 2],
    ['seed', t('Seed'), -1, Number.MAX_SAFE_INTEGER],
  ] as const
  return (
    <FieldGroup>
      <FieldDescription>
        {t(
          'Clear a value to stop setting it from this preset. Channel priority still applies.'
        )}
      </FieldDescription>
      <div className='grid gap-5 sm:grid-cols-2'>
        {fields.map(([key, label, min, max]) => (
          <Field key={key}>
            <FieldLabel htmlFor={`${id}-${key}`}>{label}</FieldLabel>
            <Input
              id={`${id}-${key}`}
              type='number'
              step={key === 'seed' ? 1 : 'any'}
              min={min}
              max={max}
              disabled={props.disabled}
              placeholder={t('Default')}
              defaultValue={String(preset[key] ?? '')}
              onChange={(e) => {
                const input = e.currentTarget
                const next = { ...preset }
                if (input.validity.valid) {
                  if (input.value === '') delete next[key]
                  else next[key] = input.valueAsNumber
                  props.onChange({ ...props.config, preset: next })
                }
              }}
              onBlur={(e) => {
                if (!e.target.validity.valid) {
                  e.target.value = String(preset[key] ?? '')
                }
              }}
            />
            <FieldDescription>
              {min} – {max}
            </FieldDescription>
          </Field>
        ))}
      </div>
    </FieldGroup>
  )
}
