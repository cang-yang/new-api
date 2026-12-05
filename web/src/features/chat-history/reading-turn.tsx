import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { useAuthStore } from '@/stores/auth-store'

import { loadCapture } from './api'
import { transcript, type Turn } from './transcript'

// Hydration is local to the article. It cannot select a turn, change branch,
// or scroll. Keeping the result while the article is mounted also prevents
// older replies from collapsing again as the reader moves forward.
export function ReadingTurn({
  preview,
  contextOpen,
  children,
}: {
  preview: Turn
  contextOpen: boolean
  children: (turn: Turn) => ReactNode
}) {
  const { t } = useTranslation()
  const user = useAuthStore((s) => s.auth.user?.id)
  const article = useRef<HTMLElement>(null)
  const [near, setNear] = useState(false)
  const clipped = preview.answerExcerpt || preview.promptExcerpt
  useEffect(() => {
    if (!clipped || near || !article.current) return
    const root = article.current.closest('[data-history-reader]')
    if (!window.IntersectionObserver) {
      setNear(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNear(true)
          observer.disconnect()
        }
      },
      { root, rootMargin: '160px 0px' }
    )
    observer.observe(article.current)
    return () => observer.disconnect()
  }, [clipped, near])
  const needsFull = !!preview.preview && (contextOpen || (!!clipped && near))
  const full = useQuery({
    queryKey: ['own-chat-capture', user, preview.id],
    enabled: !!user && needsFull,
    queryFn: ({ signal }) => loadCapture(preview.id, signal),
    select: transcript,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    meta: { errorToast: false },
  })
  return (
    <article
      ref={article}
      data-turn={preview.id}
      className='flex min-w-0 scroll-mt-4 flex-col gap-3 sm:gap-4'
    >
      {children(full.data ?? preview)}
      {needsFull &&
        !full.data &&
        (full.isError ? (
          <div role='alert' className='text-muted-foreground text-sm'>
            {t('Could not load records')}{' '}
            <Button
              size='sm'
              variant='link'
              onClick={() => void full.refetch()}
            >
              {t('Retry')}
            </Button>
          </div>
        ) : (
          <span role='status' className='text-muted-foreground text-xs'>
            {t('Loading...')}
          </span>
        ))}
    </article>
  )
}
