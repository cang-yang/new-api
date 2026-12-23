/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { CopyButton } from '@/components/copy-button'
import { Dialog } from '@/components/dialog'
import { ErrorState } from '@/components/error-state'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'

export function GeneratedImage(props: { source: string; label?: string }) {
  const { t } = useTranslation()
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [size, setSize] = useState('')
  const [open, setOpen] = useState(false)
  const remote = /^https?:\/\//i.test(props.source)
  const alt = props.label || t('Generated image')
  const failure = (
    <ErrorState
      className='min-h-40'
      title={t('Image not available')}
      description={
        remote
          ? t(
              'The image link may have expired. The original response is still available in Raw data.'
            )
          : undefined
      }
      onRetry={() => setState('loading')}
    />
  )

  return (
    <figure className='bg-muted/20 flex min-w-0 flex-col gap-2 rounded-xl border p-2'>
      {state === 'error' ? (
        failure
      ) : (
        <Button
          variant='ghost'
          className='relative h-auto min-h-32 w-full min-w-0 cursor-zoom-in overflow-hidden p-0'
          aria-label={t('Original image')}
          aria-haspopup='dialog'
          disabled={state !== 'ready'}
          onClick={() => setOpen(true)}
        >
          {state === 'loading' && <Skeleton className='absolute inset-0' />}
          <img
            alt={alt}
            src={props.source}
            loading='lazy'
            decoding='async'
            referrerPolicy='no-referrer'
            className='max-h-[max(10rem,calc(100cqh-6rem))] max-w-full rounded-lg object-contain'
            onLoad={(event) => {
              const img = event.currentTarget
              setSize(`${img.naturalWidth} × ${img.naturalHeight}`)
              setState('ready')
            }}
            onError={() => setState('error')}
          />
        </Button>
      )}
      <figcaption className='text-muted-foreground flex flex-wrap items-center gap-2 px-1 text-xs'>
        <span className='me-auto tabular-nums' role='status'>
          {state === 'loading' && t('Loading...')}
          {state === 'ready' && size}
        </span>
        {remote && (
          <CopyButton value={props.source} size='sm' tooltip={t('Copy URL')}>
            {t('Copy URL')}
          </CopyButton>
        )}
        {state === 'ready' && (
          <Button
            variant='outline'
            size='sm'
            onClick={() => setOpen(true)}
            aria-haspopup='dialog'
          >
            {t('Expand')}
          </Button>
        )}
      </figcaption>
      {open && (
        <Dialog
          open
          onOpenChange={setOpen}
          title={t('Original image')}
          description={size}
          contentClassName='sm:max-w-[94vw]'
          bodyClassName='flex justify-center'
        >
          <img
            alt={alt}
            src={props.source}
            referrerPolicy='no-referrer'
            className='max-h-[75dvh] max-w-full object-contain'
            onError={() => {
              setOpen(false)
              setState('error')
            }}
          />
        </Dialog>
      )}
    </figure>
  )
}
