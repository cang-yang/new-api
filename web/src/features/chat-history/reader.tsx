import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { CopyButton } from '@/components/copy-button'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
} from '@/components/ui/collapsible'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'
import { cn } from '@/lib/utils'

import { MessageParts } from './media'
import { hasImages } from './media-content'
import { ReadingTurn } from './reading-turn'
import { readingRounds } from './rounds'
import { prompt, type Turn } from './transcript'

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
  const rounds = useMemo(() => readingRounds(path), [path])
  const positions = useMemo(
    () => new Map(path.map((v, i) => [v.id, i])),
    [path]
  )
  const children = useMemo(() => {
    const byParent = new Map<string, Turn[]>()
    for (const turn of props.turns) {
      const parent = props.parents.get(turn.id)
      if (!parent) continue
      if (!byParent.has(parent)) byParent.set(parent, [])
      byParent.get(parent)?.push(turn)
    }
    return byParent
  }, [props.parents, props.turns])
  const focus =
    rounds.find((r) => r.some((x) => x.id === props.active))?.[0].id ??
    props.active
  useLayoutEffect(() => {
    const root = ref.current
    if (!root) return
    const target = [...root.querySelectorAll<HTMLElement>('[data-round]')].find(
      (el) => el.dataset.round === focus
    )
    const anchor = target?.querySelector('mark') ?? target
    if (anchor) {
      // Navigate only within the transcript, never its ancestors or the page.
      root.scrollTop +=
        anchor.getBoundingClientRect().top -
        root.getBoundingClientRect().top -
        16
    }
  }, [focus, props.query, props.active])
  function request(
    preview: Turn,
    index: number,
    part: 'all' | 'question' | 'step' | 'final' = 'all',
    first = false,
    lastStep = false
  ) {
    const showInput = part !== 'final' && !first
    const showOutput = part !== 'question' && !lastStep
    return (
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
                [
                  'user',
                  'tool',
                  'function_call_output',
                  'custom_tool_call_output',
                ].includes(m.role)
                  ? i
                  : last,
              -1
            )
          const prior = turn.messages.filter((_, i) => i !== last)
          const siblings =
            children
              .get(props.parents.get(turn.id) ?? '')
              ?.filter((other) => other.id !== turn.id) ?? []
          const matchPrior =
            !!props.query.trim() &&
            prior.some(
              (m) =>
                !['system', 'developer'].includes(m.role) &&
                m.text.toLowerCase().includes(props.query.trim().toLowerCase())
            )
          return (
            <>
              {dayStart && (part === 'all' || part === 'question') && (
                <div className='text-muted-foreground mb-2 flex items-center gap-3 text-xs'>
                  <span aria-hidden className='bg-border/60 h-px flex-1' />
                  <time>{dateFormat.format(date)}</time>
                  <span aria-hidden className='bg-border/60 h-px flex-1' />
                </div>
              )}
              {siblings.length > 0 && part !== 'step' && (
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
              {showInput && prior.length > 0 && (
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
                        <div className='wrap-anywhere whitespace-pre-wrap'>
                          <MessageParts
                            parts={m.parts}
                            text={m.text}
                            query={props.query}
                          />
                        </div>
                      </div>
                    ))}
                </details>
              )}
              {showInput &&
                (input || hasImages(turn.messages[last]?.parts)) && (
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
                    <div className='text-[15px] leading-7 wrap-anywhere whitespace-pre-wrap'>
                      <MessageParts
                        parts={turn.messages[last]?.parts}
                        text={input}
                        query={props.query}
                      />
                    </div>
                  </div>
                )}
              {showOutput && turn.failed && (
                <p className='text-destructive font-medium'>
                  {t(
                    turn.not_sent
                      ? 'Failed before sending upstream'
                      : 'Request failed'
                  )}
                </p>
              )}
              {showOutput && (turn.answer || hasImages(turn.answerParts)) && (
                <div
                  role='group'
                  aria-label={t('Client response')}
                  className='me-auto max-w-full'
                >
                  <div className='text-[15px] leading-7 wrap-anywhere whitespace-pre-wrap sm:text-base sm:leading-8'>
                    <MessageParts
                      parts={turn.answerParts}
                      text={turn.answer}
                      query={props.query}
                    />
                  </div>
                </div>
              )}
              {showOutput && (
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
              )}
              {showOutput &&
                !turn.context_only &&
                (!turn.inputComplete ||
                  !turn.complete ||
                  (!turn.answer &&
                    !hasImages(turn.answerParts) &&
                    !turn.failed &&
                    !turn.answerExcerpt)) && (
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
    )
  }
  return (
    <div
      ref={ref}
      data-history-reader
      className='min-h-0 flex-1 overflow-y-auto overscroll-contain'
    >
      <div className='mx-auto flex w-full max-w-[48rem] flex-col gap-8 px-4 py-5 sm:gap-10 sm:px-8 sm:py-7'>
        {rounds.map((steps) => {
          const first = steps[0],
            final = steps.at(-1) ?? first
          const pos = positions.get(first.id) ?? 0
          if (steps.length === 1) {
            return (
              <div key={first.id} data-round={first.id}>
                {request(first, pos)}
              </div>
            )
          }
          return (
            <section
              key={first.id}
              data-round={first.id}
              className='flex min-w-0 flex-col gap-4'
            >
              {request(first, pos, 'question')}
              <Collapsible
                key={`${first.id}-${props.active}`}
                defaultOpen={steps.some(
                  (x) => x.id === props.active && x !== final
                )}
              >
                <CollapsibleTrigger
                  render={<Button variant='outline' size='sm' />}
                >
                  {t('Execution steps')} · {t('Requests')}{' '}
                  {formatNumber(steps.length, locale)}
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <div className='bg-muted/20 mt-3 flex max-h-[50dvh] flex-col gap-5 overflow-auto rounded-lg border p-3'>
                    {steps.map((step, i) =>
                      request(
                        step,
                        pos + i,
                        'step',
                        i === 0,
                        i === steps.length - 1
                      )
                    )}
                  </div>
                </CollapsibleContent>
              </Collapsible>
              {request(final, pos + steps.length - 1, 'final')}
            </section>
          )
        })}
      </div>
    </div>
  )
}
