import { Cancel01Icon, Search01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import {
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { getRouteApi, Link } from '@tanstack/react-router'
import { useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  sideDrawerContentClassName,
  sideDrawerHeaderClassName,
} from '@/components/drawer-layout'
import { EmptyState } from '@/components/empty-state'
import { SectionPageLayout } from '@/components/layout'
import { Button } from '@/components/ui/button'
import {
  InputGroup,
  InputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from '@/components/ui/input-group'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from '@/components/ui/sheet'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { AuditReplayDialog } from '@/features/usage-logs/components/dialogs/audit-replay-dialog'
import { useMediaQuery } from '@/hooks'
import { toIntlLocale } from '@/i18n/languages'
import { ROLE } from '@/lib/roles'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'

import {
  loadCapture,
  loadHistory,
  loadThreadContext,
  setHistoryParent,
} from './api'
import { ConversationList } from './conversation-list'
import { ExportChatDialog } from './export-chat-dialog'
import { bounds, emptyFilters, matchesTurn } from './filter-values'
import { HistoryFilterBar } from './filters'
import { HistoryList } from './history-list'
import { chatLabel, conversationTitle } from './labels'
import { HistoryReader } from './reader'
import {
  groupTurns,
  hasPriorContext,
  turnKind,
  prompt,
  transcript,
  type Turn,
} from './transcript'

const route = getRouteApi('/_authenticated/usage-logs/$section')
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
  const beforeSearch = useRef('')
  const positions = useRef(new Map<string, { id: string; offset: number }>())
  const [jump, setJump] = useState(0)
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
    !filters.failed &&
    !filters.prior &&
    !filters.tests &&
    filters.keys.length <= 200 &&
    filters.models.length <= 200 &&
    filters.groups.length <= 200 &&
    encodeURIComponent(JSON.stringify([filters.models, filters.groups]))
      .length < 3500
  ) {
    view = 'threads'
  }
  const listKey = (query: string, source: typeof view) => [
    'own-chat-history',
    user,
    query,
    keys,
    start,
    end,
    revision,
    source,
    source === 'threads' ? [filters.models, filters.groups] : null,
  ]
  // Hold only the unsearched pages while this screen is mounted. Clearing a
  // search can then restore an older page without scanning the archive again.
  useQuery({
    queryKey: listKey('', view),
    queryFn: skipToken,
    enabled: false,
    gcTime: 0,
    notifyOnChangeProps: [],
  })
  const source = submitted && view === 'threads' ? 'grouped' : view
  const history = useInfiniteQuery({
    queryKey: listKey(submitted, source),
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
          view: source,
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
  const words = submitted.toLowerCase()
  const visible = useMemo(() => {
    const collection = mode === 'chat' ? groups : turns.map((v) => [v])
    return collection.flatMap((group) => {
      if (exact) {
        if (!capture.data) return []
        const hits = group.filter((v) => v.id === exact)
        return hits.length ? [{ group, hits }] : []
      }
      if (kind !== 'All' && turnKind(group) !== kind) {
        return []
      }
      const hits = group
        .filter((v) => !v.context_only)
        .filter((v) => !filters.prior || hasPriorContext(v))
        .filter((v) => matchesTurn(v, filters, start, end))
        .filter((v) => !filters.failed || v.failed)
        .filter((v) => !filters.tests || v.background)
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
      if (words && hits.length > 1) {
        const direct = hits.filter(
          (v) =>
            v.answer.toLowerCase().includes(words) ||
            prompt(v).toLowerCase().includes(words) ||
            v.model.toLowerCase().includes(words) ||
            v.id.toLowerCase() === words
        )
        if (direct.length) return [{ group, hits: direct }]
      }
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
  const pick = (id: string, navigateToTurn = false) => {
    if (navigateToTurn) setJump((v) => v + 1)
    setSelected(id)
    setReading(true)
    setDetails('')
  }
  const label = (v: Turn) => chatLabel(v, t('Image'))
  const filtered =
    !!words ||
    !!filters.models.length ||
    !!filters.groups.length ||
    !!filters.prior ||
    !!filters.failed ||
    !!filters.tests ||
    filters.range !== 'All'
  function search(q: string) {
    if (!submitted && !exact && q) beforeSearch.current = active?.id ?? ''
    const id = /^\d{14}[\w-]{8,50}$/.test(q) ? q : ''
    setSubmitted(id ? '' : q)
    setQuery(q)
    setExact(id)
    setDetails('')
    const previous = submitted || exact ? beforeSearch.current : active?.id
    setSelected(q ? id : (previous ?? ''))
    setReading(!!id)
    setFocus(false)
    if (initial && q !== initial) {
      void navigate({
        search: (prev) => ({ ...prev, requestId: undefined }),
        replace: true,
      })
    }
  }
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
          <div className='flex min-h-0 flex-1 overflow-hidden rounded-xl border'>
            <aside
              className={cn(
                'bg-muted/15 flex min-h-0 w-full flex-col md:w-76 md:shrink-0 md:border-e xl:w-84 2xl:w-92',
                reading && 'hidden md:flex',
                focus && active && 'md:hidden!'
              )}
            >
              <div className='flex max-h-[60%] shrink-0 flex-col gap-2 overflow-y-auto border-b p-3'>
                <form
                  role='search'
                  onSubmit={(e) => {
                    e.preventDefault()
                    search(query.trim())
                  }}
                >
                  <InputGroup>
                    <InputGroupInput
                      type='search'
                      maxLength={120}
                      aria-label={t('Search messages or request ID')}
                      placeholder={t('Search messages or request ID')}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.preventDefault()
                          search('')
                        }
                      }}
                    />
                    <InputGroupAddon align='inline-end'>
                      {(query || submitted || exact) && (
                        <InputGroupButton
                          size='icon-xs'
                          aria-label={t('Clear search')}
                          onClick={() => search('')}
                        >
                          <HugeiconsIcon icon={Cancel01Icon} />
                        </InputGroupButton>
                      )}
                      <InputGroupButton
                        type='submit'
                        size='icon-sm'
                        aria-label={t('Search')}
                      >
                        <HugeiconsIcon icon={Search01Icon} />
                      </InputGroupButton>
                    </InputGroupAddon>
                  </InputGroup>
                </form>
                <ToggleGroup
                  size='sm'
                  value={[mode]}
                  className='w-full rounded-lg border'
                  aria-label={t('View mode')}
                  onValueChange={(v) => {
                    if (v[0] === 'chat' || v[0] === 'requests') {
                      setMode(v[0])
                      setKind('All')
                      setSelected(active?.id ?? '')
                    }
                  }}
                >
                  <ToggleGroupItem className='flex-1' value='chat'>
                    {t('By chat')}
                  </ToggleGroupItem>
                  <ToggleGroupItem className='flex-1' value='requests'>
                    {t('By request')}
                  </ToggleGroupItem>
                </ToggleGroup>
                <div className='flex flex-wrap items-center gap-1'>
                  {mode === 'chat' && !exact && (
                    <ToggleGroup
                      className='max-w-full flex-wrap'
                      size='sm'
                      aria-label={t('Filter')}
                      value={[kind]}
                      onValueChange={(v) => {
                        setKind(v[0] ?? 'All')
                        setSelected(active?.id ?? '')
                      }}
                    >
                      <ToggleGroupItem value='All'>{t('All')}</ToggleGroupItem>
                      <ToggleGroupItem value='Continuous chats'>
                        {t('Continuous chats')}
                      </ToggleGroupItem>
                      <ToggleGroupItem value='Single requests'>
                        {t('Single requests')}
                      </ToggleGroupItem>
                    </ToggleGroup>
                  )}
                  <HistoryFilterBar
                    user={user}
                    visible={exact ? 'hidden!' : 'contents!'}
                    value={filters}
                    apply={(next) => {
                      setFilters(next)
                      setSelected('')
                      beforeSearch.current = ''
                      setJump((v) => v + 1)
                      setDetails('')
                      setReading(false)
                      setFocus(false)
                    }}
                  />
                </div>
                {(submitted || exact) && (
                  <p className='text-muted-foreground truncate text-xs'>
                    {t('Search')}: {submitted || exact}
                  </p>
                )}
              </div>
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
                  exact,
                  filters,
                  revision,
                  submitted,
                ])}
                count={visible.length}
                selectedIndex={visible.indexOf(chosen)}
                pages={history.data?.pages.length ?? 0}
                more={history.hasNextPage}
                canScan={
                  !!user && !exact && !(focus && active) && (wide || !reading)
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
                {(limit) => (
                  <ConversationList
                    items={visible.slice(0, limit)}
                    selected={chosen}
                    filtered={filtered}
                    words={words}
                    byRequest={mode === 'requests'}
                    pick={(id) => pick(id, filtered)}
                  />
                )}
              </HistoryList>
            </aside>
            <section
              className={`${reading ? 'flex' : 'hidden md:flex'} min-h-0 min-w-0 flex-1 flex-col`}
            >
              {!active && !reading && wide && !history.isPending && (
                <EmptyState title={t('No matching records loaded')} />
              )}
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
                    <strong
                      className='min-w-0 flex-1 truncate'
                      title={conversationTitle(chosen.group, t('Image'))}
                    >
                      {conversationTitle(chosen.group, t('Image'))}
                    </strong>
                    <ExportChatDialog
                      key={`${user}:${mode}:${active.id}`}
                      turns={chosen.group}
                      parents={parent}
                      active={active.id}
                      admin={canReplay}
                      disabled={
                        !!exact &&
                        mode === 'chat' &&
                        (!context.isSuccess || context.isFetching)
                      }
                    />
                    <Button
                      className='hidden md:flex'
                      size='sm'
                      variant='ghost'
                      aria-pressed={focus}
                      onClick={() => setFocus(!focus)}
                    >
                      {focus ? t('Back to records') : t('Focus mode')}
                    </Button>
                  </div>
                  {exact && mode === 'chat' && context.isError && (
                    <div
                      role='alert'
                      className='flex flex-wrap items-center gap-2 px-3 py-1 text-sm'
                    >
                      {t('Could not load the rest of this chat.')}
                      <Button
                        variant='link'
                        size='sm'
                        onClick={() => void context.refetch()}
                      >
                        {t('Retry')}
                      </Button>
                    </div>
                  )}
                  <Sheet
                    open={!!details}
                    onOpenChange={(open) => {
                      if (!open) setDetails('')
                    }}
                  >
                    <SheetContent
                      className={sideDrawerContentClassName('sm:max-w-2xl')}
                    >
                      <SheetHeader className={sideDrawerHeaderClassName()}>
                        <SheetTitle>{t('Request details')}</SheetTitle>
                        <SheetDescription className='wrap-anywhere'>
                          {details}
                        </SheetDescription>
                      </SheetHeader>
                      <div className='min-h-0 overflow-auto p-4'>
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
                                      {new Date(v.time * 1000).toLocaleString(
                                        locale
                                      )}{' '}
                                      · {label(v)}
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
                    </SheetContent>
                  </Sheet>
                  <HistoryReader
                    memory={positions}
                    memoryKey={JSON.stringify([
                      user,
                      mode,
                      active.scope,
                      mode === 'chat'
                        ? active.thread || chosen.group[0].id
                        : active.id,
                      submitted,
                      exact,
                    ])}
                    jump={jump}
                    hits={
                      filtered &&
                      !exact &&
                      (words || chosen.hits.length !== chosen.group.length)
                        ? chosen.hits
                        : undefined
                    }
                    turns={chosen.group}
                    parents={parent}
                    active={active.id}
                    query={words}
                    onPick={(id) => pick(id, true)}
                    onReplay={canReplay ? setReplayTurn : undefined}
                    onDetails={(id) => {
                      setDetails(id)
                      setAttach('')
                    }}
                  />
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
