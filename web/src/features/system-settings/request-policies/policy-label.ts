import type { TFunction } from 'i18next'

// Labels for the decision events recorded by the backend request policy state
// (reasons, sources and health), the session behaviors, and the auto-disable
// sources reported by the channel operations summary.
export function policyLabel(
  t: TFunction,
  value: string,
  source?: string
): string {
  switch (value) {
    case 'channel_retry_off':
      return t('Never retry')
    case 'recovery_same':
      return t('Retry this channel')
    case 'recovery_target':
      return t('Selected backup')
    case 'recovery_auto':
      return t('Try another channel')
    case 'recovery_wait_limit':
      return t('Wait limit reached')
    case 'recovery_stop':
      return t('Stop Retry')
    case 'recovery_unmatched':
      return t('No matching rule')
    case 'downstream_started':
      return t('Delivery already started')
    case 'client_canceled':
      return t('Client disconnected')
    case 'client':
      return t('Client')
    case 'no_eligible_backup':
      return t('No eligible backup channel')
    case 'stream_not_checked':
      return t('Streaming response was not checked')
    case 'content':
      return t('Content failover')
    case 'content_rule_matched':
      return t('Rule matched')
    case 'upstream_matched':
      return t('Matched the upstream response')
    case 'final_matched':
      return t('Matched the response before delivery')
    case 'channel_model_cooling':
      return t('This channel is cooling down for this model')
    case 'cooldown_store_unavailable':
      return t(
        'Shared cooldown is unavailable; request-level failover remains active'
      )
    case 'observe':
      return t('Observe only')
    case 'cooldown':
      return t('Cooldown')
    case 'response_not_replayable':
      return t('This response cannot be replayed')
    case 'check_busy':
    case 'upstream_regex_incomplete':
    case 'final_regex_incomplete':
      return t('Regex time limit reached; rule skipped.')
    case 'upstream_unavailable':
    case 'final_unavailable':
      return t('Complete response unavailable for inspection')
    case 'upstream_failure':
      return t('Upstream request failed')
    case 'request_failed':
      return t('Request failed')
    case 'task_failed':
      return t('Task failed')
    case 'strict_session':
      return t('Session behavior prevents switching channels')
    case 'attempt_budget_exhausted':
      return t('Total attempt budget exhausted')
    case 'channel_error':
      return t('Channel error')
    case 'unrecognized_status':
      return t('Unrecognized status code')
    case 'task_accepted':
      return t('The task was accepted; submission cannot be replayed')
    case 'pinned_channel':
      return t('Fixed channel constraint')
    case 'local_rejection':
      return t('Request rejected locally')
    case 'non_retryable_error':
    case 'system_retry_exclusion':
      return t('System retry exclusion')
    case 'status_not_retryable':
      return t('Status is outside the retry rules')
    case 'retry_status_matched':
      return t('Status matches the retry rules')
    case 'session_rule_matched':
      return t('Session rule matched')
    case 'channel_selected':
      return t('Channel selected')
    case 'request_completed':
      // Upstream accounting is recorded before local reply processing finishes.
      // It is not proof that a valid response reached the client.
      if (source === 'upstream') return t('Upstream response received')
      return t('Request completed')
    case 'stream_not_successful':
      return t('Stream did not complete successfully')
    case 'channel':
      return t('Channel')
    case 'global':
      return t('Global default')
    case 'global_and_channel':
      return t('Global and channel settings')
    case 'session_rule':
      return t('Session rule')
    case 'system':
      return t('System constraint')
    case 'routing':
      return t('Channel selection')
    case 'upstream':
      return t('Upstream response')
    case 'transport':
      return t('Upstream connection')
    case 'local':
      return t('Local check')
    case 'channel_constraint':
      return t('Fixed channel constraint')
    case 'unchanged':
      return t('Unchanged')
    case 'channel_disable_requested':
      return t('Channel disable requested')
    case 'key_disable_requested':
      return t('Current key disable requested')
    case 'off':
    case '':
      return t('Do not keep sessions')
    case 'prefer':
      return t('Prefer the original channel, allow switching')
    case 'strict':
      return t('Require the original channel')
    default:
      return value
  }
}
