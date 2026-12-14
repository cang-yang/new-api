import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { FieldSet, FieldLegend, FieldDescription } from '@/components/ui/field'

import {
  applyLinkedControl,
  type Editor,
  type LinkedControl,
} from '../lib/preset-controls'
import { presetRecord } from '../lib/preset-script-preparation'

type Props = {
  editor: Editor
  actions: LinkedControl[]
  searchRef: RefObject<HTMLInputElement | null>
  disabled?: boolean
  onChange: (config: Editor['config']) => void
}

type Change = {
  group: string
  label: string
  before: Editor['config']
  after: Editor['config']
  changes: LinkedControl['targets']
}

export function PresetLinkedControls(props: Props) {
  const { t } = useTranslation()
  const [pending, setPending] = useState<Change>()
  const [last, setLast] = useState<Change>()
  const opener = useRef<HTMLButtonElement>(null)
  const undoButton = useRef<HTMLButtonElement>(null)
  const lastAction = useRef<HTMLButtonElement>(null)
  const restoreTarget = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    const target = restoreTarget.current
    if (!target) return
    restoreTarget.current = null
    if (target.isConnected && !target.matches(':disabled')) target.focus()
    else props.searchRef.current?.focus()
  }, [last, props.searchRef])
  const config = props.editor.config
  const preview = pending?.before === config ? pending : undefined
  const current = new Map(
    props.editor.entries.map((e) => [e.identifier, e.enabled])
  )
  const overrides = presetRecord(config.entry_overrides)
  // Keep undo available across unrelated edits. Never overwrite a later
  // manual switch or apply the old operation to a different preset.
  const undo =
    last?.after.preset === config.preset &&
    last?.changes.every(
      (item) => overrides[item.id] === item.enabled && current.has(item.id)
    )
      ? last
      : undefined
  if (!props.actions.length && !undo) return null
  const groups = new Map<string, LinkedControl[]>()
  for (const action of props.actions) {
    const list = groups.get(action.name) ?? []
    list.push(action)
    groups.set(action.name, list)
  }
  return (
    <section
      aria-label={t('Linked switches')}
      className='flex min-w-0 flex-col gap-3'
    >
      {undo && (
        <div className='bg-muted/40 flex min-w-0 items-center justify-between gap-2 rounded-lg p-2 text-sm'>
          <span className='min-w-0 [overflow-wrap:anywhere]'>{undo.label}</span>
          <Button
            ref={undoButton}
            className='min-h-11'
            type='button'
            variant='outline'
            disabled={props.disabled}
            aria-label={`${t('Undo')} · ${undo.label}`}
            onClick={() => {
              const prior = presetRecord(undo.before.entry_overrides)
              const restored = new Map(Object.entries(overrides))
              for (const { id } of undo.changes) {
                if (Object.hasOwn(prior, id)) {
                  restored.set(id, prior[id])
                } else restored.delete(id)
              }
              const next = { ...config }
              if (restored.size || undo.before.entry_overrides) {
                next.entry_overrides = Object.fromEntries(restored)
              } else delete next.entry_overrides
              restoreTarget.current =
                lastAction.current ?? props.searchRef.current
              props.onChange(next)
              setLast(undefined)
            }}
          >
            {t('Undo')}
          </Button>
        </div>
      )}
      {Array.from(groups, ([name, actions]) => (
        <FieldSet
          key={name}
          className='min-w-0 gap-2 rounded-xl border px-4 pb-4'
        >
          <FieldLegend className='max-w-full px-1 [overflow-wrap:anywhere]'>
            {t('Linked switches')} · {name}
          </FieldLegend>
          <FieldDescription>
            {t(
              'Preview the switches that will change together. Other entries stay as they are.'
            )}
          </FieldDescription>
          <div className='flex min-w-0 flex-wrap gap-2'>
            {actions.map((action) => {
              const changes = action.targets.filter(
                (item) => current.get(item.id) !== item.enabled
              )
              const active = !changes.length
              return (
                <Button
                  ref={
                    last?.group === name && last.label === action.label
                      ? lastAction
                      : undefined
                  }
                  type='button'
                  variant={active ? 'secondary' : 'outline'}
                  key={action.label}
                  className='h-auto min-h-11 max-w-full flex-wrap justify-start py-2 text-start whitespace-normal'
                  aria-label={action.label}
                  aria-pressed={active}
                  disabled={props.disabled || active}
                  aria-haspopup='dialog'
                  onClick={(event) => {
                    opener.current = event.currentTarget
                    setPending({
                      group: name,
                      before: config,
                      after: applyLinkedControl(props.editor, action),
                      label: action.label,
                      changes,
                    })
                  }}
                >
                  <span className='min-w-0 [overflow-wrap:anywhere]'>
                    {action.label}
                  </span>
                  {active && <Badge variant='outline'>{t('Current')}</Badge>}
                </Button>
              )
            })}
          </div>
        </FieldSet>
      ))}
      <ConfirmDialog
        open={!!preview}
        finalFocus={() => {
          const button = opener.current
          const target =
            button?.isConnected && !button.disabled
              ? button
              : (undoButton.current ?? props.searchRef.current)
          // The dialog restores focus with preventScroll. Newly inserted undo
          // rows can otherwise be focused above the editor's visible area.
          target?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
          return target
        }}
        onOpenChange={(open) => {
          if (!open) setPending(undefined)
        }}
        className='grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto] gap-3 [&_[data-slot=alert-dialog-footer]_button]:h-auto [&_[data-slot=alert-dialog-footer]_button]:min-h-11 [&_[data-slot=alert-dialog-footer]_button]:whitespace-normal [&_[data-slot=alert-dialog-header]]:grid-cols-[minmax(0,1fr)]'
        title={t('Preview changes')}
        desc={
          <span className='[overflow-wrap:anywhere]'>{preview?.label}</span>
        }
        confirmText={t('Apply changes')}
        disabled={props.disabled || !preview}
        handleConfirm={() => {
          if (!preview || props.disabled) return
          props.onChange(preview.after)
          setLast(preview)
          setPending(undefined)
        }}
      >
        <ul className='max-h-[45dvh] min-h-0 min-w-0 divide-y overflow-y-auto overscroll-contain'>
          {preview?.changes.map((item) => (
            <li
              className='flex flex-wrap items-center justify-between gap-2 py-2 text-sm'
              key={item.id}
            >
              <span className='min-w-0 flex-1 basis-32 [overflow-wrap:anywhere]'>
                {item.name}
              </span>
              <Badge variant={item.enabled ? 'secondary' : 'outline'}>
                {item.enabled ? t('Enable') : t('Disable')}
              </Badge>
            </li>
          ))}
        </ul>
      </ConfirmDialog>
    </section>
  )
}
