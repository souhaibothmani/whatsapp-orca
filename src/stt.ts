// Voice message transcription on this computer. The runtime (ONNX Runtime WebAssembly, 14 MB) and
// the Whisper model (large-v3-turbo, 8-bit, about 1.1 GB) download on the first use, to the plugin's data folder; the
// runtime files are checked against fixed hashes, the model is fixed to one revision.
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'

/** Must be the version the worker bundle carries (package.json pins it through transformers). */
const ORT_VERSION = '1.31.0-dev.20260914-8d85527a0'
const RUNTIME: Record<string, string> = {
  'ort-wasm-simd-threaded.mjs': 'c57ca56328877353a575e51bbca6f18450027d6c9bf2307a2cb2c41363b4de9f',
  'ort-wasm-simd-threaded.wasm': '06ba057753da3847e4c24f02d91ab133455b0817c69a44993a9a53a2146df9e3'
}
// large-v3-turbo: far better than "small" on Italian and other non-English speech, and its 4-layer
// decoder keeps it quick.
const MODEL = 'onnx-community/whisper-large-v3-turbo'
const REVISION = '360ebcde2559d60bb474678be3c1de9ef347d01a'
/** The model this plugin used before: its files are deleted once, to free the disk. */
const OLD_MODEL = 'onnx-community/whisper-small'
/** 8-bit: on WebAssembly much quicker than 4-bit (about 12 s against 20 s for the encoder here). */
const DTYPE = { encoder_model: 'q8', decoder_model_merged: 'q8' } as const
/** The encoder is most of the time and uses every thread it gets; some stay for the rest of the Mac. */
const THREADS = 6
/** The model leaves memory after this long without a voice message. */
const IDLE_MS = 5 * 60_000

/** Model files a stopped download left half-written (Transformers.js writes `<name>.tmp.<pid>.<n>`). */
async function dropPartial(dir: string): Promise<void> {
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile() && /\.tmp\.\d+\.\w+$/.test(e.name)) await rm(join(e.parentPath ?? (e as { path?: string }).path ?? dir, e.name), { force: true })
  }
}

export type Progress = (stage: 'download' | 'load' | 'transcribe', percent: number | null) => void

export class Transcriber {
  private worker: Worker | null = null
  private idle: NodeJS.Timeout | null = null
  private next = 1
  private jobs = new Map<number, { resolve(t: string): void; reject(e: Error): void; progress: Progress }>()
  private queue: Promise<unknown> = Promise.resolve()
  private runtime: Promise<void> | null = null
  private lastProgress = ''
  private lastStage: string | null = null
  private lastProgressAt = 0

  constructor(
    private readonly root: string,
    private readonly workerUrl: URL,
    private readonly log: (m: string) => void
  ) {}

  private async ensureRuntime(progress: Progress): Promise<void> {
    this.runtime ??= (async () => {
      const dir = join(this.root, 'runtime', ORT_VERSION)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await rm(join(this.root, 'models', ...OLD_MODEL.split('/')), { recursive: true, force: true }).catch(() => undefined)
      await dropPartial(join(this.root, 'models')).catch(() => undefined)
      for (const [name, sha] of Object.entries(RUNTIME)) {
        const path = join(dir, name)
        const have = await readFile(path).catch(() => null)
        if (have && createHash('sha256').update(have).digest('hex') === sha) continue
        progress('download', null)
        const res = await fetch(`https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/${name}`)
        if (!res.ok) throw new Error(`The transcription runtime did not download (${res.status}).`)
        const body = Buffer.from(await res.arrayBuffer())
        if (createHash('sha256').update(body).digest('hex') !== sha) throw new Error('The transcription runtime did not match its expected hash.')
        const tmp = `${path}.tmp`
        await writeFile(tmp, body)
        await rename(tmp, path)
      }
    })()
    this.runtime.catch(() => (this.runtime = null))
    return this.runtime
  }

  private spawn(): Worker {
    if (this.worker) return this.worker
    const w = new Worker(this.workerUrl, {
      workerData: {
        runtimeDir: join(this.root, 'runtime', ORT_VERSION),
        modelsDir: join(this.root, 'models'),
        model: MODEL,
        revision: REVISION,
        dtype: DTYPE,
        threads: Math.max(1, Math.min(THREADS, availableParallelism() - 1))
      }
    })
    w.on('message', (m: { type: string; id?: number; text?: string; message?: string; stage?: 'download' | 'load' | 'transcribe'; percent?: number | null }) => {
      if (m.type === 'log') return this.log(m.message ?? '')
      if (m.type === 'progress') {
        // One event per stage change, or per new percent at most twice a second.
        const key = `${m.stage}/${m.percent}`
        if (key === this.lastProgress || (m.stage === this.lastStage && Date.now() - this.lastProgressAt < 500)) return
        this.lastProgress = key
        this.lastStage = m.stage ?? null
        this.lastProgressAt = Date.now()
        for (const j of this.jobs.values()) j.progress(m.stage!, m.percent ?? null)
      }
      const job = m.id !== undefined ? this.jobs.get(m.id) : undefined
      if (!job) return
      this.jobs.delete(m.id!)
      if (m.type === 'done') job.resolve(m.text ?? '')
      else job.reject(new Error(m.message || 'Transcription failed'))
    })
    const fail = (e: Error) => {
      this.log(`transcription worker stopped: ${e.message}`)
      for (const j of this.jobs.values()) j.reject(e)
      this.jobs.clear()
      if (this.worker === w) this.worker = null
    }
    w.on('error', fail)
    w.on('exit', (code) => {
      if (this.worker === w) this.worker = null
      if (this.jobs.size) fail(new Error(`stopped (${code})`))
    })
    this.worker = w
    return w
  }

  /** One voice message (Ogg Opus) to text; one at a time. */
  transcribe(audio: Buffer, progress: Progress): Promise<string> {
    const run = this.queue.then(async () => {
      if (this.idle) clearTimeout(this.idle)
      await this.ensureRuntime(progress)
      const w = this.spawn()
      const id = this.next++
      try {
        return await new Promise<string>((resolve, reject) => {
          this.jobs.set(id, { resolve, reject, progress })
          w.postMessage({ id, audio: new Uint8Array(audio) })
        })
      } finally {
        this.idle = setTimeout(() => void this.stop(), IDLE_MS)
      }
    })
    this.queue = run.catch(() => undefined)
    return run
  }

  async stop(): Promise<void> {
    if (this.idle) clearTimeout(this.idle)
    this.idle = null
    const w = this.worker
    this.worker = null
    await w?.terminate()
  }

  /** Deletes the downloaded model and runtime. */
  async forget(): Promise<void> {
    await this.stop()
    await rm(join(this.root, 'models'), { recursive: true, force: true })
    await rm(join(this.root, 'runtime'), { recursive: true, force: true })
  }
}
