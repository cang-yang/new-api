import { Fragment } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

import { displaySummary } from './attachments'
import { conversationTitle } from './labels'
import { hasImages } from './media-content'
import { readingRounds } from './rounds'
import { hasPriorContext, turnKind, type Turn } from './transcript'

export type Conversation = { group: Turn[]; hits: Turn[] }

function excerpt(turn: Turn, words: string, image: string) {
  const text = words
    ? [
        turn.answer,
        ...turn.messages
          .filter((m) => !['system', 'developer'].includes(m.role))
          .map((m) => m.text),
      ].find((s) => s.toLowerCase().includes(words))
    : displaySummary(turn.answer)
  if (!text) return hasImages(turn.answerParts) ? image : turn.model
  const start = words ? Math.max(0, text.toLowerCase().indexOf(words) - 24) : 0
  return text
    .slice(start, start + 110)
    .replaceAll(/(\*\*|__|`)(.+?)\1/g, '$2')
    .replaceAll(/\s+/g, ' ')
    .trim()
}

export function ConversationList(props: {
  items: Conversation[]
  selected?: Conversation
  words: string
  filtered: boolean
  byRequest: boolean
  pick: (id: string) => void
}) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage ?? i18n.language)
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  const time = new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
  })
  const date = new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
  const dayLabel = (d: Date) => {
    if (d.toDateString() === today.toDateString()) return t('Today')
    if (d.toDateString() === yesterday.toDateString()) return t('Yesterday')
    return date.format(d)
  }
  return props.items.map((item, i) => {
    const { group, hits } = item
    const target = hits.at(-1) ?? hits[0]
    const last = group.at(-1) ?? group[0]
    const day = dayLabel(new Date(last.time * 1000))
    const prev = props.items[i - 1]?.group.at(-1)
    const selected = props.selected === item
    const kind = turnKind(group)
    let summary = t(kind)
    if (group.length > 1) {
      summary = `${formatNumber(readingRounds(group).length, locale)} ${t('Chat turns')}`
    } else if (
      !props.byRequest &&
      !target.background &&
      hasPriorContext(target)
    ) {
      summary = t('With prior context')
    }
    return (
      <Fragment key={`${last.scope}:${last.thread || last.id}:${group[0].id}`}>
        {(!prev || dayLabel(new Date(prev.time * 1000)) !== day) && (
          <h3 className='text-muted-foreground px-3 pt-3 pb-1 text-xs font-medium'>
            {day}
          </h3>
        )}
        <Button
          variant={selected ? 'secondary' : 'ghost'}
          aria-current={selected ? 'true' : undefined}
          className='aria-current:border-primary/30 my-0.5 h-auto w-full min-w-0 justify-start px-3 py-2.5 text-start'
          onClick={() => props.pick(target.id)}
        >
          <span className='grid w-full min-w-0 grid-cols-1 gap-1'>
            <span className='flex items-baseline gap-2'>
              <span className='min-w-0 flex-1 truncate font-medium'>
                {conversationTitle(group, t('Image'))}
              </span>
              <time
                className='text-muted-foreground text-xs font-normal tabular-nums'
                title={new Date(last.time * 1000).toLocaleString(locale)}
              >
                {time.format(last.time * 1000)}
              </time>
            </span>
            <span className='text-muted-foreground truncate text-[13px] font-normal'>
              {excerpt(target, props.words, t('Image'))}
            </span>
            <span className='text-muted-foreground flex items-center gap-1.5 text-xs font-normal'>
              {group.length > 1 && (
                <span className='sr-only'>{t('Continuous chats')}</span>
              )}
              <span className='shrink-0'>{summary}</span>
              {target.model && (
                <span className='truncate'>· {target.model}</span>
              )}
              {target.failed && (
                <span className='text-destructive'>{t('Failed')}</span>
              )}
              {props.filtered &&
                group.length > 1 &&
                (props.words || hits.length !== group.length) && (
                  <span className='text-foreground ms-auto shrink-0'>
                    {t('Matching requests')}:{' '}
                    {formatNumber(hits.length, locale)}
                  </span>
                )}
            </span>
          </span>
        </Button>
      </Fragment>
    )
  })
}
