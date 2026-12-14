import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Dialog } from '@/components/dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Field,
  FieldLabel,
  FieldDescription,
  FieldError,
  FieldGroup,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

import type { Editor } from '../lib/preset-controls'
import {
  type TextControl,
  changeTextControl,
  findListIssue,
  restoreTextControl,
  textControls,
} from '../lib/preset-text-controls'
import { parsePresetEditor } from '../lib/sillytavern-editor'

type Props = {
  fields: TextControl[]
  editor: Editor
  disabled?: boolean
  onEdit: (id: string) => void
  onChange: (config: Editor['config']) => void
}
type Edit = { field: TextControl; value: string; config: Editor['config'] }
type Undo = { original: TextControl; applied: TextControl }

// setSelectionRange doesn't scroll a textarea back to a distant selection.
// Measure only on an explicit jump, using the same wrapping and font without
// replacing the live value (which would discard the browser's undo history).
function selectIssue(
  input: HTMLTextAreaElement,
  start: number,
  length: number
) {
  input.focus({ preventScroll: true })
  input.setSelectionRange(start, start + length)
  input.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  if (input.scrollHeight <= input.clientHeight) return

  const measure = input.cloneNode(false) as HTMLTextAreaElement
  measure.removeAttribute('id')
  measure.removeAttribute('name')
  measure.tabIndex = -1
  measure.setAttribute('aria-hidden', 'true')
  Object.assign(measure.style, {
    position: 'fixed',
    visibility: 'hidden',
    width: `${input.clientWidth}px`,
    border: 'none',
    height: '0',
    minHeight: '0',
    overflow: 'hidden',
  })
  measure.value = input.value.slice(0, start + 1)
  input.after(measure)
  const style = getComputedStyle(measure)
  const center =
    measure.scrollHeight -
    Number.parseFloat(style.paddingBottom) -
    Number.parseFloat(style.lineHeight) / 2
  measure.remove()
  input.scrollTop = center - input.clientHeight / 2
}

export function PresetTextControls(props: Props) {
  const { t, i18n } = useTranslation()
  const textarea = useRef<HTMLTextAreaElement>(null)
  const id = useId()
  const [edit, setEdit] = useState<Edit>()
  const [undo, setUndo] = useState(new Map<string, Undo>())
  const editButtons = useRef(new Map<string, HTMLButtonElement>())
  const returnTo = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (returnTo.current === null) return
    const button = editButtons.current.get(returnTo.current)
    returnTo.current = null
    if (!button || button.disabled) return
    button.focus({ preventScroll: true })
    button.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [undo])
  const config = props.editor.config
  const field = edit?.field
  const dirty = !!edit && edit.value !== field?.value
  const next = useMemo(
    () =>
      edit && edit.config === config && dirty
        ? changeTextControl(config, edit.field, edit.value)
        : undefined,
    [config, dirty, edit]
  )
  const invalid = dirty && !next
  const issue =
    invalid && field?.target.kind === 'append'
      ? findListIssue(field.target, edit.value)
      : undefined
  let validation = t('Check macro pairs and field boundaries.')
  if (issue) {
    const line = formatNumber(
      issue.line,
      toIntlLocale(i18n.resolvedLanguage || i18n.language)
    )
    validation = issue.tag
      ? t('Line {{line}}: Remove the template tag.', { line })
      : t('Line {{line}}: Remove curly braces.', { line })
  }
  if (field?.target.kind === 'panelMacro') {
    validation = t('Use plain text without nested macros.')
  }
  if (field?.target.kind === 'integer') {
    validation = t('Enter a positive integer')
  }
  if (field?.target.kind === 'line') {
    validation = t('Enter one line without braces.')
  }
  const inputProps = {
    id,
    value: edit?.value ?? '',
    placeholder: field?.placeholder,
    disabled: props.disabled,
    'aria-invalid': invalid,
    'aria-describedby': invalid ? `${id}-error` : undefined,
    onChange: (
      event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>
    ) => {
      if (edit) setEdit({ ...edit, value: event.target.value })
    },
  }
  if (!props.fields.length) return null
  return (
    <section
      aria-label={t('Editable text')}
      className='flex min-w-0 flex-col gap-2 rounded-xl border px-4 py-3'
    >
      <h3 className='text-sm font-medium'>{t('Editable text')}</h3>
      <div className='grid min-w-0 gap-x-6 gap-y-2 md:grid-cols-2'>
        {props.fields.map((item) => {
          const saved = undo.get(item.key)
          const canUndo =
            saved &&
            item.span &&
            item.span.raw === saved.applied.span?.raw &&
            saved.original.span?.raw !== item.span.raw
          return (
            <div
              key={item.key}
              className='flex min-w-0 flex-wrap items-center gap-2 py-1'
            >
              <div className='flex min-w-0 flex-1 basis-32 flex-col gap-1'>
                <div className='flex min-w-0 flex-wrap items-center gap-1.5 text-sm font-medium [overflow-wrap:anywhere]'>
                  {item.label}
                  {!item.enabled && (
                    <Badge variant='outline'>{t('Disabled')}</Badge>
                  )}
                </div>
                <p className='text-muted-foreground line-clamp-2 text-xs [overflow-wrap:anywhere]'>
                  {item.span
                    ? item.value?.trim() || t('Empty')
                    : t('Could not identify a unique editable area.')}
                </p>
                <Button
                  type='button'
                  size='xs'
                  variant='link'
                  className='h-auto max-w-full justify-start self-start p-0 text-start [overflow-wrap:anywhere] whitespace-normal max-sm:min-h-11'
                  aria-label={`${t('Entry')} · ${item.entryName}`}
                  onClick={() => props.onEdit(item.id)}
                >
                  {item.entryName}
                </Button>
              </div>
              {canUndo && (
                <Button
                  type='button'
                  size='sm'
                  variant='ghost'
                  className='min-h-11'
                  disabled={props.disabled}
                  aria-label={`${t('Undo')} · ${item.label}`}
                  onClick={() => {
                    const restored = restoreTextControl(
                      config,
                      saved.applied,
                      saved.original
                    )
                    if (!restored) return
                    returnTo.current = item.key
                    props.onChange(restored)
                    const copy = new Map(undo)
                    copy.delete(item.key)
                    setUndo(copy)
                  }}
                >
                  {t('Undo')}
                </Button>
              )}
              <Button
                ref={(button) => {
                  if (button) editButtons.current.set(item.key, button)
                  else editButtons.current.delete(item.key)
                }}
                type='button'
                size='sm'
                variant='outline'
                className='min-h-11'
                disabled={props.disabled || !item.span}
                aria-label={`${t('Edit')} · ${item.label}`}
                aria-haspopup='dialog'
                onClick={() =>
                  setEdit({ field: item, config, value: item.value ?? '' })
                }
              >
                {t('Edit')}
              </Button>
            </div>
          )
        })}
      </div>
      {edit && field && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setEdit(undefined)
          }}
          title={field.title || field.label}
          description={`${field.entryName} · ${field.variable}`}
          contentClassName='gap-3 sm:max-w-[min(42rem,calc(100%-2rem))] [@media(max-height:550px)]:gap-2 [@media(max-height:550px)]:pt-3'
          titleClassName='pe-7 [overflow-wrap:anywhere]'
          descriptionClassName='[overflow-wrap:anywhere]'
          footerClassName='flex-col sm:flex-col sm:py-3 [@media(max-height:550px)]:py-2'
          footer={
            <>
              {invalid && (
                <div className='flex min-w-0 items-center gap-2'>
                  <FieldError
                    id={`${id}-error`}
                    className='min-w-0 flex-1 [overflow-wrap:anywhere]'
                  >
                    {validation}
                  </FieldError>
                  {issue && (
                    <Button
                      type='button'
                      variant='outline'
                      className='h-auto min-h-11 max-w-[42%] whitespace-normal'
                      disabled={props.disabled}
                      onClick={() => {
                        const input = textarea.current
                        if (!input) return
                        selectIssue(input, issue.offset, issue.length)
                      }}
                    >
                      {t('Select issue')}
                    </Button>
                  )}
                </div>
              )}
              <div className='flex min-w-0 justify-end gap-2 max-sm:*:min-w-0 max-sm:*:flex-1'>
                <Button
                  type='button'
                  variant='outline'
                  className='h-auto min-h-11 whitespace-normal'
                  onClick={() => setEdit(undefined)}
                >
                  {t('Cancel')}
                </Button>
                <Button
                  type='button'
                  className='h-auto min-h-11 whitespace-normal'
                  disabled={props.disabled || !next || next === config}
                  onClick={() => {
                    if (!next || props.disabled || next === config) return
                    const parsed = parsePresetEditor(next)
                    const applied =
                      parsed &&
                      textControls(parsed).find((f) => f.key === field.key)
                    if (!applied?.span) return
                    setUndo(
                      new Map(undo).set(field.key, { original: field, applied })
                    )
                    props.onChange(next)
                    setEdit(undefined)
                  }}
                >
                  {t('Apply changes')}
                </Button>
              </div>
            </>
          }
        >
          <FieldGroup className='gap-3'>
            {!field.enabled && (
              <FieldDescription>
                {t('This entry is off. Editing it will not enable it.')}
              </FieldDescription>
            )}
            <Field data-disabled={props.disabled} data-invalid={invalid}>
              <FieldLabel htmlFor={id}>{field.label}</FieldLabel>
              {field.target.kind === 'line' ||
              field.target.kind === 'integer' ? (
                <Input
                  {...inputProps}
                  inputMode={
                    field.target.kind === 'integer' ? 'numeric' : 'text'
                  }
                  className='min-h-11'
                />
              ) : (
                <Textarea
                  ref={textarea}
                  {...inputProps}
                  className='text-foreground field-sizing-fixed h-[clamp(4rem,calc(100dvh-19rem),16rem)] resize-none'
                />
              )}
              {field.target.kind === 'append' && (
                <FieldDescription>
                  {t('One per line. Clearing removes only the added lines.')}
                </FieldDescription>
              )}
            </Field>
            {dirty && (
              <div className='bg-muted/40 flex min-w-0 flex-col gap-1 rounded-lg p-3 text-sm'>
                <span className='text-muted-foreground text-xs'>
                  {t('Previous value')}
                </span>
                <p className='max-h-28 overflow-y-auto [overflow-wrap:anywhere] whitespace-pre-wrap'>
                  {field.value || t('Empty')}
                </p>
              </div>
            )}
          </FieldGroup>
        </Dialog>
      )}
    </section>
  )
}
