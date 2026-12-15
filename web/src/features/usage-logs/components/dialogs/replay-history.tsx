import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { toIntlLocale } from '@/i18n/languages'

import { modeLabels } from '../../lib/audit-replay'
import type { AuditReplayReceipt, AuditReplayResult } from '../../types'

export function ReplayHistory(props: {
  rows: AuditReplayReceipt[]
  error: string
  busy: boolean
  loading: boolean
  refresh: () => void
  read: (id: number, compare?: boolean) => void
  result?: AuditReplayResult
  baseline?: AuditReplayResult
  clear: () => void
}) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  return (
    <section className='flex min-w-0 flex-col gap-2 border-t pt-2'>
      <div className='flex flex-wrap items-center gap-2'>
        <strong className='text-sm'>
          {t('Recent replay runs')} · {props.rows.length}
        </strong>
        <Button size='sm' variant='ghost' onClick={props.refresh}>
          {t('Refresh history')}
        </Button>
        {props.baseline && (
          <Button size='sm' variant='outline' onClick={props.clear}>
            {t('Compare with original record')}
          </Button>
        )}
      </div>
      {props.error && <p role='alert'>{props.error}</p>}
      {props.loading && <p role='status'>{t('Loading...')}</p>}
      {!props.loading && !props.error && !props.rows.length && (
        <p className='text-muted-foreground text-xs'>{t('No runs yet')}</p>
      )}
      <div className='max-h-56 divide-y overflow-auto'>
        {props.rows.map((r) => (
          <div
            key={r.id}
            className='flex flex-wrap items-center gap-2 py-2 text-xs'
          >
            <Button
              size='sm'
              variant='outline'
              disabled={props.busy}
              onClick={() => props.read(r.id)}
              className='h-auto max-w-full py-1.5 break-all whitespace-normal'
            >
              #{r.id} · {t(modeLabels[r.mode])} {r.target_channel_name}{' '}
              {r.target_channel_id ? `#${r.target_channel_id}` : ''}{' '}
              {r.model_override}
            </Button>
            <span>
              {r.state === 'executing' && Date.now() - r.consumed_at > 150000
                ? t('Outcome unknown')
                : t(r.state)}
              {r.response_status ? ` · HTTP ${r.response_status}` : ''}
            </span>
            <span className='text-muted-foreground'>
              {r.consumed_at
                ? new Date(r.consumed_at).toLocaleString(locale)
                : ''}
            </span>
            {props.result &&
              props.result.id !== r.id &&
              props.result.state !== 'executing' &&
              r.state !== 'executing' &&
              (r.mode === 'exact_upstream') ===
                (props.result.mode === 'exact_upstream') && (
                <Button
                  variant='link'
                  size='sm'
                  disabled={props.busy}
                  onClick={() => props.read(r.id, true)}
                >
                  {t('Use as baseline')}
                </Button>
              )}
          </div>
        ))}
      </div>
    </section>
  )
}
