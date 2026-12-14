import { useId } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cn } from '@/lib/utils'

import {
  type ControlGroup,
  restoreGroupOverrides,
  selectPanelOption,
} from '../lib/preset-controls'
import { presetRecord } from '../lib/preset-script-preparation'

export function PresetChoiceControls(props: {
  groups: ControlGroup[]
  paired: boolean
  config: Record<string, unknown>
  baseline?: Record<string, unknown>
  onChange: (config: Record<string, unknown>) => void
  onEdit: (id: string) => void
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const base = useId()
  if (!props.groups.length) return null
  const before = presetRecord(props.baseline?.entry_overrides)
  const now = presetRecord(props.config.entry_overrides)
  return (
    <FieldGroup
      className={cn(
        'grid min-w-0 gap-3',
        !props.paired && props.groups.length > 1 && 'md:grid-cols-2',
        !props.paired && props.groups.length > 2 && 'xl:grid-cols-3'
      )}
    >
      {props.groups.map((group, index) => {
        const active = group.items.filter((item) => item.enabled)
        const conflict = active.length > 1
        const selected = active.length === 1 ? active[0] : undefined
        const selection = selected ? `option:${selected.id}` : 'off'
        const changed = group.items.some(
          (item) => before[item.id] !== now[item.id]
        )
        const id = `${base}-${index}`
        const items = [
          { value: 'off', label: t('Off'), disabled: false, id: '' },
          ...group.items.map((item) => ({
            value: `option:${item.id}`,
            id: item.id,
            label: item.browserOnly
              ? `${item.label} · ${t('Browser only')}`
              : item.label,
            disabled: !!item.browserOnly,
          })),
        ]
        const choose = (value: string | null) => {
          const choice = items.find((item) => item.value === value)
          if (choice && !choice.disabled) {
            props.onChange(selectPanelOption(props.config, group, choice.id))
          }
        }
        return (
          <Field
            key={group.name}
            data-invalid={conflict}
            data-disabled={props.disabled}
            className='min-w-0 gap-1 rounded-xl border p-3'
          >
            <div className='flex min-w-0 flex-wrap items-center gap-1'>
              <FieldLabel
                htmlFor={id}
                className='min-w-0 flex-1 [overflow-wrap:anywhere]'
              >
                {group.name}
              </FieldLabel>
              {changed && (
                <Button
                  type='button'
                  variant='ghost'
                  size='sm'
                  className='max-sm:min-h-11'
                  aria-label={`${t('Undo')} · ${group.name}`}
                  disabled={props.disabled}
                  onClick={() =>
                    props.onChange(
                      restoreGroupOverrides(
                        props.config,
                        props.baseline,
                        group.items
                      )
                    )
                  }
                >
                  {t('Undo')}
                </Button>
              )}
              {selected && (
                <Button
                  type='button'
                  variant='outline'
                  size='sm'
                  className='max-sm:min-h-11'
                  aria-label={`${t('Entry')} · ${group.name} · ${selected.label}`}
                  onClick={() => props.onEdit(selected.id)}
                >
                  {t('Entry')}
                </Button>
              )}
            </div>
            {group.category && items.length > 16 ? (
              <Combobox
                id={id}
                aria-label={group.name}
                aria-invalid={conflict}
                aria-describedby={conflict ? `${id}-help` : undefined}
                options={items}
                value={conflict ? null : selection}
                searchPlaceholder={t('Search entries...')}
                className='h-11 min-w-0 max-sm:[&_[data-slot=input-group-addon]]:py-0 max-sm:[&_button]:size-11 [&_input]:h-full'
                popupClassName='[&_[role=option]]:min-h-11'
                disabled={props.disabled}
                onValueChange={choose}
              />
            ) : (
              <Select
                items={items}
                value={conflict ? null : selection}
                disabled={props.disabled}
                onValueChange={choose}
              >
                <SelectTrigger
                  id={id}
                  aria-invalid={conflict}
                  aria-describedby={
                    conflict || group.selector === 'mode'
                      ? `${id}-help`
                      : undefined
                  }
                  className='w-full min-w-0 max-sm:min-h-11'
                >
                  <SelectValue
                    className='min-w-0 truncate'
                    placeholder={t('Select')}
                  />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {items.map((item) => (
                      <SelectItem
                        key={item.value}
                        value={item.value}
                        disabled={item.disabled}
                        className='[overflow-wrap:anywhere] whitespace-normal max-sm:min-h-11'
                      >
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            )}
            {(conflict || group.selector === 'mode') && (
              <FieldDescription
                id={`${id}-help`}
                className='text-xs [overflow-wrap:anywhere]'
              >
                {conflict && (
                  <span className='text-destructive block'>
                    {t(
                      'Multiple active entries. Select one or clear this group.'
                    )}{' '}
                    {active.map((i) => i.label).join(' · ')}
                  </span>
                )}
                {group.selector === 'mode' &&
                  t(
                    'Changes entries only. Browser mode automation is unavailable.'
                  )}
              </FieldDescription>
            )}
          </Field>
        )
      })}
    </FieldGroup>
  )
}
