import { useTranslation } from 'react-i18next'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

import { presetRecord } from '../lib/preset-script-preparation'
import { scriptCopies, type RegexOwnership } from '../lib/regex-ownership'
import type { RegexConflict } from '../lib/regex-rules'
import { presetRegexScope, type PresetRegex } from '../lib/sillytavern-editor'
import { ChannelCopies } from './regex-ownership'

const sources = ['tavern', 'spreset'] as const
const labels = { tavern: 'SillyTavern', spreset: 'SPreset' }

export function RegexScope(props: { rule: PresetRegex }) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n?.resolvedLanguage || i18n?.language)
  const rule = props.rule
  if (rule.markdownOnly && !rule.promptOnly) {
    return <span>{t('Tavern display only · not run on API messages')}</span>
  }
  if (rule.emptyPattern) return <span>{t('Empty pattern · not run')}</span>
  if (!rule.sendSide && !rule.responseSide) {
    return <span>{t('Unsupported placement · preserved only')}</span>
  }
  const roles = []
  if (rule.roles.includes(1)) roles.push(t('User message'))
  if (rule.roles.includes(2)) roles.push(t('Assistant message'))
  const scope = []
  if (rule.sendSide) scope.push(`${t('Send')}: ${roles.join(' / ')}`)
  if (rule.minDepth !== undefined) {
    scope.push(`${t('Minimum depth')}: ${formatNumber(rule.minDepth, locale)}`)
  }
  if (rule.maxDepth !== undefined) {
    scope.push(`${t('Maximum depth')}: ${formatNumber(rule.maxDepth, locale)}`)
  }
  if (rule.responseSide) scope.push(t('Receive'))
  return (
    <div className='flex flex-wrap gap-x-2 gap-y-1'>
      {scope.map((item) => (
        <span key={item}>{item}</span>
      ))}
      {rule.excludesReply && <span>{t('Excludes the current reply')}</span>}
    </div>
  )
}

function ChangedFields(props: { pair: RegexConflict; name: string }) {
  const { t } = useTranslation()
  return (
    <Collapsible>
      <CollapsibleTrigger
        aria-label={`${t('Compare JSON fields')} · ${props.name}`}
        render={
          <Button
            type='button'
            size='sm'
            className='h-auto max-w-full whitespace-normal max-sm:min-h-11'
            variant='link'
          />
        }
      >
        {t('Compare JSON fields')}
      </CollapsibleTrigger>
      <CollapsibleContent className='grid gap-2'>
        {props.pair.fields.map((key) => (
          <div key={key} className='grid min-w-0 gap-1 text-xs sm:grid-cols-2'>
            <code className='font-medium sm:col-span-2'>{key}</code>
            {sources.map((source) => {
              const raw = presetRecord(props.pair[source])
              return (
                <div key={source} className='bg-muted min-w-0 rounded-md p-2'>
                  <span>{labels[source]}</span>
                  <pre
                    tabIndex={0}
                    className='mt-1 max-h-40 overflow-auto font-mono whitespace-pre-wrap'
                  >
                    {Object.hasOwn(raw, key)
                      ? JSON.stringify(raw[key], null, 2)
                      : t('Missing')}
                  </pre>
                </div>
              )
            })}
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
  )
}

export function PresetRegexComparison(props: {
  owner?: RegexOwnership
  copies: RegexConflict[]
  config: Record<string, unknown>
  disabled?: boolean
  onSelect: (value: (typeof sources)[number]) => void
}) {
  const { t } = useTranslation()
  const config = props.config
  const source = config.regex_conflict_source
  const overrides = presetRecord(config.regex_overrides)
  const selected =
    source === 'tavern' || source === 'spreset' ? source : undefined
  return (
    <section
      aria-label={t('Compare regex sources')}
      className='grid min-w-0 gap-3 rounded-xl border p-3 text-sm [overflow-wrap:anywhere]'
    >
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <h4 className='font-semibold'>
          {t('Different copies of the same regex')}
        </h4>
        <ToggleGroup
          aria-label={t('Source for all conflicts')}
          variant='outline'
          disabled={props.disabled}
          value={selected ? [selected] : []}
          onValueChange={(values) => {
            const value = values[0]
            if (value === 'tavern' || value === 'spreset') {
              props.onSelect(value)
            }
          }}
        >
          {sources.map((key) => (
            <ToggleGroupItem
              key={key}
              value={key}
              className='min-h-11 decoration-2 underline-offset-4 aria-pressed:underline'
            >
              {labels[key]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      <p className='text-muted-foreground text-xs leading-relaxed'>
        {t(
          'One source applies to all conflicts. Both originals, your overrides and the send and receive switches are kept.'
        )}
      </p>
      <div role='status' className='flex flex-wrap gap-x-4 gap-y-1 text-xs'>
        <strong>
          {t('Source')}: {selected ? labels[selected] : t('Not set')}
        </strong>
        <span>
          {t('Send')}:{' '}
          {config.enable_send_regex === true ? t('Enabled') : t('Disabled')}
        </span>
        <span>
          {t('Receive')}:{' '}
          {config.enable_embedded_regex === true ? t('Enabled') : t('Disabled')}
        </span>
      </div>
      {props.copies.map((pair) => {
        const name = pair.tavern.scriptName || pair.id
        return (
          <article key={pair.id} className='grid min-w-0 gap-1'>
            <h5 className='font-medium'>{name}</h5>
            <div className='grid min-w-0 gap-2 sm:grid-cols-2'>
              {sources.map((key) => {
                const raw = pair[key]
                const rule = presetRegexScope(raw, overrides)
                const copies = scriptCopies(props.owner, rule)
                const covered = (stage: string) =>
                  props.owner?.full &&
                  copies.some(({ rule }) => rule.stage === stage)
                const directions = []
                if (
                  rule.enabled &&
                  rule.sendSide &&
                  !covered('send') &&
                  config.enable_send_regex === true
                ) {
                  directions.push(t('Send'))
                }
                if (
                  rule.enabled &&
                  rule.responseSide &&
                  !covered('receive') &&
                  config.enable_embedded_regex === true
                ) {
                  directions.push(t('Receive'))
                }
                return (
                  <div
                    key={key}
                    className='bg-muted/50 grid min-w-0 content-start gap-1 rounded-lg p-2 text-xs'
                  >
                    <div className='flex flex-wrap items-center gap-2'>
                      <Badge variant={selected === key ? 'default' : 'outline'}>
                        {labels[key]}
                      </Badge>
                      <span>
                        {t('Default')}:{' '}
                        {raw.disabled ? t('Disabled') : t('Enabled')}
                      </span>
                      {rule.overridden && (
                        <strong>
                          {t('Override')}:{' '}
                          {rule.enabled ? t('Enabled') : t('Disabled')}
                        </strong>
                      )}
                    </div>
                    {name !== rule.name && <span>{rule.name}</span>}
                    <RegexScope rule={rule} />
                    {(rule.sendSide || rule.responseSide) && (
                      <strong>
                        {t('With current switches')}:{' '}
                        {directions.join(' / ') || t('None')}
                      </strong>
                    )}
                    <ChannelCopies owner={props.owner} copies={copies} />
                    {rule.generatesHtml && (
                      <span>{t('May generate HTML')}</span>
                    )}
                  </div>
                )
              })}
            </div>
            <ChangedFields pair={pair} name={name} />
          </article>
        )
      })}
    </section>
  )
}
