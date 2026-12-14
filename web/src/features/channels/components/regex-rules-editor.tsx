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
import { FileUp } from 'lucide-react'
import { useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { EmptyState } from '@/components/empty-state'
import { JsonCodeEditor } from '@/components/json-code-editor'
import {
  Accordion,
  AccordionItem,
  AccordionTrigger,
  AccordionContent,
} from '@/components/ui/accordion'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Field, FieldLabel, FieldDescription } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'

import {
  useChannelImport,
  type PendingImport,
} from '../hooks/use-channel-import'
import {
  channelFormSchema,
  normalizeResponseTextFilter,
} from '../lib/channel-form'
import { channelOwnership } from '../lib/regex-ownership'
import {
  editableRegexRulesSchema,
  importRegexScripts,
  mergeImportedRegexRules,
  materializeRegexRuleSwitches,
  regexReplacementGeneratesHtml,
  type RegexRule,
  type RegexRulesConfig,
} from '../lib/regex-rules'
import { ChannelImportProgress } from './channel-import-progress'
import { ConfigurationExportButton } from './configuration-export-button'
import { RegexFailurePolicy } from './regex-failure-policy'
import { PresetLink, type ChannelLinks } from './regex-ownership'
import { RegexRuleFields } from './regex-rule-fields'

type RegexRulesEditorProps = {
  presetValue?: string
  presetModels?: string
  onPending?: (operation: PendingImport | undefined) => void
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  scopeKey?: string | number
  compact?: boolean
}

export function RegexRulesEditor(props: RegexRulesEditorProps) {
  return <ScopedRegexRulesEditor key={props.scopeKey} {...props} />
}

function ScopedRegexRulesEditor(props: RegexRulesEditorProps) {
  const { t } = useTranslation()
  const id = useId()
  const [warning, setWarning] = useState('')
  const operation = useChannelImport(props.disabled, props.onPending)
  const [replacement, setReplacement] = useState<{
    value: Record<string, unknown>
    baseline: string
  } | null>(null)
  const importInput = useRef<HTMLInputElement>(null)
  const latestValue = useRef(props.value)
  latestValue.current = props.value
  const disabled = props.disabled || !!operation.pending
  let parsed: Record<string, unknown> | null = null
  try {
    const value = JSON.parse(props.value)
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      parsed = value
    }
  } catch {
    /* Advanced JSON remains editable. */
  }
  const result = editableRegexRulesSchema.safeParse(parsed)
  const links = useMemo(
    () => channelOwnership(props.value, props.presetValue, props.presetModels),
    [props.value, props.presetValue, props.presetModels]
  )
  let config: RegexRulesConfig | null = null
  if (!props.value.trim()) {
    config = {
      mode: 'rules',
      enable_send: true,
      failure_policy: 'error',
      rules: [],
    }
  } else if (result.success) {
    config = materializeRegexRuleSwitches(result.data)
  }
  const save = (next: RegexRulesConfig) =>
    props.onChange(JSON.stringify(next, null, 2))
  const executionSettings = (
    <div className='flex min-w-0 flex-col gap-4'>
      {(config || parsed) && (
        <RegexFailurePolicy
          value={(config || parsed)?.failure_policy}
          disabled={disabled}
          onChange={(policy) => {
            const next = { ...(config || parsed) }
            if (policy === undefined) delete next.failure_policy
            else next.failure_policy = policy
            props.onChange(JSON.stringify(next, null, 2))
          }}
        />
      )}
      {config && (
        <>
          <Field>
            <FieldLabel htmlFor={`${id}-json-fields`}>
              {t('Text fields inside JSON replies (optional)')}
            </FieldLabel>
            <Input
              id={`${id}-json-fields`}
              disabled={disabled}
              value={(config.json_text_pointers ?? []).join(', ')}
              placeholder='/message, /details/summary'
              onChange={(event) =>
                save({
                  ...config,
                  json_text_pointers: event.target.value
                    .split(',')
                    .map((item) => item.trim())
                    .filter(Boolean),
                })
              }
            />
            <FieldDescription>
              {t(
                'JSON replies normally bypass text processing. List existing string fields to apply receive rules only; output scripts do not run on these fields. Schema requests cannot use this option.'
              )}
            </FieldDescription>
          </Field>
          <p className='text-muted-foreground text-xs'>
            {t(
              'Rules run from top to bottom. Send rules change outgoing message text and do not buffer responses.'
            )}{' '}
            {t(
              'Channel rules run first, followed by embedded preset rules. Send rules process incoming messages before preset assembly.'
            )}
          </p>
          <Field>
            <FieldLabel htmlFor={`${id}-models`}>
              {t('Models (comma-separated, empty for all)')}
            </FieldLabel>
            <Input
              id={`${id}-models`}
              disabled={disabled}
              value={(config.models || []).join(',')}
              placeholder={t('Comma-separated model names')}
              onChange={(e) =>
                save({
                  ...config,
                  models:
                    e.target.value === '' ? [] : e.target.value.split(','),
                })
              }
              onBlur={(e) =>
                save({
                  ...config,
                  models: e.target.value
                    .split(',')
                    .map((model) => model.trim())
                    .filter(Boolean),
                })
              }
            />
          </Field>
        </>
      )}
    </div>
  )
  return (
    <section
      aria-label={t('Regex rules')}
      className='flex max-w-full min-w-0 flex-col gap-4'
    >
      <ConfigurationExportButton
        label={t('Export regex configuration')}
        filename='regex-rules.json'
        value={config ?? parsed}
        disabled={disabled || !props.value.trim()}
      />
      <ConfirmDialog
        open={replacement !== null}
        onOpenChange={(open) => {
          if (!open) setReplacement(null)
        }}
        title={t('Replace regex configuration?')}
        desc={t(
          'This replaces the rules and their settings in this editor. Save the channel to take effect.'
        )}
        disabled={disabled}
        handleConfirm={() => {
          if (!replacement || disabled) return
          if (props.value !== replacement.baseline) {
            setWarning(
              t(
                'Configuration changed while importing. Import again to keep the latest edits.'
              )
            )
          } else {
            props.onChange(JSON.stringify(replacement.value, null, 2))
            setWarning('')
          }
          setReplacement(null)
        }}
      />
      {props.compact ? (
        <Accordion className='min-w-0'>
          <AccordionItem value='settings'>
            <AccordionTrigger>{t('Execution settings')}</AccordionTrigger>
            <AccordionContent>{executionSettings}</AccordionContent>
          </AccordionItem>
        </Accordion>
      ) : (
        executionSettings
      )}
      {config ? (
        <>
          {config.rules.some(
            (rule) => rule.stage === 'receive' && !rule.disabled
          ) && (
            <Alert>
              <AlertDescription>
                {t('Applicable receive rules buffer streaming responses.')}
              </AlertDescription>
            </Alert>
          )}
          {config.rules.some(
            (rule) =>
              rule.stage === 'receive' &&
              !rule.disabled &&
              regexReplacementGeneratesHtml(rule.replacement)
          ) && (
            <Alert className='border-amber-500/40 bg-amber-50 text-amber-950 dark:bg-amber-950/30 dark:text-amber-100'>
              <AlertDescription>
                {t(
                  'Some response rules generate HTML. The API returns that HTML as text; it does not render it. Review these rules if your client expects plain text.'
                )}
              </AlertDescription>
            </Alert>
          )}
          {config.rules.length === 0 && (
            <EmptyState title={t('No regex rules')} className='min-h-24' />
          )}
          <RegexRuleList
            links={links}
            rules={config.rules}
            onChange={(rules) => save({ ...config, rules })}
            compact={props.compact}
            disabled={disabled}
          />
          <Field>
            <FieldLabel htmlFor={`${id}-import`} className='sr-only'>
              {t('Import SillyTavern regex JSON')}
            </FieldLabel>
            <input
              id={`${id}-import`}
              ref={importInput}
              hidden
              type='file'
              accept='.json,application/json'
              disabled={disabled}
              onChange={async (e) => {
                const file = e.target.files?.[0]
                e.target.value = ''
                if (!file || disabled) return
                setWarning('')
                if (file.size > 6 * 1024 * 1024) {
                  setWarning(t('Regex import must be 6 MiB or smaller.'))
                  return
                }
                const startingValue = props.value
                const signal = operation.begin(file.name)
                try {
                  const contents = await file.text()
                  if (signal.aborted) return
                  const data: unknown = JSON.parse(contents)
                  if (latestValue.current !== startingValue) {
                    setWarning(
                      t(
                        'Configuration changed while importing. Import again to keep the latest edits.'
                      )
                    )
                    return
                  }
                  if (data && typeof data === 'object' && 'rules' in data) {
                    const restored = editableRegexRulesSchema.safeParse(data)
                    if (!restored.success) throw new Error('Invalid rules')
                    setReplacement({
                      value: restored.data,
                      baseline: startingValue,
                    })
                    return
                  }
                  if (
                    data &&
                    typeof data === 'object' &&
                    'mode' in data &&
                    (data.mode === 'regex_extract' ||
                      data.mode === 'tag_extract')
                  ) {
                    const restored = JSON.stringify(data)
                    if (
                      !channelFormSchema.shape.response_text_filter.safeParse(
                        restored
                      ).success
                    ) {
                      throw new Error('Invalid filter')
                    }
                    setReplacement({
                      value: data as Record<string, unknown>,
                      baseline: startingValue,
                    })
                    return
                  }
                  const imported = importRegexScripts(data)
                  const next = {
                    ...config,
                    rules: mergeImportedRegexRules(
                      config.rules,
                      imported.rules
                    ),
                    imported_scripts: [
                      ...(Array.isArray(config.imported_scripts)
                        ? config.imported_scripts
                        : []),
                      ...imported.originals,
                    ],
                  }
                  if (!editableRegexRulesSchema.safeParse(next).success) {
                    setWarning(
                      t('Regex import exceeds rule count or text size limits.')
                    )
                    return
                  }
                  save(next)
                  setWarning(
                    imported.warnings.length
                      ? t(
                          'Unsupported placements, macros or trim strings were retained but disabled: {{names}}',
                          { names: imported.warnings.join(', ') }
                        )
                      : ''
                  )
                } catch {
                  if (!signal.aborted) {
                    setWarning(t('Invalid SillyTavern regex script'))
                  }
                } finally {
                  if (!signal.aborted) operation.finish(signal)
                }
              }}
            />
            <Button
              type='button'
              variant='outline'
              disabled={disabled}
              className='w-fit max-w-full whitespace-normal'
              onClick={() => importInput.current?.click()}
            >
              <FileUp aria-hidden='true' className='size-4' />
              {t('Import SillyTavern regex JSON')}
            </Button>
          </Field>
          {operation.pending && !props.onPending && (
            <ChannelImportProgress operation={operation.pending} />
          )}
          {warning && (
            <Alert variant='destructive'>
              <AlertDescription>{warning}</AlertDescription>
            </Alert>
          )}
        </>
      ) : (
        <Alert>
          <AlertDescription>
            {t(
              'Legacy or advanced configuration is preserved. Convert explicitly to edit ordered rules.'
            )}
          </AlertDescription>
        </Alert>
      )}
      {!config &&
        (parsed?.mode === 'regex_extract' ||
          parsed?.mode === 'tag_extract') && (
          <Button
            type='button'
            disabled={disabled}
            variant='outline'
            onClick={() => {
              const legacy = normalizeResponseTextFilter(parsed) as Record<
                string,
                unknown
              >
              save({
                mode: 'rules',
                enable_send: true,
                ...(legacy.failure_policy === 'error' ||
                legacy.failure_policy === 'passthrough'
                  ? { failure_policy: legacy.failure_policy }
                  : {}),
                ...(Array.isArray(legacy.models)
                  ? { models: legacy.models as string[] }
                  : {}),
                rules: [
                  {
                    id: crypto.randomUUID(),
                    stage: 'receive',
                    action: 'extract',
                    pattern: String(legacy.pattern || ''),
                    replacement: '$1',
                    missing_match:
                      legacy.missing_match === 'empty'
                        ? 'empty'
                        : 'passthrough',
                    trim_capture: legacy.trim_capture === true,
                  },
                ],
              })
            }}
          >
            {t('Convert legacy filter to rules')}
          </Button>
        )}
      <Accordion
        className='max-w-full min-w-0'
        key={config ? 'rules' : 'advanced'}
        defaultValue={config ? [] : ['advanced']}
      >
        <AccordionItem
          value='advanced'
          className='max-w-full min-w-0 overflow-hidden'
        >
          <AccordionTrigger>{t('Advanced regex JSON')}</AccordionTrigger>
          <AccordionContent className='max-w-full min-w-0'>
            <p className='text-muted-foreground text-xs'>
              {t(
                'Imported script originals are retained as reference only. Only enabled rules and enabled embedded preset scripts are executed.'
              )}
            </p>
            <JsonCodeEditor
              value={props.value}
              onChange={props.onChange}
              disabled={disabled}
              ariaLabel={t('Response Text Filter')}
              data-regex-json
              className='mt-3 max-w-full min-w-0 overflow-hidden [&>div:first-child]:h-auto [&>div:first-child]:min-h-8 [&>div:first-child]:flex-wrap [&>div:first-child]:gap-2 [&>div:first-child]:py-1'
            />
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </section>
  )
}

export function RegexRuleList(props: {
  links?: ChannelLinks
  rules: RegexRule[]
  onChange: (rules: RegexRule[]) => void
  disabled?: boolean
  compact?: boolean
  review?: boolean
}) {
  const { t } = useTranslation()
  const disabled = props.disabled
  const [expandedRules, setExpandedRules] = useState<string[]>([])
  const update = (index: number, rule: RegexRule) =>
    props.onChange(props.rules.map((r, i) => (i === index ? rule : r)))
  return (
    <>
      {' '}
      {props.rules.map((rule, index) => (
        <section
          key={rule.id}
          className='flex max-w-full min-w-0 flex-col gap-3 rounded-xl border p-4'
          aria-label={t('Regex rule {{number}}', { number: index + 1 })}
        >
          <div className='flex flex-wrap items-center gap-2'>
            <span className='mr-auto min-w-0 text-sm font-semibold break-all'>
              {index + 1}. {rule.name || t('Regex rule')}
            </span>
            {rule.source_script_id && (
              <Badge variant='outline' title={rule.source_script_id}>
                {t('Imported script')}
              </Badge>
            )}
            {props.compact && !props.review && (
              <Badge variant='secondary'>
                {rule.stage === 'receive' ? t('Receive') : t('Send')}
              </Badge>
            )}
            <Switch
              aria-label={t('Enable rule')}
              checked={!rule.disabled}
              disabled={disabled}
              onCheckedChange={(checked) =>
                update(index, { ...rule, disabled: !checked })
              }
            />
            {([-1, 1] as const).map((offset) => (
              <Button
                key={offset}
                type='button'
                variant='outline'
                size='sm'
                disabled={
                  disabled ||
                  index + offset < 0 ||
                  index + offset >= props.rules.length
                }
                onClick={() => {
                  const rules = [...props.rules]
                  ;[rules[index], rules[index + offset]] = [
                    rules[index + offset],
                    rules[index],
                  ]
                  props.onChange(rules)
                }}
              >
                {offset === -1 ? t('Move rule up') : t('Move rule down')}
              </Button>
            ))}
            <Button
              type='button'
              variant='ghost'
              size='sm'
              disabled={disabled}
              onClick={() =>
                props.onChange(props.rules.filter((_, i) => i !== index))
              }
            >
              {t('Remove rule')}
            </Button>
          </div>
          {!props.review && <PresetLink rule={rule} links={props.links} />}
          {props.compact ? (
            <Accordion
              value={expandedRules.includes(rule.id) ? ['edit'] : []}
              onValueChange={(value) =>
                setExpandedRules((current) =>
                  value.length
                    ? [...current.filter((id) => id !== rule.id), rule.id]
                    : current.filter((id) => id !== rule.id)
                )
              }
            >
              <AccordionItem value='edit'>
                <AccordionTrigger>
                  {t('Edit rule {{number}}', { number: index + 1 })}
                </AccordionTrigger>
                <AccordionContent>
                  <RegexRuleFields
                    review={props.review}
                    rule={rule}
                    disabled={disabled}
                    onChange={(next) => update(index, next)}
                  />
                </AccordionContent>
              </AccordionItem>
            </Accordion>
          ) : (
            <RegexRuleFields
              review={props.review}
              rule={rule}
              disabled={disabled}
              onChange={(next) => update(index, next)}
            />
          )}
        </section>
      ))}
      <Button
        type='button'
        variant='outline'
        disabled={disabled || (props.review && props.rules.length >= 16)}
        onClick={() => {
          const ruleId = crypto.randomUUID()
          setExpandedRules((current) => [...current, ruleId])
          props.onChange([
            ...props.rules,
            {
              id: ruleId,
              stage: 'receive',
              action: 'replace',
              pattern: '',
              replacement: '',
            },
          ])
        }}
      >
        {t('Add regex rule')}
      </Button>
    </>
  )
}
