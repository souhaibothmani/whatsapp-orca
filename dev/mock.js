// Stand-in for Orca's frame shell and the plugin worker, for dev/check.mjs only (never shipped:
// the manifest's panel entry is panel/index.html). All names and numbers are invented.
// `#link` starts with no account.
const root = document.documentElement
for (const [k, v] of Object.entries({
  '--orca-background': '#1a1d21', '--orca-foreground': '#e8e8e8', '--orca-muted': '#222529',
  '--orca-muted-foreground': '#9a9b9d', '--orca-border': '#35373b', '--orca-accent': '#27292d',
  '--orca-primary': '#1d9bd1', '--orca-primary-foreground': '#ffffff', '--orca-popover': '#222529',
  '--orca-destructive': '#e5484d', '--orca-radius': '8px',
  '--orca-font-sans': 'Inter, -apple-system, system-ui, sans-serif'
})) root.style.setProperty(k, v)

const now = Math.floor(Date.now() / 1000)
const ME = '15550000001@s.whatsapp.net'
const ROBIN = '15550000002@s.whatsapp.net'
const SOFIA = '15550000003@s.whatsapp.net'
const PAT = '15550000004@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'
const names = { [ME]: 'You', [ROBIN]: 'Robin Vale', [SOFIA]: 'Sofia', [PAT]: '+15550000004 ~ Pat', [GROUP]: 'Acme team' }
// A 2x2 grey JPEG, as a stand-in thumbnail.
const THUMB = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR4nGNkYGD4z8DAwMDEwMDAAAAJBAEB2Cb5SwAAAABJRU5ErkJggg=='
const msg = (id, from, minsAgo, text, x = {}) => ({
  id, fromMe: from === ME, from, pushName: null, t: now - minsAgo * 60, kind: 'text', text, thumb: null, media: null, quoted: null,
  reactions: [], status: from === ME ? 'read' : null, edited: false, forwarded: false, mentions: [], transcript: null, location: null, poll: null, ...x
})
// ?long: 300 messages in Robin's chat, some with several lines (rows of different heights).
const LONG = /[?&]long\b/.test(location.search)
  ? Array.from({ length: 300 }, (_, i) => msg(`L${i}`, i % 3 ? ROBIN : ME, (300 - i) * 7, `Message ${i}${i % 5 ? '' : '\nwith a second line\nand a third'}`))
  : null
const history = {
  [GROUP]: [
    msg('s1', ROBIN, 60 * 30, '@15550000002 created the group "Acme team"', { kind: 'system', status: null, mentions: [ROBIN] }),
    msg('g1', ROBIN, 90, 'Morning! The *deploy* of `web` failed again, see https://logs.example.com/x', { reactions: [{ emoji: '👍', count: 2, mine: true, from: [ME, SOFIA] }] }),
    msg('g2', SOFIA, 88, 'On it @15550000001', { mentions: [ME] }),
    msg('g3', ME, 80, 'I think it is the cert again.\n> The certificate chain is incomplete', { quoted: { id: 'g1', from: ROBIN, text: 'Morning! The deploy of web failed again', kind: 'text' } }),
    msg('g4', SOFIA, 60, 'Screenshot of the error', { kind: 'image', thumb: THUMB, media: { mime: 'image/png', size: 70, name: null, seconds: null, width: 400, height: 240 } }),
    msg('g5', ROBIN, 50, '', { kind: 'voice', media: { mime: 'audio/ogg; codecs=opus', size: 6000, name: null, seconds: 7, width: null, height: null, waveform: btoa(String.fromCharCode(...Array.from({ length: 64 }, (_, i) => 10 + ((i * 37) % 90)))) } }),
    msg('g6', PAT, 45, 'Plan attached', { kind: 'document', media: { mime: 'text/plain', size: 23, name: 'plan.txt', seconds: null, width: null, height: null } }),
    msg('g7', ROBIN, 40, 'Lunch?', { kind: 'poll', poll: { name: 'Lunch?', options: ['Pizza', 'Sushi'] } }),
    msg('g8', SOFIA, 30, '', { kind: 'deleted' }),
    msg('g9', ME, 5, 'Fixed, redeploying now.', { status: 'delivered' })
  ],
  [ROBIN]: [
    msg('r1', ROBIN, 300, 'Are you free tomorrow?'),
    msg('r2', ME, 200, 'Yes, after 10.'),
    // A video, then a round video message (WhatsApp's video note).
    msg('r3', ROBIN, 150, '', { kind: 'video', thumb: THUMB, media: { mime: 'video/mp4', size: 1_900_000, name: null, seconds: 10, width: 480, height: 848 } }),
    msg('r4', ROBIN, 100, '', { kind: 'video', thumb: THUMB, media: { mime: 'video/mp4', size: 1_100_000, name: null, seconds: 6, width: 384, height: 384, round: true } })
  ],
  [SOFIA]: [msg('f1', SOFIA, 60 * 24 * 3, 'Thanks for the review!')]
}
let accounts = location.hash === '#link' ? [] : [
  { id: 'a1', label: 'WhatsApp', kind: 'personal', phone: '15550000001', name: 'Sam', status: 'open', syncing: false },
  { id: 'a2', label: 'WhatsApp Business', kind: 'business', phone: '15550000009', name: 'Acme Shop', status: 'connecting', syncing: false }
]
// Chats in "To read" (as the worker keeps them), and the unread marks set or cleared since.
const toReadSet = new Set()
const unreadNow = new Map()
window.__toRead = () => [...toReadSet]
const chats = () => rows().map((c) => ({ ...c, toRead: toReadSet.has(c.id), unread: unreadNow.get(c.id) ?? c.unread }))
const rows = () => [
  { id: GROUP, name: 'Acme team', group: true, unread: 3, t: history[GROUP].at(-1).t, archived: false, pinned: true, muted: false, readOnly: false, last: { fromMe: true, from: ME, text: 'Fixed, redeploying now.', kind: 'text' } },
  { id: ROBIN, name: 'Robin Vale', group: false, unread: 0, t: history[ROBIN].at(-1).t, archived: false, pinned: false, muted: false, readOnly: false, last: { fromMe: true, from: ME, text: 'Yes, after 10.', kind: 'text' } },
  { id: SOFIA, name: 'Sofia', group: false, unread: 1, t: history[SOFIA].at(-1).t, archived: false, pinned: false, muted: true, readOnly: false, last: { fromMe: false, from: SOFIA, text: 'Thanks for the review!', kind: 'text' } },
  { id: PAT, name: '+15550000004 ~ Pat', group: false, unread: 0, t: now - 86400 * 40, archived: true, pinned: false, muted: false, readOnly: false, last: { fromMe: false, from: PAT, text: '📄 old.pdf', kind: 'document' } },
  // A long list (window.__manyChats), older than the chats above.
  ...Array.from({ length: window.__manyChats ?? 0 }, (_, i) => ({ id: `1555200${String(i).padStart(4, '0')}@s.whatsapp.net`, name: `Contact ${i}`, group: false, unread: 0, t: now - 86400 * 50 - i * 60, archived: false, pinned: false, muted: false, readOnly: false, last: { fromMe: false, from: null, text: `Note ${i}`, kind: 'text' } }))
]
const listeners = {}
const emit = (event, payload) => setTimeout(() => (listeners[event] ?? []).forEach((f) => f(structuredClone(payload))), 0)
window.__calls = []
window.__emit = emit
window.__saved = []
window.__opened = []
const uploads = {}
let seq = 100
const qr = (() => {
  // 21x21 with the three finder squares: enough to look like a QR in a screenshot.
  const size = 21
  const bits = new Uint8Array(Math.ceil((size * size) / 8))
  const set = (x, y) => { const i = y * size + x; bits[i >> 3] |= 1 << (7 - (i & 7)) }
  for (const [ox, oy] of [[0, 0], [14, 0], [0, 14]]) for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) if (x === 0 || y === 0 || x === 6 || y === 6 || (x > 1 && x < 5 && y > 1 && y < 5)) set(ox + x, oy + y)
  for (let i = 0; i < 60; i++) set(8 + ((i * 7) % 13), 8 + ((i * 5) % 13))
  return { size, bits: btoa(String.fromCharCode(...bits)) }
})()
let linkId = null
window.__scan = () => {
  accounts = [{ id: 'a1', label: 'WhatsApp', kind: 'personal', phone: '15550000001', name: 'Sam', status: 'open', syncing: false }]
  emit('link.update', { linkId, status: 'linked', accountId: 'a1' })
  emit('accounts.changed', { accounts })
}
window.__lastShown = () => history[GROUP].at(-1)
window.__incoming = (text) => {
  const m = msg(`in${seq++}`, ROBIN, 0, text)
  history[GROUP].push(m)
  emit('messages.new', { acct: 'a1', chat: GROUP, messages: [m] })
}
const handlers = {
  'link.orca': ({ url }) => ((window.__inOrca = (window.__inOrca || []).concat([url])), { ok: true }),
  'accounts.list': () => ({ accounts }),
  'account.mute': ({ id, muted }) => {
    accounts = accounts.map((a) => (a.id === id ? { ...a, muted } : a))
    emit('accounts.changed', { accounts })
    return { ok: true }
  },
  'link.start': () => {
    linkId = 'L1'
    emit('link.update', { linkId, status: 'waiting', qr })
    return { linkId }
  },
  'link.cancel': () => ({ ok: true }),
  'chats.list': () => ({ chats: chats(), names, me: ME }),
  // A LID chat is kept under the phone number: the answer says which.
  'messages.load': ({ chat, before }) => {
    const id = chat === '888000@lid' ? ROBIN : chat
    // ?long: Robin's chat has 300 messages, given 50 at a time (to try scrolling up through pages).
    if (LONG && id === ROBIN) {
      const all = LONG
      const end = before ? all.findIndex((m) => m.id === before) : all.length
      if (end < 0) return { chat: id, messages: [], more: false, names }
      const from = Math.max(0, end - 50)
      return { chat: id, messages: structuredClone(all.slice(from, end)), more: from > 0, names }
    }
    return { chat: id, messages: before ? [] : structuredClone(history[id] ?? []), more: false, names }
  },
  // As the worker: WhatsApp gets the panel's id. `window.__sendSlow` (ms) holds the answer;
  // `window.__sendFail` fails the next send.
  'message.send': async ({ chat, id, text, replyTo, mentions }) => {
    if (window.__sendSlow) await new Promise((resolve) => setTimeout(resolve, window.__sendSlow))
    if (window.__sendFail) {
      window.__sendFail = false
      throw Object.assign(new Error('Not connected'), { code: 'unavailable' })
    }
    const m = msg(id ?? `m${seq++}`, ME, 0, text, { status: 'sent', mentions: mentions ?? [], quoted: replyTo ? { id: replyTo, from: ROBIN, text: 'quoted', kind: 'text' } : null })
    history[chat] = [...(history[chat] ?? []), m]
    return m
  },
  'message.react': () => ({ ok: true }),
  'message.delete': () => ({ ok: true }),
  'message.forward': ({ to }) => ({ sent: to.length }),
  'message.edit': () => ({ ok: true }),
  // As the worker: the photo goes with its file, the voice message is "too large", the rest is text.
  'message.copy': ({ id }) => (id === 'g4' ? { files: 1, textOnly: false, reason: null } : id === 'g5' ? { files: 0, textOnly: true, reason: 'the file is over 100 MB' } : { files: 0, textOnly: false, reason: null }),
  'chat.copy': ({ hours, files }) =>
    hours === 3
      ? { count: 0, oldest: null, files: 0, left: 0, reason: null }
      : { count: 12, oldest: hours === 168 ? Math.floor(Date.now() / 1000) - 4 * 86400 : null, files: files === false ? 0 : 3, left: files === false ? 0 : hours === 168 ? 1 : 0, reason: files !== false && hours === 168 ? 'the downloads took too long' : null },
  'chat.read': ({ chat }) => {
    if (toReadSet.delete(chat)) emit('chats.changed', { acct: 'a1' })
    unreadNow.delete(chat)
    return { ok: true }
  },
  // As the worker: in, the chat is unread (1 at least) and WhatsApp got the mark (`window.__unreadFail`: not).
  'chat.toRead': ({ chat, on }) => {
    if (on) {
      toReadSet.add(chat)
      if (!(chats().find((c) => c.id === chat)?.unread)) unreadNow.set(chat, 1)
    } else toReadSet.delete(chat)
    emit('chats.changed', { acct: 'a1' })
    return { ok: true, phone: !(on && window.__unreadFail) }
  },
  // The phone sends one message the panel did not have, a moment later (as a history answer).
  'chat.refetch': ({ chat }) => {
    setTimeout(() => {
      const m = msg(`back${seq++}`, ROBIN, 0, 'A message that came back from the phone')
      m.t -= 60
      ;(history[chat] ??= []).push(m)
      emit('messages.changed', { acct: 'a1', chat, messages: [m] })
    }, 1500)
    return { done: 'asked' }
  },
  'chat.focus': () => ({ ok: true }),
  'chat.start': ({ phone }) => ({ chat: `${phone.replace(/\D/g, '')}@s.whatsapp.net` }),
  'media.get': ({ id }) => {
    if (id === 'g4') return { mime: 'image/png', size: 70, parts: 1, data: THUMB.split(',')[1] }
    if (id === 'g6') return { mime: 'text/plain', size: 23, parts: 1, data: btoa('1. fix cert\n2. redeploy') }
    return { mime: 'audio/ogg', size: 4, parts: 1, data: btoa('OggS') }
  },
  'upload.start': (input) => {
    const id = `u${seq++}`
    uploads[id] = { input, parts: 0, bytes: 0 }
    return { uploadId: id }
  },
  'upload.part': ({ uploadId, data }) => {
    uploads[uploadId].parts++
    uploads[uploadId].bytes += atob(data).length
    return { ok: true }
  },
  'upload.finish': ({ uploadId }) => {
    const u = uploads[uploadId]
    window.__uploaded = { ...u.input, parts: u.parts, bytes: u.bytes }
    return msg(`m${seq++}`, ME, 0, u.input.caption, { kind: 'document', status: 'sent', media: { mime: u.input.mime, size: u.input.size, name: u.input.name, seconds: null, width: null, height: null } })
  },
  'upload.cancel': () => ({ ok: true }),
  'voice.start': () => {
    const recId = `r${seq++}`
    window.__rec = recId
    let n = 0
    const t = setInterval(() => {
      if (window.__rec !== recId || n++ > 30) return clearInterval(t)
      emit('voice.level', { recId, level: (n % 5) / 5, seconds: n / 5 })
    }, 200)
    return { recId }
  },
  'voice.stop': ({ recId, send }) => {
    window.__rec = null
    if (!send) return { msg: null }
    return { msg: msg(`m${seq++}`, ME, 0, '', { kind: 'voice', status: 'sent', media: { mime: 'audio/ogg; codecs=opus', size: 3000, name: null, seconds: 3, width: null, height: null } }) }
  },
  'stt.run': ({ chat, id }) => {
    emit('stt.progress', { acct: 'a1', id, stage: 'download', percent: 40 })
    setTimeout(() => emit('stt.done', { acct: 'a1', chat, id, text: 'Quick update on the cert, I will call the vendor.', error: null }), 300)
    return { text: null }
  },
  'group.info': () => ({ subject: 'Acme team', desc: 'Deploys and *coffee*.', owner: ROBIN, created: now - 86400 * 30, announce: false, participants: [{ id: ME, admin: true }, { id: ROBIN, admin: true }, { id: SOFIA, admin: false }, { id: PAT, admin: false }], names }),
  // As the worker: the emoji of my own messages and reactions kept here.
  'emoji.seed': () => ({ counts: { '🙏': 3, '😂': 1 }, messages: 4, done: true }),
  'avatars.get': ({ ids }) => Object.fromEntries(ids.map((i) => [i, null])),
  // As the worker: the target an Orca notification left (window.__pending), once.
  'notify.pending': () => {
    const target = window.__pending ?? null
    window.__pending = null
    return { target }
  },
  'search.run': ({ query }) => {
    const hits = []
    for (const [chat, list] of Object.entries(history)) for (const m of list) if (m.text.toLowerCase().includes(query.toLowerCase())) hits.push({ chat, msg: m })
    window.__searches = (window.__searches ?? 0) + 1
    return { hits, names }
  }
}
window.orca = {
  plugin: {
    request: async (name, input) => {
      // As Orca: the input must be JSON; an undefined field is refused ("input: Invalid input").
      const hasUndefined = (v) => v === undefined || (v && typeof v === 'object' && Object.values(v).some(hasUndefined))
      if (input !== undefined && hasUndefined(input)) throw Object.assign(new Error('input: Invalid input'), { code: 'invalid_params' })
      // Orca's frame refuses past its rate (600 in 10 s); a test can lower it with window.__limit.
      const now = Date.now()
      window.__sent = (window.__sent ?? []).filter((t) => now - t < 10_000)
      if (window.__sent.length >= (window.__limit ?? 600)) {
        window.__refused = (window.__refused ?? 0) + 1
        throw Object.assign(new Error('too many messages'), { code: 'rate_limited', retryAfterMs: 10_000 - (now - window.__sent[0]) })
      }
      window.__sent.push(now)
      window.__calls.push({ name, input })
      const fn = handlers[name]
      if (!fn) throw Object.assign(new Error(`no handler ${name}`), { code: 'unknown_method' })
      // Orca's cap on a panel request.
      if (new TextEncoder().encode(JSON.stringify(input ?? null)).length > 66560) throw new Error('message too large')
      return structuredClone(await fn(input ?? {}))
    },
    on: (event, fn) => ((listeners[event] ??= []).push(fn), { dispose() {} })
  },
  // The plugin's storage, kept for the tab like Orca keeps it across panel reloads.
  storage: {
    get: async (k) => {
      // A check can make the next read of the panel's kept parts slow (ms) or fail ('fail'), once,
      // or fail twice ('fail2': the panel's first retry fails too).
      const once = k === 'panel.kept' && sessionStorage.getItem('keptGetOnce')
      if (once) {
        sessionStorage.removeItem('keptGetOnce')
        if (once === 'fail2') sessionStorage.setItem('keptGetOnce', 'fail')
        if (once === 'fail' || once === 'fail2') throw new Error('storage not ready')
        await new Promise((resolve) => setTimeout(resolve, Number(once)))
      }
      return JSON.parse(sessionStorage.getItem('orca.' + k) ?? 'null')
    },
    set: async (k, v) => sessionStorage.setItem('orca.' + k, JSON.stringify(v))
  },
  shell: { openExternal: async (url) => (window.__opened.push(url), { opened: true }) },
  files: { saveAs: async (o) => (window.__saved.push({ name: o.suggestedName, size: o.data.byteLength }), { status: 'saved' }) }
}
