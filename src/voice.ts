// Voice messages from this computer: a macOS microphone recording (WAV), read as samples that
// voice-encode.ts turns into what WhatsApp's phones record. Orca's panel frame gets no microphone,
// so the worker records, through a small JavaScript for Automation script (AVFoundation) run by osascript.
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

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

/** True when a recording holds no sound (a microphone macOS gave only silence). */
export function isSilent(samples: Float32Array): boolean {
  let sum = 0
  for (const v of samples) sum += v * v
  return Math.sqrt(sum / Math.max(1, samples.length)) < 1e-4
}

// ---------- recording (macOS) ----------

/** Records to a 48 kHz mono 16-bit WAV until the stop file appears; prints levels (dB) on stderr. */
const RECORDER = `
ObjC.import('Foundation')
ObjC.import('AVFoundation')
// A class of AVFoundation: from the bridge when it names it, else by its name at run time (some
// macOS versions bridge the framework without its classes, and $.AVCaptureDevice is undefined).
function cls(name) {
  if ($[name] !== undefined) return $[name]
  $.NSBundle.bundleWithPath('/System/Library/Frameworks/AVFoundation.framework').load
  const c = $.NSClassFromString(name)
  return c && !c.isNil() ? c : null
}
function run(argv) {
  const out = argv[0], stopFile = argv[1], maxSeconds = Number(argv[2])
  // 'soun' is AVMediaTypeAudio. 2 = denied, 1 = restricted: recording would only give silence.
  // Unknown (no class): the recorder below says so if it cannot record.
  const Capture = cls('AVCaptureDevice')
  const allowed = Capture ? Capture.authorizationStatusForMediaType('soun') : 3
  if (allowed === 1 || allowed === 2) return 'ERROR no microphone permission'
  const Recorder = cls('AVAudioRecorder')
  if (!Recorder) return 'ERROR this Mac does not give the recorder to scripts'
  const settings = $.NSMutableDictionary.alloc.init
  settings.setObjectForKey($.NSNumber.numberWithUnsignedInt(1819304813), 'AVFormatIDKey')
  settings.setObjectForKey($.NSNumber.numberWithDouble(48000), 'AVSampleRateKey')
  settings.setObjectForKey($.NSNumber.numberWithInt(1), 'AVNumberOfChannelsKey')
  settings.setObjectForKey($.NSNumber.numberWithInt(16), 'AVLinearPCMBitDepthKey')
  settings.setObjectForKey($.NSNumber.numberWithBool(false), 'AVLinearPCMIsFloatKey')
  settings.setObjectForKey($.NSNumber.numberWithBool(false), 'AVLinearPCMIsBigEndianKey')
  const error = Ref()
  const rec = Recorder.alloc.initWithURLSettingsError($.NSURL.fileURLWithPath(out), settings, error)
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
