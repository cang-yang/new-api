import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { CopyButton } from '@/components/copy-button'
import { Button } from '@/components/ui/button'
import { toIntlLocale } from '@/i18n/languages'
import { cn } from '@/lib/utils'

import { ReadingTurn } from './reading-turn'
import { prompt, type Turn } from './transcript'

function Highlight(props: { text: string; query: string }) {
  const query = props.query.trim()
  const start = query
    ? props.text.toLowerCase().indexOf(query.toLowerCase())
    : -1
  if (start < 0) return props.text
  return (
    <>
      {props.text.slice(0, start)}
      <mark>{props.text.slice(start, start + query.length)}</mark>
      {props.text.slice(start + query.length)}
    </>
  )
}
export function HistoryReader(props: {
  turns: Turn[]
  active: string
  query: string
  parents: Map<string, string>
  onDetails: (id: string) => void
  onReplay?: (turn: Turn) => void
  onPick: (id: string) => void
}) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage ?? i18n.language)
  const dateFormat = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      }),
    [locale]
  )
  const timeFormat = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }),
    [locale]
  )
  const ref = useRef<HTMLDivElement>(null)
  const [openContexts, setOpenContexts] = useState<Set<string>>(new Set())
  const path = useMemo(() => {
    const fork = new Set<string>(),
      seen = new Set<string>(),
      ancestors = new Set<string>()
    for (const x of props.turns) {
      const p = props.parents.get(x.id)
      if (!p) continue
      if (seen.has(p)) fork.add(p)
      seen.add(p)
    }
    if (!fork.size) return props.turns
    let id: string | undefined = props.active
    while (id && !ancestors.has(id)) {
      ancestors.add(id)
      id = props.parents.get(id)
    }
    return props.turns.filter((x) => ancestors.has(x.id))
  }, [props.active, props.parents, props.turns])
  useLayoutEffect(() => {
    const root = ref.current
    if (!root) return
    const target = [
      ...(ref.current?.querySelectorAll<HTMLElement>('[data-turn]') ?? []),
    ].find((el) => el.dataset.turn === props.active)
    const anchor = target?.querySelector('mark') ?? target
    if (anchor) {
      // Navigate only within the transcript, never its ancestors or the page.
      root.scrollTop +=
        anchor.getBoundingClientRect().top -
        root.getBoundingClientRect().top -
        16
    }
  }, [props.active, props.query])
  return (
    <div
      ref={ref}
      data-history-reader
      className='min-h-0 flex-1 overflow-y-auto overscroll-contain'
    >
      <div className='mx-auto flex w-full max-w-[48rem] flex-col gap-8 px-4 py-5 sm:gap-10 sm:px-8 sm:py-7'>
        {path.map((preview, index) => (
          <ReadingTurn
            key={preview.id}
            preview={preview}
            contextOpen={openContexts.has(preview.id)}
          >
            {(turn) => {
              const date = new Date(turn.time * 1000)
              const dayStart =
                !index ||
                date.toDateString() !==
                  new Date(path[index - 1].time * 1000).toDateString()
              const input = prompt(turn),
                last = turn.messages.reduce(
                  (last, m, i) =>
                    ['user', 'tool', 'function_call_output'].includes(m.role)
                      ? i
                      : last,
                  -1
                )
              const prior = turn.messages.filter((_, i) => i !== last)
              const siblings = props.turns.filter(
                (other) =>
                  other.id !== turn.id &&
                  props.parents.has(turn.id) &&
                  props.parents.get(other.id) === props.parents.get(turn.id)
              )
              const matchPrior =
                !!props.query.trim() &&
                prior.some(
                  (m) =>
                    !['system', 'developer'].includes(m.role) &&
                    m.text
                      .toLowerCase()
                      .includes(props.query.trim().toLowerCase())
                )
              return (
                <>
                  {dayStart && (
                    <div className='text-muted-foreground mb-2 flex items-center gap-3 text-xs'>
                      <span aria-hidden className='bg-border/60 h-px flex-1' />
                      <time>{dateFormat.format(date)}</time>
                      <span aria-hidden className='bg-border/60 h-px flex-1' />
                    </div>
                  )}
                  {siblings.length > 0 && (
                    <p className='text-muted-foreground text-sm'>
                      {t('Alternative continuations')} ·{' '}
                      {siblings.map((s) => (
                        <Button
                          key={s.id}
                          variant='link'
                          size='sm'
                          onClick={() => props.onPick(s.id)}
                        >
                          {new Date(s.time * 1000).toLocaleTimeString()}
                        </Button>
                      ))}
                    </p>
                  )}
                  {prior.length > 0 && (
                    <details
                      open={matchPrior || undefined}
                      onToggle={(event) => {
                        const open = event.currentTarget.open
                        setOpenContexts((prev) => {
                          if (prev.has(turn.id) === open) return prev
                          const next = new Set(prev)
                          if (open) next.add(turn.id)
                          else next.delete(turn.id)
                          return next
                        })
                      }}
                      className='text-muted-foreground text-sm'
                    >
                      <summary className='cursor-pointer'>
                        {t('Context supplied by the client')} ·{' '}
                        {Math.max(
                          prior.length,
                          (turn.historyCount ?? 0) - (last >= 0 ? 1 : 0)
                        )}
                      </summary>
                      {(openContexts.has(turn.id) || matchPrior) &&
                        prior.map((m) => (
                          <div key={m.key} className='my-2 border-s-2 ps-3'>
                            <b>{m.role}</b>
                            <p className='wrap-anywhere whitespace-pre-wrap'>
                              <Highlight text={m.text} query={props.query} />
                            </p>
                          </div>
                        ))}
                    </details>
                  )}
                  {input && (
                    <div
                      role='group'
                      aria-label={t(
                        turn.messages[last]?.role === 'user' ? 'You' : 'Tool'
                      )}
                      className={cn(
                        'w-fit max-w-[88%] rounded-2xl px-4 py-2.5 sm:max-w-[80%]',
                        turn.messages[last]?.role === 'user'
                          ? 'ms-auto rounded-ee-md bg-secondary'
                          : 'me-auto border border-dashed bg-muted/40 font-mono text-sm'
                      )}
                    >
                      <p className='text-[15px] leading-7 wrap-anywhere whitespace-pre-wrap'>
                        <Highlight text={input} query={props.query} />
                      </p>
                    </div>
                  )}
                  {turn.failed && (
                    <p className='text-destructive font-medium'>
                      {t(
                        turn.not_sent
                          ? 'Failed before sending upstream'
                          : 'Request failed'
                      )}
                    </p>
                  )}
                  {turn.answer && (
                    <div
                      role='group'
                      aria-label={t('Client response')}
                      className='me-auto max-w-full'
                    >
                      <p className='text-[15px] leading-7 wrap-anywhere whitespace-pre-wrap sm:text-base sm:leading-8'>
                        <Highlight text={turn.answer} query={props.query} />
                      </p>
                    </div>
                  )}
                  <footer className='text-muted-foreground -mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs'>
                    <time
                      dateTime={date.toISOString()}
                      title={date.toLocaleString(locale)}
                      className='tabular-nums'
                    >
                      {timeFormat.format(date)}
                    </time>
                    {turn.model && (
                      <>
                        <span aria-hidden>·</span>
                        <span className='max-w-48 truncate' title={turn.model}>
                          {turn.model}
                        </span>
                      </>
                    )}
                    {turn.background && <span>{t('Channel test')}</span>}
                    {turn.answer && !turn.answerExcerpt && turn.complete && (
                      <CopyButton value={turn.answer} className='size-8' />
                    )}
                    <Button
                      size='sm'
                      variant='ghost'
                      onClick={() => props.onDetails(turn.id)}
                    >
                      {t('Request details')}
                    </Button>
                    {props.onReplay && (
                      <Button
                        variant='ghost'
                        size='sm'
                        onClick={() => props.onReplay?.(turn)}
                      >
                        {t('Replay test')}
                      </Button>
                    )}
                  </footer>
                  {(!turn.inputComplete ||
                    !turn.complete ||
                    (!turn.answer && !turn.failed && !turn.answerExcerpt)) && (
                    <p className='text-muted-foreground text-sm'>
                      {t(
                        turn.unavailable
                          ? 'Metadata only'
                          : 'Capture incomplete or unavailable'
                      )}
                    </p>
                  )}
                </>
              )
            }}
          </ReadingTurn>
        ))}
      </div>
    </div>
  )
}
