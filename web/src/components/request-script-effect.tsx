import { useTranslation } from 'react-i18next'

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'

export function RequestScriptEffect({
  value,
  sample = false,
}: {
  value: unknown
  sample?: boolean
}) {
  const { t } = useTranslation()
  // Older records used script initialization as a proxy for hook execution.
  // Only the complete stage observation supports these claims.
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { hook_ran, messages_changed, options_changed, limited } =
    value as Record<string, unknown>
  if (
    typeof hook_ran !== 'boolean' ||
    typeof messages_changed !== 'boolean' ||
    typeof options_changed !== 'boolean' ||
    typeof limited !== 'boolean'
  ) {
    return null
  }
  return (
    <Alert role='status' className='min-w-0 [overflow-wrap:anywhere]'>
      <AlertTitle>
        {sample ? t('Sample request') : t('Request script stage')}
      </AlertTitle>
      <AlertDescription className='flex min-w-0 flex-wrap gap-x-2 gap-y-1'>
        <span>
          {hook_ran
            ? t('Request callback ran.')
            : t('No request callback ran.')}
        </span>
        {messages_changed && <span>{t('Messages changed.')}</span>}
        {options_changed && (
          <span>{t('Tools or request settings changed.')}</span>
        )}
        {!messages_changed && !options_changed && (
          <span>
            {t('Messages, tools and request settings stayed the same.')}
          </span>
        )}
        {limited && (
          <span className='text-foreground font-medium'>
            {t('The request script caught an unsupported operation.')}
          </span>
        )}
      </AlertDescription>
    </Alert>
  )
}
