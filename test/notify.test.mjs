import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isIncoming } from '../src/convert.ts'
import { createBadge, noteFor, noteText, quietReason, unreadChats } from '../src/notes.ts'
import { alerterArgs, createNotifier, soundOf } from '../src/notify.ts'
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
    subtitle: undefined,
    body: 'Are you free tomorrow?',
    target: { acct: 'a1', chat: ROBIN, id: 'm1' },
    group: ROBIN
  })
})

test('notification: group with sender, mentions by name', () => {
  const n = noteFor('a1', GROUP, msg({ id: 'g2', from: SOFIA, text: 'On it @15550000002', mentions: [ROBIN] }), name, null)
  assert.equal(n.title, 'Sofia')
  assert.equal(n.subtitle, 'Acme team')
  assert.equal(n.body, 'On it @Robin Vale')
  assert.deepEqual(n.target, { acct: 'a1', chat: GROUP, id: 'g2' })
  assert.equal(n.group, GROUP)
})

test('notification: several accounts name the account', () => {
  assert.equal(noteFor('a1', ROBIN, msg({ text: 'hi' }), name, 'Business').subtitle, 'Business')
  assert.equal(noteFor('a1', GROUP, msg({ from: SOFIA, text: 'hi' }), name, 'Business').subtitle, 'Acme team · Business')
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
  const args = alerterArgs(n, '/x/assets/notify.png', 'whatsapp-orca', 'WhatsApp')
  assert.deepEqual(args.slice(0, 2), ['--title=WhatsApp', '--message=📷 Photo: look'])
  assert.ok(args.includes('--subtitle=Sofia · Acme team'))
  assert.ok(args.includes('--app-icon=/x/assets/notify.png'))
  assert.ok(args.includes(`--group=whatsapp-orca:${GROUP}`))
  // The Mac's default sound unless a person picked another, or none.
  assert.ok(args.includes('--sound=default'))
  assert.ok(alerterArgs(n, null, 'whatsapp-orca', 'WhatsApp', 'Glass').includes('--sound=Glass'))
  assert.ok(!alerterArgs(n, null, 'whatsapp-orca', 'WhatsApp', 'none').some((a) => a.startsWith('--sound')))
})

test('notification sound from the settings', () => {
  assert.equal(soundOf({ settings: { notificationSound: 'Ping' } }), 'Ping')
  assert.equal(soundOf({ settings: { notificationSound: 'none' } }), 'none')
  assert.equal(soundOf({ settings: {} }), 'default')
  assert.equal(soundOf({ settings: { notificationSound: '../evil' } }), 'default')
  assert.equal(soundOf(null), 'default')
})

test('fallback without alerter: Orca notification, the app as title, who and where over the text, target pending once', async () => {
  const { orca, events } = fakeOrca()
  const notifier = createNotifier(orca, 'whatsapp-orca', new URL('../assets/notify.png', import.meta.url), { alerter: null, app: 'WhatsApp' })
  await notifier.show(noteFor('a1', GROUP, msg({ id: 'g4', from: SOFIA, kind: 'voice' }), name, null))
  assert.deepEqual(events, [{ event: 'notification', payload: { title: 'WhatsApp', body: 'Sofia · Acme team\n🎤 Voice message' } }])
  assert.deepEqual(notifier.takePending(), { acct: 'a1', chat: GROUP, id: 'g4' })
  assert.equal(notifier.takePending(), null)
  notifier.dispose()
})

test('worker: notify.pending answers null, the status bar item starts hidden', async () => {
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
    // No account, no unread chat: the status bar item is hidden.
    await new Promise((r) => setTimeout(r, 800))
    assert.deepEqual(f.orca.host.callsOf('statusBar.update'), [{ id: 'unread', visible: false }])
    await deactivate()
  } finally {
    useNotifyOptions(null)
    if (prev === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = prev
    await rm(dir, { recursive: true, force: true })
  }
})

test('status bar: unread chats counted, muted chats left out', () => {
  const now = 1_800_000_000_000
  const chats = [
    { unread: 3, muteUntil: 0 },
    { unread: 1, muteUntil: 0 },
    { unread: 0, muteUntil: 0 },
    { unread: 5, muteUntil: -1 },
    { unread: 2, muteUntil: now / 1000 + 3600 },
    // A mute that ran out counts again.
    { unread: 1, muteUntil: now / 1000 - 60 }
  ]
  assert.equal(unreadChats(chats, now), 3)
  assert.equal(unreadChats([], now), 0)
})

test('status bar: "💬 N", only on a change, hidden at 0, errors swallowed', async () => {
  const { orca, logs } = fakeOrca()
  const badge = createBadge((m, p) => orca.host.call(m, p), (m) => logs.push(m))
  await badge(2)
  await badge(2)
  await badge(1)
  await badge(0)
  await badge(0)
  assert.deepEqual(orca.host.callsOf('statusBar.update'), [
    { id: 'unread', text: '💬 2', visible: true, tooltip: '2 unread chats' },
    { id: 'unread', text: '💬 1', visible: true, tooltip: '1 unread chat' },
    { id: 'unread', visible: false }
  ])
  const failing = createBadge(async () => {
    throw new Error('desktop only')
  }, (m) => logs.push(m))
  await failing(4)
  assert.deepEqual(logs, ['status bar: desktop only'])
})

test('orcaCliPaths: the running Orca first, then installed and usual places', async () => {
  const { orcaCliPaths } = await import('../src/notify.ts')
  // On macOS the worker runs on Orca's Helper, inside Orca.app.
  const helper = 'Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper'
  const mac = orcaCliPaths('/Users/x', `/Users/x/Downloads/${helper}`, 'darwin')
  assert.equal(mac[0], '/Users/x/Downloads/Orca.app/Contents/Resources/bin/orca')
  assert.ok(mac.includes('/usr/local/bin/orca'))
  assert.ok(mac.includes('/Applications/Orca.app/Contents/Resources/bin/orca'))
  assert.ok(mac.includes('/Users/x/.local/bin/orca'))
  assert.equal(orcaCliPaths('/Users/x', `/Applications/${helper}`, 'darwin')[0], '/Applications/Orca.app/Contents/Resources/bin/orca')
  const linux = orcaCliPaths('/home/x', '/opt/Orca/orca-ide', 'linux')
  assert.equal(linux[0], '/opt/Orca/resources/bin/orca-ide')
  assert.ok(linux.includes('/home/x/.config/orca/linux-orca-cli-shim/orca'))
  assert.ok(linux.includes('/usr/bin/orca-ide'))
  assert.equal(new Set(linux).size, linux.length)
  // Linux: never a bare `orca` (the GNOME screen reader).
  assert.ok(linux.every((p) => p.endsWith('/orca-ide') || p.endsWith('linux-orca-cli-shim/orca')))
  assert.ok(!orcaCliPaths(undefined).some((p) => p === 'orca' || p === '/usr/bin/orca'))
})
