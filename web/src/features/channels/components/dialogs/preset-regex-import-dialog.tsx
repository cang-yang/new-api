/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU
Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { useId, useMemo, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Switch } from '@/components/ui/switch'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

import type {
  RegexCopyReview,
  RegexSource,
} from '../../lib/preset-regex-upgrade'
import {
  editableRegexRulesSchema,
  preparePresetRegexCopies,
  regexReplacementGeneratesHtml,
  usesLocalRegexID,
  type EmbeddedRegexScript,
  type RegexConflict,
} from '../../lib/regex-rules'
import { PresetDisabledCopies } from '../preset-disabled-copies'
import { PresetRegexComparison } from '../preset-regex-comparison'

type Stage = 'receive' | 'send'

export function PresetRegexImportNotice(props: {
  added: number
  warnings: string[]
  skipped: string[]
}) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  const count = props.warnings.length + props.skipped.length
  if (!props.added && !count) return null
  return (
    <Alert role='status' className={count ? 'border-amber-500/50' : undefined}>
      <AlertDescription className='min-w-0 [overflow-wrap:anywhere]'>
        {props.added > 0 && (
          <p>
            {t(
              '{{count}} regex rules imported. Save the channel to apply them.',
              { count: props.added }
            )}
          </p>
        )}
        {count > 0 && (
          <Collapsible open={open} onOpenChange={setOpen} className='w-full'>
            <CollapsibleTrigger
              render={
                <Button
                  type='button'
                  variant='link'
                  size='sm'
                  className='h-auto max-w-full px-0 whitespace-normal max-sm:min-h-11'
                />
              }
            >
              {t('Warnings')} ·{' '}
              {formatNumber(
                count,
                toIntlLocale(i18n?.resolvedLanguage || i18n?.language)
              )}{' '}
              · {open ? t('Collapse') : t('View details')}
            </CollapsibleTrigger>
            <CollapsibleContent className='grid min-w-0 gap-2'>
              {props.warnings.length > 0 && (
                <p>
                  {t('Unsupported scripts were imported disabled: {{names}}', {
                    names: props.warnings.join(', '),
                  })}
                </p>
              )}
              {props.skipped.length > 0 && (
                <p>
                  {t('No supported direction. Not copied: {{names}}', {
                    names: props.skipped.join(', '),
                  })}
                </p>
              )}
            </CollapsibleContent>
          </Collapsible>
        )}
      </AlertDescription>
    </Alert>
  )
}

export function PresetRegexSourceDialog(props: {
  copies: RegexConflict[]
  source?: RegexSource
  config: Record<string, unknown>
  finalFocus: RefObject<HTMLButtonElement | null>
  onCancel: () => void
  onContinue: (source: RegexSource) => void
}) {
  const { t } = useTranslation()
  const [selected, setSelected] = useState(props.source)
  return (
    <ConfirmDialog
      open
      title={t('Compare regex sources')}
      desc={t('Source for all conflicts')}
      confirmText={t('Continue')}
      cancelBtnText={t('Cancel import')}
      disabled={!selected}
      finalFocus={props.finalFocus}
      onOpenChange={(open) => {
        if (!open) props.onCancel()
      }}
      handleConfirm={() => {
        if (selected) props.onContinue(selected)
      }}
      className='grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto] gap-3 data-[size=default]:max-w-[calc(100%-2rem)] data-[size=default]:sm:max-w-3xl [&_[data-slot=alert-dialog-footer]_button]:min-h-11'
    >
      <div className='min-h-0 min-w-0 overflow-y-auto overscroll-contain p-1'>
        <PresetRegexComparison
          config={{ ...props.config, regex_conflict_source: selected }}
          copies={props.copies}
          onSelect={setSelected}
        />
      </div>
    </ConfirmDialog>
  )
}

export function PresetRegexImportDialog({
  scripts,
  currentValue = '',
  sourcePresetID,
  review,
  source,
  onCompare,
  finalFocus,
  onClose,
  onImport,
}: {
  scripts: unknown[]
  currentValue?: string
  sourcePresetID?: string
  review?: RegexCopyReview
  source?: RegexSource
  onCompare?: () => void
  finalFocus?: RefObject<HTMLButtonElement | null>
  onClose: () => void
  onImport: (stages: Stage[], reuse: boolean) => void
}) {
  const { t, i18n } = useTranslation()
  const base = useId()
  const [expanded, setExpanded] = useState(false)
  const copies = review ? [...review.linked, ...review.separate] : []
  const exceptions = review
    ? [
        ...review.separate,
        ...review.linked.filter(
          (copy) =>
            review.changed.has(copy.id) || review.recovered?.has(copy.id)
        ),
      ]
    : []
  const compact = copies.length > 6 && exceptions.length < copies.length
  const shown = compact && !expanded ? exceptions : copies
  const reviewing = !!review || !!onCompare
  const [receive, setReceive] = useState(!reviewing)
  const [send, setSend] = useState(false)
  const [choice, setChoice] = useState('')
  const reuse = choice === 'reuse'
  const pending = !!review?.linked.length && !choice
  const locale = toIntlLocale(i18n?.resolvedLanguage || i18n?.language)
  const preview = useMemo(() => {
    try {
      return preparePresetRegexCopies(currentValue, scripts, sourcePresetID)
    } catch (error) {
      if (
        error instanceof Error &&
        error.message ===
          'Existing regex configuration cannot be merged safely.'
      ) {
        return 'merge'
      }
      return 'invalid'
    }
  }, [currentValue, scripts, sourcePresetID])
  const plan = typeof preview === 'string' ? undefined : preview
  const available = (plan?.available ?? []).filter(
    (rule) =>
      !reuse ||
      !review?.linked.some(
        (copy) =>
          copy.source_script_id === rule.source_script_id &&
          copy.stage === rule.stage
      )
  )
  const receiveRules = available.filter((rule) => rule.stage === 'receive')
  const sendRules = available.filter((rule) => rule.stage === 'send')
  const includeReceive = receive && receiveRules.length > 0
  const includeSend = send && sendRules.length > 0
  const selected = available.filter((rule) =>
    rule.stage === 'receive' ? includeReceive : includeSend
  )
  const disabledCopies = selected.filter((rule) => rule.disabled)
  const exceedsLimit =
    plan &&
    selected.length > 0 &&
    !editableRegexRulesSchema.safeParse({
      ...plan.current,
      rules: [...plan.current.rules, ...selected],
    }).success
  const canChoose = !reviewing && available.length > 0
  let confirmation = t('Only import preset')
  if (reviewing) confirmation = t('Apply to channel')
  else if (canChoose) confirmation = t('Import regex rules')
  const html = receiveRules.some((rule) =>
    regexReplacementGeneratesHtml(rule.replacement)
  )

  return (
    <ConfirmDialog
      open
      finalFocus={finalFocus}
      className='grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto] gap-3 data-[size=default]:max-w-[calc(100%-2rem)] data-[size=default]:sm:max-w-xl [&_[data-slot=alert-dialog-footer]_button]:h-auto [&_[data-slot=alert-dialog-footer]_button]:min-h-11 [&_[data-slot=alert-dialog-footer]_button]:max-w-full [&_[data-slot=alert-dialog-footer]_button]:whitespace-normal sm:[&_[data-slot=alert-dialog-footer]_button]:min-w-0 sm:[&_[data-slot=alert-dialog-footer]_button]:shrink'
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={
        review ? t('Review copied rules') : t('Import embedded regex scripts?')
      }
      desc={t('Save the channel to make these changes take effect.')}
      cancelBtnText={t('Cancel import')}
      secondaryAction={
        canChoose && (
          <Button
            type='button'
            variant='outline'
            onClick={() => onImport([], false)}
          >
            {t('Only import preset')}
          </Button>
        )
      }
      confirmText={confirmation}
      disabled={pending || exceedsLimit || (canChoose && !selected.length)}
      handleConfirm={() =>
        onImport(
          [
            ...(includeReceive ? (['receive'] as const) : []),
            ...(includeSend ? (['send'] as const) : []),
          ],
          reuse
        )
      }
    >
      <FieldGroup className='min-h-0 min-w-0 gap-3 overflow-y-auto overscroll-contain p-1'>
        {plan &&
          scripts.some((script) =>
            usesLocalRegexID(script as EmbeddedRegexScript)
          ) && (
            <Alert role='status'>
              <AlertDescription>
                {t(
                  'Local IDs link these rules to the channel. The original preset is unchanged.'
                )}
              </AlertDescription>
            </Alert>
          )}
        {onCompare && (
          <div className='flex min-w-0 flex-wrap items-center justify-between gap-1'>
            <span className='text-sm'>
              {t('Source')}: {source === 'tavern' ? 'SillyTavern' : 'SPreset'}
            </span>
            <Button
              type='button'
              variant='outline'
              className='h-auto min-h-11 max-w-full whitespace-normal'
              onClick={onCompare}
            >
              {t('Compare regex sources')}
            </Button>
          </div>
        )}
        {review && (
          <>
            {!!review.recovered?.size && (
              <Alert>
                <AlertDescription>
                  {t(
                    'Some older copies lost their links. Select Keep using channel copies to restore the marked links without changing their switches.'
                  )}
                </AlertDescription>
              </Alert>
            )}
            {!!review.linked.length && (
              <RadioGroup
                aria-label={t('Review copied rules')}
                value={choice}
                onValueChange={(value) => {
                  setChoice(String(value))
                  setReceive(false)
                  setSend(false)
                }}
              >
                {[
                  [
                    'reuse',
                    t('Keep using channel copies'),
                    t(
                      'Keep edits and switches. Channel copies take priority for matching models and directions.'
                    ),
                  ],
                  [
                    'separate',
                    t('Treat as a different preset'),
                    t(
                      'Both sets may run. Turning off a channel copy will not disable the new built-in rule.'
                    ),
                  ],
                ].map(([id, title, hint]) => (
                  <FieldLabel key={id} className='w-full min-w-0'>
                    <Field
                      orientation='horizontal'
                      className='min-h-11 min-w-0 flex-1'
                    >
                      <RadioGroupItem
                        value={id}
                        aria-labelledby={`${base}-${id}-label`}
                        aria-describedby={`${base}-${id}`}
                      />
                      <span className='flex min-w-0 flex-1 flex-col gap-1 [overflow-wrap:anywhere]'>
                        <span id={`${base}-${id}-label`}>{title}</span>
                        <span
                          className='text-muted-foreground text-xs font-normal'
                          id={`${base}-${id}`}
                        >
                          {hint}
                        </span>
                      </span>
                    </Field>
                  </FieldLabel>
                ))}
              </RadioGroup>
            )}
            {!!review.separate.length && (
              <Alert>
                <AlertDescription>
                  {t(
                    'Copies without a unique match stay independent. Check them for duplicate processing.'
                  )}
                </AlertDescription>
              </Alert>
            )}
            {compact && (
              <Button
                type='button'
                variant='outline'
                aria-expanded={expanded}
                aria-controls={`${base}-list`}
                className='h-auto min-h-11 max-w-full whitespace-normal'
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? t('Collapse') : t('View details')} ·{' '}
                {formatNumber(
                  copies.length,
                  toIntlLocale(i18n?.resolvedLanguage || i18n?.language)
                )}
              </Button>
            )}
            <ul
              id={`${base}-list`}
              className='flex flex-col gap-2 text-sm empty:hidden'
            >
              {shown.map((copy) => (
                <li
                  key={copy.id}
                  className='flex min-w-0 flex-wrap items-center gap-1.5'
                >
                  <span className='min-w-0 flex-1 basis-24 [overflow-wrap:anywhere]'>
                    {copy.name || copy.source_script_id}
                  </span>
                  <Badge variant='outline'>
                    {copy.stage === 'send'
                      ? t('Send-side rules')
                      : t('Receive-side rules')}
                  </Badge>
                  <Badge variant='secondary'>
                    {copy.disabled ? t('Disabled') : t('Enabled')}
                  </Badge>
                  {review.changed.has(copy.id) && (
                    <Badge variant='outline'>{t('Differs from file')}</Badge>
                  )}
                  {review.recovered?.has(copy.id) && choice !== 'separate' && (
                    <Badge variant='outline'>{t('Restore link')}</Badge>
                  )}
                  {(choice === 'separate' ||
                    review.separate.includes(copy)) && (
                    <Badge variant='secondary'>{t('Independent copy')}</Badge>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
        {!pending && plan && plan.existing > 0 && (
          <p className='text-muted-foreground text-sm'>
            {t('Already copied')} · {formatNumber(plan.existing, locale)}
          </p>
        )}
        {!pending && plan && plan.imported.skipped.length > 0 && (
          <Alert>
            <AlertDescription className='[overflow-wrap:anywhere]'>
              {t('No supported direction. Not copied: {{names}}', {
                names: plan.imported.skipped.join(', '),
              })}
            </AlertDescription>
          </Alert>
        )}
        {!pending && available.length > 0 && (
          <>
            <p className='text-muted-foreground text-sm'>
              {reviewing
                ? t(
                    'Copy additional rules to the channel? Leave both switches off to import only the preset.'
                  )
                : t(
                    'The preset is ready. Choose which embedded scripts to copy into this channel’s regex rules. Existing rules are kept; identical rules are not added twice.'
                  )}
            </p>
            <Field
              orientation='horizontal'
              className='min-w-0 gap-3 rounded-lg border px-3'
            >
              <Switch
                id={`${base}-receive`}
                aria-labelledby={`${base}-receive-label`}
                aria-describedby={`${base}-receive-help`}
                checked={includeReceive}
                disabled={receiveRules.length === 0}
                onCheckedChange={setReceive}
              />
              <FieldLabel
                htmlFor={`${base}-receive`}
                className='flex min-w-0 flex-1 cursor-pointer flex-col items-start gap-1 py-3'
              >
                <span className='sr-only' id={`${base}-receive-label`}>
                  {t('Import receive-side rules')}
                </span>
                <span className='flex flex-wrap items-center gap-2 text-sm font-medium'>
                  {t('Receive-side rules')}
                  <Badge variant='secondary'>
                    {formatNumber(receiveRules.length, locale)}
                  </Badge>
                </span>
                <span
                  id={`${base}-receive-help`}
                  className='text-muted-foreground text-xs font-normal'
                >
                  {t(
                    'Processes upstream reply content before returning it to the client. Applicable rules buffer streaming responses.'
                  )}
                </span>
              </FieldLabel>
            </Field>
            <Field
              orientation='horizontal'
              className='min-w-0 gap-3 rounded-lg border px-3'
            >
              <Switch
                id={`${base}-send`}
                aria-labelledby={`${base}-send-label`}
                aria-describedby={`${base}-send-help`}
                checked={includeSend}
                disabled={sendRules.length === 0}
                onCheckedChange={setSend}
              />
              <FieldLabel
                htmlFor={`${base}-send`}
                className='flex min-w-0 flex-1 cursor-pointer flex-col items-start gap-1 py-3'
              >
                <span className='sr-only' id={`${base}-send-label`}>
                  {t('Import send-side rules')}
                </span>
                <span className='flex flex-wrap items-center gap-2 text-sm font-medium'>
                  {t('Send-side rules')}
                  <Badge variant='secondary'>
                    {formatNumber(sendRules.length, locale)}
                  </Badge>
                </span>
                <span
                  id={`${base}-send-help`}
                  className='text-muted-foreground text-xs font-normal'
                >
                  {t(
                    'Processes outgoing messages. Each imported send rule can be enabled or disabled individually in the channel editor.'
                  )}
                </span>
              </FieldLabel>
            </Field>
            {selected.length > 0 && (
              <div
                role='status'
                className='flex flex-wrap items-center gap-x-3 gap-y-1 text-sm'
              >
                <strong>
                  {t('New copies')} · {formatNumber(selected.length, locale)}
                </strong>
                <span>
                  {t('Enabled')} ·{' '}
                  {formatNumber(
                    selected.length - disabledCopies.length,
                    locale
                  )}
                </span>
                <span>
                  {t('Disabled')} ·{' '}
                  {formatNumber(disabledCopies.length, locale)}
                </span>
              </div>
            )}
            {plan && disabledCopies.length > 0 && (
              <Collapsible>
                <CollapsibleTrigger
                  render={
                    <Button
                      type='button'
                      variant='outline'
                      className='h-auto min-h-11 w-full whitespace-normal'
                    />
                  }
                >
                  {t('Disabled copies')} ·{' '}
                  {formatNumber(disabledCopies.length, locale)}
                </CollapsibleTrigger>
                <CollapsibleContent className='grid min-w-0 gap-2 py-2 text-xs'>
                  <PresetDisabledCopies
                    key={`${includeSend}:${includeReceive}:${choice}`}
                    rules={disabledCopies}
                    imported={plan.imported}
                    total={selected.length}
                  />
                </CollapsibleContent>
              </Collapsible>
            )}
            {includeReceive && html && (
              <Alert>
                <AlertDescription>
                  {t(
                    'Some response rules generate HTML. The API returns that HTML as text; it does not render it. Review the imported rules if your client expects plain text.'
                  )}
                </AlertDescription>
              </Alert>
            )}
          </>
        )}
        {exceedsLimit && (
          <Alert variant='destructive'>
            <AlertDescription>
              {t('Regex import exceeds rule count or text size limits.')}
            </AlertDescription>
          </Alert>
        )}
        {!plan && (
          <Alert variant='destructive'>
            <AlertDescription>
              {preview === 'merge'
                ? t('Existing regex configuration cannot be merged safely.')
                : t('Invalid SillyTavern regex script')}
            </AlertDescription>
          </Alert>
        )}
      </FieldGroup>
    </ConfirmDialog>
  )
}
