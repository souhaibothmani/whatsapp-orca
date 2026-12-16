// One linked account: its WhatsApp connection (a linked device, like WhatsApp Web), kept open and
// reconnected, and the events that fill its store.
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  getContentType,
  jidNormalizedUser,
  normalizeMessageContent,
  proto,
  updateMessageWithReaction,
  WAMessageStubType
} from 'baileys'
import type { AnyMessageContent, Chat, Contact, GroupMetadata, WAMessage, WAMessageKey, WASocket } from 'baileys'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import pino from 'pino'
import { Writable } from 'node:stream'
import { loadAuth } from './auth.ts'
import type { Auth } from './auth.ts'
import { isIncoming, isShown, num, previewLine, toMsg } from './convert.ts'
import type { Account, Msg } from './protocol.ts'
import { Store } from './store.ts'
import type { GroupMeta } from './store.ts'

export type SessionHooks = {
  /** Status, name or phone changed. */
  changed(): void
  qr(qr: string): void
  pairingCode(code: string): void
  /** First open after a link: the account is ready to keep. */
  linked(): void
  /** The phone removed this device, or the QR expired before a link. */
  ended(reason: 'loggedOut' | 'expired' | 'failed', detail?: string): void
  chats(): void
  messages(chat: string, msgs: Msg[], fresh: boolean): void
  /** New messages from others, live (not history): for desktop notifications. */
  incoming(chat: string, msgs: WAMessage[]): void
  /** A message deleted for everyone (or here): its downloaded file goes too. */
  mediaGone(chat: string, id: string): void
}

type Version = [number, number, number]
const isVersion = (v: unknown): v is Version => Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n) && n >= 0)

/** The file with the last version that connected: the next start connects with it at once. */
let versionFile: string | null = null
let askLatest: () => Promise<{ version: number[]; isLatest?: boolean }> = fetchLatestBaileysVersion
let savedVersion: Promise<Version | undefined> | null = null
let versionAsk: Promise<Version | undefined> | null = null
/** The version WhatsApp Web has now, once the ask answered. */
let latestVersion: Version | undefined

/** Where to keep the version that worked (the worker's data folder). Tests pass their own ask. */
export function keepVersionIn(path: string | null, ask?: typeof askLatest): void {
  versionFile = path
  askLatest = ask ?? fetchLatestBaileysVersion
  savedVersion = null
  versionAsk = null
  latestVersion = undefined
}

/** WhatsApp Web's current version, asked once per worker life (5 s at most). */
function askVersion(): Promise<Version | undefined> {
  // Baileys does not pass a signal on to fetch: the 5 s limit is a race of our own.
  versionAsk ??= Promise.race([
    askLatest()
      .then((v) => {
        const got = v.isLatest !== undefined && isVersion(v.version) ? v.version : undefined
        if (got) latestVersion = got
        return got
      })
      // Baileys' own default version is used.
      .catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 5000).unref())
  ])
  return versionAsk
}

/**
 * The version to connect with. The one that worked last time at once (the ask runs on in the
 * background, for the next connect); with none kept, the ask (5 s at most).
 */
export async function waVersion(linking = false): Promise<Version | undefined> {
  const ask = askVersion()
  // A link fails on a refused version (no new try): it waits for the ask, the kept one only without an answer.
  if (linking) {
    const v = await ask
    if (v) return v
  }
  savedVersion ??= versionFile
    ? readFile(versionFile, 'utf8')
        .then((text) => {
          const v: unknown = JSON.parse(text)
          return isVersion(v) ? v : undefined
        })
        .catch(() => undefined)
    : Promise.resolve(undefined)
  return latestVersion ?? (await savedVersion) ?? ask
}

/** A connect with this version opened: kept for the next start. */
export async function versionWorked(v: Version | undefined): Promise<void> {
  if (!v || !versionFile || JSON.stringify(await savedVersion) === JSON.stringify(v)) return
  savedVersion = Promise.resolve(v)
  await writeFile(versionFile, JSON.stringify(v)).catch(() => undefined)
}

/** WhatsApp refused the version (405): neither the kept one nor the last answer is used again. */
export async function versionRefused(): Promise<void> {
  versionAsk = null
  latestVersion = undefined
  savedVersion = Promise.resolve(undefined)
  if (versionFile) await rm(versionFile, { force: true }).catch(() => undefined)
}

const BACKOFF = [1000, 2000, 5000, 10_000, 30_000, 60_000]
const GROUP_TTL = 10 * 60_000
/** Every group is asked again on a reconnect only after this long. */
const GROUPS_EVERY = 15 * 60_000

/**
 * A raw message's recipient as [LID, number] when it was addressed by LID and carries the number
 * (my own messages from the phone do: `recipient` and `recipient_pn`). Exported for tests.
 */
export function recipientLid(attrs: Record<string, string> | undefined): [string, string] | null {
  const lid = attrs?.recipient
  const pn = attrs?.recipient_pn
  return lid?.endsWith('@lid') && pn?.endsWith('@s.whatsapp.net') ? [lid, pn] : null
}

export class Session {
  sock: WASocket | null = null
  status: Account['status'] = 'closed'
  syncing = false
  store: Store
  private auth: Auth | null = null
  private stopped = false
  private failures = 0
  private retry: NodeJS.Timeout | null = null
  private pairingAsked = false
  private wasOpen = false
  /**
   * Messages this device could not decrypt (Baileys gives only a CIPHERTEXT line, and asks the
   * sender again): chat -> message id -> its time. The phone sends them again on request.
   */
  private undecrypted = new Map<string, Map<string, number>>()
  /** When each chat last asked the phone to fill such a gap. */
  private refilledAt = new Map<string, number>()
  private refillLater = new Set<string>()
  /** Requests to the phone for gaps in the last minute, all chats together (after a reconnect many can come at once). */
  private refills: number[] = []
  /** Requests already made per chat for its current gaps: after 3 the phone is left alone. */
  private refillTries = new Map<string, number>()
  /** Linked in this worker's life (not an account kept from before): its history is coming. */
  private newLink = false
  private syncQuiet: NodeJS.Timeout | null = null
  /**
   * "Syncing" ends 60 s after the last piece of history too: a phone that never says the history
   * is over (or a status lost in a reconnect) must not leave the banner on.
   */
  private syncEndLater(): void {
    if (this.syncQuiet) clearTimeout(this.syncQuiet)
    this.syncQuiet = setTimeout(() => {
      this.syncQuiet = null
      if (this.syncing) {
        this.syncing = false
        this.hooks.changed()
      }
    }, 60_000)
    this.syncQuiet.unref?.()
  }
  private generation = 0
  /** The WhatsApp Web version of the last connect. */
  private version: Version | undefined

  constructor(
    readonly id: string,
    readonly dir: string,
    readonly key: Buffer,
    private readonly log: (m: string) => void,
    private readonly hooks: SessionHooks,
    /** Link with a code typed on the phone instead of a QR. */
    private readonly pairPhone: string | null = null
  ) {
    this.store = new Store(dir, key, log)
  }

  get me(): string {
    const id = this.auth?.state.creds.me?.id
    return id ? jidNormalizedUser(id) : ''
  }

  get phone(): string {
    return this.me.split('@')[0]
  }

  get name(): string {
    return this.auth?.state.creds.me?.name || this.auth?.state.creds.me?.notify || ''
  }

  /** The phone's app: the Business app links as smba (Android) or smbi (iPhone). */
  get kind(): Account['kind'] {
    const p = this.auth?.state.creds.platform ?? ''
    return p.startsWith('smb') ? 'business' : 'personal'
  }

  get registered(): boolean {
    return !!this.auth?.state.creds.me?.id
  }

  async start(): Promise<void> {
    this.stopped = false
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    if (!this.auth) {
      await this.store.load()
      this.auth = await loadAuth(this.dir, this.key, this.log)
      this.newLink = !this.auth.state.creds.me?.id
    }
    await this.connect()
  }

  private logger() {
    const log = this.log
    const sink = new Writable({
      write(chunk, _enc, done) {
        try {
          const line = JSON.parse(String(chunk)) as { msg?: string; err?: { message?: string } }
          log(`whatsapp: ${String(line.msg ?? '').slice(0, 200)}${line.err?.message ? ` (${line.err.message.slice(0, 200)})` : ''}`)
        } catch {
          // a line that is not JSON: not ours to show
        }
        done()
      }
    })
    return pino({ level: 'error' }, sink)
  }

  private async connect(): Promise<void> {
    if (this.stopped || !this.auth) return
    const gen = ++this.generation
    this.setStatus('connecting')
    const version = await waVersion(!this.registered)
    if (this.stopped || gen !== this.generation) return
    this.version = version
    const logger = this.logger()
    const sock = makeWASocket({
      auth: this.auth.state,
      browser: Browsers.macOS('Desktop'),
      logger,
      ...(version ? { version } : {}),
      // Stay "offline": the phone keeps showing its own notifications.
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      shouldIgnoreJid: (jid) => jid === 'status@broadcast' || jid.endsWith('@newsletter'),
      getMessage: async (key) => {
        const chat = key.remoteJid ? this.store.canon(key.remoteJid) : null
        return chat && key.id ? (await this.store.find(chat, key.id))?.message ?? undefined : undefined
      },
      cachedGroupMetadata: async (jid) => this.cachedGroup(jid)
    })
    this.sock = sock
    const live = () => this.sock === sock && !this.stopped
    sock.ev.on('creds.update', () => {
      this.auth?.saveCreds()
      if (live()) this.hooks.changed()
    })
    sock.ev.on('connection.update', (u) => {
      if (!live()) return
      if (u.qr) {
        if (this.pairPhone) {
          if (!this.pairingAsked) {
            this.pairingAsked = true
            sock
              .requestPairingCode(this.pairPhone)
              .then((code) => live() && this.hooks.pairingCode(code))
              .catch((e) => live() && this.hooks.ended('failed', (e as Error).message))
          }
        } else this.hooks.qr(u.qr)
      }
      if (u.receivedPendingNotifications !== undefined || u.isNewLogin) this.hooks.changed()
      if (u.connection === 'open') {
        this.failures = 0
        this.setStatus('open')
        void versionWorked(this.version)
        // Old wrong filing repaired, and chats still under a LID get their number when WhatsApp knows it.
        void this.repairSelfChat()
          .then(() => this.learnLids(Object.keys(this.store.meta.chats).filter((id) => id.endsWith('@lid'))))
          .catch((e) => this.log(`chat repair failed: ${(e as Error).message}`))
        if (!this.wasOpen) {
          this.wasOpen = true
          // A device just linked: the phone now sends its history.
          if (this.newLink) {
            this.syncing = true
            this.syncEndLater()
          }
          this.hooks.linked()
        }
        void this.loadGroups()
      }
      if (u.connection === 'close') this.closed(sock, (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode, u.lastDisconnect?.error?.message)
    })
    sock.ev.on('messaging-history.set', (h) => void this.history(h).catch((e) => this.log(`history not stored: ${(e as Error).message}`)))
    // Baileys 7 says only when the phone's history is over ('complete', or 'paused' after a quiet
    // while); it starts as "syncing" at the first open of a new link.
    sock.ev.on('messaging-history.status', () => {
      if (!live() || !this.syncing) return
      this.syncing = false
      this.hooks.changed()
    })
    sock.ev.on('chats.upsert', (chats) => this.chatsUpsert(chats))
    sock.ev.on('chats.update', (updates) => this.chatsUpdate(updates))
    sock.ev.on('chats.delete', (ids) => {
      for (const id of ids) {
        const c = this.store.canon(id)
        delete this.store.meta.chats[c]
        void this.store.dropChatFile(c)
      }
      this.store.touch()
      this.hooks.chats()
    })
    sock.ev.on('contacts.upsert', (cs) => this.contacts(cs))
    sock.ev.on('contacts.update', (cs) => this.contacts(cs as Contact[]))
    sock.ev.on('lid-mapping.update', (m) => void this.mapLid(m.lid, m.pn))
    // My own messages from the phone come to a contact's LID, and Baileys keeps only MY number as
    // their other address; the raw message also carries the contact's number (recipient_pn). Read
    // before Baileys decrypts it, so the message lands in the contact's chat, not a LID one.
    ;(sock.ws as unknown as { on(e: string, f: (node: { attrs?: Record<string, string> }) => void): void }).on('CB:message', (node) => {
      const pair = recipientLid(node?.attrs)
      if (pair) void this.mapLid(pair[0], pair[1]).catch(() => undefined)
    })
    // The phone can answer a request (older messages) with a result Baileys does not act on: logged.
    sock.ev.on('messages.upsert', ({ messages }) => {
      for (const m of messages) {
        const answer = m.message?.protocolMessage?.peerDataOperationRequestResponseMessage
        if (answer) this.log(`the phone answered a request: ${(answer.peerDataOperationResult ?? []).map((r) => Object.keys(r ?? {}).join('+') || 'empty').join(', ') || 'no result'}`)
      }
    })
    sock.ev.on('messages.upsert', ({ messages, type }) => void this.upsert(messages, type === 'notify').catch((e) => this.log(`message not stored: ${(e as Error).message}`)))
    sock.ev.on('messages.update', (updates) => void this.updates(updates).catch((e) => this.log(`update not stored: ${(e as Error).message}`)))
    sock.ev.on('messages.reaction', (rs) => void this.reactions(rs).catch((e) => this.log(`reaction not stored: ${(e as Error).message}`)))
    sock.ev.on('messages.delete', (d) => void this.deleted(d))
    sock.ev.on('groups.update', (gs) => {
      // Baileys picks a group's recipients from this cache: drop it so it asks again.
      for (const g of gs) if (g.id) (delete this.store.meta.groups[g.id], this.groupMeta.delete(g.id))
      for (const g of gs) if (g.id && g.subject) this.store.chat(g.id).name = g.subject
      this.store.touch()
      this.hooks.chats()
    })
    sock.ev.on('group-participants.update', (g) => {
      delete this.store.meta.groups[g.id]
      this.groupMeta.delete(g.id)
      this.store.touch()
    })
  }

  private closed(sock: WASocket, code: number | undefined, message: string | undefined): void {
    if (this.sock !== sock) return
    this.sock = null
    if (this.stopped) return
    // 405: WhatsApp refused the client version; ask for the current one on the next connect.
    if (code === 405) void versionRefused()
    if (code === DisconnectReason.loggedOut) {
      this.setStatus('loggedOut')
      this.hooks.ended('loggedOut')
      return
    }
    if (!this.registered && !this.wasOpen) {
      // Linking: the QRs ran out, or the phone said no.
      if (code === DisconnectReason.restartRequired) {
        void this.connect()
        return
      }
      this.setStatus('closed')
      this.hooks.ended(code === DisconnectReason.timedOut ? 'expired' : 'failed', message)
      return
    }
    if (code === DisconnectReason.connectionReplaced) {
      // Another program uses this same device link: do not fight over it.
      this.setStatus('closed')
      this.log('closed: this device link is in use somewhere else')
      return
    }
    this.setStatus('connecting')
    const wait = code === DisconnectReason.restartRequired ? 0 : BACKOFF[Math.min(this.failures, BACKOFF.length - 1)]
    this.failures++
    this.retry = setTimeout(() => {
      this.retry = null
      void this.connect()
    }, wait)
  }

  private setStatus(s: Account['status']): void {
    if (this.status === s) return
    this.status = s
    this.hooks.changed()
  }

  /** Closes the connection; the link stays (start() opens it again). */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.retry) clearTimeout(this.retry)
    if (this.syncQuiet) clearTimeout(this.syncQuiet)
    this.syncQuiet = null
    this.retry = null
    const sock = this.sock
    this.sock = null
    sock?.end(undefined)
    this.setStatus('closed')
    await Promise.all([this.auth?.flush(), this.store.flush()])
  }

  /** Unlinks this device on the phone (when connected) and deletes everything kept here. */
  async remove(): Promise<void> {
    const sock = this.sock
    if (sock && this.status === 'open') await sock.logout().catch(() => undefined)
    this.stopped = true
    if (this.retry) clearTimeout(this.retry)
    if (this.syncQuiet) clearTimeout(this.syncQuiet)
    this.syncQuiet = null
    this.sock = null
    sock?.end(undefined)
    this.auth?.cancel()
    await this.auth?.flush()
    await this.store.destroy()
  }

  /** The socket, or an error the panel can show. */
  ready(): WASocket {
    if (!this.sock || this.status !== 'open') throw Object.assign(new Error('WhatsApp is not connected for this account. Wait a moment, or check the phone.'), { code: 'unavailable' })
    return this.sock
  }

  // ---------- store updates ----------

  /** The chat a message belongs to, as the store keys it; learns LID -> phone on the way. */
  private chatOf(key: WAMessageKey): string {
    const remote = key.remoteJid ?? ''
    // Baileys' remoteJidAlt is the SENDER's other address: on my own messages it is my number, not
    // the chat's. Only someone else's message tells the chat's number.
    // (It can also be the recipient's number when the sender's is missing: kept then.)
    const alt = key.remoteJidAlt && !(key.fromMe && jidNormalizedUser(key.remoteJidAlt) === this.me) ? key.remoteJidAlt : undefined
    if (alt && remote.endsWith('@lid') && alt.endsWith('@s.whatsapp.net')) void this.mapLid(remote, alt)
    // Someone who writes from their number can carry their LID too: my own messages from the phone
    // may come to that LID, and must land in this same chat.
    if (alt && !key.fromMe && remote.endsWith('@s.whatsapp.net') && alt.endsWith('@lid')) void this.mapLid(alt, remote)
    if (key.participant && key.participantAlt) {
      const [lid, pn] = key.participant.endsWith('@lid') ? [key.participant, key.participantAlt] : [key.participantAlt, key.participant]
      if (lid.endsWith('@lid') && pn.endsWith('@s.whatsapp.net')) void this.mapLid(lid, pn)
    }
    return this.store.canon(alt && remote.endsWith('@lid') ? alt : remote)
  }

  /** My own LID (no device), when WhatsApp gave one. */
  private get myLid(): string {
    const lid = this.auth?.state.creds.me?.lid
    return lid ? jidNormalizedUser(lid) : ''
  }

  private async mapLid(lid: string, pn: string): Promise<void> {
    // Someone else's LID is never my number (that was the sender of my own message).
    if (jidNormalizedUser(pn) === this.me && jidNormalizedUser(lid) !== this.myLid) return
    if (await this.store.mapLid(lid, pn)) this.hooks.chats()
  }

  /** Phone numbers for the chats' LIDs that are still unknown here, from Baileys' own table. */
  private async learnLids(lids: Iterable<string>): Promise<void> {
    const repo = this.sock?.signalRepository as { lidMapping?: { getPNForLID(lid: string): Promise<string | null> } } | undefined
    if (!repo?.lidMapping) return
    for (const raw of new Set(lids)) {
      const lid = jidNormalizedUser(raw)
      if (!lid.endsWith('@lid') || this.store.meta.lidPn[lid] || lid === this.myLid) continue
      const pn = await repo.lidMapping.getPNForLID(lid).catch(() => null)
      if (pn) await this.mapLid(lid, pn)
    }
  }

  /**
   * Repairs what versions before 0.5.3 stored: my own messages filed under my number (the chat
   * named "You"), and LIDs of others mapped to my number. Messages go back to their chats.
   */
  private async repairSelfChat(): Promise<void> {
    const me = this.me
    if (!me) return
    let fixed = false
    for (const [lid, pn] of Object.entries(this.store.meta.lidPn)) {
      if (pn === me && lid !== this.myLid) {
        delete this.store.meta.lidPn[lid]
        fixed = true
      }
    }
    const list = await this.store.messages(me)
    const isMine = (jid: string) => {
      const j = jidNormalizedUser(jid)
      return j === me || (!!this.myLid && j === this.myLid)
    }
    const moves = new Map<string, WAMessage[]>()
    for (const m of list) {
      const remote = m.key.remoteJid ?? ''
      if (!remote || isMine(remote) || remote.endsWith('@g.us')) continue
      const to = this.store.canon(remote)
      if (to === me) continue
      moves.set(to, [...(moves.get(to) ?? []), m])
    }
    if (!moves.size && !fixed) return
    await this.learnLids([...moves.keys()])
    for (const [to, msgs] of moves) {
      const target = this.store.canon(to)
      await this.store.add(target, msgs)
      await this.store.remove(me, msgs.map((m) => m.key.id!))
      // Their transcripts follow them; the contact gets back the name its own messages carry.
      for (const m of msgs) {
        const old = `${me}/${m.key.id}`
        if (old in this.store.meta.transcripts) {
          this.store.meta.transcripts[`${target}/${m.key.id}`] = this.store.meta.transcripts[old]
          delete this.store.meta.transcripts[old]
        }
      }
      const theirName = [...msgs].reverse().find((m) => !m.key.fromMe && m.pushName)?.pushName
      if (theirName) (this.store.meta.contacts[target] ??= {}).notify ??= theirName
      const meta = this.store.chat(target)
      meta.t = Math.max(meta.t, ...msgs.map((m) => num(m.messageTimestamp)))
      await this.noteLast(target)
    }
    const left = await this.store.messages(me)
    if (!left.length) delete this.store.meta.chats[me]
    else await this.noteLast(me)
    this.store.touch()
    this.log(`moved ${[...moves.values()].reduce((n, x) => n + x.length, 0)} messages back to their chats`)
    this.hooks.chats()
  }

  /** Keeps the chat list's line of the newest message. */
  private async noteLast(chat: string): Promise<void> {
    const list = await this.store.messages(chat)
    const m = list[list.length - 1]
    const meta = this.store.chat(chat)
    if (!m) {
      delete meta.last
      return
    }
    const msg = this.msg(chat, m)
    meta.last = { id: msg.id, fromMe: msg.fromMe, from: msg.from, text: previewLine(msg).slice(0, 200), kind: msg.kind }
  }

  msg(chat: string, m: WAMessage): Msg {
    return toMsg(m, this.me, (j) => this.store.canon(j), this.store.meta.transcripts[`${chat}/${m.key.id}`] ?? null)
  }

  private applyChat(c: Partial<Chat> & { id?: string | null }, absolute: boolean): void {
    if (!c.id || c.id === 'status@broadcast' || c.id.endsWith('@newsletter')) return
    const meta = this.store.chat(this.store.canon(c.id))
    if (c.name) meta.name = c.name
    if (c.conversationTimestamp) meta.t = Math.max(meta.t, num(c.conversationTimestamp))
    if (c.unreadCount !== undefined && c.unreadCount !== null) {
      // From the history sync a count is the count; in an update, more than 0 means "this many more",
      // 0 "read", -1 "marked as unread" (as Baileys' own store reads them).
      if (absolute) meta.unread = Math.max(0, c.unreadCount)
      else if (c.unreadCount > 0) meta.unread += c.unreadCount
      else if (c.unreadCount === 0) meta.unread = 0
      else if (c.unreadCount === -1 && meta.unread === 0) meta.unread = 1
    }
    if (c.archived !== undefined && c.archived !== null) meta.archived = !!c.archived
    if ('pinned' in c) meta.pinned = c.pinned ? num(c.pinned) : 0
    if ('muteEndTime' in c) {
      const until = c.muteEndTime ? num(c.muteEndTime) : 0
      // Muted "always" comes as a time far ahead (or -1).
      meta.muteUntil = until < 0 ? -1 : until > 1e12 ? Math.floor(until / 1000) : until
    }
    if (c.readOnly !== undefined && c.readOnly !== null) meta.readOnly = !!c.readOnly
  }

  private chatsUpsert(chats: Chat[]): void {
    for (const c of chats) this.applyChat(c, true)
    this.store.touch()
    this.hooks.chats()
  }

  private chatsUpdate(updates: Partial<Chat>[]): void {
    for (const u of updates) this.applyChat(u, false)
    this.store.touch()
    this.hooks.chats()
  }

  private contacts(cs: Partial<Contact>[]): void {
    for (const c of cs) {
      if (!c.id) continue
      if (c.lid && c.phoneNumber) void this.mapLid(c.lid, c.phoneNumber)
      else if (c.id.endsWith('@lid') && c.phoneNumber) void this.mapLid(c.id, c.phoneNumber)
      const id = this.store.canon(c.phoneNumber && c.id.endsWith('@lid') ? c.phoneNumber : c.id)
      const meta = (this.store.meta.contacts[id] ??= {})
      if (c.name) meta.name = c.name
      if (c.notify) meta.notify = c.notify
      if (c.verifiedName) meta.verified = c.verifiedName
    }
    this.store.touch()
    this.hooks.chats()
  }

  private async history(h: { chats: Chat[]; contacts: Contact[]; messages: WAMessage[]; lidPnMappings?: { lid: string; pn: string }[]; syncType?: number | null }): Promise<void> {
    if (this.syncing) this.syncEndLater()
    for (const m of h.lidPnMappings ?? []) await this.store.mapLid(m.lid, m.pn)
    this.contacts(h.contacts)
    for (const c of h.chats) this.applyChat(c, true)
    const byChat = new Map<string, WAMessage[]>()
    let fresh = 0
    for (const m of h.messages) {
      if (!m.key?.id || !m.key.remoteJid || !isShown(m)) continue
      const chat = this.chatOf(m.key)
      if (chat === 'status@broadcast' || chat.endsWith('@newsletter')) continue
      if (m.pushName && !m.key.fromMe) this.notePush(m)
      const list = byChat.get(chat) ?? []
      list.push(m)
      byChat.set(chat, list)
    }
    this.regroup(byChat)
    for (const [filed, list] of byChat) {
      const meta = this.store.chat(filed)
      meta.t = Math.max(meta.t, ...list.map((m) => num(m.messageTimestamp)))
      const added = await this.store.add(filed, list)
      const chat = this.store.canon(filed)
      await this.noteLast(chat)
      this.gapClosed(chat, list)
      fresh += added.length
      if (added.length) this.hooks.messages(chat, added.map((m) => this.msg(chat, m)), false)
    }
    // Answers to "Load older" and "Get the last 50 again": whether the phone sent anything.
    if (h.syncType === proto.HistorySync.HistorySyncType.ON_DEMAND) this.log(`messages from the phone on request: ${h.messages.length}, ${fresh} new here`)
    this.store.touch()
    this.hooks.chats()
  }

  private notePush(m: WAMessage): void {
    const from = m.key.remoteJid?.endsWith('@g.us') ? m.key.participantAlt || m.key.participant : m.key.remoteJidAlt || m.key.remoteJid
    if (!from || !m.pushName) return
    const c = (this.store.meta.contacts[this.store.canon(from)] ??= {})
    if (c.notify !== m.pushName) {
      c.notify = m.pushName
      this.store.touch()
    }
  }

  /** A later message of a batch can tell an earlier one's LID: groups again by today's id. */
  private regroup(byChat: Map<string, WAMessage[]>): void {
    for (const [chat, list] of [...byChat]) {
      const target = this.store.canon(chat)
      if (target === chat) continue
      byChat.delete(chat)
      byChat.set(target, [...(byChat.get(target) ?? []), ...list])
    }
  }

  private async upsert(messages: WAMessage[], live: boolean): Promise<void> {
    // My own message to someone known only by LID: their number first, or it opens a second chat.
    await this.learnLids(messages.filter((m) => m.key.fromMe && m.key.remoteJid?.endsWith('@lid')).map((m) => m.key.remoteJid!))
    const byChat = new Map<string, WAMessage[]>()
    for (const m of messages) {
      if (!m.key?.id || !m.key.remoteJid) continue
      const chat = this.chatOf(m.key)
      if (chat === 'status@broadcast' || chat.endsWith('@newsletter')) continue
      if (m.pushName && !m.key.fromMe) this.notePush(m)
      if (m.messageStubType === WAMessageStubType.CIPHERTEXT) {
        this.noteUndecrypted(chat, m)
        continue
      }
      // Decrypted after all, even a reaction or an edit that is not shown: no gap any more.
      this.gapClosed(chat, [m])
      if (!isShown(m)) continue
      const list = byChat.get(chat) ?? []
      list.push(m)
      byChat.set(chat, list)
    }
    this.regroup(byChat)
    // Diagnosis of "my messages are gone": mine, filed under a LID no number is known for yet.
    const lidMine = [...byChat].filter(([c]) => c.endsWith('@lid')).reduce((n, [, l]) => n + l.filter((m) => m.key.fromMe).length, 0)
    if (lidMine) this.log(`${lidMine} of my messages kept in a chat known only by its LID (its number is not known yet)`)
    for (const [filed, list] of byChat) {
      const meta = this.store.chat(filed)
      meta.t = Math.max(meta.t, ...list.map((m) => num(m.messageTimestamp)))
      // My own message from another device means I read the chat there.
      if (list.some((m) => m.key.fromMe)) meta.unread = 0
      const added = await this.store.add(filed, list)
      // A LID mapped to its number meanwhile: the rest goes to the number's chat, as add() did.
      const chat = this.store.canon(filed)
      await this.noteLast(chat)
      this.gapClosed(chat, list)
      void this.refill(chat).catch((e) => this.log(`gap refill failed: ${(e as Error).message}`))
      if (!added.length) continue
      this.hooks.messages(chat, added.map((m) => this.msg(chat, m)), live)
      const theirs = added.filter(isIncoming)
      if (live && theirs.length) this.hooks.incoming(chat, theirs)
    }
    if (byChat.size) {
      this.store.touch()
      this.hooks.chats()
    }
  }

  private async updates(updates: { key: WAMessageKey; update: Partial<WAMessage> }[]): Promise<void> {
    const changed = new Map<string, Msg[]>()
    for (const { key, update } of updates) {
      if (!key.id || !key.remoteJid) continue
      const chat = this.chatOf(key)
      const out = await this.store.update(chat, key.id, (m) => {
        const next: WAMessage = { ...m }
        if (update.status !== undefined && update.status !== null) next.status = Math.max(m.status ?? 0, update.status)
        if (update.messageStubType) {
          next.messageStubType = update.messageStubType
          next.message = null
          this.hooks.mediaGone(chat, key.id!)
        } else if (update.message) {
          const edited = normalizeMessageContent(update.message)
          if (edited && getContentType(edited)) {
            next.message = edited
            ;(next as WAMessage & { edited?: boolean }).edited = true
          }
        }
        if (update.pollUpdates) next.pollUpdates = update.pollUpdates
        return next
      })
      if (out) changed.set(chat, [...(changed.get(chat) ?? []), this.msg(chat, out)])
    }
    for (const [chat, msgs] of changed) {
      await this.noteLast(chat)
      this.hooks.messages(chat, msgs, false)
    }
    if (changed.size) {
      this.store.touch()
      this.hooks.chats()
    }
  }

  private async reactions(rs: { key: WAMessageKey; reaction: WAMessage['reactions'] extends (infer R)[] | null | undefined ? R : never }[]): Promise<void> {
    const changed = new Map<string, Msg[]>()
    for (const { key, reaction } of rs) {
      if (!key.id || !key.remoteJid) continue
      const chat = this.chatOf(key)
      const out = await this.store.update(chat, key.id, (m) => {
        const next = { ...m, reactions: [...(m.reactions ?? [])] }
        updateMessageWithReaction(next, reaction)
        return next
      })
      if (out) changed.set(chat, [...(changed.get(chat) ?? []), this.msg(chat, out)])
    }
    for (const [chat, msgs] of changed) this.hooks.messages(chat, msgs, false)
  }

  private async deleted(d: { keys: WAMessageKey[] } | { jid: string; all: true }): Promise<void> {
    if ('all' in d) {
      const chat = this.store.canon(d.jid)
      await this.store.dropChatFile(chat)
      this.hooks.chats()
      return
    }
    // "Delete for me" on another device: the message goes here too.
    const changed = new Map<string, Msg[]>()
    for (const key of d.keys) {
      if (!key.id || !key.remoteJid) continue
      const chat = this.chatOf(key)
      this.hooks.mediaGone(chat, key.id)
      const out = await this.store.update(chat, key.id, (m) => ({ ...m, message: null, messageStubType: WAMessageStubType.REVOKE }))
      if (out) changed.set(chat, [...(changed.get(chat) ?? []), this.msg(chat, out)])
    }
    for (const [chat, msgs] of changed) this.hooks.messages(chat, msgs, false)
  }

  // ---------- groups ----------

  private toGroupMeta(g: GroupMetadata): GroupMeta {
    return {
      subject: g.subject ?? '',
      desc: g.desc ?? '',
      owner: g.ownerPn || g.owner ? this.store.canon(g.ownerPn || g.owner || '') : null,
      created: g.creation ?? null,
      participants: (g.participants ?? []).map((p) => ({ id: this.store.canon(p.phoneNumber || p.id), admin: !!p.admin })),
      announce: !!g.announce,
      at: Date.now()
    }
  }

  private groupMeta = new Map<string, GroupMetadata>()

  private async cachedGroup(jid: string): Promise<GroupMetadata | undefined> {
    return this.groupMeta.get(jid)
  }

  /** When every group was last loaded. */
  private groupsAt = 0
  /** Groups being asked now: one ask per group at a time. */
  private groupAsks = new Map<string, Promise<GroupMeta>>()

  /** Names and members of every group, on a connect (not again within GROUPS_EVERY). */
  private async loadGroups(): Promise<void> {
    const sock = this.sock
    if (!sock || Date.now() - this.groupsAt < GROUPS_EVERY) return
    try {
      const all = await sock.groupFetchAllParticipating()
      for (const g of Object.values(all)) {
        this.groupMeta.set(g.id, g)
        for (const p of g.participants ?? []) if (p.id?.endsWith('@lid') && p.phoneNumber) await this.store.mapLid(p.id, p.phoneNumber)
        this.store.meta.groups[g.id] = this.toGroupMeta(g)
        const c = this.store.chat(g.id)
        c.name = g.subject
        const mine = (g.participants ?? []).find((p) => this.store.canon(p.phoneNumber || p.id) === this.me || p.id === this.auth?.state.creds.me?.lid?.replace(/:\d+@/, '@'))
        c.readOnly = !!g.announce && !mine?.admin
      }
      this.groupsAt = Date.now()
      this.store.touch()
      this.hooks.chats()
    } catch (e) {
      this.log(`groups not loaded: ${(e as Error).message}`)
    }
  }

  /** A group's name and members: the kept ones at once (an old copy is asked again in the background). */
  async group(jid: string): Promise<GroupMeta> {
    const known = this.store.meta.groups[jid]
    if (!known) return this.askGroup(jid)
    if (Date.now() - known.at >= GROUP_TTL && this.status === 'open') void this.askGroup(jid).catch((e) => this.log(`group not loaded: ${(e as Error).message}`))
    return known
  }

  private askGroup(jid: string): Promise<GroupMeta> {
    let p = this.groupAsks.get(jid)
    if (!p) {
      p = (async () => {
        const g = await this.ready().groupMetadata(jid)
        this.groupMeta.set(jid, g)
        this.store.meta.groups[jid] = this.toGroupMeta(g)
        this.store.touch()
        return this.store.meta.groups[jid]
      })().finally(() => this.groupAsks.delete(jid))
      this.groupAsks.set(jid, p)
    }
    return p
  }

  // ---------- actions ----------

  /** The jid to send to: the chat id, a group, or a phone jid. */
  async send(chat: string, content: AnyMessageContent, quotedId?: string, messageId?: string): Promise<Msg> {
    chat = this.store.canon(chat)
    const sock = this.ready()
    const quoted = quotedId ? await this.store.find(chat, quotedId) : undefined
    // A file upload that hangs fails after 2 minutes instead of waiting for ever.
    const sent = await sock.sendMessage(chat, content, { ...(quoted ? { quoted } : {}), ...(messageId ? { messageId } : {}), mediaUploadTimeoutMs: 120_000 })
    if (!sent) throw new Error('WhatsApp did not take the message')
    await this.store.add(chat, [sent])
    await this.noteLast(chat)
    const meta = this.store.chat(chat)
    meta.t = Math.max(meta.t, num(sent.messageTimestamp))
    meta.unread = 0
    this.store.touch()
    this.hooks.chats()
    return this.msg(chat, sent)
  }

  async keyOf(chat: string, id: string): Promise<WAMessage> {
    const m = await this.store.find(this.store.canon(chat), id)
    if (!m) throw Object.assign(new Error('That message is no longer here.'), { code: 'not_found' })
    return m
  }

  /** The read marks still going to WhatsApp, by chat: an unread mark goes after them. */
  private reading = new Map<string, Promise<void>>()

  async markRead(chat: string): Promise<void> {
    const run = this.sendRead(chat)
    this.reading.set(chat, run)
    try {
      await run
    } finally {
      if (this.reading.get(chat) === run) this.reading.delete(chat)
    }
  }

  private async sendRead(chat: string): Promise<void> {
    const meta = this.store.chat(chat)
    const list = await this.store.messages(chat)
    const unreadTheirs = list.filter((m) => !m.key.fromMe && !m.messageStubType).slice(-Math.max(meta.unread, 1))
    const had = meta.unread
    meta.unread = 0
    this.store.touch()
    this.hooks.chats()
    const sock = this.sock
    if (!sock || this.status !== 'open' || !had) return
    if (unreadTheirs.length) await sock.readMessages(unreadTheirs.map((m) => m.key)).catch((e) => this.log(`read receipt failed: ${(e as Error).message}`))
    const last = list[list.length - 1]
    if (last) await sock.chatModify({ markRead: true, lastMessages: [{ key: last.key, messageTimestamp: last.messageTimestamp }] }, chat).catch((e) => this.log(`mark read on phone failed: ${(e as Error).message}`))
  }

  /**
   * Puts a chat in "To read" (Orca's own list) and marks it unread on WhatsApp, as the phone's
   * "Mark as unread" does; or takes it out of the list, with WhatsApp left as it is.
   * False when WhatsApp did not get the unread mark (not connected, or it failed).
   */
  async setToRead(chat: string, on: boolean): Promise<boolean> {
    // A read sent just before (the chat was open a moment ago) goes first: its unread 0 and its
    // read mark on WhatsApp must not land after this mark.
    if (on) {
      await this.reading.get(chat)?.catch(() => undefined)
      // Meanwhile the chat can have gone (deleted) or moved to its number: no empty chat comes back.
      chat = this.store.canon(chat)
      if (!this.store.meta.chats[chat]) throw Object.assign(new Error('That chat is no longer here.'), { code: 'not_found' })
    }
    const meta = this.store.chat(chat)
    meta.toRead = on ? Math.floor(Date.now() / 1000) : 0
    if (on && !meta.unread) meta.unread = 1
    this.store.touch()
    this.hooks.chats()
    if (!on) return true
    const sock = this.sock
    if (!sock || this.status !== 'open') return false
    const list = await this.store.messages(chat)
    const last = list[list.length - 1]
    if (!last) return false
    try {
      await sock.chatModify({ markRead: false, lastMessages: [{ key: last.key, messageTimestamp: last.messageTimestamp }] }, chat)
      return true
    } catch (e) {
      this.log(`mark unread on phone failed: ${(e as Error).message}`)
      return false
    }
  }

  private noteUndecrypted(chat: string, m: WAMessage): void {
    const gaps = this.undecrypted.get(chat) ?? new Map<string, number>()
    // A new gap gets its own tries, even after the old ones gave up.
    if (!gaps.has(m.key.id!)) this.refillTries.delete(chat)
    gaps.set(m.key.id!, num(m.messageTimestamp) || Math.floor(Date.now() / 1000))
    this.undecrypted.set(chat, gaps)
    this.log(`message not decrypted in a chat (${m.key.fromMe ? 'mine' : 'theirs'}): asking the phone again later`)
  }

  /** A gap noted under a LID that is now known by its number moves to that chat. */
  private rekeyGaps(): void {
    for (const [key, gaps] of [...this.undecrypted]) {
      const to = this.store.canon(key)
      if (to === key) continue
      this.undecrypted.delete(key)
      this.undecrypted.set(to, new Map([...(this.undecrypted.get(to) ?? []), ...gaps]))
    }
  }

  /** Messages that arrived after all (the retry worked, or the phone sent them again). */
  private gapClosed(chat: string, list: WAMessage[]): void {
    this.rekeyGaps()
    const gaps = this.undecrypted.get(chat)
    if (!gaps) return
    for (const m of list) if (m.key.id) gaps.delete(m.key.id)
    if (gaps.size) return
    this.undecrypted.delete(chat)
    this.refillTries.delete(chat)
  }

  /**
   * A chat with a message this device could not read: once a later message is here, asks the
   * phone for the messages before that one (they come back through the history event, decrypted
   * by the phone). Not before 20 s (Baileys' own retry may still bring it), at most once a minute.
   */
  private async refill(chat: string): Promise<void> {
    this.rekeyGaps()
    const gaps = this.undecrypted.get(chat)
    const sock = this.sock
    if (!gaps?.size || !sock || this.status !== 'open') return
    const now = Date.now() / 1000
    // A gap the phone never filled in a day stays as it is.
    for (const [id, t] of gaps) if (now - t > 86_400) gaps.delete(id)
    if (!gaps.size) {
      this.undecrypted.delete(chat)
      this.refillTries.delete(chat)
      return
    }
    const tries = this.refillTries.get(chat) ?? 0
    if (tries >= 3) return
    const last = Math.max(...gaps.values())
    if (now - last < 20) {
      if (!this.refillLater.has(chat)) {
        this.refillLater.add(chat)
        setTimeout(() => {
          this.refillLater.delete(chat)
          void this.refill(chat).catch((e) => this.log(`gap refill failed: ${(e as Error).message}`))
        }, 21_000).unref?.()
      }
      return
    }
    // Waits longer after each try: 1, then 5 minutes.
    if (Date.now() - (this.refilledAt.get(chat) ?? 0) < (tries > 1 ? 5 : 1) * 60_000) return
    this.refills = this.refills.filter((t) => Date.now() - t < 60_000)
    if (this.refills.length >= 5) return
    const list = await this.store.messages(chat)
    // From the first message after the newest gap back: the gaps are inside the 50 (unless 50
    // other messages lie between them).
    const anchor = list.find((m) => num(m.messageTimestamp) > last)
    if (!anchor) return
    this.refilledAt.set(chat, Date.now())
    this.refillTries.set(chat, tries + 1)
    this.refills.push(Date.now())
    await sock.fetchMessageHistory(50, anchor.key, num(anchor.messageTimestamp) * 1000).catch((e) => this.log(`gap refill failed: ${(e as Error).message}`))
  }

  /**
   * Asks the phone for older messages of a chat; they arrive through the history event. The
   * request's field is oldestMsgTimestampMs: milliseconds (as WhatsApp Web and whatsmeow send it).
   */
  async askOlder(chat: string): Promise<boolean> {
    const sock = this.sock
    const list = await this.store.messages(chat)
    const oldest = list[0]
    if (!sock || this.status !== 'open' || !oldest) return false
    await sock.fetchMessageHistory(50, oldest.key, num(oldest.messageTimestamp) * 1000)
    return true
  }

  /** When each chat last asked the phone again for its recent messages (refetch). */
  private refetchedAt = new Map<string, number>()
  /** Chats whose refetch is on its way (a double click asks once). */
  private refetching = new Set<string>()

  /**
   * Asks the phone again for the 50 messages before the newest one here: messages lost on this
   * computer (an update stopped the worker during a save, or they were filed under a LID) come back
   * through the history event; the ones still here are only merged. Once every 30 s per chat:
   * 'recent' then, false when not connected or the chat has no messages.
   */
  async refetch(chat: string): Promise<'asked' | 'recent' | false> {
    const sock = this.sock
    if (!sock || this.status !== 'open') return false
    if (this.refetching.has(chat) || Date.now() - (this.refetchedAt.get(chat) ?? 0) < 30_000) return 'recent'
    this.refetching.add(chat)
    try {
      const list = await this.store.messages(chat)
      const newest = list[list.length - 1]
      if (!newest) return false
      // The phone may file a chat under the contact's LID (WhatsApp is moving chats to LIDs) and
      // answers nothing for an address it does not use: asked under the number and every LID.
      const jids = new Set([chat])
      if (chat.endsWith('@s.whatsapp.net')) {
        for (const [lid, pn] of Object.entries(this.store.meta.lidPn)) if (pn === chat) jids.add(lid)
        const repo = sock.signalRepository as { lidMapping?: { getLIDForPN(pn: string): Promise<string | null> } } | undefined
        const lid = await repo?.lidMapping?.getLIDForPN(chat).catch(() => null)
        if (lid) jids.add(jidNormalizedUser(lid))
      }
      let sent = 0
      let error: unknown = null
      for (const jid of jids) {
        try {
          await sock.fetchMessageHistory(50, { ...newest.key, remoteJid: jid }, num(newest.messageTimestamp) * 1000)
          sent++
        } catch (e) {
          error = e
          this.log(`asking the phone again failed (${jid.endsWith('@lid') ? 'LID' : 'number'}): ${(e as Error).message}`)
        }
      }
      // One request that went out is enough: the phone answers that one.
      if (!sent) throw error
      this.log(`asked the phone again for a chat's last 50 messages (${sent} of ${jids.size} address${jids.size === 1 ? '' : 'es'})`)
      this.refetchedAt.set(chat, Date.now())
      return 'asked'
    } finally {
      this.refetching.delete(chat)
    }
  }

  async download(m: WAMessage): Promise<Buffer> {
    const sock = this.ready()
    return downloadMediaMessage(m, 'buffer', {}, { logger: this.logger(), reuploadRequest: (msg) => sock.updateMediaMessage(msg) })
  }

  /** The picture's URL, null when there is none; any other failure throws (the caller decides). */
  async avatar(jid: string): Promise<string | null> {
    return (await this.ready().profilePictureUrl(jid, 'preview')) ?? null
  }
}
