import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { EmptyState } from '@/components/empty-state'
import { MultiSelect } from '@/components/multi-select'
import { Alert, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Field,
  FieldDescription,
  FieldTitle,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group'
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
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { cn } from '@/lib/utils'

import {
  panelScripts,
  presetControls,
  restoreGroupOverrides,
  runtimeResults,
  setControls,
  toggleEntries,
  type ControlGroup,
  type Editor,
  type EditNumber,
  type PendingNumbers,
  type LinkedControl,
} from '../lib/preset-controls'
import {
  enabledHelpers,
  presetRecord,
  blocksBundledMode,
  scriptPreparationIssueMessage,
  type PreparedScript,
} from '../lib/preset-script-preparation'
import type { TextControl } from '../lib/preset-text-controls'
import { PresetChoiceControls } from './preset-choice-controls'
import { PresetLinkedControls } from './preset-linked-controls'
import { PresetRuntimeControls } from './preset-runtime-controls'
import { PresetScriptPanel } from './preset-script-panel'
import { PresetTextControls } from './preset-text-controls'

type Props = {
  scriptIssue?: PreparedScript
  onReviewScripts: () => void
  pendingNumbers: PendingNumbers
  onEditNumber: EditNumber
  query: string
  onQueryChange: (query: string) => void
  baseline?: Editor['config']
  editor: Editor
  groups: ControlGroup[]
  links: LinkedControl[]
  texts: TextControl[]
  disabled?: boolean
  onChange: (next: Editor['config']) => void
  onEdit: (id: string) => void
}

export function PresetControls(props: Props) {
  const { t } = useTranslation()
  const query = props.query
  const before = presetRecord(props.baseline?.entry_overrides)
  const now = presetRecord(props.editor.config.entry_overrides)
  const [name, setName] = useState('')
  const [ids, setIds] = useState<string[]>([])
  const [radio, setRadio] = useState(false)
  const [section, setSection] = useState('quick')
  const [category, setCategory] = useState('')
  const base = useId()
  const search = useRef<HTMLInputElement>(null)
  const firstScope = useRef<HTMLDetailsElement>(null)
  const config = props.editor.config
  const [panel, setPanel] = useState<{ name: string; source: string } | null>(
    null
  )
  const scripts = panelScripts(config)
  const panelCopies = new Map<string, number>()
  const custom = presetControls(config).groups
  const saved = Array.isArray(custom) ? custom : []
  const taken = new Set(
    props.groups
      .filter((g) => !g.fromPanel)
      .flatMap((g) => g.items.map((i) => i.id))
  )
  const options = props.editor.entries
    .filter((e) => !e.marker && !taken.has(e.identifier))
    .map((e) => ({ value: e.identifier, label: e.name }))
  const selected = ids.filter((id) => options.some((o) => o.value === id))
  const term = query.trim().toLowerCase()
  const sections = [
    { value: 'quick', label: t('Quick options') },
    { value: 'choices', label: t('Preset choices') },
  ]
  if (props.texts.length) {
    sections.push({ value: 'text', label: t('Editable text') })
  }
  const categories = [
    ...new Set(props.groups.flatMap((g) => (g.category ? [g.category] : []))),
  ]
  const selectedCategory = categories.includes(category)
    ? category
    : categories[0]
  const categoryItems = categories.map((label) => ({ value: label, label }))
  const segmented = props.groups.some(
    (group) => group.selector && !group.category
  )
  const current =
    segmented && sections.some((s) => s.value === section) ? section : 'quick'
  // A direct jump from an entry must find its control even across sections.
  const all = !!term || !segmented
  const quick = all || current === 'quick'
  const runtime = quick ? runtimeResults(config, term, t) : null
  const buttons = quick
    ? enabledHelpers(config).flatMap((script) => {
        const button = presetRecord(script.button)
        if (!button.enabled || !Array.isArray(button.buttons)) return []
        return button.buttons
          .filter(
            (b) =>
              b?.visible &&
              typeof b.name === 'string' &&
              b.name.toLowerCase().includes(term)
          )
          .map((b) => String(b.name))
      })
    : []
  const visible = props.groups.flatMap((group) => {
    if (group.category) {
      if (!term && group.category !== selectedCategory) return []
    } else if (!all && (group.selector ? current !== 'choices' : !quick)) {
      return []
    }
    if (group.name.toLowerCase().includes(term)) return [group]
    const matches = group.items.filter(
      (item) =>
        item.label.toLowerCase().includes(term) ||
        item.entryName?.toLowerCase().includes(term)
    )
    if (!matches.length) return []
    // A radio choice changes its siblings. Keep all alternatives visible;
    // for independent switches, undo must never affect filtered-out rows.
    return group.radio ? [group] : [{ ...group, items: matches }]
  })
  const actions = props.links.filter(
    (a) =>
      quick &&
      [a.name, a.label, ...a.targets.map((item) => item.name)].some((name) =>
        name.toLowerCase().includes(term)
      )
  )
  const texts = props.texts.filter(
    (f) =>
      (all || current === 'text') &&
      [f.label, f.title, f.variable, f.entryName].some((s) =>
        s.toLowerCase().includes(term)
      )
  )
  const notices = [
    ...new Set(
      props.groups.flatMap((g) =>
        g.notice && g.category && (term || g.category === selectedCategory)
          ? [g.notice]
          : []
      )
    ),
  ]
  const warnings = [
    {
      label: t('No matching entry in the active order'),
      names: notices.flatMap((n) => n.missing),
    },
    {
      label: t('Duplicate entry names · no automatic selection'),
      names: notices.flatMap((n) => n.ambiguous),
    },
    {
      label: t('Managed by the original panel · not switched here'),
      names: notices.flatMap((n) => n.managed),
    },
  ]
    .map((row) => ({
      ...row,
      names: row.names.filter((n) => !term || n.toLowerCase().includes(term)),
    }))
    .filter((row) => row.names.length)
  const browsing = categories.length > 0 && !term
  const choices = visible.filter((group) => group.selector)
  const switches = visible.filter(
    (group) => !group.selector && (!group.category || group.items.length)
  )
  const paired =
    browsing &&
    choices.length > 0 &&
    switches.length > 0 &&
    visible.every((group) => group.category)
  const navigation = (
    <div
      className={cn(
        'flex min-w-0 flex-col gap-3',
        categories.length > 0 && 'md:grid md:grid-cols-2 md:items-center'
      )}
    >
      <div className='flex min-w-0 items-center gap-2'>
        <InputGroup
          className={cn(
            'min-w-0 flex-1 max-sm:[&_[data-slot=input-group-addon]]:py-0',
            categories.length ? 'h-11' : 'min-h-11 sm:min-h-0 sm:max-w-sm'
          )}
        >
          <InputGroupInput
            ref={search}
            type='search'
            className='h-full min-w-0 [&::-webkit-search-cancel-button]:hidden'
            aria-label={t('Search')}
            placeholder={
              segmented || categories.length
                ? t('Search all settings')
                : t('Search')
            }
            value={query}
            onChange={(e) => props.onQueryChange(e.target.value)}
          />
          {query && (
            <InputGroupAddon align='inline-end'>
              <InputGroupButton
                size='icon-sm'
                className='max-sm:size-11'
                aria-label={t('Clear search')}
                onClick={() => {
                  props.onQueryChange('')
                  search.current?.focus()
                }}
              >
                <span aria-hidden='true'>×</span>
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </InputGroup>
        {browsing && !!runtime?.scopes.length && (
          <Button
            type='button'
            variant='outline'
            className='h-auto min-h-11 max-w-1/2 whitespace-normal'
            aria-controls={`${base}-variables`}
            onClick={() => {
              const target = firstScope.current
              if (!target) return
              target.open = true
              target.querySelector('summary')?.focus({ preventScroll: true })
              target.scrollIntoView?.({ block: 'start' })
            }}
          >
            {t('Variables')}
          </Button>
        )}
      </div>
      {categories.length > 0 && (
        <Field
          orientation='horizontal'
          className='grid min-w-0 grid-cols-[fit-content(40%)_minmax(0,1fr)] gap-2'
        >
          <FieldLabel
            className='min-w-0 [overflow-wrap:anywhere] whitespace-normal'
            htmlFor={`${base}-category`}
          >
            {t('Category')}
          </FieldLabel>
          <Select
            items={categoryItems}
            value={term ? null : selectedCategory}
            onValueChange={(value) => {
              if (typeof value !== 'string') return
              setCategory(value)
              props.onQueryChange('')
            }}
          >
            <SelectTrigger
              id={`${base}-category`}
              className='min-h-11 w-full min-w-0'
            >
              <SelectValue
                placeholder={t('All categories')}
                className='min-w-0 truncate'
              />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {categoryItems.map((item) => (
                  <SelectItem
                    key={item.value}
                    value={item.value}
                    className='max-sm:min-h-11'
                  >
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
      )}
      {segmented && (
        <ToggleGroup
          aria-label={t('Preset controls')}
          variant='outline'
          className='col-span-full max-w-full flex-wrap'
          spacing={1}
          value={term ? [] : [current]}
          onValueChange={(values) => {
            if (typeof values[0] !== 'string') return
            props.onQueryChange('')
            setSection(values[0])
          }}
        >
          {sections.map((item) => (
            <ToggleGroupItem
              key={item.value}
              value={item.value}
              className='h-auto min-h-11 max-w-full px-2 py-1 text-xs [overflow-wrap:anywhere] whitespace-normal decoration-2 underline-offset-4 aria-pressed:underline'
            >
              {item.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      )}
    </div>
  )
  const addGroup = (
    <details className='rounded-xl border px-3 text-sm'>
      <summary className='min-h-11 cursor-pointer py-3 font-medium'>
        {t('Add group')}
      </summary>
      <FieldGroup className='gap-3 pb-3'>
        <Field>
          <FieldLabel htmlFor={base}>{t('Group name')}</FieldLabel>
          <Input
            id={base}
            value={name}
            maxLength={80}
            disabled={props.disabled}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${base}-items`}>
            {t('Ungrouped entries')}
          </FieldLabel>
          <MultiSelect
            id={`${base}-items`}
            options={options}
            selected={selected}
            onChange={setIds}
            preserveSelectionOnEscape
            disabled={props.disabled}
          />
        </Field>
        <Field orientation='horizontal'>
          <Switch
            id={`${base}-radio`}
            checked={radio}
            onCheckedChange={setRadio}
            disabled={props.disabled}
          />
          <FieldLabel htmlFor={`${base}-radio`}>
            {t('Only one selection per group')}
          </FieldLabel>
        </Field>
        <Button
          type='button'
          className='self-start'
          disabled={
            props.disabled ||
            !name.trim() ||
            selected.length < (radio ? 2 : 1) ||
            saved.length >= 500 ||
            props.groups.some((g) => g.name === name.trim())
          }
          onClick={() => {
            props.onChange(
              setControls(config, {
                groups: [...saved, { name: name.trim(), radio, ids: selected }],
              })
            )
            setIds([])
            setName('')
            props.onQueryChange('')
          }}
        >
          {t('Add group')}
        </Button>
      </FieldGroup>
    </details>
  )
  const runtimeControls = runtime && (
    <PresetRuntimeControls
      firstScope={firstScope}
      scopeId={`${base}-variables`}
      pendingNumbers={props.pendingNumbers}
      onEditNumber={props.onEditNumber}
      baseline={props.baseline}
      results={runtime}
      editor={props.editor}
      disabled={props.disabled}
      onChange={props.onChange}
    />
  )
  const choiceControls = (
    <PresetChoiceControls
      groups={choices}
      paired={paired}
      config={config}
      baseline={props.baseline}
      disabled={props.disabled}
      onEdit={props.onEdit}
      onChange={props.onChange}
    />
  )
  return (
    <div
      className={cn(
        'flex min-w-0 flex-col',
        categories.length ? 'gap-3' : 'gap-4'
      )}
    >
      {navigation}
      {!!scripts.length && !term && quick && (
        <section className='flex min-w-0 flex-col gap-2 rounded-xl border p-4'>
          <FieldTitle>{t('Script panels')}</FieldTitle>
          <FieldDescription>
            {t(
              'Open only trusted scripts. Use the menu inside the panel, then review changes before saving the channel.'
            )}
          </FieldDescription>
          {!config.script_runtime && (
            <FieldDescription>{t('Preset extras are off')}</FieldDescription>
          )}
          <div className='flex flex-wrap gap-2'>
            {scripts.map((script, i) => {
              const label = String(script.name || script.id || i + 1)
              const copy = (panelCopies.get(label) ?? 0) + 1
              panelCopies.set(label, copy)
              const name = copy === 1 ? label : `${label} #${copy}`
              return (
                <Button
                  type='button'
                  variant='outline'
                  key={JSON.stringify([label, copy])}
                  className='h-auto max-w-full break-all whitespace-normal'
                  disabled={props.disabled}
                  onClick={() => setPanel({ name, source: script.content })}
                >
                  {t('Open script panel')} · {name}
                </Button>
              )
            })}
            {!!(
              presetControls(config).menu_metadata ||
              presetControls(config).registry
            ) && (
              <Button
                type='button'
                variant='ghost'
                disabled={props.disabled}
                onClick={() => {
                  const controls = { ...presetControls(config) }
                  delete controls.menu_metadata
                  delete controls.registry
                  props.onChange({ ...config, controls })
                }}
              >
                {t('Reset script settings')}
              </Button>
            )}
          </div>
        </section>
      )}
      {panel && (
        <PresetScriptPanel
          {...panel}
          editor={props.editor}
          onClose={() => setPanel(null)}
          onChange={props.onChange}
          disabled={props.disabled}
        />
      )}
      {!!runtime?.scopes.length && props.scriptIssue && (
        <Alert>
          <AlertTitle className='flex min-w-0 items-center justify-between gap-2 whitespace-normal'>
            <span className='min-w-0 text-xs [overflow-wrap:anywhere] sm:text-sm'>
              {blocksBundledMode(props.scriptIssue)
                ? t(
                    'Some enabled scripts cannot run here. Their files are preserved.'
                  )
                : scriptPreparationIssueMessage(
                    props.scriptIssue.issues[0].code,
                    t
                  )}
            </span>
            <Button
              type='button'
              variant='outline'
              className='h-auto min-h-11 max-w-[45%] [overflow-wrap:anywhere] whitespace-normal'
              onClick={props.onReviewScripts}
            >
              {t('Script compatibility')}
            </Button>
          </AlertTitle>
        </Alert>
      )}
      {!browsing && runtimeControls}
      {buttons.length > 0 && (
        <p className='text-muted-foreground text-sm break-words'>
          {t('Browser-only buttons (not executed)')}: {buttons.join(' · ')}
        </p>
      )}
      {!runtime &&
        (term || !scripts.length || !quick) &&
        !warnings.length &&
        !visible.length &&
        !buttons.length &&
        !actions.length &&
        !texts.length && (
          <EmptyState
            title={
              term
                ? t('No matching preset entries')
                : t(
                    'No groups declared. Group entries without changing their text.'
                  )
            }
          />
        )}
      {!buttons.length &&
        (texts.length > 0 ||
          actions.length > 0 ||
          visible.some((group) => group.fromPanel)) && (
          <p className='text-muted-foreground text-xs sm:text-sm'>
            {t(
              'Entry shortcuts only. The original browser panel is not running.'
            )}
          </p>
        )}
      {!browsing && choiceControls}
      {warnings.map((row) => (
        <Alert key={row.label} className='min-w-0 [overflow-wrap:anywhere]'>
          <AlertTitle>{row.label}</AlertTitle>
          <span className='text-muted-foreground text-xs'>
            {row.names.join(' · ')}
          </span>
        </Alert>
      ))}
      <PresetTextControls
        fields={texts}
        editor={props.editor}
        disabled={props.disabled}
        onChange={props.onChange}
        onEdit={props.onEdit}
      />
      <PresetLinkedControls
        actions={actions}
        searchRef={search}
        editor={props.editor}
        disabled={props.disabled}
        onChange={props.onChange}
      />
      <div
        className={cn(
          'grid min-w-0 items-start gap-3 empty:hidden',
          paired && 'lg:grid-cols-2'
        )}
      >
        {browsing && choiceControls}
        {switches.length > 0 && (
          <div className={cn('min-w-0 gap-4', !paired && 'lg:columns-[26rem]')}>
            {switches.map((group, index) => {
              const active = group.items.filter((i) => i.enabled)
              const changed = group.items.filter(
                ({ id, editOnly }) => !editOnly && before[id] !== now[id]
              )
              const conflict = group.radio && active.length > 1
              const rows = group.items.map((item, i) => {
                const id = `${base}-${index}-${i}`
                if (item.editOnly) {
                  return (
                    <Field
                      key={item.id}
                      orientation='horizontal'
                      className='min-w-0 items-start gap-3'
                    >
                      <div className='min-w-0 flex-1 [overflow-wrap:anywhere]'>
                        <FieldTitle>{item.label}</FieldTitle>
                        <FieldDescription>
                          {t(
                            'This menu also rewrites text. Edit the entry directly; browser modes are not applied.'
                          )}
                        </FieldDescription>
                      </div>
                      <Button
                        type='button'
                        variant='outline'
                        size='sm'
                        className='max-sm:min-h-11'
                        aria-label={`${t('Edit')} · ${item.label}`}
                        onClick={() => props.onEdit(item.id)}
                      >
                        {t('Edit')}
                      </Button>
                    </Field>
                  )
                }
                return (
                  <Field
                    key={item.id}
                    orientation='horizontal'
                    className='min-h-11 min-w-0 gap-3 sm:min-h-0'
                  >
                    {group.radio ? (
                      <RadioGroupItem
                        id={id}
                        value={item.id}
                        disabled={props.disabled}
                      />
                    ) : (
                      <Switch
                        id={id}
                        checked={item.enabled}
                        disabled={props.disabled}
                        onCheckedChange={(v) =>
                          props.onChange(toggleEntries(config, [item.id], v))
                        }
                      />
                    )}
                    <FieldLabel
                      className='min-w-0 flex-1 font-normal [overflow-wrap:anywhere]'
                      htmlFor={id}
                    >
                      {item.label}
                      {conflict && item.enabled && ` · ${t('Enabled')}`}
                    </FieldLabel>
                    <Button
                      type='button'
                      variant='ghost'
                      size='sm'
                      className='max-sm:min-h-11'
                      aria-label={`${t('Edit')} · ${item.label}`}
                      onClick={() => props.onEdit(item.id)}
                    >
                      {t('Edit')}
                    </Button>
                  </Field>
                )
              })
              return (
                <FieldSet
                  key={`${group.name}:${group.radio}:${group.customIndex ?? group.items[0]?.id}`}
                  className='mb-4 min-w-0 break-inside-avoid gap-2 rounded-xl border px-4 pb-4'
                >
                  <FieldLegend className='max-w-full px-1 [overflow-wrap:anywhere]'>
                    {group.name}
                  </FieldLegend>
                  {conflict && (
                    <Alert variant='destructive'>
                      <AlertTitle>
                        {t(
                          'Multiple active entries. Select one or clear this group.'
                        )}
                      </AlertTitle>
                    </Alert>
                  )}
                  {group.radio ? (
                    <RadioGroup
                      aria-label={group.name}
                      value={active.length === 1 ? active[0].id : null}
                      disabled={props.disabled}
                      onValueChange={(v) => {
                        if (typeof v === 'string') {
                          props.onChange(toggleEntries(config, [v], true))
                        }
                      }}
                    >
                      {rows}
                    </RadioGroup>
                  ) : (
                    <FieldGroup className='gap-2'>{rows}</FieldGroup>
                  )}
                  {(changed.length > 0 ||
                    (group.radio && active.length > 0) ||
                    group.customIndex !== undefined) && (
                    <div className='flex flex-wrap items-center justify-between gap-2'>
                      {changed.length > 0 && (
                        <Button
                          type='button'
                          variant='outline'
                          size='sm'
                          className='max-sm:min-h-11'
                          disabled={props.disabled}
                          aria-label={`${t('Undo')} · ${group.name}`}
                          onClick={() => {
                            props.onChange(
                              restoreGroupOverrides(
                                config,
                                props.baseline,
                                changed
                              )
                            )
                          }}
                        >
                          {t('Undo')}
                        </Button>
                      )}
                      {group.radio && active.length > 0 && (
                        <Button
                          type='button'
                          variant='outline'
                          size='xs'
                          disabled={props.disabled || !active.length}
                          onClick={() =>
                            props.onChange(
                              toggleEntries(
                                config,
                                group.items.map((i) => i.id),
                                false
                              )
                            )
                          }
                        >
                          {t('Clear selection')}
                        </Button>
                      )}
                      {group.customIndex !== undefined && (
                        <Button
                          type='button'
                          variant='ghost'
                          size='xs'
                          disabled={props.disabled}
                          onClick={() =>
                            props.onChange(
                              setControls(config, {
                                groups: saved.filter(
                                  (_, i) => i !== group.customIndex
                                ),
                              })
                            )
                          }
                        >
                          {t('Ungroup')}
                        </Button>
                      )}
                    </div>
                  )}
                </FieldSet>
              )
            })}
          </div>
        )}
      </div>
      {browsing && runtimeControls}
      {addGroup}
    </div>
  )
}
