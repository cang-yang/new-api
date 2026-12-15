import { createFileRoute, redirect, useNavigate } from '@tanstack/react-router'
import { z } from 'zod'

import { AuditReplayDialog } from '@/features/usage-logs/components/dialogs/audit-replay-dialog'
import { ROLE } from '@/lib/roles'
import { useAuthStore } from '@/stores/auth-store'

export const Route = createFileRoute('/_authenticated/usage-logs/replay')({
  beforeLoad: () => {
    if ((useAuthStore.getState().auth.user?.role ?? 0) < ROLE.ADMIN) {
      throw redirect({ to: '/403' })
    }
  },
  validateSearch: z.object({
    request: z.string().min(1).max(128),
    view: z.literal('client').optional(),
    origin: z.enum(['chats', 'common']).optional(),
    channel: z.coerce.number().int().positive().optional(),
    attempt: z.coerce.number().int().nonnegative().default(0),
    mode: z
      .enum(['client_level', 'client_pinned', 'exact_upstream'])
      .default('exact_upstream'),
  }),
  component: ReplayPage,
})

function ReplayPage() {
  const search = Route.useSearch()
  const navigate = useNavigate()
  return (
    <AuditReplayDialog
      key={`${search.request}:${search.attempt}:${search.mode}:${search.view}:${search.channel}`}
      standalone
      clientTest={search.view === 'client'}
      preferredChannel={search.channel}
      open
      requestId={search.request}
      attemptId={search.attempt}
      initialMode={search.view === 'client' ? 'client_pinned' : search.mode}
      origin={search.origin}
      onOpenChange={(open) => {
        if (open) return
        if (search.origin || search.view === 'client') {
          void navigate({
            to: '/usage-logs/$section',
            params: { section: search.origin ?? 'common' },
            search: { requestId: search.request },
          })
        } else {
          void navigate({ to: '/usage-logs' })
        }
      }}
    />
  )
}
