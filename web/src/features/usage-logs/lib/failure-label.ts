import type { TFunction } from 'i18next'

export function failureLabel(t: TFunction, category?: string) {
  switch (category) {
    case 'client_disconnected':
      return t('Client disconnected')
    case 'stream_timeout':
      return t('Stream timeout')
    case 'incomplete_stream':
      return t('Stream did not complete successfully')
    case 'invalid_response':
      return t('Invalid response')
    case 'empty_response':
      return t('Empty response')
    case 'input_limit':
      return t('Input limit exceeded')
    case 'response_rule':
      return t('Response rule')
    case 'tool_call':
      return t('Tool call error')
    case 'safety':
      return t('Safety rejection')
    case 'quota':
      return t('Quota error')
    case 'adaptation':
      return t('Preparation failed')
    case 'routing':
      return t('No available channels')
    case 'timeout':
      return t('Request timeout')
    case 'channel_config':
      return t('Channel configuration error')
    case 'transport':
      return t('Connection error')
    case 'access':
      return t('Access denied')
    case 'rate_limit':
      return t('Rate limit')
    case 'not_found':
      return t('Not found')
    case 'invalid_input':
      return t('Invalid request')
    case 'gateway':
      return t('Gateway error')
    case 'upstream':
      return t('Upstream error')
    case 'service_error':
      return t('Service error')
    case 'success':
      return t('Success')
    default:
      return t('Request failed')
  }
}
