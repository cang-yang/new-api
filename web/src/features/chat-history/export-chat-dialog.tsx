import { Download01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Dialog } from '@/components/dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { useStatus } from '@/hooks/use-status'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'
import { handleServerError } from '@/lib/handle-server-error'

import { chatFile, type ChatFormat } from './export'
import { readingPath, readingRounds } from './rounds'
import type { Turn } from './transcript'

export function ExportChatDialog(props: {
  turns: Turn[]
  parents: ReadonlyMap<string, string>
  active: string
  admin: boolean
  disabled: boolean
}) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const { status } = useStatus()
  const id = useId()
  const [open, setOpen] = useState(false)
  const [format, setFormat] = useState<ChatFormat>('txt')
  const [progress, setProgress] = useState<number | null>(null)
  const job = useRef<AbortController | null>(null)
  useEffect(() => () => job.current?.abort(), [])
  const path = useMemo(
    () => readingPath(props.turns, props.active, props.parents),
    [props.turns, props.active, props.parents]
  )
  const busy = progress !== null
  if (!props.admin && status?.log_export_enabled === false) return null
  function changeOpen(next: boolean) {
    if (!next) {
      job.current?.abort()
      job.current = null
      setProgress(null)
    }
    setOpen(next)
  }
  async function download() {
    if (job.current) return
    const controller = new AbortController()
    job.current = controller
    setProgress(0)
    try {
      const file = await chatFile(
        path,
        format,
        {
          user: t('User'),
          assistant: t('Assistant'),
          tool: t('Tool'),
          image: t('Image'),
          failed: t('Request failed'),
          incomplete: t('Incomplete'),
        },
        controller.signal,
        setProgress
      )
      if (controller.signal.aborted) return
      const url = URL.createObjectURL(file)
      try {
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = `chat-${new Date(path[0].time * 1000).toISOString().slice(0, 19).replaceAll(':', '-')}Z.${format}`
        anchor.click()
      } finally {
        URL.revokeObjectURL(url)
      }
      setOpen(false)
    } catch (error) {
      if (!controller.signal.aborted) {
        handleServerError(error, t('Could not export chat'))
      }
    } finally {
      if (job.current === controller) {
        job.current = null
        setProgress(null)
      }
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={changeOpen}
      trigger={
        <Button
          size='sm'
          variant='outline'
          aria-label={t('Export chat')}
          disabled={props.disabled}
        >
          <HugeiconsIcon
            icon={Download01Icon}
            aria-hidden
            data-icon='inline-start'
          />
          {t('Export')}
        </Button>
      }
      title={t('Export chat')}
      description={t(
        'Only recorded turns in this view, including tool steps. Other branches and prior client context are excluded.'
      )}
      contentClassName='sm:max-w-md'
      bodyClassName='flex flex-col gap-3'
      footer={
        <>
          <Button variant='outline' onClick={() => changeOpen(false)}>
            {t('Cancel')}
          </Button>
          <Button
            disabled={busy || !path.length || props.disabled}
            aria-busy={busy}
            onClick={download}
          >
            {t('Download')}
          </Button>
        </>
      }
    >
      <div role='status' className='text-sm font-medium'>
        {formatNumber(readingRounds(path).length, locale)} {t('Chat turns')} ·{' '}
        {t('Requests')}: {busy && `${formatNumber(progress, locale)} / `}
        {formatNumber(path.length, locale)}
      </div>
      <RadioGroup
        aria-label={t('Format')}
        disabled={busy}
        value={format}
        onValueChange={(v) => {
          if (v === 'txt' || v === 'json') setFormat(v)
        }}
        className='flex flex-wrap gap-6'
      >
        {(['txt', 'json'] as const).map((v) => (
          <Label key={v} htmlFor={`${id}-${v}`}>
            <RadioGroupItem id={`${id}-${v}`} value={v} />
            {v.toUpperCase()}
          </Label>
        ))}
      </RadioGroup>
      <p className='text-muted-foreground text-sm'>
        {t(
          'Linked turns outside your filters and sensitive tool results may be included. Check before sharing.'
        )}
      </p>
      <p className='text-muted-foreground text-sm'>
        {t(
          'TXT marks image positions. JSON keeps embedded images. External images are not downloaded.'
        )}
      </p>
    </Dialog>
  )
}
