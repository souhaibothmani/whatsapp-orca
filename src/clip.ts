// Text and files on the computer's clipboard, from the worker (Orca's panel frame has no clipboard
// for files). The same file in the Orca plugins of this set that copy files (Mail, WhatsApp):
// change it in one, copy it to all.
//
// On macOS the files are written to a folder of their own and put on the clipboard as files, with
// the text: pasted in Finder, Mail, Claude or a chat they come as files, pasted in a text field the
// text comes. Elsewhere only the text is copied.

/** A file to copy: its name and its bytes. */
export type ClipFile = { name: string; data: Uint8Array }

/** Files copied this long ago are deleted at the next copy and when the worker starts. */
const KEEP_MS = 24 * 3600_000
/** A copy that takes longer than this is stopped. */
const COPY_MS = 10_000

/** Puts the text (in the first item) and the files (as file URLs) on the general pasteboard. */
const PASTE = `
ObjC.import('AppKit')
function run(argv) {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const text = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)
  const items = [text]
  for (const p of argv) items.push($.NSURL.fileURLWithPath(p))
  const pb = $.NSPasteboard.generalPasteboard
  pb.clearContents
  return pb.writeObjects($(items)) ? 'OK' : 'ERROR'
}
`

/** The clipboard commands of each system for text only, tried in order. */
const TEXT_ONLY: Record<string, [string, string[]][]> = {
  darwin: [['/usr/bin/pbcopy', []]],
  linux: [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']]
  ],
  win32: [['clip', []]]
}

/** A file extension, as safeName keeps it. */
const EXT = /\.[^.\s]{1,10}$/

/** A file name with no path in it, no characters Finder refuses, at most 200 bytes, extension kept. */
export function safeName(name: string, fallback = 'file'): string {
  let clean = String(name ?? '')
    .replace(/[/\\:\0-\x1f]/g, '_')
    .trim()
    .replace(/^\.+/, '')
  const ext = EXT.exec(clean)?.[0] ?? ''
  // Every character is at least one byte: past 200 characters it cannot fit.
  let stem = Array.from(clean.slice(0, clean.length - ext.length)).slice(0, 200).join('')
  const bytes = (t: string) => new TextEncoder().encode(t).length
  // By characters (whole letters, not half of one), until the name fits in 200 bytes.
  while (stem && bytes(stem + ext) > 200) stem = Array.from(stem).slice(0, -1).join('')
  clean = (stem + ext).trim()
  return clean && clean !== ext ? clean : fallback + ext
}

/** Runs a command with `input` on stdin; true when it ends with code 0 (and `ok` in its output). */
async function run(bin: string, args: string[], input: string, ok?: string): Promise<boolean> {
  const { spawn } = await import('node:child_process')
  return new Promise<boolean>((done) => {
    try {
      const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'ignore'] })
      let out = ''
      const timer = setTimeout(() => {
        child.kill()
        done(false)
      }, COPY_MS)
      child.stdout?.on('data', (d: unknown) => (out += String(d)))
      child.on('error', () => {
        clearTimeout(timer)
        done(false)
      })
      child.on('close', (code: number | null) => {
        clearTimeout(timer)
        done(code === 0 && (!ok || out.includes(ok)))
      })
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(input)
    } catch {
      done(false)
    }
  })
}

/**
 * Deletes the copy folders older than `olderMs` (all of them with 0). The worker calls it when it
 * starts, so copied files do not stay when nobody copies again.
 */
export async function clearCopies(dir: string, olderMs = KEEP_MS): Promise<void> {
  const { readdir, rm, stat } = await import('node:fs/promises')
  const { join } = await import('node:path')
  let names: string[] = []
  try {
    names = await readdir(dir)
  } catch {
    return
  }
  for (const n of names) {
    const p = join(dir, n)
    const s = await stat(p).catch(() => null)
    if (s && Date.now() - s.mtimeMs >= olderMs) await rm(p, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * Copies `text` and `files`. `dir` is the plugin's folder for copied files (kept a day). Answers
 * whether the files went on the clipboard too; throws when not even the text could be copied.
 */
export async function copyToClipboard(text: string, files: ClipFile[], dir: string): Promise<{ files: boolean }> {
  if (process.platform === 'darwin' && files.length) {
    const { mkdir, writeFile } = await import('node:fs/promises')
    const { join } = await import('node:path')
    await clearCopies(dir)
    const paths: string[] = []
    try {
      const folder = join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
      await mkdir(folder, { recursive: true, mode: 0o700 })
      const used = new Set<string>()
      for (const f of files) {
        let name = safeName(f.name)
        // Two files with one name: the second gets a number before its extension.
        for (let i = 2; used.has(name.toLowerCase()); i++) {
          const base = safeName(f.name)
          const ext = EXT.exec(base)?.[0] ?? ''
          name = `${base.slice(0, base.length - ext.length)} ${i}${ext}`
        }
        used.add(name.toLowerCase())
        const p = join(folder, name)
        await writeFile(p, f.data, { mode: 0o600 })
        paths.push(p)
      }
    } catch {
      // A file that cannot be written (a full disk): the text is still copied, below.
      paths.length = 0
    }
    if (paths.length && (await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', PASTE, ...paths], text, 'OK'))) return { files: true }
  }
  for (const [bin, args] of TEXT_ONLY[process.platform] ?? []) if (await run(bin, args, text)) return { files: false }
  throw Object.assign(new Error('No clipboard here.'), { code: 'unavailable' })
}
