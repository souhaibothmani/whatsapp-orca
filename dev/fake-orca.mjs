// A stand-in for Orca's worker API, for tests and dev/smoke.mjs: storage and secrets in memory,
// panel requests by name, posted events in a list.
export function fakeOrca() {
  const storage = new Map()
  const secrets = new Map()
  const handlers = new Map()
  const events = []
  const listeners = []
  const logs = []
  /** Every host call, in order: { method, params }. */
  const hostCalls = []
  const orca = {
    api: { version: '1.10' },
    log: (m) => logs.push(m),
    storage: {
      get: async (k) => (storage.has(k) ? structuredClone(storage.get(k)) : null),
      set: async (k, v) => void storage.set(k, structuredClone(v)),
      delete: async (k) => void storage.delete(k),
      keys: async () => [...storage.keys()],
      onDidChange: () => ({ dispose() {} })
    },
    secrets: {
      get: async (k) => secrets.get(k) ?? null,
      set: async (k, v) => void secrets.set(k, v),
      delete: async (k) => void secrets.delete(k)
    },
    host: {
      call: async (name, params) => {
        hostCalls.push({ method: name, params })
        if (name === 'statusBar.update') return { ok: true }
        if (name === 'secrets.protection') return { status: 'os-keyring' }
        if (name === 'notifications.show') {
          events.push({ event: 'notification', payload: params })
          return { delivered: true }
        }
        throw new Error(`no host method ${name}`)
      },
      callsOf: (method) => hostCalls.filter((c) => c.method === method).map((c) => c.params)
    },
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn)
        return { dispose() {} }
      },
      post: (event, payload) => {
        events.push({ event, payload })
        for (const l of listeners) l(event, payload)
      }
    }
  }
  const request = (name, input, panel = 'p1') => {
    const fn = handlers.get(name)
    if (!fn) throw new Error(`no handler ${name}`)
    return fn(input, { panel: { id: panel, surface: 'panel', contributionId: 'whatsapp-orca' }, signal: new AbortController().signal })
  }
  const on = (fn) => listeners.push(fn)
  return { orca, request, events, logs, storage, secrets, on }
}
