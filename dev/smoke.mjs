// Live check against WhatsApp: starts the built worker and waits for a link QR. Never links.
import { fakeOrca } from './fake-orca.mjs'
const mod = await import(new URL('../dist/worker.mjs', import.meta.url))
const f = fakeOrca()
mod.default(f.orca)
const got = new Promise((resolve, reject) => {
  f.on((e, p) => {
    if (e === 'link.update' && p.qr) resolve(p)
    if (e === 'link.update' && (p.status === 'failed' || p.status === 'expired')) reject(new Error(p.error || p.status))
  })
  setTimeout(() => reject(new Error('no QR in 30 s')), 30_000)
})
const { linkId } = await f.request('link.start', {})
const u = await got
console.log('QR', u.qr.size, 'x', u.qr.size, 'linkId', linkId === u.linkId)
await f.request('link.cancel', { linkId })
await mod.deactivate()
console.log('logs', f.logs)
process.exit(0)
