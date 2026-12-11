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
      key={`${search.request}:${search.attempt}:${search.mode}`}
      standalone
      open
      requestId={search.request}
      attemptId={search.attempt}
      initialMode={search.mode}
      onOpenChange={(open) => {
        if (!open) void navigate({ to: '/usage-logs' })
      }}
    />
  )
}
