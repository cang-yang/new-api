import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'

import { AuditReplayDialog } from '../dialogs/audit-replay-dialog'

const { previewReplay } = vi.hoisted(() => ({
  previewReplay: vi.fn(),
}))

vi.mock('../../api', () => ({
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

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveClass('!max-w-[88rem]')
    expect(dialog).toHaveClass('overflow-hidden')
    expect(dialog).not.toHaveClass('overflow-y-auto')
    expect(
      dialog.querySelector('[data-slot="alert-dialog-header"]')
    ).toHaveClass('grid-cols-[2.5rem_minmax(0,1fr)]')

    const scrollArea = dialog.querySelector(
      '[data-slot="audit-replay-scroll-area"]'
    )
    expect(scrollArea).toHaveClass('overflow-y-auto')
    expect(scrollArea).toHaveClass('overflow-x-hidden')

    const footer = dialog.querySelector('[data-slot="alert-dialog-footer"]')
    expect(footer).toHaveClass('shrink-0')
    expect(footer).toHaveClass('flex-wrap')
  })
})
