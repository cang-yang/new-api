import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { getRouteApi, Link } from '@tanstack/react-router'
import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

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
import { AuditReplayDialog } from '@/features/usage-logs/components/dialogs/audit-replay-dialog'
import { useMediaQuery } from '@/hooks'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'
import { ROLE } from '@/lib/roles'
import { useAuthStore } from '@/stores/auth-store'

import {
  loadCapture,
  loadHistory,
  loadThreadContext,
  setHistoryParent,
} from './api'
import { bounds, emptyFilters, matchesTurn } from './filter-values'
import { HistoryFilterBar } from './filters'
import { HistoryList } from './history-list'
import { hasImages } from './media-content'
import { HistoryReader } from './reader'
import { readingRounds } from './rounds'
import {
  groupTurns,
  hasPriorContext,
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
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage ?? i18n.language)
  const reasons: Record<string, string> = {
    manual: t('Manually linked'),
    tool: t('Linked by tool result'),
    response: t('Linked by response ID'),
    session: t('Same conversation ID'),
    history: t('Matching chat history'),
    exchange: t('Matching recent exchange'),
  }
  const user = useAuthStore((s) => s.auth.user?.id)
  const canReplay = useAuthStore((s) => (s.auth.user?.role ?? 0) >= ROLE.ADMIN)
  const [replayTurn, setReplayTurn] = useState<Turn>()
  const cache = useQueryClient()
  const wide = useMediaQuery('(min-width: 768px)')
  const initial = route.useSearch().requestId ?? ''
  const navigate = route.useNavigate()
  const [query, setQuery] = useState(initial),
    [selected, setSelected] = useState(initial),
    [exact, setExact] = useState(initial)
  const [submitted, setSubmitted] = useState('')
  const [mode, setMode] = useState<'chat' | 'requests'>('chat'),
    [kind, setKind] = useState<string>('All')
  const [reading, setReading] = useState(!!initial),
    [focus, setFocus] = useState(false),
    [details, setDetails] = useState('')
  const [filters, setFilters] = useState(emptyFilters)
  const { start, end } = bounds(filters)
  // Large selections still work without exceeding the query-string budget.
  const keys = filters.keys.length <= 200 ? filters.keys.join(',') : ''
  const [revision, refresh] = useState(0)
  let view: 'requests' | 'threads' | 'grouped' = 'grouped'
  if (mode === 'requests') view = 'requests'
  else if (
    kind === 'Continuous chats' &&
    !submitted &&
    filters.keys.length <= 200 &&
    filters.models.length <= 200 &&
    filters.groups.length <= 200 &&
    encodeURIComponent(JSON.stringify([filters.models, filters.groups]))
      .length < 3500
  ) {
    view = 'threads'
  }
  const history = useInfiniteQuery({
    queryKey: [
      'own-chat-history',
      user,
      submitted,
      keys,
      start,
      end,
      revision,
      view,
      view === 'threads' ? [filters.models, filters.groups] : null,
    ],
    enabled: !!user,
    initialPageParam: { page: 0, until: end } as {
      page: number
      until: number
      cursor?: string
    },
    queryFn: ({ pageParam, signal }) =>
      loadHistory(
        pageParam.page,
        pageParam.until,
        signal,
        submitted,
        {
          start,
          keys,
          view,
          end,
          models: filters.models,
          groups: filters.groups,
        },
        pageParam.cursor
      ),
    getNextPageParam: (p) => p.next,
    refetchOnWindowFocus: false,
    refetchInterval: (q) =>
      q.state.data?.pages[0]?.pending && q.state.data.pages.length === 1
        ? 30000
        : false,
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
  const context = useQuery({
    queryKey: ['own-chat-context', user, exact, revision],
    enabled: !!user && !!exact && !!capture.data && mode === 'chat',
    queryFn: ({ signal }) => loadThreadContext(exact, signal),
    retry: false,
    meta: { errorToast: false },
    gcTime: 0,
  })
  const turns = useMemo(() => {
    const all = new Map<string, Turn>()
    for (const p of history.data?.pages ?? []) {
      for (const v of p.turns) {
        if (!v.context_only || !all.has(v.id)) all.set(v.id, v)
      }
    }
    for (const v of context.data ?? []) {
      const old = all.get(v.id)
      all.set(
        v.id,
        old && v.context_only
          ? {
              ...old,
              thread: v.thread,
              parent: v.parent,
              possible: v.possible,
              continued: v.continued,
              linked_by: v.linked_by,
              corrected: v.corrected,
            }
          : v
      )
    }
    if (capture.data) {
      const previous = all.get(capture.data.id)
      all.set(capture.data.id, {
        ...transcript(capture.data),
        thread: previous?.thread ?? capture.data.id,
        parent: previous?.parent,
        possible: previous?.possible,
        continued: previous?.continued,
        linked_by: previous?.linked_by,
      })
    }
    return [...all.values()].sort(
      (a, b) => b.time - a.time || b.id.localeCompare(a.id)
    )
  }, [history.data, capture.data, context.data])
  const [attach, setAttach] = useState('')
  const { groups, parent } = useMemo(() => groupTurns(turns), [turns])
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
  const attachable =
    eligible.some((v) => v.id === attach) ||
    !!edited?.possible?.includes(attach)
  const correction = useMutation({
    mutationFn: ({ id, value }: { id: string; value: string | null }) =>
      setHistoryParent(id, value),
    onSuccess: (_, variables) => {
      void cache.invalidateQueries({
        queryKey: ['own-chat-capture', user, variables.id],
      })
      refresh((v) => v + 1)
      setSelected(variables.id)
      setDetails('')
      setAttach('')
    },
  })
  const correct = (value: string | null) =>
    correction.mutate({ id: details, value })
  const words = query.trim().toLowerCase()
  const visible = useMemo(() => {
    const collection = mode === 'chat' ? groups : turns.map((v) => [v])
    return collection.flatMap((group) => {
      if (exact) {
        if (!capture.data) return []
        const hits = group.filter((v) => v.id === exact)
        return hits.length ? [{ group, hits }] : []
      }
      if (
        kind !== 'All' &&
        kind !== 'Failed' &&
        kind !== 'With prior context' &&
        turnKind(group) !== kind
      ) {
        return []
      }
      const hits = group
        .filter((v) => !v.context_only)
        .filter((v) => kind !== 'With prior context' || hasPriorContext(v))
        .filter((v) => matchesTurn(v, filters, start, end))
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
  }, [
    groups,
    turns,
    kind,
    words,
    mode,
    filters,
    start,
    end,
    exact,
    capture.data,
  ])
  const fetchNextPage = history.fetchNextPage
  const loadNext = useCallback(() => {
    void fetchNextPage({ cancelRefetch: false })
  }, [fetchNextPage])
  const chosen =
    visible.find((x) => x.group.some((v) => v.id === selected)) ?? visible[0]
  const active =
    chosen?.group.find((v) => v.id === selected) ?? chosen?.hits.at(-1)
  const pick = (id: string) => {
    setSelected(id)
    setReading(true)
    setDetails('')
  }
  const label = (v: Turn) =>
    prompt(v).trim().slice(0, 110) ||
    (hasImages(v.messages.at(-1)?.parts) ? t('Image') : v.model || v.id)
  const title = (group: Turn[]) =>
    label(group.find((v) => !v.continued && v.messages.length > 0) ?? group[0])
  const rounds = useMemo(
    () => readingRounds(chosen?.group ?? []),
    [chosen?.group]
  )
  const current = rounds.findIndex((r) => r.some((v) => v.id === active?.id))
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
    if (!text) return hasImages(v.answerParts) ? t('Image') : v.model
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
            void cache.invalidateQueries({
              queryKey: ['own-chat-capture', user],
            })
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
          <HistoryFilterBar
            user={user}
            visible={reading ? 'max-md:hidden' : ''}
            value={filters}
            apply={(next) => {
              setFilters(next)
              setSelected('')
              setDetails('')
              setReading(false)
              setFocus(false)
            }}
          />
          <div className='flex min-h-0 flex-1 overflow-hidden rounded-xl border'>
            <aside
              hidden={focus}
              className={`${reading ? 'hidden md:flex' : 'flex'} ${focus ? 'hidden!' : ''} min-h-0 w-full flex-col md:w-80 md:shrink-0 md:border-e`}
            >
              {history.data?.pages[0]?.pending && (
                <p role='status' className='text-muted-foreground p-2 text-sm'>
                  {t(
                    'Older conversations are being linked. Individual requests are already available.'
                  )}
                </p>
              )}
              <HistoryList
                key={JSON.stringify([
                  user,
                  mode,
                  kind,
                  query,
                  filters,
                  revision,
                  submitted,
                ])}
                count={visible.length}
                pages={history.data?.pages.length ?? 0}
                more={history.hasNextPage}
                canScan={
                  !!user &&
                  !exact &&
                  !focus &&
                  (wide || !reading) &&
                  query.trim() === submitted
                }
                pending={history.isPending}
                indexing={history.data?.pages[0]?.pending}
                fetching={history.isFetching}
                failed={history.isError || capture.isError}
                load={loadNext}
                retry={() => {
                  if (history.isFetchNextPageError) loadNext()
                  else if (history.isError) void history.refetch()
                  if (capture.isError) void capture.refetch()
                }}
              >
                {(limit) =>
                  visible.slice(0, limit).map(({ group, hits }) => {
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
                              {title(group)}
                            </span>
                            <span className='text-muted-foreground truncate text-xs'>
                              {preview(target)}
                            </span>
                            <span className='text-muted-foreground text-xs whitespace-normal'>
                              {group.length === 1 &&
                              hasPriorContext(group[0]) &&
                              !group[0].background
                                ? t('Previous turn not confirmed')
                                : t(turnKind(group))}{' '}
                              {group.length > 1 && (
                                <>
                                  ·{' '}
                                  {formatNumber(
                                    readingRounds(group).length,
                                    locale
                                  )}{' '}
                                  {t('Chat turns')} · {t('Requests')}{' '}
                                  {formatNumber(group.length, locale)}
                                </>
                              )}
                              <span className='block'>
                                {new Date(last.time * 1000).toLocaleString(
                                  locale
                                )}
                              </span>
                            </span>
                          </span>
                        </Button>
                        {(words ||
                          filters.models.length > 0 ||
                          filters.groups.length > 0) &&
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
                  })
                }
              </HistoryList>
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
              {active && chosen && (wide || reading) && (
                <>
                  {exact &&
                    (kind !== 'All' ||
                      !matchesTurn(active, filters, start, end)) && (
                      <p className='text-muted-foreground px-3 py-1 text-xs'>
                        {t(
                          'Opened by request ID; list filters do not apply here.'
                        )}
                      </p>
                    )}
                  <div className='flex items-center justify-between gap-2 border-b px-3 py-2'>
                    <Button
                      className='md:hidden'
                      variant='ghost'
                      onClick={() => (details ? setDetails('') : backToList())}
                    >
                      {t(details ? 'Back to chat' : 'Back to records')}
                    </Button>
                    <strong className='truncate'>{title(chosen.group)}</strong>
                    {rounds.length > 1 && !details && (
                      <Select
                        value={rounds[current]?.at(-1)?.id}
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
                            {formatNumber(current + 1, locale)}/
                            {formatNumber(rounds.length, locale)}
                          </span>
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {rounds.map((row, i) => (
                              <SelectItem
                                key={row[0].id}
                                value={row.at(-1)?.id ?? row[0].id}
                              >
                                {formatNumber(i + 1, locale)}. {label(row[0])}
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
                      <p className='my-3 wrap-anywhere select-all'>{details}</p>
                      {edited?.linked_by && (
                        <p className='text-muted-foreground text-sm'>
                          {reasons[edited.linked_by]}
                        </p>
                      )}
                      {raw.isPending && <p>{t('Loading...')}</p>}
                      {raw.isError && (
                        <p role='alert'>{t('Could not load records')}</p>
                      )}
                      <details className='my-3'>
                        <summary className='cursor-pointer'>
                          {t('Adjust chat grouping')}
                        </summary>
                        {!!edited?.possible?.length && (
                          <div className='my-2 text-sm'>
                            {t(
                              'Possible earlier requests; not linked automatically'
                            )}
                            {edited.possible.map((id) => (
                              <Link
                                key={id}
                                className='block underline'
                                target='_blank'
                                rel='noopener noreferrer'
                                to='/usage-logs/$section'
                                params={{ section: 'chats' }}
                                search={{ requestId: id }}
                              >
                                {id}
                              </Link>
                            ))}
                          </div>
                        )}
                        <div className='mt-2 flex flex-wrap gap-2'>
                          <Button
                            size='sm'
                            variant='outline'
                            disabled={correction.isPending}
                            onClick={() => correct('')}
                          >
                            {t('Start a separate chat here')}
                          </Button>
                          <Button
                            size='sm'
                            variant='ghost'
                            disabled={
                              correction.isPending ||
                              !(edited?.corrected || raw.data?.corrected)
                            }
                            onClick={() => correct(null)}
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
                            disabled={
                              !eligible.length && !edited?.possible?.length
                            }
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
                                {edited?.possible
                                  ?.filter(
                                    (id) => !eligible.some((v) => v.id === id)
                                  )
                                  .map((id) => (
                                    <SelectItem key={id} value={id}>
                                      {id}
                                    </SelectItem>
                                  ))}
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                          <Button
                            type='submit'
                            disabled={!attachable || correction.isPending}
                          >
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
                    <HistoryReader
                      turns={chosen.group}
                      parents={parent}
                      active={active.id}
                      query={words}
                      onPick={pick}
                      onReplay={canReplay ? setReplayTurn : undefined}
                      onDetails={(id) => {
                        setSelected(id)
                        setDetails(id)
                        setAttach('')
                      }}
                    />
                  )}
                </>
              )}
            </section>
          </div>
        </div>
        {canReplay && replayTurn && (
          <AuditReplayDialog
            key={replayTurn.id}
            clientTest
            origin='chats'
            open
            requestId={replayTurn.id}
            attemptId={0}
            channelLabel={replayTurn.model}
            summary={prompt(replayTurn)}
            onOpenChange={(open) => {
              if (!open) setReplayTurn(undefined)
            }}
          />
        )}
      </SectionPageLayout.Content>
    </SectionPageLayout>
  )
}
