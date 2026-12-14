import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { handleServerError } from '@/lib/handle-server-error'

import {
  useChannelImport,
  type PendingImport,
} from '../hooks/use-channel-import'
import {
  adaptationKeys,
  changedAdaptationKeys,
  validAdaptationBundle,
  type AdaptationBundle,
} from '../lib/adaptation-lifecycle'
import { AdaptationComparison } from './adaptation-recovery'
import { ChannelImportProgress } from './channel-import-progress'
import { ConfigurationExportButton } from './configuration-export-button'

export function AdaptationPackageControls(props: {
  bundle: AdaptationBundle | null
  disabled?: boolean
  currentRevision: () => string
  onImportStart?: () => void
  onPending?: (operation: PendingImport | undefined) => void
  onImport: (bundle: AdaptationBundle) => void
  children?: ReactNode
}) {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const operation = useChannelImport(props.disabled, props.onPending)
  const [conflict, setConflict] = useState(false)
  const baseline = useRef('')
  const [candidate, setCandidate] = useState<AdaptationBundle | null>(null)
  const dismissCandidate = () => {
    setCandidate(null)
    operation.cancel()
  }
  useLayoutEffect(() => {
    if (!operation.pending) setCandidate(null)
  }, [operation.pending])
  const changed =
    candidate && props.bundle
      ? changedAdaptationKeys(props.bundle, candidate)
      : []
  const canLoad =
    !!candidate && !props.disabled && (!props.bundle || changed.length > 0)
  return (
    <>
      <div className='flex flex-wrap gap-2'>
        <Button
          ref={trigger}
          type='button'
          variant='outline'
          disabled={props.disabled}
          onClick={() => input.current?.click()}
        >
          {t('Import complete adaptation package')}
        </Button>
        <input
          ref={input}
          type='file'
          accept='.json,application/json'
          className='hidden'
          aria-label={t('Adaptation package file')}
          disabled={props.disabled}
          onChange={async (event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (!file) return
            if (props.disabled) return
            props.onImportStart?.()
            const signal = operation.begin(file.name)
            setConflict(false)
            setCandidate(null)
            let awaitingDecision = false
            try {
              baseline.current = props.currentRevision()
              if (file.size > 16 * 1024 * 1024) {
                throw new Error(t('Adaptation package exceeds 16 MiB.'))
              }
              const text = await file.text()
              if (signal.aborted) return
              if (props.currentRevision() !== baseline.current) {
                setConflict(true)
                return
              }
              const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ''))
              if (!value || typeof value !== 'object' || Array.isArray(value)) {
                throw new Error(t('Invalid adaptation package.'))
              }
              const data = value as Record<string, unknown>
              if (
                data.format !== 'new_api_adaptation' ||
                data.version !== 1 ||
                !data.bundle ||
                typeof data.bundle !== 'object' ||
                Array.isArray(data.bundle) ||
                !validAdaptationBundle(data.bundle)
              ) {
                throw new Error(t('Invalid adaptation package.'))
              }
              setCandidate(data.bundle as AdaptationBundle)
              awaitingDecision = true
            } catch (error) {
              if (!signal.aborted) {
                handleServerError(
                  error instanceof SyntaxError
                    ? new Error(t('Invalid adaptation package.'))
                    : error
                )
              }
            } finally {
              if (!signal.aborted && !awaitingDecision) operation.finish(signal)
            }
          }}
        />
        <ConfigurationExportButton
          label={t('Export complete adaptation package')}
          filename='adaptation-config.json'
          disabled={props.disabled || !props.bundle}
          getValue={() => {
            if (!props.bundle) return
            const current = props.bundle
            const bundle = Object.fromEntries(
              adaptationKeys
                .filter((key) => key in current)
                .map((key) => [key, current[key]])
            )
            return { format: 'new_api_adaptation', version: 1, bundle }
          }}
        />
        {props.children}
      </div>
      {operation.pending && !candidate && !props.onPending && (
        <ChannelImportProgress operation={operation.pending} />
      )}
      {conflict && (
        <Alert variant='destructive'>
          <AlertDescription>
            {t(
              'Configuration changed while importing. Import again to keep the latest edits.'
            )}
          </AlertDescription>
        </Alert>
      )}
      <ConfirmDialog
        open={candidate !== null}
        className='grid-rows-[auto_minmax(0,1fr)_auto] data-[size=default]:sm:max-w-lg'
        finalFocus={trigger}
        onOpenChange={(open) => {
          if (!open) dismissCandidate()
        }}
        title={t('Replace the current adaptation settings?')}
        desc={t(
          'This replaces the preset, scripts, worldbooks and rules in this editor. Channel keys and routing stay unchanged. Click Save to apply. Only import files you trust.'
        )}
        confirmText={t('Load into editor')}
        disabled={!canLoad}
        handleConfirm={() => {
          if (!candidate || !canLoad) return
          if (props.currentRevision() !== baseline.current) {
            dismissCandidate()
            setConflict(true)
            return
          }
          try {
            props.onImport(candidate)
            dismissCandidate()
          } catch (error) {
            handleServerError(error)
          }
        }}
      >
        {candidate && props.bundle && (
          <AdaptationComparison
            current={props.bundle}
            next={candidate}
            changed={changed}
          />
        )}
        {candidate && !props.bundle && (
          <p role='status'>{t('Invalid configuration')}</p>
        )}
      </ConfirmDialog>
    </>
  )
}
