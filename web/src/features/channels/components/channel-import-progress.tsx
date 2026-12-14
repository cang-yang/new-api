import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'

import type { PendingImport } from '../hooks/use-channel-import'

export function ChannelImportProgress(props: { operation: PendingImport }) {
  const { t } = useTranslation()
  const operation = props.operation
  let label = t('Importing...')
  if (operation.kind === 'dependencies') {
    label = t('Preparing script dependencies…')
  }
  if (operation.kind === 'check') label = t('Checking…')
  return (
    <>
      <p
        role='status'
        className='text-muted-foreground me-auto min-w-0 basis-full text-xs sm:flex-1'
      >
        {label}{' '}
        <bdi
          title={operation.name}
          className='inline-block max-w-full truncate align-bottom'
        >
          {operation.name}
        </bdi>
      </p>
      <Button
        type='button'
        variant='outline'
        className='h-auto min-h-8 max-w-full whitespace-normal max-md:min-h-11'
        onClick={operation.cancel}
      >
        {operation.kind === 'file' ? t('Cancel import') : t('Stop')}
      </Button>
    </>
  )
}
