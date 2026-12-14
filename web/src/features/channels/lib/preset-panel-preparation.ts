import { cachedPanel, rememberPanel, type Bindings } from './preset-panel'
import { enabledHelpers } from './preset-script-preparation'

// Reuse a worker for the old and new versions of a single import. A blocked
// worker must not turn an otherwise editable file into an import error.
export async function prepareLargePanels(
  configs: Record<string, unknown>[],
  signal?: AbortSignal
) {
  signal?.throwIfAborted()
  if (typeof Worker === 'undefined') return
  let worker: Worker | undefined
  try {
    for (const config of configs) {
      for (const script of enabledHelpers(config)) {
        const source = script.content
        if (
          typeof source !== 'string' ||
          source.length < 512 * 1024 ||
          source.length > 6 * 1024 * 1024 ||
          !source.slice(0, 64 * 1024).includes('QUICK_TOGGLE_IDS') ||
          cachedPanel(script, source)
        ) {
          continue
        }
        worker ??= new Worker(
          new URL('./preset-panel.worker.ts', import.meta.url),
          { type: 'module' }
        )
        const result = await readPanel(worker, source, signal)
        signal?.throwIfAborted()
        rememberPanel(script, source, result)
      }
    }
  } catch {
    signal?.throwIfAborted()
    // Synchronous panelBindings is also used when opening existing channels.
  } finally {
    worker?.terminate()
  }
}

async function readPanel(
  worker: Worker,
  source: string,
  signal?: AbortSignal
): Promise<Bindings> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const listeners = new AbortController()
  try {
    return await new Promise<Bindings>((resolve, reject) => {
      const options = { signal: listeners.signal }
      signal?.addEventListener('abort', () => reject(signal.reason), options)
      timer = setTimeout(() => reject(new Error('Panel reader timeout')), 6000)
      worker.addEventListener(
        'message',
        (event: MessageEvent<Bindings>) => resolve(event.data),
        options
      )
      const fail = () => reject(new Error('Panel reader unavailable'))
      worker.addEventListener('error', fail, options)
      worker.addEventListener('messageerror', fail, options)
      worker.postMessage(source)
    })
  } finally {
    clearTimeout(timer)
    listeners.abort()
  }
}
