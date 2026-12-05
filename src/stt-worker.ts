// Runs in a worker thread: decodes a voice message (Ogg Opus) and transcribes it with Whisper,
// on this computer. ONNX Runtime's WebAssembly build does the work, on a few threads of its own.
import { parentPort, workerData } from 'node:worker_threads'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import * as ort from 'onnxruntime-web'
import { OggOpusDecoder } from 'ogg-opus-decoder'

type Job = { id: number; audio: Uint8Array }
type Data = { runtimeDir: string; modelsDir: string; model: string; revision: string; threads: number; dtype: Record<string, 'q4' | 'q8'> }

const data = workerData as Data
const port = parentPort!

type OrtTensor = unknown
type Features = { ort_tensor: OrtTensor }
type Asr = ((audio: Float32Array, options: Record<string, unknown>) => Promise<{ text: string } | { text: string }[]>) & {
  processor: (audio: Float32Array) => Promise<{ input_features: Features }>
  tokenizer: { batch_decode(ids: unknown, options: { skip_special_tokens: boolean }): string[] }
  model: ((inputs: Record<string, unknown>) => Promise<{ logits: { data: Float32Array; dims: number[] } }>) & {
    generation_config: { decoder_start_token_id: number; lang_to_id: Record<string, number> }
    sessions: { model: { run(feeds: Record<string, OrtTensor>): Promise<{ last_hidden_state: OrtTensor }> } }
    generate(options: Record<string, unknown>): Promise<unknown>
  }
}
/** Whisper hears 30 s at a time. */
const WINDOW = 16000 * 30
let asr: Promise<Asr> | null = null

function load(): Promise<Asr> {
  asr ??= (async () => {
    ort.env.wasm.numThreads = data.threads
    ort.env.wasm.wasmPaths = { mjs: pathToFileURL(`${data.runtimeDir}/ort-wasm-simd-threaded.mjs`).href }
    ort.env.wasm.wasmBinary = await readFile(`${data.runtimeDir}/ort-wasm-simd-threaded.wasm`)
    const { pipeline, env } = await import('@huggingface/transformers')
    env.cacheDir = data.modelsDir
    env.allowLocalModels = false
    const files = new Map<string, { loaded: number; total: number }>()
    // Transformers.js reports every piece it reads: thousands for one model. Orca takes 200 events
    // in 10 s, so only a new whole percent, at most twice a second, goes on.
    let lastPct = -1
    let lastAt = 0
    const p = await pipeline('automatic-speech-recognition', data.model, {
      device: 'cpu',
      dtype: data.dtype as never,
      revision: data.revision,
      progress_callback: (e: { status: string; file?: string; loaded?: number; total?: number }) => {
        if (e.status !== 'progress' || !e.file || !e.total) return
        files.set(e.file, { loaded: e.loaded ?? 0, total: e.total })
        // By bytes: the small files end at once, the two big ones are the wait. No 100% before
        // a model file has started.
        const all = [...files.values()]
        const big = [...files.keys()].some((f) => f.endsWith('.onnx'))
        const pct = Math.min(big ? 100 : 99, Math.round((all.reduce((a, f) => a + f.loaded, 0) / Math.max(1, all.reduce((a, f) => a + f.total, 0))) * 100))
        if (pct === lastPct || (Date.now() - lastAt < 500 && pct < 100)) return
        lastPct = pct
        lastAt = Date.now()
        port.postMessage({ type: 'progress', stage: 'download', percent: pct })
      }
    })
    // generate() keeps only these inputs: the encoder's output computed once must pass too.
    const model = (p as unknown as { model: { forward_params?: string[] } }).model
    if (Array.isArray(model.forward_params) && !model.forward_params.includes('encoder_outputs')) model.forward_params = [...model.forward_params, 'encoder_outputs']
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
async function language(run: Asr, input_features: Features, encoder_outputs: unknown): Promise<string> {
  const { Tensor } = await import('@huggingface/transformers')
  const gc = run.model.generation_config
  const start = new Tensor('int64', BigInt64Array.from([BigInt(gc.decoder_start_token_id)]), [1, 1])
  const { logits } = await run.model({ input_features, encoder_outputs, decoder_input_ids: start })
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

/**
 * The encoder is most of the work (large-v3's 32 layers): it runs once for the first 30 s and
 * serves both the language and, for a short message, the text.
 */
let quickBroken = false
/** The text of a short message, or the language of a long one (the pipeline then reads it all). */
async function quick(run: Asr, pcm: Float32Array): Promise<{ language: string | null; text: string }> {
  const { Tensor } = await import('@huggingface/transformers')
  const { input_features } = await run.processor(pcm.subarray(0, WINDOW))
  const encoded = new Tensor((await run.model.sessions.model.run({ input_features: input_features.ort_tensor })).last_hidden_state as never)
  const lang = await language(run, input_features, encoded)
  if (pcm.length > WINDOW) return { language: lang, text: '' }
  const ids = await run.model.generate({ inputs: input_features, encoder_outputs: encoded, language: lang, task: 'transcribe' })
  return { language: null, text: run.tokenizer.batch_decode(ids, { skip_special_tokens: true })[0] ?? '' }
}

async function plain(run: Asr, pcm: Float32Array): Promise<string> {
  const { input_features } = await run.processor(pcm.subarray(0, WINDOW))
  return pipe(run, pcm, await language(run, input_features, undefined))
}

async function pipe(run: Asr, pcm: Float32Array, language: string): Promise<string> {
  const out = await run(pcm, { task: 'transcribe', language, chunk_length_s: 30, stride_length_s: 5 })
  return Array.isArray(out) ? out.map((o) => o.text).join(' ') : out.text
}

port.on('message', async (job: Job) => {
  let seconds: number | null = null
  try {
    const pcm = await decode(job.audio)
    seconds = pcm.length / 16000
    port.postMessage({ type: 'progress', stage: 'load', percent: null })
    const run = await load()
    port.postMessage({ type: 'progress', stage: 'transcribe', percent: null })
    let text: string
    if (quickBroken) text = await plain(run, pcm)
    else {
      let q: Awaited<ReturnType<typeof quick>>
      try {
        q = await quick(run, pcm)
      } catch (e) {
        // The quick way reads Transformers.js internals: if a new version moves them, the plain
        // pipeline still works (slower: it runs the encoder twice), from now on.
        quickBroken = true
        port.postMessage({ type: 'log', message: `quick transcription failed, using the pipeline: ${(e as Error).message}` })
        q = { language: null, text: await plain(run, pcm) }
      }
      // Longer than 30 s: the pipeline, outside the fallback (its own errors are real ones).
      text = q.language ? await pipe(run, pcm, q.language) : q.text
    }
    text = text.replace(/\s+/g, ' ').trim()
    port.postMessage({ type: 'done', id: job.id, text })
  } catch (e) {
    // The length goes to the log with the reason: what failed is then easier to find again.
    const where = seconds === null ? 'audio not decoded' : `${seconds.toFixed(1)} s of audio`
    port.postMessage({ type: 'log', message: `transcription error (${where}): ${(e as Error).message}` })
    port.postMessage({ type: 'error', id: job.id, message: (e as Error).message })
  }
})
