// Drives the real panel (panel/app.js) against dev/mock.js in headless Chromium: screenshots of
// every screen plus the checks a unit test cannot see (link, sends, uploads, transcripts, search).
//
//   python3 -m http.server 8767 --bind 127.0.0.1 --directory .   (from the repo root)
//   CHROME=/path/to/chrome-headless-shell node dev/check.mjs out/
// Needs playwright-core installed next to it (npm i playwright-core); not a repo dependency.
import { chromium } from 'playwright-core'
const out = process.argv[2] || '.'
const url = 'http://127.0.0.1:8767/dev/harness.html'
const browser = await chromium.launch({ executablePath: process.env.CHROME })
const page = await browser.newPage({ viewport: { width: 380, height: 760 }, deviceScaleFactor: 2 })
const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
const fail = (m) => {
  console.log('FAIL', m)
  process.exitCode = 1
}
const snap = async (n) => {
  await page.waitForTimeout(150)
  await page.screenshot({ path: `${out}/${n}.png` })
}
const calls = (name) => page.evaluate((n) => window.__calls.filter((c) => c.name === n).map((c) => c.input), name)
const compose = '[aria-label="Message"]'
// The panel keeps its state (panel/keep.js) in the mock's storage, in sessionStorage. A change for
// the next load is put there before the panel starts: the page that unloads writes its own last.
await page.addInitScript(() => {
  const next = sessionStorage.getItem('nextKept')
  if (next === null) return
  sessionStorage.removeItem('nextKept')
  if (next === 'null') sessionStorage.removeItem('orca.panel.kept')
  else sessionStorage.setItem('orca.panel.kept', next)
})
const getKept = () => page.evaluate(() => JSON.parse(sessionStorage.getItem('orca.panel.kept') ?? '{}'))
/** Parts changed for the next load (null: nothing kept). */
const nextKept = async (patch) => {
  await page.waitForTimeout(400)
  const v = patch === null ? null : { ...(await getKept()), ...patch }
  await page.evaluate((t) => sessionStorage.setItem('nextKept', t), JSON.stringify(v))
}

// Link: the QR shows, and a scan opens the chats.
await page.goto(url + '#link')
await page.evaluate(() => (localStorage.clear(), sessionStorage.setItem('nextKept', 'null')))
await page.goto(url + '#link')
await page.waitForSelector('text=Link with QR code')
await snap('0-link')
await page.click('text=Link with QR code')
await page.waitForSelector('canvas.qr')
await snap('0b-qr')
await page.evaluate(() => window.__scan())
await page.waitForSelector('.chat-item >> text=Acme team')

// Home: pinned group first, unread badges, muted chat, archived folded, filters.
await page.goto(url)
await page.evaluate(() => (localStorage.clear(), sessionStorage.setItem('nextKept', 'null')))
await page.goto(url)
await page.waitForSelector('.chat-item >> text=Acme team')
await snap('1-home')
const order = await page.locator('.chat-item .chat-name').allTextContents()
if (order.join('|') !== 'Acme team|Robin Vale|Sofia') fail('chat order: ' + order.join('|'))
if ((await page.locator('.chat-item.unread').count()) !== 2) fail('unread rows')
if (await page.isVisible('text=+15550000004 ~ Pat')) fail('archived chat shown before unfolding')
await page.click('text=Archived (1)')
if (!(await page.isVisible('.chat-item >> text=+15550000004 ~ Pat'))) fail('archived chat not shown after unfolding')
await page.click('.chip >> text=Unread')
if ((await page.locator('.chat-item').count()) !== 2) fail('unread filter')
await page.click('.chip >> text=All')
await page.fill('[aria-label="Search chats"]', 'rob')
if ((await page.locator('.chat-item').count()) !== 1) fail('chat search')
await page.fill('[aria-label="Search chats"]', '')
// Account switcher lists both accounts.
await page.click('.switcher')
await snap('1b-accounts')
if ((await page.locator('.menu-row .menu-label').count()) !== 2) fail('account menu rows')
// Muting an account: its bell in the menu; the switcher shows it muted.
await page.click('.menu-row:has-text("WhatsApp Business") [aria-label="Mute notifications of this account"]')
await page.waitForTimeout(200)
if (JSON.stringify((await calls('account.mute')).at(-1)) !== JSON.stringify({ id: 'a2', muted: true })) fail('account.mute not sent')
if (!(await page.isVisible('.menu-row:has-text("WhatsApp Business") [aria-label="Turn notifications on"]'))) fail('muted account shows no way back')
await snap('1c-account-muted')
await page.mouse.click(200, 700)

// To read: from the chat's head the chat goes to its own section on top, unread, and the panel is
// back on the list. A read still waiting for its 3 s timer does not take it out again.
const ROBIN_ID = '15550000002@s.whatsapp.net'
await page.click('.chat-item >> text=Sofia')
await page.waitForSelector('text=Thanks for the review!')
await page.click('[aria-label="Back"]')
await page.click('.chat-item >> text=Robin Vale')
await page.waitForSelector('text=Are you free tomorrow?')
const readsAtMark = (await calls('chat.read')).length
await page.click('[aria-label^="Mark to read"]')
await page.waitForSelector('.to-read .chat-item >> text=Robin Vale')
if (await page.isVisible(compose)) fail('marking to read did not go back to the list')
if (JSON.stringify((await calls('chat.toRead')).at(-1)) !== JSON.stringify({ acct: 'a1', chat: ROBIN_ID, on: true })) fail('chat.toRead not sent')
if ((await page.locator('.chat-item >> text=Robin Vale').count()) !== 1) fail('marked chat shown twice')
if ((await page.locator('.to-read .badge').textContent()) !== '1') fail('marked chat has no unread badge')
await page.waitForTimeout(3500)
if ((await calls('chat.read')).slice(readsAtMark).some((r) => r.chat === ROBIN_ID)) fail('a waiting read went after the To read mark')
if (!(await page.isVisible('.to-read .chat-item >> text=Robin Vale'))) fail('marked chat left To read by itself')
await snap('1d-to-read')
// Folded and open again.
await page.click('.to-read .section-head')
if (await page.isVisible('.to-read .chat-item')) fail('To read did not fold')
await page.click('.to-read .section-head')
// Opened again: read, and out of To read.
await page.click('.to-read .chat-item >> text=Robin Vale')
await page.waitForSelector('text=Are you free tomorrow?')
await page.waitForTimeout(3200)
if (!(await calls('chat.read')).some((r) => r.chat === ROBIN_ID)) fail('opening a To read chat did not read it')
await page.click('[aria-label="Back"]')
await page.waitForTimeout(400)
if (await page.isVisible('.to-read')) fail('To read still shown after the chat was opened')
if ((await page.evaluate(() => window.__toRead())).length) fail('worker still has the chat in To read')
// The button on the row takes it out without opening it.
await page.click('.chat-item >> text=Robin Vale')
await page.waitForSelector('text=Are you free tomorrow?')
await page.evaluate(() => (window.__unreadFail = true))
await page.click('[aria-label^="Mark to read"]')
await page.waitForSelector('.toast >> text=WhatsApp did not get the unread mark', { timeout: 3000 }).catch(() => fail('no toast when WhatsApp did not get the unread mark'))
await page.evaluate(() => (window.__unreadFail = false))
await page.click('[aria-label="Take Robin Vale out of To read"]')
await page.waitForTimeout(400)
if (JSON.stringify((await calls('chat.toRead')).at(-1)) !== JSON.stringify({ acct: 'a1', chat: ROBIN_ID, on: false })) fail('take out not sent')
if (await page.isVisible('.to-read')) fail('To read still shown after take out')
if (await page.isVisible(compose)) fail('take out opened the chat')
const orderAfter = await page.locator('.chat-item .chat-name').allTextContents()
// Archived is still unfolded from above.
if (orderAfter.join('|') !== 'Acme team|Robin Vale|Sofia|+15550000004 ~ Pat') fail('chat order after To read: ' + orderAfter.join('|'))
// The toast goes before the next screenshots.
await page.waitForSelector('.toast', { state: 'detached', timeout: 8000 }).catch(() => undefined)

// Group chat: every kind of message shows.
await page.click('.chat-item >> text=Acme team')
await page.waitForSelector('text=Fixed, redeploying now.')
await page.waitForTimeout(300)
// A chat opens at its bottom, and stays there while pictures load and the list grows.
const atBottom = () => page.evaluate(() => {
  const b = document.querySelector('[data-k="body"]')
  return b.scrollHeight - b.scrollTop - b.clientHeight < 2
})
if (!(await atBottom())) fail('chat did not open at the bottom')
await page.evaluate(() => {
  const pad = document.createElement('div')
  pad.style.height = '400px'
  document.querySelector('.messages').prepend(pad)
})
await page.waitForTimeout(200)
if (!(await atBottom())) fail('chat left the bottom when the list grew')
await snap('2-group')
for (const [sel, what] of [
  ['.system', 'system line'],
  ['.sender', 'sender name'],
  ['.quoted', 'quoted reply'],
  ['.reaction.mine', 'my reaction'],
  ['.picture', 'photo'],
  ['.player .wave', 'voice player'],
  ['.doc', 'document'],
  ['.poll', 'poll'],
  ['.deleted', 'deleted message'],
  ['.mention.me', 'mention of me'],
  ['.text strong', 'bold'],
  ['.text code', 'code'],
  ['.text blockquote', 'quote'],
  ['.unread-line', 'unread line']
]) if (!(await page.isVisible(sel))) fail(`not shown: ${what}`)
if (!(await page.isVisible('.ticks.delivered'))) fail('delivered ticks')
if (!(await calls('chat.read')).length) fail('chat not marked read')
// The photo loads by itself.
await page.waitForSelector('.picture:not(.blur) img')
// A link asks where to open it: here, in the computer's browser.
await page.click('.text a')
await page.waitForSelector('.link-menu')
await page.click('.link-menu >> text=Open in your browser')
if (!(await page.evaluate(() => window.__opened[0]))?.startsWith('https://logs.example.com')) fail('link not opened')

// Voice: play loads it, Transcribe shows progress then the text.
if ((await page.locator('.player .bar').count()) !== 40) fail('voice bars')
await page.click('.player-play')
await page.waitForTimeout(300)
if (!(await calls('media.get')).some((c) => c.id === 'g5')) fail('play did not load the voice message')
await page.click('text=Transcribe')
await page.waitForSelector('.transcript')
if (!(await page.textContent('.transcript')).includes('call the vendor')) fail('transcript text')
await snap('3-voice')

// Document: preview shows the text, Save hands the bytes to the save dialog.
await page.click('.doc [aria-label="Preview"]')
await page.waitForSelector('.lightbox-text')
if (!(await page.textContent('.lightbox-text')).includes('fix cert')) fail('text preview')
await snap('4-preview')
await page.keyboard.press('Escape')
await page.click('.doc [aria-label="Save"]')
await page.waitForTimeout(200)
const saved = await page.evaluate(() => window.__saved)
if (saved[0]?.name !== 'plan.txt' || saved[0]?.size !== 23) fail('save: ' + JSON.stringify(saved))

// Forward: from the hover bar, to two chats.
await page.evaluate(() => document.activeElement?.blur())
await page.hover('.msg:has-text("Fixed, redeploying now.") .bubble', { force: true })
await page.click('.msg:has-text("Fixed, redeploying now.") [aria-label="Forward"]', { force: true })
await page.waitForSelector('.forward')
await page.click('.forward-row:has-text("Robin Vale")')
await page.click('.forward-row:has-text("Sofia")')
await snap('4b-forward')
await page.click('.forward .primary')
await page.waitForSelector('.toast >> text=Forwarded to 2 chats')
const fwd = (await calls('message.forward')).at(-1)
if (fwd?.id !== 'g9' || fwd.to.length !== 2) fail('forward: ' + JSON.stringify(fwd))

// Copy message: from the hover bar, the worker copies it; the toast says what went.
const copyFrom = async (sel) => {
  await page.hover(`${sel} .bubble`, { force: true })
  await page.click(`${sel} [aria-label="Copy message"]`, { force: true })
}
for (const [sel, id, said] of [
  ['.msg:has-text("Screenshot of the error")', 'g4', 'Copied with the file'],
  ['.msg:has(.player)', 'g5', 'Copied (text only): the file is over 100 MB'],
  ['.msg:has-text("Fixed, redeploying now.")', 'g9', 'Copied']
]) {
  await copyFrom(sel)
  await page.waitForSelector(`.toast >> text="${said}"`)
  const c = (await calls('message.copy')).at(-1)
  if (JSON.stringify(c) !== JSON.stringify({ acct: 'a1', chat: '120363000000000001@g.us', id })) fail('message.copy: ' + JSON.stringify(c))
  if (sel.includes('Screenshot')) await snap('4c-copied')
}
// The worker fails (no clipboard): the toast says so.
await page.evaluate(() => {
  window.__request = window.orca.plugin.request
  window.orca.plugin.request = async (n, i, o) => (n === 'message.copy' ? Promise.reject(new Error('No clipboard here.')) : window.__request(n, i, o))
})
await copyFrom('.msg:has-text("Fixed, redeploying now.")')
await page.waitForSelector('.toast >> text="Copy failed: No clipboard here."')
await page.evaluate(() => (window.orca.plugin.request = window.__request))

// Get the last 50 again: a thin green bar while the phone answers, a note when messages came.
await page.click('[aria-label="Get the last 50 messages again from the phone"]')
await page.waitForSelector('.head .fetch-bar')
// A tick on a message already here, while waiting, is not a message back from the phone.
await page.evaluate(() => {
  const m = window.__lastShown?.()
  if (m) window.__emit('messages.changed', { acct: 'a1', chat: '120363000000000001@g.us', messages: [{ ...m, status: 'read' }] })
})
// Nor is a live message, nor its later tick.
await page.evaluate(() => window.__incoming('Live while waiting'))
await page.waitForSelector('.msg:has-text("Live while waiting")')
await page.evaluate(() => window.__emit('messages.changed', { acct: 'a1', chat: '120363000000000001@g.us', messages: [{ ...window.__lastShown(), status: 'read' }] }))
if (!(await page.isDisabled('[aria-label="Get the last 50 messages again from the phone"]'))) fail('refetch button not disabled while waiting')
await snap('4d-refetch-bar')
await page.waitForSelector('.msg:has-text("A message that came back from the phone")')
await page.waitForSelector('.toast >> text="1 missing message came back from the phone."')
if (await page.isVisible('.fetch-bar')) fail('fetch bar still shown after the messages came')

// Emoji picker: the most used head it, under "Frequently used" (🙏 from the first-run analysis).
await page.click('[aria-label="Emoji"]')
await page.waitForSelector('.emoji-section >> text=Frequently used')
const firstFav = await page.locator('.emoji-pop .emoji-grid .emoji').first().textContent()
if (firstFav !== '🙏') fail('most used emoji not first: ' + firstFav)
await page.keyboard.press('Escape')

// Mention: "@Ro" offers Robin; Enter picks; the sent text carries the number and the jid.
await page.click(compose)
await page.keyboard.type('Thanks @Ro')
await page.waitForSelector('.mention-row')
await snap('5-mention')
await page.keyboard.press('Enter')
await page.keyboard.type('see you')
await page.keyboard.press('Enter')
await page.waitForTimeout(200)
const sent = (await calls('message.send')).at(-1)
if (sent?.text !== 'Thanks @15550000002 see you' || sent.mentions?.[0] !== '15550000002@s.whatsapp.net') fail('mention send: ' + JSON.stringify(sent))
if ((await page.inputValue(compose)) !== '') fail('box not emptied after send')

// Reply: from the hover bar; the send carries replyTo.
await page.hover('.msg >> text=Lunch?')
await page.click('.msg:has-text("Lunch?") [aria-label="Reply"]')
if (!(await page.isVisible('.compose-bar'))) fail('reply bar')
await page.keyboard.type('Pizza')
await page.keyboard.press('Enter')
await page.waitForTimeout(150)
if ((await calls('message.send')).at(-1)?.replyTo !== 'g7') fail('reply not sent as reply')

// Instant send: the text shows at once with a clock, before the worker answers; then its ticks.
await page.evaluate(() => (window.__sendSlow = 1500))
await page.keyboard.type('Right away')
await page.keyboard.press('Enter')
await page.waitForTimeout(100)
if (!(await page.isVisible('.msg:has-text("Right away") .ticks.pending'))) fail('text not shown at once as sending')
if ((await page.inputValue(compose)) !== '') fail('box not emptied at once')
await page.keyboard.type('And the next')
await page.keyboard.press('Enter')
await page.waitForTimeout(100)
if (!(await page.isVisible('.msg:has-text("And the next")'))) fail('second text not shown while the first one goes')
await page.waitForSelector('.msg:has-text("And the next") .ticks.sent', { timeout: 5000 })
const sentOrder = (await calls('message.send')).slice(-2).map((c) => c.text)
if (sentOrder.join('|') !== 'Right away|And the next') fail('sends out of order: ' + sentOrder)
const ids = (await calls('message.send')).slice(-2).map((c) => c.id)
if (!ids.every((x) => /^3EB0[0-9A-F]{18}$/.test(x))) fail('send without a WhatsApp id: ' + ids)
if ((await page.locator('.msg:has-text("Right away")').count()) !== 1) fail('sent text shown twice')
await page.evaluate(() => ((window.__sendSlow = 0), (window.__sendFail = true)))
await page.keyboard.type('Will fail')
await page.keyboard.press('Enter')
await page.waitForSelector('.msg:has-text("Will fail") .ticks.error')
await page.hover('.msg >> text=Will fail')
await page.click('.msg:has-text("Will fail") [aria-label="Send again"]')
await page.waitForSelector('.msg:has-text("Will fail") .ticks.sent')
const again = (await calls('message.send')).slice(-2).map((c) => c.id)
if (again[0] !== again[1]) fail('send again used a new id: ' + again)

// A text that fails after the chat is left: a toast, and it is still there (not sent) on return.
await page.evaluate(() => ((window.__sendSlow = 400), (window.__sendFail = true)))
await page.click(compose)
await page.keyboard.type('Gone while away')
await page.keyboard.press('Enter')
await page.click('[aria-label="Back"]')
await page.waitForSelector('.toast >> text=/Not sent to Acme team/')
await page.click('.chat-item >> text=Acme team')
await page.waitForTimeout(400)
if (!(await page.isVisible('.msg:has-text("Gone while away") .ticks.error'))) fail('failed text lost after leaving the chat')
// Failed in the chat, then out and back: the bubble stays, with "Send again".
await page.evaluate(() => ((window.__sendSlow = 0), (window.__sendFail = true)))
await page.click(compose)
await page.keyboard.type('Failed here')
await page.keyboard.press('Enter')
await page.waitForSelector('.msg:has-text("Failed here") .ticks.error')
await page.click('[aria-label="Back"]')
await page.click('.chat-item >> text=Acme team')
await page.waitForTimeout(400)
if (!(await page.isVisible('.msg:has-text("Failed here") .ticks.error'))) fail('failed text lost after out and back')
// Sent while away: it shows on return (not hidden by the cache's copy).
await page.evaluate(() => (window.__sendSlow = 600))
await page.click(compose)
await page.keyboard.type('Sent while away')
await page.keyboard.press('Enter')
await page.click('[aria-label="Back"]')
await page.click('.chat-item >> text=Acme team')
await page.waitForSelector('.msg:has-text("Sent while away") .ticks.sent', { timeout: 5000 })
await page.evaluate(() => (window.__sendSlow = 0))
for (const t of ['Gone while away', 'Failed here']) {
  await page.hover(`.msg >> text=${t}`)
  await page.click(`.msg:has-text("${t}") [aria-label="Remove (not sent)"]`)
}
if (await page.isVisible('.msg >> text=Failed here')) fail('remove did not take the failed text away')
await page.click(compose)

// Edit: ArrowUp in the empty box edits my last message.
await page.keyboard.press('ArrowUp')
if (!(await page.isVisible('text=Edit message'))) fail('ArrowUp did not start an edit')
await page.keyboard.press('End')
await page.keyboard.type('!')
await page.keyboard.press('Enter')
await page.waitForTimeout(150)
if ((await calls('message.edit')).at(-1)?.text !== 'Sent while away!') fail('edit: ' + JSON.stringify(await calls('message.edit')))

// A picture in the box is a small square that opens big; another file is a card.
await page.evaluate(async () => {
  const c = document.createElement('canvas')
  c.width = 120
  c.height = 80
  const g = c.getContext('2d')
  g.fillStyle = '#1fa855'
  g.fillRect(0, 0, 120, 80)
  g.fillStyle = '#f5c542'
  g.fillRect(20, 20, 50, 40)
  const blob = await new Promise((r) => c.toBlob(r, 'image/png'))
  const d = new DataTransfer()
  d.items.add(new File([blob], 'board.png', { type: 'image/png' }))
  d.items.add(new File(['a,b'], 'numbers.csv', { type: 'text/csv' }))
  document.querySelector('[data-k="body"]').dispatchEvent(new DragEvent('drop', { dataTransfer: d, bubbles: true, cancelable: true }))
})
await page.waitForSelector('.tile-open img')
const tileW = await page.locator('.tile-open img').evaluate((i) => new Promise((r) => (i.complete ? r(i.naturalWidth) : (i.onload = () => r(i.naturalWidth)))))
if (tileW !== 120) fail('the picture preview did not draw: ' + tileW)
if (!((await page.textContent('.file-card')) ?? '').includes('numbers.csv')) fail('no card for the csv')
await snap('6a-attach-preview')
await page.click('[aria-label="Preview board.png"]')
await page.waitForSelector('.lightbox img.lightbox-img')
await snap('6a-attach-big')
await page.keyboard.press('Escape')
await page.waitForSelector('.lightbox', { state: 'detached' })
await page.hover('.tile:has([aria-label="Preview board.png"])')
await page.click('[aria-label="Remove board.png"]')
await page.hover('.file-card')
await page.click('[aria-label="Remove numbers.csv"]')
if (await page.isVisible('.tiles')) fail('files left in the box after removing them')

// Attach: a 100 KB file goes in pieces under Orca's request cap, with the caption.
await page.setInputFiles('[data-k="file-input"]', { name: 'notes.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(100_000, 7) })
await page.waitForSelector('.file-card')
await snap('6-attach')
await page.fill(compose, 'the notes')
await page.keyboard.press('Enter')
await page.waitForTimeout(400)
const up = await page.evaluate(() => window.__uploaded)
if (!up || up.bytes !== 100_000 || up.parts !== 3 || up.caption !== 'the notes' || up.name !== 'notes.bin') fail('upload: ' + JSON.stringify(up))

// Voice: the empty box shows the microphone; recording shows the bar, Esc throws it away,
// a second recording is sent as a voice message.
await page.fill(compose, '')
await page.click('[aria-label="Record a voice message"]')
await page.waitForSelector('.rec-dot.on')
await page.waitForTimeout(700)
await snap('6b-recording')
if (await page.isVisible(compose)) fail('message box shown while recording')
await page.keyboard.press('Escape')
await page.waitForTimeout(150)
if ((await calls('voice.stop')).at(-1)?.send !== false) fail('Esc did not throw the recording away')
await page.click('[aria-label="Record a voice message"]')
await page.waitForSelector('.rec-dot.on')
await page.click('[aria-label="Send voice message"]')
await page.waitForTimeout(250)
if ((await calls('voice.stop')).at(-1)?.send !== true) fail('voice not sent')
if ((await page.locator('.msg.mine .player').count()) < 1) fail('sent voice not shown')
await page.keyboard.type('x')
if (!(await page.isVisible('[aria-label="Send"]'))) fail('typing did not bring back the send button')
await page.fill(compose, '')

// Orca's rate limit: with the frame refusing past 6 requests in 10 s, an 8-piece upload arrives
// (the panel waits and tries again) and no "too many messages" shows.
await page.evaluate(() => {
  window.__sent = []
  window.__limit = 6
})
await page.setInputFiles('[data-k="file-input"]', { name: 'big.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(350_000, 1) })
await page.waitForSelector('.file-card')
await page.keyboard.press('Enter')
await page.waitForFunction(() => window.__uploaded?.name === 'big.bin', null, { timeout: 45_000 })
if ((await page.evaluate(() => window.__uploaded.bytes)) !== 350_000) fail('rate-limited upload lost bytes')
if (!(await page.evaluate(() => window.__refused > 0))) fail('the test limit was never hit')
if (await page.isVisible('text=too many messages')) fail('rate limit shown to the user')
await page.evaluate(() => (window.__limit = 600))

// A new message arrives while the chat is open: it shows and the chat is read.
const readsBefore = (await calls('chat.read')).length
await page.evaluate(() => window.__incoming('Great, thanks!'))
await page.waitForSelector('text=Great, thanks!')
// Reads go at most once every 3 s.
await page.waitForTimeout(3200)
if ((await calls('chat.read')).length <= readsBefore) fail('new message not marked read')

// Group info: members with admins first.
await page.click('.chat-head')
await page.waitForSelector('.group-info')
await snap('7-group-info')
const members = await page.locator('.member-name').allTextContents()
if (members[0] !== 'You' && members[0] !== 'Robin Vale') fail('members order: ' + members.join('|'))
await page.click('text=Back to chat')

// Search: Ctrl+F opens it, a hit opens its chat at the message.
await page.keyboard.press('Control+f')
await page.waitForSelector('[aria-label="Search messages"]')
await page.keyboard.type('sofi')
await page.waitForSelector('.section-title >> text=Chats')
await page.fill('[aria-label="Search messages"]', '')
await page.keyboard.type('free tomorrow')
await page.waitForSelector('.section-title >> text=Messages')
await snap('8-search')
await page.click('.hit >> text=Are you free tomorrow?')
await page.waitForSelector('.msg.found >> text=Are you free tomorrow?')

// Hover takes the keyboard but never into the message box.
await page.evaluate(() => {
  Object.defineProperty(document, 'hasFocus', { value: () => false, configurable: true })
  document.querySelector('[aria-label="Message"]').focus()
  document.activeElement.blur()
  document.documentElement.dispatchEvent(new PointerEvent('pointerenter'))
})
await page.waitForTimeout(400)
const active = await page.evaluate(() => document.activeElement?.id || document.activeElement?.getAttribute('aria-label'))
if (active !== 'root') fail('hover focus went to ' + active)

// A chat remembered under its LID opens under the phone number, and new messages reach it.
await nextKept({ nav: { acct: 'a1', chat: '888000@lid' } })
await page.reload()
await page.waitForSelector('text=Are you free tomorrow?')
await page.waitForTimeout(400)
const nav = (await getKept()).nav?.chat
if (nav !== '15550000002@s.whatsapp.net') fail('LID chat not moved to the phone id: ' + nav)
// Its draft, kept under the LID, moves with it and shows in the box.
await nextKept({ nav: { acct: 'a1', chat: '888000@lid' }, drafts: [['a1/888000@lid', { text: 'Draft written on the LID' }]] })
await page.reload()
await page.waitForSelector('text=Are you free tomorrow?')
await page.waitForTimeout(400)
if ((await page.inputValue(compose)) !== 'Draft written on the LID') fail('LID draft not in the box after the move: ' + (await page.inputValue(compose)))
const lidDrafts = (await getKept()).drafts
if (JSON.stringify(lidDrafts) !== JSON.stringify([['a1/15550000002@s.whatsapp.net', { text: 'Draft written on the LID' }]])) fail('LID draft not moved: ' + JSON.stringify(lidDrafts))
await page.fill(compose, '')

// Search: a new query cancels the one before.
await page.keyboard.press('Control+f')
await page.waitForSelector('[aria-label="Search messages"]')
await page.fill('[aria-label="Search messages"]', 'cert')
await page.keyboard.press('Enter')
await page.waitForSelector('.hit')

// Notifications: a click (notify.open) opens the chat at the message; so does a target left
// pending by Orca's notification when the panel starts.
await page.keyboard.press('Escape')
const pendingBefore = (await calls('notify.pending')).length
await page.evaluate(() => window.__emit('notify.open', { target: { acct: 'a1', chat: '120363000000000001@g.us', id: 'g4' } }))
await page.waitForSelector('text=Screenshot of the error')
if (!(await page.isVisible('.msg.found'))) fail('notify.open did not open the group at the message')
// The click clears the copy waiting in the worker.
if ((await calls('notify.pending')).length <= pendingBefore) fail('notify.open did not clear the pending target')
// While a message is being written, a click leaves the chat alone.
await page.fill(compose, 'half a sentence')
await page.evaluate(() => window.__emit('notify.open', { target: { acct: 'a1', chat: '15550000002@s.whatsapp.net', id: 'r1' } }))
await page.waitForTimeout(300)
if ((await page.inputValue(compose)) !== 'half a sentence' || (await page.isVisible('text=Are you free tomorrow?'))) fail('notify.open navigated away from a message being written')
await page.fill(compose, '')
await nextKept({ nav: { acct: 'a1', chat: null } })
await page.evaluate(() => sessionStorage.setItem('pendingTarget', '1'))
await page.addInitScript(() => {
  if (sessionStorage.getItem('pendingTarget')) {
    sessionStorage.removeItem('pendingTarget')
    window.__pending = { acct: 'a1', chat: '15550000003@s.whatsapp.net', id: 'f1' }
  }
})
await page.reload()
await page.waitForSelector('text=Thanks for the review!')
if ((await calls('notify.pending')).length < 1) fail('panel did not ask for a pending target')

// Videos: a fixed width (not the thumbnail's), the length on one line; a video message is a circle.
await page.evaluate(() => window.__emit('notify.open', { target: { acct: 'a1', chat: '15550000002@s.whatsapp.net', id: 'r3' } }))
await page.waitForSelector('.picture.clip.round')
const clips = await page.evaluate(() =>
  [...document.querySelectorAll('.picture.clip')].map((b) => {
    const info = b.querySelector('.clip-info').getBoundingClientRect()
    return { w: Math.round(b.getBoundingClientRect().width), h: Math.round(b.getBoundingClientRect().height), round: b.classList.contains('round'), lines: Math.round(info.height / 16), text: b.querySelector('.clip-info').textContent }
  })
)
const [plain, note] = clips
if (!plain || plain.w < 200 || plain.round || plain.lines !== 1 || plain.text !== '0:10 · 1.8 MB') fail('video look: ' + JSON.stringify(plain))
if (!note || !note.round || note.w !== note.h || note.w < 180 || note.text !== '0:06 · 1.0 MB') fail('video message look: ' + JSON.stringify(note))
await page.locator('.picture.clip.round').scrollIntoViewIfNeeded()
await snap('9-videos')
await page.click('.picture.clip.round')
await page.waitForSelector('.round-video video')
await snap('9b-video-message')

// A chat seen before shows at once from the panel's memory while the worker's copy loads.
await page.click('[aria-label="Back"]')
await page.waitForSelector('.chat-item >> text=Sofia')
await page.evaluate(() => {
  const real = window.orca.plugin.request
  window.orca.plugin.request = (name, input) => (name === 'messages.load' ? new Promise((r) => setTimeout(r, 1500)).then(() => real(name, input)) : real(name, input))
})
await page.click('.chat-item >> text=Sofia')
await page.waitForTimeout(300)
if (!(await page.isVisible('text=Thanks for the review!'))) fail('a chat seen before did not show at once')
if (await page.isVisible('.messages .skeleton')) fail('a chat seen before showed the loading rows')
await page.waitForTimeout(1500)
if (!(await page.isVisible('text=Thanks for the review!'))) fail('the cached chat lost its messages after the load')
await page.click('[aria-label="Back"]')
// Cleared meanwhile (on the phone): the worker's copy replaces what the cache showed.
await page.evaluate(() => (history['15550000003@s.whatsapp.net'] = [msg('f2', '15550000003@s.whatsapp.net', 1, 'Starting over')]))
await page.click('.chat-item >> text=Sofia')
await page.waitForSelector('.msg >> text=Starting over')
if (await page.isVisible('.msg >> text=Thanks for the review!')) fail('a message gone from the chat stayed from the cache')
await page.click('[aria-label="Back"]')

// Hundreds of chats: the first rows are drawn, more as the list scrolls; search looks at all.
await page.evaluate(() => {
  window.__manyChats = 400
  window.__emit('chats.changed', { acct: 'a1' })
})
await page.waitForSelector('.chat-item >> text=Contact 0')
const drawnRows = () => page.locator('.chat-item').count()
const first = await drawnRows()
if (first < 100 || first > 200) fail('rows drawn at first: ' + first)
for (let i = 0; i < 5; i++) {
  await page.evaluate(() => {
    const b = document.querySelector('[data-k="body"]')
    b.scrollTop = b.scrollHeight
  })
  await page.waitForTimeout(150)
}
if ((await drawnRows()) < 400) fail('rows did not grow on scroll: ' + (await drawnRows()))
await page.fill('[aria-label="Search chats"]', 'Contact 399')
await page.waitForSelector('.chat-item >> text=Contact 399')
await page.fill('[aria-label="Search chats"]', '')

// Back from another panel (a reload here): the same chat, its draft and its reply, and the list
// never drawn in between.
await page.addInitScript(() => {
  new MutationObserver(() => {
    if (document.querySelector('.chat-item')) window.__sawHome = true
  }).observe(document, { subtree: true, childList: true })
})
await page.reload()
await page.waitForSelector('.chat-item >> text=Robin Vale')
await page.click('.chat-item >> text=Robin Vale')
await page.waitForSelector('text=Are you free tomorrow?')
await page.fill(compose, 'A draft that must come back')
await nextKept({ reply: { acct: 'a1', chat: '15550000002@s.whatsapp.net', id: 'r1' } })
await page.reload()
await page.waitForSelector('text=Are you free tomorrow?')
await page.waitForTimeout(300)
if ((await page.inputValue(compose)) !== 'A draft that must come back') fail('draft not back after reload: ' + (await page.inputValue(compose)))
if (await page.evaluate(() => window.__sawHome)) fail('the chat list showed before the kept chat')
if (!(await page.isVisible('.compose-bar >> text=Reply to'))) fail('reply target not back after reload')
await snap('9-restored')
const keptNow = await getKept()
if (keptNow.drafts?.length !== 1 || keptNow.drafts[0][0] !== 'a1/15550000002@s.whatsapp.net') fail('kept drafts: ' + JSON.stringify(keptNow.drafts))
// Sent: the draft and the reply are no longer kept.
await page.keyboard.press('Enter')
await page.waitForSelector('.msg >> text=A draft that must come back')
await page.waitForTimeout(400)
const afterSend = await getKept()
if (afterSend.drafts || afterSend.reply) fail('draft or reply still kept after send: ' + JSON.stringify(afterSend))
// Another chat's draft stays while this one is open; switching back shows it.
await page.fill(compose, 'Second draft')
await page.click('[aria-label="Back"]')
await page.click('.chat-item >> text=Sofia')
await page.waitForSelector('text=Thanks for the review!')
if ((await page.inputValue(compose)) !== '') fail('draft shown in the wrong chat')
await page.click('[aria-label="Back"]')
await page.click('.chat-item >> text=Robin Vale')
if ((await page.inputValue(compose)) !== 'Second draft') fail('draft not back on switching chats')
// A kept chat that is gone (unknown, no messages): the list, without an error.
await nextKept({ nav: { acct: 'a1', chat: '15559999999@s.whatsapp.net' } })
await page.reload()
await page.waitForSelector('.chat-item >> text=Acme team')
await page.waitForTimeout(300)
if (await page.isVisible('.error-text')) fail('error shown for a gone chat')
if ((await getKept()).nav?.chat) fail('gone chat still kept')
// A kept account that is gone: the first account's list.
await nextKept({ nav: { acct: 'gone', chat: '15550000002@s.whatsapp.net' } })
await page.reload()
await page.waitForSelector('.chat-item >> text=Acme team')
if (await page.isVisible('.error-text')) fail('error shown for a gone account')

// The first read of the kept parts slower than the wait, or failing: the drafts typed meanwhile
// join the saved ones, they do not write over them.
for (const once of ['4000', 'fail']) {
  await nextKept({ nav: { acct: 'a1', chat: null }, drafts: [['a1/15550000077@s.whatsapp.net', { text: 'Saved before' }]] })
  await page.evaluate((o) => sessionStorage.setItem('keptGetOnce', o), once)
  await page.reload()
  await page.waitForSelector('.chat-item >> text=Robin Vale', { timeout: 10_000 })
  await page.click('.chat-item >> text=Robin Vale')
  await page.waitForSelector('text=Are you free tomorrow?')
  await page.fill(compose, 'Typed meanwhile')
  // The read comes in (or is tried again with the next write), then one more key.
  await page.waitForTimeout(1500)
  await page.press(compose, 'End')
  await page.keyboard.type('.')
  await page.waitForTimeout(400)
  const d = JSON.stringify((await getKept()).drafts)
  if (d !== JSON.stringify([['a1/15550000077@s.whatsapp.net', { text: 'Saved before' }], ['a1/15550000002@s.whatsapp.net', { text: 'Typed meanwhile.' }]])) fail(`drafts after a ${once} first read: ${d}`)
  await page.fill(compose, '')
}

// The read fails (twice: the first retry too, about 3 s in all) and the stored draft is on the chat
// opened meanwhile: when the retry comes in, the empty box shows it, and Back keeps it.
await nextKept({ nav: { acct: 'a1', chat: null }, drafts: [['a1/15550000002@s.whatsapp.net', { text: 'Stored on this chat' }]] })
await page.evaluate(() => sessionStorage.setItem('keptGetOnce', 'fail2'))
await page.reload()
await page.waitForSelector('.chat-item >> text=Robin Vale', { timeout: 10_000 })
await page.click('.chat-item >> text=Robin Vale')
await page.waitForSelector('text=Are you free tomorrow?')
if ((await page.inputValue(compose)) !== '') fail('box not empty before the late read: ' + (await page.inputValue(compose)))
try {
  await page.waitForFunction((sel) => document.querySelector(sel)?.value === 'Stored on this chat', compose, { timeout: 8000 })
} catch {
  fail('late draft not in the box: ' + (await page.inputValue(compose)))
}
await page.waitForTimeout(400)
const lateKept = JSON.stringify((await getKept()).drafts)
if (lateKept !== JSON.stringify([['a1/15550000002@s.whatsapp.net', { text: 'Stored on this chat' }]])) fail('late draft not written: ' + lateKept)
await page.click('[aria-label="Back"]')
await page.click('.chat-item >> text=Robin Vale')
await page.waitForSelector('text=Are you free tomorrow?')
if ((await page.inputValue(compose)) !== 'Stored on this chat') fail('late draft lost after Back: ' + (await page.inputValue(compose)))
await page.fill(compose, '')

if (errors.length) fail('page errors: ' + errors.join(' | '))
console.log(process.exitCode ? 'DONE with failures' : 'ALL OK')
await browser.close()
