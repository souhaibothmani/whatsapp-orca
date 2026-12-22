// "Copy message": one message as text (who, where, when, what) and its file, on the clipboard.
// The text and the file name are pure functions; copyMessage gets the file and the clipboard from
// the worker, so a test can stand in for both.
import { safeName } from './clip.ts'
import type { Msg } from './protocol.ts'

/** Past this, the file is not copied (the text is). The same cap as the panel's save. */
export const COPY_MAX = 100 * 1024 * 1024
/** A file that takes longer than this to download is left out; the copy stays under Orca's 120 s. */
export const COPY_MEDIA_MS = 80_000

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const two = (n: number) => String(n).padStart(2, '0')

/** "Fri 5 Dec 2026, 19:40", in the computer's time zone. */
export function copyDate(d: Date): string {
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${two(d.getHours())}:${two(d.getMinutes())}`
}

/** "0:12", "12:05", "1:02:03". */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`
}

/** The line that names what the message carries, like "[voice message 0:12]"; null for plain text. */
export function mediaLine(msg: Pick<Msg, 'kind' | 'media' | 'viewOnce' | 'location' | 'poll' | 'text'>): string | null {
  const secs = msg.media?.seconds ? ` ${duration(msg.media.seconds)}` : ''
  const once = msg.viewOnce ? 'view once ' : ''
  if (msg.viewOnce && !msg.media) return '[view once message]'
  switch (msg.kind) {
    case 'image':
      return `[${once}photo]`
    case 'video':
      return `[${once}${msg.media?.round ? 'video message' : 'video'}${secs}]`
    case 'gif':
      return '[GIF]'
    case 'voice':
      return `[${once}voice message${secs}]`
    case 'audio':
      return `[audio${secs}]`
    case 'document':
      return `[document: ${msg.media?.name || 'file'}]`
    case 'sticker':
      return '[sticker]'
    case 'location':
      return msg.location ? `[location: ${msg.location.lat}, ${msg.location.lng}]` : '[location]'
    case 'contact':
      return '[contact]'
    case 'poll':
      return `[poll]${msg.poll?.options.length ? `\n${msg.poll.options.map((o) => `- ${o}`).join('\n')}` : ''}`
    case 'unsupported':
      return '[message not shown here]'
    default:
      return null
  }
}

export type CopyWho = {
  /** The sender's name as the panel shows it ("You" for my own messages). */
  sender: string
  /** "+32 4…" when the number is known and not already in the name. */
  phone: string | null
  /** The chat's name. */
  chat: string
  group: boolean
}

/**
 * The text put on the clipboard:
 *   Robin Vale (+32 4…) in Family
 *   Fri 5 Dec 2026, 19:40
 *
 *   <text or caption>
 *   [voice message 0:12]
 * A direct chat names only the sender ("You to Robin Vale" for my own messages).
 */
export function copyText(msg: Msg, who: CopyWho, at: Date = new Date(msg.t * 1000)): string {
  const phone = who.phone && !who.sender.replace(/\D/g, '').includes(who.phone.replace(/\D/g, '')) ? ` (${who.phone})` : ''
  const where = who.group ? ` in ${who.chat}` : msg.fromMe ? ` to ${who.chat}` : ''
  const lines = [`${who.sender}${phone}${where}`, copyDate(at), '']
  // A poll's text is its question, a contact's its name: shown once, before the line that names it.
  const text = msg.text.trim()
  if (text) lines.push(text)
  const media = mediaLine(msg)
  if (media) lines.push(media)
  if (msg.transcript?.trim()) lines.push(`Transcript: ${msg.transcript.trim()}`)
  return lines.join('\n')
}

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/3gpp': '3gp',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'audio/wav': 'wav',
  'application/pdf': 'pdf',
  'text/plain': 'txt'
}

/** "jpg" from "image/jpeg"; the subtype for others; "bin" when there is nothing usable. */
export function extOf(mime: string): string {
  const base = String(mime ?? '').split(';')[0].trim().toLowerCase()
  if (EXT[base]) return EXT[base]
  const sub = /^[a-z]+\/(?:x-)?([a-z0-9]{1,8})$/.exec(base)?.[1]
  return sub || 'bin'
}

/** A document keeps its own name; any other file is "<chat> <yyyy-mm-dd hh.mm>.<ext>". */
export function copyFileName(msg: Pick<Msg, 'kind' | 'media' | 't'>, chat: string, mime = msg.media?.mime ?? '', at: Date = new Date(msg.t * 1000)): string {
  const own = msg.kind === 'document' ? msg.media?.name?.trim() : ''
  if (own) {
    // Its extension kept (added when it has none, as WhatsApp's "Document"), also past 180 characters.
    const ext = /\.[A-Za-z0-9]{1,10}$/.exec(own)?.[0] ?? `.${extOf(mime)}`
    const stem = own.endsWith(ext) ? own.slice(0, -ext.length) : own
    return `${stem.slice(0, 170)}${ext}`
  }
  const stamp = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}.${two(at.getMinutes())}`
  return `${chat.trim() || 'WhatsApp'} ${stamp}.${extOf(mime)}`
}

/** The message's text as a file beside its own: "<chat> <yyyy-mm-dd hh.mm> message.txt". */
export function textFileName(msg: Pick<Msg, 't'>, chat: string, at: Date = new Date(msg.t * 1000)): string {
  const stamp = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}.${two(at.getMinutes())}`
  return `${chat.trim().slice(0, 120) || 'WhatsApp'} ${stamp} message.txt`
}

export type CopyResult = {
  /** Files put on the clipboard (0 or 1). */
  files: number
  /** The message has a file, but only its text was copied. */
  textOnly: boolean
  /** Why the file was left out, for the person. */
  reason: string | null
}

export type CopyDeps = {
  /** The message's file, from the worker's cache or a download. */
  media: () => Promise<{ buf: Uint8Array; mime: string }>
  /** Puts the text and the files on the clipboard (src/clip.ts copyToClipboard). */
  copy: (text: string, files: { name: string; data: Uint8Array }[], options?: { textFile?: string }) => Promise<{ files: boolean }>
  platform?: string
  mediaMs?: number
  log?: (m: string) => void
}

/** Copies one message: its text always, its file when there is one and it can go too. */
export async function copyMessage(msg: Msg, who: CopyWho, deps: CopyDeps): Promise<CopyResult> {
  const text = copyText(msg, who)
  const platform = deps.platform ?? process.platform
  let reason: string | null = null
  const files: { name: string; data: Uint8Array }[] = []
  if (msg.media) {
    if (msg.viewOnce) reason = 'a "view once" file opens only on the phone'
    else if (platform !== 'darwin') reason = 'files are copied on macOS only'
    else if (msg.media.size > COPY_MAX) reason = 'the file is over 100 MB'
    else {
      let timer: NodeJS.Timeout | undefined
      try {
        const got = await Promise.race([
          deps.media(),
          new Promise<never>((_, no) => (timer = setTimeout(() => no(Object.assign(new Error('slow'), { slow: true })), deps.mediaMs ?? COPY_MEDIA_MS)))
        ])
        if (got.buf.length > COPY_MAX) reason = 'the file is over 100 MB'
        else files.push({ name: copyFileName(msg, who.chat, msg.media.mime || got.mime), data: got.buf })
      } catch (e) {
        deps.log?.(`copy: file not loaded: ${(e as Error).message}`)
        reason = (e as { slow?: boolean }).slow ? 'the file took too long to download' : 'the file could not be downloaded'
      } finally {
        clearTimeout(timer)
      }
    }
  }
  // With its file, the text goes along as a .txt only when the message says something itself (a
  // photo alone pastes as the photo alone): pasted in Orca, files come only without other text.
  const own = !!(msg.text.trim() || msg.transcript?.trim())
  const done = await deps.copy(text, files, own ? { textFile: textFileName(msg, who.chat) } : {})
  if (files.length && !done.files) reason = 'the file did not go on the clipboard'
  const copied = files.length && done.files ? files.length : 0
  return { files: copied, textOnly: !!msg.media && !copied, reason: copied ? null : reason }
}

/** The time spans "Copy messages" offers on a chat row, in hours. */
export const COPY_SPANS = [3, 24, 72, 168]

/** "3 hours", "1 day", "7 days". */
export function spanLabel(hours: number): string {
  if (hours % 24) return `${hours} hour${hours === 1 ? '' : 's'}`
  const d = hours / 24
  return `${d} day${d === 1 ? '' : 's'}`
}

/**
 * A chat's messages of a time span as one text, oldest first:
 *   Family: WhatsApp messages of the last 1 day
 *
 *   Fri 5 Dec 2026, 19:40 · Robin Vale
 *   <text or caption>
 *   [voice message 0:12]
 * Each message as "Copy message" writes it, without the chat's name on every one.
 */
export function copyChatText(chat: string, hours: number, rows: { msg: Msg; sender: string; file?: string }[]): string {
  const blocks = rows.map(({ msg, sender, file }) => {
    const lines = [`${copyDate(new Date(msg.t * 1000))} · ${sender}`]
    const text = msg.text.trim()
    if (text) lines.push(text)
    const media = mediaLine(msg)
    if (media) lines.push(media)
    if (file) lines.push(`File: ${file}`)
    if (msg.transcript?.trim()) lines.push(`Transcript: ${msg.transcript.trim()}`)
    return lines.join('\n')
  })
  return [`${chat}: WhatsApp messages of the last ${spanLabel(hours)}`, ...blocks].join('\n\n')
}

/** The text of "Copy messages" as a file beside the chat's files: "<chat> WhatsApp last 1 day.txt". */
export function chatTextFileName(chat: string, hours: number): string {
  return `${chat.trim().slice(0, 120) || 'WhatsApp'} WhatsApp last ${spanLabel(hours)}.txt`
}

/**
 * The names the clipboard gives these files, as copyToClipboard writes them (safeName, then " 2",
 * " 3" before the extension for a name already used, in any case). `taken`: names that go first.
 * The text names each file the same way, so a name in it is the name of a file pasted with it.
 */
export function uniqueNames(names: string[], taken: string[] = []): string[] {
  const used = new Set(taken.map((n) => safeName(n).toLowerCase()))
  return names.map((n) => {
    const base = safeName(n)
    const ext = /\.[^.\s]{1,10}$/.exec(base)?.[0] ?? ''
    let name = base
    for (let i = 2; used.has(name.toLowerCase()); i++) {
      // The number fits in safeName's 200 bytes, so the clipboard keeps the name as it is: whole
      // letters off the end of the stem until it does.
      let stem = Array.from(base.slice(0, base.length - ext.length))
      name = `${stem.join('')} ${i}${ext}`
      while (stem.length && safeName(name) !== name) {
        stem = stem.slice(0, -1)
        name = `${stem.join('')} ${i}${ext}`
      }
    }
    used.add(name.toLowerCase())
    return name
  })
}

/** "@15550000002" in a text as "@Robin Vale", for the mentions whose digits are known (as the panel shows them). */
export function namedText(text: string, names: Map<string, string>): string {
  return text.replace(/@(\d{5,20})/g, (all, d: string) => {
    const name = names.get(d)
    return name ? `@${name}` : all
  })
}

/**
 * The items of a time span (`t` at or after `since`, seconds), and the time of the oldest item
 * of all when it is inside the span (the history kept starts there); null otherwise.
 */
export function spanOf<T>(items: T[], timeOf: (x: T) => number, since: number): { inside: T[]; oldest: number | null } {
  let oldest: number | null = null
  const inside: T[] = []
  for (const x of items) {
    const t = timeOf(x)
    if (!t) continue
    if (oldest === null || t < oldest) oldest = t
    if (t >= since) inside.push(x)
  }
  return { inside, oldest: oldest !== null && oldest > since ? oldest : null }
}
