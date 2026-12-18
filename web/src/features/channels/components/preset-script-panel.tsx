import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Dialog } from '@/components/dialog'
import { LoadingState } from '@/components/loading-state'
import { Button } from '@/components/ui/button'

import type { Editor } from '../lib/preset-controls'
import {
  loadPanelAssets,
  panelDocument,
  readPanelChanges,
} from '../lib/preset-script-panel'

type Props = {
  editor: Editor
  name: string
  source: string
  disabled?: boolean
  onClose: () => void
  onChange: (config: Editor['config']) => void
}

export function PresetScriptPanel(props: Props) {
  const { t } = useTranslation()
  const [doc] = useState(() => panelDocument(props.editor, props.source))
  const [status, setStatus] = useState<
    'opening' | 'ready' | 'failed' | 'reading'
  >('opening')
  const [review, setReview] =
    useState<ReturnType<typeof readPanelChanges>>(null)
  const [empty, setEmpty] = useState(false)
  const port = useRef<MessagePort | null>(null)
  const assets = useRef<AbortController | null>(null)
  useEffect(
    () => () => {
      assets.current?.abort()
      port.current?.close()
    },
    []
  )
  useEffect(() => {
    if (status !== 'opening' && status !== 'reading') return
    const timer = setTimeout(
      () => setStatus('failed'),
      status === 'opening' ? 10000 : 5000
    )
    return () => clearTimeout(timer)
  }, [status])
  return (
    <Dialog
      open
      title={props.name}
      description={t(
        'Only entry switches and script settings are shared with requests. Online services and chat actions are unavailable.'
      )}
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
      contentClassName='h-[90dvh] min-w-0 overflow-clip sm:max-w-4xl'
      contentHeight='100%'
      bodyClassName='h-full'
      footer={
        <>
          <Button type='button' variant='outline' onClick={props.onClose}>
            {t('Cancel')}
          </Button>
          {review ? (
            <>
              <Button
                type='button'
                variant='outline'
                onClick={() => setReview(null)}
              >
                {t('Back')}
              </Button>
              <Button
                type='button'
                disabled={
                  props.disabled || (!review.changed && !review.switches.size)
                }
                onClick={() => {
                  props.onChange(review.next)
                  props.onClose()
                }}
              >
                {t('Apply changes')}
              </Button>
            </>
          ) : (
            <Button
              type='button'
              disabled={props.disabled || status !== 'ready'}
              onClick={() => {
                setStatus('reading')
                port.current?.postMessage('read')
              }}
            >
              {t('Review changes')}
            </Button>
          )}
        </>
      }
    >
      {status === 'failed' && (
        <p role='alert'>
          {t('Could not read this panel. No changes were applied.')}
        </p>
      )}
      {empty && !review && status === 'ready' && (
        <p role='status'>
          {t('No panel appeared. This script may require the original client.')}
        </p>
      )}
      {review && (
        <div className='flex flex-col gap-3'>
          {!review.changed && !review.switches.size && (
            <p role='status'>{t('No changes')}</p>
          )}
          {props.editor.entries
            .filter((e) => review.switches.has(e.identifier))
            .map((e) => (
              <p key={e.identifier}>
                {e.name} ·{' '}
                {review.switches.get(e.identifier)
                  ? t('Enabled')
                  : t('Disabled')}
              </p>
            ))}
          {review.changed && (
            <details>
              <summary className='cursor-pointer'>
                {t('Script settings')}
              </summary>
              <pre className='bg-muted rounded-lg p-3 text-xs break-all whitespace-pre-wrap'>
                {JSON.stringify(review.settings, null, 2)}
              </pre>
            </details>
          )}
        </div>
      )}
      {status === 'opening' && (
        <LoadingState className='pointer-events-none absolute inset-0' />
      )}
      <iframe
        title={props.name}
        sandbox='allow-scripts'
        referrerPolicy='no-referrer'
        hidden={!!review || status === 'failed'}
        className='h-full w-full rounded-lg border'
        srcDoc={doc}
        onLoad={(event) => {
          const frame = event.currentTarget.contentWindow
          if (!frame || port.current) {
            assets.current?.abort()
            port.current?.close()
            setReview(null)
            setStatus('failed')
            return
          }
          const channel = new MessageChannel()
          port.current = channel.port1
          channel.port1.addEventListener('message', ({ data }) => {
            if (data === 'empty') {
              setEmpty(true)
              return
            }
            if (data === 'ready') {
              setStatus((current) =>
                current === 'opening' ? 'ready' : current
              )
              return
            }
            const changes = readPanelChanges(props.editor, data)
            setReview(changes)
            setStatus(changes ? 'ready' : 'failed')
          })
          channel.port1.start()
          const controller = new AbortController()
          assets.current = controller
          void loadPanelAssets(props.source, controller.signal).then(
            (files) => {
              if (!controller.signal.aborted) {
                frame.postMessage(files, '*', [channel.port2])
              }
            }
          )
        }}
      />
    </Dialog>
  )
}
