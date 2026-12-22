// Text and files on the computer's clipboard, from the worker (Orca's panel frame has no clipboard
// for files). The same file in the Orca plugins of this set that copy files (Mail, WhatsApp):
// change it in one, copy it to all.
//
// On macOS the files are written to a folder of their own and put on the clipboard as Finder lists
// copied files: their paths (NSFilenamesPboardType), and as text their names, one per line. Orca
// (its terminal and its chat) takes files only that way; with any other text it pastes the text and
// drops the files. So the copied text goes along as a .txt file of its own (`textFile`), and pasted
// in Orca, Finder, Mail or a chat everything comes as files; a plain text field gets the names only
// (the plugins offer "Copy text" for that). Without files, and off macOS, only the text is copied.

/** A file to copy: its name and its bytes. */
export type ClipFile = { name: string; data: Uint8Array }

/** Files copied this long ago are deleted at the next copy and when the worker starts. */
const KEEP_MS = 24 * 3600_000
/** A copy that takes longer than this is stopped. */
const COPY_MS = 10_000

/**
 * Puts the files on the general pasteboard as one list of paths (NSFilenamesPboardType), and as text
 * their names, one per line. Orca reads the files from that list, and only when the text is their
 * names; macOS gives other apps (Finder, Mail, chats) the same files from it. Written this way and
 * not as one pasteboard item per file URL: with several such items the list stays empty on the Mac
 * and Orca pastes the names (tried on the user's Mac, 5 Dec 2026). The names come from the paths
 * themselves, so they are what Orca reads back.
 */
const PASTE = `
ObjC.import('AppKit')
function run(argv) {
  const urls = argv.map((p) => $.NSURL.fileURLWithPath(p))
  const paths = urls.map((u) => ObjC.unwrap(u.path))
  const names = urls.map((u) => ObjC.unwrap(u.path.lastPathComponent)).join('\\n')
  const pb = $.NSPasteboard.generalPasteboard
  pb.clearContents
  pb.declareTypesOwner($(['NSFilenamesPboardType', 'public.utf8-plain-text']), $())
  if (!pb.setPropertyListForType($(paths), 'NSFilenamesPboardType')) return 'ERROR'
  pb.setStringForType($(names), 'public.utf8-plain-text')
  return 'OK'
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
  // NFC: the name on the clipboard and the file's own name compare the same (macOS keeps it as written).
  let clean = String(name ?? '')
    .normalize('NFC')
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
      // pbcopy reads its input in the locale's encoding, and an app opened from the Dock has no locale:
      // then it reads UTF-8 as Mac Roman ("è" pastes as "√®"). So the locale is UTF-8 here.
      const env = process.platform === 'darwin' ? { ...process.env, LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8' } : process.env
      const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'ignore'], env })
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
 * Copies `text` and `files`. `dir` is the plugin's folder for copied files (kept a day). With files
 * (on macOS) the text goes as a file named `textFile` first, when one is named and the text is not
 * empty, and the clipboard's text is the files' names (see the top of this file). Answers whether
 * the files went on the clipboard; throws when not even the text could be copied.
 */
export async function copyToClipboard(text: string, files: ClipFile[], dir: string, options: { textFile?: string } = {}): Promise<{ files: boolean }> {
  if (process.platform === 'darwin' && files.length) {
    if (options.textFile && text.trim()) files = [{ name: options.textFile, data: new TextEncoder().encode(text) }, ...files]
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
    if (paths.length && (await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', PASTE, ...paths], '', 'OK'))) return { files: true }
  }
  for (const [bin, args] of TEXT_ONLY[process.platform] ?? []) if (await run(bin, args, text)) return { files: false }
  throw Object.assign(new Error('No clipboard here.'), { code: 'unavailable' })
}
