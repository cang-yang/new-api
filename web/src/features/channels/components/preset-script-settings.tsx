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
import { useLayoutEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLegend,
  FieldLabel,
  FieldSet,
} from '@/components/ui/field'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { handleServerError } from '@/lib/handle-server-error'

import {
  useChannelImport,
  type PendingImport,
} from '../hooks/use-channel-import'
import {
  applyScriptPreparation,
  blocksBundledMode,
  discoverPresetScripts,
  enabledHelpers,
  firstScriptIssue,
  helperDigest,
  hasSPreset,
  preparePresetScripts,
  scriptPreparationIssueMessage,
  presetRecord as record,
  type PreparedScript,
  type ScriptFileReport,
} from '../lib/preset-script-preparation'
import { ConfigurationExportButton } from './configuration-export-button'
import {
  PresetAdapterOverview,
  PresetCapabilityReportSettings,
} from './preset-capability-report'
import { PresetDefaultOutput } from './preset-default-output'
import { ReplyAdapterSettings } from './reply-adapter-settings'

type Props = {
  scripts?: PreparedScript[]
  onFileReport?: (report?: ScriptFileReport) => void
  onPending?: (operation: PendingImport | undefined) => void
  blockedScriptRef?: React.Ref<HTMLLIElement>
  defaultModel?: string
  previewFields?: Record<string, unknown>
  channelType?: number
  config: Record<string, unknown>
  onChange: (config: Record<string, unknown>) => void
  disabled?: boolean
}

export function PresetScriptSettings(props: Props) {
  const { t } = useTranslation()
  const id = useId()
  const supported = hasSPreset(props.config)
  const enabled = props.config.script_runtime === 'spreset-v1'
  const tavernEnabled = props.config.script_runtime === 'tavern-v1'
  const scripts = props.scripts ?? discoverPresetScripts(props.config)
  const companions = record(props.config.companion_scripts)
  const activeIds = new Set<string>()
  const conflicts = new Set<string>()
  for (const { id, enabled } of scripts) {
    if (!enabled) continue
    if (activeIds.has(id)) conflicts.add(id)
    activeIds.add(id)
  }
  // Duplicate and missing IDs are valid diagnostics. Keep each row visible.
  const occurrences = new Map<string, number>()
  const scriptRows = scripts.map((script) => {
    const identity = JSON.stringify([script.id, script.name, script.enabled])
    const occurrence = occurrences.get(identity) ?? 0
    occurrences.set(identity, occurrence + 1)
    const selected =
      script.enabled &&
      (tavernEnabled || (enabled && Object.hasOwn(companions, script.id)))
    return { script, selected, key: `${identity}:${occurrence}` }
  })
  const helpers = enabledHelpers(props.config)
  const operation = useChannelImport(props.disabled, props.onPending)
  const pinning = operation.pending?.kind === 'check'
  const hasScripts = scripts.some((script) => script.enabled)
  const firstIssue = firstScriptIssue(scripts)
  const incompatible = !!firstIssue && blocksBundledMode(firstIssue)
  const canRunBundled = hasScripts && !incompatible
  const preparing = operation.pending?.kind === 'dependencies'
  const bundleInput = useRef<HTMLInputElement>(null)
  const cancelOperation = operation.cancel
  useLayoutEffect(() => {
    cancelOperation()
  }, [props.config, cancelOperation])
  const [bundleError, setBundleError] = useState(false)
  const selectRuntime = (mode: string) => {
    if (
      props.disabled ||
      (mode === 'spreset-v1' && !supported) ||
      (mode === 'tavern-v1' && !canRunBundled)
    ) {
      return
    }
    operation.cancel()
    const next: Record<string, unknown> = {
      ...props.config,
      script_runtime: mode,
    }
    if (mode !== 'spreset-v1') delete next.companion_scripts
    if (mode && record(props.config.tool_text).enabled === true) {
      next.tool_text = { ...record(props.config.tool_text), enabled: false }
    }
    props.onChange(next)
  }
  const failurePolicy = record(props.config.failure_policy)
  const failurePolicyText = (key: string) =>
    typeof failurePolicy[key] === 'string' ? (failurePolicy[key] as string) : ''
  const updateFailurePolicy = (changes: Record<string, unknown>) => {
    const next = { ...failurePolicy, ...changes }
    for (const [key, value] of Object.entries(changes)) {
      if (value === '' || value === undefined || value === null) {
        delete next[key]
      }
    }
    props.onChange({ ...props.config, failure_policy: next })
  }
  return (
    <section
      className='mx-auto flex w-full max-w-3xl flex-col gap-4'
      aria-label={t('Script compatibility')}
    >
      <PresetAdapterOverview config={props.config} />
      <PresetCapabilityReportSettings
        defaultModel={props.defaultModel}
        previewFields={props.previewFields}
        channelType={props.channelType}
        config={props.config}
        onChange={props.onChange}
        disabled={props.disabled}
      />
      <PresetDefaultOutput
        config={props.config}
        onChange={props.onChange}
        disabled={props.disabled}
      />
      <FieldSet disabled={props.disabled}>
        <FieldLegend id={`${id}-mode`} variant='label'>
          {t('How should this preset be processed?')}
        </FieldLegend>
        <FieldDescription>
          {t(
            'Choose how this preset handles messages and replies. Only run extras from authors you trust.'
          )}
        </FieldDescription>
        {record(props.config.tool_text).enabled === true &&
          (supported || canRunBundled) && (
            <FieldDescription className='text-foreground'>
              {t(
                'Enabling a script mode turns off native tool-text transport.'
              )}
            </FieldDescription>
          )}
        <p role='status' className='text-sm font-medium'>
          {!enabled && !tavernEnabled && t('Current draft: preset extras off')}
          {enabled && t('Current draft: use preset settings (SPreset)')}
          {tavernEnabled &&
            canRunBundled &&
            t('Current draft: run bundled scripts')}
        </p>
        <RadioGroup
          aria-labelledby={`${id}-mode`}
          value={
            typeof props.config.script_runtime === 'string'
              ? props.config.script_runtime
              : ''
          }
          disabled={props.disabled}
          onValueChange={(value) => {
            if (
              value === '' ||
              value === 'spreset-v1' ||
              value === 'tavern-v1'
            ) {
              selectRuntime(value)
            }
          }}
        >
          <FieldLabel htmlFor={`${id}-off`} className='min-w-0'>
            <Field orientation='horizontal'>
              <RadioGroupItem
                id={`${id}-off`}
                value=''
                aria-labelledby={`${id}-off-label`}
                aria-describedby={`${id}-off-hint`}
              />
              <div className='min-w-0'>
                <span id={`${id}-off-label`}>
                  {t('Do not use preset extras')}
                </span>
                <FieldDescription id={`${id}-off-hint`}>
                  {t('The normal preset text still applies.')}
                </FieldDescription>
              </div>
            </Field>
          </FieldLabel>
          {(supported || enabled) && (
            <FieldLabel htmlFor={`${id}-spreset`} className='min-w-0'>
              <Field
                orientation='horizontal'
                data-disabled={props.disabled || !supported}
              >
                <RadioGroupItem
                  id={`${id}-spreset`}
                  value='spreset-v1'
                  disabled={props.disabled || !supported}
                  aria-labelledby={`${id}-spreset-label`}
                  aria-describedby={`${id}-spreset-hint`}
                />
                <div className='min-w-0'>
                  <span id={`${id}-spreset-label`}>
                    {t('Use preset settings (SPreset)')}
                  </span>
                  <FieldDescription id={`${id}-spreset-hint`}>
                    {t(
                      'Use SPreset settings to organize sent messages, attach preset tools and process replies. Choose this when the author requires SPreset.'
                    )}
                  </FieldDescription>
                </div>
              </Field>
            </FieldLabel>
          )}
          {(scripts.length > 0 || tavernEnabled) && (
            <FieldLabel htmlFor={`${id}-tavern`} className='min-w-0'>
              <Field
                orientation='horizontal'
                data-disabled={props.disabled || !canRunBundled}
              >
                <RadioGroupItem
                  id={`${id}-tavern`}
                  value='tavern-v1'
                  disabled={props.disabled || !canRunBundled}
                  aria-labelledby={`${id}-tavern-label`}
                  aria-describedby={`${id}-tavern-hint`}
                />
                <div className='min-w-0'>
                  <span id={`${id}-tavern-label`}>
                    {t('Run bundled scripts')}
                  </span>
                  <FieldDescription id={`${id}-tavern-hint`}>
                    {incompatible
                      ? t(
                          'Some enabled scripts cannot run here. Their files are preserved.'
                        )
                      : t(
                          'Run the scripts below that the author enabled. Choose this when the author asks you to enable Tavern Helper scripts.'
                        )}
                  </FieldDescription>
                </div>
              </Field>
            </FieldLabel>
          )}
        </RadioGroup>
        <ReplyAdapterSettings
          config={props.config}
          onChange={props.onChange}
          disabled={props.disabled}
        />
        <FieldGroup className='rounded-lg border p-4'>
          <FieldLegend variant='label'>{t('Failure handling')}</FieldLegend>
          <FieldDescription>
            {t(
              'Each stage decides on its own. Safe defaults never leak a preset tool or emit a half-converted reply.'
            )}
          </FieldDescription>
          <div className='grid gap-3 sm:grid-cols-2'>
            <Field data-disabled={props.disabled}>
              <FieldLabel htmlFor={`${id}-failure-worldbook`}>
                {t('Worldbook failure')}
              </FieldLabel>
              <Select
                value={failurePolicyText('worldbook') || 'fail'}
                disabled={props.disabled}
                onValueChange={(value) => {
                  if (typeof value === 'string') {
                    updateFailurePolicy({ worldbook: value })
                  }
                }}
              >
                <SelectTrigger
                  id={`${id}-failure-worldbook`}
                  className='w-full'
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent alignItemWithTrigger={false}>
                  <SelectGroup>
                    <SelectItem value='skip'>
                      {t('Skip the worldbook and continue')}
                    </SelectItem>
                    <SelectItem value='fail'>
                      {t('Fail the request')}
                    </SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
            <Field data-disabled={props.disabled}>
              <FieldLabel htmlFor={`${id}-failure-preset`}>
                {t('Preset or script failure')}
              </FieldLabel>
              <Select
                value={failurePolicyText('preset') || 'fail'}
                disabled={props.disabled}
                onValueChange={(value) => {
                  if (typeof value === 'string') {
                    updateFailurePolicy({
                      preset: value,
                      script: value,
                      precompile: value,
                    })
                  }
                }}
              >
                <SelectTrigger id={`${id}-failure-preset`} className='w-full'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent alignItemWithTrigger={false}>
                  <SelectGroup>
                    <SelectItem value='request_passthrough'>
                      {t('Send the original request unchanged')}
                    </SelectItem>
                    <SelectItem value='fail'>
                      {t('Fail the request')}
                    </SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
            <Field data-disabled={props.disabled}>
              <FieldLabel htmlFor={`${id}-failure-output`}>
                {t('Reply script failure')}
              </FieldLabel>
              <Select
                value={failurePolicyText('output_processing') || 'fail'}
                disabled={props.disabled}
                onValueChange={(value) => {
                  if (typeof value === 'string') {
                    updateFailurePolicy({ output_processing: value })
                  }
                }}
              >
                <SelectTrigger id={`${id}-failure-output`} className='w-full'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value='fail'>
                      {t('Fail the request')}
                    </SelectItem>
                    <SelectItem value='preserve'>
                      {t('Keep the previous valid result')}
                    </SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
            <Field data-disabled={props.disabled}>
              <FieldLabel htmlFor={`${id}-failure-regex`}>
                {t('Receive regex failure')}
              </FieldLabel>
              <Select
                value={failurePolicyText('regex') || 'fail'}
                disabled={props.disabled}
                onValueChange={(value) => {
                  if (typeof value === 'string') {
                    updateFailurePolicy({ regex: value })
                  }
                }}
              >
                <SelectTrigger id={`${id}-failure-regex`} className='w-full'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent alignItemWithTrigger={false}>
                  <SelectGroup>
                    <SelectItem value='preserve'>
                      {t('Keep the previous valid result')}
                    </SelectItem>
                    <SelectItem value='fail'>
                      {t('Fail the request')}
                    </SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
          </div>
          <FieldDescription>
            {t(
              'Invalid configuration, tool conflicts and invalid replies always stop the request. A fallback is allowed only when it cannot bypass required reply cleanup.'
            )}
          </FieldDescription>
          <FieldDescription>
            {t(
              'A cross-channel retry is always rejected when the frozen plan would change, and a reply that has already started is never rewritten.'
            )}
          </FieldDescription>
        </FieldGroup>
        {supported && scripts.length > 0 && (
          <p className='text-muted-foreground text-sm'>
            {t(
              'SPreset can run selected inline text helpers before request processing and after reply formatting. Do not select menus or loaders. Reconfirm changed scripts.'
            )}
          </p>
        )}
        {!supported && scripts.length === 0 && !enabled && !tavernEnabled && (
          <p className='text-muted-foreground text-sm'>
            {t(
              'No supported preset extras were found. The normal preset text can still be used.'
            )}
          </p>
        )}
        {((enabled && !supported) || (tavernEnabled && !canRunBundled)) && (
          <Alert>
            <AlertTitle>{t('The selected option is unavailable')}</AlertTitle>
            <AlertDescription>
              {enabled &&
                t('Choose Off or import a preset with SPreset settings.')}
              {tavernEnabled &&
                incompatible &&
                t(
                  'Turn off preset extras or choose a compatible mode before saving.'
                )}
              {tavernEnabled &&
                !hasScripts &&
                t(
                  'No author-enabled scripts are available. Choose Off or import a preset with enabled scripts.'
                )}
            </AlertDescription>
          </Alert>
        )}
        <p className='text-muted-foreground text-sm'>
          {t(
            'Apply these changes, then save the channel for them to take effect.'
          )}
        </p>
      </FieldSet>
      <p className='text-muted-foreground text-sm'>
        {t(
          'Some Tavern functions are unavailable. See advanced details for limits.'
        )}
      </p>
      {scripts.length > 0 && (
        <section
          className='min-w-0 space-y-3 border-t pt-4'
          aria-label={t('Bundled script files')}
        >
          <h5 className='text-sm font-medium'>{t('Bundled script files')}</h5>
          <p className='text-muted-foreground text-sm'>
            {t(
              'Checking and downloading files does not enable scripts or change your choice above.'
            )}
          </p>
          <ul aria-label={t('Preset scripts')} className='min-w-0 space-y-2'>
            {scriptRows.map(({ script, key, selected }) => (
              <li
                key={key}
                ref={script === firstIssue ? props.blockedScriptRef : undefined}
                tabIndex={script === firstIssue ? -1 : undefined}
                className='flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2'
              >
                <span className='min-w-0 text-sm break-words'>
                  {script.name || t('Unnamed script')}
                </span>
                {enabled &&
                  script.enabled &&
                  script.id &&
                  ((!blocksBundledMode(script) && !conflicts.has(script.id)) ||
                    Object.hasOwn(companions, script.id)) && (
                    <FieldLabel>
                      <Switch
                        checked={Object.hasOwn(companions, script.id)}
                        disabled={
                          props.disabled ||
                          pinning ||
                          preparing ||
                          (!Object.hasOwn(companions, script.id) &&
                            (Object.keys(companions).length >= 32 ||
                              !helpers.some(
                                (h) =>
                                  h.id === script.id &&
                                  typeof h.content === 'string' &&
                                  h.content.trim() &&
                                  !/^https?:\/\//i.test(h.content.trim()) &&
                                  !/^\s*import\s*(?:\(|["'{*]|\w)/m.test(
                                    h.content
                                  ) &&
                                  !/\b(?:document|localStorage|sessionStorage)\s*\./.test(
                                    h.content
                                  )
                              )))
                        }
                        onCheckedChange={async (checked) => {
                          const signal = operation.begin(
                            script.name || script.id,
                            'check'
                          )
                          const next = { ...companions }
                          const source = helpers.find(
                            (h) => h.id === script.id
                          )?.content
                          try {
                            if (checked && typeof source === 'string') {
                              next[script.id] = await helperDigest(source)
                            } else delete next[script.id]
                            if (!signal.aborted) {
                              props.onChange({
                                ...props.config,
                                companion_scripts: next,
                              })
                            }
                          } catch (error) {
                            if (!signal.aborted) handleServerError(error)
                          } finally {
                            if (!signal.aborted) operation.finish(signal)
                          }
                        }}
                      />
                      <span>{t('Run with SPreset')}</span>
                      <span className='sr-only'>· {script.name}</span>
                    </FieldLabel>
                  )}
                {script.status === 'failed' &&
                  !blocksBundledMode(script) &&
                  !selected && (
                    <Badge variant='outline'>
                      {t('Not used in this mode')}
                    </Badge>
                  )}
                <Badge
                  variant={
                    blocksBundledMode(script) ||
                    (script.status === 'failed' && selected)
                      ? 'destructive'
                      : 'secondary'
                  }
                >
                  {script.status === 'prepared' && t('Files checked')}
                  {script.status === 'disabled' && t('Disabled by author')}
                  {script.status === 'manual' &&
                    (script.issues.length
                      ? t('Needs review')
                      : t('Not checked'))}
                  {blocksBundledMode(script) &&
                    t('Preserved only · cannot run')}
                  {script.status === 'failed' &&
                    !blocksBundledMode(script) &&
                    t('Check failed')}
                </Badge>
                {script.issues.map((issue) => (
                  <p
                    key={`${issue.code}-${issue.module || ''}`}
                    className='text-muted-foreground w-full text-xs break-words'
                  >
                    {scriptPreparationIssueMessage(issue.code, t)}
                  </p>
                ))}
              </li>
            ))}
          </ul>
          <p className='text-muted-foreground text-sm'>
            {t(
              'Passing the file check does not guarantee every script function works.'
            )}
          </p>
          <Button
            type='button'
            variant='outline'
            disabled={props.disabled || preparing || !hasScripts}
            onClick={async () => {
              const signal = operation.begin('', 'dependencies')
              try {
                const result = await preparePresetScripts(props.config, signal)
                if (signal.aborted) return
                const checked = applyScriptPreparation(props.config, result)
                props.onFileReport?.(checked.report)
                props.onChange(checked.config)
              } catch (error) {
                if (!signal.aborted) {
                  handleServerError(error)
                }
              } finally {
                if (!signal.aborted) operation.finish(signal)
              }
            }}
          >
            {preparing
              ? t('Checking and downloading files…')
              : t('Check and download files')}
          </Button>
        </section>
      )}
      <Collapsible className='min-w-0 space-y-2'>
        <CollapsibleTrigger
          render={
            <Button type='button' variant='ghost' disabled={props.disabled} />
          }
        >
          {t('Advanced details and manual files')}
        </CollapsibleTrigger>
        <CollapsibleContent className='space-y-3'>
          <p className='text-muted-foreground text-sm'>
            {t(
              'Import a JSON object mapping exact module names or URLs to JavaScript source. Imports use these saved snapshots only, never the network.'
            )}
          </p>
          <input
            ref={bundleInput}
            type='file'
            accept='.json,application/json'
            className='hidden'
            aria-label={t('Import module bundle')}
            disabled={props.disabled}
            onChange={async (event) => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (!file) return
              const signal = operation.begin(file.name)
              try {
                if (file.size > 2 * 1024 * 1024) throw new Error('size')
                const contents = await file.text()
                if (signal.aborted) return
                const value: unknown = JSON.parse(contents)
                const entries = Object.entries(record(value))
                if (
                  !value ||
                  typeof value !== 'object' ||
                  Array.isArray(value) ||
                  entries.length > 64
                ) {
                  throw new Error('shape')
                }
                const encoder = new TextEncoder()
                let bytes = 0
                for (const [name, source] of entries) {
                  if (
                    !name ||
                    name.startsWith('preset:') ||
                    typeof source !== 'string'
                  ) {
                    throw new Error('entry')
                  }
                  const length = encoder.encode(source).length
                  if (length > 128 * 1024) throw new Error('source')
                  bytes += length
                }
                if (bytes > 1024 * 1024) throw new Error('total')
                props.onChange({ ...props.config, script_modules: value })
                setBundleError(false)
              } catch {
                if (!signal.aborted) {
                  setBundleError(true)
                }
              } finally {
                if (!signal.aborted) operation.finish(signal)
              }
            }}
          />
          <div className='flex flex-wrap gap-2'>
            <Button
              type='button'
              variant='outline'
              disabled={props.disabled}
              onClick={() => bundleInput.current?.click()}
            >
              {t('Import module bundle')}
            </Button>
            <ConfigurationExportButton
              label={t('Export module bundle')}
              filename='script-modules.json'
              value={props.config.script_modules}
              disabled={
                props.disabled ||
                Object.keys(record(props.config.script_modules)).length === 0
              }
            />
            <Button
              type='button'
              variant='ghost'
              disabled={
                props.disabled ||
                Object.keys(record(props.config.script_modules)).length === 0
              }
              onClick={() => {
                operation.cancel()
                props.onChange({ ...props.config, script_modules: {} })
              }}
            >
              {t('Clear')}
            </Button>
          </div>
          {Object.keys(record(props.config.script_modules)).map((name) => (
            <p
              key={name}
              className='text-muted-foreground font-mono text-xs break-all'
            >
              {name}
            </p>
          ))}
          {bundleError && (
            <p role='alert' className='text-destructive text-sm'>
              {t(
                'Invalid module bundle. Use at most 64 string entries, 128 KiB per module and 1 MiB of total source.'
              )}
            </p>
          )}
          <p className='text-muted-foreground text-sm'>
            {t(
              'Variables and listeners belong to this request only. Supports one text response choice; browser rendering and persistent chat storage are unavailable.'
            )}
          </p>
          <p className='text-muted-foreground text-sm'>
            {t(
              'Await custom events sequentially. Concurrent or nested event dispatch is not supported.'
            )}
          </p>
          {(supported || enabled) && (
            <div className='space-y-3 rounded-lg border p-4 text-sm'>
              <h5 className='font-medium'>
                SPreset · {t('Supported data pipeline')}
              </h5>
              <p className='text-muted-foreground text-sm leading-relaxed'>
                {t(
                  'ChatSquash text merging, active ToolBindings, FinalRequestProcessing, tool-call formatting and final OutputPreprocessing run before existing response regex rules.'
                )}
              </p>
            </div>
          )}
          <p className='text-muted-foreground text-sm leading-relaxed'>
            {t(
              'Each request is isolated. Script time and memory are limited. Streamed replies are buffered; script failures do not trigger another generation.'
            )}
          </p>
          <Alert>
            <AlertTitle>{t('Compatibility boundaries')}</AlertTitle>
            <AlertDescription className='space-y-2'>
              <p>
                {t(
                  'Dependencies are downloaded only during preparation, never during script execution. Browser pages, persistent state and tool execution are unavailable. This is not full Tavern Helper emulation.'
                )}
              </p>
              <p>
                {t(
                  'Only Chat Completions is supported. Unsupported options are reported in errors or the execution trace. Native tool-text transport is disabled when this mode is enabled.'
                )}
              </p>
            </AlertDescription>
          </Alert>
        </CollapsibleContent>
      </Collapsible>
    </section>
  )
}
