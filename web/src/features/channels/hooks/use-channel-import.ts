import { useCallback, useLayoutEffect, useRef, useState } from 'react'

export type PendingImport = {
  name: string
  kind: 'file' | 'dependencies' | 'check'
  cancel: () => void
}

// File.text() cannot be interrupted. A replaced or cancelled read must lose
// permission to update the editor, including errors and completion notices.
export function useChannelImport(
  disabled?: boolean,
  onPending?: (operation: PendingImport | undefined) => void
) {
  const current = useRef<AbortController | null>(null)
  const [pending, setPending] = useState<PendingImport>()
  const cancel = useCallback(() => {
    current.current?.abort()
    current.current = null
    setPending(undefined)
  }, [])
  useLayoutEffect(() => () => current.current?.abort(), [])
  useLayoutEffect(() => {
    if (disabled) cancel()
  }, [disabled, cancel])
  useLayoutEffect(() => {
    if (!pending || !onPending) return
    onPending(pending)
    return () => onPending(undefined)
  }, [pending, onPending])
  const begin = (name: string, kind: PendingImport['kind'] = 'file') => {
    current.current?.abort()
    const controller = new AbortController()
    current.current = controller
    setPending({
      name,
      kind,
      cancel: () => {
        if (current.current === controller) cancel()
      },
    })
    return controller.signal
  }
  const finish = (signal: AbortSignal) => {
    if (current.current?.signal !== signal) return
    current.current = null
    setPending(undefined)
  }
  return { pending, begin, cancel, finish }
}
