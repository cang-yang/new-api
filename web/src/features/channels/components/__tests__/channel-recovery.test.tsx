import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FormProvider, useForm } from 'react-hook-form'
import { test, expect, vi, afterEach } from 'vitest'

import { api } from '@/lib/api'

import {
  buildSettingJSON,
  CHANNEL_FORM_DEFAULT_VALUES,
  type ChannelFormValues,
} from '../../lib/channel-form'
import { defaults, issues, template } from '../../lib/recovery'
import { ChannelRecovery } from '../recovery/channel-recovery'

function Editor(p: { locked?: boolean }) {
  const form = useForm<ChannelFormValues>({
    defaultValues: CHANNEL_FORM_DEFAULT_VALUES,
  })
  return (
    <FormProvider {...form}>
      <ChannelRecovery
        disabled={p.locked}
        models={['alias']}
        groups={['default']}
        name='Test channel'
        id={7}
      />
      <output data-testid='saved'>{buildSettingJSON(form.watch())}</output>
    </FormProvider>
  )
}

afterEach(() => vi.restoreAllMocks())

test('locked channel cannot open the rule editor', () => {
  render(<Editor locked />)
  expect(screen.getByRole('button', { name: 'Manage rules' })).toBeDisabled()
})

test('a draft is validated before applying to the channel and still editable on reopen', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  client.setQueryData(['channel-recovery-candidates'], [])
  vi.spyOn(api, 'post').mockResolvedValue({
    data: { success: true, data: { index: -1, blocked: false } },
  })
  const user = userEvent.setup()
  render(
    <QueryClientProvider client={client}>
      <Editor />
    </QueryClientProvider>
  )
  const click = (name: string | RegExp) =>
    user.click(screen.getByRole('button', { name }))
  await click('Manage rules')
  expect(screen.getByRole('dialog')).toHaveClass(
    'max-h-[92dvh]',
    'sm:max-w-4xl'
  )
  await click('Configure channel rules')
  await user.click(screen.getByRole('tab', { name: 'Retry limits' }))
  const guard = screen.getByRole('switch', {
    name: 'Protect required tool calls',
  })
  expect(guard).not.toBeChecked()
  await user.click(guard)
  await user.click(screen.getAllByRole('tab')[0])
  await click(/Temporary server error/)
  const status = screen.getByPlaceholderText('429, 500-503')
  await user.clear(status)
  expect(
    screen.getByRole('button', { name: 'Apply to channel' })
  ).toBeDisabled()
  await user.type(status, '500-503')
  expect(screen.getByTestId('saved')).not.toHaveTextContent('recovery')
  await click('Apply to channel')
  await waitFor(() =>
    expect(screen.getByTestId('saved')).toHaveTextContent('500-503')
  )
  expect(screen.getByTestId('saved')).not.toHaveTextContent('rowId')
  expect(screen.getByTestId('saved')).toHaveTextContent(
    '"buffer_required_tools":true'
  )
  await click('Manage rules')
  const button = screen.getByRole('button', { name: 'Temporary server error' })
  expect(button).toHaveAttribute('aria-expanded', 'false')
  await user.click(button)
  expect(screen.getByPlaceholderText('429, 500-503')).toHaveValue('500-503')
})

test('a plan cannot route to itself or exceed the cumulative backoff budget', () => {
  const r = template('Gateway')
  r.steps = [
    { action: 'target', channel: 7, attempts: 3, delay: 5, backoff: true },
  ]
  const cfg = { ...defaults, rules: [r] }
  expect(issues(cfg, 7)).toEqual(['Choose a different backup for each step.'])
  expect(issues(cfg, 6)).toEqual(['Planned delays exceed the wait limit.'])
  expect(issues({ ...cfg, max_wait: 35 }, 6)).toEqual([''])
})
