import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  ArrowDownDoubleIcon,
  ArrowUpDoubleIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import {
  useCallback,
  useLayoutEffect,
  useState,
  useRef,
  type RefObject,
} from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
} from '@/components/ui/select'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

import { chatLabel } from './labels'
import type { Turn } from './transcript'

export type ReadingPosition = { id: string; offset: number }

export function ReaderNavigation(props: {
  root: RefObject<HTMLDivElement | null>
  rounds: Turn[][]
  active: string
  hits?: Turn[]
  pick: (id: string) => void
  memory?: RefObject<Map<string, ReadingPosition>>
  memoryKey?: string
  jump?: number
  raw: boolean
  toggle: () => void
}) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage ?? i18n.language)
  const [visible, setVisible] = useState(props.active)
  const { root, active, memory, memoryKey, jump, rounds } = props
  const hits = props.hits ?? []
  const hit = hits.findIndex((v) => v.id === active)
  const current = Math.max(
    0,
    rounds.findIndex((row) => row.some((v) => v.id === visible))
  )
  const count = rounds.length
  const previous = useRef({ jump, key: '' })
  const explicitTop = useRef<number | null>(null)
  const remember = useCallback(
    (pane: HTMLDivElement, node: HTMLElement) => {
      const id = node.dataset.round
      if (!id) return
      explicitTop.current = pane.scrollTop
      setVisible(id)
      if (memory && memoryKey) {
        memory.current.set(memoryKey, {
          id,
          offset:
            node.getBoundingClientRect().top - pane.getBoundingClientRect().top,
        })
      }
    },
    [memory, memoryKey]
  )
  useLayoutEffect(() => {
    const pane = root.current
    if (!pane) return
    const nodes = [...pane.querySelectorAll<HTMLElement>('[data-round]')]
    function update() {
      if (!pane || !nodes.length) return
      // Several short turns can share the same maximum scroll offset.
      if (pane.scrollTop === explicitTop.current) return
      explicitTop.current = null
      const top = pane.getBoundingClientRect().top
      let low = 0,
        high = nodes.length
      while (low + 1 < high) {
        const mid = (low + high) >> 1
        if (nodes[mid].getBoundingClientRect().top <= top + 36) low = mid
        else high = mid
      }
      if (
        pane.scrollTop > 0 &&
        pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 1
      ) {
        low = nodes.length - 1
      }
      const node = nodes[low]
      const id = node.dataset.round
      if (!id) return
      setVisible(id)
      if (memory && memoryKey) {
        memory.current.set(memoryKey, {
          id,
          offset: node.getBoundingClientRect().top - top,
        })
      }
    }
    pane.addEventListener('scroll', update, { passive: true })
    return () => pane.removeEventListener('scroll', update)
  }, [root, rounds, memory, memoryKey])
  const focus = rounds.find((row) => row.some((v) => v.id === active))?.[0].id
  useLayoutEffect(() => {
    const pane = root.current
    if (!pane) return
    const nodes = [...pane.querySelectorAll<HTMLElement>('[data-round]')]
    const restore =
      previous.current.key !== memoryKey && previous.current.jump === jump
    previous.current = { key: memoryKey ?? '', jump }
    const saved =
      restore && memoryKey && memory ? memory.current.get(memoryKey) : undefined
    const restored = nodes.find((el) => el.dataset.round === saved?.id)
    const node = restored ?? nodes.find((el) => el.dataset.round === focus)
    if (!node) return
    const anchor = restored ?? node.querySelector('mark') ?? node
    pane.scrollTop +=
      anchor.getBoundingClientRect().top -
      pane.getBoundingClientRect().top -
      (restored && saved ? saved.offset : 16)
    remember(pane, node)
  }, [root, active, focus, memory, memoryKey, jump, remember])

  function move(index: number) {
    const pane = root.current
    const node = pane?.querySelectorAll<HTMLElement>('[data-round]')[index]
    if (!pane || !node) return
    pane.scrollTop +=
      node.getBoundingClientRect().top - pane.getBoundingClientRect().top - 16
    remember(pane, node)
  }
  return (
    <nav
      aria-label={t('Jump to turn')}
      className='bg-background flex shrink-0 flex-wrap items-center justify-between gap-1 border-t px-2 py-1.5 sm:px-4'
    >
      <div className='flex min-w-0 items-center'>
        {count > 1 && (
          <Button
            size='icon-sm'
            variant='ghost'
            aria-label={t('First turn')}
            title={t('First turn')}
            onClick={() => move(0)}
          >
            <HugeiconsIcon icon={ArrowUpDoubleIcon} />
          </Button>
        )}
        {count > 1 && (
          <Button
            size='icon-sm'
            variant='ghost'
            aria-label={t('Previous turn')}
            title={t('Previous turn')}
            disabled={!current}
            onClick={() => move(current - 1)}
          >
            <HugeiconsIcon icon={ArrowUp01Icon} />
          </Button>
        )}
        {count > 1 ? (
          <Select
            value={rounds[current]?.[0].id}
            onValueChange={(id) =>
              move(rounds.findIndex((row) => row[0].id === id))
            }
          >
            <SelectTrigger
              size='sm'
              className='max-w-44'
              aria-label={t('Jump to turn')}
            >
              <span className='truncate tabular-nums'>
                {t('Jump to turn')} · {formatNumber(current + 1, locale)}/
                {formatNumber(count, locale)}
              </span>
            </SelectTrigger>
            <SelectContent
              alignItemWithTrigger={false}
              side='top'
              className='max-w-[min(90vw,32rem)]'
            >
              <SelectGroup>
                {rounds.map((row, i) => (
                  <SelectItem key={row[0].id} value={row[0].id}>
                    <span className='block truncate'>
                      {formatNumber(i + 1, locale)}.{' '}
                      {chatLabel(row[0], t('Image'))}
                    </span>
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        ) : (
          <span className='text-muted-foreground px-2 text-xs'>
            {formatNumber(count, locale)} {t('Chat turns')}
          </span>
        )}
        {count > 1 && (
          <Button
            size='icon-sm'
            variant='ghost'
            aria-label={t('Next turn')}
            title={t('Next turn')}
            disabled={current === count - 1}
            onClick={() => move(current + 1)}
          >
            <HugeiconsIcon icon={ArrowDown01Icon} />
          </Button>
        )}
        {count > 1 && (
          <Button
            size='icon-sm'
            variant='ghost'
            aria-label={t('Last turn')}
            title={t('Last turn')}
            onClick={() => move(count - 1)}
          >
            <HugeiconsIcon icon={ArrowDownDoubleIcon} />
          </Button>
        )}
      </div>
      {props.hits && props.hits.length > 1 && (
        <div className='flex items-center gap-1 text-xs'>
          <span>
            {t('Matching requests')} ·{' '}
            {hit < 0 ? '–' : formatNumber(hit + 1, locale)}/
            {formatNumber(props.hits.length, locale)}
          </span>
          <Button
            variant='ghost'
            size='icon-sm'
            aria-label={t('Previous match')}
            title={t('Previous match')}
            disabled={hit <= 0}
            onClick={() => props.pick(hits[hit - 1].id)}
          >
            <HugeiconsIcon icon={ArrowUp01Icon} />
          </Button>
          <Button
            variant='ghost'
            size='icon-sm'
            aria-label={t('Next match')}
            title={t('Next match')}
            disabled={hit === hits.length - 1}
            onClick={() => props.pick(hits[hit + 1].id)}
          >
            <HugeiconsIcon icon={ArrowDown01Icon} />
          </Button>
        </div>
      )}
      <Button
        size='sm'
        variant='ghost'
        aria-pressed={props.raw}
        onClick={props.toggle}
      >
        {props.raw ? t('Readable content') : t('Original text')}
      </Button>
    </nav>
  )
}
