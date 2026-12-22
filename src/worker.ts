// The plugin's worker: the only part that talks to WhatsApp. It keeps one connection per linked
// account, answers the panel's requests and posts what changes.
import type { OrcaWorkerApi } from 'orca/worker'
import { quietConsole } from './quiet.ts'
import type { AnyMessageContent, WAMessage } from 'baileys'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { rm } from 'node:fs/promises'
import { Worker } from 'node:worker_threads'
import QRCode from 'qrcode'
import { FORWARDABLE, emojiIn, isEmoji, isShown, isViewOnce, num, toMsg, userPart } from './convert.ts'
import { BURST_MAX, BURST_MS, createBadge, noteFor, quietReason, unreadChats } from './notes.ts'
import { createNotifier, focusedWorktree, openInOrca } from './notify.ts'
import type { Notifier, NotifierOptions } from './notify.ts'
import type { Account, ChatRow, LinkUpdate, Msg, Names, QrMatrix, SearchHit } from './protocol.ts'
import { keepVersionIn, Session } from './session.ts'
import type { SessionHooks } from './session.ts'
import { Transcriber } from './stt.ts'
import { AvatarDisk, MediaDisk } from './cache.ts'
import { clearCopies, copyToClipboard } from './clip.ts'
import { COPY_MAX, COPY_SPANS, chatTextFileName, copyChatText, copyFileName, copyMessage, namedText, spanOf, uniqueNames } from './copymsg.ts'
import { isSilent, parseWav, record } from './voice.ts'
import type { Recording } from './voice.ts'
import { dataRoot, newKey } from './vault.ts'
import { PER_CHAT } from './store.ts'

// Before anything can print a Signal session's keys to Orca's log.
quietConsole()

const LIST_KEY = 'accounts'
/** Pieces of a file the worker hands the panel: base64 stays under Orca's 1 MiB answer. */
export const PART_BYTES = 600 * 1024
/** Files opened, copied or sent here, at most (Orca's save dialog itself stops at 64 MiB). */
export const MEDIA_MAX = 100 * 1024 * 1024
/** Files kept in memory for the panel's pieces; the least used go past this (they stay on disk). */
const MEDIA_CACHE = 32 * 1024 * 1024
/** A file used this recently is not taken out of memory (its next piece is coming). */
const MEDIA_BUSY_MS = 10_000
/** Downloaded files kept on disk per account; the least used go past this. */
const MEDIA_DISK = 1024 * 1024 * 1024
/** A profile picture is asked again after 3 days; "no picture" after 1 day. */
const AVATAR_FRESH = 3 * 86_400_000
const AVATAR_NONE_FRESH = 86_400_000
/** Event payloads stay well under Orca's 256 KiB. */
const EVENT_BYTES = 200 * 1024
/** A panel renews its focus every 60 s: past this, it is gone (closed without saying so). */
const FOCUS_MS = 90_000
/** Answers stay under Orca's 1 MiB. */
const ANSWER_BYTES = 900 * 1024
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v))

type Saved = { id: string; label: string; storedIn: 'keychain' | 'storage'; muted?: boolean }

const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length < 200
/** Account ids name a folder: only the shape the worker makes. */
const isAcct = (v: unknown): v is string => typeof v === 'string' && /^a[0-9a-f]{12}$/.test(v)
const isJid = (v: unknown): v is string => isId(v) && /^[\w.:+-]+@(s\.whatsapp\.net|g\.us|lid)$/.test(v)
function bad(message: string): never {
  throw Object.assign(new Error(message), { code: 'invalid_params' })
}

/** The QR's modules as a bitset, row by row. */
export function qrMatrix(text: string): QrMatrix {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'L' })
  const { size, data } = qr.modules
  const bits = new Uint8Array(Math.ceil((size * size) / 8))
  for (let i = 0; i < size * size; i++) if (data[i]) bits[i >> 3] |= 1 << (7 - (i & 7))
  return { size, bits: Buffer.from(bits).toString('base64') }
}

/** "+39 333 1234567" style, from a jid or digits. */
export function phoneLabel(jid: string): string {
  const d = userPart(jid)
  return /^\d{6,}$/.test(d) ? `+${d}` : d
}

let shutdown: (() => Promise<void>) | null = null
let notifier: Notifier | null = null
/** Tests keep notifications off alerter, also on a Mac that has it. Call before activate. */
let testNotify: NotifierOptions | null = null
export function useNotifyOptions(options: NotifierOptions | null): void {
  testNotify = options
}
/** The plugin log while the worker runs: says whether Orca waited for the last saves on stop. */
let stopLog: ((m: string) => void) | null = null

export async function deactivate(): Promise<void> {
  const log = stopLog
  log?.('stopping: saving the chats')
  notifier?.dispose()
  notifier = null
  await shutdown?.()
  shutdown = null
  log?.('stopped: chats saved')
}

export default function activate(orca: OrcaWorkerApi): void {
  const log = (m: string) => orca.log(m)
  stopLog = log
  const root = dataRoot()
  // Files copied more than a day ago go, even when nobody copies again (they are not sealed).
  void clearCopies(join(root, 'copies')).catch(() => undefined)
  const sessions = new Map<string, Session>()
  const links = new Map<string, { session: Session; key: string; done: boolean }>()
  const transcriber = new Transcriber(root, new URL('./stt-worker.mjs', import.meta.url), log)
  keepVersionIn(join(root, 'wa-version.json'))
  /** The chat each visible panel shows: no notification for it, its new messages count as read. */
  const focus = new Map<string, { acct: string; chat: string; at: number }>()
  /** Native notifications on a Mac with alerter (a click opens the chat), else Orca's own. */
  const notes = createNotifier(
    orca as unknown as Parameters<typeof createNotifier>[0],
    'whatsapp-orca',
    new URL('../assets/notify.png', import.meta.url),
    { app: 'WhatsApp', ...testNotify }
  )
  notifier?.dispose()
  notifier = notes

  // ---------- posting, in batches ----------

  const timers = new Map<string, NodeJS.Timeout>()
  function later(key: string, ms: number, fn: () => void) {
    if (timers.has(key)) return
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key)
        fn()
      }, ms)
    )
  }
  const pending = new Map<string, { acct: string; chat: string; fresh: Map<string, Msg>; changed: Map<string, Msg> }>()
  function postMessages() {
    for (const [k, p] of pending) {
      pending.delete(k)
      for (const [event, map] of [
        ['messages.new', p.fresh],
        ['messages.changed', p.changed]
      ] as const) {
        let batch: Msg[] = []
        let size = 0
        const send = () => {
          if (batch.length) orca.panels.post(event, { acct: p.acct, chat: p.chat, messages: batch })
          batch = []
          size = 0
        }
        for (const m of map.values()) {
          const n = Buffer.byteLength(JSON.stringify(m))
          if (n > EVENT_BYTES) continue
          if (size + n > EVENT_BYTES) send()
          batch.push(m)
          size += n
        }
        send()
      }
    }
  }
  /** Only chats a panel has open get their messages posted; the rest show in the chat list. */
  function watched(acct: string, chat: string): boolean {
    // Compared as the store keys it now: a chat moved from its LID to its number while open.
    const canon = (j: string) => sessions.get(acct)?.store.canon(j) ?? j
    for (const f of focus.values()) if (f.acct === acct && canon(f.chat) === chat && Date.now() - f.at < FOCUS_MS) return true
    return false
  }
  function queueMessages(acct: string, chat: string, msgs: Msg[], fresh: boolean) {
    if (!watched(acct, chat)) return
    const k = `${acct}\n${chat}`
    const p = pending.get(k) ?? { acct, chat, fresh: new Map(), changed: new Map() }
    for (const m of msgs) {
      if (fresh || p.fresh.has(m.id)) p.fresh.set(m.id, m)
      else p.changed.set(m.id, m)
    }
    pending.set(k, p)
    later('messages', 250, postMessages)
  }

  // ---------- accounts ----------

  /** Muted accounts, as last read from the list (the badge counts without waiting for storage). */
  const mutedAccts = new Set<string>()
  async function saved(): Promise<Saved[]> {
    const list = await readSaved()
    mutedAccts.clear()
    for (const x of list) if (x.muted) mutedAccts.add(x.id)
    return list
  }
  async function readSaved(): Promise<Saved[]> {
    const v = (await orca.storage.get(LIST_KEY).catch(() => null)) as unknown
    return Array.isArray(v) ? (v as Saved[]).filter((s) => s && isAcct(s.id)) : []
  }
  /** Changes to the account list run one after the other: a rename and a removal never cross. */
  let listChain: Promise<unknown> = Promise.resolve()
  function editList(change: (list: Saved[]) => Saved[]): Promise<void> {
    const run = listChain.then(async () => {
      await orca.storage.set(LIST_KEY, change(await saved()) as never)
    })
    listChain = run.catch(() => undefined)
    return run
  }

  async function useKeychain(): Promise<boolean> {
    try {
      return (await orca.host.call('secrets.protection')).status === 'os-keyring'
    } catch {
      return false
    }
  }
  async function keyOf(s: Saved): Promise<string | null> {
    const v = s.storedIn === 'keychain' ? await orca.secrets.get(`key.${s.id}`) : ((await orca.storage.get(`key.${s.id}`)) as string | null)
    return typeof v === 'string' ? v : null
  }

  async function accounts(): Promise<Account[]> {
    return (await saved()).map((s) => {
      const x = sessions.get(s.id)
      return {
        id: s.id,
        label: s.label,
        kind: x?.kind ?? 'personal',
        phone: x?.phone ?? '',
        name: x?.name ?? '',
        status: x?.status ?? 'closed',
        syncing: x?.syncing ?? false,
        muted: !!s.muted
      }
    })
  }
  const postAccounts = () => {
    later('accounts', 200, () => void accounts().then((a) => orca.panels.post('accounts.changed', { accounts: a })))
    badgeLater()
  }

  // ---------- status bar ----------

  /**
   * "💬 N": chats with unread messages over all accounts, muted chats left out; hidden at none.
   * Declaring the item also keeps this worker (and so the WhatsApp sessions and notifications)
   * running while the plugin is enabled, with no panel open.
   */
  const badge = createBadge((method, params) => orca.host.call(method, params), log)
  function badgeLater() {
    later('badge', 500, () => {
      let n = 0
      // A muted account counts no more than a muted chat.
      for (const s of sessions.values()) if (!mutedAccts.has(s.id)) n += unreadChats(Object.values(s.store.meta.chats))
      void badge(n)
    })
  }
  // A mute that runs out brings its chat back into the count.
  const badgeTick = setInterval(badgeLater, 60_000)
  ;(badgeTick as unknown as { unref?: () => void }).unref?.()

  function hooks(acct: string, link?: string): SessionHooks {
    const linkUpdate = (u: Omit<LinkUpdate, 'linkId'>) => link && orca.panels.post('link.update', { linkId: link, ...u })
    return {
      changed: postAccounts,
      qr: (qr) => linkUpdate({ status: 'waiting', qr: qrMatrix(qr) }),
      pairingCode: (code) => linkUpdate({ status: 'waiting', code }),
      linked: () => {
        if (link) void finishLink(link).catch((e) => linkUpdate({ status: 'failed', error: (e as Error).message }))
      },
      ended: (reason, detail) => {
        if (link && links.has(link)) {
          const l = links.get(link)!
          links.delete(link)
          if (!l.done) {
            void l.session.remove()
            linkUpdate({ status: reason === 'expired' ? 'expired' : 'failed', error: detail })
            return
          }
        }
        if (reason === 'loggedOut') {
          log(`account ${acct} was unlinked on the phone`)
          void forget(acct)
        }
      },
      chats: () => {
        later(`chats.${acct}`, 500, () => {
          // Posted only when the list the panel shows changed (a contact's new pushName often does not).
          const s = sessions.get(acct)
          const rows = s ? chatList(s) : []
          const shown = s ? createHash('sha1').update(JSON.stringify([rows, names(s, rows.map((r) => r.last?.from))])).digest('base64') : ''
          if (s && listSent.get(acct) === shown) return
          listSent.set(acct, shown)
          orca.panels.post('chats.changed', { acct })
        })
        badgeLater()
      },
      messages: (chat, msgs, fresh) => queueMessages(acct, chat, msgs, fresh),
      incoming: (chat, msgs) => void notify(acct, chat, msgs),
      mediaGone: (chat, id) => {
        dropMedia(`${acct}/${chat}/${id}`)
        const s = sessions.get(acct)
        if (s) void diskOf(s).media.drop(`${chat}/${id}`)
      }
    }
  }

  /** Per account, a digest of the chat list as last posted. */
  const listSent = new Map<string, string>()

  async function startAll(): Promise<void> {
    for (const s of await saved()) {
      if (sessions.has(s.id)) continue
      const key = await keyOf(s).catch(() => null)
      if (!key) {
        log(`account ${s.id}: no key found, it needs a new link`)
        continue
      }
      const session = new Session(s.id, join(root, 'accounts', s.id), Buffer.from(key, 'base64'), log, hooks(s.id))
      sessions.set(s.id, session)
      session
        .start()
        .catch((e) => log(`account ${s.id} did not start: ${(e as Error).message}`))
        // The chats come from disk first: count them even before (or without) the phone.
        .finally(badgeLater)
    }
    postAccounts()
  }

  async function finishLink(linkId: string): Promise<void> {
    const l = links.get(linkId)
    if (!l || l.done) return
    l.done = true
    const s = l.session
    let keychain = false
    try {
      keychain = await useKeychain()
      if (keychain) await orca.secrets.set(`key.${s.id}`, l.key)
      else await orca.storage.set(`key.${s.id}`, l.key)
      const label = s.kind === 'business' ? 'WhatsApp Business' : 'WhatsApp'
      // The same number linked again keeps its mute.
      const wasMuted = (await saved()).some((x) => x.muted && sessions.get(x.id)?.phone === s.phone && !!s.phone)
      await editList((list) => [...list, { id: s.id, label, storedIn: keychain ? 'keychain' : 'storage', ...(wasMuted ? { muted: true } : {}) }])
    } catch (e) {
      // Not kept: unlink it from the phone and delete its key and files, or it lingers as a ghost.
      if (links.get(linkId) === l) links.delete(linkId)
      await orca.secrets.delete(`key.${s.id}`).catch(() => undefined)
      await orca.storage.delete(`key.${s.id}`).catch(() => undefined)
      await s.remove().catch(() => undefined)
      throw e
    }
    sessions.set(s.id, s)
    // From now on the session reports as an account (its link hooks keep only the link's first open).
    if (links.get(linkId) === l) links.delete(linkId)
    orca.panels.post('link.update', { linkId, status: 'linked', accountId: s.id })
    // The same phone linked before: that link is dead on the phone. Dropped only now, once the new
    // one is safely kept.
    for (const old of await saved()) {
      const o = sessions.get(old.id)
      if (old.id !== s.id && o && o.phone && o.phone === s.phone) await forget(old.id)
    }
    postAccounts()
  }

  async function forget(acct: string): Promise<void> {
    const s = sessions.get(acct)
    sessions.delete(acct)
    listSent.delete(acct)
    const d = disks.get(acct)
    disks.delete(acct)
    d?.avatars.cancel()
    d?.media.cancel()
    await d?.avatars.flush().catch(() => undefined)
    await s?.remove().catch((e) => log(`account files not removed: ${(e as Error).message}`))
    await editList((list) => list.filter((x) => x.id !== acct))
    await orca.secrets.delete(`key.${acct}`).catch(() => undefined)
    await orca.storage.delete(`key.${acct}`).catch(() => undefined)
    for (const k of [...media.keys()]) if (k.startsWith(`${acct}/`)) dropMedia(k)
    postAccounts()
  }

  function session(acct: unknown): Session {
    if (!isAcct(acct)) bad('acct is required')
    const s = sessions.get(acct)
    if (!s) throw Object.assign(new Error('This account is not linked any more.'), { code: 'not_found' })
    return s
  }

  // ---------- names ----------

  function nameOf(s: Session, jid: string): string {
    if (jid === s.me) return 'You'
    const chat = s.store.meta.chats[jid]
    if (jid.endsWith('@g.us')) return chat?.name || s.store.meta.groups[jid]?.subject || 'Group'
    const c = s.store.meta.contacts[jid]
    if (c?.name) return c.name
    if (c?.verified) return c.verified
    if (chat?.name) return chat.name
    if (c?.notify) return jid.endsWith('@lid') ? `~ ${c.notify}` : `${phoneLabel(jid)} ~ ${c.notify}`
    return jid.endsWith('@lid') ? 'Unknown' : phoneLabel(jid)
  }
  function names(s: Session, jids: Iterable<string | null | undefined>): Names {
    const out: Names = {}
    for (const j of jids) if (j && !(j in out)) out[j] = nameOf(s, j)
    return out
  }
  function msgJids(m: Msg): string[] {
    return [m.from, m.quoted?.from ?? null, ...m.mentions, ...m.reactions.flatMap((r) => r.from)].filter((x): x is string => !!x)
  }

  // ---------- notifications ----------

  const burst = new Map<string, number[]>()
  async function notify(acct: string, chat: string, msgs: WAMessage[]): Promise<void> {
    const s = sessions.get(acct)
    if (!s) return
    // The open chat as the store keys it now (it may have moved from its LID to its number).
    const open = [...focus.values()].map((f) => ({ ...f, chat: s.store.canon(f.chat) }))
    const quiet = quietReason(s.store.meta.chats[chat]?.muteUntil, open, acct, chat, FOCUS_MS)
    // A muted account: no notification (an open chat is still read, as below).
    if (mutedAccts.has(acct) && quiet !== 'open') return
    if (quiet === 'muted') return
    if (quiet === 'open') {
      // Open in a visible panel: read, as WhatsApp Web does.
      void s.markRead(chat)
      return
    }
    const all = await saved()
    // Muted meanwhile (the list was just read again).
    if (mutedAccts.has(acct)) return
    const account = all.length > 1 ? all.find((x) => x.id === acct)?.label || null : null
    // The slots are taken at once (no await in between): two chats at the same time share the limit.
    const times = (burst.get(acct) ?? []).filter((t) => Date.now() - t < BURST_MS)
    const shown = msgs.slice(-BURST_MAX).slice(0, Math.max(0, BURST_MAX - times.length))
    times.push(...shown.map(() => Date.now()))
    burst.set(acct, times)
    for (const m of shown) {
      await notes.show(noteFor(acct, chat, s.msg(chat, m), (j) => nameOf(s, j), account))
    }
  }

  // ---------- disk caches ----------

  const disks = new Map<string, { media: MediaDisk; avatars: AvatarDisk }>()
  function diskOf(s: Session) {
    let d = disks.get(s.id)
    if (!d) {
      d = { media: new MediaDisk(join(s.dir, 'media'), s.key, MEDIA_DISK, log), avatars: new AvatarDisk(join(s.dir, 'avatars.enc'), s.key, log) }
      disks.set(s.id, d)
    }
    return d
  }

  // ---------- media ----------

  /** In the order used: the least used first. `at`: last used. */
  const media = new Map<string, { buf: Buffer; mime: string; at: number }>()
  let mediaBytes = 0
  function dropMedia(k: string) {
    const m = media.get(k)
    if (m) mediaBytes -= m.buf.length
    media.delete(k)
  }
  /** Keeps a file in memory too, the least used out past MEDIA_CACHE. */
  function remember(k: string, entry: { buf: Buffer; mime: string; at: number }) {
    media.set(k, entry)
    mediaBytes += entry.buf.length
    for (const [key, v] of media) {
      if (mediaBytes <= MEDIA_CACHE) break
      // A file read in pieces right now (a video, a save) stays: else each piece reads it whole again.
      if (key !== k && Date.now() - v.at > MEDIA_BUSY_MS) {
        mediaBytes -= v.buf.length
        media.delete(key)
      }
    }
  }
  const loadingMedia = new Map<string, Promise<{ buf: Buffer; mime: string }>>()
  async function mediaOf(s: Session, chat: string, id: string): Promise<{ buf: Buffer; mime: string }> {
    const k = `${s.id}/${chat}/${id}`
    const hit = media.get(k)
    if (hit) {
      // Used now: to the end of the order.
      hit.at = Date.now()
      media.delete(k)
      media.set(k, hit)
      return hit
    }
    let p = loadingMedia.get(k)
    if (!p) {
      p = (async () => {
        const disk = diskOf(s).media
        const kept = await disk.get(`${chat}/${id}`)
        if (kept) {
          const entry = { ...kept, at: Date.now() }
          remember(k, entry)
          return entry
        }
        const m = await s.keyOf(chat, id)
        const msg = s.msg(chat, m)
        if (isViewOnce(m.message)) bad('A "view once" message opens only on the phone')
        if (!msg.media) bad('This message has no file')
        if (msg.media.size > MEDIA_MAX) throw Object.assign(new Error('This file is too large to open here (over 100 MB). Open it on the phone.'), { code: 'invalid_params' })
        const buf = await s.download(m)
        if (buf.length > MEDIA_MAX) throw Object.assign(new Error('This file is too large to open here (over 100 MB).'), { code: 'invalid_params' })
        const entry = { buf, mime: msg.media.mime, at: Date.now() }
        // Kept on disk too: the next start opens it without a download.
        await disk.put(`${chat}/${id}`, buf, msg.media.mime).catch((e) => log(`file not cached: ${(e as Error).message}`))
        remember(k, entry)
        return entry
      })().finally(() => loadingMedia.delete(k))
      loadingMedia.set(k, p)
    }
    return p
  }

  // ---------- uploads ----------

  type Upload = {
    acct: string
    chat: string
    name: string
    mime: string
    size: number
    caption: string
    replyTo?: string
    asDocument: boolean
    thumb?: Buffer
    seconds?: number
    width?: number
    height?: number
    parts: Buffer[]
    got: number
    timer: NodeJS.Timeout
  }
  const uploads = new Map<string, Upload>()

  function contentOf(u: Upload, buf: Buffer): AnyMessageContent {
    const caption = u.caption || undefined
    const thumb = u.thumb ? { jpegThumbnail: u.thumb.toString('base64') } : {}
    if (!u.asDocument) {
      if (/^image\/(jpeg|png|webp)$/.test(u.mime) && buf.length <= 16 * 1024 * 1024) {
        return { image: buf, caption, mimetype: u.mime === 'image/jpeg' ? 'image/jpeg' : u.mime, ...thumb, ...(u.width ? { width: u.width, height: u.height } : {}) } as AnyMessageContent
      }
      if (u.mime === 'video/mp4' && buf.length <= 64 * 1024 * 1024) return { video: buf, caption, mimetype: 'video/mp4', ...thumb, ...(u.seconds ? { seconds: Math.round(u.seconds) } : {}) } as AnyMessageContent
      if (/^audio\/(mpeg|mp4|aac|ogg|amr)/.test(u.mime) && buf.length <= 16 * 1024 * 1024) return { audio: buf, mimetype: u.mime, seconds: Math.max(1, Math.round(u.seconds ?? 1)) } as AnyMessageContent
    }
    return { document: buf, mimetype: u.mime || 'application/octet-stream', fileName: u.name, caption, ...thumb } as AnyMessageContent
  }

  // ---------- handlers ----------

  /** A web link in Orca's own browser (the panel asked the person where to open it). */
  orca.panels.handle('link.orca', async ({ url }) => {
    await openInOrca(String(url ?? ''), undefined, await focusedWorktree(() => orca.host.call('workspace.readContext')))
    return { ok: true as const }
  })

  orca.panels.handle('accounts.list', async () => ({ accounts: await accounts() }))

  orca.panels.handle('account.rename', async ({ id, label }) => {
    if (!isAcct(id) || typeof label !== 'string' || !label.trim() || label.length > 60) bad('A name of 1-60 characters')
    await editList((list) => list.map((s) => (s.id === id ? { ...s, label: label.trim() } : s)))
    postAccounts()
    return { ok: true as const }
  })

  orca.panels.handle('account.mute', async ({ id, muted }) => {
    if (!isAcct(id) || typeof muted !== 'boolean') bad('id and muted are required')
    await editList((list) => list.map((s) => (s.id === id ? { ...s, muted } : s)))
    // At once, not at the next read of the list: notifications and the count follow now.
    if (muted) mutedAccts.add(id)
    else mutedAccts.delete(id)
    postAccounts()
    return { ok: true as const }
  })

  orca.panels.handle('account.remove', async ({ id }) => {
    if (!isAcct(id)) bad('id is required')
    await forget(id)
    return { ok: true as const }
  })

  orca.panels.handle('link.start', async (input) => {
    const phone = input?.phone ? String(input.phone).replace(/\D/g, '') : null
    if (phone !== null && (phone.length < 8 || phone.length > 15)) bad('The phone number with the country code, digits only')
    // One link at a time: a new one replaces the one not finished.
    for (const [id, l] of links) {
      links.delete(id)
      if (!l.done) await l.session.remove()
    }
    const linkId = randomBytes(8).toString('hex')
    const acct = `a${randomBytes(6).toString('hex')}`
    const key = newKey()
    const s = new Session(acct, join(root, 'accounts', acct), Buffer.from(key, 'base64'), log, hooks(acct, linkId), phone)
    links.set(linkId, { session: s, key, done: false })
    s.start().catch((e) => {
      links.delete(linkId)
      orca.panels.post('link.update', { linkId, status: 'failed', error: (e as Error).message })
    })
    return { linkId }
  })

  orca.panels.handle('link.cancel', async ({ linkId }) => {
    const l = links.get(String(linkId))
    links.delete(String(linkId))
    if (l && !l.done) await l.session.remove()
    return { ok: true as const }
  })

  /** The chat list as the panel shows it, newest first (pinned on top). */
  function chatList(s: Session): ChatRow[] {
    const now = Date.now() / 1000
    return Object.values(s.store.meta.chats)
      .filter((c) => c.t > 0 || c.id.endsWith('@g.us'))
      .filter((c) => !c.id.endsWith('@broadcast') && !c.id.endsWith('@newsletter'))
      .map((c) => ({
        id: c.id,
        name: nameOf(s, c.id),
        group: c.id.endsWith('@g.us'),
        unread: c.unread,
        t: c.t,
        archived: c.archived,
        pinned: c.pinned > 0,
        muted: c.muteUntil === -1 || c.muteUntil > now,
        readOnly: c.readOnly,
        toRead: !!c.toRead,
        last: c.last ? { fromMe: c.last.fromMe, from: c.last.from, text: c.last.text.slice(0, 200), kind: c.last.kind } : null
      }))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || (s.store.meta.chats[b.id].pinned - s.store.meta.chats[a.id].pinned) || b.t - a.t)
  }

  orca.panels.handle('chats.list', async ({ acct }) => {
    const s = session(acct)
    // Thousands of chats: the oldest go, so the answer stays under Orca's 1 MiB.
    let shown = chatList(s)
    // A chat's own name is in its row: `names` holds only the other senders of the last lines.
    const answer = () => {
      const ids = new Set(shown.map((r) => r.id))
      return { chats: shown, names: names(s, shown.map((r) => r.last?.from).filter((j) => j && !ids.has(j))), me: s.me }
    }
    while (shown.length > 50 && bytes(answer()) > ANSWER_BYTES) shown = shown.slice(0, Math.floor(shown.length * 0.8))
    return answer()
  })

  orca.panels.handle('messages.load', async ({ acct, chat, before }) => {
    const s = session(acct)
    if (!isJid(chat)) bad('chat is required')
    chat = s.store.canon(chat)
    const list = await s.store.messages(chat)
    let end = list.length
    if (before) {
      const i = list.findIndex((m) => m.key.id === before)
      end = i < 0 ? 0 : i
      // Nothing older here: ask the phone (it answers through the history sync, later). A chat
      // already at the kept maximum would drop what comes, so it is not asked.
      if (end === 0 && list.length < PER_CHAT) await s.askOlder(chat).catch((e) => log(`older messages not asked: ${(e as Error).message}`))
    }
    let start = Math.max(0, end - 60)
    let messages = list.slice(start, end).map((m) => s.msg(chat, m))
    // Pictures and long texts can make 60 messages heavy: fewer, under Orca's 1 MiB answer.
    while (messages.length > 5 && bytes(messages) > ANSWER_BYTES) {
      messages = messages.slice(Math.ceil(messages.length / 3))
      start = end - messages.length
    }
    const more = start > 0 || (s.status === 'open' && list.length < PER_CHAT)
    return { chat, messages, more, names: names(s, [chat, ...messages.flatMap(msgJids)]) }
  })

  orca.panels.handle('message.send', async ({ acct, chat, id, text, replyTo, mentions }) => {
    const s = session(acct)
    if (!isJid(chat)) bad('chat is required')
    chat = s.store.canon(chat)
    if (typeof text !== 'string' || !text.trim() || text.length > 60_000) bad('Text of 1-60000 characters')
    const ments = Array.isArray(mentions) ? mentions.filter(isJid).slice(0, 256) : []
    // The panel already shows the message under this id: WhatsApp gets the same one.
    const messageId = typeof id === 'string' && /^3EB0[0-9A-F]{18}$/.test(id) ? id : undefined
    return s.send(chat, { text, ...(ments.length ? { mentions: ments } : {}) }, isId(replyTo) ? replyTo : undefined, messageId)
  })

  orca.panels.handle('message.react', async ({ acct, chat, id, emoji }) => {
    const s = session(acct)
    if (!isJid(chat) || !isId(id) || typeof emoji !== 'string' || emoji.length > 32) bad('chat, id and emoji are required')
    chat = s.store.canon(chat)
    const m = await s.keyOf(chat, id)
    await s.ready().sendMessage(chat, { react: { text: emoji, key: m.key } })
    return { ok: true as const }
  })

  orca.panels.handle('message.forward', async ({ acct, chat, id, to }) => {
    const s = session(acct)
    if (!isJid(chat) || !isId(id) || !Array.isArray(to)) bad('chat, id and to are required')
    chat = s.store.canon(chat)
    // Each target with the id the panel sent, so `failed` names the chats as the panel knows them.
    const targets = [...new Map(to.filter(isJid).map((j) => [s.store.canon(j), j])).entries()]
    if (!targets.length || targets.length > 5) bad('Forward to 1-5 chats')
    const m = await s.keyOf(chat, id)
    const kind = s.msg(chat, m).kind
    if (!m.message || isViewOnce(m.message) || !FORWARDABLE.has(kind)) bad('This message cannot be forwarded')
    // Each chat on its own: one that fails does not stop the others, and is named in the answer.
    const failed: string[] = []
    let sent = 0
    for (const [t, asked] of targets) {
      try {
        await s.send(t, { forward: m })
        sent++
      } catch (e) {
        log(`forward failed: ${(e as Error).message}`)
        failed.push(asked)
      }
    }
    if (!sent) throw new Error('The message was not forwarded. Is WhatsApp connected?')
    return { sent, failed }
  })

  orca.panels.handle('message.delete', async ({ acct, chat, id }) => {
    const s = session(acct)
    if (!isJid(chat) || !isId(id)) bad('chat and id are required')
    chat = s.store.canon(chat)
    const m = await s.keyOf(chat, id)
    if (!m.key.fromMe) bad('Only your own messages can be deleted for everyone')
    await s.ready().sendMessage(chat, { delete: m.key })
    return { ok: true as const }
  })

  orca.panels.handle('message.edit', async ({ acct, chat, id, text }) => {
    const s = session(acct)
    if (!isJid(chat) || !isId(id) || typeof text !== 'string' || !text.trim() || text.length > 60_000) bad('chat, id and text are required')
    chat = s.store.canon(chat)
    const m = await s.keyOf(chat, id)
    if (!m.key.fromMe) bad('Only your own messages can be edited')
    await s.ready().sendMessage(chat, { text, edit: m.key })
    return { ok: true as const }
  })

  orca.panels.handle('message.copy', async ({ acct, chat, id }) => {
    const s = session(acct)
    if (!isJid(chat) || !isId(id)) bad('chat and id are required')
    chat = s.store.canon(chat)
    const m = await s.keyOf(chat, id)
    const msg = s.msg(chat, m)
    if (msg.kind === 'deleted' || msg.kind === 'system') bad('This message cannot be copied')
    const from = msg.fromMe ? s.me : msg.from
    const known = from ? nameOf(s, from) : 'Unknown'
    const who = {
      // A sender with no name here: the name they set on their phone, as WhatsApp shows it.
      sender: msg.fromMe ? 'You' : known === 'Unknown' && msg.pushName ? `~ ${msg.pushName}` : known,
      phone: from?.endsWith('@s.whatsapp.net') ? phoneLabel(from) : null,
      chat: nameOf(s, chat),
      group: chat.endsWith('@g.us')
    }
    return copyMessage({ ...msg, text: namedText(msg.text, mentionNames(s, m, msg)), viewOnce: msg.viewOnce || isViewOnce(m.message) }, who, {
      media: () => mediaOf(s, chat, id),
      copy: (text, files, options) => copyToClipboard(text, files, join(dataRoot(), 'copies'), options),
      log
    })
  })

  /** "Copy messages" with files: the downloads end this long after the ask (the panel waits 120 s). */
  const CHAT_COPY_MS = 75_000
  /** ...and the files of one copy stay under this size together. */
  const CHAT_COPY_MAX = 300 * 1024 * 1024
  /** Files downloaded at the same time. */
  const CHAT_COPY_PARALLEL = 3

  orca.panels.handle('chat.copy', async ({ acct, chat, hours, files: withFiles }) => {
    const until = Date.now() + CHAT_COPY_MS
    const s = session(acct)
    if (!isJid(chat) || !COPY_SPANS.includes(hours)) bad('chat and a time span are required')
    chat = s.store.canon(chat)
    const since = Math.floor(Date.now() / 1000) - hours * 3600
    // Read only: the chat is not kept in memory for this.
    const span = spanOf((await s.store.peek(chat)).filter(isShown), (m) => num(m.messageTimestamp), since)
    // Only the span is turned into messages (a big chat keeps a thousand).
    const rows = span.inside
      .map((m) => ({ m, msg: s.msg(chat, m) }))
      .filter(({ msg }) => msg.kind !== 'system' && msg.kind !== 'deleted')
      .sort((a, b) => a.msg.t - b.msg.t)
      .map(({ m, msg }) => {
        const known = msg.fromMe ? 'You' : msg.from ? nameOf(s, msg.from) : 'Unknown'
        return {
          msg: { ...msg, text: namedText(msg.text, mentionNames(s, m, msg)) },
          // A sender with no name here: the name they set on their phone, as WhatsApp shows it.
          sender: !msg.fromMe && known === 'Unknown' && msg.pushName ? `~ ${msg.pushName}` : known
        }
      })
    const empty = { count: 0, oldest: span.oldest, files: 0, left: 0, reason: null }
    if (!rows.length) return empty
    const name = nameOf(s, chat)
    // The messages with a file to copy: a sticker is not one, a "view once" file opens only on the
    // phone. Files go on the clipboard on macOS only: elsewhere the text alone, with nothing left out.
    const wanted = withFiles === false || process.platform !== 'darwin' ? [] : rows.filter(({ msg }) => msg.media && !msg.viewOnce && msg.kind !== 'sticker')
    let reason: string | null = null
    const got = new Map<(typeof rows)[number], { name: string; data: Uint8Array }>()
    // The files this copy loads stay out of the memory cache (on disk they stay): else a copy of
    // 300 MB keeps them all in memory, as each was used in the last seconds.
    const cached = new Set(media.keys())
    const uncache = (id: string) => {
      const k = `${s.id}/${chat}/${id}`
      if (!cached.has(k)) dropMedia(k)
    }
    if (wanted.length) {
      // Bytes taken by the files copied and the ones downloading (their size as WhatsApp gives it).
      let bytes = 0
      let next = 0
      const why = new Set<string>()
      const one = async (row: (typeof rows)[number]) => {
        const info = row.msg.media!
        if (info.size > COPY_MAX) return void why.add('a file is over 100 MB')
        if (bytes + info.size > CHAT_COPY_MAX) return void why.add('the files are over 300 MB together')
        bytes += info.size
        let timer: NodeJS.Timeout | undefined
        const loading = mediaOf(s, chat, row.msg.id)
        try {
          const file = await Promise.race([
            loading,
            new Promise<never>((_, no) => (timer = setTimeout(() => no(Object.assign(new Error('slow'), { slow: true })), Math.max(0, until - Date.now()))))
          ])
          bytes += file.buf.length - info.size
          if (file.buf.length > COPY_MAX) why.add('a file is over 100 MB')
          else if (bytes > CHAT_COPY_MAX) why.add('the files are over 300 MB together')
          else got.set(row, { name: copyFileName(row.msg, name, info.mime || file.mime), data: file.buf })
          if (!got.has(row)) bytes -= file.buf.length
          uncache(row.msg.id)
        } catch (e) {
          bytes -= info.size
          // A download past the time ends later: out of the memory cache then.
          loading.then(() => uncache(row.msg.id)).catch(() => undefined)
          log(`copy: file not loaded: ${(e as Error).message}`)
          why.add((e as { slow?: boolean }).slow ? 'the downloads took too long' : 'a file could not be downloaded')
        } finally {
          clearTimeout(timer)
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(CHAT_COPY_PARALLEL, wanted.length) }, async () => {
          while (next < wanted.length && Date.now() < until) await one(wanted[next++])
          if (next < wanted.length) why.add('the downloads took too long')
        })
      )
      reason = [...why].join('; ') || null
    }
    // In the order of the messages, with the names the clipboard gives them (the text file goes first).
    const textFile = chatTextFileName(name, hours)
    const kept = rows.filter((r) => got.has(r))
    const names = uniqueNames(kept.map((r) => got.get(r)!.name), [textFile])
    const files = kept.map((r, i) => ({ name: names[i], data: got.get(r)!.data }))
    const text = copyChatText(
      name,
      hours,
      rows.map((r) => (got.has(r) ? { ...r, file: names[kept.indexOf(r)] } : r))
    )
    const dir = join(dataRoot(), 'copies')
    const done = await copyToClipboard(text, files, dir, { textFile })
    if (files.length && !done.files) {
      reason = 'the files did not go on the clipboard'
      // The text went alone: again, without the names of files that are not with it.
      // When even that fails, the first copy's text stays: the answer is still the first one.
      await copyToClipboard(copyChatText(name, hours, rows), [], dir).catch((e) => log(`copy: text again failed: ${(e as Error).message}`))
    }
    const copied = files.length && done.files ? files.length : 0
    return { count: rows.length, oldest: span.oldest, files: copied, left: wanted.length - copied, reason: wanted.length > copied ? reason : null }
  })

  /**
   * The names of a message's mentions by the digits its text uses: the phone number, and the LID
   * when it was mentioned by LID (the text keeps those digits; the mention moves to the number).
   */
  function mentionNames(s: Session, m: WAMessage, msg: Msg): Map<string, string> {
    const names = new Map<string, string>()
    if (!msg.mentions.length) return names
    const raw = toMsg(m, s.me, (j) => j).mentions
    msg.mentions.forEach((j, i) => {
      const name = nameOf(s, j)
      // No name known: the digits stay, so two such people do not look the same.
      if (name === 'Unknown') return
      names.set(userPart(j), name)
      if (raw[i]) names.set(userPart(raw[i]), name)
    })
    return names
  }

  orca.panels.handle('chat.read', async ({ acct, chat }) => {
    const s = session(acct)
    if (!isJid(chat)) bad('chat is required')
    chat = s.store.canon(chat)
    // Seen in a panel: out of "To read" (markRead tells the panels the list changed).
    const meta = s.store.meta.chats[chat]
    if (meta?.toRead) meta.toRead = 0
    await s.markRead(chat)
    return { ok: true as const }
  })

  orca.panels.handle('chat.toRead', async ({ acct, chat, on }) => {
    const s = session(acct)
    if (!isJid(chat)) bad('chat is required')
    if (typeof on !== 'boolean') bad('on is required')
    chat = s.store.canon(chat)
    // A chat that is gone (deleted meanwhile) is not made again by its mark.
    if (!s.store.meta.chats[chat]) throw Object.assign(new Error('That chat is no longer here.'), { code: 'not_found' })
    return { ok: true as const, phone: await s.setToRead(chat, on) }
  })

  orca.panels.handle('chat.refetch', async ({ acct, chat }) => {
    const s = session(acct)
    if (!isJid(chat)) bad('chat is required')
    chat = s.store.canon(chat)
    const done = await s.refetch(chat)
    if (!done) throw Object.assign(new Error('WhatsApp is not connected, or this chat has no messages yet.'), { code: 'unavailable' })
    return { done }
  })

  orca.panels.handle('chat.focus', async (input, { panel }) => {
    const s = input && isId(input.acct) ? sessions.get(input.acct) : undefined
    if (s && input && isJid(input.chat)) focus.set(panel.id, { acct: input.acct, chat: s.store.canon(input.chat), at: Date.now() })
    else focus.delete(panel.id)
    return { ok: true as const }
  })

  orca.panels.handle('notify.pending', async () => ({ target: notes.takePending() }))

  orca.panels.handle('chat.start', async ({ acct, phone }) => {
    const s = session(acct)
    const digits = String(phone ?? '').replace(/\D/g, '')
    if (digits.length < 6 || digits.length > 15) bad('The phone number with the country code')
    const [hit] = (await s.ready().onWhatsApp(digits)) ?? []
    if (!hit?.exists) throw Object.assign(new Error('This number is not on WhatsApp.'), { code: 'not_found' })
    const chat = s.store.canon(hit.jid)
    s.store.chat(chat)
    s.store.touch()
    return { chat }
  })

  orca.panels.handle('media.get', async ({ acct, chat, id, part }) => {
    const s = session(acct)
    if (!isJid(chat) || !isId(id) || !Number.isInteger(part) || part < 0) bad('chat, id and part are required')
    chat = s.store.canon(chat)
    const { buf, mime } = await mediaOf(s, chat, id)
    const parts = Math.max(1, Math.ceil(buf.length / PART_BYTES))
    if (part >= parts) bad('No such part')
    return { mime, size: buf.length, parts, data: buf.subarray(part * PART_BYTES, (part + 1) * PART_BYTES).toString('base64') }
  })

  orca.panels.handle('upload.start', async (input) => {
    const s = session(input.acct)
    if (!isJid(input.chat)) bad('chat is required')
    const chat = s.store.canon(input.chat)
    if (!Number.isInteger(input.size) || input.size <= 0 || input.size > MEDIA_MAX) bad('Files up to 100 MB')
    if (typeof input.name !== 'string' || !input.name || input.name.length > 255) bad('A file name is required')
    const id = randomBytes(8).toString('hex')
    const u: Upload = {
      acct: s.id,
      chat,
      name: input.name,
      mime: typeof input.mime === 'string' && input.mime.length < 120 ? input.mime : 'application/octet-stream',
      size: input.size,
      caption: typeof input.caption === 'string' ? input.caption.slice(0, 4000) : '',
      replyTo: isId(input.replyTo) ? input.replyTo : undefined,
      asDocument: !!input.asDocument,
      thumb: typeof input.thumb === 'string' && input.thumb.length < 60_000 ? Buffer.from(input.thumb, 'base64') : undefined,
      seconds: typeof input.seconds === 'number' && input.seconds > 0 ? input.seconds : undefined,
      width: Number.isInteger(input.width) ? input.width : undefined,
      height: Number.isInteger(input.height) ? input.height : undefined,
      parts: [],
      got: 0,
      timer: setTimeout(() => uploads.delete(id), 10 * 60_000)
    }
    uploads.set(id, u)
    return { uploadId: id }
  })

  orca.panels.handle('upload.part', async ({ uploadId, index, data }) => {
    const u = uploads.get(String(uploadId))
    if (!u) bad('This upload is not open any more')
    if (index !== u.parts.length || typeof data !== 'string') bad('Parts must come in order')
    const buf = Buffer.from(data, 'base64')
    if (u.got + buf.length > u.size) bad('More data than the file size')
    u.parts.push(buf)
    u.got += buf.length
    return { ok: true as const }
  })

  orca.panels.handle('upload.finish', async ({ uploadId }) => {
    const u = uploads.get(String(uploadId))
    if (!u) bad('This upload is not open any more')
    uploads.delete(String(uploadId))
    clearTimeout(u.timer)
    if (u.got !== u.size) bad('The file did not arrive whole')
    const s = session(u.acct)
    return s.send(u.chat, contentOf(u, Buffer.concat(u.parts)), u.replyTo)
  })

  orca.panels.handle('upload.cancel', async ({ uploadId }) => {
    const u = uploads.get(String(uploadId))
    if (u) clearTimeout(u.timer)
    uploads.delete(String(uploadId))
    return { ok: true as const }
  })

  /** The one recording running, if any. */
  let recording: { rec: Recording; acct: string; chat: string; panel: string } | null = null
  /** A recorded voice the send of which failed: kept for a retry, per panel. */
  const unsent = new Map<string, { recId: string; acct: string; chat: string; audio: Buffer; seconds: number; waveform: Uint8Array }>()
  /** Starts and stops run one after the other: two starts never leave a microphone on. */
  let voiceChain: Promise<unknown> = Promise.resolve()
  function inTurn<T>(fn: () => Promise<T>): Promise<T> {
    const run = voiceChain.then(fn)
    voiceChain = run.catch(() => undefined)
    return run
  }
  // Recordings of a worker that stopped mid-way are not kept.
  void rm(join(root, 'tmp'), { recursive: true, force: true }).catch(() => undefined)

  function encodeInThread(samples: Float32Array, rate: number): Promise<{ audio: Buffer; seconds: number; waveform: Uint8Array }> {
    return new Promise((resolve, reject) => {
      const w = new Worker(new URL('./voice-worker.mjs', import.meta.url))
      w.once('message', (m: { ok: boolean; audio?: Uint8Array; seconds?: number; waveform?: Uint8Array; error?: string }) => {
        void w.terminate()
        if (m.ok) resolve({ audio: Buffer.from(m.audio!), seconds: m.seconds!, waveform: m.waveform! })
        else reject(new Error(m.error || 'The voice message could not be encoded'))
      })
      w.once('error', (e) => reject(e))
      // A thread that dies without an answer (out of memory) must not leave the send waiting.
      w.once('exit', (code) => reject(new Error(`The voice message could not be encoded (${code})`)))
      w.postMessage({ samples, rate })
    })
  }

  orca.panels.handle('voice.start', ({ acct, chat }, { panel }) =>
    inTurn(async () => {
      const s = session(acct)
      if (!isJid(chat)) bad('chat is required')
      chat = s.store.canon(chat)
      s.ready()
      // A new recording ends one left running (another panel, or a lost stop), and says so there.
      if (recording) {
        const old = recording
        recording = null
        await old.rec.cancel().catch(() => undefined)
        if (old.panel !== panel.id) orca.panels.post('voice.ended', { recId: old.rec.id, error: 'Another Orca panel started recording.' }, { panel: old.panel })
      }
      const recId = randomBytes(6).toString('hex')
      let lastLevel = 0
      const started = Date.now()
      const rec = await record(
        join(root, 'tmp'),
        recId,
        (level) => {
          // At most 5 a second: Orca takes 200 events in 10 s.
          if (Date.now() - lastLevel < 200) return
          lastLevel = Date.now()
          orca.panels.post('voice.level', { recId, level, seconds: (Date.now() - started) / 1000 }, { panel: panel.id })
        },
        (error) => {
          if (recording?.rec.id === recId) orca.panels.post('voice.ended', { recId, error }, { panel: panel.id })
        }
      )
      recording = { rec, acct: s.id, chat, panel: panel.id }
      return { recId }
    })
  )

  const NOT_SENT = 'Press Send to try again.'
  async function sendVoice(panelId: string, kept: { recId: string; acct: string; chat: string; audio: Buffer; seconds: number; waveform: Uint8Array }, replyTo: unknown) {
    const s = session(kept.acct)
    try {
      const msg = await s.send(kept.chat, { audio: kept.audio, mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: kept.seconds, waveform: kept.waveform } as AnyMessageContent, isId(replyTo) ? replyTo : undefined)
      unsent.delete(panelId)
      return { msg }
    } catch (e) {
      // Not lost: the panel's Send tries this recording again, its bin drops it.
      unsent.set(panelId, kept)
      throw Object.assign(new Error(`The voice message was not sent: ${(e as Error).message}. ${NOT_SENT}`), { code: 'unavailable' })
    }
  }

  orca.panels.handle('voice.stop', async ({ recId, send, replyTo }, { panel }) => {
    // Only the microphone's own start and stop wait in turn; encoding and sending run after,
    // so a slow upload never holds up the next recording.
    const wav = await inTurn(async () => {
      const r = recording
      if (!r || r.rec.id !== recId) return null
      recording = null
      if (!send) {
        await r.rec.cancel()
        return null
      }
      return { wav: await r.rec.stop(), acct: r.acct, chat: r.chat }
    })
    if (!wav) {
      const kept = unsent.get(panel.id)
      if (kept?.recId !== recId) {
        if (send) bad('This recording is no longer running')
        return { msg: null }
      }
      if (!send) {
        unsent.delete(panel.id)
        return { msg: null }
      }
      return sendVoice(panel.id, kept, replyTo)
    }
    const { samples, rate } = parseWav(wav.wav)
    if (samples.length < rate * 0.5) bad('Too short to send: hold on a little longer')
    // macOS gives silence, not an error, when Orca may not use the microphone.
    if (isSilent(samples)) bad('No sound was recorded. Allow Orca in System Settings → Privacy & Security → Microphone, then try again.')
    const voice = await encodeInThread(samples, rate)
    return sendVoice(panel.id, { recId, acct: wav.acct, chat: wav.chat, ...voice }, replyTo)
  })

  const sttJobs = new Set<string>()
  orca.panels.handle('stt.run', async ({ acct, chat, id }) => {
    const s = session(acct)
    if (!isJid(chat) || !isId(id)) bad('chat and id are required')
    chat = s.store.canon(chat)
    const key = `${chat}/${id}`
    const known = s.store.meta.transcripts[key]
    if (known !== undefined) return { text: known }
    const m = await s.keyOf(chat, id)
    const msg = s.msg(chat, m)
    if ((msg.kind !== 'voice' && msg.kind !== 'audio') || !/ogg|opus/.test(msg.media?.mime ?? '')) bad('Only voice messages can be transcribed')
    const job = `${s.id}/${key}`
    if (sttJobs.has(job)) return { text: null }
    sttJobs.add(job)
    // The first run downloads the model, longer than a request may wait: the answer comes as an event.
    void (async () => {
      try {
        const { buf } = await mediaOf(s, chat, id)
        const text = await transcriber.transcribe(buf, (stage, percent) => orca.panels.post('stt.progress', { acct: s.id, id, stage, percent }))
        if (sessions.get(s.id) !== s) return
        s.store.meta.transcripts[key] = text
        s.store.touch()
        orca.panels.post('stt.done', { acct: s.id, chat, id, text, error: null })
        queueMessages(s.id, chat, [s.msg(chat, m)], false)
      } catch (e) {
        log(`transcription failed: ${(e as Error).message}`)
        orca.panels.post('stt.done', { acct: s.id, chat, id, text: null, error: (e as Error).message })
      } finally {
        sttJobs.delete(job)
      }
    })()
    return { text: null }
  })

  orca.panels.handle('group.info', async ({ acct, chat }) => {
    const s = session(acct)
    if (!isJid(chat) || !chat.endsWith('@g.us')) bad('A group is required')
    chat = s.store.canon(chat)
    const g = await s.group(chat)
    return { ...g, names: names(s, [g.owner, ...g.participants.map((p) => p.id)]) }
  })

  /** Last reason a profile picture failed, logged at most once a minute (they are many). */
  let avatarLogAt = 0
  /** The picture as a data URL; null when there is none (or it is hidden); undefined when unknown. */
  async function fetchAvatar(s: Session, jid: string): Promise<string | null | undefined> {
    let url: string | null
    try {
      url = await s.avatar(jid)
    } catch (e) {
      // Baileys puts WhatsApp's own code (401, 404, 429…) in `data`; its statusCode is always 500.
      const data = (e as { data?: unknown }).data
      const status = typeof data === 'number' ? data : Number(data) || undefined
      const text = (e as Error).message
      // No picture, or one this account may not see: a real answer, kept a day.
      if (status === 404 || status === 401 || /item-not-found|not-authorized/.test(text)) return null
      // Anything else (too many asks, a timeout, offline) is not an answer: not kept, logged.
      if (Date.now() - avatarLogAt > 60_000) {
        avatarLogAt = Date.now()
        log(`profile picture not asked (${jid.split('@')[1]}): ${text}${status ? ` (${status})` : ''}`)
      }
      return undefined
    }
    try {
      if (!url) return null
      if (new URL(url).protocol !== 'https:') return null
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
      const type = res.headers.get('content-type') ?? ''
      if (!res.ok || !type.startsWith('image/')) throw new Error(`picture download: ${res.status} ${type}`)
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length >= 30_000) return null
      return `data:${type.split(';')[0]};base64,${buf.toString('base64')}`
    } catch (e) {
      if (Date.now() - avatarLogAt > 60_000) {
        avatarLogAt = Date.now()
        log(`profile picture not loaded (${jid.split('@')[1]}): ${(e as Error).message}`)
      }
      // Unknown: not kept, asked again next time.
      return undefined
    }
  }
  /** Old pictures to ask again, three at a time, in the background. */
  const refreshing = new Set<string>()
  const refreshQueue: { s: Session; jid: string }[] = []
  let refreshers = 0
  function refreshLater(s: Session, jid: string) {
    const k = `${s.id}/${jid}`
    if (refreshing.has(k)) return
    refreshing.add(k)
    refreshQueue.push({ s, jid })
    while (refreshers < 3 && refreshQueue.length) {
      refreshers++
      void (async () => {
        for (let job = refreshQueue.shift(); job; job = refreshQueue.shift()) {
          if (sessions.get(job.s.id) === job.s && job.s.status === 'open') {
            const d = await fetchAvatar(job.s, job.jid)
            // The account may be gone meanwhile: never make its folder again.
            if (d !== undefined && sessions.get(job.s.id) === job.s) await diskOf(job.s).avatars.set(job.jid, d)
          }
          refreshing.delete(`${job.s.id}/${job.jid}`)
        }
      })().finally(() => refreshers--)
    }
  }
  orca.panels.handle('avatars.get', async ({ acct, ids }) => {
    const s = session(acct)
    const disk = diskOf(s).avatars
    const list = Array.isArray(ids) ? ids.filter(isJid).slice(0, 30) : []
    const out: Record<string, string | null> = {}
    const ask: string[] = []
    for (const jid of list) {
      const hit = await disk.get(jid)
      if (hit) {
        // Shown at once from disk; an old one is refreshed in the background for next time.
        out[jid] = hit.d
        const fresh = hit.d ? AVATAR_FRESH : AVATAR_NONE_FRESH
        if (Date.now() - hit.at > fresh && s.status === 'open') refreshLater(s, jid)
      } else ask.push(jid)
    }
    let i = 0
    const work = async () => {
      while (i < ask.length) {
        const jid = ask[i++]
        if (s.status !== 'open') {
          out[jid] = null
          continue
        }
        const d = await fetchAvatar(s, jid)
        if (d !== undefined) await disk.set(jid, d)
        out[jid] = d ?? null
      }
    }
    await Promise.all([work(), work(), work()])
    // 30 pictures of up to 30 KB stay under 1 MiB; this is only a guard.
    for (const k of Object.keys(out)) if (bytes(out) > ANSWER_BYTES) out[k] = null
    return out
  })

  orca.panels.handle('emoji.seed', async ({ acct }, { signal }) => {
    const s = session(acct)
    const counts: Record<string, number> = {}
    let messages = 0
    let chats = 0
    const started = Date.now()
    // Enough to know your habits, and quick: the 200 newest chats, 20 seconds at most.
    for await (const [, list] of s.store.allMessages()) {
      if (signal.aborted || ++chats > 200 || Date.now() - started > 20_000) break
      for (const m of list) {
        // My own reactions, on anyone's message.
        for (const r of m.reactions ?? []) {
          if (!r.key?.fromMe || !r.text) continue
          // A reaction is always an emoji; some phones send ❤ without U+FE0F: counted as ❤️.
          const e = isEmoji(r.text) ? r.text : isEmoji(`${r.text}\uFE0F`) ? `${r.text}\uFE0F` : null
          if (e) counts[e] = (counts[e] ?? 0) + 1
        }
        if (!m.key.fromMe) continue
        const msg = s.msg('', m)
        // Group events and forwards are not what I typed.
        if (msg.kind === 'system' || msg.forwarded) continue
        messages++
        for (const e of emojiIn(msg.text)) counts[e] = (counts[e] ?? 0) + 1
      }
    }
    return { counts, messages, done: !s.syncing }
  })

  /** Rises on every search of an account: an older scan stops (a panel's cancel may not reach here). */
  const searchGen = new Map<string, number>()
  orca.panels.handle('search.run', async ({ acct, query }, { signal }) => {
    const s = session(acct)
    const gen = (searchGen.get(s.id) ?? 0) + 1
    searchGen.set(s.id, gen)
    const q = String(query ?? '').trim().toLowerCase()
    if (q.length < 2 || q.length > 200) bad('At least 2 characters')
    const hits: SearchHit[] = []
    for await (const [chat, list] of s.store.allMessages()) {
      // A newer search (or a closed panel) ends this one.
      if (signal.aborted || searchGen.get(s.id) !== gen) throw Object.assign(new Error('cancelled'), { code: 'cancelled' })
      for (let i = list.length - 1; i >= 0 && hits.length < 100; i--) {
        const msg = s.msg(chat, list[i])
        const hay = `${msg.text}\n${msg.media?.name ?? ''}\n${msg.transcript ?? ''}`.toLowerCase()
        // Results carry no pictures and short texts: 100 of them stay well under 1 MiB.
        if (hay.includes(q)) hits.push({ chat, msg: { ...msg, thumb: null, text: msg.text.slice(0, 300), transcript: msg.transcript?.slice(0, 300) ?? null, quoted: null } })
      }
      if (hits.length >= 100) break
    }
    hits.sort((a, b) => b.msg.t - a.msg.t)
    return { hits, names: names(s, hits.flatMap((h) => [h.chat, ...msgJids(h.msg)])) }
  })

  shutdown = async () => {
    clearInterval(badgeTick)
    for (const t of timers.values()) clearTimeout(t)
    for (const l of links.values()) if (!l.done) await l.session.remove().catch(() => undefined)
    await recording?.rec.cancel().catch(() => undefined)
    recording = null
    await Promise.all([...sessions.values()].map((s) => s.stop().catch(() => undefined)))
    await Promise.all([...disks.values()].map((d) => d.avatars.flush().catch(() => undefined)))
    await transcriber.stop()
  }

  void startAll()
}
