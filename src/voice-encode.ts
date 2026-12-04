// A recording to what WhatsApp's phones send: Ogg Opus with the loudness bars. Its own module, so
// the Opus encoder is bundled only into the encoding thread (voice-worker), not the main worker.
// Its plain JavaScript build ({ wasm: false }) bundles without a .wasm file.
import OpusScript from 'opusscript'

const RATE = 48000
const FRAME = 960 // 20 ms at 48 kHz
const BARS = 64

function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return samples
  const ratio = from / to
  const out = new Float32Array(Math.floor(samples.length / ratio))
  for (let i = 0; i < out.length; i++) {
    const x = i * ratio
    const j = Math.floor(x)
    const t = x - j
    out[i] = samples[j] * (1 - t) + (samples[j + 1] ?? 0) * t
  }
  return out
}

/** 64 loudness bars (0-100), as WhatsApp draws a voice message. */
export function waveform(samples: Float32Array): Uint8Array {
  const out = new Uint8Array(BARS)
  const per = Math.max(1, Math.floor(samples.length / BARS))
  const rms: number[] = []
  for (let b = 0; b < BARS; b++) {
    let sum = 0
    const start = b * per
    const end = Math.min(samples.length, start + per)
    for (let i = start; i < end; i++) sum += samples[i] * samples[i]
    rms.push(end > start ? Math.sqrt(sum / (end - start)) : 0)
  }
  const peak = Math.max(...rms, 1e-6)
  rms.forEach((v, i) => (out[i] = Math.round((v / peak) * 100)))
  return out
}

const CRC = new Uint32Array(256).map((_, i) => {
  let r = i << 24
  for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1
  return r >>> 0
})
function crc(b: Buffer): number {
  let c = 0
  for (const x of b) c = ((c << 8) ^ CRC[((c >>> 24) ^ x) & 255]) >>> 0
  return c
}

/** Opus packets into an Ogg stream (RFC 7845): head, tags, then one packet per page. */
function ogg(packets: Buffer[], inputRate: number): Buffer {
  const serial = (Math.random() * 0xffffffff) >>> 0
  let seq = 0
  const page = (body: Buffer, granule: number, flag: number) => {
    const segs: number[] = []
    let left = body.length
    while (left >= 255) {
      segs.push(255)
      left -= 255
    }
    segs.push(left)
    const h = Buffer.alloc(27 + segs.length)
    h.write('OggS')
    h[5] = flag
    h.writeBigInt64LE(BigInt(granule), 6)
    h.writeUInt32LE(serial, 14)
    h.writeUInt32LE(seq++, 18)
    h[26] = segs.length
    segs.forEach((s, i) => (h[27 + i] = s))
    const p = Buffer.concat([h, body])
    p.writeUInt32LE(crc(p), 22)
    return p
  }
  const head = Buffer.alloc(19)
  head.write('OpusHead')
  head[8] = 1
  head[9] = 1
  head.writeUInt16LE(312, 10)
  head.writeUInt32LE(inputRate, 12)
  const vendor = 'whatsapp-orca'
  const tags = Buffer.alloc(8 + 4 + vendor.length + 4)
  tags.write('OpusTags')
  tags.writeUInt32LE(vendor.length, 8)
  tags.write(vendor, 12)
  const pages = [page(head, 0, 2), page(tags, 0, 0)]
  packets.forEach((p, i) => pages.push(page(p, 312 + (i + 1) * FRAME, i === packets.length - 1 ? 4 : 0)))
  return Buffer.concat(pages)
}

/** A recording to a WhatsApp voice message: Ogg Opus, its length and its bars. */
export function encodeVoice(samples: Float32Array, rate: number): { audio: Buffer; seconds: number; waveform: Uint8Array } {
  const pcm = resample(samples, rate, RATE)
  const enc = new OpusScript(RATE, 1, OpusScript.Application.VOIP, { wasm: false })
  try {
    enc.encoderCTL(4002, 32000) // OPUS_SET_BITRATE_REQUEST: 32 kbit/s, plenty for speech
    const packets: Buffer[] = []
    const frame = Buffer.alloc(FRAME * 2)
    for (let i = 0; i < pcm.length; i += FRAME) {
      frame.fill(0)
      for (let j = 0; j < FRAME && i + j < pcm.length; j++) frame.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm[i + j] * 32767))), j * 2)
      packets.push(Buffer.from(enc.encode(frame, FRAME)))
    }
    return { audio: ogg(packets, rate), seconds: Math.max(1, Math.round(pcm.length / RATE)), waveform: waveform(pcm) }
  } finally {
    enc.delete()
  }
}
