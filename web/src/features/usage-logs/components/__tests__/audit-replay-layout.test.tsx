import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'

import { AuditReplayDialog } from '../dialogs/audit-replay-dialog'

const { previewReplay } = vi.hoisted(() => ({
  previewReplay: vi.fn(),
}))

vi.mock('../../api', () => ({
  getReplayTargets: async () => ({
    channels: [],
    model: 'demo',
    original_channel_id: 0,
  }),
  executeBodyAuditReplay: vi.fn(),
  getReplayHistory: async () => [],
  previewBodyAuditReplay: previewReplay,
}))

describe('audit replay dialog layout', () => {
  test('uses a wide bounded dialog with one internal scroll area and fixed footer', async () => {
    previewReplay.mockImplementation(
      async (_requestId: string, _attemptId: number, mode: string) => ({
        mode,
        available: false,
        unavailable_reason: 'client_level_replay_not_supported',
      })
    )

    render(
      <QueryClientProvider client={new QueryClient()}>
        <AuditReplayDialog
          open
          onOpenChange={() => undefined}
          requestId='request-1'
          attemptId={7}
        />
      </QueryClientProvider>
    )

    const dialog = await screen.findByRole('dialog', {
      name: 'Replay and compare',
    })
    expect(dialog).toHaveClass('overflow-hidden')
    expect(dialog).not.toHaveClass('overflow-y-auto')
    const scrollArea = dialog.querySelector('.overflow-y-auto')
    expect(scrollArea).toContainElement(
      screen.getByText('Replay using live routing')
    )
    expect(scrollArea).not.toContainElement(
      screen.getByText('Check before sending')
    )
    expect(previewReplay).not.toHaveBeenCalled()
  })
})
