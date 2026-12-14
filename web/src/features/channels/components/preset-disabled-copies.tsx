import { useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { EmptyState } from '@/components/empty-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Field, FieldLabel } from '@/components/ui/field'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

import type { RegexRule, importRegexScripts } from '../lib/regex-rules'

type CopyProps = {
  rules: RegexRule[]
  imported: ReturnType<typeof importRegexScripts>
  total: number
}

// Filters are local to this read-only list. Import always uses the directions
// selected above it, even when no row is currently visible.
export function PresetDisabledCopies(props: CopyProps) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const base = useId()
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [direction, setDirection] = useState('')
  const [reason, setReason] = useState('')
  const labels = new Map([
    ['send', t('Send')],
    ['receive', t('Receive')],
    ['author', t('Disabled by author')],
    ['display', t('Display only')],
    ['unsupported', t('Unsupported settings')],
    ['override', t('Disabled in your preset')],
  ])
  const rows = props.rules.map((rule) => {
    let why = 'author'
    if (props.imported.unsupportedIds.has(rule.id)) why = 'unsupported'
    else if (props.imported.displayOnlyIds.has(rule.id)) why = 'display'
    else if (props.imported.overrideIds.has(rule.id)) why = 'override'
    return {
      id: rule.id,
      stage: rule.stage,
      why,
      name: rule.name || t('Regex rule'),
    }
  })
  const groups = [
    {
      label: t('Direction'),
      items: new Set(rows.map((r) => r.stage)),
      value: direction,
      change: setDirection,
    },
    {
      label: t('Reason'),
      items: new Set(rows.map((r) => r.why)),
      value: reason,
      change: setReason,
    },
  ].filter((group) => group.items.size > 1)
  const terms = query.trim().toLowerCase().split(/\s+/)
  const results = rows.filter((row) => {
    if (direction && row.stage !== direction) return false
    if (reason && row.why !== reason) return false
    const text = [row.name, labels.get(row.stage), labels.get(row.why)]
      .join(' ')
      .toLowerCase()
    return terms.every((term) => text.includes(term))
  })
  const filters = [direction, reason].filter(Boolean)
  // Opening a long list often leaves the first result below the fixed footer.
  // Scroll only the dialog's reading area; don't summon the mobile keyboard.
  useLayoutEffect(() => {
    const field = input.current
    const pane = field?.closest<HTMLElement>('[data-slot="field-group"]')
    if (!field || !pane) return
    const box = pane.getBoundingClientRect()
    const top = field.getBoundingClientRect().top
    const list = document.getElementById(`${base}-results`)
    const target = list?.children[1] ?? list?.firstElementChild ?? list
    if (
      top < box.top ||
      (target && target.getBoundingClientRect().bottom > box.bottom)
    ) {
      pane.scrollTop += top - box.top - 6
    }
  }, [base, direction, reason, query])
  return (
    <>
      {rows.length > 6 && (
        <Field className='min-w-0 gap-1'>
          <FieldLabel htmlFor={base} className='sr-only'>
            {t('Name, direction or reason')}
          </FieldLabel>
          <div className='flex min-w-0 items-center gap-2'>
            <InputGroup className='h-11 min-w-0 flex-1'>
              <InputGroupInput
                id={base}
                ref={input}
                type='search'
                aria-controls={`${base}-results`}
                aria-describedby={`${base}-status`}
                placeholder={t('Name, direction or reason')}
                className='h-full min-w-0 [&::-webkit-search-cancel-button]:hidden'
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault()
                  }
                }}
              />
              {query && (
                <InputGroupAddon align='inline-end' className='py-0'>
                  <InputGroupButton
                    size='icon-sm'
                    className='size-11'
                    aria-label={t('Clear search')}
                    onClick={() => {
                      setQuery('')
                      input.current?.focus()
                    }}
                  >
                    <span aria-hidden='true'>×</span>
                  </InputGroupButton>
                </InputGroupAddon>
              )}
            </InputGroup>
            {groups.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      type='button'
                      variant={filters.length ? 'secondary' : 'outline'}
                      className='h-auto min-h-11 max-w-1/2 whitespace-normal'
                    />
                  }
                >
                  {t('Filter')}
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align='end'
                  className='w-auto max-w-[calc(100vw-2rem)]'
                >
                  {groups.map((group) => (
                    <DropdownMenuGroup key={group.label}>
                      <DropdownMenuLabel>{group.label}</DropdownMenuLabel>
                      <DropdownMenuRadioGroup
                        aria-label={group.label}
                        value={group.value}
                        onValueChange={(value) => group.change(value)}
                      >
                        {['', ...group.items].map((value) => (
                          <DropdownMenuRadioItem
                            key={value}
                            value={value}
                            closeOnClick
                            className='min-h-11'
                          >
                            {value ? labels.get(value) : t('All')}
                          </DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuGroup>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
          {filters.length > 0 && (
            <div className='flex flex-wrap items-center gap-2'>
              {filters.map((filter) => (
                <Badge
                  key={filter}
                  variant='secondary'
                  className='max-w-full whitespace-normal'
                >
                  {labels.get(filter)}
                </Badge>
              ))}
              <Button
                type='button'
                variant='link'
                size='sm'
                className='h-auto min-h-11 whitespace-normal'
                onClick={() => {
                  setDirection('')
                  setReason('')
                  setQuery('')
                  input.current?.focus()
                }}
              >
                {t('Clear filters')}
              </Button>
            </div>
          )}
          <p
            id={`${base}-status`}
            role='status'
            aria-label={t('Disabled copies')}
            className='text-muted-foreground text-xs'
          >
            {t(
              'Showing {{shown}} / {{disabled}} disabled copies. Selected for import: {{total}}.',
              {
                shown: formatNumber(results.length, locale),
                disabled: formatNumber(rows.length, locale),
                total: formatNumber(props.total, locale),
              }
            )}
          </p>
        </Field>
      )}
      <ul id={`${base}-results`} className='grid min-w-0 gap-2'>
        {results.map((row) => (
          <li
            key={row.id}
            className='flex min-w-0 flex-wrap items-center gap-2'
          >
            <span className='min-w-0 flex-1 basis-28 [overflow-wrap:anywhere]'>
              {row.name}
            </span>
            <span>{labels.get(row.stage)}</span>
            <Badge variant='secondary' className='max-w-full whitespace-normal'>
              {labels.get(row.why)}
            </Badge>
          </li>
        ))}
      </ul>
      {!results.length && (
        <EmptyState
          title={t('No matching rules')}
          className='min-h-0 p-2 md:p-2'
        />
      )}
      {results.some((row) => row.why === 'display') && (
        <p className='text-muted-foreground'>
          {t(
            'Tavern display-only rules are imported disabled. Enable them in the regex editor only if you want their output sent to your client.'
          )}
        </p>
      )}
    </>
  )
}
