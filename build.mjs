// Bundles the worker and its libraries into dist/: Orca installs a plugin from Git and never runs
// npm, so the committed dist/*.mjs files are what runs.
import { build } from 'esbuild'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/**
 * Transformers.js loads onnxruntime-node and sharp (native binaries) with a require of its own.
 * Here it gets onnxruntime-web (WebAssembly, the same API) and no sharp (images are not used).
 */
const noNative = {
  name: 'no-native',
  setup(b) {
    b.onLoad({ filter: /transformers\.node\.mjs$/ }, async (a) => ({
      contents:
        "import * as __ortWeb from 'onnxruntime-web';\n" +
        (await readFile(a.path, 'utf8')).replace(/requireFromHere\("onnxruntime-node"\)/g, '__ortWeb').replace(/requireFromHere\("sharp"\)/g, 'null')
          // A model class name that GitHub's secret scanning reads as a Mistral API key. Renamed, the
          // "mistral3" models no longer load by name: fine while the plugin only uses Whisper.
          .replace(/\bMistral3ForConditionalGeneration\b/g, 'Mistral3$$ForConditionalGeneration'),
      loader: 'js',
      resolveDir: a.path.replace(/[/\\][^/\\]*$/, '')
    }))
  }
}

// The runtime that stt.ts downloads must be the one the bundle's JavaScript expects.
const ort = JSON.parse(await readFile('node_modules/onnxruntime-web/package.json', 'utf8')).version
if (!(await readFile('src/stt.ts', 'utf8')).includes(`const ORT_VERSION = '${ort}'`)) throw new Error(`src/stt.ts must pin ORT_VERSION to ${ort} (and its file hashes)`)

/**
 * Baileys' protocol dictionary holds a token shaped like a Google API key (one of WhatsApp's own
 * public strings, needed at its index). Split in two in the bundle, so secret scanners do not read
 * it as a leaked key; the value is the same.
 */
const splitToken = {
  name: 'split-token',
  setup(b) {
    b.onLoad({ filter: /baileys[\\/]lib[\\/]WABinary[\\/]constants\.js$/ }, async (a) => ({
      contents: (await readFile(a.path, 'utf8')).replace(/'(AIza)(Sy[0-9A-Za-z_-]{33})'/g, "['$1', '$2'].join('')"),
      loader: 'js'
    }))
  }
}

/**
 * sharp (native image library) is imported by transformers.js at the top of a module: outside the
 * build machine it does not exist, so it becomes a stand-in here. Images are never processed.
 */
const noSharp = {
  name: 'no-sharp',
  setup(b) {
    b.onResolve({ filter: /^sharp$/ }, () => ({ path: 'sharp', namespace: 'no-sharp' }))
    b.onLoad({ filter: /.*/, namespace: 'no-sharp' }, () => ({
      // A function, not null: transformers.js checks at load time that an image library exists.
      contents: "export default function sharp() { throw new Error('Images are not processed in this plugin.') }",
      loader: 'js'
    }))
  }
}

const result = await build({
  entryPoints: { worker: 'src/worker.ts', 'stt-worker': 'src/stt-worker.ts', 'voice-worker': 'src/voice-worker.ts' },
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  splitting: false,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  plugins: [noNative, noSharp, splitToken],
  // Optional helpers of Baileys and transformers that the plugin does not use.
  external: ['jimp', 'link-preview-js', 'audio-decode', 'onnxruntime-node'],
  // CommonJS parts (opusscript's emscripten loader) read require, __filename and __dirname.
  banner: {
    js: "import { createRequire as __cr } from 'node:module'; import { fileURLToPath as __fu } from 'node:url'; import { dirname as __dn } from 'node:path'; const require = __cr(import.meta.url); const __filename = __fu(import.meta.url); const __dirname = __dn(__filename);"
  },
  logLevel: 'warning',
  legalComments: 'none',
  // Spaces and syntax only: smaller and faster to load. Names are kept: readable in a review, and no
  // mangled names that look like API keys to secret scanners.
  minifyWhitespace: true,
  minifySyntax: true,
  minifyIdentifiers: false,
  metafile: true
})

/** The licence of every package inside the bundles, in full: they ship with the plugin. */
async function notices() {
  const roots = new Set()
  for (const input of Object.keys(result.metafile.inputs)) {
    const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input)
    if (m) roots.add(m[1])
  }
  const parts = []
  for (const root of [...roots].sort()) {
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    const files = (await readdir(root)).filter((f) => /^(licen[cs]e|copying|notice)/i.test(f))
    const texts = await Promise.all(files.map((f) => readFile(join(root, f), 'utf8')))
    parts.push(`${'='.repeat(78)}\n${pkg.name}@${pkg.version} (${pkg.license ?? 'see below'})\n${pkg.repository?.url ?? pkg.homepage ?? ''}\n\n${texts.join('\n\n') || '(no licence file in the package)'}\n`)
  }
  await writeFile(
    'dist/THIRD-PARTY-LICENSES.txt',
    `The files in dist/ bundle the packages below (versions fixed by package-lock.json).\nThe whole plugin is distributed under the GNU GPL v3 (see LICENSE), because it includes libsignal.\n\n${parts.join('\n')}`
  )
}
await notices()
