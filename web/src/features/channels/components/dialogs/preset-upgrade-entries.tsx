import { useId, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Field,
  FieldGroup,
  FieldLabel,
  FieldTitle,
} from '@/components/ui/field'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

import type { UpgradePlan } from '../../lib/preset-upgrade'

type Entry = UpgradePlan['changes'][number]

function EntryDetails(props: { entry: Entry }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className='text-muted-foreground cursor-pointer py-2 text-sm'>
        {t('View details')}
      </summary>
      {open && (
        <div className='mt-2 grid gap-3 md:grid-cols-2'>
          {(['before', 'after'] as const).map((side) => (
            <div key={side} className='min-w-0'>
              <p>{side === 'before' ? t('Current version') : t('New file')}</p>
              <pre className='max-h-60 overflow-auto text-xs [overflow-wrap:anywhere] whitespace-pre-wrap'>
                {props.entry[side]}
              </pre>
            </div>
          ))}
        </div>
      )}
    </details>
  )
}

type EntryProps = {
  entries: Entry[]
  keep: ReadonlySet<string>
  choose: (ids: Iterable<string>, keep: boolean) => void
}

export function EntryDecisions(
  props: EntryProps & {
    unresolved: ReadonlySet<string>
    first: RefObject<HTMLDivElement | null>
  }
) {
  const { t, i18n } = useTranslation()
  const remaining = props.unresolved.size
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const first = props.unresolved.values().next().value
  return (
    <FieldGroup className='min-w-0 gap-3'>
      {props.entries.length > 1 && remaining > 0 && (
        <div className='flex flex-wrap gap-2'>
          <Button
            type='button'
            variant='outline'
            className='h-auto min-h-11 max-w-full whitespace-normal'
            onClick={() => props.choose(props.unresolved, true)}
          >
            {t('Keep current for unresolved entries')} ·{' '}
            {formatNumber(remaining, locale)}
          </Button>
          <Button
            type='button'
            variant='outline'
            className='h-auto min-h-11 max-w-full whitespace-normal'
            onClick={() => props.choose(props.unresolved, false)}
          >
            {t('Use incoming for unresolved entries')} ·{' '}
            {formatNumber(remaining, locale)}
          </Button>
        </div>
      )}
      {props.entries.map((entry) => {
        const pending = props.unresolved.has(entry.id)
        const name = entry.name || entry.id
        const value = props.keep.has(entry.id) ? 'current' : 'incoming'
        return (
          <Field
            key={entry.id}
            ref={entry.id === first ? props.first : undefined}
            className='min-w-0 gap-2 rounded-lg border p-3 [overflow-wrap:anywhere]'
          >
            <div className='flex flex-wrap items-center gap-2'>
              <FieldTitle>{name}</FieldTitle>
              {pending && (
                <Badge variant='secondary'>{t('Needs confirmation')}</Badge>
              )}
              <span className='text-muted-foreground text-xs'>
                {entry.unknownBase
                  ? t('Original value unknown')
                  : t('Both versions changed')}
              </span>
            </div>
            <RadioGroup
              aria-label={name}
              value={pending ? '' : value}
              onValueChange={(side) =>
                props.choose([entry.id], side === 'current')
              }
              className='min-w-0 grid-cols-2'
            >
              <FieldLabel className='min-h-11 w-full min-w-0'>
                <Field orientation='horizontal' className='min-h-11 flex-1'>
                  <RadioGroupItem value='current' />
                  {entry.deletedBy === 'local'
                    ? t('Keep deleted')
                    : t('Keep current version')}
                </Field>
              </FieldLabel>
              <FieldLabel className='min-h-11 w-full min-w-0'>
                <Field orientation='horizontal' className='min-h-11 flex-1'>
                  <RadioGroupItem value='incoming' />
                  {entry.deletedBy === 'author'
                    ? t('Accept deletion')
                    : t('Use new file')}
                </Field>
              </FieldLabel>
            </RadioGroup>
            <EntryDetails entry={entry} />
          </Field>
        )
      })}
    </FieldGroup>
  )
}

export function OtherEntries(props: EntryProps & { collapsible: boolean }) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(!props.collapsible)
  const id = useId()
  if (!props.entries.length) return null
  return (
    <>
      {props.collapsible && (
        <Button
          type='button'
          variant='outline'
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
          className='h-auto min-h-11 whitespace-normal'
        >
          {t('Other changed entries')} ·{' '}
          {formatNumber(
            props.entries.length,
            toIntlLocale(i18n.resolvedLanguage || i18n.language)
          )}
        </Button>
      )}
      <div id={id} hidden={!open}>
        {open && (
          <FieldGroup className='gap-3'>
            {props.entries.map((entry) => (
              <Field
                key={entry.id}
                className='min-w-0 gap-1 rounded-lg border p-3'
              >
                <FieldLabel className='min-h-11 w-full [overflow-wrap:anywhere]'>
                  <Checkbox
                    checked={props.keep.has(entry.id)}
                    onCheckedChange={(checked) =>
                      props.choose([entry.id], checked)
                    }
                  />
                  {entry.name || entry.id}
                  {entry.deletedBy === 'local' && (
                    <span>
                      {t('Removed locally · check to keep it removed')}
                    </span>
                  )}
                </FieldLabel>
                <EntryDetails entry={entry} />
              </Field>
            ))}
          </FieldGroup>
        )}
      </div>
    </>
  )
}
