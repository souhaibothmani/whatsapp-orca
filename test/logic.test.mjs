import { test } from 'node:test'
import assert from 'node:assert/strict'
import { blocks, inline, namedLine, listTime, fileSize, duration, qrReader, filterChats, startsGroup, merge, searchEmoji, initials, ext, mentionMatches } from '../panel/logic.js'

test('inline marks as WhatsApp reads them', () => {
  assert.deepEqual(inline('a *bold* b'), [{ t: 'text', v: 'a ' }, { t: 'b', children: [{ t: 'text', v: 'bold' }] }, { t: 'text', v: ' b' }])
  assert.deepEqual(inline('_it_ ~st~ `c`').map((n) => n.t), ['i', 'text', 's', 'text', 'code'])
  // Inside a word, or with spaces inside the marks: plain text.
  assert.deepEqual(inline('2*3*4'), [{ t: 'text', v: '2*3*4' }])
  assert.deepEqual(inline('* not bold *'), [{ t: 'text', v: '* not bold *' }])
  assert.deepEqual(inline('snake_case_name'), [{ t: 'text', v: 'snake_case_name' }])
  assert.deepEqual(inline('*bold _and it_*')[0].children.map((n) => n.t), ['text', 'i'])
})

test('links and mentions', () => {
  const n = inline('see https://example.com/a?b=1. ok')
  assert.deepEqual(n[1], { t: 'link', url: 'https://example.com/a?b=1', v: 'https://example.com/a?b=1' })
  assert.equal(n[2].v, '. ok')
  assert.deepEqual(inline('hi @391112223 x', ['391112223@s.whatsapp.net'])[1], { t: 'mention', jid: '391112223@s.whatsapp.net' })
  // Not a mention of this message: plain text.
  assert.deepEqual(inline('hi @391112223', []), [{ t: 'text', v: 'hi @391112223' }])
  assert.equal(inline('javascript:alert(1)')[0].t, 'text')
  assert.equal(namedLine('ping @391112223', ['391112223@s.whatsapp.net'], { '391112223@s.whatsapp.net': 'Robin' }), 'ping @Robin')
})

test('blocks: code, quotes, lines', () => {
  const b = blocks('hello\n```\nx = 1\n```\n> quoted\n> more\nend')
  assert.deepEqual(b.map((x) => x.t), ['line', 'pre', 'quote', 'line'])
  assert.equal(b[1].v, 'x = 1')
  assert.equal(b[2].lines.length, 2)
  // A fence with no partner stays text.
  assert.deepEqual(blocks('a ``` b').map((x) => x.t), ['line'])
  assert.equal(blocks('a ``` b')[0].nodes.map((n) => n.v).join(''), 'a ``` b')
  assert.deepEqual(blocks(''), [{ t: 'line', nodes: [] }])
})

test('times and sizes', () => {
  const now = new Date(2026, 5, 10, 15, 0).getTime()
  const t = (d) => Math.floor(d.getTime() / 1000)
  assert.equal(listTime(t(new Date(2026, 5, 10, 9, 5)), now), '09:05')
  assert.equal(listTime(t(new Date(2026, 5, 9, 9, 5)), now), 'Yesterday')
  assert.equal(listTime(t(new Date(2026, 0, 2, 9, 5)), now), '02/01/26')
  assert.equal(fileSize(2048), '2 KB')
  assert.equal(fileSize(3.5 * 1024 * 1024), '3.5 MB')
  assert.equal(duration(65), '1:05')
  assert.equal(ext('Report.final.PDF'), 'PDF')
  assert.equal(initials('Robin Vale'), 'RV')
  assert.equal(initials('+39 333'), '33')
})

test('QR bits read back', () => {
  // 3x3: diagonal dark.
  const bits = [1, 0, 0, 0, 1, 0, 0, 0, 1]
  const bytes = new Uint8Array(2)
  bits.forEach((b, i) => b && (bytes[i >> 3] |= 1 << (7 - (i & 7))))
  const dark = qrReader({ size: 3, bits: Buffer.from(bytes).toString('base64') })
  assert.equal(dark(0, 0), true)
  assert.equal(dark(1, 0), false)
  assert.equal(dark(2, 2), true)
})

test('lists', () => {
  const chats = [
    { id: '1@s.whatsapp.net', name: 'Robin Vale', group: false, unread: 2 },
    { id: '2@g.us', name: 'Acme team', group: true, unread: 0 }
  ]
  assert.deepEqual(filterChats(chats, 'acme', 'all').map((c) => c.id), ['2@g.us'])
  assert.deepEqual(filterChats(chats, '', 'unread').map((c) => c.id), ['1@s.whatsapp.net'])
  assert.deepEqual(filterChats(chats, '', 'groups').map((c) => c.id), ['2@g.us'])
  const a = { id: 'a', from: 'x', fromMe: false, t: 1000, kind: 'text' }
  assert.equal(startsGroup(a, { ...a, id: 'b', t: 1100 }), false)
  assert.equal(startsGroup(a, { ...a, id: 'b', t: 2000 }), true)
  assert.equal(startsGroup(a, { ...a, id: 'b', from: 'y' }), true)
  assert.deepEqual(merge([a], [{ ...a, id: 'c', t: 10 }, { ...a, text: 'new' }]).map((m) => m.id), ['c', 'a'])
  assert.ok(searchEmoji('thumbs').some((e) => e.char === '👍'))
  const people = [{ id: '1@s.whatsapp.net' }, { id: '2@s.whatsapp.net' }, { id: 'me@s.whatsapp.net' }]
  assert.deepEqual(mentionMatches(people, { '1@s.whatsapp.net': 'Robin', '2@s.whatsapp.net': 'Sofia' }, 'ro', 'me@s.whatsapp.net').map((p) => p.name), ['Robin'])
})

test('emoji you use most', async () => {
  const { countEmoji, addUsage, topEmoji, emojiName } = await import('../panel/logic.js')
  assert.deepEqual(countEmoji('ok 🙏🙏 grazie ❤️ 👍🏽'), { '🙏': 2, '❤️': 1, '👍🏽': 1 })
  // Symbols that draw as text are not emoji; a keycap is.
  assert.deepEqual(countEmoji('© 2026 Acme™ ‼ 1️⃣'), { '1️⃣': 1 })
  let u = addUsage({}, { '🙏': 2, '😂': 2 }, 1)
  u = addUsage(u, { '😂': 0, '🔥': 1 }, 2)
  u = addUsage(u, { '😂': 0 }, 3)
  assert.deepEqual(topEmoji(u, 5), ['🙏', '😂', '🔥'])
  // A tie: the latest used first.
  assert.deepEqual(topEmoji(addUsage(u, { '😂': 0, '🙏': 0, '🔥': 1 }, 9), 2), ['🔥', '🙏'])
  assert.equal(emojiName('👍🏽'), '+1')
})

test('accents: a held vowel goes through its Italian accents, capitals too', async () => {
  const { accentOf } = await import('../panel/accent.js')
  assert.deepEqual(['a', 'e', 'i', 'o', 'u'].map((k) => accentOf(k, 0)), ['à', 'è', 'ì', 'ò', 'ù'])
  assert.equal(accentOf('e', 1), 'é')
  assert.equal(accentOf('E', 0), 'È')
  assert.equal(accentOf('E', 1), 'É')
  assert.equal(accentOf('a', 1), null)
  assert.equal(accentOf('x', 0), null)
})
