import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  File01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { CopyButton } from '@/components/copy-button'
import { Dialog } from '@/components/dialog'
import { Button } from '@/components/ui/button'
import { Markdown } from '@/components/ui/markdown'
import { toIntlLocale } from '@/i18n/languages'
import { formatBytes, formatNumber } from '@/lib/format'

import { pages, type Attachment } from './attachments'

export function AttachmentCard({
  file,
  body,
  query,
  message,
}: Attachment & { query: string; message?: boolean }) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage ?? i18n.language)
  const name = message ? t('Message') : file || t('File')
  const extension = /\.([a-z0-9]{1,8})$/i.exec(file)?.[1].toUpperCase()
  const [page, setPage] = useState(0)
  const [raw, setRaw] = useState(false)
  const text = body ?? ''
  const bytes = useMemo(() => new Blob([text]).size, [text])
  const offsets = useMemo(() => pages(text), [text])
  const hit = query.trim()
    ? text.toLowerCase().indexOf(query.trim().toLowerCase())
    : -1
  const current = Math.min(page, offsets.length - 1)
  const slice = text.slice(offsets[current], offsets[current + 1])
  const at = hit - offsets[current]
  const icon = (
    <HugeiconsIcon
      icon={File01Icon}
      aria-hidden
      data-icon='inline-start'
      className='size-5 shrink-0'
    />
  )
  if (body === undefined) {
    return (
      <div className='bg-muted/40 flex w-72 max-w-full items-center gap-3 rounded-xl border p-3 text-sm leading-5'>
        {icon}
        <div className='min-w-0'>
          <div className='truncate' title={name}>
            {name}
          </div>
          <div className='text-muted-foreground text-xs'>
            {t('Preview unavailable')}
          </div>
        </div>
      </div>
    )
  }
  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) return
        const next = offsets.findIndex((start) => start > hit)
        setPage(Math.max(0, (next < 0 ? offsets.length : next) - 1))
        setRaw(
          hit >= 0 ||
            (!message && !!file && !/\.(?:md|mdx|markdown|mdown)$/i.test(file))
        )
      }}
      trigger={
        <Button
          variant='outline'
          className='bg-background h-auto w-72 max-w-full min-w-0 justify-start gap-3 rounded-xl p-3 text-start whitespace-normal'
        >
          {icon}
          <span className='min-w-0 flex-1'>
            <span className='block truncate leading-5' title={name}>
              {name}
            </span>
            <span className='text-muted-foreground block text-xs font-normal'>
              {extension && `${extension} · `}
              {formatBytes(bytes, locale)}
              {hit >= 0 && (
                <>
                  {' '}
                  · <mark>{t('Matched')}</mark>
                </>
              )}
            </span>
          </span>
          <span className='text-muted-foreground shrink-0 text-xs'>
            {t('Preview')}
          </span>
        </Button>
      }
      title={<span title={name}>{name}</span>}
      titleClassName='truncate pe-8'
      contentClassName='sm:max-w-4xl'
      contentHeight='min(68dvh, 56rem)'
      bodyClassName='h-full'
      footerClassName='sm:py-3'
      footer={
        <div className='flex w-full flex-wrap items-center justify-between gap-2'>
          <div className='flex items-center gap-1'>
            <Button
              size='sm'
              variant={raw ? 'ghost' : 'secondary'}
              aria-pressed={!raw}
              onClick={() => setRaw(false)}
            >
              Markdown
            </Button>
            <Button
              size='sm'
              variant={raw ? 'secondary' : 'ghost'}
              aria-pressed={raw}
              onClick={() => setRaw(true)}
            >
              {t('Original text')}
            </Button>
            <CopyButton value={body} className='size-8' />
          </div>
          {offsets.length > 1 && (
            <div className='flex items-center gap-1 text-xs tabular-nums'>
              <Button
                size='icon'
                variant='ghost'
                aria-label={t('Previous page')}
                disabled={!current}
                onClick={() => setPage(current - 1)}
              >
                <HugeiconsIcon icon={ArrowLeft01Icon} />
              </Button>
              {formatNumber(current + 1, locale)} /{' '}
              {formatNumber(offsets.length, locale)}
              <Button
                size='icon'
                variant='ghost'
                aria-label={t('Next page')}
                disabled={current === offsets.length - 1}
                onClick={() => setPage(current + 1)}
              >
                <HugeiconsIcon icon={ArrowRight01Icon} />
              </Button>
            </div>
          )}
        </div>
      }
    >
      <div
        key={`${current}:${raw}`}
        className='h-full overflow-auto overscroll-contain pe-2 text-sm leading-6 wrap-anywhere'
      >
        {!slice && <span className='text-muted-foreground'>{t('Empty')}</span>}
        {raw && (
          <pre className='whitespace-pre-wrap'>
            {at >= 0 && at < slice.length ? (
              <>
                {slice.slice(0, at)}
                <mark>{slice.slice(at, at + query.trim().length)}</mark>
                {slice.slice(at + query.trim().length)}
              </>
            ) : (
              slice
            )}
          </pre>
        )}
        {!raw && (
          <Markdown textOnly breaks className='[&>:first-child]:mt-0'>
            {slice}
          </Markdown>
        )}
      </div>
    </Dialog>
  )
}
