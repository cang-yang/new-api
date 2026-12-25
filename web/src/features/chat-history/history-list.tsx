import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'

import { EmptyState } from '@/components/empty-state'
import { LoadingState } from '@/components/loading-state'
import { Button } from '@/components/ui/button'

const resultPage = 16
// Each source page reads up to 16 retained audit bodies. A sparse filter
// must not download the entire archive on one visit.
const scanPages = 8

type Props = {
  count: number
  selectedIndex: number
  pages: number
  more: boolean
  canScan: boolean
  pending: boolean
  indexing?: boolean
  fetching: boolean
  failed: boolean
  load: () => void
  retry: () => void
  children: (limit: number) => ReactNode
}

export function HistoryList(props: Props) {
  const { t } = useTranslation()
  const [batch, setBatch] = useState(() => ({
    results: resultPage,
    pages: props.pages + scanPages,
  }))
  const touchY = useRef(0)
  const list = useRef<HTMLDivElement>(null)
  const limit = Math.max(batch.results, props.selectedIndex + 1)
  useLayoutEffect(() => {
    const pane = list.current
    const item = pane?.querySelector('[aria-current="true"]')
    if (!pane || !item) return
    const box = pane.getBoundingClientRect(),
      rect = item.getBoundingClientRect()
    if (rect.top < box.top || rect.bottom > box.bottom) {
      pane.scrollTop += rect.top - box.top - 12
    }
  }, [props.selectedIndex])
  const hasSource = props.canScan && props.more
  const scanning =
    hasSource &&
    props.count < limit &&
    props.pages < batch.pages &&
    !props.failed
  const { fetching, load } = props
  useEffect(() => {
    if (scanning && !fetching) load()
  }, [scanning, fetching, props.pages, load])

  const advance = () => {
    if (
      fetching ||
      props.failed ||
      scanning ||
      (!hasSource && props.count <= limit)
    ) {
      return
    }
    setBatch({
      results: Math.min(props.count, limit) + resultPage,
      pages: props.pages + scanPages,
    })
  }
  function atEnd(el: HTMLDivElement) {
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 32) advance()
  }
  let footer: ReactNode
  if (props.failed) {
    footer = (
      <p role='alert'>
        {t('Could not load records')}{' '}
        <Button variant='link' onClick={props.retry}>
          {t('Retry')}
        </Button>
      </p>
    )
  } else if (props.pending || scanning || fetching) {
    footer = (
      <div role='status' className='flex justify-center p-2'>
        <LoadingState inline size='sm' message={t('Loading...')} />
      </div>
    )
  } else if (props.count === 0 && hasSource) {
    footer = (
      <EmptyState
        title={t(
          'No matches in this batch. Older records are still available.'
        )}
        action={
          <Button variant='link' onClick={advance}>
            {t('Load older records')}
          </Button>
        }
      />
    )
  } else if (props.count === 0 && !props.indexing) {
    footer = (
      <EmptyState
        title={
          props.more ? t('No matching records loaded') : t('No matches found')
        }
      />
    )
  }
  return (
    <div
      ref={list}
      role='region'
      aria-label={t('Chat history')}
      tabIndex={0}
      className='min-h-0 flex-1 overflow-auto overscroll-contain p-2'
      onScroll={(e) => atEnd(e.currentTarget)}
      onWheel={(e) => {
        if (e.deltaY > 0) atEnd(e.currentTarget)
      }}
      onTouchStart={(e) => {
        touchY.current = e.touches[0]?.clientY ?? 0
      }}
      onTouchMove={(e) => {
        if ((e.touches[0]?.clientY ?? touchY.current) < touchY.current) {
          atEnd(e.currentTarget)
        }
      }}
      onKeyDown={(e) => {
        if (['ArrowDown', 'PageDown', 'End'].includes(e.key)) {
          atEnd(e.currentTarget)
        }
      }}
    >
      {props.children(limit)}
      {footer}
    </div>
  )
}
