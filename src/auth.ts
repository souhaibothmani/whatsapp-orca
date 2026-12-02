// The WhatsApp session of one account (identity, Signal keys), kept in memory and written to one
// sealed file shortly after each change.
import { BufferJSON, initAuthCreds, proto } from 'baileys'
import type { AuthenticationCreds, AuthenticationState, SignalDataTypeMap } from 'baileys'
import { join } from 'node:path'
import { Debounced, readSealed, writeSealed } from './vault.ts'

type Keys = { [T in keyof SignalDataTypeMap]?: Record<string, SignalDataTypeMap[T]> }

export type Auth = {
  state: AuthenticationState
  /** Call on `creds.update`. */
  saveCreds(): void
  flush(): Promise<void>
  cancel(): void
}

export async function loadAuth(dir: string, key: Buffer, log: (m: string) => void): Promise<Auth> {
  const path = join(dir, 'auth.enc')
  const text = await readSealed(path, key)
  const saved = text ? (JSON.parse(text, BufferJSON.reviver) as { creds: AuthenticationCreds; keys: Keys }) : null
  const creds: AuthenticationCreds = saved?.creds ?? initAuthCreds()
  const keys: Keys = saved?.keys ?? {}
  let gone = false
  const writer = new Debounced(
    () => writeSealed(path, key, JSON.stringify({ creds, keys }, BufferJSON.replacer)),
    300,
    (e) => log(`session not saved: ${e.message}`)
  )
  return {
    state: {
      creds,
      keys: {
        get(type, ids) {
          const bucket = (keys[type] ?? {}) as Record<string, unknown>
          const out: Record<string, unknown> = {}
          for (const id of ids) {
            let value = bucket[id]
            if (value && type === 'app-state-sync-key') value = proto.Message.AppStateSyncKeyData.fromObject(value as object)
            if (value !== undefined) out[id] = value
          }
          return out as never
        },
        set(data) {
          for (const type of Object.keys(data) as (keyof SignalDataTypeMap)[]) {
            const bucket = (keys[type] ??= {}) as Record<string, unknown>
            for (const [id, value] of Object.entries(data[type] ?? {})) {
              if (value === null || value === undefined) delete bucket[id]
              else bucket[id] = value
            }
          }
          if (!gone) writer.mark()
        },
        clear() {
          for (const k of Object.keys(keys)) delete keys[k as keyof Keys]
          writer.mark()
        }
      }
    },
    saveCreds: () => {
      if (!gone) writer.mark()
    },
    flush: () => writer.flush(),
    /** For good: later changes (a late event of a closed socket) are not written. */
    cancel: () => {
      gone = true
      writer.cancel()
    }
  }
}
