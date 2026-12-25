import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { it, expect } from 'vitest'

import { usageLogSchema } from '../../data/schema'
import { RetrySummary, RetryTimeline } from '../retry-timeline'

const log = usageLogSchema.parse({
  id: 1,
  user_id: 1,
  type: 2,
  created_at: 1,
  content: '',
  attempts: [
    {
      result: 'failed',
      category: 'rate_limit',
      status: 429,
      channel: 11,
      reason: 'retry_status_matched',
    },
    { result: 'success', channel: 12 },
  ],
})
function View() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <RetrySummary log={log} expanded={open} toggle={() => setOpen(!open)} />
      {open && <RetryTimeline log={log} />}
    </>
  )
}
it('reveals the original failure and actual backup with one click and collapses on the next', async () => {
  const user = userEvent.setup()
  render(<View />)
  const toggle = screen.getByRole('button', { expanded: false })
  expect(screen.queryByText(/429/)).toBeNull()
  await user.click(toggle)
  expect(screen.getByText(/429/)).toBeInTheDocument()
  expect(screen.getByText(/#11/)).toBeInTheDocument()
  expect(screen.getByText(/→ #12/)).toBeInTheDocument()
  expect(screen.getByText('#12')).toBeInTheDocument()
  await user.click(toggle)
  expect(screen.queryByText(/429/)).toBeNull()
})
