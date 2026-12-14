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
import { useTranslation } from 'react-i18next'

import { EmptyState } from '@/components/empty-state'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'

import { presetRecord } from '../lib/preset-script-preparation'
import { regexOwnership, scriptCopies } from '../lib/regex-ownership'
import { parsePresetEditor } from '../lib/sillytavern-editor'
import { PresetRegexComparison, RegexScope } from './preset-regex-comparison'
import { RegexFailurePolicy } from './regex-failure-policy'
import { ChannelCopies, OwnershipNote } from './regex-ownership'

export function PresetRegexSettings(props: {
  config: Record<string, unknown>
  sendRulesValue?: string
  models?: unknown
  onChange: (value: string) => void
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const parsed = parsePresetEditor(props.config)
  if (!parsed || parsed.regexScripts.length === 0) {
    return <EmptyState title={t('No embedded regex scripts')} />
  }
  const source = parsed.config.regex_conflict_source
  const owner = regexOwnership(props.config, props.sendRulesValue, props.models)
  const unresolved =
    parsed.regexConflicts.length > 0 &&
    source !== 'spreset' &&
    source !== 'tavern'
  return (
    <section
      className='flex min-w-0 flex-col gap-4'
      aria-label={t('Embedded regex scripts')}
    >
      <div className='flex flex-col gap-4'>
        {parsed.regexScripts.some((script) => script.localID) && (
          <Alert role='status'>
            <AlertDescription>
              {t(
                'Local IDs link these rules to the channel. The original preset is unchanged.'
              )}
            </AlertDescription>
          </Alert>
        )}
        {parsed.regexConflicts.length > 0 && (
          <PresetRegexComparison
            owner={owner}
            config={props.config}
            disabled={props.disabled}
            copies={parsed.regexCopies}
            onSelect={(source) =>
              props.onChange(
                JSON.stringify({
                  ...props.config,
                  regex_conflict_source: source,
                })
              )
            }
          />
        )}
        <div className='flex items-center justify-between gap-3'>
          <div className='flex items-center gap-2'>
            <h4 className='text-sm font-semibold'>
              {t('Receive')} · {t('Embedded regex scripts')}
            </h4>
            <Badge variant='secondary'>{parsed.regexScripts.length}</Badge>
          </div>
          <Switch
            checked={parsed.config.enable_embedded_regex === true}
            disabled={
              props.disabled ||
              (unresolved && !parsed.config.enable_embedded_regex)
            }
            aria-label={t('Enable embedded regex scripts')}
            onCheckedChange={(checked) =>
              props.onChange(
                JSON.stringify({
                  ...parsed.config,
                  enable_embedded_regex: checked,
                })
              )
            }
          />
        </div>
        <div className='flex items-center justify-between gap-3'>
          <span className='text-sm'>
            {t('Enable embedded send-side regex')}
          </span>
          <Switch
            checked={parsed.config.enable_send_regex === true}
            disabled={
              props.disabled || (unresolved && !parsed.config.enable_send_regex)
            }
            aria-label={t('Enable embedded send-side regex')}
            onCheckedChange={(checked) =>
              props.onChange(
                JSON.stringify({
                  ...parsed.config,
                  enable_send_regex: checked,
                })
              )
            }
          />
        </div>
        <p className='text-muted-foreground text-xs leading-relaxed'>
          {t(
            'Receive scripts process upstream content before it reaches the client. Only applicable enabled receive scripts buffer streaming responses. Send scripts are off by default and do not buffer responses.'
          )}
        </p>
        <p className='text-muted-foreground text-xs'>
          {t(
            'Scope shows eligible messages, not actual matches. Depth 0 is the last message or the current reply.'
          )}
        </p>
        {owner &&
          parsed.regexScripts.some(
            (script) => scriptCopies(owner, script).length > 0
          ) && <OwnershipNote />}
        <RegexFailurePolicy
          embedded
          value={parsed.config.regex_failure_policy}
          disabled={props.disabled}
          onChange={(policy) => {
            const next = { ...parsed.config }
            if (policy === undefined) delete next.regex_failure_policy
            else next.regex_failure_policy = policy
            props.onChange(JSON.stringify(next))
          }}
        />
        {parsed.regexScripts.some(
          (script) => script.responseSide && script.generatesHtml
        ) && (
          <Alert className='border-amber-500/40 bg-amber-50 text-amber-950 dark:bg-amber-950/30 dark:text-amber-100'>
            <AlertTitle>{t('Some response rules generate HTML')}</AlertTitle>
            <AlertDescription className='text-amber-900 dark:text-amber-200'>
              {t(
                'Enabling these rules can replace the reply with HTML, CSS or JavaScript text in the API content. New API does not render it. Disable the marked rules if your client expects plain text.'
              )}
            </AlertDescription>
          </Alert>
        )}
      </div>
      <div className='divide-y'>
        {parsed.regexScripts.map((script) => (
          <div
            key={script.id || script.name}
            className='flex items-center gap-3 py-3 sm:px-4'
          >
            <div className='flex min-w-0 flex-1 flex-col gap-1 [overflow-wrap:anywhere]'>
              <p className='text-sm font-medium'>{script.name}</p>
              {script.generatesHtml && (
                <Badge
                  variant='outline'
                  className='border-amber-500/40 text-amber-800 dark:text-amber-200'
                >
                  {t('May generate HTML')}
                </Badge>
              )}
              <div className='text-muted-foreground text-xs'>
                {unresolved && parsed.regexConflicts.includes(script.id) ? (
                  t('Different copies of the same regex')
                ) : (
                  <RegexScope rule={script} />
                )}
              </div>
              {!(unresolved && parsed.regexConflicts.includes(script.id)) && (
                <ChannelCopies owner={owner} script={script} />
              )}
              {script.overridden && (
                <div className='flex flex-wrap items-center gap-2 text-xs'>
                  <span>
                    {t('Override')}:{' '}
                    {script.enabled ? t('Enabled') : t('Disabled')}
                  </span>
                  <Button
                    type='button'
                    size='sm'
                    variant='outline'
                    className='h-auto max-w-full whitespace-normal max-sm:min-h-11'
                    disabled={props.disabled || unresolved}
                    aria-label={`${t('Use default')} · ${script.name}`}
                    onClick={() => {
                      const overrides = {
                        ...presetRecord(parsed.config.regex_overrides),
                      }
                      delete overrides[script.id]
                      props.onChange(
                        JSON.stringify({
                          ...parsed.config,
                          regex_overrides: Object.keys(overrides).length
                            ? overrides
                            : undefined,
                        })
                      )
                    }}
                  >
                    {t('Use default')}
                  </Button>
                </div>
              )}
            </div>
            <Switch
              checked={
                !(unresolved && parsed.regexConflicts.includes(script.id)) &&
                script.enabled &&
                (script.responseSide || script.sendSide)
              }
              disabled={
                props.disabled ||
                unresolved ||
                !(
                  (parsed.config.enable_embedded_regex &&
                    script.responseSide) ||
                  (parsed.config.enable_send_regex && script.sendSide)
                ) ||
                !script.id ||
                !(script.responseSide || script.sendSide)
              }
              aria-label={t('Enable regex script {{name}}', {
                name: script.name,
              })}
              onCheckedChange={(checked) =>
                props.onChange(
                  JSON.stringify({
                    ...parsed.config,
                    regex_overrides: {
                      ...((parsed.config.regex_overrides || {}) as Record<
                        string,
                        boolean
                      >),
                      [script.id]: checked,
                    },
                  })
                )
              }
            />
          </div>
        ))}
      </div>
    </section>
  )
}
