// Voice messages from this computer: a macOS microphone recording (WAV) becomes what WhatsApp's
// phones record, Ogg Opus with the loudness bars. Orca's panel frame gets no microphone, so the
// worker records, through a small JavaScript for Automation script (AVFoundation) run by osascript.
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
// Its plain JavaScript build ({ wasm: false }) bundles without a .wasm file.
import OpusScript from 'opusscript'

const RATE = 48000
const FRAME = 960 // 20 ms at 48 kHz
const BARS = 64

/** Mono samples (-1..1) and their rate, from a 16-bit PCM WAV file. */
export function parseWav(buf: Buffer): { rate: number; samples: Float32Array } {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Not a WAV recording')
  let o = 12
  let rate = 0
  let channels = 1
  let bits = 16
  let data: Buffer | null = null
  while (o + 8 <= buf.length) {
    const id = buf.toString('ascii', o, o + 4)
    const n = buf.readUInt32LE(o + 4)
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(o + 10)
      rate = buf.readUInt32LE(o + 12)
      bits = buf.readUInt16LE(o + 22)
    }
    if (id === 'data') data = buf.subarray(o + 8, Math.min(buf.length, o + 8 + n))
    o += 8 + n + (n & 1)
  }
  if (!data || !rate || bits !== 16 || channels < 1) throw new Error('The recording is not 16-bit PCM')
  const frames = Math.floor(data.length / 2 / channels)
  const samples = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    let v = 0
    for (let c = 0; c < channels; c++) v += data.readInt16LE((i * channels + c) * 2)
    samples[i] = v / channels / 32768
  }
  return { rate, samples }
}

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

/** True when a recording holds no sound (a microphone macOS gave only silence). */
export function isSilent(samples: Float32Array): boolean {
  let sum = 0
  for (const v of samples) sum += v * v
  return Math.sqrt(sum / Math.max(1, samples.length)) < 1e-4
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

// ---------- recording (macOS) ----------

/** Records to a 48 kHz mono 16-bit WAV until the stop file appears; prints levels (dB) on stderr. */
const RECORDER = `
ObjC.import('Foundation')
ObjC.import('AVFoundation')
function run(argv) {
  const out = argv[0], stopFile = argv[1], maxSeconds = Number(argv[2])
  // 'soun' is AVMediaTypeAudio. 2 = denied, 1 = restricted: recording would only give silence.
  const allowed = $.AVCaptureDevice.authorizationStatusForMediaType('soun')
  if (allowed === 1 || allowed === 2) return 'ERROR no microphone permission'
  const settings = $.NSMutableDictionary.alloc.init
  settings.setObjectForKey($.NSNumber.numberWithUnsignedInt(1819304813), 'AVFormatIDKey')
  settings.setObjectForKey($.NSNumber.numberWithDouble(48000), 'AVSampleRateKey')
  settings.setObjectForKey($.NSNumber.numberWithInt(1), 'AVNumberOfChannelsKey')
  settings.setObjectForKey($.NSNumber.numberWithInt(16), 'AVLinearPCMBitDepthKey')
  settings.setObjectForKey($.NSNumber.numberWithBool(false), 'AVLinearPCMIsFloatKey')
  settings.setObjectForKey($.NSNumber.numberWithBool(false), 'AVLinearPCMIsBigEndianKey')
  const error = Ref()
  const rec = $.AVAudioRecorder.alloc.initWithURLSettingsError($.NSURL.fileURLWithPath(out), settings, error)
  if (!rec || rec.isNil()) return 'ERROR could not open the microphone'
  rec.setMeteringEnabled(true)
  if (!rec.record) return 'ERROR no microphone permission'
  const files = $.NSFileManager.defaultManager
  const started = Date.now()
  while (!files.fileExistsAtPath(stopFile) && (Date.now() - started) / 1000 < maxSeconds) {
    delay(0.1)
    rec.updateMeters
    console.log('L ' + rec.averagePowerForChannel(0))
  }
  rec.stop
  return 'OK'
}
`

export type Recording = {
  id: string
  /** Stops and answers the WAV bytes. */
  stop(): Promise<Buffer>
  /** Stops and throws the recording away. */
  cancel(): Promise<void>
}

/** Starts the microphone. `level` gets 0-1 a few times a second. Max 15 minutes, as WhatsApp. */
export async function record(dir: string, id: string, level: (v: number) => void, ended: (error: string | null) => void): Promise<Recording> {
  if (process.platform !== 'darwin') throw Object.assign(new Error('Recording voice messages works on macOS only.'), { code: 'unavailable' })
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const wav = join(dir, `${id}.wav`)
  const stopFile = join(dir, `${id}.stop`)
  await rm(stopFile, { force: true })
  const child: ChildProcess = spawn('osascript', ['-l', 'JavaScript', '-e', RECORDER, wav, stopFile, '900'], { stdio: ['ignore', 'pipe', 'pipe'] })
  // A missing osascript fails here, not later.
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  let out = ''
  let err = ''
  let partial = ''
  child.stdout?.on('data', (d) => (out += String(d)))
  child.stderr?.on('data', (d) => {
    // Lines can arrive cut in two: only whole lines are read.
    const text = partial + String(d)
    const lines = text.split('\n')
    partial = lines.pop() ?? ''
    for (const line of lines) {
      const m = /^L (-?[\d.]+|-inf)/.exec(line.trim())
      if (m) level(m[1] === '-inf' ? 0 : Math.max(0, Math.min(1, (Number(m[1]) + 50) / 50)))
      else if (line.trim()) err += line + '\n'
    }
  })
  const done = new Promise<string | null>((resolve) => {
    child.on('error', (e) => resolve(e.message))
    child.on('exit', (code) => resolve(out.startsWith('OK') ? null : out.replace(/^ERROR /, '').trim() || err.trim().slice(0, 300) || `the recorder stopped (${code})`))
  })
  void done.then((e) => ended(e))
  const finish = async () => {
    await writeFile(stopFile, '')
    const killer = setTimeout(() => child.kill('SIGKILL'), 5000)
    const e = await done
    clearTimeout(killer)
    await rm(stopFile, { force: true })
    return e
  }
  return {
    id,
    async stop() {
      const e = await finish()
      try {
        if (e) throw new Error(e)
        return await readFile(wav)
      } finally {
        await rm(wav, { force: true })
      }
    },
    async cancel() {
      await finish()
      await rm(wav, { force: true })
    }
  }
}
