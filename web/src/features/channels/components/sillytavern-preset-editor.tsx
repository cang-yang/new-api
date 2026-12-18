import { FileText } from 'lucide-react'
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
import { useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Dialog } from '@/components/dialog'
import { EmptyState } from '@/components/empty-state'
import { StatusBadge } from '@/components/status-badge'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { cn } from '@/lib/utils'

import type { PendingImport } from '../hooks/use-channel-import'
import {
  canRemoveEntry,
  controlGroups,
  linkedControls,
  panelScripts,
  variableChanges,
  variableId,
  variableScopes,
  insertEntry,
  removeEntry,
  toggleEntries,
} from '../lib/preset-controls'
import { runtimeChanges } from '../lib/preset-runtime-upgrade'
import {
  blocksBundledMode,
  discoverPresetScripts,
  firstScriptIssue,
  presetRecord,
  scriptPreparationIssueMessage,
  type ScriptFileReport,
} from '../lib/preset-script-preparation'
import { textControls } from '../lib/preset-text-controls'
import { variableLabel } from '../lib/preset-variable-path'
import { validReplyAdapter } from '../lib/reply-adapter'
import {
  editPresetConfigEntry,
  migratePresetPatches,
  parsePresetEditor,
  reorderPresetEntries,
} from '../lib/sillytavern-editor'
import { parseWorldbook } from '../lib/worldbook'
import { ChannelImportProgress } from './channel-import-progress'
import { PresetControls } from './preset-controls'
import { PresetEntryFields } from './preset-entry-fields'
import { PresetEntryList } from './preset-entry-list'
import {
  PresetImportCheck,
  PresetScriptChoice,
  type PresetCheckStatus,
} from './preset-import-check'
import { PresetParameters } from './preset-parameters'
import { PresetRegexSettings } from './preset-regex-settings'
import { PresetRuntimeChanges } from './preset-runtime-changes'
import { PresetScriptSettings } from './preset-script-settings'
import { SillyTavernMacroEditor } from './sillytavern-macro-editor'
import { WorldbookPreview } from './worldbook-preview'

type Props = {
  editButtonRef?: React.Ref<HTMLButtonElement>
  fileReport?: ScriptFileReport
  onFileReport?: (report?: ScriptFileReport) => void
  checkConfig?: Record<string, unknown>
  checkForSave?: boolean
  checkRef?: React.Ref<HTMLDivElement>
  onCheckStatus?: (status: PresetCheckStatus) => void
  previewFields?: Record<string, unknown>
  savedPreviewFields?: Record<string, unknown>
  defaultModel?: string
  channelType?: number
  worldbookValue?: string
  sendRulesValue?: string
  adaptationScope?: string
  savedValue?: string
  onJumpToSave?: () => void
  value: string
  onChange: (value: string) => void
  disabled?: boolean
}

function PresetChanges({
  savedValue,
  current,
  inEditor,
}: {
  savedValue: string
  current: NonNullable<ReturnType<typeof parsePresetEditor>>
  inEditor?: boolean
}) {
  const { t } = useTranslation()
  const processing = useMemo(() => {
    const saved = parsePresetEditor(savedValue)
    if (
      !saved ||
      saved.config.script_runtime !== current.config.script_runtime
    ) {
      return []
    }
    return runtimeChanges(saved.config, current.config)
  }, [current, savedValue])
  const changes = useMemo(() => {
    const saved = parsePresetEditor(savedValue)
    if (!saved) return []
    const rows: { label: string; kind: string; key: string }[] = []
    const old = new Map(saved.entries.map((e) => [e.identifier, e]))
    for (const item of current.entries) {
      const previous = old.get(item.identifier)
      old.delete(item.identifier)
      let kind = ''
      if (!previous) kind = 'Added'
      else if (previous.enabled !== item.enabled) {
        kind = item.enabled ? 'Enabled' : 'Disabled'
      } else if (
        JSON.stringify(previous) !== JSON.stringify(item) ||
        presetRecord(saved.config.entry_overrides)[item.identifier] !==
          presetRecord(current.config.entry_overrides)[item.identifier]
      ) {
        kind = 'Changed'
      }
      if (kind) rows.push({ label: item.name, kind, key: item.identifier })
    }
    for (const item of old.values()) {
      rows.push({ label: item.name, kind: 'Removed', key: item.identifier })
    }
    const groups = (config: Record<string, unknown>) => {
      const preset = presetRecord(config.preset)
      const ext = presetRecord(preset.extensions)
      return {
        'Preset script': [
          config.script_runtime,
          config.script_modules,
          config.companion_scripts,
          ext.SPreset,
          ext.tavern_helper,
        ],
        'Reply source': [
          config.reply_adapter,
          config.tool_protocol,
          config.tool_text,
          config.default_output,
        ],
        'Regex rules': [
          config.regex_conflict_source,
          config.regex_overrides,
          config.enable_embedded_regex,
          config.enable_send_regex,
          ext.regex_scripts,
        ],
        Order: preset.prompt_order,
        Settings: [
          presetRecord(config.controls).groups,
          presetRecord(config.controls).registry,
          presetRecord(config.controls).menu_metadata,
          preset.temperature,
          preset.top_p,
          preset.seed,
          preset.frequency_penalty,
          preset.presence_penalty,
          config.models,
          config.parameter_policy,
          config.failure_policy,
          config.post_processing,
          config.macro_values,
          config.user,
          config.char,
        ],
      }
    }
    const prior = groups(saved.config)
    const next = groups(current.config)
    const variables = variableChanges(saved.config, current.config, t)
    rows.push(...variables.changes)
    for (const group of Object.keys(prior) as (keyof typeof prior)[]) {
      const serialized = JSON.stringify(
        next[group],
        (_key, value: unknown) => variables.substitutions.get(value) ?? value
      )
      if (JSON.stringify(prior[group]) !== serialized) {
        rows.push({ label: '', kind: group, key: group })
      }
    }
    return rows
  }, [current, savedValue, t])
  if (!changes.length && !processing.length) return null
  return (
    <details open={inEditor} className='min-w-0 rounded-lg border p-3 text-sm'>
      <summary className='cursor-pointer'>
        {inEditor
          ? t('Compared with editor opening')
          : t('Compared with saved preset')}
      </summary>
      <PresetRuntimeChanges changes={processing} />
      <ul className='mt-2 flex max-h-56 flex-col gap-2 overflow-y-auto'>
        {changes.map((row) => (
          <li
            key={`${row.kind}:${row.key}`}
            className='flex flex-wrap items-center gap-2'
          >
            <StatusBadge
              label={t(row.kind)}
              variant={
                [
                  'Enabled',
                  'Removed',
                  'Preset script',
                  'Reply source',
                ].includes(row.kind)
                  ? 'warning'
                  : 'neutral'
              }
              size='sm'
              copyable={false}
            />
            {row.label && <span className='break-all'>{row.label}</span>}
          </li>
        ))}
      </ul>
    </details>
  )
}

export function SillyTavernPresetEditor(props: Props) {
  const { t } = useTranslation()
  const parsed = useMemo(() => parsePresetEditor(props.value), [props.value])
  const scripts = useMemo(
    () =>
      parsed ? discoverPresetScripts(parsed.config, props.fileReport) : [],
    [parsed, props.fileReport]
  )
  const issue = firstScriptIssue(scripts)
  const [draftReport, setDraftReport] = useState<ScriptFileReport>()
  const [open, setOpen] = useState(false)
  const [scriptOperation, setScriptOperation] = useState<PendingImport>()
  const [draft, setDraft] = useState<Record<string, unknown> | null>(null)
  const [baseline, setBaseline] = useState('')
  const [baselineConfig, setBaselineConfig] = useState('')
  const original = useMemo(
    () => parsePresetEditor(baselineConfig)?.config,
    [baselineConfig]
  )
  const saved = useMemo(
    () =>
      props.savedValue
        ? parsePresetEditor(props.savedValue)?.config
        : undefined,
    [props.savedValue]
  )
  const [discard, setDiscard] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [selected, setSelected] = useState('')
  const [search, setSearch] = useState('')
  const [searchBody, setSearchBody] = useState(false)
  const [tab, setTab] = useState('entries')
  const [previewVisited, setPreviewVisited] = useState(false)
  const previewSource = useRef('entries')
  const [controlQuery, setControlQuery] = useState('')
  const controlsPanel = useRef<HTMLDivElement>(null)
  const [pendingNumbers, setPendingNumbers] = useState<Set<string>>(
    () => new Set()
  )
  const invalidNumber = useMemo(() => {
    if (!draft || !pendingNumbers.size) return
    for (const scope of variableScopes(draft)) {
      for (const key of scope.keys) {
        const token = variableId(scope.script, key, scope.path, scope.copy)
        if (typeof scope.data[key] === 'number' && pendingNumbers.has(token)) {
          return { token, key: variableLabel(scope.path, key) }
        }
      }
    }
  }, [draft, pendingNumbers])
  const [undo, setUndo] = useState<{
    config: Record<string, unknown>
    after: Record<string, unknown>
    id: string
  } | null>(null)
  const [focusWriting, setFocusWriting] = useState(false)
  const [mobileEditing, setMobileEditing] = useState(false)
  const [migrationError, setMigrationError] = useState('')
  const dragging = useRef(false)
  const editorHeading = useRef<HTMLHeadingElement>(null)
  const blockedScript = useRef<HTMLLIElement>(null)
  const [scriptChoice, setScriptChoice] = useState<{
    before: string
    after: string
  }>()
  const listPanel = useRef<HTMLDivElement>(null)
  const promptContent = useRef<HTMLTextAreaElement>(null)
  const selectFromList = useCallback((identifier: string, caret?: number) => {
    setSelected(identifier)
    setMobileEditing(true)
    requestAnimationFrame(() => {
      const text = promptContent.current
      if (caret === undefined || !text || text.disabled) {
        editorHeading.current?.focus()
        return
      }
      text.focus()
      text.setSelectionRange(caret, caret)
    })
  }, [])
  const toggleFromList = useCallback(
    (identifiers: string[], enabled: boolean) => {
      setDraft((current) =>
        current ? toggleEntries(current, identifiers, enabled) : current
      )
    },
    []
  )
  const draftParsed = useMemo(
    () => (draft ? parsePresetEditor(draft) : null),
    [draft]
  )
  const draftScripts = useMemo(
    () => (draft ? discoverPresetScripts(draft, draftReport) : []),
    [draft, draftReport]
  )
  const entry = draftParsed?.entries.find(
    (item) => item.identifier === selected
  )
  const groups = useMemo(
    () =>
      draftParsed
        ? controlGroups(draftParsed).map((group) =>
            group.titleKey ? { ...group, name: t(group.titleKey) } : group
          )
        : [],
    [draftParsed, t]
  )
  const links = useMemo(
    () => (draftParsed ? linkedControls(draftParsed, groups) : []),
    [draftParsed, groups]
  )
  const textFields = useMemo(
    () => (draftParsed ? textControls(draftParsed) : []),
    [draftParsed]
  )
  const worldbook = useMemo(
    () => parseWorldbook(props.worldbookValue),
    [props.worldbookValue]
  )
  const selectEntry = (id: string) => {
    setSelected(id)
    setSearch('')
    setMobileEditing(true)
    setTab('entries')
    requestAnimationFrame(() => editorHeading.current?.focus())
  }
  const add = (duplicate: boolean) => {
    if (!draft) return
    const id = `new-api-local-${crypto.randomUUID()}`
    const next = insertEntry(
      draft,
      id,
      duplicate ? `${entry?.name} · ${t('Copy')}` : t('New entry'),
      duplicate ? selected : undefined
    )
    if (next === draft) return
    setDraft(next)
    selectEntry(id)
  }
  const conflict = open && props.value !== baseline
  const locked = props.disabled || conflict
  const legacy = Array.isArray(draft?.patches) && draft.patches.length > 0
  const dirty = useMemo(
    () => !!draft && JSON.stringify(draft) !== baselineConfig,
    [draft, baselineConfig]
  )
  const pending =
    props.savedValue !== undefined && props.savedValue !== props.value
  const sections = [
    { value: 'controls', label: t('Preset controls') },
    { value: 'entries', label: t('Preset entries') },
    { value: 'parameters', label: t('Generation parameters') },
    { value: 'regex', label: t('Embedded regex scripts') },
    { value: 'macros', label: t('Macro values and time') },
    { value: 'scripts', label: t('Script compatibility') },
    { value: 'preview', label: t('Preview') },
  ]
  const moreSections = sections.filter(
    (s) => !['controls', 'entries', 'preview'].includes(s.value)
  )
  const selectedMore = moreSections.find((s) => s.value === tab)
  const changeTab = (value: string) => {
    if (value === 'preview') {
      if (tab !== 'preview') previewSource.current = tab
      setPreviewVisited(true)
    }
    setTab(value)
  }
  if (!parsed && !open) return null
  const close = () => {
    scriptOperation?.cancel()
    if (dirty || invalidNumber) setDiscard(true)
    else setOpen(false)
  }
  const openEditor = (destination?: 'scripts' | 'regex') => {
    if (!parsed) return
    setDraft(parsed.config)
    setDraftReport(props.fileReport)
    setBaseline(props.value)
    setBaselineConfig(JSON.stringify(parsed.config))
    setSelected(parsed.entries[0]?.identifier ?? '')
    setSearch('')
    setSearchBody(false)
    setPreviewVisited(false)
    setControlQuery('')
    setPendingNumbers(new Set())
    setUndo(null)
    const existingGroups = controlGroups(parsed)
    const hasControls =
      existingGroups.length ||
      linkedControls(parsed, existingGroups).length ||
      textControls(parsed).length ||
      panelScripts(parsed.config).length ||
      variableScopes(parsed.config).length
    const initialTab = hasControls ? 'controls' : 'entries'
    setTab(destination ?? initialTab)
    setDeleting(false)
    setFocusWriting(false)
    setMobileEditing(false)
    setMigrationError('')
    setDiscard(false)
    setOpen(true)
  }
  const enabledCount =
    parsed?.entries.filter((item) => item.enabled).length ?? 0
  const preset = parsed?.config.preset as Record<string, unknown> | undefined
  const sourceFileName =
    typeof parsed?.config.source_file_name === 'string'
      ? parsed.config.source_file_name.trim()
      : ''
  const presetName = typeof preset?.name === 'string' ? preset.name.trim() : ''
  const displayName = presetName || sourceFileName || t('Unnamed preset')
  const reviewScripts = () => {
    if (open) changeTab('scripts')
    else openEditor('scripts')
    requestAnimationFrame(() => {
      blockedScript.current?.focus({ preventScroll: true })
      blockedScript.current?.scrollIntoView?.({ block: 'center' })
    })
  }
  const hasBrowserScripts =
    parsed &&
    scripts.some(
      (script) =>
        script.enabled &&
        !Object.hasOwn(
          presetRecord(parsed.config.companion_scripts),
          String(script.id)
        )
    )
  return (
    <>
      <div className='bg-muted/20 flex flex-wrap items-center gap-3 rounded-xl border p-4'>
        <div className='bg-background text-muted-foreground flex size-10 shrink-0 items-center justify-center rounded-lg border'>
          <FileText aria-hidden='true' className='size-5' />
        </div>
        <div className='flex min-w-0 flex-1 flex-col gap-1'>
          <p className='truncate text-sm font-semibold' title={displayName}>
            {displayName}
          </p>
          <div className='text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs'>
            {pending && (
              <StatusBadge
                variant='warning'
                size='sm'
                copyable={false}
                label={t('Unsaved changes')}
              />
            )}
            <span>{t('Preset file imported')}</span>
            <span aria-hidden='true'>·</span>
            <span>
              {t('{{enabled}} of {{total}} entries enabled', {
                enabled: enabledCount,
                total: parsed?.entries.length ?? 0,
              })}
            </span>
            {sourceFileName && presetName && (
              <>
                <span aria-hidden='true'>·</span>
                <span className='max-w-48 truncate' title={sourceFileName}>
                  {sourceFileName}
                </span>
              </>
            )}
          </div>
          {issue &&
          (blocksBundledMode(issue) ||
            parsed?.config.script_runtime === 'tavern-v1') ? (
            <p role='status' className='text-muted-foreground text-xs'>
              {blocksBundledMode(issue)
                ? t(
                    'Some enabled scripts cannot run here. Their files are preserved.'
                  )
                : scriptPreparationIssueMessage(issue.issues[0].code, t)}{' '}
              <Button
                type='button'
                variant='link'
                className='h-auto p-0 text-xs whitespace-normal'
                disabled={props.disabled}
                onClick={reviewScripts}
              >
                {t('Script compatibility')}
              </Button>
            </p>
          ) : (
            hasBrowserScripts &&
            Object.hasOwn(parsed.config, 'script_runtime') &&
            parsed?.config.script_runtime !== 'tavern-v1' && (
              <p className='text-xs text-amber-600 dark:text-amber-400'>
                {t(
                  'Browser scripts are preserved but not executed. Configure native compatibility in the preset editor.'
                )}
              </p>
            )
          )}
        </div>
        <Button
          ref={props.editButtonRef}
          type='button'
          variant='outline'
          className='h-auto max-w-full min-w-0 py-1.5 whitespace-normal max-sm:min-h-11'
          disabled={props.disabled || !parsed}
          onClick={() => openEditor()}
        >
          {t('Edit preset')}
        </Button>
        {pending && props.onJumpToSave && !props.disabled && (
          <Button
            type='button'
            variant='secondary'
            className='sr-only focus:not-sr-only focus:h-auto focus:min-h-11 focus:max-w-full focus:px-3 focus:py-2 focus:whitespace-normal'
            onClick={props.onJumpToSave}
          >
            {t('Jump to channel save button')}
          </Button>
        )}
      </div>
      {parsed && props.savedValue && props.savedValue !== props.value && (
        <PresetChanges current={parsed} savedValue={props.savedValue} />
      )}
      {!!parsed?.regexConflicts.length &&
        parsed.config.regex_conflict_source !== 'tavern' &&
        parsed.config.regex_conflict_source !== 'spreset' && (
          <Alert>
            <AlertTitle>{t('Different copies of the same regex')}</AlertTitle>
            <AlertDescription>
              <Button
                type='button'
                variant='outline'
                className='mt-2 h-auto min-h-11 max-w-full whitespace-normal'
                disabled={props.disabled}
                onClick={() => openEditor('regex')}
              >
                {t('Compare regex sources')}
              </Button>
            </AlertDescription>
          </Alert>
        )}
      {!!parsed?.config.script_runtime && (
        <PresetImportCheck
          key={props.value}
          checkRef={props.checkRef}
          checkConfig={props.checkConfig}
          checkForSave={props.checkForSave}
          onStatus={props.onCheckStatus}
          onOpenReport={() => openEditor('scripts')}
          onUndo={
            scriptChoice?.after === props.value
              ? () => {
                  setScriptChoice(undefined)
                  props.onChange(scriptChoice.before)
                }
              : undefined
          }
          config={parsed.config}
          disabled={props.disabled}
          onChange={props.onChange}
        />
      )}
      {parsed && (
        <PresetScriptChoice
          config={parsed.config}
          scripts={scripts}
          disabled={props.disabled}
          onReview={reviewScripts}
          onSelect={(mode) => {
            const after = JSON.stringify({
              ...parsed.config,
              script_runtime: mode,
            })
            setScriptChoice({ before: props.value, after })
            props.onChange(after)
          }}
        />
      )}
      <Dialog
        open={open}
        onOpenChange={(next, details) => {
          if (!next) {
            if (details.reason === 'escape-key' && dragging.current) {
              details.cancel()
              details.allowPropagation()
              return
            }
            close()
          }
        }}
        title={t('Edit preset')}
        description={displayName}
        onContentKeyDown={(event) => {
          // Let the sortable sensor receive navigation keys normally contained by Base UI.
          if (
            dragging.current &&
            ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(
              event.key
            )
          ) {
            event.preventBaseUIHandler()
          }
        }}
        contentHeight='100%'
        contentClassName='h-dvh max-h-dvh max-w-full gap-0 overflow-clip rounded-none p-0 sm:h-[85dvh] sm:max-h-[calc(100dvh-1rem)] sm:max-w-[min(1160px,calc(100%-2rem))] sm:rounded-xl sm:p-0 [@media(max-height:550px)]:h-dvh [@media(max-height:550px)]:max-h-dvh'
        headerClassName='min-w-0 border-b px-4 py-3 pr-12 sm:px-5 sm:py-4 sm:pr-12 [@media(max-height:550px)]:flex-row [@media(max-height:550px)]:items-center [@media(max-height:550px)]:py-3'
        titleClassName='shrink-0'
        descriptionClassName='min-w-0 truncate'
        bodyViewportClassName='mx-0 min-w-0 overflow-hidden'
        bodyClassName='h-full min-h-0 p-0'
        footerClassName='mx-0 mb-0 flex-row flex-wrap items-center justify-end px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:mx-0 sm:mb-0 sm:p-4 [@media(max-height:550px)]:py-2 [&>button]:h-auto [&>button]:max-w-full [&>button]:py-1.5 [&>button]:whitespace-normal max-md:[&>button]:min-h-11'
        footer={
          <>
            {scriptOperation ? (
              <ChannelImportProgress operation={scriptOperation} />
            ) : (
              <>
                {invalidNumber ? (
                  <Button
                    type='button'
                    variant='link'
                    className='mr-auto h-auto max-w-full min-w-0 justify-start whitespace-normal max-md:min-h-11'
                    onClick={() => {
                      setControlQuery(invalidNumber.key)
                      setTab('controls')
                      requestAnimationFrame(() => {
                        const fields =
                          controlsPanel.current?.querySelectorAll<HTMLInputElement>(
                            'input[data-variable]'
                          ) ?? []
                        const input = [...fields].find(
                          (el) => el.dataset.variable === invalidNumber.token
                        )
                        const section = input?.closest('details')
                        if (section) section.open = true
                        input?.focus()
                      })
                    }}
                  >
                    <span className='truncate'>
                      {t('Please enter a valid number')} · {invalidNumber.key}
                    </span>
                  </Button>
                ) : (
                  <p
                    role='status'
                    className='text-muted-foreground mr-auto basis-full text-xs sm:min-w-32 sm:flex-1'
                  >
                    {(dirty || pending) && (
                      <strong className='text-foreground'>
                        {t('Unsaved changes')} ·{' '}
                      </strong>
                    )}
                    {t('Save the channel to make these changes take effect.')}
                  </p>
                )}
                {undo && draft === undo.after && (
                  <Button
                    type='button'
                    size='sm'
                    variant='outline'
                    disabled={locked}
                    onClick={() => {
                      setDraft(undo.config)
                      selectEntry(undo.id)
                      setUndo(null)
                    }}
                  >
                    {t('Undo')}
                  </Button>
                )}
                <Button type='button' variant='outline' onClick={close}>
                  {t('Cancel')}
                </Button>
              </>
            )}
            <Button
              type='button'
              disabled={
                locked ||
                !!scriptOperation ||
                !!invalidNumber ||
                !draft ||
                !validReplyAdapter(draft)
              }
              onClick={() => {
                if (
                  !draft ||
                  scriptOperation ||
                  invalidNumber ||
                  locked ||
                  props.value !== baseline ||
                  !validReplyAdapter(draft)
                ) {
                  return
                }
                props.onFileReport?.(draftReport)
                if (dirty) props.onChange(JSON.stringify(draft))
                setOpen(false)
              }}
            >
              {t('Apply to channel')}
            </Button>
          </>
        }
      >
        {draft && draftParsed && (
          <div className='flex h-full min-h-0 flex-col'>
            {conflict && (
              <Alert className='shrink-0 rounded-none border-x-0 border-t-0'>
                <AlertTitle>
                  {t('The channel preset changed while this editor was open.')}
                </AlertTitle>
                <AlertDescription>
                  {t(
                    'Your draft is still here. Close and reopen the editor to load the latest preset before applying changes.'
                  )}
                </AlertDescription>
              </Alert>
            )}
            {legacy && (
              <Alert className='shrink-0 rounded-none border-x-0 border-t-0'>
                <AlertTitle>{t('Legacy preset changes')}</AlertTitle>
                <AlertDescription>
                  {t(
                    'Convert saved text patches into editable prompt content before editing entries. Save the channel to persist the conversion.'
                  )}
                  <Button
                    type='button'
                    variant='outline'
                    size='sm'
                    disabled={locked}
                    onClick={() => {
                      const result = migratePresetPatches(JSON.stringify(draft))
                      setMigrationError(result.error || '')
                      if (!result.error) {
                        setDraft(
                          JSON.parse(result.value) as Record<string, unknown>
                        )
                      }
                    }}
                  >
                    {t('Convert to editable entries')}
                  </Button>
                  {migrationError && <p role='status'>{t(migrationError)}</p>}
                </AlertDescription>
              </Alert>
            )}
            <Tabs
              value={tab}
              onValueChange={(value) => changeTab(String(value))}
              className='min-h-0 w-full min-w-0 flex-1 gap-0'
            >
              <nav
                aria-label={t('Preset settings')}
                className='flex min-w-0 shrink-0 flex-wrap items-center gap-1 border-b px-3 py-2 lg:hidden'
              >
                <ToggleGroup
                  className='min-w-[min(100%,10rem)] flex-1'
                  value={selectedMore || tab === 'preview' ? [] : [tab]}
                  onValueChange={(values) => {
                    if (values.length) changeTab(String(values[0]))
                  }}
                  spacing={1}
                >
                  {sections.slice(0, 2).map((section) => (
                    <ToggleGroupItem
                      key={section.value}
                      value={section.value}
                      title={section.label}
                      className='h-auto min-h-11 min-w-0 flex-1 px-1 text-xs decoration-2 underline-offset-4 aria-pressed:underline'
                    >
                      <span className='[overflow-wrap:anywhere] whitespace-normal'>
                        {section.label}
                      </span>
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
                <Button
                  type='button'
                  variant='outline'
                  className='h-auto min-h-11 max-w-full px-3 whitespace-normal'
                  onClick={() =>
                    changeTab(
                      tab === 'preview' ? previewSource.current : 'preview'
                    )
                  }
                >
                  {tab === 'preview' ? t('Back') : t('Preview')}
                </Button>
                <Select
                  items={moreSections}
                  value={selectedMore?.value ?? null}
                  onValueChange={(v) => {
                    if (v) changeTab(v)
                  }}
                >
                  <SelectTrigger
                    aria-label={t('More')}
                    className={cn(
                      'min-h-11 max-w-[34%] min-w-0 px-2 py-1 text-xs data-[size=default]:h-auto',
                      selectedMore &&
                        'underline decoration-2 underline-offset-4'
                    )}
                  >
                    <SelectValue className='min-w-0'>
                      <span className='[overflow-wrap:anywhere] whitespace-normal'>
                        {selectedMore?.label ?? t('More')}
                      </span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {moreSections.map((s) => (
                        <SelectItem
                          key={s.value}
                          value={s.value}
                          className='min-h-11'
                        >
                          {s.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </nav>
              <div className='hidden max-w-full min-w-0 shrink-0 overflow-x-auto border-b px-4 py-2 lg:block'>
                <TabsList
                  variant='line'
                  className='w-max'
                  aria-label={t('Preset settings')}
                >
                  {sections.map((s) => (
                    <TabsTrigger key={s.value} value={s.value}>
                      {s.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </div>
              <TabsContent
                value='controls'
                ref={controlsPanel}
                keepMounted
                className='min-h-0 overflow-y-auto overscroll-contain p-4'
              >
                <PresetControls
                  scriptIssue={firstScriptIssue(draftScripts)}
                  onReviewScripts={reviewScripts}
                  pendingNumbers={pendingNumbers}
                  onEditNumber={(id, invalid) =>
                    setPendingNumbers((current) => {
                      const next = new Set(current)
                      if (invalid) next.add(id)
                      else next.delete(id)
                      return next
                    })
                  }
                  query={controlQuery}
                  onQueryChange={setControlQuery}
                  baseline={original}
                  editor={draftParsed}
                  groups={groups}
                  links={links}
                  texts={textFields}
                  disabled={locked || legacy}
                  onChange={setDraft}
                  onEdit={selectEntry}
                />
              </TabsContent>
              <TabsContent
                value='parameters'
                className='min-h-0 overflow-y-auto p-5'
              >
                <PresetParameters
                  config={draft}
                  disabled={locked}
                  onChange={setDraft}
                />
              </TabsContent>
              <TabsContent
                value='preview'
                keepMounted
                className='min-h-0 overflow-y-auto overscroll-contain p-4'
              >
                {previewVisited && dirty && (
                  <div className='mb-4'>
                    <PresetChanges
                      inEditor
                      current={draftParsed}
                      savedValue={baselineConfig}
                    />
                  </div>
                )}
                {invalidNumber && (
                  <p role='alert'>
                    {t('Please enter a valid number')} · {invalidNumber.key}
                  </p>
                )}
                {previewVisited && worldbook && (
                  <div hidden={!!invalidNumber}>
                    <WorldbookPreview
                      defaultModel={props.defaultModel}
                      selectedEntry={entry}
                      config={worldbook}
                      channelType={props.channelType}
                      presetValue={JSON.stringify({
                        ...draft,
                        ...props.previewFields,
                      })}
                      comparePreset={JSON.stringify({
                        ...original,
                        ...props.previewFields,
                      })}
                      savedPreset={
                        saved &&
                        JSON.stringify({
                          ...saved,
                          ...props.savedPreviewFields,
                        })
                      }
                      sendRulesValue={props.sendRulesValue}
                      adaptationScope={props.adaptationScope}
                      disabled={locked || !!invalidNumber}
                    />
                  </div>
                )}
                {!worldbook && (
                  <Alert variant='destructive'>
                    <AlertTitle>{t('Invalid worldbook')}</AlertTitle>
                  </Alert>
                )}
              </TabsContent>
              <TabsContent
                value='entries'
                keepMounted
                className='min-h-0 overflow-hidden'
              >
                <div className='flex h-full min-h-0'>
                  {!focusWriting && (
                    <div
                      ref={listPanel}
                      className={cn(
                        'w-full shrink-0 border-r md:block md:w-[300px]',
                        mobileEditing && 'hidden'
                      )}
                    >
                      <PresetEntryList
                        hasRadioGroups={groups.some((g) => g.radio)}
                        onAdd={
                          !legacy && draftParsed.entries.length < 500
                            ? () => add(false)
                            : undefined
                        }
                        entries={draftParsed.entries}
                        selected={selected}
                        search={search}
                        searchBody={searchBody}
                        onSearchBody={setSearchBody}
                        onSearch={setSearch}
                        disabled={locked}
                        canRestore={!!draft.entry_overrides}
                        onSelect={selectFromList}
                        onToggle={toggleFromList}
                        onRestore={() => {
                          const next = { ...draft }
                          delete next.entry_overrides
                          setDraft(next)
                        }}
                        onReorder={(identifier, target) =>
                          setDraft(
                            reorderPresetEntries(draft, identifier, target)
                          )
                        }
                        onDragging={(active) => {
                          dragging.current = active
                        }}
                      />
                    </div>
                  )}
                  <section
                    aria-label={t('Entry editor')}
                    className={cn(
                      'min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain p-4 md:block md:p-5',
                      !mobileEditing && !focusWriting && 'hidden'
                    )}
                  >
                    {entry ? (
                      <div className='flex h-full min-h-0 flex-col gap-4'>
                        <div className='flex shrink-0 flex-wrap items-start justify-between gap-2'>
                          <div className='flex min-w-0 basis-full flex-col gap-1 md:flex-1'>
                            <Button
                              type='button'
                              variant='ghost'
                              size='sm'
                              className='mb-1 w-fit md:hidden'
                              onClick={() => {
                                setMobileEditing(false)
                                setFocusWriting(false)
                                requestAnimationFrame(() => {
                                  const list = listPanel.current
                                  const active =
                                    list?.querySelector<HTMLButtonElement>(
                                      'li:not([hidden]) [aria-pressed="true"]'
                                    )
                                  ;(
                                    active ?? list?.querySelector('input')
                                  )?.focus()
                                })
                              }}
                            >
                              {t('Back to entries')}
                            </Button>
                            <h3
                              ref={editorHeading}
                              tabIndex={-1}
                              className='text-sm font-semibold [overflow-wrap:anywhere] break-words outline-none'
                            >
                              {entry.name}
                            </h3>
                            <p className='text-muted-foreground text-xs break-all'>
                              {t('Identifier')}: <code>{entry.identifier}</code>
                            </p>
                            {[
                              ...new Set([
                                ...groups
                                  .filter((g) =>
                                    g.items.some((i) => i.id === selected)
                                  )
                                  .map((g) => g.name),
                                ...textFields
                                  .filter((f) => f.id === selected)
                                  .map((f) => f.label),
                              ]),
                            ].map((name) => (
                              <Button
                                type='button'
                                variant='link'
                                key={name}
                                className='h-auto w-fit max-w-full justify-start p-0 text-start [overflow-wrap:anywhere] whitespace-normal'
                                onClick={() => {
                                  setControlQuery(name)
                                  setTab('controls')
                                }}
                              >
                                {t('Preset controls')} · {name}
                              </Button>
                            ))}
                          </div>
                          {!entry.marker && (
                            <Button
                              type='button'
                              size='sm'
                              variant='outline'
                              onClick={() => changeTab('preview')}
                            >
                              {t('Check entry')}
                            </Button>
                          )}
                          {!entry.marker && (
                            <Button
                              type='button'
                              size='sm'
                              variant='outline'
                              disabled={
                                locked ||
                                legacy ||
                                draftParsed.entries.length >= 500
                              }
                              onClick={() => add(true)}
                            >
                              {t('Copy entry')}
                            </Button>
                          )}
                          {canRemoveEntry(draft, selected) && (
                            <Button
                              type='button'
                              size='sm'
                              variant='ghost'
                              disabled={locked || legacy}
                              onClick={() => setDeleting(true)}
                            >
                              {t('Delete')}
                            </Button>
                          )}
                          {!entry.marker && (
                            <Button
                              type='button'
                              size='sm'
                              variant='ghost'
                              aria-pressed={focusWriting}
                              onClick={() => setFocusWriting(!focusWriting)}
                            >
                              {focusWriting
                                ? t('Show entry list')
                                : t('Focus writing')}
                            </Button>
                          )}
                        </div>
                        <PresetEntryFields
                          entry={entry}
                          contentRef={promptContent}
                          onChange={(changes) =>
                            setDraft(
                              editPresetConfigEntry(
                                draft,
                                entry.identifier,
                                changes
                              )
                            )
                          }
                          disabled={locked || legacy}
                        />
                      </div>
                    ) : (
                      <EmptyState title={t('Select an entry to edit')} />
                    )}
                  </section>
                </div>
              </TabsContent>
              <TabsContent
                value='regex'
                keepMounted
                className='min-h-0 overflow-y-auto overscroll-contain p-5'
              >
                <PresetRegexSettings
                  config={draft}
                  sendRulesValue={props.sendRulesValue}
                  models={props.previewFields?.models}
                  onChange={(value) =>
                    setDraft(JSON.parse(value) as Record<string, unknown>)
                  }
                  disabled={locked}
                />
              </TabsContent>
              <TabsContent
                value='macros'
                keepMounted
                className='min-h-0 overflow-y-auto overscroll-contain p-5'
              >
                <SillyTavernMacroEditor
                  config={draft}
                  onChange={setDraft}
                  disabled={locked}
                />
              </TabsContent>
              <TabsContent
                value='scripts'
                keepMounted
                className='relative min-h-0 overflow-y-auto overscroll-contain p-5'
              >
                <PresetScriptSettings
                  scripts={draftScripts}
                  onFileReport={setDraftReport}
                  onPending={setScriptOperation}
                  blockedScriptRef={blockedScript}
                  defaultModel={props.defaultModel}
                  previewFields={props.previewFields}
                  channelType={props.channelType}
                  config={draft}
                  onChange={setDraft}
                  disabled={locked || !open}
                />
              </TabsContent>
            </Tabs>
          </div>
        )}
        <ConfirmDialog
          open={deleting}
          onOpenChange={setDeleting}
          title={t('Delete entry?')}
          desc={entry?.name ?? ''}
          confirmText={t('Delete')}
          destructive
          disabled={locked || legacy}
          handleConfirm={() => {
            if (!draft || locked || legacy) return
            const next = removeEntry(draft, selected)
            setUndo({ config: draft, id: selected, after: next })
            setDraft(next)
            setDeleting(false)
            selectEntry(parsePresetEditor(next)?.entries[0]?.identifier ?? '')
            setMobileEditing(false)
          }}
        />
        <ConfirmDialog
          open={discard}
          onOpenChange={setDiscard}
          title={t('Discard preset changes?')}
          desc={t(
            'Your changes in this editor have not been applied to the channel.'
          )}
          cancelBtnText={t('Keep editing')}
          confirmText={t('Discard changes')}
          destructive
          handleConfirm={() => {
            setDiscard(false)
            setOpen(false)
          }}
        />
      </Dialog>
    </>
  )
}
