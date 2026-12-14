import { useTranslation } from 'react-i18next'

import { StatusBadge } from '@/components/status-badge'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

// Both the live attempt snapshot and the draft preview carry counts only.
export function HistoryCheck(props: { value: unknown; status?: string }) {
  const { t, i18n } = useTranslation()
  if (!props.value || typeof props.value !== 'object') return null
  const data = props.value as Record<string, unknown>
  const status = props.status ?? data.status
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const number = (n: unknown) =>
    typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
      ? formatNumber(n, locale)
      : '—'
  const verified =
    status === 'completed' &&
    data.latest_input === 'exact' &&
    typeof data.inputs === 'number' &&
    data.inputs > 0 &&
    data.exact_inputs === data.inputs &&
    typeof data.replies === 'number' &&
    data.exact === data.replies
  let label = t('Unable to verify all turns')
  if (status === 'changed') label = t('Changed')
  if (verified) {
    label = t('Text matched')
  }
  return (
    <div className='flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums'>
      <StatusBadge
        label={label}
        variant={verified ? 'success' : 'warning'}
        size='sm'
        copyable={false}
      />
      {status === 'changed' && typeof data.changed_turn === 'number' && (
        <span>
          {t(
            data.changed_role === 'user'
              ? 'Input {{turn}}: {{before}} → {{after}} characters'
              : 'Reply {{turn}}: {{before}} → {{after}} characters',
            {
              turn: number(data.changed_turn),
              before: number(data.source_chars),
              after: number(data.result_chars),
            }
          )}
        </span>
      )}
      {typeof data.inputs === 'number' && (
        <span>
          {t('Inputs matched: {{exact}}/{{total}}', {
            exact: number(data.exact_inputs),
            total: number(data.inputs),
          })}
        </span>
      )}
      {typeof data.send_changes === 'number' && data.send_changes > 0 && (
        <span>
          {t('Send rules changed {{count}} messages', {
            count: data.send_changes,
          })}
        </span>
      )}
      {typeof data.preset_last_user_expansions === 'number' &&
        Number.isSafeInteger(data.preset_last_user_expansions) &&
        data.preset_last_user_expansions > 0 && (
          <span className='basis-full [overflow-wrap:anywhere]'>
            {t(
              'Preset macro expansions: lastUserMessage × {{times}} (not additional chat turns)',
              { times: number(data.preset_last_user_expansions) }
            )}
          </span>
        )}
      {data.change_stage === 'script' && <span>{t('Preset script')}</span>}
      {data.change_stage === 'assembly' && <span>{t('Prompt assembly')}</span>}
      {data.change_stage === 'macro' && <span>{t('Macro expansion')}</span>}
      <span>
        {t('Replies matched: {{exact}}/{{total}} · Via tools: {{tools}}', {
          exact: number(data.exact),
          total: number(data.replies),
          tools: number(data.tool_replies),
        })}
      </span>
      <span>
        {data.latest_input === 'exact'
          ? t('Latest input matched')
          : t('Latest input not verified')}
      </span>
    </div>
  )
}
