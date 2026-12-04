// What was downloaded once stays on disk, sealed like the rest: pictures, voices, documents (up to
// a size, oldest out first) and profile pictures. Opening a chat again does not download them again.
import { readdir, readFile, rm, stat, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { Debounced, fileName, openBytes, readSealed, writeSealed } from './vault.ts'

/** Files of one account, kept until the folder passes `maxBytes`; then the least used go. */
export class MediaDisk {
  private trimming: Promise<void> | null = null
  /** Starts high: the first file of a worker's life measures the folder (no trim since the last run). */
  private sinceTrim = Number.POSITIVE_INFINITY
  private gone = false

  constructor(
    private readonly dir: string,
    private readonly key: Buffer,
    private readonly maxBytes: number,
    private readonly log: (m: string) => void
  ) {}

  private path(id: string): string {
    return join(this.dir, `${fileName(id)}.enc`)
  }

  async get(id: string): Promise<{ buf: Buffer; mime: string } | null> {
    const p = this.path(id)
    let raw: Buffer
    try {
      raw = await readFile(p)
    } catch {
      return null
    }
    try {
      const plain = openBytes(this.key, raw)
      const n = plain.readUInt16BE(0)
      const now = new Date()
      // Used now: the last to go when the folder is trimmed.
      await utimes(p, now, now).catch(() => undefined)
      return { mime: plain.subarray(2, 2 + n).toString('utf8'), buf: plain.subarray(2 + n) }
    } catch (e) {
      this.log(`cached file not read: ${(e as Error).message}`)
      await rm(p, { force: true }).catch(() => undefined)
      return null
    }
  }

  async put(id: string, buf: Buffer, mime: string): Promise<void> {
    if (this.gone || buf.length > this.maxBytes / 4) return
    const m = Buffer.from(mime.slice(0, 200), 'utf8')
    const head = Buffer.alloc(2)
    head.writeUInt16BE(m.length)
    await writeSealed(this.path(id), this.key, Buffer.concat([head, m, buf]))
    this.sinceTrim += buf.length
    // The folder is measured again only after some new bytes, not on every file.
    if (this.sinceTrim > this.maxBytes / 20) {
      this.sinceTrim = 0
      this.trimming ??= this.trim().finally(() => (this.trimming = null))
    }
  }

  /** A message deleted for everyone: its file goes at once. */
  async drop(id: string): Promise<void> {
    await rm(this.path(id), { force: true }).catch(() => undefined)
  }

  /** For good: the account is gone, nothing more is written. */
  cancel(): void {
    this.gone = true
  }

  async trim(): Promise<void> {
    let all: string[]
    try {
      all = await readdir(this.dir)
    } catch {
      return
    }
    // Half-written files of a crash.
    for (const n of all.filter((x) => x.endsWith('.tmp'))) {
      const s = await stat(join(this.dir, n)).catch(() => null)
      if (s && Date.now() - s.mtimeMs > 3600_000) await rm(join(this.dir, n), { force: true }).catch(() => undefined)
    }
    const names = all.filter((n) => n.endsWith('.enc'))
    const files = (
      await Promise.all(
        names.map(async (n) => {
          const s = await stat(join(this.dir, n)).catch(() => null)
          return s ? { n, size: s.size, at: s.mtimeMs } : null
        })
      )
    ).filter((f): f is { n: string; size: number; at: number } => !!f)
    let total = files.reduce((a, f) => a + f.size, 0)
    for (const f of files.sort((a, b) => a.at - b.at)) {
      if (total <= this.maxBytes * 0.9) break
      await rm(join(this.dir, f.n), { force: true }).catch(() => undefined)
      total -= f.size
    }
  }
}

type Avatar = { d: string | null; at: number }
/** Pictures kept per account; past this the oldest asked go. */
const AVATARS_MAX = 2000

/** Profile pictures of one account: shown at once from disk, asked again when old. */
export class AvatarDisk {
  private map: Map<string, Avatar> | null = null
  private loading: Promise<Map<string, Avatar>> | null = null
  private writer: Debounced
  private gone = false

  constructor(
    private readonly path: string,
    private readonly key: Buffer,
    log: (m: string) => void
  ) {
    this.writer = new Debounced(
      async () => writeSealed(this.path, this.key, JSON.stringify(Object.fromEntries(this.map ?? []))),
      // Up to 2000 pictures in one file: written at most every 30 s (and at stop).
      30_000,
      (e) => log(`profile pictures not saved: ${e.message}`)
    )
  }

  private load(): Promise<Map<string, Avatar>> {
    if (this.map) return Promise.resolve(this.map)
    this.loading ??= readSealed(this.path, this.key)
      .catch(() => null)
      .then((text) => {
        this.map = new Map(Object.entries(text ? (JSON.parse(text) as Record<string, Avatar>) : {}))
        return this.map
      })
    return this.loading
  }

  async get(jid: string): Promise<Avatar | undefined> {
    return (await this.load()).get(jid)
  }

  async set(jid: string, d: string | null): Promise<void> {
    const map = await this.load()
    if (this.gone) return
    // Set last, so the map stays in the order asked: the oldest asked come first.
    map.delete(jid)
    map.set(jid, { d, at: Date.now() })
    for (const k of map.keys()) {
      if (map.size <= AVATARS_MAX) break
      map.delete(k)
    }
    this.writer.mark()
  }

  flush(): Promise<void> {
    return this.writer.flush()
  }

  /** For good: the account is gone, nothing more is written. */
  cancel(): void {
    this.gone = true
    this.writer.cancel()
  }
}
