// Runs in a worker thread: decodes a voice message (Ogg Opus) and transcribes it with Whisper,
// on this computer. ONNX Runtime's WebAssembly build does the work, on a few threads of its own.
import { parentPort, workerData } from 'node:worker_threads'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import * as ort from 'onnxruntime-web'
import { OggOpusDecoder } from 'ogg-opus-decoder'

type Job = { id: number; audio: Uint8Array }
type Data = { runtimeDir: string; modelsDir: string; model: string; revision: string; threads: number }

const data = workerData as Data
const port = parentPort!

type Asr = ((audio: Float32Array, options: Record<string, unknown>) => Promise<{ text: string } | { text: string }[]>) & {
  processor: (audio: Float32Array) => Promise<{ input_features: unknown }>
  model: ((inputs: Record<string, unknown>) => Promise<{ logits: { data: Float32Array; dims: number[] } }>) & {
    generation_config: { decoder_start_token_id: number; lang_to_id: Record<string, number> }
  }
}
let asr: Promise<Asr> | null = null

function load(): Promise<Asr> {
  asr ??= (async () => {
    ort.env.wasm.numThreads = data.threads
    ort.env.wasm.wasmPaths = { mjs: pathToFileURL(`${data.runtimeDir}/ort-wasm-simd-threaded.mjs`).href }
    ort.env.wasm.wasmBinary = await readFile(`${data.runtimeDir}/ort-wasm-simd-threaded.wasm`)
    const { pipeline, env } = await import('@huggingface/transformers')
    env.cacheDir = data.modelsDir
    env.allowLocalModels = false
    const files = new Map<string, number>()
    // Transformers.js reports every piece it reads: thousands for one model. Orca takes 200 events
    // in 10 s, so only a new whole percent, at most twice a second, goes on.
    let lastPct = -1
    let lastAt = 0
    const p = await pipeline('automatic-speech-recognition', data.model, {
      device: 'cpu',
      dtype: 'q8',
      revision: data.revision,
      progress_callback: (e: { status: string; file?: string; loaded?: number; total?: number }) => {
        if (e.status !== 'progress' || !e.file || !e.total) return
        files.set(e.file, (e.loaded ?? 0) / e.total)
        const done = [...files.values()].reduce((a, b) => a + b, 0) / Math.max(files.size, 1)
        const pct = Math.round(done * 100)
        if (pct === lastPct || (Date.now() - lastAt < 500 && pct < 100)) return
        lastPct = pct
        lastAt = Date.now()
        port.postMessage({ type: 'progress', stage: 'download', percent: pct })
      }
    })
    return p as unknown as Asr
  })()
  asr.catch(() => (asr = null))
  return asr
}

/** Ogg Opus to mono 16 kHz, what Whisper reads. */
async function decode(audio: Uint8Array): Promise<Float32Array> {
  const decoder = new OggOpusDecoder()
  await decoder.ready
  try {
    const out = await decoder.decodeFile(audio)
    if (!out.samplesDecoded) throw new Error('This audio could not be decoded.')
    const ch = out.channelData
    const n = ch[0].length
    const mono = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      let v = 0
      for (const c of ch) v += c[i]
      mono[i] = v / ch.length
    }
    const ratio = out.sampleRate / 16000
    const res = new Float32Array(Math.floor(n / ratio))
    for (let i = 0; i < res.length; i++) {
      const x = i * ratio
      const j = Math.floor(x)
      const t = x - j
      res[i] = mono[j] * (1 - t) + (mono[j + 1] ?? 0) * t
    }
    return res
  } finally {
    decoder.free()
  }
}

/**
 * The spoken language, from Whisper's first decoding step: Transformers.js would otherwise take
 * English for every message.
 */
async function language(run: Asr, pcm: Float32Array): Promise<string> {
  const { Tensor } = await import('@huggingface/transformers')
  const { input_features } = await run.processor(pcm.subarray(0, 16000 * 30))
  const gc = run.model.generation_config
  const start = new Tensor('int64', BigInt64Array.from([BigInt(gc.decoder_start_token_id)]), [1, 1])
  const { logits } = await run.model({ input_features, decoder_input_ids: start })
  const vocab = logits.dims[logits.dims.length - 1]
  const row = logits.data.subarray(logits.data.length - vocab)
  let best = 'en'
  let score = -Infinity
  for (const [token, id] of Object.entries(gc.lang_to_id)) {
    if (row[id] > score) {
      score = row[id]
      best = token.slice(2, -2)
    }
  }
  return best
}

port.on('message', async (job: Job) => {
  try {
    const pcm = await decode(job.audio)
    port.postMessage({ type: 'progress', stage: 'load', percent: null })
    const run = await load()
    port.postMessage({ type: 'progress', stage: 'transcribe', percent: null })
    const out = await run(pcm, { task: 'transcribe', language: await language(run, pcm), chunk_length_s: 30, stride_length_s: 5 })
    const text = (Array.isArray(out) ? out.map((o) => o.text).join(' ') : out.text).replace(/\s+/g, ' ').trim()
    port.postMessage({ type: 'done', id: job.id, text })
  } catch (e) {
    port.postMessage({ type: 'error', id: job.id, message: (e as Error).message })
  }
})
