import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WAMessageStubType, proto } from 'baileys'
import { FORWARDABLE, isShown, isViewOnce, previewLine, toMsg } from '../src/convert.ts'
import { Store } from '../src/store.ts'
import { loadAuth } from '../src/auth.ts'
import { Debounced, newKey, open, seal } from '../src/vault.ts'
import { qrMatrix } from '../src/worker.ts'

const ME = '15550000001@s.whatsapp.net'
const ROBIN = '15550000002@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'
const canon = (j) => j.replace(/:\d+@/, '@')
const wa = (id, message, x = {}) => ({ key: { remoteJid: ROBIN, fromMe: false, id }, messageTimestamp: 1_700_000_000, message, ...x })

test('text, captions, quotes, mentions, reactions', () => {
  const quoted = wa('q1', {
    extendedTextMessage: {
      text: 'yes @15550000001',
      contextInfo: { stanzaId: 'orig', participant: ME, quotedMessage: { conversation: 'are you in?' }, mentionedJid: [ME], isForwarded: true }
    }
  })
  quoted.reactions = [{ key: { fromMe: true, remoteJid: ROBIN }, text: '👍' }, { key: { fromMe: false, remoteJid: ROBIN, participant: ROBIN }, text: '👍' }]
  const m = toMsg(quoted, ME, canon)
  assert.equal(m.kind, 'text')
  assert.equal(m.text, 'yes @15550000001')
  assert.deepEqual(m.quoted, { id: 'orig', from: ME, text: 'are you in?', kind: 'text' })
  assert.deepEqual(m.mentions, [ME])
  assert.equal(m.forwarded, true)
  assert.equal(m.from, ROBIN)
  assert.deepEqual(m.reactions, [{ emoji: '👍', count: 2, mine: true, from: [ME, ROBIN] }])
  assert.equal(m.status, null)
})

test('media kinds', () => {
  const img = toMsg(wa('i', { imageMessage: { caption: 'look', mimetype: 'image/jpeg', fileLength: 1234, width: 10, height: 20, jpegThumbnail: Buffer.from([1, 2, 3]) } }), ME, canon)
  assert.equal(img.kind, 'image')
  assert.equal(img.text, 'look')
  assert.equal(img.media.size, 1234)
  assert.equal(img.thumb, 'data:image/jpeg;base64,AQID')
  const voice = toMsg(wa('v', { audioMessage: { ptt: true, seconds: 7, mimetype: 'audio/ogg; codecs=opus' } }), ME, canon)
  assert.equal(voice.kind, 'voice')
  assert.equal(voice.media.seconds, 7)
  const doc = toMsg(wa('d', { documentWithCaptionMessage: { message: { documentMessage: { fileName: 'plan.pdf', mimetype: 'application/pdf', caption: 'the plan' } } } }), ME, canon)
  assert.equal(doc.kind, 'document')
  assert.equal(doc.media.name, 'plan.pdf')
  assert.equal(doc.text, 'the plan')
  assert.equal(previewLine(doc), '📄 plan.pdf')
  const gif = toMsg(wa('g', { videoMessage: { gifPlayback: true } }), ME, canon)
  assert.equal(gif.kind, 'gif')
  // A round video message (video note) is a video marked round; a plain video is not.
  const note = toMsg(wa('n', { ptvMessage: { mimetype: 'video/mp4', seconds: 6 } }), ME, canon)
  assert.deepEqual([note.kind, note.media.round, note.media.seconds], ['video', true, 6])
  const clip = toMsg(wa('v', { videoMessage: { mimetype: 'video/mp4', seconds: 10 } }), ME, canon)
  assert.deepEqual([clip.kind, clip.media.round], ['video', undefined])
  const poll = toMsg(wa('p', { pollCreationMessageV3: { name: 'Lunch?', options: [{ optionName: 'Pizza' }, { optionName: 'Sushi' }] } }), ME, canon)
  assert.deepEqual(poll.poll, { name: 'Lunch?', options: ['Pizza', 'Sushi'] })
  const loc = toMsg(wa('l', { locationMessage: { degreesLatitude: 45.1, degreesLongitude: 9.2, name: 'Office' } }), ME, canon)
  assert.deepEqual(loc.location, { lat: 45.1, lng: 9.2, name: 'Office' })
  assert.equal(previewLine(voice), '🎤 Voice message')
  assert.equal(previewLine(img), '📷 Photo: look')
})

test('group sender, my status, edits, deletions, system lines', () => {
  const g = toMsg({ key: { remoteJid: GROUP, fromMe: false, id: 'x', participant: '999@lid', participantAlt: ROBIN }, messageTimestamp: 1, message: { conversation: 'hi' } }, ME, canon)
  assert.equal(g.from, ROBIN)
  const mine = toMsg({ key: { remoteJid: ROBIN, fromMe: true, id: 'y' }, messageTimestamp: 1, status: 4, message: { conversation: 'ok' } }, ME, canon)
  assert.equal(mine.status, 'read')
  assert.equal(mine.from, ME)
  const edited = toMsg({ ...wa('e', { conversation: 'new text' }), edited: true }, ME, canon)
  assert.equal(edited.edited, true)
  const gone = toMsg({ ...wa('z', null), messageStubType: WAMessageStubType.REVOKE }, ME, canon)
  assert.equal(gone.kind, 'deleted')
  const added = toMsg(
    { key: { remoteJid: GROUP, fromMe: false, id: 's', participant: ROBIN }, messageTimestamp: 1, messageStubType: WAMessageStubType.GROUP_PARTICIPANT_ADD, messageStubParameters: [ME] },
    ME,
    canon
  )
  assert.equal(added.kind, 'system')
  assert.equal(added.text, '@15550000002 added @15550000001')
  assert.deepEqual(added.mentions, [ROBIN, ME])
})

test('what is shown', () => {
  assert.equal(isShown(wa('a', { conversation: 'x' })), true)
  assert.equal(isShown(wa('b', { reactionMessage: { text: '👍' } })), false)
  assert.equal(isShown(wa('c', { protocolMessage: { type: 0 } })), false)
  assert.equal(isShown(wa('d', { senderKeyDistributionMessage: {}, messageContextInfo: {} })), false)
  assert.equal(isShown({ ...wa('e', null), messageStubType: WAMessageStubType.GROUP_CHANGE_SUBJECT }), true)
  assert.equal(isShown({ ...wa('f', null), messageStubType: WAMessageStubType.CIPHERTEXT }), false)
})

test('sealed files: round trip, wrong key, tamper', () => {
  const key = Buffer.from(newKey(), 'base64')
  const box = seal(key, 'secret text')
  assert.equal(open(key, box), 'secret text')
  assert.ok(!box.includes(Buffer.from('secret')))
  assert.throws(() => open(Buffer.from(newKey(), 'base64'), box))
  box[box.length - 1] ^= 1
  assert.throws(() => open(key, box))
})

test('store: order, cap, LID merge, persistence, destroy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wa-store-'))
  const key = Buffer.from(newKey(), 'base64')
  const logs = []
  const s = new Store(dir, key, (m) => logs.push(m))
  await s.load()
  const LID = '777@lid'
  await s.add(LID, [wa('b', { conversation: 'two' }, { messageTimestamp: 2 }), wa('a', { conversation: 'one' }, { messageTimestamp: 1 })])
  s.chat(LID).unread = 2
  // Same id again keeps what the stored copy learned.
  await s.update(LID, 'a', (m) => ({ ...m, reactions: [{ text: '❤️', key: { fromMe: true } }] }))
  await s.add(LID, [wa('a', { conversation: 'one' }, { messageTimestamp: 1 })])
  assert.equal((await s.find(LID, 'a')).reactions.length, 1)
  assert.deepEqual((await s.messages(LID)).map((m) => m.key.id), ['a', 'b'])
  // The LID turns out to be Robin: the chat moves to the phone jid.
  assert.equal(await s.mapLid(LID, ROBIN), true)
  assert.equal(s.canon(LID), ROBIN)
  assert.equal(s.canon('15550000002:3@s.whatsapp.net'), ROBIN)
  assert.equal(s.meta.chats[LID], undefined)
  assert.equal(s.meta.chats[ROBIN].unread, 2)
  assert.deepEqual((await s.messages(ROBIN)).map((m) => m.key.id), ['a', 'b'])
  s.meta.transcripts[`${ROBIN}/a`] = 'hello'
  s.touch()
  await s.flush()
  // Nothing readable on disk.
  for (const f of await readdir(dir, { recursive: true })) {
    if (!f.endsWith('.enc')) continue
    const raw = await readFile(join(dir, f))
    assert.ok(!raw.includes(Buffer.from('two')) && !raw.includes(Buffer.from('15550000002')), `${f} is not sealed`)
  }
  const again = new Store(dir, key, () => undefined)
  await again.load()
  assert.equal(again.meta.transcripts[`${ROBIN}/a`], 'hello')
  assert.deepEqual((await again.messages(ROBIN)).map((m) => m.key.id), ['a', 'b'])
  // Keeps only the newest PER_CHAT messages.
  const many = Array.from({ length: 1010 }, (_, i) => wa(`n${i}`, { conversation: String(i) }, { messageTimestamp: 100 + i }))
  const added = await again.add(GROUP, many)
  // The ten cut at once are not reported as added.
  assert.equal(added.length, 1000)
  assert.equal(added[0].key.id, 'n10')
  const kept = await again.messages(GROUP)
  assert.equal(kept.length, 1000)
  assert.equal(kept[0].key.id, 'n10')
  await again.destroy()
  await assert.rejects(readdir(dir))
  // No error: only the note of the LID merge.
  assert.deepEqual(logs, ['moved 2 messages from a chat known by its LID into its number'])
})

test('store: search reads without keeping chats in memory; a chat out of memory reads its last write', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wa-peek-'))
  const key = Buffer.from(newKey(), 'base64')
  const s = new Store(dir, key, () => undefined)
  const jid = (i) => `1555100${String(i).padStart(4, '0')}@s.whatsapp.net`
  for (let i = 0; i < 50; i++) {
    s.chat(jid(i)).t = i
    await s.add(jid(i), [wa(`m${i}`, { conversation: `hello ${i}` })])
  }
  // The first 40 used last: they are the ones in memory, the other 10 only on disk.
  for (let i = 0; i < 40; i++) await s.messages(jid(i))
  const open = [...s.open.keys()].sort()
  assert.equal(open.length, 40)
  const seen = []
  for await (const [chat, list] of s.allMessages()) seen.push([chat, list.length])
  assert.equal(seen.length, 50)
  assert.ok(seen.every(([, n]) => n === 1))
  assert.deepEqual([...s.open.keys()].sort(), open, 'search kept no new chat in memory')
  // A chat that leaves memory with a write pending: read at once again, it has that write.
  await s.add(jid(0), [wa('late', { conversation: 'late' }, { messageTimestamp: 1_800_000_000 })])
  await new Promise((r) => setTimeout(r, 5))
  for (let i = 1; i < 50; i++) await s.messages(jid(i))
  assert.equal(s.open.has(jid(0)), false, 'the chat left memory')
  assert.deepEqual((await s.messages(jid(0))).map((m) => m.key.id), ['m0', 'late'])
  assert.deepEqual((await s.peek(jid(1))).map((m) => m.key.id), ['m1'])
  await s.destroy()
})

test('WhatsApp Web version: the one that worked connects at once; a refused one is asked again', async () => {
  const { keepVersionIn, waVersion, versionWorked, versionRefused } = await import('../src/session.ts')
  const dir = await mkdtemp(join(tmpdir(), 'wa-version-'))
  const file = join(dir, 'wa-version.json')
  // Nothing kept: the ask decides, and a connect that opens keeps it.
  keepVersionIn(file, async () => ({ version: [2, 3000, 10], isLatest: true }))
  assert.deepEqual(await waVersion(), [2, 3000, 10])
  await versionWorked([2, 3000, 10])
  assert.equal(await readFile(file, 'utf8'), '[2,3000,10]')
  // The next start: an ask that never answers does not hold the connect.
  let asked = 0
  keepVersionIn(file, () => (asked++, new Promise(() => undefined)))
  const t = Date.now()
  assert.deepEqual(await waVersion(), [2, 3000, 10])
  assert.ok(Date.now() - t < 1000)
  assert.equal(asked, 1, 'asked in the background')
  // A new link waits for the ask (a refused version would end the link).
  keepVersionIn(file, async () => ({ version: [2, 3000, 12], isLatest: true }))
  assert.deepEqual(await waVersion(true), [2, 3000, 12])
  // A newer answer is used on the next connect.
  keepVersionIn(file, async () => ({ version: [2, 3000, 11], isLatest: false }))
  assert.deepEqual(await waVersion(), [2, 3000, 10])
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(await waVersion(), [2, 3000, 11])
  // 405: the kept version goes, the next connect waits for a new ask.
  await versionRefused()
  await assert.rejects(readFile(file))
  assert.deepEqual(await waVersion(), [2, 3000, 11])
  keepVersionIn(null)
  await rm(dir, { recursive: true })
})

test('auth: keys survive a restart, app-state keys come back as protos', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wa-auth-'))
  const key = Buffer.from(newKey(), 'base64')
  const a = await loadAuth(dir, key, () => undefined)
  a.state.creds.me = { id: '15550000001:2@s.whatsapp.net', name: 'Sam' }
  a.saveCreds()
  await a.state.keys.set({ 'pre-key': { 1: { public: Buffer.from([1]), private: Buffer.from([2]) } }, 'app-state-sync-key': { k1: { keyData: Buffer.from([9]) } } })
  await a.state.keys.set({ 'pre-key': { 2: { public: Buffer.from([3]), private: Buffer.from([4]) } } })
  await a.state.keys.set({ 'pre-key': { 2: null } })
  await a.flush()
  const b = await loadAuth(dir, key, () => undefined)
  assert.equal(b.state.creds.me.name, 'Sam')
  const pre = await b.state.keys.get('pre-key', ['1', '2'])
  assert.deepEqual(Object.keys(pre), ['1'])
  assert.ok(Buffer.isBuffer(pre['1'].private) || pre['1'].private instanceof Uint8Array)
  const app = await b.state.keys.get('app-state-sync-key', ['k1'])
  assert.ok(app.k1 instanceof proto.Message.AppStateSyncKeyData)
  await assert.rejects(loadAuth(dir, Buffer.from(newKey(), 'base64'), () => undefined))
  await rm(dir, { recursive: true })
})

test('debounced writes: one write per burst, cancel drops it', async () => {
  let writes = 0
  const d = new Debounced(async () => void writes++, 20, () => undefined)
  d.mark()
  d.mark()
  d.mark()
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(writes, 1)
  d.mark()
  d.cancel()
  await d.flush()
  assert.equal(writes, 1)
})

test('QR matrix', () => {
  const q = qrMatrix('2@abc,def,ghi')
  assert.ok(q.size >= 21)
  assert.equal(Buffer.from(q.bits, 'base64').length, Math.ceil((q.size * q.size) / 8))
  // The top-left finder: dark corner.
  assert.equal(Buffer.from(q.bits, 'base64')[0] >> 7, 1)
})

test('view once: hidden, not forwardable', () => {
  const wrapped = wa('v1', { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg', caption: 'secret' } } } })
  const flagged = wa('v2', { videoMessage: { viewOnce: true, mimetype: 'video/mp4' } })
  for (const m of [wrapped, flagged]) {
    assert.equal(isViewOnce(m.message), true)
    const msg = toMsg(m, ME, canon)
    assert.equal(msg.viewOnce, true)
    assert.equal(msg.media, null)
    assert.equal(msg.text, '')
  }
  assert.equal(isViewOnce(wa('n', { imageMessage: { mimetype: 'image/jpeg' } }).message), false)
  assert.equal(previewLine(toMsg(wrapped, ME, canon)), 'View once message')
  assert.equal(FORWARDABLE.has('poll'), false)
  assert.equal(FORWARDABLE.has('document'), true)
})

test('voice: WAV -> Ogg Opus that decodes back, with bars and length', async () => {
  const { parseWav, isSilent } = await import('../src/voice.ts')
  const { encodeVoice } = await import('../src/voice-encode.ts')
  const { OggOpusDecoder } = await import('ogg-opus-decoder')
  // 2 s of a 440 Hz tone at 48 kHz, louder in the second half.
  const rate = 48000
  const n = rate * 2
  const data = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * (i < n / 2 ? 4000 : 20000)), i * 2)
  const head = Buffer.alloc(44)
  head.write('RIFF'); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8); head.write('fmt ', 12)
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24)
  head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40)
  const wav = parseWav(Buffer.concat([head, data]))
  assert.equal(wav.rate, 48000)
  assert.equal(wav.samples.length, n)
  const v = encodeVoice(wav.samples, wav.rate)
  assert.equal(v.seconds, 2)
  assert.equal(v.waveform.length, 64)
  assert.ok(v.waveform[60] > v.waveform[3], 'the louder half has taller bars')
  assert.equal(v.audio.toString('ascii', 0, 4), 'OggS')
  const d = new OggOpusDecoder()
  await d.ready
  const back = await d.decodeFile(new Uint8Array(v.audio))
  d.free()
  assert.equal(back.errors.length, 0)
  assert.ok(Math.abs(back.samplesDecoded - n) < 2000, `decoded ${back.samplesDecoded} of ${n}`)
  assert.throws(() => parseWav(Buffer.from('nope')))
  // What macOS records without the microphone permission: silence, refused before sending.
  assert.equal(isSilent(new Float32Array(48000)), true)
  assert.equal(isSilent(wav.samples), false)
})

test('disk caches: files sealed, least used trimmed, pictures kept across restarts', async () => {
  const { MediaDisk, AvatarDisk } = await import('../src/cache.ts')
  const dir = await mkdtemp(join(tmpdir(), 'wa-cache-'))
  const key = Buffer.from(newKey(), 'base64')
  const disk = new MediaDisk(join(dir, 'media'), key, 1000, () => undefined)
  assert.equal(await disk.get('c/1'), null)
  await disk.put('c/1', Buffer.from('secret-bytes-one'), 'image/jpeg')
  const back = await disk.get('c/1')
  assert.equal(back.mime, 'image/jpeg')
  assert.equal(back.buf.toString(), 'secret-bytes-one')
  for (const f of await readdir(join(dir, 'media'))) assert.ok(!(await readFile(join(dir, 'media', f))).includes(Buffer.from('secret')))
  // Over the limit, the least used go first: 1 was just read, so 2 goes before it.
  await disk.put('c/2', Buffer.alloc(200, 2), 'x/y')
  await new Promise((r) => setTimeout(r, 20))
  await disk.get('c/1')
  for (let i = 3; i < 10; i++) await disk.put(`c/${i}`, Buffer.alloc(200, i), 'x/y')
  await disk.trim()
  assert.equal(await disk.get('c/2'), null)
  // Too big for the cache (a quarter of it): not kept.
  await disk.put('c/big', Buffer.alloc(400), 'x/y')
  assert.equal(await disk.get('c/big'), null)
  // Deleted for everyone: the file goes. After the account is removed nothing is written.
  await disk.put('c/gone', Buffer.from('x'), 'x/y')
  await disk.drop('c/gone')
  assert.equal(await disk.get('c/gone'), null)
  disk.cancel()
  await disk.put('c/late', Buffer.from('x'), 'x/y')
  assert.equal(await disk.get('c/late'), null)
  const a = new AvatarDisk(join(dir, 'avatars.enc'), key, () => undefined)
  await a.set('1@s.whatsapp.net', 'data:image/jpeg;base64,AA==')
  await a.set('2@s.whatsapp.net', null)
  await a.flush()
  const b = new AvatarDisk(join(dir, 'avatars.enc'), key, () => undefined)
  assert.equal((await b.get('1@s.whatsapp.net')).d, 'data:image/jpeg;base64,AA==')
  assert.equal((await b.get('2@s.whatsapp.net')).d, null)
  assert.equal(await b.get('3@s.whatsapp.net'), undefined)
  await rm(dir, { recursive: true })
})

test('repair: my messages filed under my own number go back to their chats', async () => {
  const { Session } = await import('../src/session.ts')
  const dir = await mkdtemp(join(tmpdir(), 'wa-repair-'))
  const key = Buffer.from(newKey(), 'base64')
  const events = []
  const s = new Session('a000000000001', dir, key, () => undefined, { changed() {}, qr() {}, pairingCode() {}, linked() {}, ended() {}, chats: () => events.push('chats'), messages() {}, incoming() {}, mediaGone() {} })
  s.auth = { state: { creds: { me: { id: '15550000001:3@s.whatsapp.net', lid: '999:3@lid' } } }, flush: async () => {}, cancel() {} }
  const ROBIN_LID = '777@lid'
  // What 0.5.2 stored: Robin's LID mapped to MY number, and my message to Robin (plus a real note
  // to myself) under my number.
  s.store.meta.lidPn[ROBIN_LID] = ME
  s.store.meta.lidPn['999@lid'] = ME
  await s.store.add(ME, [
    { key: { remoteJid: ROBIN_LID, fromMe: true, id: 'mine1' }, messageTimestamp: 10, message: { conversation: 'yess sto guardando' } },
    { key: { remoteJid: ME, fromMe: true, id: 'note' }, messageTimestamp: 11, message: { conversation: 'note to self' } }
  ])
  await s.repairSelfChat()
  assert.equal(s.store.meta.lidPn[ROBIN_LID], undefined, 'the wrong mapping is gone')
  assert.equal(s.store.meta.lidPn['999@lid'], ME, 'my own LID stays mine')
  assert.deepEqual((await s.store.messages(ROBIN_LID)).map((m) => m.key.id), ['mine1'])
  assert.deepEqual((await s.store.messages(ME)).map((m) => m.key.id), ['note'])
  assert.ok(events.includes('chats'))
  await s.store.destroy()
})

test('a message from a number with its LID: my phone messages to that LID land in the same chat', async () => {
  const { Session } = await import('../src/session.ts')
  const dir = await mkdtemp(join(tmpdir(), 'wa-lidpn-'))
  const key = Buffer.from(newKey(), 'base64')
  const s = new Session('a000000000002', dir, key, () => undefined, { changed() {}, qr() {}, pairingCode() {}, linked() {}, ended() {}, chats() {}, messages() {}, incoming() {}, mediaGone() {} })
  s.auth = { state: { creds: { me: { id: '15550000001:3@s.whatsapp.net', lid: '999:3@lid' } } }, flush: async () => {}, cancel() {} }
  const ROBIN_LID = '777@lid'
  // Robin writes from the number, the LID as the other address.
  await s.upsert([{ key: { remoteJid: ROBIN, remoteJidAlt: ROBIN_LID, fromMe: false, id: 'theirs' }, messageTimestamp: 10, message: { conversation: 'How much?' } }], true)
  // My answer from the phone, sent to Robin's LID.
  await s.upsert([{ key: { remoteJid: ROBIN_LID, fromMe: true, id: 'mine' }, messageTimestamp: 11, message: { conversation: 'it adds up fast' } }], true)
  assert.deepEqual((await s.store.messages(ROBIN)).map((m) => m.key.id), ['theirs', 'mine'])
  assert.equal(s.store.meta.chats[ROBIN_LID], undefined, 'no second chat under the LID')
  await s.store.destroy()
})

test('one batch: my message to a LID, then theirs telling that LID: both in the number chat', async () => {
  const { Session } = await import('../src/session.ts')
  const dir = await mkdtemp(join(tmpdir(), 'wa-lidbatch-'))
  const key = Buffer.from(newKey(), 'base64')
  const s = new Session('a000000000003', dir, key, () => undefined, { changed() {}, qr() {}, pairingCode() {}, linked() {}, ended() {}, chats() {}, messages() {}, incoming() {}, mediaGone() {} })
  s.auth = { state: { creds: { me: { id: '15550000001:3@s.whatsapp.net', lid: '999:3@lid' } } }, flush: async () => {}, cancel() {} }
  const ROBIN_LID = '778@lid'
  await s.upsert([
    { key: { remoteJid: ROBIN_LID, fromMe: true, id: 'mine' }, messageTimestamp: 10, message: { conversation: 'see you' } },
    { key: { remoteJid: ROBIN, remoteJidAlt: ROBIN_LID, fromMe: false, id: 'theirs' }, messageTimestamp: 11, message: { conversation: 'ok' } }
  ], false)
  await new Promise((r) => setTimeout(r, 50))
  assert.deepEqual((await s.store.messages(ROBIN)).map((m) => m.key.id), ['mine', 'theirs'])
  assert.equal(s.store.meta.chats[ROBIN_LID], undefined, 'no chat left under the LID')
  await s.store.destroy()
})

// ---------- gaps the phone fills again ----------

const REFILL_PN = '15550000002@s.whatsapp.net'
const refillSession = async (n) => {
  const { Session } = await import('../src/session.ts')
  const dir = await mkdtemp(join(tmpdir(), 'wa-refill-'))
  const s = new Session('a00000000009' + n, dir, Buffer.from(newKey(), 'base64'), () => undefined, { changed() {}, qr() {}, pairingCode() {}, linked() {}, ended() {}, chats() {}, messages() {}, incoming() {}, mediaGone() {} })
  s.auth = { state: { creds: { me: { id: '15550000001:3@s.whatsapp.net', lid: '999:3@lid' } } }, flush: async () => {}, cancel() {} }
  const calls = []
  s.sock = { fetchMessageHistory: async (...a) => calls.push(a) }
  s.status = 'open'
  return { s, calls }
}
const nowS = () => Math.floor(Date.now() / 1000)
test('refill: a gap, then a newer message: asks the phone once (ms), and the history closes the gap', async () => {
  const { s, calls } = await refillSession(1)
  await s.upsert([{ key: { remoteJid: REFILL_PN, fromMe: true, id: 'gap' }, messageTimestamp: nowS() - 100, messageStubType: WAMessageStubType.CIPHERTEXT }], true)
  await s.upsert([{ key: { remoteJid: REFILL_PN, fromMe: false, id: 'm2' }, messageTimestamp: nowS() - 10, message: { conversation: 'x' } }], true)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(calls.length, 1)
  assert.equal(calls[0][1].id, 'm2')
  assert.ok(calls[0][2] > 1e12, 'timestamp in milliseconds')
  await s.upsert([{ key: { remoteJid: REFILL_PN, fromMe: false, id: 'm3' }, messageTimestamp: nowS(), message: { conversation: 'y' } }], true)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(calls.length, 1, 'rate limit')
  await s.history({ chats: [], contacts: [], messages: [{ key: { remoteJid: REFILL_PN, fromMe: true, id: 'gap' }, messageTimestamp: nowS() - 100, message: { conversation: 'mine' } }] })
  assert.equal(s.undecrypted.size, 0)
  assert.deepEqual((await s.store.messages(REFILL_PN)).map((m) => m.key.id), ['gap', 'm2', 'm3'])
  await s.store.destroy()
})
test('refill: the gap and a newer message in one batch', async () => {
  const { s, calls } = await refillSession(2)
  await s.upsert([
    { key: { remoteJid: REFILL_PN, fromMe: true, id: 'gap' }, messageTimestamp: nowS() - 100, messageStubType: WAMessageStubType.CIPHERTEXT },
    { key: { remoteJid: REFILL_PN, fromMe: false, id: 'm2' }, messageTimestamp: nowS() - 10, message: { conversation: 'x' } }], true)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(calls.length, 1)
  await s.store.destroy()
})
test('refetch: asks the 50 before the newest message (ms), once per 30 s; the lost ones come back', async () => {
  const { s, calls } = await refillSession(7)
  assert.equal(await s.refetch(REFILL_PN), false, 'no messages: nothing to ask from')
  await s.upsert([
    { key: { remoteJid: REFILL_PN, fromMe: false, id: 'r1' }, messageTimestamp: nowS() - 300, message: { conversation: 'a' } },
    { key: { remoteJid: REFILL_PN, fromMe: false, id: 'r3' }, messageTimestamp: nowS() - 10, message: { conversation: 'c' } }], true)
  assert.equal(await s.refetch(REFILL_PN), 'asked')
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 50)
  assert.equal(calls[0][1].id, 'r3')
  assert.ok(calls[0][2] > 1e12, 'timestamp in milliseconds')
  assert.equal(await s.refetch(REFILL_PN), 'recent')
  assert.equal(calls.length, 1, 'once per 30 s')
  s.refetchedAt.clear()
  const both = await Promise.all([s.refetch(REFILL_PN), s.refetch(REFILL_PN)])
  assert.deepEqual(both.sort(), ['asked', 'recent'], 'a double click asks once')
  assert.equal(calls.length, 2)
  await s.history({ chats: [], contacts: [], messages: [{ key: { remoteJid: REFILL_PN, fromMe: true, id: 'r2' }, messageTimestamp: nowS() - 100, message: { conversation: 'mine' } }] })
  assert.deepEqual((await s.store.messages(REFILL_PN)).map((m) => m.key.id), ['r1', 'r2', 'r3'])
  s.refetchedAt.clear()
  s.store.meta.lidPn['777@lid'] = REFILL_PN
  calls.length = 0
  assert.equal(await s.refetch(REFILL_PN), 'asked')
  assert.deepEqual(calls.map((c) => c[1].remoteJid), [REFILL_PN, '777@lid'], 'asked under the number and its LID')
  assert.ok(calls.every((c) => c[1].id === 'r3'))
  s.status = 'closed'
  s.refetchedAt.clear()
  assert.equal(await s.refetch(REFILL_PN), false, 'not connected')
  await s.store.destroy()
})
test('refetch: the history copy of a stored message keeps its reactions, edit and delete', async () => {
  const { proto } = await import('baileys')
  const { s } = await refillSession(8)
  const copy = (o) => proto.WebMessageInfo.decode(proto.WebMessageInfo.encode(o).finish())
  const key = (id) => ({ remoteJid: REFILL_PN, fromMe: false, id })
  const t = nowS() - 50
  await s.upsert([
    { key: key('e1'), messageTimestamp: t, message: { conversation: 'first' } },
    { key: key('e2'), messageTimestamp: t + 1, message: { conversation: 'second' } },
    { key: key('e3'), messageTimestamp: t + 2, message: { conversation: 'third' } }], true)
  await s.store.update(REFILL_PN, 'e1', (m) => ({ ...m, reactions: [{ key: { remoteJid: REFILL_PN, fromMe: true, id: 'x' }, text: '🔥' }] }))
  await s.store.update(REFILL_PN, 'e2', (m) => ({ ...m, message: { conversation: 'second, edited' }, edited: true }))
  await s.store.update(REFILL_PN, 'e3', (m) => ({ ...m, messageStubType: WAMessageStubType.REVOKE, message: null }))
  const back = [1, 2, 3].map((i) => copy({ key: key(`e${i}`), messageTimestamp: t + i - 1, message: { conversation: ['first', 'second', 'third'][i - 1] } }))
  assert.deepEqual(back[0].reactions, [], 'protobuf gives empty lists')
  await s.history({ chats: [], contacts: [], messages: back })
  const [e1, e2, e3] = await s.store.messages(REFILL_PN)
  assert.equal(e1.reactions[0].text, '🔥')
  assert.equal(e2.message.conversation, 'second, edited')
  assert.equal(e2.edited, true)
  assert.equal(e3.messageStubType, WAMessageStubType.REVOKE)
  assert.equal(e3.message, null)
  await s.store.destroy()
})
test('refill: a gap with nothing after it waits', async () => {
  const { s, calls } = await refillSession(3)
  await s.upsert([{ key: { remoteJid: REFILL_PN, fromMe: true, id: 'gap' }, messageTimestamp: nowS() - 100, messageStubType: WAMessageStubType.CIPHERTEXT }], true)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(calls.length, 0)
  await s.store.destroy()
})
test('refill: a gap noted under a LID, the chat then known by its number', async () => {
  const { s, calls } = await refillSession(4)
  const lid = '777000111@lid'
  await s.upsert([{ key: { remoteJid: lid, fromMe: true, id: 'gap' }, messageTimestamp: nowS() - 100, messageStubType: WAMessageStubType.CIPHERTEXT }], true)
  await s.store.mapLid(lid, REFILL_PN)
  await s.upsert([{ key: { remoteJid: REFILL_PN, fromMe: false, id: 'm2' }, messageTimestamp: nowS() - 10, message: { conversation: 'x' } }], true)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(calls.length, 1)
  await s.history({ chats: [], contacts: [], messages: [{ key: { remoteJid: REFILL_PN, fromMe: true, id: 'gap' }, messageTimestamp: nowS() - 100, message: { conversation: 'mine' } }] })
  assert.equal(s.undecrypted.size, 0)
  await s.store.destroy()
})

test('refill: asks from the first message after the gap, even with many after it', async () => {
  const { s, calls } = await refillSession(5)
  const t0 = nowS() - 1000
  await s.upsert([{ key: { remoteJid: REFILL_PN, fromMe: true, id: 'gap' }, messageTimestamp: t0, messageStubType: WAMessageStubType.CIPHERTEXT }], true)
  const after = Array.from({ length: 80 }, (_, i) => ({ key: { remoteJid: REFILL_PN, fromMe: false, id: `a${i}` }, messageTimestamp: t0 + 1 + i, message: { conversation: `m${i}` } }))
  await s.upsert(after, true)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(calls.length, 1)
  assert.equal(calls[0][1].id, 'a0')
  await s.store.destroy()
})

test('refill: stops asking after 3 tries for the same gaps', async () => {
  const { s, calls } = await refillSession(6)
  const t0 = nowS() - 1000
  await s.upsert([{ key: { remoteJid: REFILL_PN, fromMe: true, id: 'gap' }, messageTimestamp: t0, messageStubType: WAMessageStubType.CIPHERTEXT }], true)
  for (let i = 0; i < 5; i++) {
    s.refilledAt.clear()
    await s.upsert([{ key: { remoteJid: REFILL_PN, fromMe: false, id: `b${i}` }, messageTimestamp: t0 + 1 + i, message: { conversation: 'x' } }], true)
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(calls.length, 3)
  await s.store.destroy()
})

test('the console never prints a Signal session (its private keys)', async () => {
  const { quietArgs, isSession } = await import('../src/quiet.ts')
  class SessionEntry { constructor() { this.currentRatchet = { rootKey: Buffer.alloc(32) }; this.indexInfo = {} } }
  const s = new SessionEntry()
  assert.equal(quietArgs(['Closing session:', s]), null)
  assert.equal(quietArgs(['Opening session:', s]), null)
  assert.equal(quietArgs(['Removing old closed session:', s]), null)
  assert.equal(quietArgs(['Session already closed', s]), null)
  assert.deepEqual(quietArgs(['something else', s]), ['something else', '[signal session hidden]'])
  assert.ok(isSession({ _chains: {}, registrationId: 1 }))
  assert.deepEqual(quietArgs(['Failed to decrypt message with any known session...']), ['Failed to decrypt message with any known session...'])
})

test('store: a message added under a LID after its number is known lands with the number, no empty LID chat', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wa-lidrace-'))
  const key = Buffer.from(newKey(), 'base64')
  const s = new Store(dir, key, () => undefined)
  const L = '555000111@lid'
  const P = '15550000009@s.whatsapp.net'
  const m = (id, t, fromMe = false) => ({ key: { remoteJid: L, fromMe, id }, messageTimestamp: t, message: { conversation: id } })
  s.chat(L).t = 1
  await s.add(L, [m('a', 1)])
  const merging = s.mapLid(L, P)
  // While the merge saves: an upsert that still says the LID.
  await s.add(L, [m('mine', 2, true)])
  s.chat(L)
  await merging
  await s.flush()
  // Read back from disk: the merged chat has both, the LID left no chat behind.
  const again = new Store(dir, key, () => undefined)
  await again.load()
  assert.deepEqual((await again.messages(P)).map((x) => x.key.id), ['a', 'mine'])
  assert.deepEqual(await again.messages(L), [])
  assert.equal(again.meta.chats[L], undefined, 'no empty LID chat comes back')
  await again.destroy()
})

test('the console hides a session held inside another object', async () => {
  const { quietArgs } = await import('../src/quiet.ts')
  const session = { currentRatchet: { rootKey: Buffer.alloc(32) }, indexInfo: {} }
  assert.deepEqual(quietArgs(['oops', { error: new Error('x'), record: { sessions: [session] } }]), ['oops', '[signal session hidden]'])
  assert.deepEqual(quietArgs(['plain', { a: 1 }, Buffer.alloc(4)]), ['plain', { a: 1 }, Buffer.alloc(4)])
})

test('raw message recipient: a LID with its number, nothing else', async () => {
  const { recipientLid } = await import('../src/session.ts')
  assert.deepEqual(recipientLid({ recipient: '777@lid', recipient_pn: '15550000002@s.whatsapp.net' }), ['777@lid', '15550000002@s.whatsapp.net'])
  assert.equal(recipientLid({ recipient: '15550000002@s.whatsapp.net', recipient_pn: '15550000002@s.whatsapp.net' }), null)
  assert.equal(recipientLid({ from: '120363000000000001@g.us', participant: '777@lid' }), null)
  assert.equal(recipientLid({ recipient: '777@hosted.lid', recipient_pn: '15550000002@s.whatsapp.net' }), null)
  assert.equal(recipientLid({ recipient: '777@lid' }), null)
  assert.equal(recipientLid(undefined), null)
})

test('To read: marked unread on WhatsApp after a read still going; kept across a restart and a LID move', async () => {
  const { Session } = await import('../src/session.ts')
  const dir = await mkdtemp(join(tmpdir(), 'wa-toread-'))
  const key = Buffer.from(newKey(), 'base64')
  const events = []
  const s = new Session('a000000000004', dir, key, () => undefined, { changed() {}, qr() {}, pairingCode() {}, linked() {}, ended() {}, chats: () => events.push('chats'), messages() {}, incoming() {}, mediaGone() {} })
  await s.store.add(ROBIN, [wa('r1', { conversation: 'see you tomorrow' }, { key: { remoteJid: ROBIN, fromMe: false, id: 'r1' }, messageTimestamp: 5 })])
  s.store.chat(ROBIN).t = 5
  s.store.chat(ROBIN).unread = 1
  // Not connected: in the list and unread here, WhatsApp not told.
  assert.equal(await s.setToRead(ROBIN, true), false)
  assert.ok(s.store.meta.chats[ROBIN].toRead > 0)
  assert.equal(s.store.meta.chats[ROBIN].unread, 1)
  // Connected, and a read (the chat was open) is still going: its read mark goes first, then the unread one.
  const sent = []
  s.sock = {
    readMessages: () => new Promise((r) => setTimeout(r, 30)),
    chatModify: async (mod, jid) => void sent.push([mod.markRead, jid, mod.lastMessages[0].key.id])
  }
  s.status = 'open'
  const read = s.markRead(ROBIN)
  const marked = s.setToRead(ROBIN, true)
  await read
  assert.equal(await marked, true)
  assert.deepEqual(sent, [[true, ROBIN, 'r1'], [false, ROBIN, 'r1']])
  assert.equal(s.store.meta.chats[ROBIN].unread, 1, 'the read did not leave it read')
  assert.ok(events.includes('chats'))
  // WhatsApp refuses: false, still in the list.
  s.sock.chatModify = async () => {
    throw new Error('offline')
  }
  assert.equal(await s.setToRead(ROBIN, true), false)
  assert.ok(s.store.meta.chats[ROBIN].toRead > 0)
  // Out: only the list changes, nothing goes to WhatsApp.
  sent.length = 0
  s.sock.chatModify = async (mod) => void sent.push(mod.markRead)
  assert.equal(await s.setToRead(ROBIN, false), true)
  assert.equal(s.store.meta.chats[ROBIN].toRead, 0)
  assert.equal(s.store.meta.chats[ROBIN].unread, 1)
  assert.deepEqual(sent, [])
  // A chat known by its LID keeps its mark when it moves to the number; the mark is on disk.
  const LID = '779@lid'
  await s.store.add(LID, [wa('l1', { conversation: 'hi' }, { key: { remoteJid: LID, fromMe: false, id: 'l1' }, messageTimestamp: 6 })])
  s.store.chat(LID).toRead = 123
  await s.store.mapLid(LID, '15550000005@s.whatsapp.net')
  assert.equal(s.store.meta.chats['15550000005@s.whatsapp.net'].toRead, 123)
  await s.store.flush()
  const again = new Store(dir, key, () => undefined)
  await again.load()
  assert.equal(again.meta.chats['15550000005@s.whatsapp.net'].toRead, 123)
  await s.store.destroy()
})
