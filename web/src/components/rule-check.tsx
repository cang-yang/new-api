import { useTranslation } from 'react-i18next'

import { Badge } from '@/components/ui/badge'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'
import { getServerErrorSources } from '@/lib/server-error-message'

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function RuleCheck(props: {
  value?: unknown
  error?: unknown
  receive?: boolean
  reviewStage?: 'draft' | 'material'
}) {
  const { t, i18n } = useTranslation()
  const field = props.receive ? 'receive_rules' : 'send_rules'
  let title = props.receive ? t('Receive-side rules') : t('Send-side rules')
  if (props.reviewStage) {
    title =
      props.reviewStage === 'draft'
        ? t('Draft regex rules')
        : t('Review message regex rules')
  }
  const report = asRecord(
    props.value ??
      getServerErrorSources(props.error).find((s) => s[field])?.[field]
  )
  const rules = Array.isArray(report.rules) ? report.rules.map(asRecord) : []
  const counts = asRecord(report.text)
  if (
    !rules.length &&
    counts.input === undefined &&
    !report.preset_disabled &&
    !report.rolled_back &&
    !report.checkpoint &&
    !report.stopped
  ) {
    return null
  }
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const number = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      ? formatNumber(value, locale)
      : '—'
  const outcomes: Record<string, string> = {
    changed: t('Changed'),
    matched: t('Matched without changes'),
    no_match: t('No match'),
    owned: t('Managed by the channel copy'),
    off: t('Send rules are off'),
    disabled: t('Disabled'),
    role: t('Role excluded'),
    depth: t('Depth excluded'),
    model: t('Model excluded'),
    invalid: t('Invalid data'),
    failed: t('Failed'),
    required: t('Required match missing'),
    not_run: t('Not checked'),
    no_text: t('No eligible text'),
    structured: t('No JSON fields selected.'),
    unsupported: t('Unsupported preset macro'),
  }
  const stages = [
    [t('Input'), counts.input],
    [t('After send rules'), counts.filtered],
    [t('Prompt assembly'), counts.assembled],
    [t('Final messages'), counts.final],
  ] as const
  const discarded = !!report.stopped || !!report.rolled_back
  let fallbackLabel = t('Reverted')
  if (report.checkpoint === 'empty') fallbackLabel = t('Empty')
  if (report.checkpoint === 'before_receive') fallbackLabel = t('fallback')
  return (
    <section
      aria-label={title}
      className='flex min-w-0 flex-col gap-3 rounded-lg border p-3 text-sm'
    >
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <h4 className='font-medium'>{title}</h4>
        {typeof report.total === 'number' && report.total > rules.length && (
          <Badge variant='warning'>
            {number(rules.length)} / {number(report.total)}
          </Badge>
        )}
        {discarded && (
          <Badge variant='warning'>
            {report.stopped ? t('Failed') : fallbackLabel}
          </Badge>
        )}
      </div>
      {report.reason === 'unsupported_macro' &&
        !rules.some((r) => r.status === 'unsupported') && (
          <p>{t('Unsupported preset macro')}</p>
        )}
      {(report.reason === 'result_contract_invalid' ||
        report.validation_failed === true) && (
        <p>{t('Reply failed validation.')}</p>
      )}
      {report.checkpoint === 'before_receive' && (
        <p>{t('Kept the reply from before receive rules.')}</p>
      )}
      {report.checkpoint === 'empty' && <p>{t('Text cleared by policy.')}</p>}
      {report.explicit === true && (
        <p>{t('Using the chat history in the request context.')}</p>
      )}
      {counts.input !== undefined && !report.stopped && (
        <>
          <dl className='grid min-w-0 grid-cols-2 gap-2 md:grid-cols-4'>
            {stages.map(
              ([label, count]) =>
                count !== undefined && (
                  <div
                    key={label}
                    className='bg-muted/40 flex min-w-0 flex-col justify-between gap-1 rounded-md px-3 py-2'
                  >
                    <dt className='text-muted-foreground text-xs [overflow-wrap:anywhere]'>
                      {label}
                    </dt>
                    <dd className='font-medium tabular-nums'>
                      {number(count)}
                    </dd>
                  </div>
                )
            )}
          </dl>
          <p className='text-muted-foreground text-xs'>
            {t('Worldbook')}: {number(counts.worldbook)}
            {counts.final !== undefined &&
              ` · ${t('Tool descriptions')}: ${number(counts.tool_descriptions)}`}
            {' · '}
            {t('Separate counts, not proof of the source.')}
          </p>
        </>
      )}
      {report.preset_disabled === true && (
        <p>
          {t('Preset')} · {t('Send rules are off')}
        </p>
      )}
      {rules.length > 0 && (
        <>
          {discarded &&
            rules.some(
              (r) => Number(r.changed) > 0 || r.status === 'changed'
            ) && <p>{t('Intermediate steps (reverted)')}</p>}
          <ol
            className={
              props.reviewStage
                ? 'min-w-0 divide-y'
                : 'max-h-72 min-w-0 divide-y overflow-y-auto overscroll-contain'
            }
          >
            {rules.map((r, i) => {
              const status = String(r.status)
              const failed = [
                'invalid',
                'failed',
                'required',
                'unsupported',
              ].includes(status)
              let label = Object.hasOwn(outcomes, status)
                ? outcomes[status]
                : t('Not checked')
              if (discarded && status === 'changed') label = t('Reverted')
              const skipped =
                Number(r.role_skipped || 0) + Number(r.depth_skipped || 0)
              return (
                <li
                  key={`${r.source}:${r.order ?? i + 1}`}
                  className='flex min-w-0 flex-col gap-1 py-2'
                >
                  <div className='flex min-w-0 flex-wrap items-center gap-2'>
                    <span className='text-muted-foreground text-xs'>
                      {props.reviewStage
                        ? `${t('Rule')} ${number(r.order ?? i + 1)}`
                        : `${number(r.order ?? i + 1)} · ${r.source === 'preset' ? t('Preset') : t('Channel')}`}
                    </span>
                    {typeof r.name === 'string' && (
                      <span className='min-w-0 flex-1 basis-28 [overflow-wrap:anywhere]'>
                        {r.name}
                      </span>
                    )}
                    <Badge
                      className='h-auto max-w-full whitespace-normal'
                      variant={failed ? 'destructive' : 'outline'}
                    >
                      {label}
                    </Badge>
                    {props.reviewStage &&
                      ['matched', 'changed'].includes(status) && (
                        <span className='text-muted-foreground text-xs tabular-nums'>
                          {t('Matches: {{total}}', {
                            total: number(r.matches),
                          })}
                        </span>
                      )}
                  </div>
                  {Number(r.checked) > 0 && (
                    <p className='text-muted-foreground text-xs tabular-nums'>
                      {t(
                        'Checked {{fields}} text fields · {{matches}} matches · {{changed}} fields changed',
                        {
                          fields: number(r.checked),
                          matches: number(r.matches),
                          changed: number(r.changed),
                        }
                      )}
                      {skipped > 0 &&
                        ` · ${t('Role excluded')}: ${number(r.role_skipped ?? 0)} · ${t('Depth excluded')}: ${number(r.depth_skipped ?? 0)}`}
                    </p>
                  )}
                </li>
              )
            })}
          </ol>
        </>
      )}
    </section>
  )
}
