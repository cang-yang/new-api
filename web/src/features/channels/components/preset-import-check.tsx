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
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { RequestScriptEffect } from '@/components/request-script-effect'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { useDebounce } from '@/hooks/use-debounce'
import {
  getServerErrorMessage,
  getServerErrorStatus,
} from '@/lib/server-error-message'

import { inspectPresetCapability, type PresetCapabilityReport } from '../api'
import {
  blocksBundledMode,
  firstScriptIssue,
  hasSPreset,
  presetRecord,
  scriptCheckIssues,
  scriptPreparationIssueMessage,
  type PreparedScript,
} from '../lib/preset-script-preparation'
import {
  adoptDetectedReplySources,
  migrateReplyAdapter,
} from '../lib/reply-adapter'
import { PresetScriptCheck } from './preset-script-check'

export function PresetScriptChoice(props: {
  config: Record<string, unknown>
  scripts: PreparedScript[]
  disabled?: boolean
  onReview: () => void
  onSelect: (mode: 'spreset-v1' | 'tavern-v1') => void
}) {
  const { t } = useTranslation()
  if (Object.hasOwn(props.config, 'script_runtime')) return null
  const supported = hasSPreset(props.config)
  const active = props.scripts.filter((script) => script.enabled)
  const issue = firstScriptIssue(active)
  const blocked = !!issue && blocksBundledMode(issue)
  const prepared =
    active.length > 0 &&
    active.every(
      (script) => script.status === 'prepared' && !script.issues.length
    )
  const conflict = presetRecord(props.config.tool_text).enabled === true
  if (!supported && (!active.length || blocked)) return null
  const quickStart =
    prepared && !supported && !conflict && !props.config.companion_scripts
  return (
    <Alert role='status' className='min-w-0 [overflow-wrap:anywhere]'>
      <AlertTitle>{t('Preset extras are off')}</AlertTitle>
      <AlertDescription className='flex min-w-0 flex-col gap-2'>
        {!!active.length && !blocked && (
          <div className='min-w-0'>
            {issue && scriptPreparationIssueMessage(issue.issues[0].code, t)}
            {!issue &&
              (prepared
                ? t('Files checked')
                : t('Review the script files before running them.'))}
            {active.length === 1 ? (
              <span className='text-foreground'>
                {' '}
                · <span>{active[0].name || t('Unnamed script')}</span>
              </span>
            ) : (
              <details>
                <summary className='cursor-pointer'>
                  {t('Preset scripts')}
                </summary>
                <ul className='max-h-36 overflow-auto'>
                  {active.map((script) => (
                    <li key={script.id}>
                      {script.name || t('Unnamed script')}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}
        {conflict && (
          <span>
            {t('Enabling a script mode turns off native tool-text transport.')}
          </span>
        )}
        <span>
          {quickStart || (supported && !conflict)
            ? t(
                'Only enable trusted scripts. A sample runs now; live requests change after you save the channel.'
              )
            : t(
                'Choose how this preset handles messages and replies. Only run extras from authors you trust.'
              )}
        </span>
        <div className='flex min-w-0 flex-wrap gap-2'>
          {quickStart && (
            <Button
              type='button'
              size='sm'
              variant='outline'
              className='h-auto min-h-11 max-w-full py-1.5 whitespace-normal sm:min-h-8'
              disabled={props.disabled}
              onClick={() => props.onSelect('tavern-v1')}
            >
              {t('Enable and check scripts')}
            </Button>
          )}
          {supported && !conflict && (
            <Button
              type='button'
              size='sm'
              variant='outline'
              className='h-auto min-h-11 max-w-full py-1.5 whitespace-normal sm:min-h-8'
              disabled={props.disabled}
              onClick={() => props.onSelect('spreset-v1')}
            >
              {t('Use preset settings (SPreset)')}
            </Button>
          )}
          {!blocked && (
            <Button
              type='button'
              size='sm'
              variant='ghost'
              className='h-auto min-h-11 max-w-full py-1.5 whitespace-normal sm:min-h-8'
              disabled={props.disabled}
              onClick={props.onReview}
            >
              {t('Script compatibility')}
            </Button>
          )}
        </div>
      </AlertDescription>
    </Alert>
  )
}

export type PresetCheckStatus =
  | 'checking'
  | 'failed'
  | 'unavailable'
  | 'warning'
  | 'ready'

function sampleBlocked(report: PresetCapabilityReport) {
  return (
    !!report.history_probe_failure ||
    report.sample_result === 'blocked' ||
    (report.sample_result !== 'warning' &&
      (report.reply_probe === 'failed' || report.reply_probe === 'empty'))
  )
}

// Keyed by the exact editor value. Never offer an approval from a previous
// import, or run a probe on every keystroke inside the draft editor.
export function PresetImportCheck({
  config,
  checkConfig = config,
  checkForSave = false,
  onStatus,
  checkRef,
  onOpenReport,
  onUndo,
  disabled,
  onChange,
}: {
  config: Record<string, unknown>
  checkConfig?: Record<string, unknown>
  checkForSave?: boolean
  onStatus?: (status: PresetCheckStatus) => void
  checkRef?: React.Ref<HTMLDivElement>
  onOpenReport?: () => void
  onUndo?: () => void
  disabled?: boolean
  onChange: (value: string) => void
}) {
  const { t } = useTranslation()
  const [attempt, setAttempt] = useState(0)
  const [report, setReport] = useState<PresetCapabilityReport>()
  const [error, setError] = useState('')
  const [issues, setIssues] = useState<unknown>()
  const settled = useDebounce(checkConfig, 300)
  useEffect(() => {
    setReport(undefined)
    setError('')
    setIssues(undefined)
    onStatus?.('checking')
    if (settled !== checkConfig) return
    const controller = new AbortController()
    const timeout = window.setTimeout(() => {
      controller.abort()
      setError(t('Task timed out'))
      onStatus?.('unavailable')
    }, 30000)
    async function check() {
      try {
        const next = await inspectPresetCapability(
          checkConfig,
          undefined,
          controller.signal,
          checkForSave ? {} : undefined
        )
        if (controller.signal.aborted) return
        if (
          !next ||
          typeof next !== 'object' ||
          Array.isArray(next) ||
          (checkForSave &&
            next.probe_status === 'completed' &&
            !next.reply_source_issue &&
            !next.history_probe_failure &&
            !['ready', 'warning', 'blocked'].includes(
              next.sample_result ?? ''
            )) ||
          (checkConfig.script_runtime &&
            ((next.probe_status !== 'completed' &&
              next.probe_status !== 'skipped_model') ||
              next.script_runtime !== checkConfig.script_runtime ||
              next.has_script_runtime !== true))
        ) {
          throw new Error(t('Invalid response'))
        }
        setReport(next)
        if (next.reply_source_issue || sampleBlocked(next)) onStatus?.('failed')
        else if (next.probe_status === 'skipped_model') {
          onStatus?.('unavailable')
        } else {
          onStatus?.(next.sample_result === 'warning' ? 'warning' : 'ready')
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          setError(getServerErrorMessage(cause))
          const diagnostics = scriptCheckIssues(cause)
          setIssues(diagnostics)
          const invalid =
            getServerErrorStatus(cause) === 400 ||
            (Array.isArray(diagnostics) && diagnostics.length > 0)
          onStatus?.(invalid ? 'failed' : 'unavailable')
        }
      } finally {
        window.clearTimeout(timeout)
      }
    }
    void check()
    return () => {
      window.clearTimeout(timeout)
      controller.abort()
    }
  }, [attempt, checkConfig, checkForSave, settled, onStatus, t])
  const source =
    report?.reply_sources?.length === 1 ? report.reply_sources[0] : undefined
  const adapter = migrateReplyAdapter(config).adapter
  const old =
    adapter?.containers.length === 1 ? adapter.containers[0] : undefined
  // Re-confirm code, not new delivery semantics. More complex changes remain
  // explicit in the editor; never silently reset JSON or tool requirements.
  const canConfirm =
    report?.reply_source_issue &&
    source?.source_fingerprint &&
    old?.source_prompt_id &&
    old.source_prompt_id === source.source_prompt_id &&
    old.name === source.name &&
    old.output_kind === source.output_kind &&
    !!old.formatter === !!source.formatter &&
    old.argument_pointer === source.argument_pointer
  const size = error.match(
    /(FinalRequestProcessing|ToolBindings|OutputPreprocessing|toolCallFormatter|ChatSquash post-script): preset hook source is (\d+) bytes; maximum is (\d+) bytes/
  )
  const retry = (
    <Button
      type='button'
      size='sm'
      variant='outline'
      className='h-auto min-h-11 max-w-full py-1.5 whitespace-normal sm:min-h-8'
      disabled={disabled}
      onClick={() => setAttempt((current) => current + 1)}
    >
      {t('Retry')}
    </Button>
  )
  let content
  if (error) {
    content = (
      <>
        <p>{t('Preset check did not finish successfully.')}</p>
        {error !== t('Preset check did not finish successfully.') && (
          <p className='text-muted-foreground break-words'>
            {size
              ? t(
                  '{{hook}}: script size {{actual}} bytes, limit {{limit}} bytes.',
                  { hook: size[1], actual: size[2], limit: size[3] }
                )
              : error}
          </p>
        )}
      </>
    )
  } else if (report?.probe_status === 'skipped_model') {
    content = t(
      'The sample model is outside this preset’s model scope. Scripts were not run.'
    )
  } else if (!report) {
    content = t('Checking preset locally…')
  } else if (report.reply_source_issue) {
    content = (
      <>
        <p>{t('Reply source needs confirmation before saving.')}</p>
        {canConfirm && adapter && source && old ? (
          <>
            <p>
              {t(
                'The saved approval differs from this file. Confirm {{name}} to keep the same reply format.',
                { name: source.name }
              )}
            </p>
            <Button
              type='button'
              disabled={disabled}
              size='sm'
              className='h-auto min-h-11 max-w-full py-1.5 whitespace-normal sm:min-h-8'
              onClick={() =>
                onChange(
                  JSON.stringify({
                    ...config,
                    reply_adapter: {
                      ...adapter,
                      containers: [
                        {
                          ...old,
                          source_fingerprint: source.source_fingerprint,
                          source_fingerprint_version:
                            source.source_fingerprint_version,
                        },
                      ],
                    },
                  })
                )
              }
            >
              {t('Confirm reply source')}
            </Button>
          </>
        ) : (
          <p>
            {t('Review the reply sources in the preset editor.')}{' '}
            {report.reply_source_issue}
          </p>
        )}
      </>
    )
  } else if (source && !config.reply_adapter && !config.tool_protocol) {
    content = (
      <>
        <p>
          {t('Detected reply source')}: {source.name}
        </p>
        <p>
          {t(
            'The preset’s own script turns this tool’s arguments into your reply. History tools are not used as reply sources.'
          )}
        </p>
        <Button
          type='button'
          size='sm'
          variant='outline'
          className='h-auto min-h-11 max-w-full py-1.5 whitespace-normal sm:min-h-8'
          disabled={disabled}
          onClick={() =>
            onChange(
              JSON.stringify({
                ...config,
                reply_adapter: adoptDetectedReplySources(config, [source]),
              })
            )
          }
        >
          {t('Use detected reply source')}
        </Button>
      </>
    )
  } else if (checkForSave) {
    if (report.sample_result === 'ready' && !report.reply_probe) {
      content = t(
        'Local check completed. No model was called; test a real request before using this channel.'
      )
    }
  } else {
    content = t(
      'Only the request was checked. Use Check capabilities to test a sample reply.'
    )
  }
  return (
    <div
      ref={checkRef}
      tabIndex={-1}
      role='status'
      className='flex min-w-0 flex-col gap-2 rounded-lg border p-3 text-sm'
    >
      {!error &&
        report?.probe_status === 'completed' &&
        !report.history_probe_failure && (
          <RequestScriptEffect sample value={report.request_probe} />
        )}
      <PresetScriptCheck
        issues={issues ?? report?.script_diagnostics}
        sampleContext={report?.sample_context}
        reply={report?.reply_probe}
        sampleResult={report?.sample_result}
        historyFailure={report?.history_probe_failure}
      />
      {content}
      <div className='flex min-w-0 flex-wrap gap-2'>
        {(error ||
          report?.probe_status === 'skipped_model' ||
          (report && !report.reply_source_issue && sampleBlocked(report))) &&
          retry}
        {onOpenReport && (
          <Button
            type='button'
            variant='outline'
            className='h-auto min-h-11 max-w-full py-1.5 whitespace-normal sm:min-h-8'
            disabled={disabled}
            onClick={onOpenReport}
          >
            {t('Capability report')}
          </Button>
        )}
        {onUndo && (
          <Button
            type='button'
            variant='ghost'
            className='h-auto min-h-11 max-w-full py-1.5 whitespace-normal sm:min-h-8'
            disabled={disabled}
            onClick={onUndo}
          >
            {t('Undo script selection')}
          </Button>
        )}
      </div>
    </div>
  )
}
