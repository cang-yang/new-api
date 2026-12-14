import { useTranslation } from 'react-i18next'

import { Badge } from '@/components/ui/badge'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

import {
  scriptCopies,
  type RegexOwnership,
  type channelOwnership,
} from '../lib/regex-ownership'
import type { RegexRule } from '../lib/regex-rules'
import type { PresetRegex } from '../lib/sillytavern-editor'

export function OwnershipNote() {
  const { t } = useTranslation()
  return (
    <p className='text-muted-foreground text-xs leading-relaxed'>
      {t(
        'For linked directions and models, use Edit regex. Disabling a channel copy does not switch back to the embedded rule.'
      )}
    </p>
  )
}

function Scope({ owner }: { owner: RegexOwnership }) {
  const { t } = useTranslation()
  return (
    <>
      <span>
        {owner.models.length
          ? `${t('Models')}: ${owner.models.join(', ')}`
          : t('All models')}
      </span>
      {owner.legacy && <Badge variant='outline'>{t('Legacy link')}</Badge>}
    </>
  )
}

export function ChannelCopies(props: {
  owner?: RegexOwnership
  script?: PresetRegex
  copies?: RegexOwnership['copies']
}) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n?.resolvedLanguage || i18n?.language)
  const { owner } = props
  if (!owner) return null
  const copies = props.script ? scriptCopies(owner, props.script) : props.copies
  if (!copies?.length) return null
  return (
    <div className='bg-muted/50 grid min-w-0 gap-1 rounded-md p-2 text-xs [overflow-wrap:anywhere]'>
      <div className='flex flex-wrap items-center gap-x-2 gap-y-1'>
        <strong>{t('Managed by the channel copy')}</strong>
        <Scope owner={owner} />
      </div>
      <div className='grid max-h-36 gap-1 overflow-y-auto'>
        {copies.map(({ rule, position }) => {
          const send = rule.stage === 'send'
          let status = rule.disabled ? t('Disabled') : t('Enabled')
          if (send && owner.sendOff) status = t('Send rules are off')
          return (
            <span key={rule.id}>
              {send ? t('Send') : t('Receive')} · #
              {formatNumber(position, locale)} {rule.name || t('Regex rule')} ·{' '}
              {status}
            </span>
          )
        })}
      </div>
    </div>
  )
}

export type ChannelLinks = ReturnType<typeof channelOwnership>

export function PresetLink({
  rule,
  links,
}: {
  rule: RegexRule
  links: ChannelLinks
}) {
  const { t } = useTranslation()
  if (!links || !rule.source_script_id) return null
  const name = links.linked.get(rule.id)
  if (
    links.owner?.copies.some((copy) => copy.rule.id === rule.id) &&
    links.unresolved.includes(rule.source_script_id)
  ) {
    return (
      <span className='text-xs'>{t('Different copies of the same regex')}</span>
    )
  }
  if (!name || !links.owner) {
    return (
      <span className='text-muted-foreground text-xs'>
        {t('Independent copy')}
      </span>
    )
  }
  return (
    <div className='flex min-w-0 flex-wrap items-center gap-2 text-xs [overflow-wrap:anywhere]'>
      <strong>
        {rule.stage === 'send' ? t('Send') : t('Receive')} ·{' '}
        {t('Embedded regex scripts')}: {name}
      </strong>
      <Scope owner={links.owner} />
      {rule.stage === 'send' && links.owner.sendOff && (
        <span>{t('Send rules are off')}</span>
      )}
    </div>
  )
}
