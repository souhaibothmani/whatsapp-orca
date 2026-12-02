import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isIncoming } from '../src/convert.ts'
import { noteFor, noteText, quietReason } from '../src/notes.ts'
import { alerterArgs, createNotifier } from '../src/notify.ts'
import { fakeOrca } from '../dev/fake-orca.mjs'

const ROBIN = '15550000002@s.whatsapp.net'
const SOFIA = '15550000003@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'
const NAMES = { [ROBIN]: 'Robin Vale', [SOFIA]: 'Sofia', [GROUP]: 'Acme team' }
const name = (j) => NAMES[j] ?? j
const msg = (x) => ({
  id: 'm1', fromMe: false, from: ROBIN, pushName: null, t: 1, kind: 'text', text: '', thumb: null, media: null, quoted: null,
  reactions: [], status: null, edited: false, forwarded: false, viewOnce: false, mentions: [], transcript: null, location: null, poll: null, ...x
})

test('notification: 1:1 text', () => {
  const n = noteFor('a1', ROBIN, msg({ text: 'Are you\nfree tomorrow?' }), name, null)
  assert.deepEqual(n, {
    title: 'Robin Vale',
    subtitle: 'WhatsApp',
    body: 'Are you free tomorrow?',
    target: { acct: 'a1', chat: ROBIN, id: 'm1' },
    group: ROBIN
  })
})

test('notification: group with sender, mentions by name', () => {
  const n = noteFor('a1', GROUP, msg({ id: 'g2', from: SOFIA, text: 'On it @15550000002', mentions: [ROBIN] }), name, null)
  assert.equal(n.title, 'Acme team')
  assert.equal(n.subtitle, 'Sofia')
  assert.equal(n.body, 'On it @Robin Vale')
  assert.deepEqual(n.target, { acct: 'a1', chat: GROUP, id: 'g2' })
  assert.equal(n.group, GROUP)
})

test('notification: several accounts name the account', () => {
  assert.equal(noteFor('a1', ROBIN, msg({ text: 'hi' }), name, 'Business').subtitle, 'WhatsApp · Business')
  assert.equal(noteFor('a1', GROUP, msg({ from: SOFIA, text: 'hi' }), name, 'Business').subtitle, 'Sofia · Business')
})

test('notification: media labels and captions', () => {
  assert.equal(noteFor('a1', ROBIN, msg({ kind: 'image', text: 'look at this' }), name, null).body, '📷 Photo: look at this')
  assert.equal(noteFor('a1', ROBIN, msg({ kind: 'voice', media: { seconds: 7 } }), name, null).body, '🎤 Voice message')
  assert.equal(noteText(msg({ kind: 'image' })), '📷 Photo')
  assert.equal(noteText(msg({ kind: 'video', text: 'clip' })), '🎥 Video: clip')
  assert.equal(noteText(msg({ kind: 'document', media: { name: 'plan.pdf' } })), '📄 Document: plan.pdf')
  assert.equal(noteText(msg({ kind: 'document', text: 'the plan', media: { name: 'plan.pdf' } })), '📄 Document: plan.pdf · the plan')
  assert.equal(noteText(msg({ kind: 'location', location: { lat: 1, lng: 2, name: null } })), '📍 Location')
  assert.equal(noteText(msg({ kind: 'contact' })), '👤 Contact')
  assert.equal(noteText(msg({ kind: 'sticker' })), 'Sticker')
  assert.equal(noteText(msg({ kind: 'image', viewOnce: true })), 'View once message')
})

test('skip rules: muted chats, the chat open in a visible panel, own messages', () => {
  const now = 1_800_000_000_000
  const focus = [{ acct: 'a1', chat: ROBIN, at: now - 1000 }]
  assert.equal(quietReason(-1, [], 'a1', ROBIN, 90_000, now), 'muted')
  assert.equal(quietReason(now / 1000 + 60, [], 'a1', ROBIN, 90_000, now), 'muted')
  assert.equal(quietReason(now / 1000 - 60, [], 'a1', ROBIN, 90_000, now), null)
  assert.equal(quietReason(0, focus, 'a1', ROBIN, 90_000, now), 'open')
  assert.equal(quietReason(0, focus, 'a2', ROBIN, 90_000, now), null)
  assert.equal(quietReason(0, focus, 'a1', SOFIA, 90_000, now), null)
  // A panel that stopped renewing its focus no longer counts.
  assert.equal(quietReason(0, [{ acct: 'a1', chat: ROBIN, at: now - 100_000 }], 'a1', ROBIN, 90_000, now), null)
  assert.equal(quietReason(undefined, [], 'a1', ROBIN, 90_000, now), null)
  assert.equal(isIncoming({ key: { remoteJid: ROBIN, fromMe: true, id: 'x' } }), false)
  assert.equal(isIncoming({ key: { remoteJid: GROUP, fromMe: false, id: 'x' }, messageStubType: 27 }), false)
  assert.equal(isIncoming({ key: { remoteJid: ROBIN, fromMe: false, id: 'x' } }), true)
})

test('alerter command line', () => {
  const n = noteFor('a1', GROUP, msg({ from: SOFIA, kind: 'image', text: 'look' }), name, null)
  const args = alerterArgs(n, '/x/assets/notify.png', 'whatsapp-orca')
  assert.deepEqual(args.slice(0, 2), ['--title=Acme team', '--message=📷 Photo: look'])
  assert.ok(args.includes('--subtitle=Sofia'))
  assert.ok(args.includes('--app-icon=/x/assets/notify.png'))
  assert.ok(args.includes(`--group=whatsapp-orca:${GROUP}`))
})

test('fallback without alerter: Orca notification with "title · subtitle", target pending once', async () => {
  const { orca, events } = fakeOrca()
  const notifier = createNotifier(orca, 'whatsapp-orca', new URL('../assets/notify.png', import.meta.url), { alerter: null })
  await notifier.show(noteFor('a1', GROUP, msg({ id: 'g4', from: SOFIA, kind: 'voice' }), name, null))
  assert.deepEqual(events, [{ event: 'notification', payload: { title: 'Acme team · Sofia', body: '🎤 Voice message' } }])
  assert.deepEqual(notifier.takePending(), { acct: 'a1', chat: GROUP, id: 'g4' })
  assert.equal(notifier.takePending(), null)
  notifier.dispose()
})

test('worker: the notify.pending request answers null with no notification waiting', async () => {
  const { fakeOrca: mk } = await import('../dev/fake-orca.mjs')
  const { default: activate, deactivate, useNotifyOptions } = await import('../src/worker.ts')
  useNotifyOptions({ alerter: null })
  const f = mk()
  const prev = process.env.XDG_DATA_HOME
  const { mkdtemp, rm } = await import('node:fs/promises')
  const dir = await mkdtemp((await import('node:os')).tmpdir() + '/wa-')
  process.env.XDG_DATA_HOME = dir
  try {
    activate(f.orca)
    assert.deepEqual(await f.request('notify.pending', undefined), { target: null })
    await deactivate()
  } finally {
    useNotifyOptions(null)
    if (prev === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = prev
    await rm(dir, { recursive: true, force: true })
  }
})
