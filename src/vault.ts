// Encrypted files on disk: the session keys and the messages of each linked account.
// Orca's own storage rewrites one JSON file on every write and stops at 5 MB; WhatsApp's keys
// change on every message, so they live here, in files of their own, sealed with AES-256-GCM. The
// key of each account lives in Orca's secrets (the OS keychain).
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const MAGIC = Buffer.from('WAO1')

/** Where the plugin keeps its files: the OS's place for app data, not the plugin folder. */
export function dataRoot(): string {
  const home = homedir()
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'whatsapp-orca')
  if (process.platform === 'win32') return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'whatsapp-orca')
  return join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), 'whatsapp-orca')
}

export function newKey(): string {
  return randomBytes(32).toString('base64')
}

export function seal(key: Buffer, text: string | Buffer): Buffer {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([typeof text === 'string' ? c.update(text, 'utf8') : c.update(text), c.final()])
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), body])
}

export function openBytes(key: Buffer, data: Buffer): Buffer {
  if (data.length < 32 || !data.subarray(0, 4).equals(MAGIC)) throw new Error('not a sealed file')
  const d = createDecipheriv('aes-256-gcm', key, data.subarray(4, 16))
  d.setAuthTag(data.subarray(16, 32))
  return Buffer.concat([d.update(data.subarray(32)), d.final()])
}

export function open(key: Buffer, data: Buffer): string {
  return openBytes(key, data).toString('utf8')
}

/** The file's text, or null when it does not exist. A file that does not open throws. */
export async function readSealed(path: string, key: Buffer): Promise<string | null> {
  let data: Buffer
  try {
    data = await readFile(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  return open(key, data)
}

/** Writes through a temporary file and a rename, so a crash leaves the old file or the new one. */
export async function writeSealed(path: string, key: Buffer, text: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(tmp, seal(key, text), { mode: 0o600 })
    await rename(tmp, path)
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw e
  }
}

/** A file name for a chat id: no path characters, and the id is not readable from the name. */
export function fileName(id: string): string {
  return createHash('sha256').update(id).digest('hex').slice(0, 32)
}

/**
 * Runs writes of one file one after the other, and joins a burst into one write: `mark()` asks for
 * a write within `delayMs`, `flush()` writes now and waits.
 */
export class Debounced {
  private timer: NodeJS.Timeout | null = null
  private running: Promise<void> = Promise.resolve()
  private dirty = false
  constructor(
    private readonly write: () => Promise<void>,
    private readonly delayMs: number,
    private readonly onError: (e: Error) => void
  ) {}
  mark(): void {
    this.dirty = true
    if (!this.timer) this.timer = setTimeout(() => void this.flush(), this.delayMs)
  }
  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.running = this.running.then(async () => {
      if (!this.dirty) return
      this.dirty = false
      try {
        await this.write()
      } catch (e) {
        this.onError(e as Error)
      }
    })
    return this.running
  }
  /** Drops a pending write (the account was removed). */
  cancel(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.dirty = false
  }
}
