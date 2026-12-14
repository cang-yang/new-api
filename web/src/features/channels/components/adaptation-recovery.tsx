import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

import { getChannelAdaptation } from '../api'
import {
  changedAdaptationKeys,
  validAdaptationBundle,
  type AdaptationBundle,
} from '../lib/adaptation-lifecycle'
import { presetRecord } from '../lib/preset-script-preparation'
import type { RegexRulesConfig } from '../lib/regex-rules'
import { parsePresetEditor } from '../lib/sillytavern-editor'
import type { WorldbookConfig } from '../lib/worldbook'

function RecoveryValue(props: {
  bundle: AdaptationBundle
  field: keyof AdaptationBundle
}) {
  const { t, i18n } = useTranslation()
  if (props.field === 'adaptation_scope') {
    return props.bundle.adaptation_scope === 'plain_chat_only'
      ? t('Plain text chats only (recommended)')
      : t('All supported chat requests')
  }
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const value = props.bundle[props.field]
  if (value == null) return t('Not configured')
  if (props.field === 'worldbook') {
    const book = value as WorldbookConfig
    const entries = book.books.flatMap((b) => b.entries)
    const active = book.enabled
      ? book.books
          .filter((b) => b.enabled)
          .flatMap((b) => b.entries)
          .filter((e) => e.enabled)
      : []
    return (
      <>
        <span>
          {book.books.map((b) => b.name).join(' · ') || t('Worldbook')}
        </span>
        <span className='text-muted-foreground block text-xs'>
          {t('{{enabled}} of {{total}} entries enabled', {
            enabled: formatNumber(active.length, locale),
            total: formatNumber(entries.length, locale),
          })}
        </span>
      </>
    )
  }
  if (props.field === 'response_text_filter') {
    const filter = value as RegexRulesConfig
    if (filter.mode !== 'rules') return t('Regex')
    return (
      <>
        {(['send', 'receive'] as const).map((stage) => {
          const rules = filter.rules.filter((r) => r.stage === stage)
          if (!rules.length) return null
          const active =
            stage === 'send' && !filter.enable_send
              ? 0
              : rules.filter((r) => !r.disabled).length
          return (
            <span className='block' key={stage}>
              {stage === 'send' ? t('Send') : t('Receive')} ·{' '}
              {t('{{enabled}} of {{total}} rules enabled', {
                enabled: formatNumber(active, locale),
                total: formatNumber(rules.length, locale),
              })}
            </span>
          )
        })}
        {!filter.rules.length && t('Not configured')}
      </>
    )
  }
  const config = presetRecord(value)
  const parsed = parsePresetEditor(config)
  if (!parsed) return t('Not configured')
  const name = presetRecord(config.preset).name
  const title = [name, config.source_file_name].find(
    (v) => typeof v === 'string' && v.trim()
  )
  let runtime = t('No script runtime')
  if (config.script_runtime === 'spreset-v1') {
    runtime = t('Use preset settings (SPreset)')
  }
  if (config.script_runtime === 'tavern-v1') runtime = t('Run bundled scripts')
  return (
    <>
      <span>{typeof title === 'string' ? title : t('Unnamed preset')}</span>
      <span className='text-muted-foreground block text-xs'>
        {t('{{enabled}} of {{total}} entries enabled', {
          enabled: formatNumber(
            parsed.entries.filter((e) => e.enabled).length,
            locale
          ),
          total: formatNumber(parsed.entries.length, locale),
        })}
      </span>
      <span className='block text-xs'>{runtime}</span>
    </>
  )
}

export function AdaptationComparison(props: {
  current: AdaptationBundle
  next: AdaptationBundle
  changed: (keyof AdaptationBundle)[]
}) {
  const { t } = useTranslation()
  const labels = {
    adaptation_scope: t('When to use presets and reply rules'),
    worldbook: t('Worldbook'),
    sillytavern_preset: t('Preset'),
    response_text_filter: t('Regex rules'),
  }
  if (!props.changed.length) return <p role='status'>{t('No changes')}</p>
  return (
    <section
      aria-label={t('Review changes')}
      tabIndex={0}
      className='focus-visible:outline-ring min-h-20 min-w-0 overflow-y-auto overscroll-contain rounded-md'
    >
      <dl className='flex min-w-0 flex-col gap-3 text-sm'>
        {props.changed.map((key) => {
          let effect = t('Changed')
          if (key !== 'adaptation_scope') {
            if (props.next[key] == null) effect = t('Removed')
            else if (props.current[key] == null) effect = t('Added')
          }
          return (
            <div key={key} className='grid min-w-0 grid-cols-[1fr_auto] gap-2'>
              <dt className='font-medium'>{labels[key]}</dt>
              <dd className='text-muted-foreground'>{effect}</dd>
              <dd className='bg-muted col-span-2 grid min-w-0 grid-cols-2 gap-3 rounded-lg p-3 [overflow-wrap:anywhere]'>
                <div>
                  <p className='text-muted-foreground mb-1 text-xs'>
                    {t('Before')}
                  </p>
                  <RecoveryValue field={key} bundle={props.current} />
                </div>
                <div>
                  <p className='text-muted-foreground mb-1 text-xs'>
                    {t('After')}
                  </p>
                  <RecoveryValue field={key} bundle={props.next} />
                </div>
              </dd>
            </div>
          )
        })}
      </dl>
    </section>
  )
}

export function AdaptationRecovery(props: {
  id: number
  digest: string
  bundle: AdaptationBundle | null
  onLoad: (previous: AdaptationBundle) => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const query = useQuery({
    queryKey: ['channel-adaptation-previous', props.id, props.digest],
    queryFn: async () => {
      const state = await getChannelAdaptation(props.id)
      return { digest: state.base_digest, previous: state.previous }
    },
    enabled: open,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
    meta: { errorToast: false },
  })
  const previous = open ? query.data?.previous : null
  const changed =
    previous && props.bundle
      ? changedAdaptationKeys(props.bundle, previous)
      : []
  let message = ''
  if (query.isFetching) message = t('Loading...')
  else if (query.isError) message = t('Could not load adaptation versions')
  else if (query.data?.digest !== props.digest) {
    message = t(
      'Adaptation settings changed. Reload before saving; your changes have not been applied.'
    )
  } else if (!previous) message = t('No previous settings are available.')
  else if (!validAdaptationBundle(previous)) {
    message = t('Invalid adaptation package.')
  } else if (!changed.length) message = t('No changes')
  return (
    <>
      <Button
        type='button'
        variant='outline'
        disabled={!props.bundle}
        onClick={() => setOpen(true)}
      >
        {t('Restore previous settings')}
      </Button>
      {open && message && (
        <p role='status' className='flex basis-full items-center gap-2 text-sm'>
          {message}
          {query.isError && !query.isFetching && (
            <Button
              type='button'
              variant='outline'
              size='sm'
              onClick={() => void query.refetch()}
            >
              {t('Retry')}
            </Button>
          )}
          {!query.isFetching && (
            <Button
              type='button'
              variant='ghost'
              size='sm'
              onClick={() => setOpen(false)}
            >
              {t('Close')}
            </Button>
          )}
        </p>
      )}
      {open && !message && previous && props.bundle && (
        <ConfirmDialog
          open
          className='grid-rows-[auto_minmax(0,1fr)_auto] data-[size=default]:sm:max-w-lg'
          onOpenChange={setOpen}
          title={t('Restore previous settings')}
          desc={t(
            'Review what will change in this editor. Only saving the channel makes it live.'
          )}
          confirmText={t('Load into editor')}
          disabled={!props.bundle}
          handleConfirm={() => {
            if (!props.bundle) return
            props.onLoad(previous)
            setOpen(false)
          }}
        >
          <AdaptationComparison
            current={props.bundle}
            next={previous}
            changed={changed}
          />
        </ConfirmDialog>
      )}
    </>
  )
}
