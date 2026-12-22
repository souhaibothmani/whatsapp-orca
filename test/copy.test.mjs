import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chatTextFileName, copyChatText, copyDate, copyFileName, copyMessage, copyText, extOf, mediaLine, namedText, spanLabel, spanOf, uniqueNames } from '../src/copymsg.ts'

// Local times: the test reads the same in any time zone. All names and numbers are invented.
const AT = new Date(2026, 11, 5, 19, 40)
const T = Math.floor(AT.getTime() / 1000)
const ROBIN = '15550000002@s.whatsapp.net'
const msg = (x = {}) => ({
  id: 'm1', fromMe: false, from: ROBIN, pushName: null, t: T, kind: 'text', text: '', thumb: null, media: null, quoted: null,
  reactions: [], status: null, edited: false, forwarded: false, viewOnce: false, mentions: [], transcript: null, location: null, poll: null, ...x
})
const media = (x = {}) => ({ mime: 'image/jpeg', size: 1000, name: null, seconds: null, width: null, height: null, ...x })
const inGroup = { sender: 'Robin Vale', phone: '+15550000002', chat: 'Family', group: true }

test('copy text: sender, phone, chat, date, text, media line', () => {
  assert.equal(copyDate(AT), 'Sat 5 Dec 2026, 19:40')
  assert.equal(
    copyText(msg({ kind: 'voice', media: media({ mime: 'audio/ogg; codecs=opus', seconds: 12 }), transcript: 'See you at eight.' }), inGroup),
    'Robin Vale (+15550000002) in Family\nSat 5 Dec 2026, 19:40\n\n[voice message 0:12]\nTranscript: See you at eight.'
  )
  assert.equal(copyText(msg({ text: 'Dinner at eight?' }), inGroup), 'Robin Vale (+15550000002) in Family\nSat 5 Dec 2026, 19:40\n\nDinner at eight?')
  // A caption, then the line that names the file.
  assert.equal(copyText(msg({ kind: 'image', text: 'the view', media: media() }), inGroup).split('\n').slice(3).join('|'), 'the view|[photo]')
  // Direct chat: no "in"; my own message says to whom. A number already in the name is not repeated.
  assert.equal(copyText(msg({ text: 'hi' }), { sender: 'Robin Vale', phone: '+15550000002', chat: 'Robin Vale', group: false }).split('\n')[0], 'Robin Vale (+15550000002)')
  assert.equal(copyText(msg({ text: 'hi', fromMe: true }), { sender: 'You', phone: '+15550000001', chat: 'Robin Vale', group: false }).split('\n')[0], 'You (+15550000001) to Robin Vale')
  assert.equal(copyText(msg({ text: 'hi' }), { sender: '+15550000004 ~ Pat', phone: '+15550000004', chat: 'Family', group: true }).split('\n')[0], '+15550000004 ~ Pat in Family')
  assert.equal(copyText(msg({ text: 'hi' }), { sender: '~ Pat', phone: null, chat: 'Family', group: true }).split('\n')[0], '~ Pat in Family')
})

test('media lines per kind', () => {
  assert.equal(mediaLine(msg({ kind: 'video', media: media({ seconds: 70 }) })), '[video 1:10]')
  assert.equal(mediaLine(msg({ kind: 'video', media: media({ seconds: 6, round: true }) })), '[video message 0:06]')
  assert.equal(mediaLine(msg({ kind: 'document', media: media({ name: 'plan.pdf' }) })), '[document: plan.pdf]')
  assert.equal(mediaLine(msg({ kind: 'sticker', media: media() })), '[sticker]')
  assert.equal(mediaLine(msg({ kind: 'audio', media: media({ seconds: 3723 }) })), '[audio 1:02:03]')
  assert.equal(mediaLine(msg({ kind: 'poll', text: 'Lunch?', poll: { name: 'Lunch?', options: ['Pizza', 'Sushi'] } })), '[poll]\n- Pizza\n- Sushi')
  assert.equal(mediaLine(msg({ kind: 'location', location: { lat: 45.1, lng: 9.2, name: null } })), '[location: 45.1, 9.2]')
  assert.equal(mediaLine(msg({ kind: 'unsupported', viewOnce: true })), '[view once message]')
  assert.equal(mediaLine(msg({ text: 'x' })), null)
})

test('file names: a document keeps its name; others are chat + date + extension', () => {
  assert.equal(copyFileName(msg({ kind: 'document', media: media({ name: 'Q4 plan.pdf', mime: 'application/pdf' }) }), 'Family'), 'Q4 plan.pdf')
  assert.equal(copyFileName(msg({ kind: 'image', media: media() }), 'Family'), 'Family 2026-12-05 19.40.jpg')
  assert.equal(copyFileName(msg({ kind: 'voice', media: media({ mime: 'audio/ogg; codecs=opus' }) }), 'Robin Vale'), 'Robin Vale 2026-12-05 19.40.ogg')
  assert.equal(copyFileName(msg({ kind: 'sticker', media: media({ mime: 'image/webp' }) }), 'Family'), 'Family 2026-12-05 19.40.webp')
  assert.equal(copyFileName(msg({ kind: 'document', media: media({ name: null, mime: 'application/zip' }) }), 'Family'), 'Family 2026-12-05 19.40.zip')
  // WhatsApp's "Document" with no name gets an extension; a long name keeps its own.
  assert.equal(copyFileName(msg({ kind: 'document', media: media({ name: 'Document', mime: 'application/pdf' }) }), 'Family'), 'Document.pdf')
  const long = copyFileName(msg({ kind: 'document', media: media({ name: `${'a'.repeat(300)}.docx`, mime: 'application/octet-stream' }) }), 'Family')
  assert.equal(long, `${'a'.repeat(170)}.docx`)
  assert.equal(extOf('video/mp4'), 'mp4')
  assert.equal(extOf('application/vnd.openxmlformats-officedocument.wordprocessingml.document'), 'bin')
  assert.equal(extOf(''), 'bin')
})

/** The worker's copy with the file and the clipboard stood in for (no osascript in tests). */
function deps(x = {}) {
  const calls = []
  return {
    calls,
    platform: 'darwin',
    media: async () => ({ buf: new Uint8Array([1, 2, 3]), mime: 'image/jpeg' }),
    copy: async (text, files, options) => (calls.push({ text, files, textFile: options?.textFile }), { files: files.length > 0 }),
    ...x
  }
}

test('message.copy: the file goes with the text on a Mac', async () => {
  const d = deps()
  const r = await copyMessage(msg({ kind: 'image', text: 'the view', media: media() }), inGroup, d)
  assert.deepEqual(r, { files: 1, textOnly: false, reason: null })
  assert.equal(d.calls[0].files[0].name, 'Family 2026-12-05 19.40.jpg')
  assert.deepEqual([...d.calls[0].files[0].data], [1, 2, 3])
  assert.ok(d.calls[0].text.endsWith('the view\n[photo]'))
  // Its caption goes along as a .txt file (pasted in Orca, files come only with no other text).
  assert.equal(d.calls[0].textFile, 'Family 2026-12-05 19.40 message.txt')
})

test('message.copy: a photo alone goes alone (no .txt beside it)', async () => {
  const d = deps()
  await copyMessage(msg({ kind: 'image', text: '', media: media() }), inGroup, d)
  assert.equal(d.calls[0].textFile, undefined)
})

test('message.copy: text only, and why', async () => {
  // Plain text: nothing to leave out.
  assert.deepEqual(await copyMessage(msg({ text: 'hi' }), inGroup, deps()), { files: 0, textOnly: false, reason: null })
  // Over 100 MB: no download at all.
  let asked = 0
  const big = deps({ media: async () => (asked++, { buf: new Uint8Array(1), mime: 'video/mp4' }) })
  assert.deepEqual(await copyMessage(msg({ kind: 'video', media: media({ size: 101 * 1024 * 1024 }) }), inGroup, big), { files: 0, textOnly: true, reason: 'the file is over 100 MB' })
  assert.equal(asked, 0)
  assert.equal(big.calls[0].files.length, 0)
  // Not a Mac: the text only, without downloading.
  const linux = deps({ platform: 'linux', media: async () => (asked++, { buf: new Uint8Array(1), mime: 'x' }) })
  assert.equal((await copyMessage(msg({ kind: 'voice', media: media() }), inGroup, linux)).reason, 'files are copied on macOS only')
  assert.equal(asked, 0)
  // The download fails, or is too slow.
  const failed = deps({ media: async () => { throw new Error('gone from the server') } })
  assert.deepEqual(await copyMessage(msg({ kind: 'document', media: media({ name: 'a.pdf' }) }), inGroup, failed), { files: 0, textOnly: true, reason: 'the file could not be downloaded' })
  assert.equal(failed.calls.length, 1)
  const slow = deps({ mediaMs: 20, media: () => new Promise(() => undefined) })
  assert.equal((await copyMessage(msg({ kind: 'image', media: media() }), inGroup, slow)).reason, 'the file took too long to download')
  // The clipboard took the text but not the file (osascript failed).
  const noFiles = deps({ copy: async () => ({ files: false }) })
  assert.deepEqual(await copyMessage(msg({ kind: 'sticker', media: media({ mime: 'image/webp' }) }), inGroup, noFiles), { files: 0, textOnly: true, reason: 'the file did not go on the clipboard' })
})

test('message.copy: no clipboard at all is an error', async () => {
  const d = deps({ copy: async () => { throw Object.assign(new Error('No clipboard here.'), { code: 'unavailable' }) } })
  await assert.rejects(copyMessage(msg({ text: 'hi' }), inGroup, d), /No clipboard here/)
})

test('copy messages of a chat: one text, oldest first, the span named, no chat name on each', () => {
  assert.deepEqual([3, 24, 72, 168].map(spanLabel), ['3 hours', '1 day', '3 days', '7 days'])
  const later = T + 3600
  assert.equal(
    copyChatText('Family', 24, [
      { msg: msg({ text: 'Dinner at eight?' }), sender: 'Robin Vale' },
      { msg: msg({ id: 'm2', fromMe: true, t: later, kind: 'voice', media: media({ mime: 'audio/ogg', seconds: 5 }), transcript: 'Yes.' }), sender: 'You' }
    ]),
    'Family: WhatsApp messages of the last 1 day\n\nSat 5 Dec 2026, 19:40 · Robin Vale\nDinner at eight?\n\nSat 5 Dec 2026, 20:40 · You\n[voice message 0:05]\nTranscript: Yes.'
  )
})

test('copy messages with files: each file named in the text, names as the clipboard writes them', () => {
  assert.equal(
    copyChatText('Family', 3, [{ msg: msg({ text: 'Look', kind: 'image', media: media({ mime: 'image/jpeg' }) }), sender: 'Robin Vale', file: 'Family 2026-12-05 19.40.jpg' }]),
    'Family: WhatsApp messages of the last 3 hours\n\nSat 5 Dec 2026, 19:40 · Robin Vale\nLook\n[photo]\nFile: Family 2026-12-05 19.40.jpg'
  )
  assert.equal(chatTextFileName('Family', 24), 'Family WhatsApp last 1 day.txt')
  assert.deepEqual(
    uniqueNames(['Fam 19.40.jpg', 'fam 19.40.JPG', 'Fam 19.40.jpg', 'a/b.pdf', 'Fam WhatsApp last 1 day.txt'], ['Fam WhatsApp last 1 day.txt']),
    ['Fam 19.40.jpg', 'fam 19.40 2.JPG', 'Fam 19.40 3.jpg', 'a_b.pdf', 'Fam WhatsApp last 1 day 2.txt']
  )
})

test('unique names near the 200 bytes: the number fits, so the clipboard writes the same name', async () => {
  const { safeName } = await import('../src/clip.ts')
  for (const long of ['é'.repeat(97) + 'a.pdf', 'a'.repeat(195) + '.pdf']) {
    const names = uniqueNames([long, long, long])
    assert.equal(new Set(names.map((n) => n.toLowerCase())).size, 3)
    for (const n of names) {
      assert.equal(safeName(n), n)
      assert.ok(new TextEncoder().encode(n).length <= 200)
      assert.ok(n.endsWith('.pdf'))
    }
  }
})

test('mentions by name: the phone number and the LID digits; unknown digits stay', () => {
  const names = new Map([['15550000002', 'Robin Vale'], ['123456789012345', 'Robin Vale']])
  assert.equal(namedText('@15550000002 and @123456789012345, see @15550009999', names), '@Robin Vale and @Robin Vale, see @15550009999')
})

test('a time span: the items in it, and the oldest kept only when the history starts inside it', () => {
  const at = (t) => ({ t })
  const time = (x) => x.t
  assert.deepEqual(spanOf([at(100), at(200), at(300)], time, 150), { inside: [at(200), at(300)], oldest: null })
  assert.deepEqual(spanOf([at(0), at(200), at(300)], time, 150), { inside: [at(200), at(300)], oldest: 200 }, 'no time: left out')
  assert.deepEqual(spanOf([], time, 150), { inside: [], oldest: null })
})
