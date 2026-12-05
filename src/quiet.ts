// libsignal (inside Baileys) prints whole Signal sessions on the console: "Closing session:",
// "Opening session:", "Removing old closed session:", "Session already closed", each with the
// session's private keys. Orca keeps a worker's console in the plugin's log, so those keys would
// sit in a file anyone can print (`orca plugin logs`). This filter drops those lines and hides
// any session object in other lines; the rest of the console (decrypt errors included) goes on.

const SESSION_LINES = /^(Closing session|Opening session|Removing old closed session|Session already closed|Session already open|Migrating session)/

/** True for a libsignal session (SessionEntry or its plain shape): it holds private keys. */
export function isSession(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return o.constructor?.name === 'SessionEntry' || ('currentRatchet' in o && 'indexInfo' in o) || ('_chains' in o && 'registrationId' in o)
}

/** A session, or an object or array holding one a few levels down (an error, a record). */
export function holdsSession(v: unknown, depth = 3): boolean {
  if (isSession(v)) return true
  if (!v || typeof v !== 'object' || depth === 0 || ArrayBuffer.isView(v)) return false
  try {
    return Object.values(v as object).some((x) => holdsSession(x, depth - 1))
  } catch {
    return false
  }
}

/** What a console call becomes: null to drop it, else its arguments with sessions hidden. */
export function quietArgs(args: unknown[]): unknown[] | null {
  if (typeof args[0] === 'string' && SESSION_LINES.test(args[0])) return null
  return args.some((a) => holdsSession(a)) ? args.map((a) => (holdsSession(a) ? '[signal session hidden]' : a)) : args
}

const wrapped = new WeakSet<Console>()

/** Wraps a console once (the worker's by default). */
export function quietConsole(target: Console = console): void {
  if (wrapped.has(target)) return
  wrapped.add(target)
  for (const level of ['log', 'info', 'warn', 'error', 'debug', 'dir', 'trace', 'table'] as const) {
    const real = (target[level] as (...a: unknown[]) => void).bind(target)
    ;(target as unknown as Record<string, (...a: unknown[]) => void>)[level] = (...args: unknown[]) => {
      const out = quietArgs(args)
      if (out) real(...out)
    }
  }
}
