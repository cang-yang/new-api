import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'

import {
  getServerErrorMessage,
  getServerErrorStatus,
} from '@/lib/server-error-message'
import { useAuthStore } from '@/stores/auth-store'

import {
  executeBodyAuditReplay,
  getReplayHistory,
  getReplayResult,
  previewBodyAuditReplay,
} from '../../api'
import type {
  AuditReplayMode,
  AuditReplayPreview,
  AuditReplayResult,
} from '../../types'

export interface ReplayPlan {
  mode: AuditReplayMode
  attempt: number
  target?: {
    target_channel_id: number
    model_override: string
    user_text?: string
  }
}

type Prepared = { plan: ReplayPlan; preview: AuditReplayPreview }

function preflight(id: string, plan: ReplayPlan) {
  if (plan.target) return previewBodyAuditReplay(id, 0, plan.mode, plan.target)
  return previewBodyAuditReplay(id, plan.attempt, plan.mode)
}

export function useReplayRun(id: string) {
  const operator = useAuthStore((s) => s.auth.user?.id)
  const [prepared, setPrepared] = useState<Prepared>()
  const [result, setResult] = useState<AuditReplayResult>()
  const [baseline, setBaseline] = useState<AuditReplayResult>()
  const [busy, setBusy] = useState<'checking' | 'reading' | 'sending'>()
  const [progress, setProgress] = useState(0)
  const [error, setError] = useState('')
  const [pending, setPending] = useState<number>()
  const [count, setCount] = useState(1)
  const [stopping, setStopping] = useState(false)
  const locked = useRef(false)
  const cancelled = useRef(false)
  const mounted = useRef(false)
  const spent = useRef(new Set<string>())
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      cancelled.current = true
    }
  }, [])

  const history = useQuery({
    queryKey: ['audit-replay-runs', operator, id],
    queryFn: () => getReplayHistory(id),
    gcTime: 0,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.some(
        (r) => r.state === 'executing' && Date.now() - r.consumed_at < 150000
      )
        ? 3000
        : false,
  })
  const reset = () => {
    if (locked.current) return
    setPrepared(undefined)
    setError('')
    setPending(undefined)
    setResult(undefined)
    setBaseline(undefined)
    setCount(1)
  }
  const check = async (plan: ReplayPlan) => {
    if (locked.current) return
    reset()
    locked.current = true
    setBusy('checking')
    try {
      const preview = await preflight(id, plan)
      setPrepared({ preview, plan })
    } catch (e) {
      setError(
        getServerErrorStatus(e) === 429
          ? 'Replay checks are rate limited. Wait before checking again.'
          : getServerErrorMessage(e)
      )
    } finally {
      locked.current = false
      setBusy(undefined)
    }
  }

  const read = async (run: number, compare = false) => {
    if (locked.current) return
    if (!compare) reset()
    locked.current = true
    setBusy('reading')
    setError('')
    try {
      const item = await getReplayResult(id, run)
      if (compare) setBaseline(item)
      else setResult(item)
    } catch (e) {
      if (!compare) setPending(run)
      setError(getServerErrorMessage(e))
    } finally {
      locked.current = false
      setBusy(undefined)
    }
  }
  const send = async () => {
    if (locked.current || !prepared) return
    const { plan, preview: first } = prepared
    const total = first.repeatable ? count : 1
    locked.current = true
    cancelled.current = false
    setStopping(false)
    setError('')
    setBusy('sending')
    setProgress(1)
    setPrepared(undefined)
    let submitted: number | undefined
    try {
      for (let i = 0; i < total; i++) {
        if (cancelled.current) break
        const p = i === 0 ? first : await preflight(id, plan)
        if (cancelled.current || !mounted.current) break
        if (
          !p.available ||
          !p.confirmation_token ||
          spent.current.has(p.confirmation_token) ||
          (i > 0 &&
            (!p.repeatable ||
              p.body_digest !== first.body_digest ||
              p.channel_revision !== first.channel_revision ||
              p.target !== first.target ||
              p.attempt_id !== first.attempt_id))
        ) {
          throw new Error(
            'Replay configuration changed. Refresh the preview before continuing.'
          )
        }
        if (p.expires_at && p.expires_at <= Date.now()) {
          throw new Error('Confirmation expired')
        }
        setProgress(i + 1)
        spent.current.add(p.confirmation_token)
        submitted = p.run_id
        const text = plan.target?.user_text
        const item =
          text === undefined
            ? await executeBodyAuditReplay(id, p.confirmation_token)
            : await executeBodyAuditReplay(id, p.confirmation_token, text)
        submitted = undefined
        if (!mounted.current) return
        setResult({
          ...item,
          mode: item.mode ?? plan.mode,
          attempt_id: item.attempt_id ?? p.attempt_id ?? plan.attempt,
        })
        if (
          item.state !== 'completed' ||
          item.response_complete === false ||
          item.response_truncated ||
          item.idempotent_replay
        ) {
          break
        }
      }
    } catch (e) {
      setError(getServerErrorMessage(e))
      if (submitted) {
        setPending(submitted)
        // Losing the POST response never authorizes another POST.
        try {
          const item = await getReplayResult(id, submitted)
          if (item.id === submitted) {
            setResult(item)
            setPending(undefined)
            setError('')
          }
        } catch {
          /* The receipt can still be read from history later. */
        }
      }
    } finally {
      locked.current = false
      setBusy(undefined)
      if (mounted.current) void history.refetch()
    }
  }
  return {
    prepared,
    result,
    baseline,
    busy,
    progress,
    error,
    pending,
    count,
    stopping,
    history,
    reset,
    check,
    read,
    send,
    setCount,
    clearBaseline: () => setBaseline(undefined),
    stop: () => {
      cancelled.current = true
      setStopping(true)
    },
  }
}
