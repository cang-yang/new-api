import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { MultiSelect } from '@/components/multi-select'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

import { loadHistoryOptions } from './api'
import {
  dimensions,
  emptyFilters,
  ranges,
  type HistoryFilters,
} from './filter-values'

const labels = { keys: 'API Keys', models: 'Models', groups: 'Groups' } as const
export function HistoryFilterBar({
  user,
  value,
  apply,
  visible,
}: {
  user?: number
  value: HistoryFilters
  apply: (next: HistoryFilters) => void
  visible: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(value)
  const options = useQuery({
    queryKey: ['own-chat-options', user],
    enabled: !!user && open,
    queryFn: ({ signal }) => loadHistoryOptions(signal),
    staleTime: 60_000,
    gcTime: 0,
  })
  const data = options.data
  const choices = {
    keys: (data?.tokens ?? []).map((k) => ({
      value: String(k.id),
      label: `${k.name || t('API Key')} · #${k.id}`,
    })),
    models: (data?.models ?? []).map((s) => ({ value: s, label: s })),
    groups: (data?.groups ?? []).map((s) => ({ value: s, label: s })),
  }
  const chips = dimensions.flatMap((d) =>
    value[d].map((v) => ({
      id: `${d}:${v}`,
      label: `${t(labels[d])}: ${choices[d].find((o) => o.value === v)?.label ?? v}`,
      remove: () => change({ ...value, [d]: value[d].filter((x) => x !== v) }),
    }))
  )
  if (value.range !== 'All') {
    chips.push({
      id: 'time',
      label:
        value.range === 'Custom'
          ? `${value.from || '…'} – ${value.to || '…'}`
          : t(value.range),
      remove: () => change({ ...value, range: 'All', from: '', to: '' }),
    })
  }
  function change(next: HistoryFilters) {
    apply(next)
    setDraft(next)
  }
  return (
    <div className={`${visible} flex flex-wrap items-center gap-1`}>
      <Button
        size='sm'
        variant={open || chips.length ? 'secondary' : 'outline'}
        aria-expanded={open}
        aria-controls='chat-history-filters'
        onClick={() => {
          setDraft(value)
          setOpen(!open)
        }}
      >
        {t('Filters')}
        {chips.length ? ` · ${chips.length}` : ''}
      </Button>
      {chips.map((c) => (
        <Button
          size='sm'
          variant='outline'
          key={c.id}
          onClick={c.remove}
          aria-label={`${t('Remove')}: ${c.label}`}
        >
          {c.label} ×
        </Button>
      ))}
      {!!chips.length && (
        <Button size='sm' variant='ghost' onClick={() => change(emptyFilters)}>
          {t('Clear filters')}
        </Button>
      )}
      {open && (
        <form
          id='chat-history-filters'
          className='max-h-[45dvh] w-full overflow-auto rounded-xl border p-3'
          onSubmit={(e) => {
            e.preventDefault()
            change(draft)
            setOpen(false)
          }}
        >
          {options.isError && (
            <p role='alert'>
              {t('Could not load records')}{' '}
              <Button
                type='button'
                variant='link'
                onClick={() => void options.refetch()}
              >
                {t('Retry')}
              </Button>
            </p>
          )}
          <div className='grid gap-3 sm:grid-cols-2 xl:grid-cols-4'>
            {dimensions.map((d) => (
              <div key={d} className='grid min-w-0 content-start gap-1 text-sm'>
                <label htmlFor={`history-${d}`}>{t(labels[d])}</label>
                <MultiSelect
                  id={`history-${d}`}
                  options={choices[d]}
                  selected={draft[d]}
                  disabled={!data}
                  placeholder={
                    options.isLoading ? t('Loading...') : t('Select items...')
                  }
                  preserveSelectionOnEscape
                  maxVisibleChips={2}
                  onChange={(items) =>
                    setDraft((prev) => ({ ...prev, [d]: items }))
                  }
                />
              </div>
            ))}
            <label className='grid content-start gap-1 text-sm'>
              {t('Time range')}
              <select
                className='bg-background h-9 rounded-md border px-2'
                value={draft.range}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    range: e.target.value as HistoryFilters['range'],
                  })
                }
              >
                {ranges.map((r) => (
                  <option key={r} value={r}>
                    {t(r)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {draft.range === 'Custom' && (
            <div className='mt-2 flex flex-wrap gap-2'>
              <label>
                {t('From')}
                <Input
                  type='date'
                  value={draft.from}
                  required={!draft.to}
                  max={draft.to || undefined}
                  onChange={(e) => setDraft({ ...draft, from: e.target.value })}
                />
              </label>
              <label>
                {t('Until')}
                <Input
                  type='date'
                  value={draft.to}
                  required={!draft.from}
                  min={draft.from || undefined}
                  onChange={(e) => setDraft({ ...draft, to: e.target.value })}
                />
              </label>
            </div>
          )}
          <div className='mt-3 flex gap-2'>
            <Button type='submit' size='sm'>
              {t('Apply')}
            </Button>
            <Button
              type='button'
              size='sm'
              variant='ghost'
              onClick={() => setOpen(false)}
            >
              {t('Cancel')}
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}
