import { useMemo, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Combobox } from '@/components/ui/combobox'
import {
  Field,
  FieldGroup,
  FieldLabel,
  FieldTitle,
} from '@/components/ui/field'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

import { runtimeChanges } from '../../lib/preset-runtime-upgrade'
import {
  mergedText,
  resolveUpgrade,
  upgradeConflicts,
  type RadioConflict,
  type UpgradePlan,
} from '../../lib/preset-upgrade'
import { PresetRuntimeChanges } from '../preset-runtime-changes'
import { EntryDecisions, OtherEntries } from './preset-upgrade-entries'

function GroupDecision(props: {
  group: RadioConflict
  selected: string | null | undefined
  onSelect: (value: string | null) => void
}) {
  const { t } = useTranslation()
  const group = props.group
  const pending = props.selected === undefined
  if (group.blocked) {
    return (
      <Field role='alert' className='min-w-0 [overflow-wrap:anywhere]'>
        <FieldTitle>{group.name}</FieldTitle>
        {t(
          'These entries have duplicate or reserved IDs. Cancel the update and check the preset.'
        )}
      </Field>
    )
  }
  const options = group.items.map((item) => {
    const notes = []
    if (item.enabled) notes.push(t('Enabled before resolving'))
    if (item.original) notes.push(t('Default'))
    if (item.browserOnly) notes.push(t('Browser only'))
    return {
      value: `entry:${item.id}`,
      id: item.id,
      label: item.label,
      description: notes.join(' · '),
      disabled: !!item.browserOnly,
    }
  })
  const items = [
    ...options,
    {
      value: 'off',
      id: null,
      label: t('Off'),
      description: '',
      disabled: false,
    },
  ]
  const choice = items.find((item) => item.id === props.selected)
  const choose = (value: unknown) => {
    const item = items.find((option) => option.value === value)
    if (item && !item.disabled) props.onSelect(item.id)
  }
  return (
    <Field
      className='data-[invalid=true]:text-foreground min-w-0 gap-2'
      data-invalid={pending}
    >
      <div className='flex flex-wrap items-center gap-2'>
        <FieldTitle className='min-w-0 [overflow-wrap:anywhere]'>
          {group.name}
        </FieldTitle>
        {pending && (
          <Badge variant='secondary'>{t('Needs confirmation')}</Badge>
        )}
      </div>
      {group.cleared.length > 0 && (
        <p className='text-muted-foreground [overflow-wrap:anywhere]'>
          {t('Previously off')}: {group.cleared.join(' · ')}
        </p>
      )}
      {items.length > 7 ? (
        <>
          <p className='text-muted-foreground [overflow-wrap:anywhere]'>
            {t('Enabled before resolving')}:{' '}
            {group.items
              .filter((item) => item.enabled)
              .map((item) => item.label)
              .join(' · ')}
          </p>
          <Combobox
            aria-label={group.name}
            aria-invalid={pending}
            value={choice?.value ?? null}
            options={items}
            searchPlaceholder={t('Search entries...')}
            onValueChange={choose}
            className='h-11 min-w-0 [&_input]:h-full'
            popupClassName='[&_[role=option]]:min-h-11'
          />
        </>
      ) : (
        <RadioGroup
          aria-label={group.name}
          aria-invalid={pending}
          value={choice?.value ?? ''}
          onValueChange={choose}
          className='min-w-0 grid-cols-2'
        >
          {items.map((item) => (
            <FieldLabel key={item.value} className='min-h-11 w-full min-w-0'>
              <Field
                orientation='horizontal'
                className='min-h-11 min-w-0 flex-1'
              >
                <RadioGroupItem value={item.value} disabled={item.disabled} />
                <span className='flex min-w-0 flex-col gap-0.5 [overflow-wrap:anywhere]'>
                  {item.label}
                  {item.description && (
                    <span className='text-muted-foreground text-xs'>
                      {item.description}
                    </span>
                  )}
                </span>
              </Field>
            </FieldLabel>
          ))}
        </RadioGroup>
      )}
    </Field>
  )
}

export function PresetUpgradeDialog(props: {
  plan: UpgradePlan
  finalFocus?: RefObject<HTMLButtonElement | null>
  onClose: () => void
  onApply: (config: UpgradePlan['candidate']) => void
}) {
  const { t, i18n } = useTranslation()
  const plan = props.plan
  const firstEntry = useRef<HTMLDivElement>(null)
  const scriptWarning = useRef<HTMLDivElement>(null)
  const hasScriptLoss = !!(
    plan.disabledCopies.length || plan.lostCompanions.length
  )
  const [variableChoices, setVariableChoices] = useState(
    () => new Map<string, boolean>()
  )
  const [acceptVariableLoss, setAcceptVariableLoss] = useState(false)
  const [acceptDisabledCopies, setAcceptDisabledCopies] = useState(false)
  const [followPreset, setFollowPreset] = useState(() => new Set<string>())
  const [reveal, setReveal] = useState(false)
  const { edits, blocked } = plan.variables
  const undecided = edits.filter(
    (edit) => edit.reason !== 'local' && !variableChoices.has(edit.key)
  )
  const chooseRest = (keep: boolean) => {
    const next = new Map(variableChoices)
    for (const item of undecided) next.set(item.key, keep)
    setVariableChoices(next)
  }
  const [choices, setChoices] = useState(() => new Map<string, boolean>())
  const previews = plan.textMerges.map((merge) => mergedText(merge, choices))
  const [keep, setKeep] = useState(
    () => new Set(plan.changes.filter((c) => c.keep).map((c) => c.id))
  )
  const [parameters, setParameters] = useState(false)
  const [relink, setRelink] = useState(false)
  const [retainOrder, setRetainOrder] = useState(false)
  const decisions = useMemo(
    () => plan.changes.filter((c) => c.unknownBase || c.conflict),
    [plan]
  )
  const automatic = useMemo(
    () => plan.changes.filter((c) => !c.unknownBase && !c.conflict),
    [plan]
  )
  const [unresolved, setUnresolved] = useState(
    () => new Set(decisions.map((c) => c.id))
  )
  const chooseEntries = (ids: Iterable<string>, current: boolean) => {
    const next = new Set(keep)
    const remaining = new Set(unresolved)
    for (const id of ids) {
      remaining.delete(id)
      if (current) next.add(id)
      else next.delete(id)
    }
    setKeep(next)
    setUnresolved(remaining)
  }
  const keptDeletions = plan.changes.filter(
    (item) => item.deletedBy === 'local' && keep.has(item.id)
  ).length
  const tooMany =
    plan.localIds.filter((id) => keep.has(id)).length >
    plan.capacity + keptDeletions
  const [groupChoices, setGroupChoices] = useState(
    () => new Map<string, string | null>()
  )
  const groupPanel = useRef<HTMLDivElement>(null)
  const incomplete =
    tooMany ||
    previews.includes(undefined) ||
    undecided.length > 0 ||
    (hasScriptLoss && !acceptDisabledCopies) ||
    (blocked.length > 0 && !acceptVariableLoss)
  const options = useMemo(
    () => ({
      relink,
      retainOrder,
      followPreset,
      textChoices: choices,
      variableChoices,
      acceptVariableLoss,
      acceptDisabledCopies,
    }),
    [
      relink,
      retainOrder,
      followPreset,
      choices,
      variableChoices,
      acceptVariableLoss,
      acceptDisabledCopies,
    ]
  )
  const conflicts = useMemo(
    () => (incomplete ? [] : upgradeConflicts(plan, keep, parameters, options)),
    [incomplete, plan, keep, parameters, options]
  )
  const pendingGroup = conflicts.find((group) => !groupChoices.has(group.key))
  const processing = useMemo(() => {
    if (
      !plan.old ||
      plan.old.config.script_runtime !== 'spreset-v1' ||
      incomplete ||
      pendingGroup ||
      unresolved.size
    ) {
      return plan.runtimeChanges
    }
    // The final prompt switches, including relink and radio decisions, decide
    // which ToolBindings the gateway will consider for a normal request.
    const result = resolveUpgrade(plan, keep, parameters, {
      ...options,
      groupChoices,
    })
    return runtimeChanges(plan.old.config, result)
  }, [
    plan,
    incomplete,
    pendingGroup,
    unresolved,
    keep,
    parameters,
    options,
    groupChoices,
  ])
  let description = t(
    'Check entries to keep your version. Unchecked entries and scripts use the new file. Matching switches are retained.'
  )
  if (decisions.length && !automatic.length) {
    description = t('Select a version for each entry.')
  } else if (plan.textMerges.length) {
    description = t(
      'Keep the new template and choose values below. Other unchecked entries and scripts use the new file. Matching switches are retained.'
    )
  } else if (!plan.changes.length && processing.length && !undecided.length) {
    const mode =
      plan.old?.config.script_runtime === 'spreset-v1'
        ? 'SPreset'
        : t('Run bundled scripts')
    description = `${t('Script compatibility')} · ${mode}`
  } else if (
    !plan.changes.length &&
    (edits.length ||
      blocked.length ||
      plan.radioMerges.length ||
      hasScriptLoss ||
      processing.length)
  ) {
    description = undecided.length
      ? t(
          'Some edits conflict or have no original version. Choose exceptions below, then decide the rest.'
        )
      : t('Save the channel to make these changes take effect.')
  }
  const pendingScript = hasScriptLoss && !acceptDisabledCopies
  const jump = !!(pendingGroup || pendingScript || unresolved.size)
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  let jumpText = `${t('Next pending entry')} · ${formatNumber(unresolved.size, locale)}`
  if (pendingScript) {
    jumpText = `${t('Preset scripts')} · ${t('Needs confirmation')}`
  }
  if (pendingGroup) {
    jumpText = `${t('Resolve Conflicts')} · ${pendingGroup.name}`
  }
  return (
    <ConfirmDialog
      open
      finalFocus={props.finalFocus}
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
      title={t('Review changes')}
      desc={
        jump ? (
          <Button
            type='button'
            variant='outline'
            className='h-auto min-h-11 max-w-full min-w-0 justify-start px-3 py-2'
            onClick={() => {
              let target = firstEntry.current
              if (pendingScript) target = scriptWarning.current
              if (pendingGroup) target = groupPanel.current
              const first = target?.querySelector<HTMLElement>(
                pendingGroup
                  ? '[aria-invalid=true][role=radiogroup] [role=radio]:not([aria-disabled=true]),input[aria-invalid=true]'
                  : '[role=radio],[role=checkbox]'
              )
              const destination = first ?? target
              destination?.focus({ preventScroll: true })
              destination?.scrollIntoView?.({ block: 'center' })
            }}
          >
            <span className='truncate'>{jumpText}</span>
          </Button>
        ) : (
          description
        )
      }
      confirmText={processing.length ? t('Apply and check') : t('Apply')}
      disabled={incomplete || unresolved.size > 0 || !!pendingGroup}
      className='max-h-[min(92dvh,var(--dialog-available-height,92dvh))] grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto] data-[size=default]:max-w-[calc(100%-2rem)] data-[size=default]:sm:max-w-2xl [&_[data-slot=alert-dialog-description]]:max-w-full [&_[data-slot=alert-dialog-description]]:min-w-0 [&_[data-slot=alert-dialog-footer]_button]:min-h-11 [&_[data-slot=alert-dialog-header]]:grid-cols-[minmax(0,1fr)]'
      handleConfirm={() =>
        props.onApply(
          resolveUpgrade(plan, keep, parameters, {
            ...options,
            groupChoices,
          })
        )
      }
    >
      <div className='flex min-h-0 min-w-0 flex-col gap-3 overflow-y-auto overscroll-contain p-1 text-sm'>
        {hasScriptLoss && (
          <FieldGroup ref={scriptWarning} className='min-w-0 gap-2'>
            {plan.lostCompanions.length > 0 && (
              <Alert className='min-w-0 gap-2 [overflow-wrap:anywhere]'>
                <AlertTitle>
                  {t('These scripts will no longer run with SPreset')}
                </AlertTitle>
                <ul className='flex min-w-0 flex-col gap-2'>
                  {plan.lostCompanions.map((item) => (
                    <li key={item.id}>
                      <span className='font-medium'>
                        {item.name || item.id}
                      </span>
                      {item.name && item.name !== item.id && (
                        <span className='text-muted-foreground'>
                          {' '}
                          · {item.id}
                        </span>
                      )}
                      <div className='text-muted-foreground'>
                        {item.reason === 'missing' && t('Missing')}
                        {item.reason === 'changed' && t('Script code changed')}
                        {item.reason === 'disabled' && t('Disabled')}
                        {item.reason === 'ambiguous' &&
                          t('Repeated script IDs')}
                      </div>
                    </li>
                  ))}
                </ul>
                <AlertDescription>
                  {t(
                    'Cancel to keep your setup, or review the new files in Script compatibility before selecting scripts again.'
                  )}
                </AlertDescription>
              </Alert>
            )}
            {plan.disabledCopies.length > 0 && (
              <Alert className='gap-2'>
                <AlertTitle>{t('Repeated script IDs')}</AlertTitle>
                <AlertDescription>
                  {t(
                    'These IDs have no active script in the update. Cancel to keep your current setup.'
                  )}
                </AlertDescription>
                <ul>
                  {plan.disabledCopies.map((id) => (
                    <li className='break-all' key={id}>
                      {id || t('Unnamed script')}
                    </li>
                  ))}
                </ul>
              </Alert>
            )}
            <FieldLabel className='min-h-11 w-full'>
              <Checkbox
                checked={acceptDisabledCopies}
                onCheckedChange={setAcceptDisabledCopies}
              />
              {t('Continue with these scripts off')}
            </FieldLabel>
          </FieldGroup>
        )}
        <PresetRuntimeChanges changes={processing} review />
        {conflicts.length > 0 && (
          <FieldGroup
            ref={groupPanel}
            tabIndex={-1}
            className='min-w-0 gap-4 rounded-lg border p-3'
          >
            <p role='status'>
              {pendingGroup?.multiple
                ? t('Multiple active entries. Select one or clear this group.')
                : t('Only one selection per group')}
            </p>
            {conflicts.map((group) => (
              <GroupDecision
                key={group.key}
                group={group}
                selected={groupChoices.get(group.key)}
                onSelect={(value) =>
                  setGroupChoices((previous) =>
                    new Map(previous).set(group.key, value)
                  )
                }
              />
            ))}
          </FieldGroup>
        )}
        {!!decisions.length && (
          <EntryDecisions
            entries={decisions}
            keep={keep}
            choose={chooseEntries}
            unresolved={unresolved}
            first={firstEntry}
          />
        )}
        {jump && (!!automatic.length || plan.textMerges.length > 0) && (
          <p className='text-muted-foreground text-sm'>{description}</p>
        )}
        {plan.radioMerges.length > 0 && (
          <FieldGroup className='min-w-0 gap-3 rounded-lg border p-3'>
            <FieldTitle>{t('Preset choices')}</FieldTitle>
            {plan.radioMerges.map((group) => (
              <Field key={group.key} className='min-w-0'>
                <FieldTitle className='[overflow-wrap:anywhere]'>
                  {group.name}
                </FieldTitle>
                <RadioGroup
                  aria-label={group.name}
                  className='min-w-0 sm:grid-cols-2'
                  value={followPreset.has(group.key) ? 'preset' : 'current'}
                  onValueChange={(side) =>
                    setFollowPreset((prev) => {
                      const next = new Set(prev)
                      if (side === 'preset') next.add(group.key)
                      else next.delete(group.key)
                      return next
                    })
                  }
                >
                  {(['current', 'preset'] as const).map((side) => (
                    <FieldLabel key={side} className='min-h-11 w-full min-w-0'>
                      <Field orientation='horizontal'>
                        <RadioGroupItem
                          value={side}
                          disabled={side === 'preset' && !!group.invalidDefault}
                        />
                        <span className='flex min-w-0 flex-col gap-1 [overflow-wrap:anywhere]'>
                          <span className='text-muted-foreground text-xs'>
                            {side === 'current'
                              ? t('Keep original value')
                              : t('Follow preset')}
                          </span>
                          {(side === 'current'
                            ? group.current
                            : group.incoming) || t('Off')}
                        </span>
                      </Field>
                    </FieldLabel>
                  ))}
                </RadioGroup>
                {group.invalidDefault && (
                  <p className='text-muted-foreground text-xs'>
                    {group.invalidDefault === 'multiple'
                      ? t('Only one selection per group')
                      : t('Browser only')}
                  </p>
                )}
              </Field>
            ))}
          </FieldGroup>
        )}
        {(edits.length > 0 || blocked.length > 0) && (
          <FieldGroup className='min-w-0 gap-3 rounded-lg border p-3'>
            <div className='flex flex-wrap items-center justify-between gap-2'>
              <FieldTitle>{t('Variables')}</FieldTitle>
              <Button
                type='button'
                variant='outline'
                size='sm'
                className='h-auto min-h-11 max-w-full whitespace-normal'
                aria-pressed={reveal}
                onClick={() => setReveal(!reveal)}
              >
                {reveal ? t('Hide variable values') : t('Show variable values')}
              </Button>
            </div>
            {blocked.length > 0 && (
              <Field className='gap-2'>
                <p className='text-destructive'>
                  {t(
                    'A field or script changed or was removed. These local values cannot be transferred.'
                  )}
                </p>
                <ul className='flex flex-col gap-1'>
                  {blocked.map((item) => (
                    <li key={item.key} className='break-all'>
                      {item.script || t('Preset variables')}
                      {item.copy && ` #${item.copy}`} · {item.name}
                      {reveal && !item.opaque && (
                        <span className='text-muted-foreground whitespace-pre-wrap'>
                          {' '}
                          · {JSON.stringify(item.value)}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                <FieldLabel className='min-h-11'>
                  <Checkbox
                    checked={acceptVariableLoss}
                    onCheckedChange={setAcceptVariableLoss}
                  />
                  {t('Continue without these local values')}
                </FieldLabel>
              </Field>
            )}
            {undecided.length > 1 && (
              <div className='flex flex-wrap gap-2'>
                <Button
                  type='button'
                  variant='outline'
                  className='h-auto min-h-11 max-w-full whitespace-normal'
                  onClick={() => chooseRest(true)}
                >
                  {t('Keep current for undecided variables')}
                </Button>
                <Button
                  type='button'
                  variant='outline'
                  className='h-auto min-h-11 max-w-full whitespace-normal'
                  onClick={() => chooseRest(false)}
                >
                  {t('Use new for undecided variables')}
                </Button>
              </div>
            )}
            {edits.map((item) => {
              const label = `${item.script || t('Preset variables')}${item.copy ? ` #${item.copy}` : ''} · ${item.name}`
              const selected =
                variableChoices.get(item.key) ??
                (item.reason === 'local' ? true : undefined)
              let value = ''
              if (selected !== undefined) {
                value = selected ? 'local' : 'incoming'
              }
              return (
                <Field key={item.key} className='min-w-0 gap-2'>
                  <div className='flex flex-wrap items-center gap-2'>
                    <span className='break-all'>{label}</span>
                    {item.reason === 'unknown' && (
                      <Badge variant='outline'>
                        {t('Original value unknown')}
                      </Badge>
                    )}
                    {item.reason === 'conflict' && (
                      <Badge variant='outline'>
                        {t('Both versions changed')}
                      </Badge>
                    )}
                    {selected === undefined && (
                      <span className='text-destructive'>
                        {t('Needs confirmation')}
                      </span>
                    )}
                  </div>
                  <RadioGroup
                    aria-label={label}
                    value={value}
                    onValueChange={(side) =>
                      setVariableChoices((prev) =>
                        new Map(prev).set(item.key, side === 'local')
                      )
                    }
                    className='min-w-0 sm:grid-cols-2'
                  >
                    {(['local', 'incoming'] as const).map((side) => (
                      <FieldLabel
                        key={side}
                        className='min-h-11 w-full min-w-0'
                      >
                        <Field orientation='horizontal'>
                          <RadioGroupItem value={side} />
                          <span className='flex min-w-0 flex-col gap-1'>
                            {side === 'local'
                              ? t('Current value')
                              : t('New value')}
                            {reveal && (
                              <span className='max-h-32 overflow-auto [overflow-wrap:anywhere] whitespace-pre-wrap'>
                                {JSON.stringify(
                                  side === 'local' ? item.value : item.incoming
                                )}
                              </span>
                            )}
                          </span>
                        </Field>
                      </FieldLabel>
                    ))}
                  </RadioGroup>
                </Field>
              )
            })}
          </FieldGroup>
        )}
        {plan.textMerges.map((merge, index) => {
          const pending = merge.edits.some(
            (edit) => edit.conflict && !choices.has(edit.key)
          )
          return (
            <FieldGroup
              key={merge.id}
              className='min-w-0 gap-3 rounded-lg border p-3'
            >
              <FieldTitle className='break-all'>{merge.name}</FieldTitle>
              {merge.edits.map((edit) => {
                const selected =
                  choices.get(edit.key) ?? (edit.conflict ? undefined : true)
                let value = ''
                if (selected !== undefined) {
                  value = selected ? 'local' : 'incoming'
                }
                return (
                  <Field key={edit.key} className='gap-2'>
                    <div className='flex flex-wrap items-center gap-2'>
                      <span className='break-all'>{edit.label}</span>
                      {edit.conflict && (
                        <Badge variant='outline'>
                          {selected === undefined
                            ? t('Needs confirmation')
                            : t('Both versions changed')}
                        </Badge>
                      )}
                    </div>
                    <RadioGroup
                      aria-label={`${merge.name} · ${edit.label}`}
                      value={value}
                      onValueChange={(side) =>
                        setChoices((current) =>
                          new Map(current).set(edit.key, side === 'local')
                        )
                      }
                      className='min-w-0 sm:grid-cols-2'
                    >
                      {(['local', 'incoming'] as const).map((side) => (
                        <FieldLabel className='w-full min-w-0' key={side}>
                          <Field orientation='horizontal'>
                            <RadioGroupItem value={side} />
                            <span className='flex min-w-0 flex-col gap-1'>
                              <span className='text-muted-foreground text-xs'>
                                {side === 'local'
                                  ? t('Current value')
                                  : t('New value')}
                              </span>
                              <span className='max-h-32 overflow-auto [overflow-wrap:anywhere] whitespace-pre-wrap'>
                                {(side === 'local'
                                  ? edit.before
                                  : edit.after) || t('Empty')}
                              </span>
                            </span>
                          </Field>
                        </FieldLabel>
                      ))}
                    </RadioGroup>
                  </Field>
                )
              })}
              {previews[index] !== undefined && (
                <details>
                  <summary className='min-h-11 cursor-pointer py-3'>
                    {t('Preview merged entry')}
                  </summary>
                  <pre className='mt-2 max-h-60 overflow-auto text-xs [overflow-wrap:anywhere] whitespace-pre-wrap'>
                    {previews[index]}
                  </pre>
                </details>
              )}
              {!pending && previews[index] === undefined && (
                <p role='alert' className='text-destructive'>
                  {t(
                    'These values overlap in the new template. Choose different values.'
                  )}
                </p>
              )}
            </FieldGroup>
          )
        })}
        {tooMany && (
          <p role='alert' className='text-destructive'>
            {t('Maximum 500 entries')}
          </p>
        )}
        {plan.relinks.length > 0 && (
          <div className='flex flex-col gap-2 rounded-lg border p-3'>
            <FieldLabel>
              <Checkbox checked={relink} onCheckedChange={setRelink} />
              {t(
                'Transfer switches and groups to matching entries with new IDs'
              )}
            </FieldLabel>
            <details>
              <summary className='cursor-pointer'>{t('View details')}</summary>
              {plan.relinks.map((link) => (
                <p key={link.from} className='mt-2 break-all'>
                  {link.name} · {link.from} → {link.to}
                </p>
              ))}
            </details>
          </div>
        )}
        {(plan.orderChanged ||
          (relink && plan.relinks.length > 0) ||
          plan.localIds.length > 0) && (
          <FieldLabel>
            <Checkbox checked={retainOrder} onCheckedChange={setRetainOrder} />
            {t(
              'Keep the current order of shared entries. New entries stay in their new positions.'
            )}
          </FieldLabel>
        )}
        {plan.parametersChanged && (
          <FieldLabel>
            <Checkbox checked={parameters} onCheckedChange={setParameters} />
            {t('Keep current sampling parameters')}
          </FieldLabel>
        )}
        {plan.removed.length > 0 && (
          <details className='rounded-lg border p-3' open>
            <summary className='text-destructive cursor-pointer'>
              {t('Removed')} · {plan.removed.length}
            </summary>
            <p className='mt-2 break-words'>{plan.removed.join(' · ')}</p>
          </details>
        )}
        {plan.added.length > 0 && (
          <details className='rounded-lg border p-3'>
            <summary className='cursor-pointer'>
              {t('Added')} · {plan.added.length}
            </summary>
            <p className='mt-2 break-words'>{plan.added.join(' · ')}</p>
          </details>
        )}
        <OtherEntries
          entries={automatic}
          keep={keep}
          choose={chooseEntries}
          collapsible={!!decisions.length}
        />
      </div>
    </ConfirmDialog>
  )
}
