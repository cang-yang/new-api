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

import { Button } from '@/components/ui/button'
import { getServerErrorMessage } from '@/lib/server-error-message'

import { inspectPresetCapability, type PresetCapabilityReport } from '../api'
import {
  adoptDetectedReplySources,
  migrateReplyAdapter,
} from '../lib/reply-adapter'

// Keyed by the exact editor value. Never offer an approval from a previous
// import, or run a probe on every keystroke inside the draft editor.
export function PresetImportCheck({
  config,
  disabled,
  onChange,
}: {
  config: Record<string, unknown>
  disabled?: boolean
  onChange: (value: string) => void
}) {
  const { t } = useTranslation()
  const [attempt, setAttempt] = useState(0)
  const [report, setReport] = useState<PresetCapabilityReport>()
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    void inspectPresetCapability(config, undefined, controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) setReport(next)
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setError(getServerErrorMessage(cause))
      }
    )
    return () => controller.abort()
  }, [attempt, config])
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
  return (
    <div role='status' className='space-y-2 rounded-lg border p-3 text-sm'>
      {error ? (
        <>
          <p>{t('Preset check did not finish successfully.')}</p>
          <p className='text-muted-foreground break-words'>
            {size
              ? t(
                  '{{hook}}: script size {{actual}} bytes, limit {{limit}} bytes.',
                  { hook: size[1], actual: size[2], limit: size[3] }
                )
              : error}
          </p>
          <Button
            type='button'
            size='sm'
            variant='outline'
            disabled={disabled}
            onClick={() => {
              setError('')
              setAttempt(attempt + 1)
            }}
          >
            {t('Retry')}
          </Button>
        </>
      ) : !report ? (
        t('Checking preset locally…')
      ) : report.reply_source_issue ? (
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
      ) : source && !config.reply_adapter && !config.tool_protocol ? (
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
      ) : (
        t(
          'Local check completed. No model was called; test a real request before using this channel.'
        )
      )}
    </div>
  )
}
