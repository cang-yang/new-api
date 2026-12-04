import { useInfiniteQuery, useQueries, useQuery } from '@tanstack/react-query'
import { getRouteApi, Link } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { EmptyState } from '@/components/empty-state'
import { SectionPageLayout } from '@/components/layout'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useMediaQuery } from '@/hooks'
import { useAuthStore } from '@/stores/auth-store'

import { loadCapture, loadHistory } from './api'
import { HistoryReader } from './reader'
import {
  groupTurns,
  turnKind,
  prompt,
  transcript,
  type Turn,
} from './transcript'

const route = getRouteApi('/_authenticated/usage-logs/$section')
const kinds = [
  'All',
  'Continuous chats',
  'Single requests',
  'With prior context',
  'Channel test',
  'Failed',
] as const
export default function ChatHistory() {
  const { t } = useTranslation()
  const user = useAuthStore((s) => s.auth.user?.id)
  const wide = useMediaQuery('(min-width: 768px)')
  const initial = route.useSearch().requestId ?? ''
  const navigate = route.useNavigate()
  const [query, setQuery] = useState(initial),
    [selected, setSelected] = useState(initial),
    [exact, setExact] = useState(initial)
  const [submitted, setSubmitted] = useState(''),
    [scanLimit, setScanLimit] = useState(6)
  const [mode, setMode] = useState<'chat' | 'requests'>('chat'),
    [kind, setKind] = useState<string>('All')
  const [reading, setReading] = useState(!!initial),
    [focus, setFocus] = useState(false),
    [details, setDetails] = useState('')
  const [filters, setFilters] = useState({
    model: '',
    channel: '',
    start: 0,
    end: 0,
  })
  const [revision, refresh] = useState(0)
  const history = useInfiniteQuery({
    queryKey: ['own-chat-history', user, submitted, filters, revision],
    enabled: !!user,
    initialPageParam: { page: 0, until: filters.end },
    queryFn: ({ pageParam, signal }) =>
      loadHistory(pageParam.page, pageParam.until, signal, submitted, {
        start: filters.start,
        model: filters.model,
        channel: filters.channel,
      }),
    getNextPageParam: (p) => p.next,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
    gcTime: 0,
  })
  const capture = useQuery({
    queryKey: ['own-chat-capture', user, exact],
    enabled: !!exact && !!user,
    queryFn: ({ signal }) => loadCapture(exact, signal),
    retry: false,
    meta: { errorToast: false },
    gcTime: 0,
  })
  const raw = useQuery({
    queryKey: ['own-chat-capture', user, details],
    enabled: !!details && !!user,
    queryFn: ({ signal }) => loadCapture(details, signal),
    retry: false,
    gcTime: 0,
  })
  const turns = useMemo(() => {
    const all = new Map(
      (history.data?.pages.flatMap((p) => p.turns) ?? []).map((v) => [v.id, v])
    )
    if (capture.data && !all.has(capture.data.id)) {
      all.set(capture.data.id, transcript(capture.data))
    }
    return [...all.values()].sort(
      (a, b) => b.time - a.time || b.id.localeCompare(a.id)
    )
  }, [history.data, capture.data])
  const [overrides, setOverrides] = useState(new Map<string, string | null>())
  const [attach, setAttach] = useState('')
  const { groups, parent } = useMemo(
    () => groupTurns(turns, overrides),
    [turns, overrides]
  )
  const edited = turns.find((v) => v.id === details)
  const eligible = turns.filter(
    (v) =>
      edited &&
      !edited.background &&
      !v.background &&
      v.scope === edited.scope &&
      (v.time < edited.time ||
        (v.time === edited.time && v.id.localeCompare(edited.id) < 0))
  )
  const attachable = eligible.some((v) => v.id === attach)
  function correct(value: string | null | undefined) {
    const next = new Map(overrides)
    if (value === undefined) next.delete(details)
    else next.set(details, value)
    setOverrides(next)
    setSelected(details)
    setDetails('')
    setAttach('')
  }
  const words = query.trim().toLowerCase()
  const visible = useMemo(() => {
    const collection = mode === 'chat' ? groups : turns.map((v) => [v])
    return collection.flatMap((group) => {
      if (kind !== 'All' && kind !== 'Failed' && turnKind(group) !== kind) {
        return []
      }
      const hits = group
        .filter((v) => kind !== 'Failed' || v.failed)
        .filter(
          (v) =>
            !words ||
            v.id.toLowerCase() === words ||
            v.model.toLowerCase().includes(words) ||
            v.answer.toLowerCase().includes(words) ||
            v.messages.some(
              (m) =>
                !['system', 'developer'].includes(m.role) &&
                m.text.toLowerCase().includes(words)
            )
        )
      return hits.length ? [{ group, hits }] : []
    })
  }, [groups, turns, kind, words, mode])
  useEffect(() => {
    if (
      submitted &&
      query.trim() === submitted &&
      !visible.length &&
      history.hasNextPage &&
      !history.isFetching &&
      !history.isError &&
      (history.data?.pages.length ?? 0) < scanLimit
    ) {
      void history.fetchNextPage()
    }
  }, [submitted, query, visible.length, history, scanLimit])
  const chosen =
    visible.find((x) => x.group.some((v) => v.id === selected)) ?? visible[0]
  const active =
    chosen?.group.find((v) => v.id === selected) ?? chosen?.hits.at(-1)
  const full = useQuery({
    queryKey: ['own-chat-capture', user, active?.id],
    enabled: !!user && !!active?.id && (wide || reading),
    queryFn: ({ signal }) => loadCapture(active?.id ?? '', signal),
    select: transcript,
    retry: false,
    staleTime: 60000,
    gcTime: 0,
  })
  const [opened, setOpened] = useState<string[]>([])
  const retained = useQueries({
    queries: opened
      .filter(
        (id) => id !== active?.id && chosen?.group.some((v) => v.id === id)
      )
      .map((id) => ({
        queryKey: ['own-chat-capture', user, id],
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          loadCapture(id, signal),
        select: transcript,
        enabled: !!user,
        staleTime: 60000,
        gcTime: 0,
        retry: false,
      })),
  })
  const rendered = new Map(
    [full, ...retained].flatMap((x) =>
      x.data ? [[x.data.id, x.data] as const] : []
    )
  )
  const displayed = chosen?.group.map((v) => rendered.get(v.id) ?? v) ?? []
  const pick = (id: string) => {
    if (active && chosen?.group.some((v) => v.id === id)) {
      setOpened((prev) =>
        [...prev.filter((v) => v !== active.id), active.id].slice(-3)
      )
    } else setOpened([])
    setSelected(id)
    setReading(true)
    setDetails('')
  }
  const label = (v: Turn) => prompt(v).trim().slice(0, 110) || v.model || v.id
  function backToList() {
    setReading(false)
    setFocus(false)
    setDetails('')
    if (exact) {
      setExact('')
      setQuery('')
      setSubmitted('')
    }
    if (initial) {
      void navigate({
        search: (prev) => ({ ...prev, requestId: undefined }),
        replace: true,
      })
    }
  }
  const preview = (v: Turn) => {
    const text = words
      ? [
          v.answer,
          ...v.messages
            .filter((m) => !['system', 'developer'].includes(m.role))
            .map((m) => m.text),
        ].find((s) => s.toLowerCase().includes(words))
      : v.answer
    if (!text) return v.model
    const start = words
      ? Math.max(0, text.toLowerCase().indexOf(words) - 24)
      : 0
    return text.slice(start, start + 110)
  }
  return (
    <SectionPageLayout fixedContent>
      <SectionPageLayout.Title>{t('Chat history')}</SectionPageLayout.Title>
      <SectionPageLayout.Actions>
        <Button
          variant='ghost'
          onClick={() => {
            refresh((v) => v + 1)
            if (full.isEnabled) void full.refetch()
          }}
        >
          {t('Refresh')}
        </Button>
        <Button
          variant='ghost'
          render={
            <Link to='/usage-logs/$section' params={{ section: 'common' }} />
          }
        >
          {t('Common Logs')}
        </Button>
      </SectionPageLayout.Actions>
      <SectionPageLayout.Content>
        <div className='flex h-full min-h-0 flex-col gap-3'>
          <div
            className={`${reading ? 'hidden md:flex' : 'flex'} flex-wrap items-center gap-2`}
          >
            <form
              className='flex min-w-48 flex-1 gap-1'
              onSubmit={(e) => {
                e.preventDefault()
                const q = query.trim()
                setSubmitted(q)
                setScanLimit(6)
                if (/^\d{14}[\w-]{8,50}$/.test(q)) {
                  setExact(q)
                  pick(q)
                }
              }}
            >
              <Input
                type='search'
                maxLength={120}
                aria-label={t('Search messages or request ID')}
                placeholder={t('Search messages or request ID')}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value)
                  setSubmitted('')
                  setSelected('')
                  setDetails('')
                  setReading(false)
                  setExact('')
                  setFocus(false)
                }}
              />
              <Button type='submit' variant='outline'>
                {t('Search')}
              </Button>
            </form>
            <Button
              variant={mode === 'chat' ? 'secondary' : 'ghost'}
              aria-pressed={mode === 'chat'}
              onClick={() => setMode('chat')}
            >
              {t('By chat')}
            </Button>
            <Button
              variant={mode === 'requests' ? 'secondary' : 'ghost'}
              aria-pressed={mode === 'requests'}
              onClick={() => {
                setMode('requests')
                setKind('All')
              }}
            >
              {t('By request')}
            </Button>
          </div>
          <nav
            aria-label={t('Filter')}
            className={`${reading ? 'hidden md:flex' : 'flex'} flex-wrap gap-1`}
          >
            {kinds
              .filter((k) => mode === 'chat' || k !== 'Continuous chats')
              .map((k) => (
                <Button
                  size='sm'
                  variant={kind === k ? 'secondary' : 'ghost'}
                  key={k}
                  aria-pressed={kind === k}
                  onClick={() => {
                    setKind(k)
                    setSelected('')
                    setDetails('')
                    setReading(false)
                    setFocus(false)
                  }}
                >
                  {t(k)}
                </Button>
              ))}
          </nav>
          <details
            className={`${reading ? 'hidden md:block' : ''} text-muted-foreground text-sm`}
          >
            <summary className='cursor-pointer'>
              {t('Filters')}
              {filters.model || filters.channel || filters.start || filters.end
                ? ' •'
                : ''}
            </summary>
            <form
              className='flex flex-wrap items-end gap-2 py-2'
              onSubmit={(e) => {
                e.preventDefault()
                const f = new FormData(e.currentTarget)
                const start = String(f.get('start') || ''),
                  end = String(f.get('end') || '')
                setFilters({
                  model: String(f.get('model') || '').trim(),
                  channel: String(f.get('channel') || ''),
                  start: start
                    ? new Date(`${start}T00:00:00`).getTime() / 1000
                    : 0,
                  end: end ? new Date(`${end}T23:59:59`).getTime() / 1000 : 0,
                })
                setExact('')
                setReading(false)
              }}
            >
              <label>
                {t('Model')}
                <Input name='model' maxLength={128} />
              </label>
              <label>
                {t('Channel ID')}
                <Input name='channel' type='number' min='1' />
              </label>
              <label>
                {t('From')}
                <Input type='date' name='start' />
              </label>
              <label>
                {t('Until')}
                <Input type='date' name='end' />
              </label>
              <Button type='submit'>{t('Apply')}</Button>
              <Button
                type='reset'
                variant='ghost'
                onClick={() =>
                  setFilters({ model: '', channel: '', start: 0, end: 0 })
                }
              >
                {t('Reset')}
              </Button>
            </form>
          </details>
          <div className='flex min-h-0 flex-1 overflow-hidden rounded-xl border'>
            <aside
              hidden={focus}
              className={`${reading ? 'hidden md:flex' : 'flex'} ${focus ? 'hidden!' : ''} min-h-0 w-full flex-col md:w-80 md:shrink-0 md:border-e`}
            >
              <div className='min-h-0 flex-1 overflow-auto p-2'>
                {visible.map(({ group, hits }) => {
                  const last = group.at(-1) ?? group[0],
                    target = hits.at(-1) ?? hits[0]
                  return (
                    <div key={group[0].id}>
                      <Button
                        variant={
                          chosen?.group === group ? 'secondary' : 'ghost'
                        }
                        className='h-auto w-full items-start justify-start p-3 text-start'
                        onClick={() => pick(target.id)}
                      >
                        <span className='grid w-full min-w-0 gap-1'>
                          <span className='truncate font-medium'>
                            {label(group[0])}
                          </span>
                          <span className='text-muted-foreground truncate text-xs'>
                            {preview(target)}
                          </span>
                          <span className='text-muted-foreground text-xs'>
                            {t(turnKind(group))} · {group.length} ·{' '}
                            {new Date(last.time * 1000).toLocaleString()}
                          </span>
                        </span>
                      </Button>
                      {words &&
                        hits.length > 1 &&
                        hits.map((v) => (
                          <Button
                            key={v.id}
                            size='sm'
                            variant='ghost'
                            className='block max-w-full truncate'
                            onClick={() => pick(v.id)}
                          >
                            {preview(v)}
                          </Button>
                        ))}
                    </div>
                  )
                })}
                {history.isPending && <p role='status'>{t('Loading...')}</p>}
                {(history.isError || capture.isError) && (
                  <p role='alert'>
                    {t('Could not load records')}{' '}
                    <Button
                      variant='link'
                      onClick={() => {
                        void history.refetch()
                        if (exact) void capture.refetch()
                      }}
                    >
                      {t('Retry')}
                    </Button>
                  </p>
                )}
                {!history.isPending &&
                  !history.isError &&
                  !capture.isError &&
                  !visible.length && (
                    <EmptyState title={t('No matching records loaded')} />
                  )}
                {history.hasNextPage && (
                  <Button
                    className='w-full'
                    variant='outline'
                    disabled={history.isFetchingNextPage}
                    onClick={() => {
                      setScanLimit((history.data?.pages.length ?? 0) + 6)
                      void history.fetchNextPage()
                    }}
                  >
                    {t('Load older records')}
                  </Button>
                )}
              </div>
            </aside>
            <section
              className={`${reading ? 'flex' : 'hidden md:flex'} min-h-0 min-w-0 flex-1 flex-col`}
            >
              {!active && reading && (
                <div className='p-4'>
                  <Button variant='outline' onClick={backToList}>
                    {t('Back to records')}
                  </Button>
                  {(capture.isPending && !!exact && !capture.isError) ||
                  history.isPending ? (
                    <p role='status'>{t('Loading...')}</p>
                  ) : (
                    <p role='status'>
                      {t(
                        capture.isError
                          ? 'Record unavailable'
                          : 'No matching records loaded'
                      )}
                    </p>
                  )}
                  {capture.isError && (
                    <Button
                      variant='link'
                      onClick={() => void capture.refetch()}
                    >
                      {t('Retry')}
                    </Button>
                  )}
                </div>
              )}
              {active && chosen && (
                <>
                  <div className='flex items-center justify-between gap-2 border-b px-3 py-2'>
                    <Button
                      className='md:hidden'
                      variant='ghost'
                      onClick={() => (details ? setDetails('') : backToList())}
                    >
                      {t(details ? 'Back to chat' : 'Back to records')}
                    </Button>
                    <strong className='truncate'>
                      {label(chosen.group[0])}
                    </strong>
                    {chosen.group.length > 1 && !details && (
                      <Select
                        value={active.id}
                        onValueChange={(id) => {
                          if (id) pick(id)
                        }}
                      >
                        <SelectTrigger
                          className='max-w-40 shrink-0'
                          aria-label={t('Jump to turn')}
                        >
                          <span>
                            {t('Jump to turn')} ·{' '}
                            {chosen.group.findIndex((v) => v.id === active.id) +
                              1}
                            /{chosen.group.length}
                          </span>
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {chosen.group.map((v, i) => (
                              <SelectItem key={v.id} value={v.id}>
                                {i + 1}. {label(v)}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    )}
                    <Button
                      className='hidden md:flex'
                      size='sm'
                      variant='ghost'
                      aria-pressed={focus}
                      onClick={() => setFocus(!focus)}
                    >
                      {t('Focus mode')}
                    </Button>
                  </div>
                  {details ? (
                    <div className='min-h-0 overflow-auto p-4'>
                      <Button
                        className='hidden md:flex'
                        onClick={() => setDetails('')}
                      >
                        {t('Back to chat')}
                      </Button>
                      <p className='my-3 select-all'>{details}</p>
                      {raw.isPending && <p>{t('Loading...')}</p>}
                      {raw.isError && (
                        <p role='alert'>{t('Could not load records')}</p>
                      )}
                      <details className='my-3'>
                        <summary className='cursor-pointer'>
                          {t('Adjust grouping for this visit')}
                        </summary>
                        <div className='mt-2 flex flex-wrap gap-2'>
                          <Button
                            size='sm'
                            variant='outline'
                            onClick={() => correct(null)}
                          >
                            {t('Start a separate chat here')}
                          </Button>
                          <Button
                            size='sm'
                            variant='ghost'
                            disabled={!overrides.has(details)}
                            onClick={() => correct(undefined)}
                          >
                            {t('Undo')}
                          </Button>
                        </div>
                        <form
                          className='mt-2 flex gap-2'
                          onSubmit={(e) => {
                            e.preventDefault()
                            if (attachable) correct(attach.trim())
                          }}
                        >
                          <Select
                            value={attach || null}
                            onValueChange={(v) => setAttach(v ?? '')}
                            disabled={!eligible.length}
                          >
                            <SelectTrigger
                              className='min-w-0 flex-1'
                              aria-label={t('Choose an earlier request')}
                            >
                              <SelectValue
                                placeholder={t('Choose an earlier request')}
                              />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectGroup>
                                {eligible.map((v) => (
                                  <SelectItem key={v.id} value={v.id}>
                                    {new Date(v.time * 1000).toLocaleString()} ·{' '}
                                    {label(v)}
                                  </SelectItem>
                                ))}
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                          <Button type='submit' disabled={!attachable}>
                            {t('Apply')}
                          </Button>
                        </form>
                      </details>
                      {raw.data &&
                        [
                          { title: 'Client request', body: raw.data.input },
                          { title: 'Client response', body: raw.data.output },
                        ].map((side) => (
                          <details key={side.title}>
                            <summary className='cursor-pointer'>
                              {t(side.title)}
                            </summary>
                            <pre className='wrap-anywhere whitespace-pre-wrap'>
                              {side.body ||
                                t('Capture incomplete or unavailable')}
                            </pre>
                          </details>
                        ))}
                      <Button
                        variant='link'
                        render={
                          <Link
                            to='/usage-logs/$section'
                            params={{ section: 'common' }}
                            search={{ requestId: details }}
                          />
                        }
                      >
                        {t('Common Logs')}
                      </Button>
                    </div>
                  ) : (
                    <>
                      {full.isError && (
                        <p role='alert'>
                          {t('Could not load records')}{' '}
                          <Button
                            variant='link'
                            onClick={() => void full.refetch()}
                          >
                            {t('Retry')}
                          </Button>
                        </p>
                      )}
                      <HistoryReader
                        turns={displayed}
                        parents={parent}
                        active={active.id}
                        query={words}
                        onPick={pick}
                        onDetails={(id) => {
                          setSelected(id)
                          setDetails(id)
                          setAttach('')
                        }}
                      />
                    </>
                  )}
                </>
              )}
            </section>
          </div>
        </div>
      </SectionPageLayout.Content>
    </SectionPageLayout>
  )
}
