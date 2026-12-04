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
// The bundled voice encoder (plain JS Opus, only in the encoding thread's bundle) works outside the build folder.
const tone = Float32Array.from({ length: 48000 }, (_, i) => Math.sin(i / 10) * 0.3)
const { encodeVoice } = await import(new URL('../dist/voice-worker.mjs', import.meta.url))
const voice = encodeVoice(tone, 48000)
console.log('voice', voice.audio.toString('ascii', 0, 4), voice.seconds, 's', voice.waveform.length, 'bars')
// The same in the bundled encoding thread, as the worker runs it.
const { Worker } = await import('node:worker_threads')
const threaded = await new Promise((resolve, reject) => {
  const w = new Worker(new URL('../dist/voice-worker.mjs', import.meta.url))
  w.once('message', (m) => (w.terminate(), resolve(m)))
  w.once('error', reject)
  w.postMessage({ samples: tone, rate: 48000 })
})
console.log('voice thread', threaded.ok, Buffer.from(threaded.audio).toString('ascii', 0, 4), threaded.seconds, 's')
await mod.deactivate()
console.log('logs', f.logs)
process.exit(0)
