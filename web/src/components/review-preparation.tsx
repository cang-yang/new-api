import { useTranslation } from 'react-i18next'

import { RuleCheck } from '@/components/rule-check'
import { Badge } from '@/components/ui/badge'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

type Step = { order: number; status: string; matches: number }
export type ReviewDecision = {
  characters: number
  matches?: boolean[]
  preparation?: {
    mode: string
    conditions: number
    draft?: Step[]
    material?: Step[]
    stopped_at?: string
    empty?: boolean
  }
}

export function ReviewPreparation({
  decision,
  names,
}: {
  decision: ReviewDecision
  names?: { draft: { name?: string }[]; material: { name?: string }[] }
}) {
  const { t, i18n } = useTranslation()
  const trace = decision.preparation
  if (!trace) return null
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const number = (n: number) => formatNumber(n, locale)
  const stages = {
    draft: t('Draft regex rules'),
    material: t('Review message regex rules'),
    capture: t('Passage selection'),
    conditions: t('Conditions'),
    target: t('Replace selected passage'),
  }
  const mode = {
    always: t('All eligible replies'),
    all: t('Match all conditions'),
    any: t('Match any condition'),
  }
  const stopped = trace.stopped_at
  const evaluated = !stopped || stopped === 'conditions' || stopped === 'target'
  const count =
    Number.isInteger(trace.conditions) &&
    trace.conditions >= 0 &&
    trace.conditions <= 16
      ? trace.conditions
      : 0
  return (
    <section
      aria-label={t('Review preparation')}
      className='flex min-w-0 flex-col gap-3 text-sm [overflow-wrap:anywhere]'
    >
      <p className='text-muted-foreground'>
        {t(
          'Review rules only change the copy for B. Skipping review or falling back keeps A’s client reply.'
        )}
      </p>
      {stopped && Object.hasOwn(stages, stopped) && (
        <p className='font-medium'>
          {t('Stopped at: {{stage}}', {
            stage: stages[stopped as keyof typeof stages],
          })}
        </p>
      )}
      {trace.empty && <p>{t('The review copy was empty after this step.')}</p>}
      {(['draft', 'material'] as const).map((stage) => {
        const rows = trace[stage]
        if (!Array.isArray(rows)) return null
        // Only the editor can associate rule names from its own preview.
        const rules = rows.slice(0, 16).flatMap((row) =>
          row && Number.isInteger(row.order)
            ? [
                {
                  order: row.order,
                  status: row.status,
                  matches: row.matches,
                  name: names?.[stage][row.order - 1]?.name || undefined,
                },
              ]
            : []
        )
        return <RuleCheck key={stage} reviewStage={stage} value={{ rules }} />
      })}
      <div className='flex min-w-0 flex-col gap-2 rounded-lg border p-3'>
        <div className='flex flex-wrap items-center justify-between gap-2'>
          <h4 className='font-medium'>
            {Object.hasOwn(mode, trace.mode)
              ? mode[trace.mode as keyof typeof mode]
              : t('Conditions')}
          </h4>
          {evaluated && Number.isSafeInteger(decision.characters) && (
            <span className='tabular-nums'>
              {t('Character count')}: {number(decision.characters)}
            </span>
          )}
          {!evaluated && <Badge variant='outline'>{t('Not checked')}</Badge>}
        </div>
        {count > 0 && (
          <ol className='flex flex-wrap gap-2'>
            {Array.from({ length: count }, (_, i) => {
              const matched = decision.matches?.[i]
              let result = t('Not checked')
              if (
                stopped === 'conditions' &&
                i === (decision.matches?.length ?? 0)
              ) {
                result = t('Failed')
              }
              if (typeof matched === 'boolean') {
                result = matched ? t('Matched') : t('Not matched')
              }
              return (
                <li key={i} className='flex flex-wrap items-center gap-2'>
                  {t('Condition {{path}}', { path: number(i + 1) })}
                  <Badge variant={matched ? 'secondary' : 'outline'}>
                    {result}
                  </Badge>
                </li>
              )
            })}
          </ol>
        )}
      </div>
    </section>
  )
}
