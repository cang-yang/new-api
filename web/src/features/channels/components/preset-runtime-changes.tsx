import { useTranslation } from 'react-i18next'

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'

import type { RuntimeChange } from '../lib/preset-runtime-upgrade'

export function PresetRuntimeChanges(props: {
  changes: RuntimeChange[]
  review?: boolean
}) {
  const { t } = useTranslation()
  if (!props.changes.length) return null
  const labels: Record<RuntimeChange['step'], string> = {
    spreset: 'SPreset',
    history: t('History merging'),
    request: t('Request processing'),
    reply: t('Output processing'),
    tools: t('Tool definitions'),
    consume: t('Tool reply extraction'),
    formatter: t('Tool call formatter'),
    helper: t('Bundled script files'),
    order: t('Script order'),
    modules: t('Script modules'),
  }
  const status = {
    enabled: t('Enabled'),
    disabled: t('Disabled'),
    changed: t('Changed'),
    missing: t('Missing'),
  }
  return (
    <Alert
      role='region'
      aria-label={t('Processing changes')}
      className='min-w-0 grid-cols-[minmax(0,1fr)] gap-2 [overflow-wrap:anywhere]'
    >
      <AlertTitle>{t('Processing changes')}</AlertTitle>
      <ul className='flex min-w-0 flex-col gap-1.5'>
        {props.changes.map((item) => (
          <li
            key={`${item.step}:${item.id ?? ''}`}
            className='flex min-w-0 flex-wrap items-center justify-between gap-2'
          >
            <span className='min-w-0 flex-1'>
              {labels[item.step]}
              {item.name && <> · {item.name}</>}
              {item.id && item.id !== item.name && (
                <span className='text-muted-foreground'> · {item.id}</span>
              )}
            </span>
            <Badge
              variant={item.state === 'missing' ? 'destructive' : 'secondary'}
            >
              {status[item.state]}
            </Badge>
          </li>
        ))}
      </ul>
      <AlertDescription>
        {props.review
          ? t(
              'Applying starts a sample check. Live requests change only after you save the channel.'
            )
          : t('These are configuration changes, not execution results.')}
      </AlertDescription>
    </Alert>
  )
}
