// The WhatsApp panel: plain DOM in Orca's sandboxed frame. It talks only to the plugin's worker
// (`orca.plugin.request` / `orca.plugin.on`), which holds the WhatsApp connections.
// Screens: Link (QR or code) -> Chats -> Chat (with group info), and Search.
import { keep, kept, keptLoaded, loadKept, onKeptLate } from './keep.js'
import { installAccents } from './accent.js'
import { openLink } from './links.js'
import {
  QUICK_REACTIONS,
  PINNED_EMOJI,
  blocks,
  clock,
  colorOf,
  dayLabel,
  duration,
  ext,
  fileSize,
  filterChats,
  initials,
  isNewDay,
  listTime,
  mentionMatches,
  merge,
  nameOf,
  namedLine,
  qrReader,
  safeUrl,
  searchEmoji,
  startsGroup,
  userPart,
  addUsage,
  countEmoji,
  emojiName,
  topEmoji
} from './logic.js'

/** Kinds that can be forwarded (as the worker's list). */
const FORWARDABLE = new Set(['text', 'image', 'video', 'gif', 'voice', 'audio', 'document', 'sticker', 'location', 'contact'])

const orca = window.orca
const root = document.getElementById('root')
root.tabIndex = -1
/**
 * Orca lets a panel send at most 600 messages to its worker in 10 s; past that every request fails
 * with "too many messages". All requests go through here: at most 450 in any 10 s, and a refusal
 * that says when to try again is tried again.
 */
const RATE_LIMIT = 450
const RATE_WINDOW = 10_000
const sentAt = []
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function slot() {
  for (;;) {
    const now = Date.now()
    while (sentAt.length && now - sentAt[0] >= RATE_WINDOW) sentAt.shift()
    if (sentAt.length < RATE_LIMIT) {
      sentAt.push(now)
      return
    }
    await wait(RATE_WINDOW - (now - sentAt[0]) + 10)
  }
}
/** Orca accepts only JSON: a field left undefined (no reply to, no thumbnail) makes it refuse the whole request. */
function jsonOnly(v) {
  if (Array.isArray(v)) return v.map(jsonOnly)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, jsonOnly(x)]))
  return v
}

async function request(name, input, options) {
  input = jsonOnly(input)
  for (let attempt = 0; ; attempt++) {
    await slot()
    try {
      return await orca.plugin.request(name, input, options)
    } catch (e) {
      if (e?.code !== 'rate_limited' || attempt >= 10 || options?.signal?.aborted) throw e
      await wait(Math.min(10_000, Math.max(250, Number(e.retryAfterMs) || 1000)))
    }
  }
}
const LONG = { timeoutMs: 120_000 }
/** Files go to the worker in pieces: Orca caps a panel request at 66,560 bytes. */
const CHUNK_BYTES = 45 * 1024
const UPLOAD_MAX = 100 * 1024 * 1024
/** Pictures and stickers up to this size load by themselves, as in WhatsApp. */
const AUTO_BYTES = 4 * 1024 * 1024
const MEDIA_KEEP = 150 * 1024 * 1024
/** Chats seen last, kept to show at once when opened again (while the fresh copy loads). */
const CHAT_CACHE = 20
/** Messages kept per chat in that cache: the newest, as many as the worker's first page. */
const CACHE_MESSAGES = 60
/** Chat rows drawn at first on the home screen; more as the list nears its end. */
const ROWS_STEP = 150
const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? 'Cmd' : 'Ctrl'
const EDIT_WINDOW = 15 * 60
/** Text a request can carry inside Orca's 66,560-byte cap, with room for the rest. */
const TEXT_MAX_BYTES = 60_000
const tooLong = (text) => new TextEncoder().encode(text).length > TEXT_MAX_BYTES

// ---------- icons (lucide paths, inline: the frame has no network) ----------

const ICONS = {
  back: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  send: '<path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/><path d="m21.854 2.147-10.94 10.939"/>',
  clip: '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
  smile: '<circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" x2="9.01" y1="9" y2="9"/><line x1="15" x2="15.01" y1="9" y2="9"/>',
  reply: '<polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  edit: '<path d="M12 20h9"/><path d="M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  video: '<path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
  pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
  music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  mic: '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/>',
  text: '<path d="M17 6.1H3"/><path d="M21 12.1H3"/><path d="M15.1 18H3"/>',
  pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
  bell: '<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/>',
  mute: '<path d="M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5"/><path d="M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/><path d="m2 2 20 20"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  map: '<path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0"/><circle cx="12" cy="10" r="3"/>',
  archive: '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  checks: '<path d="M18 6 7 17l-5-5"/><path d="m22 10-7.5 7.5L13 16"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
  phone: '<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/>',
  qr: '<rect width="5" height="5" x="3" y="3" rx="1"/><rect width="5" height="5" x="16" y="3" rx="1"/><rect width="5" height="5" x="3" y="16" rx="1"/><path d="M21 16h-3a2 2 0 0 0-2 2v3"/><path d="M21 21v.01"/><path d="M12 7v3a2 2 0 0 1-2 2H7"/><path d="M3 12h.01"/><path d="M12 3h.01"/><path d="M12 16v.01"/><path d="M16 12h1"/><path d="M21 12v.01"/><path d="M12 21v-1"/>',
  forward: '<polyline points="15 17 20 12 15 7"/><path d="M4 18v-2a4 4 0 0 1 4-4h12"/>',
  external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  poll: '<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>',
  bookmark: '<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/>'
}

function icon(name, cls) {
  const span = document.createElement('span')
  span.innerHTML = `<svg viewBox="0 0 24 24"${cls ? ` class="${cls}"` : ''}>${ICONS[name]}</svg>`
  return span.firstChild
}

/**
 * h('div', { class, key, keep, onclick, ...attrs }, ...children). `key` lets render() keep focus;
 * `keep` (with a key) keeps the very same element across renders on the same screen: a text field
 * keeps its caret and undo history, a player keeps playing.
 */
function h(tag, props, ...children) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') el.className = v
    else if (k === 'key') el.dataset.k = v
    else if (k === 'keep') el.dataset.keep = ''
    else if (k === 'tip') el.dataset.tip = v
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'value') el.value = v
    else if (k === 'disabled') el.disabled = true
    else if (k === 'checked') el.checked = true
    else el.setAttribute(k, v === true ? '' : v)
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue
    el.append(typeof c === 'string' ? document.createTextNode(c) : c)
  }
  return el
}

function iconButton(name, label, onclick, opts = {}) {
  return h('button', { class: `icon-btn${opts.cls ? ` ${opts.cls}` : ''}`, 'aria-label': label, tip: label, key: opts.key, disabled: opts.disabled, onclick }, icon(name))
}

// ---------- state ----------

/** Where the panel was (part 'nav': { acct, chat }), read once the kept parts are in. */
function loadNav() {
  const nav = kept('nav')
  if (nav && typeof nav.acct === 'string') return { screen: typeof nav.chat === 'string' ? 'chat' : 'home', acct: nav.acct, chat: typeof nav.chat === 'string' ? nav.chat : null }
  return { screen: 'home', acct: null, chat: null }
}

/** Drafts kept for the next start: the newest 30, text only, and not too much in all. */
const DRAFTS_MAX = 30
const DRAFT_CHARS = 20_000
const DRAFTS_TOTAL = 200_000
const draftKey = (chat) => `${chat.acct}/${chat.id}`
const draftOf = (chat) => (mergeDrafts(), S.drafts.get(draftKey(chat)) ?? null)

/** Part 'drafts': [[acct/chat, { text, picked? }], ...], oldest first. */
function loadDrafts() {
  const list = kept('drafts')
  const map = new Map()
  if (Array.isArray(list)) for (const [k, d] of list) if (typeof k === 'string' && typeof d?.text === 'string' && d.text) map.set(k, { text: d.text.slice(0, DRAFT_CHARS), picked: Array.isArray(d.picked) ? d.picked.filter((p) => typeof p?.label === 'string' && typeof p.jid === 'string') : [] })
  return map
}

/** The kept drafts are in S.drafts. A read that is late or failed puts them in later (mergeDrafts). */
let draftsMerged = false
/** Chats whose draft changed (or was sent or cleared) before the kept ones came in: the kept copy does not bring it back. */
const draftsTouched = new Set()

/**
 * The kept drafts into S.drafts, once they came in: before that the list in S is not the whole list,
 * and writing it back would drop the saved drafts. A chat already in S keeps its own; the kept ones
 * go first (older). Call it before S.drafts changes. True once merged.
 */
function mergeDrafts() {
  if (draftsMerged || !keptLoaded()) return draftsMerged
  draftsMerged = true
  const stored = loadDrafts()
  for (const k of S.drafts.keys()) stored.delete(k)
  for (const k of draftsTouched) stored.delete(k)
  draftsTouched.clear()
  if (stored.size) S.drafts = new Map([...stored, ...S.drafts])
  return true
}

/** Before the kept drafts came in, nothing is written: the late merge writes them (see start). */
function keepDrafts() {
  if (!mergeDrafts()) return
  // The newest DRAFTS_MAX, and not more than DRAFTS_TOTAL characters in all (a late merge too).
  let total = 0
  for (const d of S.drafts.values()) total += d.text.length
  for (const [old, d] of S.drafts) {
    if (S.drafts.size <= DRAFTS_MAX && total <= DRAFTS_TOTAL) break
    S.drafts.delete(old)
    total -= d.text.length
  }
  keep('drafts', S.drafts.size ? [...S.drafts].map(([key, d]) => [key, d.picked.length ? d : { text: d.text }]) : undefined)
}

/** The open chat's box changed: its draft (with the mentions picked in it) kept, or dropped when empty. */
function saveDraft(chat, text) {
  if (!chat?.acct) return
  mergeDrafts()
  const k = draftKey(chat)
  if (!draftsMerged) draftsTouched.add(k)
  S.drafts.delete(k)
  if (text) {
    text = text.slice(0, DRAFT_CHARS)
    const picked = S.picked.filter((p) => text.includes(p.label)).slice(0, 20)
    S.drafts.set(k, { text, picked })
  }
  keepDrafts()
}

/**
 * The open chat's empty box gets the draft kept under `key` (a draft that came in late, or the
 * phone number's one for a LID chat). Never over text in the box or a message being edited.
 * The caller renders.
 */
function fillBox(key) {
  const box = root.querySelector('[data-k="composer"]')
  const d = S.drafts.get(key)
  if (!d || !box || box.value || S.editing || S.nav.screen !== 'chat' || !S.chat) return
  box.value = d.text
  S.picked = [...d.picked]
  S.typed = true
  autoGrow(box)
  if (document.activeElement === box) box.setSelectionRange(d.text.length, d.text.length)
}

const S = {
  /** null until accounts.list answers. */
  accounts: null,
  /** Filled from the kept parts at start (see the end of this file). */
  nav: { screen: 'home', acct: null, chat: null },
  chats: null,
  names: {},
  me: '',
  query: '',
  filter: 'all',
  archived: false,
  /** The "To read" section is folded. */
  toReadFolded: false,
  chat: null,
  drafts: new Map(),
  replyTo: null,
  editing: null,
  attach: [],
  picked: [],
  sending: false,
  error: null,
  menu: false,
  renaming: null,
  emojiFor: null,
  emojiQuery: '',
  mention: null,
  link: null,
  group: null,
  groupInfo: null,
  search: null,
  lightbox: null,
  confirm: null,
  media: new Map(),
  stt: new Map(),
  avatars: new Map(),
  highlight: null,
  scroll: null,
  newChat: null,
  forward: null,
  toast: null,
  /** The chat row whose "Copy messages" spans are shown, else null. */
  copyFor: null,
  /** Emoji used, { emoji: { n, at } }: the most used five head the picker. */
  emojiUsage: {},
  /** The box has text (the send button shows instead of the microphone). */
  typed: false,
  /** A voice recording: { recId, started, levels, error, sending }. */
  rec: null,
  /** Chat rows drawn on the home screen (see ROWS_STEP). */
  rows: ROWS_STEP,
  /** At start, a kept chat not reopened yet: the skeleton shows, not the list. */
  restoring: false
}

/**
 * Players live outside the page (the page is redrawn): one Audio per message, by media key. The
 * drawn player reads its state and is updated in place while it plays.
 */
const players = new Map()

function saveNav() {
  keep('nav', S.nav.acct ? { acct: S.nav.acct, chat: S.nav.screen === 'chat' ? S.nav.chat : null } : undefined)
}

/** The message answered in the open chat, kept by id (part 'reply': { acct, chat, id }). */
let replyKept = null
/** The one kept by the last start, put back once its chat's messages are in. */
let replyWanted = null
function keepReply() {
  if (replyWanted) return
  const v = S.replyTo && S.chat ? `${S.chat.acct}/${S.chat.id}/${S.replyTo.id}` : null
  if (v === replyKept) return
  replyKept = v
  keep('reply', v ? { acct: S.chat.acct, chat: S.chat.id, id: S.replyTo.id } : undefined)
}

const account = () => S.accounts?.find((a) => a.id === S.nav.acct) ?? null
const chatRow = (id) => S.chats?.find((c) => c.id === id) ?? null
const isGroup = (jid) => String(jid).endsWith('@g.us')
const N = (jid) => (jid === S.me ? 'You' : nameOf(S.names, jid))

function go(nav) {
  const before = `${S.nav.acct}/${S.nav.chat}`
  const acctBefore = S.nav.acct
  const screenBefore = S.nav.screen
  S.nav = { ...S.nav, ...nav }
  // Back on the list (or another account's): its first rows only, as on a fresh start.
  if (S.nav.screen === 'home' && (screenBefore !== 'home' || S.nav.acct !== acctBefore)) S.rows = ROWS_STEP
  if (`${S.nav.acct}/${S.nav.chat}` !== before || S.nav.screen !== 'chat') {
    // A voice is heard only with its player on screen: leaving the chat stops it.
    for (const p of players.values()) p.audio.pause()
  }
  if (S.nav.acct !== acctBefore) players.clear()
  // A recording belongs to its chat: leaving it throws the recording away.
  if (S.rec && (S.nav.screen !== 'chat' || S.nav.chat !== S.rec.chat)) void stopVoice(false)
  if (`${S.nav.acct}/${S.nav.chat}` !== before) {
    // Only from the chat's own box (not shown on the list), and not while it holds a message being edited.
    if (S.chat && !S.editing && root.querySelector('[data-k="composer"]')) saveDraft(S.chat, draftText())
    replyWanted = null
    keepChat(S.chat)
    S.replyTo = null
    S.editing = null
    releaseAttach(S.attach)
    S.attach = []
    S.picked = []
    S.mention = null
    S.emojiFor = null
    S.group = null
    S.highlight = null
  }
  S.error = null
  S.menu = false
  saveNav()
  render()
  void sendFocus()
}

function fail(e) {
  S.error = e?.message || String(e)
  render()
}

// ---------- accounts and link ----------

async function loadAccounts() {
  try {
    const { accounts } = await request('accounts.list')
    setAccounts(accounts)
  } catch (e) {
    S.accounts = []
    accountsKnown = false
    fail(e)
  }
}

/** The kept parts are read (start): before that, where the panel is stays as it is. */
let started = false
/** The worker answered the account list once: an empty list after a failed ask is not "no accounts". */
let accountsKnown = false

function setAccounts(accounts) {
  S.accounts = accounts
  accountsKnown = true
  for (const k of chatCache.keys()) if (!accounts.some((a) => k.startsWith(`${a.id}/`))) chatCache.delete(k)
  if (!accounts.some((a) => a.id === S.nav.acct)) {
    for (const p of players.values()) p.audio.pause()
    players.clear()
  }
  // Not before start: the kept place is not read yet, and the first account would replace it.
  if (started && !accounts.some((a) => a.id === S.nav.acct)) {
    const first = accounts[0]
    S.nav = { screen: first ? 'home' : 'home', acct: first?.id ?? null, chat: null }
    S.chats = null
    saveNav()
  }
  dropGoneAccounts(accounts)
  if (started && S.nav.acct && S.chats === null) void loadChats()
  render()
}

/** Drafts and the kept reply of accounts no longer linked: dropped. */
function dropGoneAccounts(accounts) {
  const live = (k) => accounts.some((a) => k.startsWith(`${a.id}/`))
  mergeDrafts()
  const before = S.drafts.size
  for (const k of [...S.drafts.keys()]) if (!live(k)) S.drafts.delete(k)
  if (S.drafts.size !== before) keepDrafts()
  const reply = kept('reply')
  if (reply && !accounts.some((a) => a.id === reply.acct)) {
    replyKept = null
    keep('reply', undefined)
  }
  if (replyWanted && !accounts.some((a) => a.id === replyWanted.acct)) replyWanted = null
}

async function startLink(phone) {
  S.link = { linkId: null, status: 'starting', qr: null, code: null, error: null, phoneMode: !!phone, phone: phone ?? S.link?.phone ?? '' }
  render()
  try {
    const { linkId } = await request('link.start', phone ? { phone } : {})
    if (S.link) S.link.linkId = linkId
    render()
  } catch (e) {
    if (S.link) {
      S.link.status = 'failed'
      S.link.error = e.message
    }
    render()
  }
}

function cancelLink() {
  const id = S.link?.linkId
  S.link = null
  if (id) void request('link.cancel', { linkId: id }).catch(() => undefined)
  go({ screen: 'home' })
}

function qrCanvas(qr) {
  const scale = 5
  const quiet = 4
  const size = (qr.size + quiet * 2) * scale
  const c = h('canvas', { class: 'qr', width: size, height: size, 'aria-label': 'QR code to link WhatsApp' })
  const g = c.getContext('2d')
  g.fillStyle = '#ffffff'
  g.fillRect(0, 0, size, size)
  g.fillStyle = '#111111'
  const dark = qrReader(qr)
  for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) if (dark(x, y)) g.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale)
  return c
}

function linkScreen() {
  const L = S.link
  const back = S.accounts?.length ? iconButton('back', 'Back', cancelLink) : null
  const steps = L?.phoneMode
    ? ['Open WhatsApp or WhatsApp Business on your phone.', 'Go to Settings → Linked devices → Link a device.', 'Tap “Link with phone number instead” and type this code.']
    : ['Open WhatsApp or WhatsApp Business on your phone.', 'Go to Settings → Linked devices → Link a device.', 'Point the phone at this code.']
  let main
  if (!L) {
    main = h(
      'div',
      { class: 'link-start' },
      h('p', {}, 'Link a WhatsApp account to this panel, as WhatsApp Web does. Your phone stays the main device.'),
      h('button', { class: 'primary', key: 'link-qr', onclick: () => startLink() }, icon('qr'), 'Link with QR code'),
      h(
        'form',
        {
          class: 'link-phone',
          onsubmit: (e) => {
            e.preventDefault()
            const v = root.querySelector('[data-k="link-phone"]').value.replace(/\D/g, '')
            if (v.length < 8) return fail(new Error('Type the number with its country code, for example 39 333 1234567.'))
            void startLink(v)
          }
        },
        h('input', { class: 'field', key: 'link-phone', keep: true, inputmode: 'tel', placeholder: 'Phone number with country code', 'aria-label': 'Phone number with country code' }),
        h('button', { class: 'secondary', type: 'submit' }, 'Link with code')
      ),
      h(
        'p',
        { class: 'muted small' },
        h('b', {}, 'For notifications that open the chat'),
        ' on a Mac, run once in a terminal: ',
        h('code', {}, 'brew install vjeantet/tap/alerter'),
        ' (',
        h('code', {}, 'brew upgrade alerter'),
        ' if you have an old one). Allow alerter when macOS asks. Without it, Orca shows its own notification, with its logo, and a click does not open the chat.'
      ),
      h('p', { class: 'muted small' }, 'This uses WhatsApp Web’s own protocol through an unofficial library. WhatsApp does not allow third-party clients and can, rarely, block a number that uses one.')
    )
  } else {
    const status =
      L.status === 'expired'
        ? 'The code expired.'
        : L.status === 'failed'
          ? `Linking failed${L.error ? `: ${L.error}` : '.'}`
          : L.status === 'linked'
            ? 'Linked. Loading your chats…'
            : L.qr || L.code
              ? null
              : 'Asking WhatsApp for a code…'
    main = h(
      'div',
      { class: 'link-wait' },
      h('ol', { class: 'steps' }, steps.map((s) => h('li', {}, s))),
      L.phoneMode && L.code ? h('div', { class: 'pair-code', 'aria-label': 'Code to type on the phone' }, `${L.code.slice(0, 4)}-${L.code.slice(4)}`) : null,
      !L.phoneMode && L.qr && L.status === 'waiting' ? qrCanvas(L.qr) : null,
      status ? h('p', { class: L.status === 'failed' ? 'error-text' : 'muted', role: 'status' }, status) : null,
      L.status === 'expired' || L.status === 'failed'
        ? h('button', { class: 'primary', onclick: () => startLink(L.phoneMode ? L.phone : undefined) }, 'Try again')
        : null,
      h(
        'button',
        {
          class: 'link-btn',
          onclick: () => {
            const id = S.link?.linkId
            S.link = null
            if (id) void request('link.cancel', { linkId: id }).catch(() => undefined)
            render()
          }
        },
        L.phoneMode ? 'Use a QR code instead' : 'Use a phone number instead'
      )
    )
  }
  return page(h('div', { class: 'head' }, back, h('div', { class: 'head-title' }, 'Link WhatsApp')), main)
}

// ---------- chats ----------

let chatsSeq = 0
async function loadChats() {
  const acct = S.nav.acct
  if (!acct) return
  const seq = ++chatsSeq
  try {
    const r = await request('chats.list', { acct })
    if (seq !== chatsSeq || acct !== S.nav.acct) return
    S.chats = r.chats
    // A chat's own name comes in its row, not in `names`.
    S.names = { ...S.names, ...r.names, ...Object.fromEntries(r.chats.map((c) => [c.id, c.name])) }
    S.me = r.me
    renderSoon()
    dropGone()
    catchUp(r.chats)
    // From disk after the first time: cheap even for many chats.
    wantAvatars(r.chats.slice(0, 200).map((c) => c.id))
  } catch (e) {
    if (seq === chatsSeq) fail(e)
  }
}

/**
 * The list knows a newer message than the open chat shows (a message event that did not come
 * here): load the chat again. Once per list time, so a newer time that never shows cannot loop.
 */
function catchUp(chats) {
  const chat = S.chat
  // Not loaded from the worker yet (shown from the cache): that load brings the newest anyway.
  if (!chat?.synced || S.nav.screen !== 'chat' || document.visibilityState !== 'visible') return
  const row = chats.find((c) => c.id === chat.id)
  // Not listed under this id: the worker moved it (a LID now known by its number). The load
  // answers the new id, and the focus follows it.
  if (!row) {
    if (chat.caughtUp === 'gone') return
    chat.caughtUp = 'gone'
    return void loadMessages()
  }
  const newest = chat.messages.reduce((t, m) => Math.max(t, m.t), 0)
  if (row.t <= newest || chat.caughtUp === row.t) return
  chat.caughtUp = row.t
  void loadMessages()
}

let chatsTimer = null
function chatsLater() {
  clearTimeout(chatsTimer)
  chatsTimer = setTimeout(() => void loadChats(), 300)
}

function avatar(jid, name, size = 'md') {
  const data = S.avatars.get(`${S.nav.acct}/${jid}`)
  if (typeof data === 'string' && data.startsWith('data:')) return h('img', { class: `avatar ${size}`, src: data, alt: '' })
  const label = name ?? N(jid)
  const unnamed = !label || label.startsWith('+') || label === 'Unknown'
  return h('span', { class: `avatar ${size}`, style: `background:${colorOf(jid)}`, 'aria-hidden': 'true' }, isGroup(jid) ? icon('users') : unnamed ? icon('user') : initials(label))
}

const avatarQueue = new Set()
let avatarTimer = null
function wantAvatars(ids) {
  for (const id of ids) {
    const k = `${S.nav.acct}/${id}`
    const had = S.avatars.get(k)
    if (!S.avatars.has(k) || (had?.failedAt && Date.now() - had.failedAt > 5 * 60_000)) avatarQueue.add(id)
  }
  clearTimeout(avatarTimer)
  avatarTimer = setTimeout(async () => {
    const acct = S.nav.acct
    const ids = [...avatarQueue].slice(0, 30)
    for (const id of ids) {
      avatarQueue.delete(id)
      S.avatars.set(`${acct}/${id}`, 'loading')
    }
    if (!ids.length || !acct) return
    try {
      const got = await request('avatars.get', { acct, ids }, LONG)
      for (const [id, data] of Object.entries(got)) S.avatars.set(`${acct}/${id}`, data)
      renderSoon()
    } catch {
      // Not asked again on every redraw: a failed picture is asked again after 5 minutes.
      for (const id of ids) S.avatars.set(`${acct}/${id}`, { failedAt: Date.now() })
    }
    if (avatarQueue.size) wantAvatars([])
  }, 150)
}

function statusDot(a) {
  const label = { open: 'Connected', connecting: 'Connecting', closed: 'Not connected', loggedOut: 'Unlinked on the phone' }[a.status]
  return h('span', { class: `dot ${a.status}`, 'aria-label': label, tip: label })
}

function accountMenu() {
  if (!S.menu) return null
  return h(
    'div',
    { class: 'popover menu', role: 'menu', onclick: (e) => e.stopPropagation() },
    S.accounts.map((a) =>
      h(
        'div',
        { class: `menu-row${a.id === S.nav.acct ? ' on' : ''}` },
        S.renaming === a.id
          ? h('input', {
              class: 'field small',
              key: `rename-${a.id}`,
              value: a.label,
              'aria-label': 'Account name',
              onkeydown: async (e) => {
                if (e.key === 'Escape') return (S.renaming = null), render()
                if (e.key !== 'Enter') return
                const label = e.target.value.trim()
                S.renaming = null
                if (label) await request('account.rename', { id: a.id, label }).catch(fail)
                render()
              }
            })
          : h(
              'button',
              { class: 'menu-main', role: 'menuitem', onclick: () => ((S.chats = null), go({ acct: a.id, screen: 'home', chat: null }), loadChats()) },
              statusDot(a),
              h('span', { class: 'menu-label' }, a.label, h('span', { class: 'muted small' }, a.phone ? ` +${a.phone}` : '')),
              a.muted ? h('span', { class: 'flag', 'aria-label': 'Muted' }, icon('mute')) : null
            ),
        iconButton(a.muted ? 'bell' : 'mute', a.muted ? 'Turn notifications on' : 'Mute notifications of this account', async () => {
          a.muted = !a.muted
          render()
          await request('account.mute', { id: a.id, muted: a.muted }).catch(fail)
        }),
        iconButton('edit', 'Rename', () => ((S.renaming = a.id), render(), root.querySelector(`[data-k="rename-${a.id}"]`)?.select())),
        iconButton('trash', 'Unlink and remove', () => {
          S.menu = false
          S.confirm = {
            text:
              a.status === 'open'
                ? `Unlink “${a.label}”? This device leaves the phone's linked devices, and its messages kept here are deleted.`
                : `Remove “${a.label}”? Its messages kept here are deleted. It is not connected now, so also remove it on the phone: Settings → Linked devices.`,
            label: 'Unlink',
            action: () => request('account.remove', { id: a.id })
          }
          render()
        })
      )
    ),
    h('button', { class: 'menu-row menu-main add', role: 'menuitem', onclick: () => ((S.menu = false), (S.link = null), go({ screen: 'link' })) }, icon('plus'), 'Link another account')
  )
}

function homeScreen() {
  const a = account()
  const head = h(
    'div',
    { class: 'head' },
    h(
      'button',
      { class: 'switcher', 'aria-haspopup': 'menu', 'aria-expanded': S.menu ? 'true' : 'false', onclick: (e) => (e.stopPropagation(), (S.menu = !S.menu), render()) },
      a ? statusDot(a) : null,
      h('span', { class: 'switcher-name' }, a?.label ?? 'WhatsApp'),
      a?.muted ? h('span', { class: 'flag', 'aria-label': 'Notifications muted' }, icon('mute')) : null,
      icon('chevron')
    ),
    h('span', { class: 'grow' }),
    iconButton('search', `Search messages (${MOD}+F)`, openSearch),
    iconButton('edit', 'New chat', () => ((S.newChat = { phone: '' }), render(), root.querySelector('[data-k="new-chat"]')?.focus())),
    accountMenu()
  )
  const banner =
    a?.status === 'loggedOut'
      ? h('div', { class: 'banner error' }, 'This account was unlinked on the phone. Remove it and link it again.')
      : a?.status !== 'open' && a
        ? h('div', { class: 'banner' }, a.status === 'connecting' ? 'Connecting to WhatsApp…' : 'Not connected. Is the phone online?')
        : a?.syncing
          ? h('div', { class: 'banner' }, 'Getting your chats from the phone…')
          : null
  const newChat = S.newChat
    ? h(
        'form',
        {
          class: 'new-chat',
          onsubmit: async (e) => {
            e.preventDefault()
            const phone = root.querySelector('[data-k="new-chat"]').value
            try {
              const { chat } = await request('chat.start', { acct: S.nav.acct, phone })
              S.newChat = null
              await loadChats()
              openChat(chat)
            } catch (err) {
              fail(err)
            }
          }
        },
        h('input', { class: 'field', key: 'new-chat', keep: true, inputmode: 'tel', placeholder: 'Number with country code', 'aria-label': 'Phone number for a new chat', onkeydown: (e) => e.key === 'Escape' && ((S.newChat = null), render()) }),
        h('button', { class: 'secondary', type: 'submit' }, 'Chat'),
        iconButton('x', 'Cancel', () => ((S.newChat = null), render()))
      )
    : null
  const tools = h(
    'div',
    { class: 'list-tools' },
    h('input', {
      class: 'field',
      type: 'search',
      key: 'chat-q',
      keep: true,
      value: S.query,
      placeholder: 'Search chats',
      'aria-label': 'Search chats',
      oninput: (e) => ((S.query = e.target.value), (S.rows = ROWS_STEP), render())
    }),
    h(
      'div',
      { class: 'chips', role: 'tablist' },
      [
        ['all', 'All'],
        ['unread', 'Unread'],
        ['groups', 'Groups']
      ].map(([k, label]) => h('button', { class: `chip${S.filter === k ? ' on' : ''}`, role: 'tab', 'aria-selected': S.filter === k ? 'true' : 'false', onclick: () => ((S.filter = k), (S.rows = ROWS_STEP), render()) }, label))
    )
  )
  let body
  if (S.chats === null) body = [h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' })]
  else {
    const shown = filterChats(S.chats, S.query, S.filter)
    // Chats in "To read" leave their place (archived ones too) for their own section on top.
    const marked = shown.filter((c) => c.toRead)
    const main = shown.filter((c) => !c.archived && !c.toRead)
    const arch = shown.filter((c) => c.archived && !c.toRead)
    // Thousands of chats: the first rows only, more as the list nears its end. Filters and search
    // still look at every chat.
    const max = typeof IntersectionObserver === 'function' ? S.rows : Infinity
    const drawn = main.slice(0, max)
    const room = max - drawn.length
    const cut = drawn.length < main.length || (S.archived && arch.length > room)
    body = [
      marked.length
        ? h(
            'div',
            { class: 'section to-read' },
            h('button', { class: 'section-head', 'aria-expanded': S.toReadFolded ? 'false' : 'true', onclick: () => ((S.toReadFolded = !S.toReadFolded), render()) }, icon('bookmark'), `To read (${marked.length})`, h('span', { class: `fold${S.toReadFolded ? '' : ' open'}` }, icon('chevron'))),
            S.toReadFolded ? null : marked.map(toReadItem)
          )
        : null,
      drawn.map(chatItem),
      arch.length && drawn.length === main.length
        ? h(
            'div',
            { class: 'section' },
            h('button', { class: 'section-head', 'aria-expanded': S.archived ? 'true' : 'false', onclick: () => ((S.archived = !S.archived), render()) }, icon('archive'), `Archived (${arch.length})`, h('span', { class: `fold${S.archived ? ' open' : ''}` }, icon('chevron'))),
            S.archived ? arch.slice(0, room).map(chatItem) : null
          )
        : null,
      cut ? h('div', { class: 'more-rows', key: 'more-rows', 'aria-hidden': 'true' }) : null,
      shown.length ? null : h('p', { class: 'empty' }, S.chats.length ? 'No chats match.' : a?.syncing ? 'Your chats are on their way.' : 'No chats yet.')
    ]
  }
  return page(h('div', {}, head, banner), [newChat, tools, body])
}

/** "Copy messages" on a chat row: the time spans, in hours, and how each is named. */
const COPY_SPANS = [
  [3, '3h'],
  [24, '1d'],
  [72, '3d'],
  [168, '7d']
]

/** "Copy messages" copies the files too (a choice kept in this panel), or only the text. */
const COPY_FILES_KEY = 'whatsapp.copyFiles'
let copyFiles = true
try {
  copyFiles = localStorage.getItem(COPY_FILES_KEY) !== 'off'
} catch {}
function setCopyFiles(on) {
  copyFiles = on
  try {
    localStorage.setItem(COPY_FILES_KEY, on ? 'on' : 'off')
  } catch {}
}

/** A chat's row: the chat button, and on hover a copy button that offers the time spans. */
function chatItem(c) {
  const picking = S.copyFor === c.id
  return h(
    'div',
    { class: `chat-row${picking ? ' picking' : ''}`, key: `c-${c.id}`, 'data-chat': c.id },
    chatButton(c),
    picking
      ? h(
          'div',
          { class: 'copy-spans', role: 'group', 'aria-label': `Copy messages of ${c.name}`, onclick: (e) => e.stopPropagation() },
          h('span', { class: 'copy-label' }, 'Copy:'),
          COPY_SPANS.map(([hours, label]) => h('button', { class: 'chip', 'aria-label': `Copy the messages of the last ${label}`, onclick: () => void copyChat(c, hours) }, label)),
          h(
            'button',
            {
              class: `chip copy-files${copyFiles ? ' on' : ''}`,
              'aria-pressed': String(copyFiles),
              tip: copyFiles ? 'Photos and files are copied too. Click: text only' : 'Text only. Click: photos and files too',
              onclick: () => {
                setCopyFiles(!copyFiles)
                render()
                root.querySelector('.chat-row.picking .copy-files')?.focus()
              }
            },
            '+ files'
          )
        )
      : h(
          'button',
          {
            class: 'icon-btn chat-copy',
            'aria-label': `Copy messages of ${c.name}`,
            tip: 'Copy messages',
            onclick: (e) => {
              e.stopPropagation()
              S.copyFor = c.id
              render()
              // From the keyboard the focus goes on with it: to the first span.
              root.querySelector('.chat-row.picking .chip')?.focus()
            }
          },
          icon('copy')
        )
  )
}

/** Closes the time spans; the focus goes back to that row's copy button. */
function closeCopySpans() {
  const id = S.copyFor
  S.copyFor = null
  render()
  const row = [...root.querySelectorAll('.chat-row')].find((r) => r.dataset.chat === id)
  row?.querySelector('.chat-copy')?.focus()
}

/** A chat's messages of the last `hours`, as one text on the computer's clipboard: the worker copies it. */
let copyingChat = false
async function copyChat(c, hours) {
  closeCopySpans()
  // One at a time: the last one to end would win the clipboard.
  if (copyingChat) return toast('A copy is still running')
  copyingChat = true
  const label = COPY_SPANS.find(([h]) => h === hours)?.[1] ?? `${hours}h`
  try {
    // Shown until the answer: downloading the files can take a minute.
    if (copyFiles) toast(`Copying the messages of the last ${label}…`, LONG.timeoutMs)
    const r = await request('chat.copy', { acct: S.nav.acct, chat: c.id, hours, files: copyFiles }, LONG)
    const n = (k, word) => `${k} ${word}${k === 1 ? '' : 's'}`
    if (!r.count) toast(`No messages in the last ${label}`)
    else
      toast(
        `Copied ${n(r.count, 'message')}${r.files ? ` and ${n(r.files, 'file')}` : ''} of the last ${label}` +
          (r.oldest ? ` (the oldest here is from ${listTime(r.oldest)})` : '') +
          (r.left ? `. ${n(r.left, 'file')} not copied${r.reason ? `: ${r.reason}` : ''}` : '')
      )
  } catch (e) {
    toast(`Copy failed: ${e?.message || e}`)
  } finally {
    copyingChat = false
  }
}

function chatButton(c) {
  const last = c.last
  const who = last && c.group && !last.fromMe && last.from ? `${N(last.from).replace(/^\+\d+ ~ /, '~ ')}: ` : last?.fromMe ? 'You: ' : ''
  return h(
    'button',
    { class: `chat-item${c.unread ? ' unread' : ''}`, onclick: () => openChat(c.id) },
    avatar(c.id, c.name),
    h(
      'span',
      { class: 'chat-text' },
      h('span', { class: 'chat-top' }, h('span', { class: 'chat-name' }, c.name), h('span', { class: 'chat-time' }, listTime(c.t))),
      h(
        'span',
        { class: 'chat-bottom' },
        h('span', { class: 'chat-last' }, last ? who + namedLine(last.text, [], S.names) : ''),
        c.muted ? h('span', { class: 'flag', 'aria-label': 'Muted' }, icon('mute')) : null,
        c.pinned ? h('span', { class: 'flag', 'aria-label': 'Pinned' }, icon('pin')) : null,
        c.unread ? h('span', { class: `badge${c.muted ? ' quiet' : ''}`, 'aria-label': `${c.unread} unread` }, c.unread > 99 ? '99+' : String(c.unread)) : null
      )
    )
  )
}

/** A row of the "To read" section: the chat's row, with a button on the right that takes it out. */
function toReadItem(c) {
  return h(
    'div',
    { class: 'to-read-row', key: `tr-${c.id}` },
    chatItem(c),
    h('button', { class: 'icon-btn to-read-off', 'aria-label': `Take ${c.name} out of To read`, tip: 'Take out of To read', onclick: () => void setToRead(c.id, false) }, icon('bookmark'))
  )
}

/**
 * Puts a chat in "To read" or takes it out. In: WhatsApp marks it unread too (as the phone's "Mark as
 * unread"), and the panel goes back to the list, so the open chat does not read it again. Out: only
 * the list changes. The row changes at once; the worker's list follows.
 */
async function setToRead(id, on) {
  const acct = S.nav.acct
  if (!acct) return
  const row = chatRow(id)
  if (row) {
    row.toRead = on
    if (on && !row.unread) row.unread = 1
  }
  if (on) {
    // A read still waiting for its timer would come after the mark and take it out again.
    readQueue.delete(`${acct}\n${id}`)
    if (S.nav.screen === 'chat' && S.nav.chat === id) go({ screen: 'home', chat: null })
  }
  render()
  try {
    const { phone } = await request('chat.toRead', { acct, chat: id, on })
    if (on && !phone) toast('In To read. WhatsApp did not get the unread mark: the phone still shows it read.')
  } catch (e) {
    toast(`Not changed: ${e?.message || e}`)
  }
  if (acct === S.nav.acct) chatsLater()
}

// ---------- one chat ----------

/** account/chat -> { messages, more }, the least used first (see CHAT_CACHE). */
const chatCache = new Map()

/** Keeps a chat's newest messages, to show at once when it opens again. */
function keepChat(chat) {
  if (!chat?.acct || !chat.loaded) return
  const k = `${chat.acct}/${chat.id}`
  const messages = chat.messages.slice(-CACHE_MESSAGES)
  chatCache.delete(k)
  chatCache.set(k, { messages, more: chat.more || messages.length < chat.messages.length })
  for (const old of chatCache.keys()) {
    if (chatCache.size <= CHAT_CACHE) break
    chatCache.delete(old)
  }
}

let chatSeq = 0
function openChat(id, at, restored = false) {
  S.restoring = false
  go({ screen: 'chat', chat: id })
  // Seen before: its messages show at once (`loaded`); `synced` once the worker's copy is here.
  const kept = chatCache.get(`${S.nav.acct}/${id}`)
  // `stick`: kept at the bottom while pictures and cards load and the list grows, until you scroll up.
  S.chat = { acct: S.nav.acct, id, messages: kept?.messages ?? [], more: kept?.more ?? false, loaded: !!kept, synced: false, older: false, unreadFrom: chatRow(id)?.unread ?? 0, stick: !at, cachedIds: new Set(kept?.messages.map((m) => m.id)) }
  // Reopened at start: dropped for the list if it is gone (see dropGone).
  if (restored) S.chat.restored = true
  S.scroll = at ? { to: at } : 'bottom'
  if (at) S.highlight = { id: at, until: Date.now() + 3000 }
  void loadMessages()
  const saved = draftOf(S.chat)
  const d = saved?.text
  if (saved) S.picked = [...saved.picked]
  render()
  const box = root.querySelector('[data-k="composer"]')
  if (box && d) box.value = d
  S.typed = !!d
  if (d) render()
  if (!at) box?.focus({ preventScroll: true })
}

async function loadMessages() {
  const chat = S.chat
  if (!chat) return
  const seq = ++chatSeq
  try {
    const r = await request('messages.load', { acct: S.nav.acct, chat: chat.id })
    if (seq !== chatSeq || S.chat !== chat) return
    S.names = { ...S.names, ...r.names }
    if (r.chat && r.chat !== chat.id) {
      // The worker keeps this chat under the phone number now (it was a LID).
      chatCache.delete(`${chat.acct}/${chat.id}`)
      moveDraft(chat.acct, chat.id, r.chat)
      chat.id = r.chat
      if (S.nav.screen === 'chat') S.nav = { ...S.nav, chat: r.chat }
      saveNav()
      void sendFocus()
    }
    // The first answer replaces what the cache showed (deletes, edits, a cleared chat); messages that
    // came after the open (events, sends) stay.
    // Texts not on WhatsApp yet stay: the worker does not know them. One that no send carries any more
    // (the panel closed while it went) is "not sent"; the worker's copy replaces it if it went after all.
    const shown = chat.synced
      ? chat.messages
      : chat.messages
          .filter((m) => m.local || !chat.cachedIds?.has(m.id))
          .map((m) => (m.local && m.status === 'pending' && !inFlight.has(m.id) ? { ...m, status: 'error', why: 'Orca closed before it went' } : m))
    chat.messages = merge(shown, r.messages)
    chat.more = r.more
    chat.loaded = true
    chat.synced = true
    keepChat(chat)
    if (replyWanted) {
      if (replyWanted.acct === chat.acct) S.replyTo = chat.messages.find((m) => m.id === replyWanted.id) ?? null
      replyWanted = null
    }
    render()
    dropGone()
    if (S.chat !== chat) return
    wantAvatars([chat.id])
    if (isGroup(chat.id)) void loadGroup(false)
    markRead()
  } catch (e) {
    if (seq !== chatSeq) return
    replyWanted = null
    // A chat reopened at start that no longer loads: the list, without an error.
    if (chat.restored && !chat.synced) return go({ screen: 'home', chat: null })
    fail(e)
  }
}

/** A chat now kept under another id (LID -> phone): its draft and kept reply go with it. */
function moveDraft(acct, from, to) {
  mergeDrafts()
  const d = S.drafts.get(`${acct}/${from}`)
  if (d) {
    S.drafts.delete(`${acct}/${from}`)
    // Both: the LID's one when its chat is open (the box shows it), else the phone's.
    const open = S.chat?.acct === acct && S.chat.id === from
    if (open || !S.drafts.has(`${acct}/${to}`)) S.drafts.set(`${acct}/${to}`, d)
    keepDrafts()
  }
  // The LID chat is open with an empty box: the phone number's draft shows in it.
  if (S.chat?.acct === acct && S.chat.id === from) fillBox(`${acct}/${to}`)
  if (replyWanted?.acct === acct && replyWanted.chat === from) replyWanted = { ...replyWanted, chat: to }
  const reply = kept('reply')
  if (reply?.acct === acct && reply.chat === from) {
    replyKept = `${acct}/${to}/${reply.id}`
    keep('reply', { ...reply, chat: to })
  }
}

/** A chat reopened at start that is gone (no messages, not in the list): the list instead. */
function dropGone() {
  const chat = S.chat
  if (!chat?.restored || !chat.synced || S.chats === null || S.nav.screen !== 'chat') return
  chat.restored = false
  if (!chat.messages.length && !chatRow(chat.id)) go({ screen: 'home', chat: null })
}

async function loadOlder() {
  const chat = S.chat
  // Older than the cache's copy only once the worker's copy is here.
  if (!chat || chat.older || !chat.synced || !chat.messages.length) return
  chat.older = true
  render()
  try {
    const r = await request('messages.load', { acct: S.nav.acct, chat: chat.id, before: chat.messages[0].id })
    if (S.chat !== chat) return
    S.names = { ...S.names, ...r.names }
    if (!r.messages.length) chat.askedPhone = true
    chat.messages = merge(chat.messages, r.messages)
    chat.more = r.more
    S.scroll = 'older'
  } catch (e) {
    fail(e)
  } finally {
    chat.older = false
    render()
  }
}

/** How long the green bar waits for the phone (the worker asks again only after 30 s anyway). */
const REFETCH_MS = 30_000

/** Ends the wait for the phone: the bar goes, with a note when there is one. */
function endFetch(chat, text) {
  if (!chat.fetching) return
  clearTimeout(chat.fetching.timer)
  chat.fetching = null
  if (text && S.chat === chat) toast(text)
  render()
}

/**
 * Asks the phone again for the chat's last 50 messages. A thin green bar shows under the header
 * until they come (it stops 2 s after the last one) or 30 s pass with nothing.
 */
async function refetch() {
  const chat = S.chat
  if (!chat || chat.fetching) return
  chat.fetching = { came: 0, timer: null }
  render()
  try {
    const { done } = await request('chat.refetch', { acct: S.nav.acct, chat: chat.id })
    if (!chat.fetching) return
    if (done === 'recent') return endFetch(chat, 'Already asked a moment ago. Try again in 30 seconds.')
    if (!chat.fetching.came) chat.fetching.timer = setTimeout(() => endFetch(chat, 'No missing messages came from the phone.'), REFETCH_MS)
  } catch (e) {
    endFetch(chat)
    fail(e)
  }
}

/**
 * Messages from the phone's history while the bar shows: only the ones new to the panel when they
 * came (not ticks or reactions on messages already here). The bar ends 2 s after the last.
 */
function fetchedSome(chat, newIds) {
  const f = chat.fetching
  if (!f || !newIds.length) return
  f.came += newIds.length
  clearTimeout(f.timer)
  const came = f.came
  f.timer = setTimeout(() => endFetch(chat, `${came} missing message${came === 1 ? '' : 's'} came back from the phone.`), 2000)
}

/** Marks the open chat read; a busy chat sends it at most once every 3 s. */
let readTimer = null
let readAt = 0
/** The chats to mark read when the timer fires, as they were when marked (not the chat open then). */
const readQueue = new Map()
function markRead() {
  const row = chatRow(S.chat?.id)
  // Only the chat on screen: a load that ends after the panel went back to the list reads nothing.
  if (!S.chat || S.nav.screen !== 'chat' || document.visibilityState !== 'visible') return
  if (row) {
    row.unread = 0
    // Read here: out of "To read" (the worker takes it out with the read).
    row.toRead = false
  }
  readQueue.set(`${S.nav.acct}\n${S.chat.id}`, { acct: S.nav.acct, chat: S.chat.id })
  if (readTimer) return
  const run = () => {
    readTimer = null
    readAt = Date.now()
    for (const r of readQueue.values()) void request('chat.read', r).catch(() => undefined)
    readQueue.clear()
  }
  const since = Date.now() - readAt
  if (since >= 3000) run()
  else readTimer = setTimeout(run, 3000 - since)
}

async function loadGroup(show) {
  const chat = S.chat
  try {
    const g = await request('group.info', { acct: S.nav.acct, chat: chat.id })
    if (S.chat !== chat) return
    S.names = { ...S.names, ...g.names }
    S.groupInfo = { chat: chat.id, ...g }
    if (show) S.group = true
    render()
  } catch (e) {
    if (show) fail(e)
  }
}

function chatScreen() {
  const chat = S.chat
  const row = chatRow(chat.id)
  const name = row?.name ?? N(chat.id)
  const g = S.groupInfo?.chat === chat.id ? S.groupInfo : null
  const sub = isGroup(chat.id) ? (g ? `${g.participants.length} members` : 'Group') : /^\d+$/.test(userPart(chat.id)) ? `+${userPart(chat.id)}` : ''
  const head = h(
    'div',
    { class: 'head' },
    iconButton('back', 'Back', () => go({ screen: 'home', chat: null })),
    h(
      'button',
      { class: 'chat-head', onclick: () => (isGroup(chat.id) ? loadGroup(true) : undefined), disabled: !isGroup(chat.id) },
      avatar(chat.id, name, 'sm'),
      h('span', { class: 'chat-head-text' }, h('span', { class: 'head-title' }, name), sub ? h('span', { class: 'muted small' }, sub) : null)
    ),
    iconButton('bookmark', 'Mark to read: read it later (back to the list, unread on WhatsApp)', () => void setToRead(chat.id, true)),
    iconButton('refresh', 'Get the last 50 messages again from the phone', refetch, { disabled: !!chat.fetching }),
    iconButton('search', `Search messages (${MOD}+F)`, openSearch),
    chat.fetching ? h('div', { class: 'fetch-bar', role: 'progressbar', 'aria-label': 'Getting messages from the phone' }) : null
  )
  if (S.group && g) return groupScreen(g, head)
  const list = chat.messages
  const items = []
  if (chat.loaded && chat.more) items.push(h('button', { class: 'older', key: 'older', disabled: chat.older, onclick: loadOlder }, chat.older ? 'Loading…' : chat.askedPhone ? 'Asked the phone for older messages. Try again in a moment.' : 'Load older messages'))
  const firstUnread = chat.unreadFrom ? list.filter((m) => !m.fromMe && m.kind !== 'system').slice(-chat.unreadFrom)[0]?.id : null
  // Big pictures load by themselves for the newest messages only.
  const auto = new Set(list.slice(-40).map((m) => m.id))
  list.forEach((m, i) => {
    const prev = list[i - 1]
    if (isNewDay(prev, m)) items.push(h('div', { class: 'day' }, h('span', {}, dayLabel(m.t))))
    if (m.id === firstUnread) items.push(h('div', { class: 'unread-line', key: 'unread-line' }, h('span', {}, `${chat.unreadFrom} unread message${chat.unreadFrom === 1 ? '' : 's'}`)))
    items.push(message(m, startsGroup(prev, m), auto.has(m.id)))
  })
  if (!chat.loaded) items.push(h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }))
  else if (!list.length) items.push(h('p', { class: 'empty' }, 'No messages here yet.'))
  return page(head, h('div', { class: 'messages' }, items), composer(row))
}

function groupScreen(g, head) {
  const people = [...g.participants].sort((a, b) => Number(b.admin) - Number(a.admin) || N(a.id).localeCompare(N(b.id)))
  wantAvatars(people.slice(0, 30).map((p) => p.id))
  return page(
    head,
    h(
      'div',
      { class: 'group-info' },
      h('div', { class: 'group-top' }, avatar(S.chat.id, g.subject, 'lg'), h('div', { class: 'group-name' }, g.subject), h('div', { class: 'muted small' }, `Group · ${g.participants.length} members`)),
      g.desc ? h('div', { class: 'group-desc' }, richText(g.desc, [])) : null,
      g.announce ? h('p', { class: 'muted small' }, 'Only admins can send messages.') : null,
      h('div', { class: 'section-title' }, 'Members'),
      people.map((p) =>
        h(
          'div',
          { class: 'member' },
          avatar(p.id, N(p.id), 'sm'),
          h('span', { class: 'member-name' }, N(p.id)),
          p.admin ? h('span', { class: 'tag' }, 'Admin') : null,
          p.id !== S.me && !p.id.endsWith('@lid')
            ? iconButton('reply', 'Message', () => {
                S.group = null
                openChat(p.id)
              })
            : null
        )
      ),
      h('button', { class: 'secondary', onclick: () => ((S.group = null), render()) }, 'Back to chat')
    )
  )
}

// ---------- one message ----------

function richNodes(nodes, mentions) {
  return nodes.map((n) => {
    if (n.t === 'text') return n.v
    if (n.t === 'b') return h('strong', {}, richNodes(n.children, mentions))
    if (n.t === 'i') return h('em', {}, richNodes(n.children, mentions))
    if (n.t === 's') return h('s', {}, richNodes(n.children, mentions))
    if (n.t === 'code') return h('code', {}, n.v)
    if (n.t === 'link') return h('a', { href: n.url, onclick: (e) => (e.preventDefault(), openUrl(n.url)) }, n.v)
    if (n.t === 'mention') return h('span', { class: `mention${n.jid === S.me ? ' me' : ''}` }, `@${N(n.jid)}`)
    return ''
  })
}

function richText(text, mentions) {
  return blocks(text, mentions).map((b) => {
    if (b.t === 'pre') return h('pre', {}, b.v)
    if (b.t === 'quote') return h('blockquote', {}, b.lines.map((l, i) => [i ? h('br') : null, richNodes(l, mentions)]))
    return h('div', { class: 'line' }, b.nodes.length ? richNodes(b.nodes, mentions) : ' ')
  })
}

/** A web link: in Orca's browser or the computer's, as the person chooses (see links.js). */
function openUrl(url) {
  const u = safeUrl(url)
  if (!u) return
  openLink(u, {
    inOrca: (x) => request('link.orca', { url: x }, { timeoutMs: 30_000 }),
    outside: (x) => orca.shell?.openExternal(x),
    onError: (text) => ((S.error = text), render())
  })
}

function ticks(m) {
  if (!m.fromMe || !m.status) return null
  const map = { pending: ['clock', 'Sending'], sent: ['check', 'Sent'], delivered: ['checks', 'Delivered'], read: ['checks', 'Read'], error: ['alert', 'Not sent'] }
  const [name, label] = map[m.status] ?? map.sent
  return h('span', { class: `ticks ${m.status}`, 'aria-label': label, tip: m.why ? `${label}: ${m.why}` : label }, icon(name))
}

function message(m, first, auto) {
  if (m.kind === 'system') return h('div', { class: 'system', key: `m-${m.id}` }, h('span', {}, namedLine(m.text, m.mentions, Object.fromEntries(m.mentions.map((j) => [j, N(j)])))))
  const mine = m.fromMe
  const group = isGroup(S.chat.id)
  const found = S.highlight?.id === m.id && Date.now() < S.highlight.until
  const parts = []
  if (group && !mine && first) parts.push(h('div', { class: 'sender', style: `color:${colorOf(m.from)}` }, N(m.from)))
  if (m.forwarded) parts.push(h('div', { class: 'forwarded' }, icon('forward'), 'Forwarded'))
  if (m.quoted) {
    parts.push(
      h(
        'button',
        { class: 'quoted', onclick: () => jumpTo(m.quoted.id), style: `border-color:${colorOf(m.quoted.from ?? '')}` },
        h('span', { class: 'quoted-who', style: `color:${colorOf(m.quoted.from ?? '')}` }, m.quoted.from ? N(m.quoted.from) : ''),
        h('span', { class: 'quoted-text' }, quotedLine(m.quoted))
      )
    )
  }
  parts.push(body(m, auto))
  const meta = h('span', { class: 'meta' }, m.edited ? h('span', { class: 'edited' }, 'Edited') : null, clock(m.t), ticks(m))
  const reactions = m.reactions.length
    ? h(
        'div',
        { class: 'reactions' },
        m.reactions.map((r) =>
          h(
            'button',
            { class: `reaction${r.mine ? ' mine' : ''}`, tip: r.from.map((j) => N(j)).join(', ') || r.emoji, 'aria-label': `${r.emoji} ${r.count}`, onclick: () => react(m, r.mine ? '' : r.emoji) },
            r.emoji,
            r.count > 1 ? h('span', { class: 'count' }, String(r.count)) : null
          )
        )
      )
    : null
  return h(
    'div',
    { class: `msg${mine ? ' mine' : ''}${first ? ' first' : ''}${found ? ' found' : ''}`, key: `m-${m.id}` },
    group && !mine ? (first ? avatar(m.from, N(m.from), 'xs') : h('span', { class: 'avatar-gap' })) : null,
    h('div', { class: `bubble kind-${m.kind}${m.media?.round && !m.viewOnce ? ' round' : ''}`, onmouseenter: actionsSide }, parts, meta, actions(m)),
    reactions
  )
}

function quotedLine(q) {
  const label = { image: '📷 Photo', video: '🎥 Video', gif: 'GIF', voice: '🎤 Voice message', audio: '🎵 Audio', document: '📄 Document', sticker: 'Sticker', location: '📍 Location', contact: '👤 Contact', poll: '📊 Poll' }[q.kind]
  return [label, q.text].filter(Boolean).join(' · ') || 'Message'
}

function jumpTo(id) {
  if (!S.chat?.messages.some((m) => m.id === id)) return fail(new Error('That message is older than what is loaded here.'))
  S.chat.stick = false
  S.highlight = { id, until: Date.now() + 3000 }
  S.scroll = { to: id }
  render()
  setTimeout(render, 3100)
}

function body(m, auto) {
  if (m.viewOnce) return h('div', { class: 'deleted' }, 'View once message. Open it on the phone.')
  const caption = m.text ? h('div', { class: 'text' }, richText(m.text, m.mentions)) : null
  switch (m.kind) {
    case 'text':
      return caption
    case 'image':
    case 'sticker':
      return [picture(m, auto), caption]
    case 'video':
    case 'gif':
      return [video(m, auto && m.kind === 'gif'), caption]
    case 'voice':
    case 'audio':
      return audio(m)
    case 'document':
      return [document_(m), caption]
    case 'location': {
      const url = `https://www.google.com/maps/search/?api=1&query=${m.location.lat},${m.location.lng}`
      return h(
        'button',
        { class: 'location', onclick: () => openUrl(url) },
        m.thumb ? h('img', { src: m.thumb, alt: '' }) : h('span', { class: 'loc-icon' }, icon('map')),
        h('span', {}, m.location.name || m.text || `${m.location.lat.toFixed(5)}, ${m.location.lng.toFixed(5)}`, h('span', { class: 'muted small' }, ' Open in Maps'))
      )
    }
    case 'contact':
      return h('div', { class: 'contact-card' }, h('span', { class: 'avatar sm', style: `background:${colorOf(m.text)}` }, icon('user')), h('span', {}, m.text))
    case 'poll':
      return h('div', { class: 'poll' }, h('div', { class: 'poll-q' }, icon('poll'), m.poll.name), m.poll.options.map((o) => h('div', { class: 'poll-opt' }, o)), h('div', { class: 'muted small' }, 'Vote on the phone.'))
    case 'deleted':
      return h('div', { class: 'deleted' }, mine(m) ? 'You deleted this message' : 'This message was deleted')
    default:
      return h('div', { class: 'deleted' }, 'This message is not shown here. Open it on the phone.')
  }
}

const mine = (m) => m.fromMe

// ---------- media ----------

const mediaKey = (id) => `${S.nav.acct}/${S.chat.id}/${id}`
let mediaBytes = 0
const mediaQueue = []
let mediaRunning = 0

/** Downloads a message's file in pieces into a blob: URL. */
function fetchMedia(m, { queued = false } = {}) {
  const k = mediaKey(m.id)
  const have = S.media.get(k)
  if (have && have.state !== 'error') return have.promise
  const entry = { state: 'loading', progress: 0, url: null, mime: m.media?.mime ?? '', size: 0, blob: null, used: Date.now() }
  const acct = S.nav.acct
  const chat = S.chat.id
  entry.promise = new Promise((resolve, reject) => {
    const run = async () => {
      mediaRunning++
      try {
        const chunks = []
        let parts = 1
        for (let i = 0; i < parts; i++) {
          const r = await request('media.get', { acct, chat, id: m.id, part: i }, LONG)
          parts = r.parts
          entry.mime = r.mime
          entry.size = r.size
          chunks.push(await fromBase64(r.data))
          entry.progress = (i + 1) / parts
          if (parts > 1) renderSoon()
        }
        entry.blob = new Blob(chunks, { type: entry.mime })
        entry.url = URL.createObjectURL(entry.blob)
        entry.state = 'ready'
        mediaBytes += entry.size
        trimMedia(k)
        resolve(entry)
      } catch (e) {
        entry.state = 'error'
        entry.error = e.message
        reject(e)
      } finally {
        mediaRunning--
        renderSoon()
        mediaQueue.shift()?.()
      }
    }
    if (queued && mediaRunning >= 2) mediaQueue.push(run)
    else void run()
  })
  entry.promise.catch(() => undefined)
  S.media.set(k, entry)
  return entry.promise
}

/** False once the frame refused a data: URL fetch: not tried again. */
let dataFetch = true
/** Base64 to bytes: the browser's own decoder, else through a data: URL (both far quicker than atob and a loop). */
async function fromBase64(text) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(text)
  try {
    if (dataFetch) return new Uint8Array(await (await fetch(`data:application/octet-stream;base64,${text}`)).arrayBuffer())
  } catch {
    // A frame that may not fetch data: URLs.
    dataFetch = false
  }
  const bin = atob(text)
  const bytes = new Uint8Array(bin.length)
  for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j)
  return bytes
}

/**
 * Files that download by themselves (newest pictures, GIFs) once their bubble comes near the
 * screen: media key -> message, filled by each draw. Thumbnails show at once meanwhile.
 */
const autoMedia = new Map()
function autoFetch(m) {
  if (typeof IntersectionObserver !== 'function') {
    void fetchMedia(m, { queued: true })
    return null
  }
  autoMedia.set(mediaKey(m.id), m)
  return mediaKey(m.id)
}

function trimMedia(keep) {
  for (const [k, v] of [...S.media.entries()].sort((a, b) => a[1].used - b[1].used)) {
    if (mediaBytes <= MEDIA_KEEP) break
    if (k === keep || v.state !== 'ready' || (players.get(k) && !players.get(k).audio.paused)) continue
    players.get(k)?.audio.pause()
    players.delete(k)
    URL.revokeObjectURL(v.url)
    mediaBytes -= v.size
    S.media.delete(k)
  }
}

function mediaOf(m) {
  const e = S.media.get(mediaKey(m.id))
  if (e) e.used = Date.now()
  return e
}

function picture(m, auto) {
  const e = mediaOf(m)
  const wanted = !e && auto && m.media && m.media.size <= AUTO_BYTES ? autoFetch(m) : null
  const src = e?.state === 'ready' ? e.url : m.thumb
  const w = m.media?.width || 4
  const hgt = m.media?.height || 3
  const sticker = m.kind === 'sticker'
  return h(
    'button',
    {
      class: `picture${sticker ? ' sticker' : ''}${e?.state === 'ready' ? '' : ' blur'}`,
      style: sticker ? '' : `aspect-ratio:${w} / ${hgt}`,
      'data-auto': wanted,
      'aria-label': sticker ? 'Sticker' : 'Open photo',
      onclick: () => (sticker ? undefined : openLightbox(m))
    },
    src ? h('img', { src, alt: '' }) : null,
    e?.state === 'loading' ? h('span', { class: 'media-wait' }, h('span', { class: 'spinner' })) : null,
    e?.state === 'error' ? h('span', { class: 'media-wait' }, icon('alert')) : null
  )
}

/**
 * The video clicked before its download: it plays once it is here, as on the phone. Only in the
 * chat it was clicked in (its full media key) and only soon after the click.
 */
let playWhenReady = null
const PLAY_WAIT_MS = 60_000

function video(m, autoplay) {
  const e = mediaOf(m)
  const wanted = !e && autoplay && m.media && m.media.size <= AUTO_BYTES ? autoFetch(m) : null
  const w = m.media?.width || 16
  const hgt = m.media?.height || 9
  const round = Boolean(m.media?.round)
  const gif = m.kind === 'gif'
  const length = m.media?.seconds ? duration(m.media.seconds) : ''
  if (e?.state === 'ready') {
    const start = playWhenReady?.key === mediaKey(m.id) && Date.now() - playWhenReady.at < PLAY_WAIT_MS
    if (playWhenReady?.key === mediaKey(m.id)) playWhenReady = null
    if (round) return roundVideo(m, e, length, start)
    return h('video', { class: 'video', key: `v-${m.id}`, keep: true, src: e.url, controls: !gif, autoplay: gif || start, loop: gif, muted: gif, playsinline: true, style: `aspect-ratio:${w} / ${hgt}` })
  }
  // Before the download, as WhatsApp: the picture, a play button, and the length (and size) in a corner.
  const info = gif ? 'GIF' : [length, m.media ? fileSize(m.media.size) : ''].filter(Boolean).join(' · ')
  return h(
    'button',
    {
      class: `picture blur clip${round ? ' round' : ''}`,
      style: round ? '' : `aspect-ratio:${w} / ${hgt}`,
      'data-auto': wanted,
      'aria-label': round ? 'Play video message' : 'Play video',
      onclick: () => {
        playWhenReady = { key: mediaKey(m.id), at: Date.now() }
        void fetchMedia(m).catch((err) => {
          playWhenReady = null
          fail(err)
        })
      }
    },
    m.thumb ? h('img', { src: m.thumb, alt: '' }) : null,
    h('span', { class: 'media-wait' }, e?.state === 'loading' ? progressRing(e.progress) : e?.state === 'error' ? icon('alert') : h('span', { class: 'play' }, icon('play'))),
    info ? h('span', { class: 'clip-info' }, gif || round ? null : icon('video'), info) : null
  )
}

/** A round video message, downloaded: a click plays or pauses it, with sound, as on the phone. */
function roundVideo(m, e, length, start) {
  return h(
    'button',
    {
      class: 'round-video',
      'aria-label': 'Play or pause video message',
      onclick: (ev) => {
        const v = ev.currentTarget.querySelector('video')
        if (v) void (v.paused ? v.play().catch(() => undefined) : v.pause())
      }
    },
    h('video', {
      key: `v-${m.id}`,
      keep: true,
      src: e.url,
      playsinline: true,
      autoplay: start,
      poster: m.thumb || undefined,
      preload: 'metadata',
      onplay: (ev) => ev.currentTarget.classList.add('playing'),
      onpause: (ev) => ev.currentTarget.classList.remove('playing'),
      onended: (ev) => ev.currentTarget.classList.remove('playing')
    }),
    h('span', { class: 'media-wait' }, h('span', { class: 'play' }, icon('play'))),
    length ? h('span', { class: 'clip-info' }, length) : null
  )
}

function progressRing(p) {
  return h('span', { class: 'ring', style: `--p:${Math.round((p || 0) * 100)}` }, `${Math.round((p || 0) * 100)}%`)
}

const SPEEDS = [1, 1.5, 2]
/** Part 'speed': read at start. */
let speed = 1

const BARS = 40

/** 40 bar heights (0-1): WhatsApp's own for a voice message, else a steady pattern from the id. */
function bars(m) {
  const out = []
  const w = m.media?.waveform
  if (w) {
    const raw = atob(w)
    for (let i = 0; i < BARS; i++) out.push(Math.max(0.12, (raw.charCodeAt(Math.floor((i * raw.length) / BARS)) || 0) / 100))
    return out
  }
  let h = 7
  for (const c of m.id) h = (h * 31 + c.charCodeAt(0)) >>> 0
  for (let i = 0; i < BARS; i++) {
    h = (h * 1103515245 + 12345) >>> 0
    out.push(0.2 + ((h >>> 16) % 70) / 100)
  }
  return out
}

function playerOf(m) {
  const k = mediaKey(m.id)
  let p = players.get(k)
  if (p) return p
  const e = mediaOf(m)
  if (e?.state !== 'ready') return null
  const a = new Audio(e.url)
  a.preload = 'auto'
  a.playbackRate = speed
  p = { audio: a, key: k, id: m.id }
  a.addEventListener('timeupdate', () => paintPlayer(p))
  a.addEventListener('play', () => paintPlayer(p))
  a.addEventListener('pause', () => paintPlayer(p))
  a.addEventListener('loadedmetadata', () => paintPlayer(p))
  a.addEventListener('ended', () => {
    a.currentTime = 0
    paintPlayer(p)
  })
  players.set(k, p)
  return p
}

/** Updates one drawn player without redrawing the page. */
function paintPlayer(p) {
  const el = root.querySelector(`[data-player="${CSS.escape(p.id)}"]`)
  if (!el) return
  const a = p.audio
  const total = Number.isFinite(a.duration) ? a.duration : Number(el.dataset.seconds) || 0
  const frac = total ? Math.min(1, a.currentTime / total) : 0
  const lit = Math.round(frac * BARS)
  el.querySelectorAll('.bar').forEach((b, i) => b.classList.toggle('on', i < lit))
  el.style.setProperty('--p', String(frac))
  el.querySelector('.player-time').textContent = a.currentTime > 0 && !a.ended ? duration(a.currentTime) : duration(total)
  const btn = el.querySelector('.player-play')
  btn.replaceChildren(icon(a.paused ? 'play' : 'pause'))
  btn.setAttribute('aria-label', a.paused ? 'Play' : 'Pause')
}

async function togglePlay(m) {
  let p = playerOf(m)
  if (!p) {
    try {
      await fetchMedia(m)
    } catch (e) {
      return fail(e)
    }
    p = playerOf(m)
    if (!p) return
  }
  if (p.audio.paused) {
    // One voice at a time, as in WhatsApp.
    for (const other of players.values()) if (other !== p) other.audio.pause()
    p.audio.playbackRate = speed
    await p.audio.play().catch((e) => {
      p.audio.pause()
      paintPlayer(p)
      fail(new Error(`This audio does not play here: ${e.message}`))
    })
  } else p.audio.pause()
}

function seek(m, ev) {
  const p = playerOf(m)
  if (!p || !Number.isFinite(p.audio.duration)) {
    // Not loaded yet: the click starts it. Playing with no known length: nothing to jump to.
    if (!p || p.audio.paused) void togglePlay(m)
    return
  }
  const r = ev.currentTarget.getBoundingClientRect()
  p.audio.currentTime = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * p.audio.duration
  if (p.audio.paused) void togglePlay(m)
}

function audio(m) {
  const e = mediaOf(m)
  const st = S.stt.get(mediaKey(m.id))
  const voice = m.kind === 'voice'
  const canText = /ogg|opus/.test(m.media?.mime ?? '')
  const p = players.get(mediaKey(m.id))
  const a = p?.audio
  const seconds = m.media?.seconds ?? 0
  const total = a && Number.isFinite(a.duration) ? a.duration : seconds
  const frac = a && total ? Math.min(1, a.currentTime / total) : 0
  const lit = Math.round(frac * BARS)
  const playing = a && !a.paused
  const player = h(
    'div',
    { class: `player${voice ? ' voice' : ''}`, 'data-player': m.id, 'data-seconds': String(seconds), style: `--p:${frac}` },
    h(
      'button',
      { class: 'player-play', 'aria-label': playing ? 'Pause' : 'Play', onclick: () => void togglePlay(m) },
      e?.state === 'loading' ? h('span', { class: 'spinner' }) : icon(playing ? 'pause' : 'play')
    ),
    h(
      'div',
      { class: 'player-main' },
      h(
        'div',
        { class: 'wave', role: 'slider', 'aria-label': 'Position', 'aria-valuemin': '0', 'aria-valuemax': String(Math.round(total)), 'aria-valuenow': String(Math.round(a?.currentTime ?? 0)), onclick: (ev) => seek(m, ev) },
        bars(m).map((v, i) => h('span', { class: `bar${i < lit ? ' on' : ''}`, style: `height:${Math.round(v * 100)}%` }))
      ),
      h(
        'div',
        { class: 'player-foot' },
        h('span', { class: 'player-time' }, a && a.currentTime > 0 ? duration(a.currentTime) : duration(total)),
        voice ? h('span', { class: 'player-kind' }, icon('mic')) : h('span', { class: 'player-kind' }, icon('music')),
        h('span', { class: 'grow' }),
        h(
          'button',
          {
            class: 'speed',
            tip: 'Playback speed',
            'aria-label': `Speed ${speed}×`,
            onclick: () => {
              speed = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]
              keep('speed', speed)
              for (const x of players.values()) x.audio.playbackRate = speed
              render()
            }
          },
          `${speed}×`
        )
      )
    )
  )
  const tools =
    canText && m.transcript === null
      ? h(
          'div',
          { class: 'audio-tools' },
          st?.busy ? h('span', { class: 'muted small', role: 'status' }, sttLabel(st)) : h('button', { class: 'link-btn small', onclick: () => transcribe(m) }, icon('text'), 'Transcribe')
        )
      : null
  return [
    player,
    e?.state === 'error' ? h('div', { class: 'error-text small' }, e.error || 'Not available') : null,
    tools,
    m.transcript !== null ? h('div', { class: 'transcript' }, m.transcript || '(no speech)') : null,
    st?.error ? h('div', { class: 'error-text small' }, st.error) : null
  ]
}

function sttLabel(st) {
  if (st.stage === 'download') return `Downloading the speech model (first time only, about 1.1 GB)${st.percent !== null && st.percent !== undefined ? ` ${st.percent}%` : '…'}`
  if (st.stage === 'load') return 'Loading the speech model…'
  if (st.stage === 'transcribe') return 'Transcribing…'
  return 'Getting the audio…'
}

async function transcribe(m) {
  const k = mediaKey(m.id)
  const chat = S.chat
  S.stt.set(k, { busy: true, stage: null, percent: null, error: null, id: m.id })
  render()
  try {
    const { text } = await request('stt.run', { acct: S.nav.acct, chat: chat.id, id: m.id }, LONG)
    if (text !== null) finishStt(S.nav.acct, chat.id, m.id, text, null)
  } catch (e) {
    S.stt.set(k, { busy: false, error: e.message })
    render()
  }
}

function finishStt(acct, chat, id, text, error) {
  const k = `${acct}/${chat}/${id}`
  S.stt.set(k, { busy: false, error })
  if (text !== null && S.chat?.id === chat && S.nav.acct === acct) {
    const m = S.chat.messages.find((x) => x.id === id)
    if (m) m.transcript = text
  }
  render()
}

const TEXT_PREVIEW = /^(text\/|application\/(json|xml|csv|x-yaml|yaml|javascript))/

function document_(m) {
  const e = mediaOf(m)
  const name = m.media?.name ?? 'Document'
  return h(
    'div',
    { class: 'doc' },
    m.thumb ? h('img', { class: 'doc-thumb', src: m.thumb, alt: '' }) : null,
    h(
      'div',
      { class: 'doc-row' },
      h('span', { class: 'doc-icon' }, icon('file'), h('span', { class: 'doc-ext' }, ext(name))),
      h('span', { class: 'doc-text' }, h('span', { class: 'doc-name' }, name), h('span', { class: 'muted small' }, [fileSize(m.media?.size), ext(name)].filter(Boolean).join(' · '))),
      e?.state === 'loading'
        ? progressRing(e.progress)
        : h(
            'span',
            { class: 'doc-actions' },
            TEXT_PREVIEW.test(m.media?.mime ?? '') || /^image\//.test(m.media?.mime ?? '') ? iconButton('external', 'Preview', () => openLightbox(m)) : null,
            iconButton('download', e?.state === 'ready' ? 'Save' : 'Download and save', () => saveFile(m))
          )
    ),
    e?.state === 'error' ? h('div', { class: 'error-text small' }, e.error) : null
  )
}

/** Orca's save dialog takes at most 64 MiB: a bigger file goes by Copy message (pasted in Finder). */
const SAVE_MAX = 64 * 1024 * 1024
const TOO_BIG_TO_SAVE = /Mac/.test(navigator.userAgent)
  ? 'Orca saves files up to 64 MB. Use Copy message, then paste in Finder.'
  : 'Orca saves files up to 64 MB. Open it on the phone.'

async function saveFile(m) {
  const name = m.media?.name || `${m.kind}-${m.id}`
  if ((m.media?.size ?? 0) > SAVE_MAX) {
    S.error = TOO_BIG_TO_SAVE
    return render()
  }
  try {
    const e = await fetchMedia(m)
    if (e.blob.size > SAVE_MAX) {
      S.error = TOO_BIG_TO_SAVE
      return render()
    }
    const data = await e.blob.arrayBuffer()
    await orca.files?.saveAs({ suggestedName: name, mimeType: e.mime || undefined, data })
  } catch (err) {
    // A click that waited for the download is too old for the save dialog: the next click works.
    if (/activation|gesture|click/i.test(err.message)) S.error = 'Downloaded. Click Save again to choose where to keep it.'
    else S.error = err.message
    render()
  }
}

/**
 * A file in the message box, as WhatsApp and Slack show it: a picture or video as a small square
 * (a click opens it big), any other file as a card. Pictures and MP4s can go "As file".
 */
function attachmentTile(f, i) {
  const remove = h('button', { class: 'tile-x', 'aria-label': `Remove ${f.name}`, tip: 'Remove', disabled: S.sending, onclick: () => (releaseAttach(S.attach.splice(i, 1)), render()) }, icon('x'))
  const asFile = /^(image\/(jpeg|png|webp)|video\/mp4)$/.test(f.mime)
    ? h('label', { class: 'small as-doc' }, h('input', { type: 'checkbox', checked: f.asDocument, onchange: (e) => ((f.asDocument = e.target.checked), render()) }), 'As file')
    : null
  if (f.url) {
    const video = f.mime.startsWith('video/')
    return h(
      'div',
      { class: 'tile-col' },
      h(
        'span',
        { class: 'tile' },
        h(
          'button',
          { class: 'tile-open', key: `att-${f.url}`, 'aria-label': `Preview ${f.name}`, tip: f.name, onclick: () => ((S.lightbox = { local: f.url, video, name: f.name }), render(), root.querySelector('[data-k="lightbox-close"]')?.focus()) },
          video ? h('video', { key: `att-v-${f.url}`, keep: true, src: f.url, muted: true, preload: 'metadata', playsinline: true, poster: f.preview || undefined }) : h('img', { src: f.url, alt: '' }),
          video ? h('span', { class: 'tile-play' }, icon('play')) : null
        ),
        remove
      ),
      asFile
    )
  }
  return h(
    'div',
    { class: 'tile-col' },
    h(
      'span',
      { class: 'tile file-card', tip: f.name },
      h('span', { class: 'file-card-icon' }, icon('file')),
      h('span', { class: 'file-card-text' }, h('span', { class: 'file-card-name' }, f.name), h('span', { class: 'file-card-kind' }, [ext(f.name) || 'File', fileSize(f.size)].join(' · '))),
      remove
    ),
    asFile
  )
}

function openLightbox(m) {
  S.lightbox = { id: m.id, kind: m.kind, name: m.media?.name ?? '', thumb: m.thumb, mime: m.media?.mime ?? '', msg: m, text: null }
  render()
  fetchMedia(m)
    .then(async (e) => {
      if (S.lightbox?.id === m.id && TEXT_PREVIEW.test(e.mime)) S.lightbox.text = (await e.blob.slice(0, 200_000).text()) + (e.size > 200_000 ? '\n…' : '')
      render()
    })
    .catch(() => render())
  root.querySelector('[data-k="lightbox-close"]')?.focus()
}

function lightbox() {
  const box = S.lightbox
  if (!box || !S.chat) return null
  const close = () => ((S.lightbox = null), render())
  if (box.local) {
    // A file still in the message box: the picture, or the video with its controls.
    return h(
      'div',
      { class: 'lightbox', role: 'dialog', 'aria-label': box.name, onclick: close },
      h('div', { class: 'lightbox-bar', onclick: (ev) => ev.stopPropagation() }, h('span', { class: 'lightbox-name' }, box.name), h('button', { class: 'icon-btn', key: 'lightbox-close', 'aria-label': 'Close', tip: 'Close', onclick: close }, icon('x'))),
      box.video
        ? h('video', { class: 'lightbox-img', key: 'lightbox-video', keep: true, src: box.local, controls: true, autoplay: true, playsinline: true, onclick: (ev) => ev.stopPropagation() })
        : h('img', { class: 'lightbox-img', src: box.local, alt: box.name, onclick: (ev) => ev.stopPropagation() })
    )
  }
  const e = S.media.get(mediaKey(box.id))
  let content
  if (box.text !== null) content = h('pre', { class: 'lightbox-text', onclick: (ev) => ev.stopPropagation() }, box.text)
  else if (e?.state === 'ready' && /^image\//.test(e.mime)) content = h('img', { class: 'lightbox-img', src: e.url, alt: box.name, onclick: (ev) => ev.stopPropagation() })
  else if (box.thumb) content = h('img', { class: 'lightbox-img blur', src: box.thumb, alt: '' })
  else content = h('div', { class: 'lightbox-wait' }, e?.state === 'error' ? 'Not available.' : 'Loading…')
  return h(
    'div',
    { class: 'lightbox', role: 'dialog', 'aria-label': box.name || 'Photo', onclick: close },
    h(
      'div',
      { class: 'lightbox-bar', onclick: (ev) => ev.stopPropagation() },
      h('span', { class: 'lightbox-name' }, box.name),
      iconButton('download', 'Save', () => saveFile(box.msg)),
      h('button', { class: 'icon-btn', key: 'lightbox-close', 'aria-label': 'Close', tip: 'Close', onclick: close }, icon('x'))
    ),
    content,
    box.msg.text && box.kind === 'image' ? h('div', { class: 'lightbox-caption', onclick: (ev) => ev.stopPropagation() }, richText(box.msg.text, box.msg.mentions)) : null
  )
}

// ---------- message actions ----------

/** The whole message on the computer's clipboard (who, chat, when, text, and its file on a Mac): the worker copies it. */
async function copyMessage(m) {
  try {
    const r = await request('message.copy', { acct: S.nav.acct, chat: S.chat.id, id: m.id }, { timeoutMs: 110_000 })
    toast(r.files ? 'Copied with the file' : r.textOnly ? `Copied (text only)${r.reason ? `: ${r.reason}` : ''}` : 'Copied')
  } catch (err) {
    toast(`Copy failed: ${err.message}`)
  }
}

function actions(m) {
  if (m.kind === 'deleted') return null
  // Not on WhatsApp yet: nothing to react to, edit or delete there.
  if (m.local)
    return m.status === 'error'
      ? h('div', { class: 'actions', onclick: (e) => e.stopPropagation() }, iconButton('send', 'Send again', () => retrySend(m)), iconButton('trash', 'Remove (not sent)', () => dropLocal(m)))
      : null
  const chat = S.chat
  const canEdit = m.fromMe && m.kind === 'text' && Date.now() / 1000 - m.t < EDIT_WINDOW
  const readOnly = chatRow(chat.id)?.readOnly
  return h(
    'div',
    { class: 'actions', onclick: (e) => e.stopPropagation() },
    QUICK_REACTIONS.slice(0, 4).map((em) => h('button', { class: 'quick', 'aria-label': `React ${em}`, tip: `React ${em}`, onclick: () => react(m, em) }, em)),
    iconButton('smile', 'More reactions', () => ((S.emojiFor = m.id), (S.emojiQuery = ''), render(), root.querySelector('[data-k="emoji-q"]')?.focus())),
    readOnly ? null : iconButton('reply', 'Reply', () => startReply(m)),
    FORWARDABLE.has(m.kind) && !m.viewOnce ? iconButton('forward', 'Forward', () => openForward(m)) : null,
    iconButton('copy', 'Copy message', () => void copyMessage(m)),
    canEdit ? iconButton('edit', 'Edit', () => startEdit(m)) : null,
    m.fromMe ? iconButton('trash', 'Delete for everyone', () => ((S.confirm = { text: 'Delete this message for everyone?', label: 'Delete', action: () => request('message.delete', { acct: S.nav.acct, chat: chat.id, id: m.id }) }), render())) : null,
    m.media ? iconButton('download', 'Save file', () => saveFile(m)) : null,
    S.emojiFor === m.id ? emojiPicker((em) => react(m, em)) : null
  )
}

/** A bubble at the top of the chat shows its actions below it: above, the chat's head would hide them. */
function actionsSide(e) {
  const bubble = e.currentTarget
  const body = root.querySelector('[data-k="body"]')
  if (body) bubble.classList.toggle('actions-below', bubble.getBoundingClientRect().top - body.getBoundingClientRect().top < 32)
}

function startReply(m) {
  S.replyTo = m
  S.editing = null
  render()
  root.querySelector('[data-k="composer"]')?.focus()
}

function startEdit(m) {
  S.editing = m
  S.replyTo = null
  render()
  const box = root.querySelector('[data-k="composer"]')
  if (box) {
    box.value = m.text
    S.typed = true
    box.focus()
    autoGrow(box)
  }
}

async function react(m, emoji) {
  S.emojiFor = null
  const chat = S.chat
  // Shown at once; the worker's update confirms it.
  const others = m.reactions.map((r) => (r.mine ? { ...r, count: r.count - 1, mine: false, from: r.from.filter((j) => j !== S.me) } : r)).filter((r) => r.count > 0)
  if (emoji) {
    useEmoji({ [emoji]: 1 })
    const same = others.find((r) => r.emoji === emoji)
    if (same) Object.assign(same, { count: same.count + 1, mine: true, from: [...same.from, S.me] })
    else others.push({ emoji, count: 1, mine: true, from: [S.me] })
  }
  m.reactions = others
  render()
  try {
    await request('message.react', { acct: S.nav.acct, chat: chat.id, id: m.id, emoji })
  } catch (e) {
    fail(e)
  }
}

// ---------- the emoji you use most ----------

const EMOJI_KEY = 'emoji.usage'

async function loadEmojiUsage() {
  try {
    const saved = await orca.storage.get(EMOJI_KEY)
    if (saved && typeof saved === 'object' && saved.usage) S.emojiUsage = saved.usage
    return saved && typeof saved === 'object' ? saved : { usage: {}, seeded: [] }
  } catch {
    return { usage: {}, seeded: [] }
  }
}

/** Usage writes go one after the other, each added to what is stored then (another panel too). */
let emojiWrites = Promise.resolve()
function useEmoji(counts, seededAcct = null) {
  if (!Object.keys(counts).length && !seededAcct) return
  S.emojiUsage = addUsage(S.emojiUsage, counts)
  emojiWrites = emojiWrites
    .then(async () => {
      // A failed read is not "nothing stored": writing then would wipe every count.
      const stored = await orca.storage.get(EMOJI_KEY)
      const base = stored && typeof stored === 'object' ? stored : { usage: {}, seeded: [] }
      // Another panel seeded this account meanwhile: its counts are in already.
      if (seededAcct && (base.seeded ?? []).includes(seededAcct)) counts = {}
      const next = { usage: addUsage(base.usage, counts), seeded: seededAcct ? [...new Set([...(base.seeded ?? []), seededAcct])] : (base.seeded ?? []) }
      S.emojiUsage = next.usage
      await orca.storage.set(EMOJI_KEY, next)
    })
    .catch(() => undefined)
}

/** First time per account: the emoji of your messages and reactions kept here. */
let seeding = false
async function seedEmojiUsage() {
  if (seeding || !S.accounts?.length) return
  seeding = true
  try {
    const saved = await loadEmojiUsage()
    for (const a of S.accounts) {
      if ((saved.seeded ?? []).includes(a.id)) continue
      const answer = await request('emoji.seed', { acct: a.id }, LONG).catch(() => null)
      // Nothing of yours yet while the phone still syncs: asked again next time; else it is done.
      if (answer && (answer.messages > 0 || answer.done)) useEmoji(answer.counts, a.id)
    }
  } finally {
    seeding = false
    render()
  }
}

function emojiPicker(pick) {
  const list = searchEmoji(S.emojiQuery, 64)
  const favs = S.emojiQuery.trim() ? [] : [...new Set([...topEmoji(S.emojiUsage, 5), ...PINNED_EMOJI])]
  const button = (x) => h('button', { class: 'emoji', 'aria-label': x.name, tip: `:${x.name}:`, onclick: () => pick(x.char) }, x.char)
  return h(
    'div',
    { class: 'popover emoji-pop', onclick: (e) => e.stopPropagation() },
    h('input', {
      class: 'field small',
      key: 'emoji-q',
      value: S.emojiQuery,
      placeholder: 'Search emoji',
      'aria-label': 'Search emoji',
      oninput: (e) => {
        S.emojiQuery = e.target.value
        render()
      },
      onkeydown: (e) => {
        if (e.key === 'Escape') return (S.emojiFor = null), render()
        if (e.key === 'Enter' && list[0]) pick(list[0].char)
      }
    }),
    h(
      'div',
      { class: 'emoji-grid' },
      favs.length
        ? [
            h('div', { class: 'emoji-section' }, 'Frequently used'),
            favs.map((char) => button({ char, name: emojiName(char) ?? char })),
            h('div', { class: 'emoji-section' }, 'All'),
            list.filter((x) => !favs.includes(x.char)).map(button)
          ]
        : list.map(button),
      list.length ? null : h('span', { class: 'muted' }, 'No emoji.')
    )
  )
}

// ---------- forward ----------

function openForward(m) {
  S.forward = { msg: m, from: S.chat.id, query: '', picked: [], sending: false }
  render()
  root.querySelector('[data-k="forward-q"]')?.focus()
}

function forwardBox() {
  const f = S.forward
  if (!f) return null
  const close = () => ((S.forward = null), render())
  const shown = filterChats(S.chats ?? [], f.query, 'all').filter((c) => !c.readOnly).slice(0, 60)
  const toggle = (id) => {
    if (f.picked.includes(id)) f.picked = f.picked.filter((x) => x !== id)
    else if (f.picked.length < 5) f.picked.push(id)
    render()
  }
  return h(
    'div',
    { class: 'lightbox dim', role: 'dialog', 'aria-label': 'Forward message', onclick: close },
    h(
      'div',
      { class: 'forward', onclick: (e) => e.stopPropagation() },
      h('div', { class: 'forward-head' }, h('strong', {}, 'Forward to…'), h('span', { class: 'muted small' }, `${f.picked.length}/5`), h('span', { class: 'grow' }), iconButton('x', 'Close', close)),
      h('div', { class: 'forward-preview muted small' }, quotedLine(f.msg)),
      f.error ? h('div', { class: 'error-text small', role: 'alert' }, f.error) : null,
      h('input', {
        class: 'field',
        type: 'search',
        key: 'forward-q',
        keep: true,
        value: f.query,
        placeholder: 'Search chats',
        'aria-label': 'Search chats to forward to',
        oninput: (e) => ((f.query = e.target.value), render()),
        onkeydown: (e) => e.key === 'Escape' && close()
      }),
      h(
        'div',
        { class: 'forward-list' },
        shown.map((c) =>
          h(
            'label',
            { class: `forward-row${f.picked.includes(c.id) ? ' on' : ''}` },
            h('input', { type: 'checkbox', checked: f.picked.includes(c.id), disabled: !f.picked.includes(c.id) && f.picked.length >= 5, onchange: () => toggle(c.id) }),
            avatar(c.id, c.name, 'sm'),
            h('span', { class: 'chat-name' }, c.name)
          )
        ),
        shown.length ? null : h('p', { class: 'empty' }, 'No chats match.')
      ),
      h(
        'button',
        {
          class: 'primary',
          disabled: !f.picked.length || f.sending,
          onclick: async () => {
            f.sending = true
            f.error = null
            render()
            try {
              const { sent, failed } = await request('message.forward', { acct: S.nav.acct, chat: f.from, id: f.msg.id, to: f.picked }, LONG)
              if (failed?.length) {
                // Only the chats that failed stay picked, so a retry does not send twice.
                f.picked = f.picked.filter((id) => failed.includes(id))
                f.sending = false
                f.error = `Forwarded to ${sent}; not to ${failed.map((id) => N(id)).join(', ')}. Try those again.`
                return render()
              }
              S.forward = null
              toast(`Forwarded to ${sent} chat${sent === 1 ? '' : 's'}`)
            } catch (e) {
              f.sending = false
              f.error = e.message
              render()
            }
          }
        },
        icon('forward'),
        f.sending ? 'Forwarding…' : `Forward${f.picked.length ? ` to ${f.picked.length}` : ''}`
      )
    )
  )
}

let toastTimer = null
function toast(text, ms = 2500) {
  S.toast = text
  render()
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => ((S.toast = null), render()), ms)
}

function toastBox() {
  return S.toast ? h('div', { class: 'toast', role: 'status' }, S.toast) : null
}

// ---------- composer ----------

function draftText() {
  return root.querySelector('[data-k="composer"]')?.value ?? ''
}

function composer(row) {
  if (row?.readOnly) return h('div', { class: 'foot read-only' }, 'Only admins can send messages.')
  const a = account()
  const bar = S.replyTo
    ? h('div', { class: 'compose-bar' }, h('span', { class: 'compose-bar-text' }, h('strong', {}, `Reply to ${S.replyTo.fromMe ? 'yourself' : N(S.replyTo.from)}`), ' ', quotedLine(S.replyTo)), iconButton('x', 'Cancel reply', () => ((S.replyTo = null), render())))
    : S.editing
      ? h('div', { class: 'compose-bar' }, h('span', { class: 'compose-bar-text' }, h('strong', {}, 'Edit message')), iconButton('x', 'Cancel edit', cancelEdit))
      : null
  const files = S.attach.length
    ? h(
        'div',
        { class: 'attachments' },
        h('div', { class: 'tiles' }, S.attach.map((f, i) => attachmentTile(f, i))),
        h('div', { class: 'muted small' }, S.attach.length > 1 ? 'The text goes with the first file.' : 'The text goes with the file.')
      )
    : null
  const picker = mentionPicker()
  return h(
    'div',
    { class: 'foot' },
    S.error ? h('div', { class: 'error-text', role: 'alert' }, S.error, ' ', h('button', { class: 'link-btn', onclick: () => ((S.error = null), render()) }, 'Dismiss')) : null,
    bar,
    files,
    picker,
    S.rec ? recordBar() : null,
    h(
      'div',
      { class: `compose${S.rec ? ' hidden' : ''}` },
      iconButton('smile', 'Emoji', (e) => (e.stopPropagation(), (S.emojiFor = S.emojiFor === 'composer' ? null : 'composer'), (S.emojiQuery = ''), render())),
      S.editing ? null : iconButton('clip', 'Attach files', () => root.querySelector('[data-k="file-input"]')?.click()),
      h('input', { type: 'file', multiple: true, hidden: true, key: 'file-input', onchange: (e) => (addFiles([...e.target.files]), (e.target.value = '')) }),
      h('textarea', {
        class: 'composer',
        key: 'composer',
        keep: true,
        // A new box (another screen, group info closed) starts with the chat's draft.
        value: S.editing ? S.editing.text : draftOf(S.chat)?.text,
        rows: 1,
        placeholder: a?.status === 'open' ? 'Type a message' : 'Waiting for WhatsApp…',
        'aria-label': 'Message',
        oninput: (e) => {
          autoGrow(e.target)
          checkMention(e.target)
          if (!S.editing) saveDraft(S.chat, e.target.value)
          // Empty box: the microphone; text: the send button (as in WhatsApp).
          if (!e.target.value !== !S.typed) {
            S.typed = !!e.target.value
            render()
          }
        },
        onkeydown: composerKey,
        onpaste: (e) => {
          const files = [...(e.clipboardData?.files ?? [])]
          if (files.length) {
            e.preventDefault()
            addFiles(files)
          }
        }
      }),
      !S.typed && !S.attach.length && !S.editing && !S.sending
        ? iconButton('mic', 'Record a voice message', () => void startVoice(), { cls: 'send', key: 'mic' })
        : iconButton('send', S.editing ? 'Save' : 'Send', send, { cls: 'send', disabled: S.sending })
    ),
    S.emojiFor === 'composer' ? emojiPicker((em) => insertAtCaret(em)) : null
  )
}

function cancelEdit() {
  S.editing = null
  const box = root.querySelector('[data-k="composer"]')
  if (box) box.value = draftOf(S.chat)?.text ?? ''
  S.typed = !!box?.value
  render()
}

function insertAtCaret(text) {
  const box = root.querySelector('[data-k="composer"]')
  if (!box) return
  box.focus()
  if (!document.execCommand('insertText', false, text)) {
    const s = box.selectionStart
    box.setRangeText(text, s, box.selectionEnd, 'end')
    if (!S.editing) saveDraft(S.chat, box.value)
  }
  autoGrow(box)
  if (!S.typed && box.value) {
    S.typed = true
    render()
  }
}

function composerKey(e) {
  const pick = S.mention
  if (pick?.items.length) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      pick.index = (pick.index + (e.key === 'ArrowDown' ? 1 : -1) + pick.items.length) % pick.items.length
      return render()
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault()
      return chooseMention(pick.items[pick.index])
    }
    if (e.key === 'Escape') return (S.mention = null), render()
  }
  if (e.key === 'Escape' && (S.replyTo || S.editing)) return S.editing ? cancelEdit() : ((S.replyTo = null), render())
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    void send()
  }
  if (e.key === 'ArrowUp' && !e.target.value && !S.editing) {
    const last = [...(S.chat?.messages ?? [])].reverse().find((m) => m.fromMe && m.kind === 'text' && !m.local)
    if (last && Date.now() / 1000 - last.t < EDIT_WINDOW) {
      e.preventDefault()
      startEdit(last)
    }
  }
}

function checkMention(box) {
  if (!isGroup(S.chat.id)) return
  const before = box.value.slice(0, box.selectionStart)
  const m = /(^|\s)@([^\s@]{0,30})$/.exec(before)
  const g = S.groupInfo?.chat === S.chat.id ? S.groupInfo : null
  if (!m || !g) {
    if (S.mention) (S.mention = null), render()
    return
  }
  S.mention = { start: box.selectionStart - m[2].length - 1, end: box.selectionStart, items: mentionMatches(g.participants, S.names, m[2], S.me), index: 0 }
  render()
}

function mentionPicker() {
  const p = S.mention
  if (!p?.items.length) return null
  return h(
    'div',
    { class: 'popover mention-pop', role: 'listbox' },
    p.items.map((it, i) => h('button', { class: `mention-row${i === p.index ? ' on' : ''}`, role: 'option', 'aria-selected': i === p.index ? 'true' : 'false', onmousedown: (e) => (e.preventDefault(), chooseMention(it)) }, avatar(it.id, it.name, 'xs'), it.name))
  )
}

function chooseMention(it) {
  const box = root.querySelector('[data-k="composer"]')
  const p = S.mention
  S.mention = null
  if (!box || !p) return render()
  const label = `@${it.name.replace(/\s+/g, ' ')}`
  box.setSelectionRange(p.start, p.end)
  insertAtCaret(`${label} `)
  S.picked.push({ label, jid: it.id })
  // Kept again with the mention: the box's input event ran before the push.
  if (!S.editing) saveDraft(S.chat, box.value)
  render()
}

/** "@Robin Vale" picked from the list -> "@391234" with the jid in mentions, as WhatsApp sends it. */
function withMentions(text) {
  const mentions = []
  let out = text
  for (const p of S.picked) {
    if (!out.includes(p.label)) continue
    out = out.split(p.label).join(`@${userPart(p.jid)}`)
    mentions.push(p.jid)
  }
  return { text: out, mentions: [...new Set(mentions)] }
}

/** Files that leave the box (sent, removed, another chat): their previews are let go. */
function releaseAttach(list) {
  for (const f of list) {
    if (!f.url) continue
    // Its big view closes with it: a let-go preview would show broken.
    if (S.lightbox?.local === f.url) S.lightbox = null
    URL.revokeObjectURL(f.url)
  }
}

async function addFiles(files) {
  // Reading a picture or video takes a moment: a file read while another chat opened is not added there.
  const where = `${S.nav.acct}/${S.nav.chat}`
  for (const file of files) {
    if (S.attach.length >= 10) {
      S.error = 'Up to 10 files at a time.'
      break
    }
    if (file.size > UPLOAD_MAX) {
      S.error = `${file.name} is over 100 MB.`
      continue
    }
    const f = { file, name: file.name || 'file', size: file.size, mime: file.type || 'application/octet-stream', asDocument: false, preview: null, thumb: null, url: null }
    // Pictures and videos the panel can draw: shown as a square in the box, big on a click.
    if (/^(image\/(jpeg|png|webp|gif)|video\/(mp4|webm|quicktime))$/.test(f.mime)) f.url = URL.createObjectURL(file)
    if (/^image\/(jpeg|png|webp|gif)$/.test(f.mime)) await describeImage(f)
    else if (/^video\//.test(f.mime)) {
      await describeVideo(f)
      // A video this browser cannot read (HEVC .mov): a card, not a black square.
      if (!f.preview && f.url) {
        URL.revokeObjectURL(f.url)
        f.url = null
      }
    } else if (/^audio\//.test(f.mime)) await describeAudio(f)
    if (`${S.nav.acct}/${S.nav.chat}` !== where) {
      releaseAttach([f])
      return render()
    }
    S.attach.push(f)
  }
  render()
  root.querySelector('[data-k="composer"]')?.focus()
}

/** A JPEG of at most 96 px for WhatsApp's preview, made here: the worker has no image tools. */
function thumbOf(source, w, hgt) {
  const scale = Math.min(1, 96 / Math.max(w, hgt))
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(w * scale))
  c.height = Math.max(1, Math.round(hgt * scale))
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height)
  return c.toDataURL('image/jpeg', 0.6).split(',')[1]
}

function describeImage(f) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(f.file)
    const img = new Image()
    img.onload = () => {
      f.width = img.naturalWidth
      f.height = img.naturalHeight
      try {
        f.thumb = thumbOf(img, f.width, f.height)
        f.preview = `data:image/jpeg;base64,${f.thumb}`
      } catch {}
      URL.revokeObjectURL(url)
      resolve()
    }
    img.onerror = () => (URL.revokeObjectURL(url), resolve())
    img.src = url
  })
}

function describeVideo(f) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(f.file)
    const v = document.createElement('video')
    v.muted = true
    v.preload = 'metadata'
    const done = () => (URL.revokeObjectURL(url), resolve())
    v.onloadeddata = () => {
      f.seconds = v.duration
      f.width = v.videoWidth
      f.height = v.videoHeight
      try {
        f.thumb = thumbOf(v, v.videoWidth, v.videoHeight)
        f.preview = `data:image/jpeg;base64,${f.thumb}`
      } catch {}
      done()
    }
    v.onerror = done
    setTimeout(done, 3000)
    v.src = url
  })
}

function describeAudio(f) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(f.file)
    const a = document.createElement('audio')
    const done = () => (URL.revokeObjectURL(url), resolve())
    a.onloadedmetadata = () => ((f.seconds = a.duration), done())
    a.onerror = done
    setTimeout(done, 3000)
    a.src = url
  })
}

function bytesToBase64(bytes) {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

/** One file to the chat the send started in (`to`), even if another chat is open by now. */
async function upload(f, caption, replyTo, to) {
  const { acct, chat } = to
  const { uploadId } = await request('upload.start', {
    acct,
    chat,
    name: f.name,
    mime: f.mime,
    size: f.size,
    caption: caption.slice(0, 4000),
    ...(replyTo ? { replyTo } : {}),
    asDocument: f.asDocument,
    ...(f.thumb ? { thumb: f.thumb } : {}),
    ...(f.seconds && Number.isFinite(f.seconds) ? { seconds: f.seconds } : {}),
    ...(f.width ? { width: f.width, height: f.height } : {})
  })
  try {
    const bytes = new Uint8Array(await f.file.arrayBuffer())
    for (let i = 0, n = 0; i < bytes.length; i += CHUNK_BYTES, n++) {
      await request('upload.part', { uploadId, index: n, data: bytesToBase64(bytes.subarray(i, i + CHUNK_BYTES)) })
      f.progress = Math.min(1, (i + CHUNK_BYTES) / bytes.length)
    }
  } catch (e) {
    void request('upload.cancel', { uploadId }).catch(() => undefined)
    throw e
  }
  try {
    return await request('upload.finish', { uploadId }, LONG)
  } catch (e) {
    // A big file on a slow line: the worker may still be sending it. Not cancelled, and said so,
    // so it is not sent twice.
    if (e?.code === 'timeout' || /timed? ?out/i.test(String(e?.message ?? '')))
      throw Object.assign(new Error(`${f.name} may still be on its way: check the chat before you send it again.`), { code: 'unavailable' })
    throw e
  }
}

async function send() {
  const box = root.querySelector('[data-k="composer"]')
  const chat = S.chat
  if (!box || !chat || S.sending) return
  const raw = box.value
  const { text, mentions } = withMentions(raw)
  if (tooLong(text)) {
    S.error = 'This message is too long to send from here: split it.'
    return render()
  }
  if (S.editing) {
    if (!text.trim()) return
    const m = S.editing
    S.sending = true
    try {
      await request('message.edit', { acct: S.nav.acct, chat: chat.id, id: m.id, text })
      m.text = text
      m.edited = true
      S.editing = null
      box.value = draftOf(chat)?.text ?? ''
      S.typed = !!box.value
    } catch (e) {
      S.error = e.message
    } finally {
      S.sending = false
      render()
    }
    return
  }
  if (!text.trim() && !S.attach.length) return
  if (!S.attach.length) return sendText(box, chat, text, mentions)
  S.sending = true
  S.error = null
  const files = S.attach
  const replyTo = S.replyTo?.id
  const to = { acct: S.nav.acct, chat: chat.id }
  render()
  try {
    // After the texts still on their way to this chat, so the order holds.
    await outbox.get(`${to.acct}/${to.chat}`)?.catch(() => undefined)
    if (files.length) {
      for (let i = 0; i < files.length; i++) {
        const sent = await upload(files[i], i === 0 ? text : '', i === 0 ? replyTo : undefined, to)
        chat.messages = merge(chat.messages, [sent])
        releaseAttach([files[i]])
        S.attach = S.attach.filter((x) => x !== files[i])
        render()
      }
    }
    box.value = ''
    S.typed = false
    autoGrow(box)
    saveDraft(chat, '')
    S.replyTo = null
    S.picked = []
    S.scroll = 'bottom'
    chat.unreadFrom = 0
  } catch (e) {
    S.error = e.message
  } finally {
    S.sending = false
    render()
    box.focus({ preventScroll: true })
  }
}

/** A message id as WhatsApp Web makes them: the panel shows the message under it before the worker sends it. */
function newMsgId() {
  const b = crypto.getRandomValues(new Uint8Array(9))
  return `3EB0${[...b].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase()}`
}

/** Sends one after the other per chat, so the messages arrive in the order they were typed. */
const outbox = new Map()
/** The ids of the texts the outbox still carries. */
const inFlight = new Set()

/** A text shows in the chat at once (a clock as its status); the worker sends it after, and its copy replaces this one. */
function sendText(box, chat, text, mentions) {
  const q = S.replyTo
  const m = {
    id: newMsgId(),
    local: true,
    fromMe: true,
    from: null,
    pushName: null,
    t: Math.floor(Date.now() / 1000),
    kind: 'text',
    text,
    thumb: null,
    media: null,
    quoted: q ? { id: q.id, from: q.from, text: q.text || q.media?.name || '', kind: q.kind } : null,
    reactions: [],
    status: 'pending',
    edited: false,
    forwarded: false,
    viewOnce: false,
    mentions,
    transcript: null,
    location: null,
    poll: null
  }
  chat.messages = merge(chat.messages, [m])
  const row = chatRow(chat.id)
  if (row) {
    row.last = { fromMe: true, from: null, text, kind: 'text' }
    row.t = Math.max(row.t, m.t)
  }
  useEmoji(countEmoji(text))
  box.value = ''
  S.typed = false
  autoGrow(box)
  saveDraft(chat, '')
  S.replyTo = null
  S.picked = []
  S.scroll = 'bottom'
  S.error = null
  chat.unreadFrom = 0
  render()
  box.focus({ preventScroll: true })
  queueSend({ acct: S.nav.acct, chat }, m)
}

function queueSend(to, m) {
  const key = `${to.acct}/${to.chat.id}`
  inFlight.add(m.id)
  const run = (outbox.get(key) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => deliver(to, m))
    .finally(() => inFlight.delete(m.id))
  outbox.set(key, run)
  void run.finally(() => outbox.get(key) === run && outbox.delete(key)).catch(() => undefined)
}

async function deliver(to, m) {
  const { acct } = to
  const id = to.chat.id
  // Left and opened again while it went: the open chat is a new object.
  const here = () => (S.chat?.acct === acct && S.chat?.id === id ? S.chat : to.chat)
  let chat
  try {
    const sent = await request('message.send', { acct, chat: id, id: m.id, text: m.text, ...(m.quoted ? { replyTo: m.quoted.id } : {}), ...(m.mentions.length ? { mentions: m.mentions } : {}) }, LONG)
    chat = here()
    // A copy the cache showed is no longer one to drop when the chat's first answer comes.
    chat.cachedIds?.delete(m.id)
    // The worker's copy (same id) replaces the local one, unless its event came first.
    if (!chat.messages.some((x) => x.id === m.id && !x.local)) chat.messages = merge(chat.messages, [sent])
  } catch (e) {
    chat = here()
    const shown = chat.messages.find((x) => x.id === m.id)
    // Its event can come before the answer fails (a time-out): then WhatsApp has it.
    if (shown && !shown.local) return
    chat.messages = merge(chat.messages, [{ ...(shown ?? m), status: 'error', why: e.message }])
    if (S.chat !== chat || S.nav.screen !== 'chat' || document.visibilityState !== 'visible') toast(`Not sent to ${chatRow(id)?.name ?? 'a chat'}: ${e.message}`)
  }
  keepChat(chat)
  renderSoon()
}

function retrySend(m) {
  const chat = S.chat
  chat.messages = merge(chat.messages, [{ ...m, status: 'pending', why: null }])
  render()
  root.querySelector('[data-k="composer"]')?.focus({ preventScroll: true })
  queueSend({ acct: S.nav.acct, chat }, m)
}

function dropLocal(m) {
  S.chat.messages = S.chat.messages.filter((x) => x.id !== m.id)
  keepChat(S.chat)
  render()
}

// ---------- voice messages ----------

let recTimer = null

async function startVoice() {
  if (S.rec) return
  const chat = S.chat
  S.rec = { recId: null, started: Date.now(), levels: [], error: null, sending: false, chat: chat.id }
  render()
  try {
    const { recId } = await request('voice.start', { acct: S.nav.acct, chat: chat.id })
    if (!S.rec || S.chat !== chat) return void request('voice.stop', { recId, send: false }).catch(() => undefined)
    S.rec.recId = recId
    S.rec.started = Date.now()
    clearInterval(recTimer)
    recTimer = setInterval(paintRec, 250)
    render()
  } catch (e) {
    S.rec = null
    fail(e)
  }
}

/** Ends the recording: sends it, or throws it away. */
async function stopVoice(send) {
  const r = S.rec
  if (!r || r.sending) return
  clearInterval(recTimer)
  if (!r.recId) {
    // Still starting: the start answer sees S.rec gone and stops it.
    S.rec = null
    return render()
  }
  if (!send) {
    S.rec = null
    render()
    root.querySelector('[data-k="composer"]')?.focus({ preventScroll: true })
    await request('voice.stop', { recId: r.recId, send: false }).catch(() => undefined)
    return
  }
  r.sending = true
  r.stoppedAt ??= Date.now()
  render()
  const chat = S.chat
  const replyTo = S.replyTo?.id
  try {
    const { msg } = await request('voice.stop', { recId: r.recId, send: true, ...(replyTo ? { replyTo } : {}) }, LONG)
    if (msg && S.chat === chat) {
      chat.messages = merge(chat.messages, [msg])
      S.replyTo = null
      S.scroll = 'bottom'
    }
    S.rec = null
  } catch (e) {
    S.error = e.message
    // A recording that did not go out is kept by the worker: Send tries again, the bin drops it.
    if (e.message.includes('Press Send to try again.')) {
      r.sending = false
      r.failed = true
      return render()
    }
    S.rec = null
  }
  render()
  root.querySelector('[data-k="composer"]')?.focus({ preventScroll: true })
}

function recSeconds() {
  if (!S.rec) return 0
  return ((S.rec.stoppedAt ?? Date.now()) - S.rec.started) / 1000
}

/** Updates the timer and the live bars in place (no full redraw four times a second). */
function paintRec() {
  const el = root.querySelector('.rec-bar')
  if (!el || !S.rec) return
  el.querySelector('.rec-time').textContent = duration(recSeconds())
  const bars = el.querySelectorAll('.rec-wave .bar')
  const lv = S.rec.levels
  bars.forEach((b, i) => {
    const v = lv[lv.length - bars.length + i] ?? 0
    b.style.height = `${Math.round(12 + v * 88)}%`
  })
}

function recordBar() {
  const r = S.rec
  return h(
    'div',
    { class: 'rec-bar', role: 'group', 'aria-label': 'Voice message recording' },
    iconButton('trash', 'Delete recording', () => void stopVoice(false), { key: 'rec-cancel', disabled: r.sending }),
    h('span', { class: `rec-dot${r.recId && !r.sending && !r.failed ? ' on' : ''}`, 'aria-hidden': 'true' }),
    h('span', { class: 'rec-time', role: 'timer' }, duration(recSeconds())),
    h('div', { class: 'rec-wave', 'aria-hidden': 'true' }, Array.from({ length: 32 }, () => h('span', { class: 'bar on', style: 'height:12%' }))),
    r.sending ? h('span', { class: 'muted small' }, 'Sending…') : r.failed ? h('span', { class: 'error-text small' }, 'Not sent') : !r.recId ? h('span', { class: 'muted small' }, 'Starting the microphone…') : null,
    iconButton('send', 'Send voice message', () => void stopVoice(true), { cls: 'send', key: 'rec-send', disabled: !r.recId || r.sending })
  )
}

// ---------- search ----------

function openSearch() {
  S.search = { query: S.search?.query ?? '', hits: S.search?.hits ?? null, names: {}, loading: false, from: { ...S.nav } }
  go({ screen: 'search' })
  const f = root.querySelector('[data-k="search-q"]')
  f?.focus()
  f?.select()
}

function closeSearch() {
  const from = S.search?.from
  if (from?.screen === 'chat' && from.chat) {
    S.nav = { ...S.nav, screen: 'chat', chat: from.chat }
    render()
    // A load that ended while the search was open did not read the chat: read it now.
    if (S.chat?.id === from.chat && S.chat.synced) markRead()
  } else go({ screen: 'home', chat: null })
}

let searchSeq = 0
let searchAbort = null
async function runSearch() {
  const s = S.search
  if (!s) return
  const q = s.query.trim()
  if (q.length < 2) return
  const seq = ++searchSeq
  // One search at a time: the one before stops in the worker.
  searchAbort?.abort()
  searchAbort = new AbortController()
  s.loading = true
  render()
  try {
    const r = await request('search.run', { acct: S.nav.acct, query: q }, { ...LONG, signal: searchAbort.signal })
    if (seq !== searchSeq) return
    s.hits = r.hits
    S.names = { ...S.names, ...r.names }
  } catch (e) {
    if (seq === searchSeq) fail(e)
  } finally {
    if (seq === searchSeq) s.loading = false
    render()
  }
}

function searchScreen() {
  const s = S.search
  const head = h(
    'div',
    { class: 'head' },
    iconButton('back', 'Back', closeSearch),
    h('input', {
      class: 'field search-q',
      type: 'search',
      key: 'search-q',
      keep: true,
      value: s.query,
      placeholder: 'Search messages in this account',
      'aria-label': 'Search messages',
      oninput: (e) => {
        s.query = e.target.value
        render()
        clearTimeout(s.timer)
        s.timer = setTimeout(runSearch, 400)
      },
      onkeydown: (e) => {
        if (e.key === 'Enter') runSearch()
        if (e.key === 'Escape') closeSearch()
        if (e.key === 'ArrowDown') root.querySelector('.hit')?.focus(), e.preventDefault()
      }
    })
  )
  // Chats by name or number come first, from the list already here.
  const q = s.query.trim()
  const chatHits = q ? filterChats(S.chats ?? [], q, 'all').slice(0, 6) : []
  const chatsPart = chatHits.length
    ? [h('div', { class: 'section-title pad' }, 'Chats'), chatHits.map((c) => h('button', { class: 'hit', onclick: () => openChat(c.id) }, avatar(c.id, c.name, 'sm'), h('span', { class: 'hit-text' }, h('span', { class: 'hit-who' }, c.name), h('span', { class: 'hit-body' }, c.last?.text ?? ''))))]
    : null
  let body
  if (s.loading && !s.hits) body = [chatsPart, h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' })]
  else if (!s.hits) body = chatsPart ?? h('p', { class: 'empty' }, `${MOD}+F searches chats by name, and the messages kept here: text, captions, file names and transcripts.`)
  else if (!s.hits.length) body = [chatsPart, h('p', { class: 'empty' }, 'No messages match.')]
  else
    body = [
      chatsPart,
      h('div', { class: 'section-title pad' }, 'Messages'),
      h('div', { class: 'muted small hit-count', role: 'status' }, `${s.hits.length}${s.hits.length >= 100 ? '+' : ''} messages`),
      s.hits.map((hit) =>
        h(
          'button',
          { class: 'hit', onclick: () => openChat(hit.chat, hit.msg.id) },
          avatar(hit.chat, N(hit.chat), 'sm'),
          h(
            'span',
            { class: 'hit-text' },
            h('span', { class: 'hit-meta' }, h('span', { class: 'hit-who' }, N(hit.chat)), h('span', { class: 'chat-time' }, listTime(hit.msg.t))),
            h('span', { class: 'hit-body' }, `${hit.msg.fromMe ? 'You' : isGroup(hit.chat) ? N(hit.msg.from) : ''}${hit.msg.fromMe || isGroup(hit.chat) ? ': ' : ''}${namedLine(hit.msg.text || hit.msg.media?.name || hit.msg.transcript || '', hit.msg.mentions, S.names).slice(0, 300)}`)
          )
        )
      )
    ]
  return page(head, body)
}

// ---------- page and render ----------

function page(head, body, foot) {
  return h('div', { class: 'page' }, h('div', { class: 'head-wrap' }, head), h('div', { class: 'body', key: 'body', onscroll: onScroll }, body), foot ?? null)
}

function onScroll(e) {
  const el = e.target
  lastScrollAt = Date.now()
  if (S.nav.screen === 'chat' && S.chat) S.chat.stick = el.scrollHeight - el.scrollTop - el.clientHeight < 40
  // Older messages are asked for a screen and a half before the top: scrolling up does not stop there.
  if (S.nav.screen === 'chat' && el.scrollTop < Math.max(600, el.clientHeight * 1.5) && S.chat?.more && !S.chat.older && S.chat.synced && !S.chat.askedPhone) void loadOlder()
}

/**
 * A redraw for news from the worker (a picture loaded, a message, a chat list, avatars): coalesced,
 * and held while the chat is being scrolled, so a scroll is never cut by rebuilding what it moves.
 * A redraw the person asks for (a click, typing) still runs at once with render().
 */
const SCROLL_QUIET_MS = 180
let lastScrollAt = 0
let soonTimer = null
function renderSoon() {
  if (soonTimer) return
  const wait = () => {
    const quiet = Date.now() - lastScrollAt
    if (quiet < SCROLL_QUIET_MS) {
      soonTimer = setTimeout(wait, SCROLL_QUIET_MS - quiet)
      return
    }
    soonTimer = null
    render()
  }
  soonTimer = setTimeout(wait, 16)
}

/** The first message row seen at the top of the chat, and how far below the top it is. */
function topAnchor(body) {
  const top = body.getBoundingClientRect().top
  for (const el of body.querySelectorAll('.messages > [data-k^="m-"]')) {
    const r = el.getBoundingClientRect()
    if (r.bottom > top) return { k: el.dataset.k, delta: r.top - top }
  }
  return null
}

function confirmBox() {
  const c = S.confirm
  if (!c) return null
  const close = () => ((S.confirm = null), render())
  return h(
    'div',
    { class: 'lightbox dim', role: 'dialog', 'aria-label': c.label, onclick: close },
    h(
      'div',
      { class: 'confirm', onclick: (e) => e.stopPropagation() },
      h('p', {}, c.text),
      h(
        'div',
        { class: 'confirm-actions' },
        h('button', { class: 'secondary', key: 'confirm-no', onclick: close }, 'Cancel'),
        h(
          'button',
          {
            class: 'danger',
            onclick: async () => {
              S.confirm = null
              render()
              try {
                await c.action()
              } catch (e) {
                fail(e)
              }
            }
          },
          c.label
        )
      )
    )
  )
}

function screen() {
  if (S.accounts === null || !started || (S.restoring && S.accounts.length)) return page(null, [h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' })])
  if (S.nav.screen === 'link' || !S.accounts.length) return linkScreen()
  if (S.nav.screen === 'search' && S.search) return searchScreen()
  if (S.nav.screen === 'chat' && S.chat && S.chat.id === S.nav.chat) return chatScreen()
  return homeScreen()
}

function autoGrow(el) {
  el.style.height = 'auto'
  el.style.height = Math.min(el.scrollHeight, 160) + 'px'
  // A taller message box makes the chat shorter: its last message stays in view.
  const body = root.querySelector('[data-k="body"]')
  if (body && S.nav.screen === 'chat' && S.chat?.stick) body.scrollTop = body.scrollHeight
}

let lastScreen = null
/** Draws more chat rows when the home list nears its end; asks for files near the screen. */
let rowsObserver = null
let mediaObserver = null
const stickObserver =
  typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
        const body = root.querySelector('[data-k="body"]')
        if (body && S.nav.screen === 'chat' && S.chat?.stick) body.scrollTop = body.scrollHeight
      })
    : null
function render() {
  // Everything is drawn now: a redraw still waiting is not needed.
  clearTimeout(soonTimer)
  soonTimer = null
  keepReply()
  const active = document.activeElement
  const key = active?.dataset?.k
  const sel = key && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null
  const oldBody = root.querySelector('[data-k="body"]')
  const scroll = oldBody?.scrollTop ?? 0
  const fromBottom = oldBody ? oldBody.scrollHeight - oldBody.scrollTop - oldBody.clientHeight : 0
  const where = JSON.stringify({ s: S.nav.screen, a: S.nav.acct, c: S.nav.chat, g: !!S.group })
  const same = where === lastScreen
  // Where the reader is in the chat, by the message at the top (not by a number of pixels: rows
  // above may change height, older ones may come in).
  const anchor = same && oldBody && S.nav.screen === 'chat' && !S.chat?.stick ? topAnchor(oldBody) : null
  const kept = new Map()
  if (same) for (const el of root.querySelectorAll('[data-keep]')) kept.set(el.dataset.k, el)
  autoMedia.clear()
  const next = screen()
  const modals = [forwardBox(), lightbox(), confirmBox()].filter(Boolean)
  const layers = [next, ...modals, toastBox()].filter(Boolean)
  for (const fresh of layers.flatMap((l) => [...l.querySelectorAll('[data-keep]')])) {
    const old = kept.get(fresh.dataset.k)
    if (!old || old.tagName !== fresh.tagName) continue
    // The message box's text lives in the box itself (and the drafts), not in S: left as it is.
    if ('value' in old && old.tagName !== 'AUDIO' && old.tagName !== 'VIDEO' && old.dataset.k !== 'composer' && old !== active && old.value !== fresh.value) old.value = fresh.value
    fresh.replaceWith(old)
  }
  // The same screen keeps its scrolled element, and the element never leaves the document: taken out
  // even for a moment, its scroll goes back to 0 and a scroll in progress (the trackpad's glide)
  // stops. The new rows go inside it; around it, its page gets the new head and foot, and the other
  // layers (windows, the toast) change beside the page.
  const freshBody = next.querySelector('[data-k="body"]')
  const oldPage = oldBody?.parentNode
  let pageEl = next
  if (same && oldBody && freshBody && freshBody.parentNode === next && oldPage?.parentNode === root) {
    oldBody.replaceChildren(...freshBody.childNodes)
    const kids = [...next.childNodes].map((c) => (c === freshBody ? oldBody : c))
    for (const c of [...oldPage.childNodes]) if (c !== oldBody && !kids.includes(c)) c.remove()
    const at = kids.indexOf(oldBody)
    for (const c of kids.slice(0, at)) oldPage.insertBefore(c, oldBody)
    let after = oldBody
    for (const c of kids.slice(at + 1)) {
      oldPage.insertBefore(c, after.nextSibling)
      after = c
    }
    oldPage.className = next.className
    for (const c of [...root.childNodes]) if (c !== oldPage) c.remove()
    if (root.firstChild !== oldPage) root.prepend(oldPage)
    for (const l of layers.slice(1)) root.append(l)
    pageEl = oldPage
  } else root.replaceChildren(...layers)
  pageEl.inert = modals.length > 0
  for (const el of root.querySelectorAll('textarea.composer')) autoGrow(el)
  const body = root.querySelector('[data-k="body"]')
  if (body) {
    const chat = S.nav.screen === 'chat'
    const target = S.scroll?.to ? body.querySelector(`[data-k="m-${CSS.escape(S.scroll.to)}"]`) : null
    if (target) {
      target.scrollIntoView({ block: 'center' })
      S.scroll = null
    } else if (S.scroll?.to) {
      // Not in what the cache showed: wait for the worker's copy.
      if (S.chat?.synced) S.scroll = null
      if (same) body.scrollTop = scroll
    } else if (anchor && (S.scroll === 'older' || !S.scroll)) {
      // Back to the same message at the same height; untouched when it did not move (a scroll in
      // progress goes on).
      const el = body.querySelector(`[data-k="${CSS.escape(anchor.k)}"]`)
      if (el) {
        const moved = el.getBoundingClientRect().top - body.getBoundingClientRect().top - anchor.delta
        if (Math.abs(moved) > 1) body.scrollTop += moved
      } else if (S.scroll === 'older') body.scrollTop = body.scrollHeight - body.clientHeight - fromBottom
      // The row at the top went away (replaced, deleted): the place by its pixels, as before.
      else if (Math.abs(body.scrollTop - scroll) > 1) body.scrollTop = scroll
      if (S.scroll === 'older') S.scroll = null
    } else if (S.scroll === 'older' && same) {
      body.scrollTop = body.scrollHeight - body.clientHeight - fromBottom
      S.scroll = null
    } else if (chat && (S.scroll === 'bottom' || !same || S.chat?.stick)) {
      // Asked for the bottom (open, send): stuck there again.
      if (S.scroll === 'bottom' && S.chat) S.chat.stick = true
      body.scrollTop = body.scrollHeight
      if (S.scroll === 'bottom' && S.chat?.loaded) S.scroll = null
    } else if (same && Math.abs(body.scrollTop - scroll) > 1) body.scrollTop = scroll
  }
  lastScreen = where
  // The list grows after a draw (a picture or a thumbnail loads): stay at the bottom if stuck there.
  stickObserver?.disconnect()
  const list = S.nav.screen === 'chat' ? root.querySelector('.messages') : null
  if (list) stickObserver?.observe(list)
  watchNear(body)
  if (key) {
    const again = root.querySelector(`[data-k="${CSS.escape(key)}"]`)
    if (again && again !== document.activeElement) {
      again.focus({ preventScroll: true })
      if (sel && 'setSelectionRange' in again) {
        try {
          again.setSelectionRange(sel[0], sel[1])
        } catch {}
      }
    }
  }
}

/** Watches, inside the scrolled body, the end of the chat list and the files that download by themselves. */
function watchNear(body) {
  rowsObserver?.disconnect()
  mediaObserver?.disconnect()
  rowsObserver = mediaObserver = null
  if (!body || typeof IntersectionObserver !== 'function') return
  const more = body.querySelector('[data-k="more-rows"]')
  if (more) {
    rowsObserver = new IntersectionObserver(
      (entries, obs) => {
        if (!entries.some((e) => e.isIntersecting)) return
        obs.disconnect()
        S.rows += ROWS_STEP
        render()
      },
      { root: body, rootMargin: '800px 0px' }
    )
    rowsObserver.observe(more)
  }
  if (autoMedia.size) {
    const wanted = new Map(autoMedia)
    // One to two screens ahead: scrolled into view, the picture is (nearly) there.
    mediaObserver = new IntersectionObserver(
      (entries, obs) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue
          obs.unobserve(e.target)
          const k = e.target.dataset.auto
          const m = wanted.get(k)
          // Still the chat it was drawn for.
          if (m && S.chat && k === mediaKey(m.id)) void fetchMedia(m, { queued: true })
        }
      },
      { root: body, rootMargin: '1500px 0px' }
    )
    for (const el of body.querySelectorAll('[data-auto]')) mediaObserver.observe(el)
  }
}

// ---------- tooltip (Orca's frame shows no title tooltips) ----------

const tooltip = h('div', { class: 'tooltip', role: 'tooltip', 'aria-hidden': 'true' })
document.body.append(tooltip)
function showTip(el) {
  if (!el?.dataset?.tip) return tooltip.classList.remove('on')
  tooltip.textContent = el.dataset.tip
  tooltip.classList.add('on')
  const r = el.getBoundingClientRect()
  const t = tooltip.getBoundingClientRect()
  tooltip.style.left = `${Math.max(4, Math.min(window.innerWidth - t.width - 4, r.left + r.width / 2 - t.width / 2))}px`
  tooltip.style.top = `${r.top - t.height - 6 < 4 ? r.bottom + 6 : r.top - t.height - 6}px`
}
document.addEventListener('pointerover', (e) => showTip(e.target.closest?.('[data-tip]')))
document.addEventListener('focusin', (e) => showTip(e.target.closest?.('[data-tip]:focus-visible')))
document.addEventListener('pointerdown', () => tooltip.classList.remove('on'))

// ---------- keyboard, focus, clicks ----------

/**
 * The panel's text size: a bit bigger than Orca's sidebar text by default (115%), and Cmd/Ctrl +
 * "+", "-" and "0" change it (kept in this browser's storage).
 */
const ZOOM_KEY = 'whatsapp.zoom'
const ZOOM_DEFAULT = 1.15
const ZOOMS = [0.9, 1, 1.1, 1.15, 1.25, 1.35, 1.5]
let zoom = ZOOM_DEFAULT
try {
  const kept = Number(localStorage.getItem(ZOOM_KEY))
  if (ZOOMS.includes(kept)) zoom = kept
} catch {}
// Text sizes only (style.css multiplies them by --text): the layout's pixels and the scroll
// positions stay as they are (a CSS zoom of the whole page would change their units).
const applyZoom = () => document.documentElement.style.setProperty('--text', String(zoom))
applyZoom()
function setZoom(next) {
  zoom = next
  applyZoom()
  try {
    localStorage.setItem(ZOOM_KEY, String(zoom))
  } catch {}
}

document.addEventListener('keydown', (e) => {
  const mac = /Mac|iPhone|iPad/.test(navigator.platform)
  const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
  if (mod && !e.altKey && (e.key === '=' || e.key === '+' || e.key === '-' || e.key === '0')) {
    e.preventDefault()
    const i = ZOOMS.indexOf(zoom)
    setZoom(e.key === '0' ? ZOOM_DEFAULT : e.key === '-' ? ZOOMS[Math.max(0, i - 1)] : ZOOMS[Math.min(ZOOMS.length - 1, i + 1)])
    return
  }
  if (mod && !e.altKey && !e.shiftKey && (e.key === 'f' || e.key === 'F' || e.code === 'KeyF') && S.accounts?.length) {
    e.preventDefault()
    openSearch()
    return
  }
  if (S.nav.screen === 'search' && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && e.target.classList?.contains('hit')) {
    e.preventDefault()
    const hits = [...root.querySelectorAll('.hit')]
    const i = hits.indexOf(e.target)
    if (e.key === 'ArrowDown') hits[i + 1]?.focus()
    else (hits[i - 1] ?? root.querySelector('[data-k="search-q"]'))?.focus()
    return
  }
  // While recording: Enter sends the voice message (the text box is hidden then).
  if (e.key === 'Enter' && !e.shiftKey && S.rec?.recId && !S.rec.sending && !S.confirm && !S.forward && !S.lightbox && !e.target.closest?.('input, textarea, button, [contenteditable="true"]')) {
    e.preventDefault()
    return void stopVoice(true)
  }
  if (e.key === 'Escape') {
    if (S.rec && !S.rec.sending) return void stopVoice(false)
    if (S.lightbox) return (S.lightbox = null), render()
    if (S.forward) return (S.forward = null), render()
    if (S.confirm) return (S.confirm = null), render()
    if (S.emojiFor) return (S.emojiFor = null), render()
    if (S.copyFor) return closeCopySpans()
    if (S.nav.screen === 'search' && e.target.dataset?.k !== 'search-q') return closeSearch()
  }
})

// The panel takes the keyboard when the pointer rests on it, so Cmd+F works without a click. Never
// into a text field: keys typed in Orca's terminal must not land in the message box.
let hoverTimer = null
document.documentElement.addEventListener('pointerenter', () => {
  clearTimeout(hoverTimer)
  hoverTimer = setTimeout(() => {
    if (document.hasFocus()) return
    window.focus()
    const a = document.activeElement
    if (a && a !== root && (a.isContentEditable || a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT')) a.blur()
    if (document.activeElement === document.body || document.activeElement === null) root.focus({ preventScroll: true })
  }, 300)
})
document.documentElement.addEventListener('pointerleave', () => clearTimeout(hoverTimer))

document.addEventListener('click', () => {
  if (S.menu || S.emojiFor || S.copyFor) {
    S.menu = false
    S.copyFor = null
    S.emojiFor = null
    S.renaming = null
    render()
  }
})

// Drag a screenshot or a file anywhere onto a chat: it becomes an attachment, as the paperclip
// does (as in the Slack plugin). One fixed overlay outside the redrawn tree, shown by a class:
// redraws during the drag (new messages, events) replace the nodes under the pointer and would
// break any enter/leave counting.
// Not under a window (picture, Forward, Delete), and not while a message is edited or a voice
// message is recorded: there the paperclip is hidden too.
const inChat = () => S.nav.screen === 'chat' && !S.lightbox && !S.forward && !S.confirm && !S.editing && !S.rec
// A picture dragged from the chat itself also says "Files": it carries its own mark, which goes
// with the drag (a flag could stay set when a redraw removes the dragged node before dragend).
const INSIDE = 'application/x-whatsapp-orca-inside'
document.addEventListener('dragstart', (e) => e.dataTransfer?.setData(INSIDE, '1'))
const hasFiles = (e) => {
  const types = [...(e.dataTransfer?.types ?? [])]
  return types.includes('Files') && !types.includes(INSIDE)
}
const dropZone = h('div', { class: 'drop-zone', 'aria-hidden': 'true' }, icon('clip'), h('span', {}, 'Drop to attach'))
document.body.append(dropZone)
let dragTimer = null
const showDrop = (on) => {
  document.body.classList.toggle('dragging', on)
  clearTimeout(dragTimer)
  // dragover comes every ~50 ms while a file is over the panel; when it stops, so does the overlay.
  if (on) dragTimer = setTimeout(() => showDrop(false), 150)
}
// Capture: the message box and other fields do not take the file first.
document.addEventListener(
  'dragover',
  (e) => {
    if (!hasFiles(e)) return
    // Always: without it the frame would open the dropped file instead.
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = inChat() ? 'copy' : 'none'
    showDrop(inChat())
  },
  true
)
document.addEventListener('dragend', () => showDrop(false))
document.addEventListener(
  'drop',
  (e) => {
    if (!hasFiles(e)) return
    e.preventDefault()
    e.stopPropagation()
    showDrop(false)
    if (!inChat()) return
    const files = [...(e.dataTransfer?.files ?? [])]
    if (files.length) void addFiles(files)
  },
  true
)

/** Tells the worker which chat this panel shows while visible: no notification for it. */
async function sendFocus() {
  const show = document.visibilityState === 'visible' && S.nav.screen === 'chat' && S.nav.chat && S.nav.acct
  await request('chat.focus', show ? { acct: S.nav.acct, chat: S.nav.chat } : null).catch(() => undefined)
}
document.addEventListener('visibilitychange', () => {
  void sendFocus()
  // While hidden this chat's new messages were not sent here: load them (merged, no jump).
  if (document.visibilityState === 'visible' && S.nav.screen === 'chat' && S.chat?.loaded) void loadMessages()
})
// A panel closing says so; the worker also forgets a focus not renewed for 90 s.
window.addEventListener('pagehide', () => {
  void request('chat.focus', null).catch(() => undefined)
  // A closing panel never leaves the microphone on.
  if (S.rec?.recId) void request('voice.stop', { recId: S.rec.recId, send: false }).catch(() => undefined)
})
setInterval(() => {
  void sendFocus()
  // A worker that restarted forgot this panel: pick up what it did not post.
  if (document.visibilityState === 'visible' && S.nav.screen === 'chat' && S.chat?.loaded) void loadMessages()
}, 60_000)

// ---------- events from the worker ----------

orca.plugin.on('accounts.changed', ({ accounts }) => {
  const was = S.accounts?.length ?? 0
  setAccounts(accounts)
  if (!was && accounts.length && S.nav.screen === 'link') go({ screen: 'home' })
})

orca.plugin.on('link.update', (u) => {
  const L = S.link
  if (!L || (L.linkId && L.linkId !== u.linkId)) return
  L.linkId = u.linkId
  L.status = u.status
  if (u.qr) L.qr = u.qr
  if (u.code) L.code = u.code
  L.error = u.error ?? null
  if (u.status === 'linked' && u.accountId) {
    S.link = null
    S.chats = null
    S.nav = { screen: 'home', acct: u.accountId, chat: null }
    saveNav()
    void loadAccounts()
    void loadChats()
  }
  render()
})

orca.plugin.on('chats.changed', ({ acct }) => {
  if (acct === S.nav.acct) chatsLater()
})

function onMessages(acct, chat, messages, fresh) {
  if (acct !== S.nav.acct || S.chat?.id !== chat) return
  const before = S.chat.messages.length
  // The phone's history comes as changed messages, never as new ones.
  const had = !fresh && S.chat.fetching ? new Set(S.chat.messages.map((m) => m.id)) : null
  S.chat.messages = merge(S.chat.messages, messages)
  // Come after the open: the chat's first answer keeps them.
  for (const m of messages) S.chat.cachedIds?.delete(m.id)
  if (had) fetchedSome(S.chat, [...new Set(messages.map((m) => m.id))].filter((id) => !had.has(id)))
  if (fresh && S.chat.messages.length > before && document.visibilityState === 'visible' && S.nav.screen === 'chat') markRead()
  renderSoon()
}
orca.plugin.on('messages.new', ({ acct, chat, messages }) => onMessages(acct, chat, messages, true))
orca.plugin.on('messages.changed', ({ acct, chat, messages }) => onMessages(acct, chat, messages, false))

orca.plugin.on('stt.progress', ({ acct, id, stage, percent }) => {
  for (const [k, v] of S.stt) {
    if (k.startsWith(`${acct}/`) && v.id === id && v.busy) {
      v.stage = stage
      v.percent = percent
    }
  }
  renderSoon()
})
orca.plugin.on('voice.level', ({ recId, level }) => {
  if (S.rec?.recId !== recId) return
  S.rec.levels.push(level)
  if (S.rec.levels.length > 64) S.rec.levels.shift()
  paintRec()
})
orca.plugin.on('voice.ended', ({ recId, error }) => {
  if (S.rec?.recId !== recId) return
  if (error) {
    clearInterval(recTimer)
    S.rec = null
    S.error = /permission|microphone/i.test(error) ? `${error}. Allow Orca in System Settings → Privacy & Security → Microphone.` : `Recording stopped: ${error}`
    render()
  } else void stopVoice(true)
})
orca.plugin.on('stt.done', ({ acct, chat, id, text, error }) => finishStt(acct, chat, id, text, error))

// ---------- notification clicks ----------

/** A target that came before the accounts were known; opened once they are. */
let waitingTarget = null
/** The last target opened: the same click can come as an event and again as "pending". */
let openedTarget = { key: '', at: 0 }

/** Text, files or an edit in the open chat's box: a notification leaves the panel alone. */
function writing() {
  return S.nav.screen === 'chat' && (!!draftText().trim() || S.attach.length > 0 || !!S.editing)
}

/** Opens the chat of a notification ({ acct, chat, id }) at its message, as a search result does. */
function openTarget(target) {
  if (!target || typeof target.chat !== 'string') return false
  if (!S.accounts) {
    waitingTarget = target
    return true
  }
  // A recording or a message being written is never thrown away by a notification.
  if (S.rec || writing()) return false
  // An account unlinked meanwhile: its chat does not open in another account.
  if (typeof target.acct === 'string' && !S.accounts.some((a) => a.id === target.acct)) return false
  const acct = typeof target.acct === 'string' ? target.acct : S.nav.acct
  if (!acct) return false
  const id = typeof target.id === 'string' ? target.id : undefined
  const key = `${acct}/${target.chat}/${id ?? ''}`
  const here = S.nav.screen === 'chat' && S.nav.acct === acct && S.nav.chat === target.chat
  if (here && key === openedTarget.key && Date.now() - openedTarget.at < 60_000) return true
  openedTarget = { key, at: Date.now() }
  // A search waiting for its pause would run on a closed search: stopped with it.
  clearTimeout(S.search?.timer)
  S.search = null
  S.lightbox = null
  S.forward = null
  S.newChat = null
  S.confirm = null
  S.group = null
  if (acct !== S.nav.acct) {
    S.chats = null
    go({ acct, screen: 'home', chat: null })
    void loadChats()
  }
  openChat(target.chat, id)
  return true
}

/** A notification shown by Orca leaves its chat in the worker for a minute: open it here. */
async function openPending() {
  // Busy (recording, forwarding, confirming): the target stays in the worker for the next time.
  if (S.rec || S.forward || S.confirm || writing()) return false
  const r = await request('notify.pending').catch(() => null)
  return openTarget(r?.target ?? null)
}

orca.plugin.on('notify.open', ({ target }) => {
  openTarget(target)
  // The click is handled (or left alone): clear the waiting copy, so the next time the panel
  // becomes visible it does not open the chat again.
  void request('notify.pending').catch(() => undefined)
})
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void openPending()
})

// ---------- start ----------

// The first screen waits for the kept parts (where the panel was, drafts): a skeleton meanwhile.
render()
// Started from a function, as in the other panels: no top-level await in the module.
async function start() {
  // Kept parts that come in late (slow or failing storage): the drafts join S.drafts at that
  // moment, the open chat's empty box gets its own, and the whole list is written at once.
  onKeptLate(() => {
    mergeDrafts()
    if (S.chat) fillBox(draftKey(S.chat))
    keepDrafts()
    // As on a normal start: the kept reply is known (keepReply clears or keeps it), gone accounts dropped.
    const r = kept('reply')
    if (r && !replyKept) replyKept = `${r.acct}/${r.chat}/${r.id}`
    if (accountsKnown) dropGoneAccounts(S.accounts)
    render()
  })
  await loadKept()
  // An account linked meanwhile (an event) wins over the kept place.
  if (!S.nav.acct) S.nav = loadNav()
  started = true
  // Drafts typed meanwhile stay; the kept ones join them (now, or when a late read comes in).
  mergeDrafts()
  speed = SPEEDS.includes(kept('speed')) ? kept('speed') : 1
  const reply = kept('reply')
  if (reply) replyKept = `${reply.acct}/${reply.chat}/${reply.id}`
  if (S.nav.screen === 'chat' && reply?.acct === S.nav.acct && reply.chat === S.nav.chat && typeof reply.id === 'string') replyWanted = reply
  /** The chat to reopen: the skeleton stays until it does, not the list for a moment. */
  S.restoring = S.nav.screen === 'chat'
  void loadEmojiUsage().then(() => render())
  try {
    // Emoji counts changed in another panel.
    orca.storage?.onDidChange?.(({ key }) => key === EMOJI_KEY && void loadEmojiUsage().then(() => render()))
  } catch {}
  void loadAccounts().then(async () => {
    void seedEmojiUsage()
    const waiting = waitingTarget
    waitingTarget = null
    try {
      if (waiting && openTarget(waiting)) return
      if (await openPending()) return
      // Already open (a notification before start): left as it is, with its highlight.
      if (S.nav.screen === 'chat' && S.chat?.acct === S.nav.acct && S.chat.id === S.nav.chat) return
      if (S.nav.screen === 'chat' && S.nav.chat && S.accounts?.some((a) => a.id === S.nav.acct)) return openChat(S.nav.chat, undefined, true)
      replyWanted = null
    } finally {
      S.restoring = false
      render()
    }
  })
}
void start()

// Hold a vowel for its Italian accent (à è ì ò ù, then é), in every text box.
installAccents()
