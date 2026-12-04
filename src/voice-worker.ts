// Encodes a voice message in a thread of its own: 15 minutes of audio take some seconds, and the
// worker's own thread must keep serving the panel and WhatsApp meanwhile.
import { parentPort } from 'node:worker_threads'
import { encodeVoice } from './voice-encode.ts'

/** For the bundle check (dev/smoke.mjs): the encoder as bundled, imported outside a thread. */
export { encodeVoice }

parentPort?.on('message', (job: { samples: Float32Array; rate: number }) => {
  try {
    const v = encodeVoice(job.samples, job.rate)
    parentPort!.postMessage({ ok: true, audio: v.audio, seconds: v.seconds, waveform: v.waveform })
  } catch (e) {
    parentPort!.postMessage({ ok: false, error: (e as Error).message })
  }
})
