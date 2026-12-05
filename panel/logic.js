// Pure helpers of the panel: WhatsApp text formatting, names, times, sizes, the QR, lists, emoji.
// No DOM here, so test/logic.test.mjs runs them in Node.
import { EMOJI_DATA } from './emoji-data.js'

// ---------- text ----------

const URL_RE = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]}]/gi

/** An http(s) URL safe to hand to the browser, or null. */
export function safeUrl(raw) {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null
  } catch {
    return null
  }
}

/** The user part of a jid: "391234@s.whatsapp.net" -> "391234". */
export function userPart(jid) {
  return String(jid ?? '').split('@')[0].split(':')[0]
}

/**
 * Inline WhatsApp marks in one line: *bold*, _italic_, ~strike~, `code`, links and @mentions.
 * A mark needs a non-space right inside it and no word character right outside it, as WhatsApp does.
 */
export function inline(text, mentions = []) {
  const byUser = new Map(mentions.map((j) => [userPart(j), j]))
  const out = []
  let i = 0
  let plain = ''
  const flush = () => {
    if (plain) out.push({ t: 'text', v: plain })
    plain = ''
  }
  const isWord = (c) => !!c && /[\p{L}\p{N}]/u.test(c)
  while (i < text.length) {
    const c = text[i]
    if (c === 'h' && /^https?:\/\//i.test(text.slice(i, i + 8))) {
      URL_RE.lastIndex = i
      const m = URL_RE.exec(text)
      if (m && m.index === i && safeUrl(m[0])) {
        flush()
        out.push({ t: 'link', url: safeUrl(m[0]), v: m[0] })
        i += m[0].length
        continue
      }
    }
    if (c === '@') {
      const m = /^@(\d{5,20})/.exec(text.slice(i))
      if (m && byUser.has(m[1])) {
        flush()
        out.push({ t: 'mention', jid: byUser.get(m[1]) })
        i += m[0].length
        continue
      }
    }
    const mark = { '*': 'b', _: 'i', '~': 's', '`': 'code' }[c]
    if (mark && !isWord(text[i - 1]) && text[i + 1] && text[i + 1] !== ' ' && text[i + 1] !== c) {
      const end = text.indexOf(c, i + 1)
      if (end > i + 1 && text[end - 1] !== ' ' && !isWord(text[end + 1]) && !text.slice(i + 1, end).includes('\n')) {
        flush()
        const inner = text.slice(i + 1, end)
        out.push(mark === 'code' ? { t: 'code', v: inner } : { t: mark, children: inline(inner, mentions) })
        i = end + 1
        continue
      }
    }
    plain += c
    i++
  }
  flush()
  return out
}

/** A message's text as blocks: ```pre```, "> " quotes, and lines of inline nodes. */
export function blocks(text, mentions = []) {
  const out = []
  const parts = String(text ?? '').split('```')
  // A last fence with no partner is plain text.
  if (parts.length % 2 === 0) parts.splice(-2, 2, parts[parts.length - 2] + '```' + parts[parts.length - 1])
  parts.forEach((part, i) => {
    // Odd parts sit between two fences.
    if (i % 2 === 1) {
      out.push({ t: 'pre', v: part.replace(/^\n/, '').replace(/\n$/, '') })
      return
    }
    let seg = part
    if (i > 0) seg = seg.replace(/^\n/, '')
    if (i < parts.length - 1) seg = seg.replace(/\n$/, '')
    if (!seg && i > 0) return
    for (const line of seg.split('\n')) {
      const last = out[out.length - 1]
      if (line.startsWith('> ')) {
        if (last?.t === 'quote') last.lines.push(inline(line.slice(2), mentions))
        else out.push({ t: 'quote', lines: [inline(line.slice(2), mentions)] })
      } else out.push({ t: 'line', nodes: inline(line, mentions) })
    }
  })
  return out
}

/** "@391234" mentions shown as "@Name", for one-line previews. */
export function namedLine(text, mentions, names) {
  return String(text ?? '').replace(/@(\d{5,20})/g, (all, d) => {
    const j = (mentions ?? []).find((x) => userPart(x) === d)
    return j && names[j] ? `@${names[j]}` : all
  })
}

// ---------- names, colours ----------

export function initials(name) {
  const words = String(name ?? '')
    .replace(/[^\p{L}\p{N} ]/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (!words.length) return '#'
  return (words[0][0] + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase()
}

/** A stable colour per person, as WhatsApp colours names in groups. */
export function colorOf(id) {
  let h = 0
  for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return `hsl(${h % 360} 55% 62%)`
}

export function nameOf(names, jid) {
  if (!jid) return ''
  return names[jid] ?? (/^\d{6,}$/.test(userPart(jid)) ? `+${userPart(jid)}` : 'Unknown')
}

// ---------- times, sizes ----------

const pad = (n) => String(n).padStart(2, '0')

export function clock(t) {
  const d = new Date(t * 1000)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

/** The chat list's time: today a clock, yesterday "Yesterday", this week a weekday, then a date. */
export function listTime(t, now = Date.now()) {
  if (!t) return ''
  const d = new Date(t * 1000)
  const n = new Date(now)
  if (sameDay(d, n)) return clock(t)
  const y = new Date(now - 86_400_000)
  if (sameDay(d, y)) return 'Yesterday'
  if (now - d.getTime() < 6 * 86_400_000) return d.toLocaleDateString('en-GB', { weekday: 'long' })
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${String(d.getFullYear()).slice(2)}`
}

/** The day line over a chat's messages. */
export function dayLabel(t, now = Date.now()) {
  const d = new Date(t * 1000)
  const n = new Date(now)
  if (sameDay(d, n)) return 'Today'
  if (sameDay(d, new Date(now - 86_400_000))) return 'Yesterday'
  return d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', ...(d.getFullYear() !== n.getFullYear() ? { year: 'numeric' } : {}) })
}

export function isNewDay(prev, msg) {
  if (!prev) return true
  return !sameDay(new Date(prev.t * 1000), new Date(msg.t * 1000))
}

export function fileSize(bytes) {
  if (!bytes) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`
}

export function duration(seconds) {
  const s = Math.max(0, Math.round(seconds || 0))
  return `${Math.floor(s / 60)}:${pad(s % 60)}`
}

/** The extension of a file name, upper case, for a document card. */
export function ext(name) {
  const m = /\.([a-z0-9]{1,6})$/i.exec(String(name ?? ''))
  return m ? m[1].toUpperCase() : 'FILE'
}

// ---------- lists ----------

/** One message joins the one before as a group: same sender, within 5 minutes, same day. */
export function startsGroup(prev, msg) {
  if (!prev || prev.kind === 'system' || msg.kind === 'system') return true
  return prev.from !== msg.from || prev.fromMe !== msg.fromMe || msg.t - prev.t > 300 || isNewDay(prev, msg)
}

/** Merges messages into a list by id, in time order. */
export function merge(list, msgs) {
  const byId = new Map(list.map((m) => [m.id, m]))
  for (const m of msgs) byId.set(m.id, m)
  return [...byId.values()].sort((a, b) => a.t - b.t)
}

export function filterChats(chats, query, filter) {
  const q = String(query ?? '').trim().toLowerCase()
  return chats.filter((c) => {
    if (filter === 'unread' && !c.unread) return false
    if (filter === 'groups' && !c.group) return false
    if (!q) return true
    return c.name.toLowerCase().includes(q) || userPart(c.id).includes(q.replace(/[^\d]/g, '') || '\u0000')
  })
}

/** People to suggest after "@" in a group: participants whose name or number matches. */
export function mentionMatches(participants, names, query, me) {
  const q = String(query ?? '').toLowerCase()
  return participants
    .filter((p) => p.id !== me)
    .map((p) => ({ id: p.id, name: nameOf(names, p.id) }))
    .filter((p) => !q || p.name.toLowerCase().includes(q) || userPart(p.id).includes(q))
    .slice(0, 8)
}

// ---------- QR ----------

/** The worker's QR bitset as a function (x, y) -> dark. */
export function qrReader(qr) {
  const bin = typeof atob === 'function' ? atob(qr.bits) : Buffer.from(qr.bits, 'base64').toString('binary')
  return (x, y) => {
    const i = y * qr.size + x
    return ((bin.charCodeAt(i >> 3) >> (7 - (i & 7))) & 1) === 1
  }
}

// ---------- emoji ----------

const EMOJI_LIST = (() => {
  const seen = new Set()
  const out = []
  for (const [name, char] of Object.entries(EMOJI_DATA)) {
    if (seen.has(char)) continue
    seen.add(char)
    out.push({ name, char })
  }
  return out
})()

export function searchEmoji(query, limit = 64) {
  const q = String(query ?? '').trim().toLowerCase().replace(/^:|:$/g, '')
  if (!q) return EMOJI_LIST.slice(0, limit)
  const out = []
  const seen = new Set()
  for (const [name, char] of Object.entries(EMOJI_DATA)) {
    if (out.length >= limit) break
    if (!name.includes(q) || seen.has(char)) continue
    seen.add(char)
    out.push({ name, char })
  }
  return out
}

// ---------- the emoji you use most ----------

let NAMES = null
/** An emoji's name, for the picker's tip (skin tones read as their emoji). */
export function emojiName(char) {
  if (!NAMES) {
    NAMES = new Map()
    for (const [n, c] of Object.entries(EMOJI_DATA)) {
      if (!NAMES.has(c)) NAMES.set(c, n)
      if (!NAMES.has(c.replace(/\uFE0F/g, ''))) NAMES.set(c.replace(/\uFE0F/g, ''), n)
    }
  }
  const plain = String(char).replace(/\uFE0F/g, '')
  return NAMES.get(char) ?? NAMES.get(plain) ?? NAMES.get(plain.replace(/[\u{1F3FB}-\u{1F3FF}]/gu, '')) ?? null
}

/** How many times each emoji (as typed, skin tone included) is in a text. */
export function countEmoji(text) {
  const out = {}
  if (typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') return out
  for (const { segment } of new Intl.Segmenter().segment(String(text ?? ''))) {
    // Real emoji only: © or ™ draw as text; a keycap (1️⃣) or a skin tone counts.
    if (/\p{Emoji_Presentation}|\uFE0F|[\u{1F3FB}-\u{1F3FF}]|\u20E3/u.test(segment)) out[segment] = (out[segment] ?? 0) + 1
  }
  return out
}

/** Counts added to a usage record ({ emoji: { n, at } }). */
export function addUsage(usage, counts, at = Date.now()) {
  const next = { ...(usage ?? {}) }
  for (const [k, c] of Object.entries(counts ?? {})) if (c > 0) next[k] = { n: (next[k]?.n ?? 0) + c, at }
  return next
}

/** The most used emoji, most first (the latest used wins a tie). */
export function topEmoji(usage, n = 5) {
  return Object.entries(usage ?? {})
    .filter(([, v]) => v && v.n > 0)
    .sort((a, b) => b[1].n - a[1].n || b[1].at - a[1].at)
    .slice(0, n)
    .map(([k]) => k)
}

export const QUICK_REACTIONS = ['👍', '❤️', '🫶', '😂', '😮', '😢', '🙏']
/** Always among "Frequently used" in the picker, whatever the counts say (the person asked for them). */
export const PINNED_EMOJI = ['🫶']
