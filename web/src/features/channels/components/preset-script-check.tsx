import { useTranslation } from 'react-i18next'

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'

import type { PresetCapabilityReport } from '../api'
import { presetRecord } from '../lib/preset-script-preparation'

export function PresetScriptCheck(props: {
  reply?: string
  sampleResult?: PresetCapabilityReport['sample_result']
  historyFailure?: string
  issues?: unknown
  sampleContext?: boolean
}) {
  const { t } = useTranslation()
  const issues = Array.isArray(props.issues)
    ? props.issues.slice(0, 17).map(presetRecord)
    : []
  if (
    !props.historyFailure &&
    !props.reply &&
    !issues.length &&
    props.sampleContext !== true
  ) {
    return null
  }
  let message = t('Not checked')
  switch (props.reply) {
    case 'failed':
      message = t('The reply script failed on the sample.')
      break
    case 'limited':
      message = t('The reply script caught an unsupported operation.')
      break
    case 'empty':
      message = t('The script returned an empty sample reply.')
      break
    case 'no_listener':
      message = t('No reply listener ran.')
      break
    case 'changed':
      message = t('The script changed the sample reply.')
      break
    case 'unchanged':
      message = t('The script ran without changing the sample reply.')
      break
  }
  const replyFailed = props.reply === 'failed' || props.reply === 'empty'
  const preserved = replyFailed && props.sampleResult === 'warning'
  const failed =
    !!props.historyFailure ||
    props.sampleResult === 'blocked' ||
    (replyFailed && !preserved)
  let title = props.reply ? t('Sample reply') : t('Script compatibility')
  if (props.historyFailure) title = t('Multi-turn check failed')
  return (
    <Alert
      variant={failed ? 'destructive' : 'default'}
      role={failed ? 'alert' : 'status'}
      className='min-w-0 [overflow-wrap:anywhere]'
    >
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className='flex min-w-0 flex-col gap-2'>
        {props.historyFailure && <span>{props.historyFailure}</span>}
        {props.sampleContext === true && (
          <span>
            {t(
              'This check used sample context. In exact mode, clients must send _sillytavern_context.'
            )}
          </span>
        )}
        {props.reply && <span>{message}</span>}
        {preserved && (
          <span>
            {t(
              'Preserving the previous valid result is enabled. Delivery still depends on the actual reply.'
            )}
          </span>
        )}
        {issues.map((item) => {
          const name =
            typeof item.script_name === 'string' && item.script_name
              ? item.script_name
              : item.script_id
          let reason = t('Unsupported operation')
          switch (item.capability) {
            case 'browser-dom':
            case 'jquery-dom':
              reason = t('This operation requires a browser.')
              break
            case 'external-io':
              reason = t('Scripts cannot access external services.')
              break
            case 'script-failed':
              reason = t('Check failed')
              break
          }
          return (
            <div
              key={JSON.stringify(item)}
              className='flex min-w-0 flex-col gap-1'
            >
              {typeof name === 'string' && <strong>{name}</strong>}
              <span>{reason}</span>
              <code className='text-xs'>
                {[item.phase, item.capability]
                  .filter((v) => typeof v === 'string')
                  .join(' · ')}
              </code>
            </div>
          )
        })}
      </AlertDescription>
    </Alert>
  )
}
