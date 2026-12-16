// What one account knows: chats, contacts, groups, and the messages of each chat, in sealed files.
// meta.enc holds the lists; chats/<hash>.enc the messages of one chat, read when a chat is opened.
import { BufferJSON, jidNormalizedUser } from 'baileys'
import type { WAMessage } from 'baileys'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { num } from './convert.ts'
import type { MsgKind } from './protocol.ts'
import { Debounced, fileName, readSealed, writeSealed } from './vault.ts'

/** Messages kept per chat on disk; older ones are asked from the phone again when needed. */
export const PER_CHAT = 1000
/** Chats whose messages stay in memory. */
const OPEN_CHATS = 40

export type ChatMeta = {
  id: string
  name?: string
  unread: number
  t: number
  archived: boolean
  /** When it was pinned (seconds), 0 when not pinned. */
  pinned: number
  /** Muted until (seconds); -1 for always. */
  muteUntil: number
  readOnly: boolean
  /** When it was put in "To read" in Orca (seconds); missing or 0 when not. Only Orca knows it. */
  toRead?: number
  /** The newest message shown, for the chat list. */
  last?: { id: string; fromMe: boolean; from: string | null; text: string; kind: MsgKind }
}

export type ContactMeta = { name?: string; notify?: string; verified?: string }

export type GroupMeta = {
  subject: string
  desc: string
  owner: string | null
  created: number | null
  participants: { id: string; admin: boolean }[]
  announce: boolean
  at: number
}

type Meta = {
  chats: Record<string, ChatMeta>
  contacts: Record<string, ContactMeta>
  /** LID user -> phone user, both as jids. */
  lidPn: Record<string, string>
  groups: Record<string, GroupMeta>
  /** "chat/msgId" -> transcript text. */
  transcripts: Record<string, string>
}

type ChatFile = { list: WAMessage[]; writer: Debounced; used: number }

export class Store {
  meta: Meta = { chats: {}, contacts: {}, lidPn: {}, groups: {}, transcripts: {} }
  private open = new Map<string, ChatFile>()
  private loading = new Map<string, Promise<ChatFile>>()
  /** Chats taken out of memory whose last write is still running: read them after it. */
  private leaving = new Map<string, Promise<void>>()
  private metaWriter: Debounced
  private gone = false

  constructor(
    readonly dir: string,
    private readonly key: Buffer,
    private readonly log: (m: string) => void
  ) {
    this.metaWriter = new Debounced(
      () => writeSealed(join(dir, 'meta.enc'), key, JSON.stringify(this.meta)),
      // It changes with every contact and message: written at most every 3 s (stop writes it at once).
      3000,
      (e) => log(`chat list not saved: ${e.message}`)
    )
  }

  async load(): Promise<void> {
    const text = await readSealed(join(this.dir, 'meta.enc'), this.key).catch((e) => {
      this.log(`chat list not read: ${(e as Error).message}`)
      return null
    })
    if (text) this.meta = { ...this.meta, ...(JSON.parse(text) as Meta) }
  }

  touch(): void {
    if (!this.gone) this.metaWriter.mark()
  }

  // ---------- ids ----------

  /** A jid as the store keys it: phone jid when the LID's phone is known, no device part. */
  canon(jid: string): string {
    if (!jid) return jid
    if (jid.endsWith('@g.us') || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) return jid
    const user = jidNormalizedUser(jid)
    return this.meta.lidPn[user] ?? user
  }

  /** Learns that a LID and a phone number are the same person; moves a chat kept under the LID. */
  async mapLid(lid: string, pn: string): Promise<boolean> {
    const l = jidNormalizedUser(lid)
    const p = jidNormalizedUser(pn)
    if (!l.endsWith('@lid') || !p.endsWith('@s.whatsapp.net') || this.meta.lidPn[l] === p) return false
    this.meta.lidPn[l] = p
    const old = this.meta.chats[l]
    if (old) {
      const into = this.meta.chats[p]
      this.meta.chats[p] = into ? { ...into, unread: into.unread + old.unread, t: Math.max(into.t, old.t), name: into.name ?? old.name, toRead: Math.max(into.toRead ?? 0, old.toRead ?? 0) || undefined } : { ...old, id: p }
      delete this.meta.chats[l]
      const moved = await this.messages(l)
      if (moved.length) await this.add(p, moved)
      // On disk under the number (and the mapping with it) before the LID's file goes: a worker
      // stopped in between (an update) must not lose the moved messages. A message added for the
      // LID meanwhile lands with the number (add() keys by canon).
      await this.open.get(p)?.writer.flush()
      await this.metaWriter.flush()
      if (moved.length) this.log(`moved ${moved.length} messages from a chat known by its LID into its number`)
      await this.dropChatFile(l)
    }
    const c = this.meta.contacts[l]
    if (c) {
      this.meta.contacts[p] = { ...c, ...this.meta.contacts[p] }
      delete this.meta.contacts[l]
    }
    this.touch()
    return true
  }

  // ---------- chats ----------

  chat(raw: string): ChatMeta {
    // Under today's id: a LID learned meanwhile must not bring back an empty chat of its own.
    const id = this.canon(raw)
    return (this.meta.chats[id] ??= { id, unread: 0, t: 0, archived: false, pinned: 0, muteUntil: 0, readOnly: false })
  }

  // ---------- messages ----------

  private chatPath(chat: string): string {
    return join(this.dir, 'chats', `${fileName(chat)}.enc`)
  }

  private async file(chat: string): Promise<ChatFile> {
    const hit = this.open.get(chat)
    if (hit) {
      hit.used = Date.now()
      return hit
    }
    let p = this.loading.get(chat)
    if (!p) {
      p = (async () => {
        const list = await this.readList(chat)
        const entry: ChatFile = {
          list,
          used: Date.now(),
          writer: new Debounced(
            () => writeSealed(this.chatPath(chat), this.key, JSON.stringify(entry.list, BufferJSON.replacer)),
            1500,
            (e) => this.log(`messages not saved: ${e.message}`)
          )
        }
        this.open.set(chat, entry)
        this.loading.delete(chat)
        // Not waited for: a chat read again later waits for its own last write (`leaving`).
        this.evict()
        return entry
      })()
      this.loading.set(chat, p)
    }
    return p
  }

  /** The messages on disk, after a last write still running. */
  private async readList(chat: string): Promise<WAMessage[]> {
    await this.leaving.get(chat)
    const text = await readSealed(this.chatPath(chat), this.key).catch((e) => {
      this.log(`messages not read: ${(e as Error).message}`)
      return null
    })
    return text ? (JSON.parse(text, BufferJSON.reviver) as WAMessage[]) : []
  }

  /** Takes the least used chats out of memory; their last writes run on (see `leaving`). */
  private evict(): void {
    if (this.open.size <= OPEN_CHATS) return
    const old = [...this.open.entries()].sort((a, b) => a[1].used - b[1].used).slice(0, this.open.size - OPEN_CHATS)
    for (const [chat, f] of old) {
      this.open.delete(chat)
      const done = f.writer.flush().finally(() => {
        if (this.leaving.get(chat) === done) this.leaving.delete(chat)
      })
      this.leaving.set(chat, done)
    }
  }

  /** The chat's messages, oldest first. */
  async messages(chat: string): Promise<WAMessage[]> {
    return (await this.file(chat)).list
  }

  /** The chat's messages, only to read (search): a chat not in memory is not kept there. */
  async peek(chat: string): Promise<WAMessage[]> {
    const hit = this.open.get(chat) ?? (await this.loading.get(chat))
    return hit ? hit.list : this.readList(chat)
  }

  async find(chat: string, id: string): Promise<WAMessage | undefined> {
    return (await this.file(chat)).list.find((m) => m.key.id === id)
  }

  /** Adds or replaces messages (same id), keeps time order and the newest PER_CHAT. */
  /** Adds or replaces messages; answers the new ones that were kept (not cut by PER_CHAT). */
  async add(raw: string, msgs: WAMessage[]): Promise<WAMessage[]> {
    // Under today's id: a message filed for a LID just mapped to its number lands with the number.
    const f = await this.file(this.canon(raw))
    const byId = new Map(f.list.map((m, i) => [m.key.id, i]))
    const added: WAMessage[] = []
    for (const m of msgs) {
      const at = byId.get(m.key.id)
      if (at !== undefined) {
        // Keep what the stored copy learned (reactions, status, edits) when the new copy lacks it.
        const old = f.list[at] as WAMessage & { edited?: boolean }
        // A copy from the phone's history has these as empty lists (protobuf), not missing.
        const kept = <T>(a: T[] | null | undefined, b: T[] | null | undefined) => (a?.length ? a : b)
        const next = {
          ...old,
          ...m,
          reactions: kept(m.reactions, old.reactions),
          pollUpdates: kept(m.pollUpdates, old.pollUpdates),
          userReceipt: kept(m.userReceipt, old.userReceipt),
          status: Math.max(m.status ?? 0, old.status ?? 0) || m.status
        }
        // An edit or a delete learned here is newer than the history's copy of the original.
        if (old.edited && !m.messageStubType && !m.message?.editedMessage) next.message = old.message
        if (old.messageStubType && !m.messageStubType) {
          next.messageStubType = old.messageStubType
          next.message = old.message
        }
        f.list[at] = next
      } else {
        byId.set(m.key.id, f.list.length)
        f.list.push(m)
        added.push(m)
      }
    }
    f.list.sort((a, b) => num(a.messageTimestamp) - num(b.messageTimestamp))
    if (f.list.length > PER_CHAT) {
      const cut = new Set(f.list.splice(0, f.list.length - PER_CHAT))
      if (!this.gone) f.writer.mark()
      return added.filter((m) => !cut.has(m))
    }
    if (!this.gone) f.writer.mark()
    return added
  }

  /** Changes one stored message; answers the changed message, or undefined when not stored. */
  async update(raw: string, id: string, change: (m: WAMessage) => WAMessage): Promise<WAMessage | undefined> {
    const f = await this.file(this.canon(raw))
    const i = f.list.findIndex((m) => m.key.id === id)
    if (i < 0) return undefined
    f.list[i] = change(f.list[i])
    if (!this.gone) f.writer.mark()
    return f.list[i]
  }

  /** Takes messages out of a chat (they moved to another). */
  async remove(chat: string, ids: string[]): Promise<void> {
    const f = await this.file(chat)
    const gone = new Set(ids)
    const before = f.list.length
    f.list = f.list.filter((m) => !gone.has(m.key.id ?? ''))
    if (f.list.length !== before && !this.gone) f.writer.mark()
  }

  async dropChatFile(chat: string): Promise<void> {
    const f = this.open.get(chat)
    f?.writer.cancel()
    this.open.delete(chat)
    // A last write still running would bring the file back.
    await this.leaving.get(chat)
    await rm(this.chatPath(chat), { force: true })
  }

  /** Every chat's messages, one chat at a time (for search): read only, the open chats stay in memory. */
  async *allMessages(): AsyncGenerator<[string, WAMessage[]]> {
    const ids = Object.values(this.meta.chats)
      .sort((a, b) => b.t - a.t)
      .map((c) => c.id)
    for (const id of ids) yield [id, await this.peek(id)]
  }

  async flush(): Promise<void> {
    await Promise.all([this.metaWriter.flush(), ...[...this.open.values()].map((f) => f.writer.flush())])
  }

  /** Stops all writes and deletes the account's files. */
  async destroy(): Promise<void> {
    this.gone = true
    await Promise.all(this.loading.values()).catch(() => undefined)
    const writers = [this.metaWriter, ...[...this.open.values()].map((f) => f.writer)]
    for (const w of writers) w.cancel()
    // A write already running finishes first (flush with nothing pending only waits for it).
    await Promise.all([...writers.map((w) => w.flush()), ...this.leaving.values()])
    this.open.clear()
    await rm(this.dir, { recursive: true, force: true })
  }
}
