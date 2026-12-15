import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render as rtlRender, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test, vi } from 'vitest'

import { summarizeReplayBody } from '../../lib/audit-replay'
import {
  AuditReplayDialog,
  ReplayPreviewDetails,
} from '../dialogs/audit-replay-dialog'

const { executeReplay, previewReplay, readHistory, readRun } = vi.hoisted(
  () => ({
    executeReplay: vi.fn(),
    previewReplay: vi.fn(),
    readHistory: vi.fn(async () => [] as unknown[]),
    readRun: vi.fn(),
  })
)

vi.mock('../../api', () => ({
  getReplayTargets: async () => ({
    channels: [
      {
        id: 47,
        name: 'New B',
        accepts_original: true,
        models: ['demo', 'alternate'],
      },
    ],
    original_channel_id: 47,
    model: 'demo',
    text_path: 'messages.0.content',
  }),
  executeBodyAuditReplay: executeReplay,
  getReplayHistory: readHistory,
  getReplayResult: readRun,
  getReplayCapture: async (_id: string, stage: string) =>
    stage === 'original_request'
      ? {
          body: '{"messages":[{"role":"user","content":"hello"}]}',
          encoding: 'utf-8',
          request: true,
        }
      : null,
  previewBodyAuditReplay: previewReplay,
}))
function render(element: ReactElement) {
  return rtlRender(
    <QueryClientProvider client={new QueryClient()}>
      {element}
    </QueryClientProvider>
  )
}

describe('audit replay preview', () => {
  test('a chat shortcut selects an explicit client target and never executes on open', async () => {
    const before = executeReplay.mock.calls.length
    previewReplay.mockResolvedValueOnce({
      mode: 'client_pinned',
      available: true,
      confirmation_token: 'B',
      expires_at: Date.now() + 60_000,
    })
    render(
      <AuditReplayDialog
        open
        clientTest
        requestId='turn-eight'
        attemptId={0}
        onOpenChange={() => {}}
      />
    )
    const check = await screen.findByRole('button', {
      name: 'Check before sending',
    })
    await waitFor(() => expect(check).toBeEnabled())
    expect(previewReplay).not.toHaveBeenCalled()
    await userEvent.click(check)
    await waitFor(() =>
      expect(previewReplay).toHaveBeenCalledWith(
        'turn-eight',
        0,
        'client_pinned',
        { target_channel_id: 47, model_override: '' }
      )
    )
    expect(
      screen.getByText('Resend captured upstream input')
    ).toBeInTheDocument()
    expect(executeReplay.mock.calls.length).toBe(before)
  })
  test('reads a previous result without issuing an execution', async () => {
    readHistory.mockResolvedValueOnce([
      {
        id: 83,
        mode: 'client_pinned',
        state: 'completed',
        response_status: 200,
      },
    ])
    readRun.mockResolvedValueOnce({
      id: 83,
      mode: 'client_pinned',
      state: 'completed',
      replay_request_id: 'read-only-result',
    })
    const before = executeReplay.mock.calls.length
    render(
      <AuditReplayDialog
        open
        requestId='original'
        attemptId={4}
        onOpenChange={() => undefined}
      />
    )
    await userEvent.click(await screen.findByRole('button', { name: /#83/ }))
    expect(await screen.findByText('read-only-result')).toBeInTheDocument()
    expect(executeReplay.mock.calls.length).toBe(before)
  })
  test('a changed configuration stops a three-run series before sending the next request', async () => {
    const preview = {
      mode: 'exact_upstream',
      available: true,
      repeatable: true,
      confirmation_token: 'series-preview',
      expires_at: Date.now() + 300000,
      body_digest: 'same',
      target: 'https://mock.invalid',
      channel_revision: 'one',
    }
    previewReplay
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({ ...preview, channel_revision: 'two' })
    executeReplay.mockResolvedValueOnce({
      id: 19,
      state: 'completed',
      replay_request_id: 'series-1',
    })
    const before = executeReplay.mock.calls.length
    render(
      <AuditReplayDialog
        open
        requestId='series'
        attemptId={2}
        onOpenChange={() => undefined}
      />
    )
    await userEvent.click(
      await screen.findByRole('button', { name: 'Check before sending' })
    )
    await userEvent.click(await screen.findByRole('button', { name: /3 time/ }))
    await userEvent.click(
      screen.getByRole('button', {
        name: 'Confirm and send up to 3 paid requests',
      })
    )
    expect(await screen.findByText(/configuration changed/)).toBeInTheDocument()
    expect(executeReplay.mock.calls.length - before).toBe(1)
    executeReplay.mockClear()
  })
  test('a broken client preview cannot block an exact upstream replay', async () => {
    previewReplay.mockImplementation(async (_id, _attempt, mode) => {
      if (mode !== 'exact_upstream') throw new Error('client preview failed')
      return {
        mode,
        available: true,
        confirmation_token: 'exact',
        expires_at: Date.now() + 60000,
      }
    })
    render(
      <AuditReplayDialog
        open
        onOpenChange={() => undefined}
        requestId='isolated'
        attemptId={1}
      />
    )
    await userEvent.click(
      await screen.findByRole('button', { name: 'Check before sending' })
    )
    expect(await screen.findByText('Replay risks')).toBeInTheDocument()
  })
  test('renders explicit unavailability instead of inventing client-level replay', () => {
    const markup = renderToStaticMarkup(
      createElement(ReplayPreviewDetails, {
        preview: {
          mode: 'client_level',
          available: false,
          unavailable_reason: 'original_client_request_not_captured',
        },
      })
    )

    expect(markup).toContain('This replay mode is unavailable')
    expect(markup).toContain('original_client_request_not_captured')
  })

  test('shows target changes, body summary and exact replay risk', () => {
    const markup = renderToStaticMarkup(
      createElement(ReplayPreviewDetails, {
        preview: {
          mode: 'exact_upstream',
          available: true,
          historical_target: 'https://old.example/v1/chat/completions',
          target: 'https://current.example/v1/chat/completions',
          body: { model: 'example-model', messages: [{ role: 'user' }] },
          differences: [
            { path: 'target', change: 'rewritten_to_current_channel_base_url' },
          ],
          risks: [
            'bypasses_gateway_conversion_and_billing',
            'may_incur_provider_cost',
          ],
        },
      })
    )

    expect(markup).toContain('current.example')
    expect(markup).toContain('example-model')
    expect(markup).toContain('bypasses_gateway_conversion_and_billing')
    expect(markup).toContain('may_incur_provider_cost')
  })

  test('bounds large preview bodies', () => {
    expect(summarizeReplayBody('x'.repeat(100), 12)).toBe('xxxxxxxxxxxx\n…')
  })

  test('previews first and sends only after the explicit confirmation click', async () => {
    previewReplay.mockImplementation(
      async (_requestId: string, _attemptId: number, mode: string) =>
        mode === 'exact_upstream'
          ? {
              mode,
              available: true,
              confirmation_token: 'one-time-token',
              expires_at: Date.now() + 60_000,
              risks: ['may_incur_provider_cost'],
            }
          : {
              mode,
              available: false,
              unavailable_reason: 'original_client_request_not_captured',
            }
    )
    executeReplay.mockResolvedValue({
      state: 'completed',
      replay_trace_id: 42,
      replay_request_id: 'replay-request-id',
      response_status: 200,
      idempotent_replay: false,
    })

    render(
      <AuditReplayDialog
        open
        onOpenChange={() => undefined}
        requestId='original-request-id'
        attemptId={7}
      />
    )

    await userEvent.click(
      await screen.findByRole('button', { name: 'Check before sending' })
    )
    await screen.findByText('Replay risks')
    expect(previewReplay).toHaveBeenCalledWith(
      'original-request-id',
      7,
      'exact_upstream'
    )
    expect(executeReplay).not.toHaveBeenCalled()

    await userEvent.click(
      screen.getByRole('button', {
        name: 'Confirm and send real upstream request',
      })
    )

    await waitFor(() => {
      expect(executeReplay).toHaveBeenCalledWith(
        'original-request-id',
        'one-time-token'
      )
    })
    expect(await screen.findByText('replay-request-id')).toBeInTheDocument()
  })

  test('changing text invalidates the confirmation; a lost response reads the exact run without another send', async () => {
    const user = userEvent.setup()
    previewReplay.mockResolvedValue({
      available: true,
      mode: 'client_pinned',
      run_id: 221,
      confirmation_token: 'bound',
    })
    executeReplay
      .mockClear()
      .mockRejectedValueOnce(new Error('network disconnected'))
    readRun.mockResolvedValueOnce({
      id: 221,
      mode: 'client_pinned',
      state: 'completed',
      response_status: 200,
      replay_request_id: 'found-by-id',
    })
    render(
      <AuditReplayDialog
        open
        clientTest
        requestId='edit'
        attemptId={0}
        onOpenChange={() => {}}
      />
    )
    await user.click(await screen.findByText('View original client request'))
    await user.click(await screen.findByText('Edit last input'))
    const text = screen.getByLabelText('Last input for this run only')
    expect(text).toHaveValue('hello')
    await user.click(screen.getByText('Check before sending'))
    await screen.findByText('Replay risks')
    await user.type(text, '!')
    expect(screen.queryByText('Replay risks')).toBeNull()
    await user.click(screen.getByText('Check before sending'))
    expect(previewReplay).toHaveBeenLastCalledWith('edit', 0, 'client_pinned', {
      target_channel_id: 47,
      model_override: '',
      user_text: 'hello!',
    })
    await user.dblClick(
      await screen.findByRole('button', { name: /Run once on/ })
    )
    expect(await screen.findByText('found-by-id')).toBeInTheDocument()
    expect(readRun).toHaveBeenCalledWith('edit', 221)
    expect(executeReplay).toHaveBeenCalledExactlyOnceWith(
      'edit',
      'bound',
      'hello!'
    )
  })
})
