import { useMemo, useRef, useState, type RefObject } from 'react'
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
import { ReaderNavigation, type ReadingPosition } from './reader-navigation'
import { ReadingTurn } from './reading-turn'
import { readingPath, readingRounds } from './rounds'
import { exchangeInputs, type Turn } from './transcript'

export function HistoryReader(props: {
  hits?: Turn[]
  memory?: RefObject<Map<string, ReadingPosition>>
  memoryKey?: string
  jump?: number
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
  const [raw, setRaw] = useState(false)
  const [openContexts, setOpenContexts] = useState<Set<string>>(new Set())
  const path = useMemo(
    () => readingPath(props.turns, props.active, props.parents),
    [props.active, props.parents, props.turns]
  )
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
  function alternatives(turn: Turn) {
    const siblings = children
      .get(props.parents.get(turn.id) ?? '')
      ?.filter((v) => v.id !== turn.id)
    if (!siblings?.length) return null
    return (
      <p
        key={`alternatives-${turn.id}`}
        className='text-muted-foreground flex flex-wrap items-center gap-1 text-sm'
      >
        {t('Alternative continuations')} ·{' '}
        {siblings.map((s) => (
          <Button
            key={s.id}
            variant='link'
            size='sm'
            className='max-w-full min-w-0'
            onClick={() => props.onPick(s.id)}
          >
            <span className='truncate'>
              {new Date(s.time * 1000).toLocaleTimeString(locale)} · {s.model}
            </span>
          </Button>
        ))}
      </p>
    )
  }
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
          const inputs = exchangeInputs(turn)
          const input = inputs.map((m) => m.text).join('\n')
          const current = new Set(inputs)
          const prior = turn.messages.filter((m) => !current.has(m))
          const matchPrior =
            turn.id === props.active &&
            !!props.query.trim() &&
            !input.toLowerCase().includes(props.query) &&
            !turn.answer.toLowerCase().includes(props.query) &&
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
              {part !== 'step' && alternatives(turn)}
              {showInput &&
                prior.length > 0 &&
                (!index || matchPrior || raw) && (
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
                      {formatNumber(
                        Math.max(
                          prior.length,
                          (turn.historyCount ?? 0) - inputs.length
                        ),
                        locale
                      )}{' '}
                      {t('Context entries')}
                    </summary>
                    {(openContexts.has(turn.id) || matchPrior) && (
                      <>
                        <p className='my-3 text-xs'>
                          {t(
                            'Client context is not counted as recorded turns.'
                          )}
                        </p>
                        {!raw &&
                          prior.some(
                            (m) => !['user', 'assistant'].includes(m.role)
                          ) && (
                            <details className='mb-3'>
                              <summary className='cursor-pointer'>
                                {t('System prompt')} · {t('Tools')}
                              </summary>
                              {prior
                                .filter(
                                  (m) => !['user', 'assistant'].includes(m.role)
                                )
                                .map((m) => (
                                  <div
                                    key={m.key}
                                    className='my-2 border-s ps-3 wrap-anywhere whitespace-pre-wrap'
                                  >
                                    <b>{m.role}</b>
                                    <MessageParts
                                      text={m.text}
                                      parts={m.parts}
                                      query=''
                                    />
                                  </div>
                                ))}
                            </details>
                          )}
                        {prior.map((m) => {
                          const role =
                            m.role === 'user' ? t('User') : t('Assistant')
                          if (!['user', 'assistant'].includes(m.role) && !raw) {
                            return null
                          }
                          return (
                            <div
                              key={m.key}
                              className={cn(
                                'my-3 max-w-full rounded-xl border px-3 py-2',
                                m.role === 'user' &&
                                  'bg-muted/60 ms-auto w-fit max-w-[90%]'
                              )}
                            >
                              <b className='text-xs'>{raw ? m.role : role}</b>
                              <div className='wrap-anywhere whitespace-pre-wrap'>
                                <MessageParts
                                  formatted={!raw}
                                  parts={m.parts}
                                  text={m.text}
                                  query={props.query}
                                />
                              </div>
                            </div>
                          )
                        })}
                        <div className='my-3 border-t pt-2 text-center text-xs'>
                          {t('Recorded conversation')}
                        </div>
                      </>
                    )}
                  </details>
                )}
              {showInput &&
                inputs.map(
                  (message) =>
                    (message.text || hasImages(message.parts)) && (
                      <div
                        key={message.key}
                        className='flex min-w-0 flex-col gap-3'
                      >
                        <div className='text-muted-foreground -mb-2 text-end text-xs'>
                          {message.role === 'user' ? t('User') : t('Tool')} ·{' '}
                          {timeFormat.format(date)}
                        </div>
                        <div
                          role='group'
                          aria-label={t(
                            message.role === 'user' ? 'You' : 'Tool'
                          )}
                          className={cn(
                            'w-fit max-w-[88%] rounded-2xl px-4 py-2.5 sm:max-w-[80%]',
                            message.role === 'user'
                              ? 'ms-auto rounded-ee-md bg-secondary'
                              : 'me-auto border border-dashed bg-muted/40 font-mono text-sm'
                          )}
                        >
                          <div className='text-[15px] leading-7 wrap-anywhere whitespace-pre-wrap'>
                            <MessageParts
                              formatted={!raw && message.role === 'user'}
                              parts={message.parts}
                              text={message.text}
                              query={props.query}
                            />
                          </div>
                        </div>
                      </div>
                    )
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
                  className='me-auto w-full min-w-0'
                >
                  <div className='text-muted-foreground mb-2 flex items-center gap-2 text-xs'>
                    <span className='text-foreground truncate font-medium'>
                      {turn.model || t('Assistant')}
                    </span>
                    <time
                      className='tabular-nums'
                      title={date.toLocaleString(locale)}
                    >
                      {timeFormat.format(date)}
                    </time>
                  </div>
                  <div className='text-[15px] leading-7 wrap-anywhere whitespace-pre-wrap sm:text-base'>
                    <MessageParts
                      formatted={!raw}
                      parts={turn.answerParts}
                      text={turn.answer}
                      query={props.query}
                    />
                  </div>
                </div>
              )}
              {showOutput && (
                <footer className='text-muted-foreground -mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs'>
                  {!turn.answer && !hasImages(turn.answerParts) && (
                    <span>
                      {turn.model} · {timeFormat.format(date)}
                    </span>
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
    <>
      <div
        ref={ref}
        data-history-reader
        className='min-h-0 flex-1 overflow-y-auto overscroll-contain'
      >
        <div className='mx-auto flex w-full max-w-[52rem] flex-col gap-7 px-4 py-5 sm:px-8 sm:py-7 2xl:max-w-[59rem]'>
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
                {steps.slice(1, -1).map(alternatives)}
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
      <ReaderNavigation
        root={ref}
        rounds={rounds}
        active={props.active}
        hits={props.hits}
        pick={props.onPick}
        raw={raw}
        toggle={() => setRaw(!raw)}
        memory={props.memory}
        memoryKey={props.memoryKey}
        jump={props.jump}
      />
    </>
  )
}
