// Notifications that open the right place on click. Shared by the Orca plugins (mail, Slack,
// WhatsApp, calendar): copy this file as it is; each plugin passes its own icon and target.
//
// Orca's own notifications (notifications.show) carry a title and a plain body, put the plugin id
// in front, and tell the plugin nothing about a click. So, on a Mac with `alerter` 26 or later
// (brew install vjeantet/tap/alerter), the worker shows a native notification itself: the
// plugin's icon and three lines: the app, who and where, the text. A click brings Orca to the front and posts
// `notify.open` with the target to the plugin's panels. Without alerter (or off a Mac), Orca's
// notification is shown and the target waits: a panel that comes back within a minute opens it.
// Nothing in Orca is changed.

/** Where to go on a click; each plugin decides its shape (a chat id, a mail, a meeting). */
export type Target = { [key: string]: string | number | boolean | null }

export type Note = {
  /** Who or what, e.g. "Ruben Van Dam". */
  title: string
  /** Where, e.g. "#knowledge-foundation · BOI" or the mailbox. */
  subtitle?: string
  /** The text itself, one or two lines. */
  body: string
  target: Target
  /** Notifications of one group replace each other (one chat, one meeting). */
  group?: string
}

/** What the worker needs from Orca. */
type Host = {
  /** `notifications.show` ({ title, body }) and `settings.get` ({}). */
  host: { call(method: string, params: object): Promise<unknown> }
  panels: { post(event: 'notify.open', payload: { target: Target }): void }
  log(message: string): void
}

/**
 * The sounds a notification can play, as `notificationSound` in the manifest's settings: the Mac's
 * own (in /System/Library/Sounds), "default" (the one set in System Settings) or none.
 */
export const SOUNDS = ['default', 'none', 'Basso', 'Blow', 'Bottle', 'Frog', 'Funk', 'Glass', 'Hero', 'Morse', 'Ping', 'Pop', 'Purr', 'Sosumi', 'Submarine', 'Tink'] as const
export type Sound = (typeof SOUNDS)[number]
/** The setting a person chose in Orca's Settings, or "default" (not set, not readable, not known). */
export function soundOf(settings: unknown): Sound {
  const v = (settings as { settings?: Record<string, unknown> } | null)?.settings?.notificationSound
  return (SOUNDS as readonly unknown[]).includes(v) ? (v as Sound) : 'default'
}

/** Where Homebrew puts alerter, on Apple silicon and on Intel. */
const ALERTER_PATHS = ['/opt/homebrew/bin/alerter', '/usr/local/bin/alerter']
/** A native notification waits this long for a click, then its process ends. */
const WAIT_S = 900
/**
 * At most this many native notifications wait for a click at once. Ending an alerter also takes
 * its notification off the screen, so the oldest gives way only past this many.
 */
const MAX_WAITING = 20
/** An alerter that ends this fast with no answer did not show anything (bad flag, no permission). */
const FAILED_FAST_MS = 1500
/** Orca's bundle id: `open -b` finds the app whatever its name in /Applications. */
const ORCA_BUNDLE = 'com.stablyai.orca'
/** The sound setting is waited for this long at most. */
const SETTINGS_MS = 1000
/** A target from the fallback opens if a panel comes back within this time. */
const PENDING_MS = 60_000

/** One line, no control characters, at most `max` characters, with an ellipsis when cut. */
export function clip(text: string, max: number): string {
  const one = text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one
}

/**
 * The alerter command line for a note (exported for tests). Alerter 26 takes long options only;
 * the `--name=value` form also keeps a value that starts with "-" from being read as an option.
 */
export function alerterArgs(note: Note, icon: string | null, sender: string, app = sender, sound: Sound = 'default'): string[] {
  const lines = noteLines(note, app)
  const args = [`--title=${clip(lines.app, 80) || sender}`, `--message=${lines.text || ' '}`, `--timeout=${WAIT_S}`, '--json']
  if (lines.who) args.push(`--subtitle=${lines.who}`)
  if (icon) args.push(`--app-icon=${icon}`)
  if (note.group) args.push(`--group=${`${sender}:${note.group}`.slice(0, 120)}`)
  // Without --sound alerter shows the notification in silence.
  if (sound !== 'none') args.push(`--sound=${sound}`)
  return args
}

/** Whether alerter's answer is a click on the notification (JSON, or the older @WORDS form). */
export function wasClicked(stdout: string): boolean {
  const out = stdout.trim()
  try {
    const json = JSON.parse(out) as { activationType?: string }
    return json.activationType === 'contentsClicked' || json.activationType === 'actionClicked'
  } catch {
    return out === '@CONTENTCLICKED' || out === '@ACTIONCLICKED'
  }
}

export type Notifier = {
  show(note: Note): Promise<void>
  /** The target a fallback notification left, once, if it is recent. */
  takePending(): Target | null
  dispose(): void
}

export type NotifierOptions = {
  /** Tests: where alerter is (null = none), instead of looking in Homebrew's folders on a Mac. */
  alerter?: string | null
  /** The app's name, the notification's first line, e.g. "Slack". */
  app?: string
}

/**
 * The three lines every notification shows: the app, then who and where (the note's title and
 * subtitle, without the app's name again), then the text. Exported for tests.
 */
export function noteLines(note: Note, app: string): { app: string; who: string; text: string } {
  const parts = [note.title, note.subtitle ?? '']
    .flatMap((p) => p.split(' · '))
    .map((p) => p.trim())
    .filter(Boolean)
  // Only a leading app name goes (a note titled "Slack"); a subject or a contact of that name stays.
  if (parts[0] === app) parts.shift()
  return { app, who: clip(parts.join(' · '), 110), text: clip(note.body, 300) }
}

/**
 * @param sender a short name for groups and logs, e.g. "mail-orca"
 * @param iconUrl the plugin's PNG icon, e.g. new URL('../assets/notify.png', import.meta.url)
 */
export function createNotifier(orca: Host, sender: string, iconUrl: URL | null, options: NotifierOptions = {}): Notifier {
  let alerter: Promise<string | null> | null = 'alerter' in options ? Promise.resolve(options.alerter ?? null) : null
  const app = options.app || sender
  /** Alerters waiting for a click; `replaced` ones ended because a newer one of their group came. */
  const waiting: { group: string | null; replaced: boolean; kill(): void }[] = []
  let pending: { target: Target; at: number } | null = null
  /** After dispose, nothing more is shown (an alerter ended by it is not a failure). */
  let disposed = false

  const findAlerter = () =>
    (alerter ??= (async () => {
      if (process.platform !== 'darwin') return null
      const fs = await import('node:fs')
      for (const p of ALERTER_PATHS) {
        try {
          await fs.promises.access(p, fs.constants.X_OK)
          return p
        } catch {}
      }
      return null
    })().catch(() => null))

  const iconPath = async (): Promise<string | null> => {
    if (!iconUrl) return null
    try {
      const { fileURLToPath } = await import('node:url')
      return fileURLToPath(iconUrl)
    } catch {
      return null
    }
  }

  /**
   * Brings Orca to the front and tells the panels where to go. The target also waits, for a panel
   * that is not open yet; a panel that opened it takes it with `notify.pending`.
   */
  const open = async (target: Target) => {
    try {
      const { execFile } = await import('node:child_process')
      execFile('/usr/bin/open', ['-b', ORCA_BUNDLE], {}, (err) => {
        if (err) execFile('/usr/bin/open', ['-a', 'Orca'], {}, () => undefined)
      })
    } catch {}
    pending = { target, at: Date.now() }
    orca.panels.post('notify.open', { target })
  }

  /**
   * Orca's own notification: a title (after the plugin id Orca puts in front) and a body. The app
   * is the title, the body holds who and where on its first line. The target waits for a panel.
   */
  const fallback = async (note: Note) => {
    const lines = noteLines(note, app)
    pending = { target: note.target, at: Date.now() }
    await orca.host.call('notifications.show', { title: lines.app, body: [lines.who, lines.text].filter(Boolean).join('\n') }).catch((e: Error) => orca.log(`notification failed: ${e.message}`))
  }

  /** The sound picked in Settings; a slow answer (over 1 s) gives the default, not a late note. */
  const readSound = async (): Promise<Sound> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), SETTINGS_MS)))
    try {
      return soundOf(await Promise.race([orca.host.call('settings.get', {}).catch(() => null), late]))
    } finally {
      clearTimeout(timer)
    }
  }

  const native = async (bin: string, note: Note) => {
    const { spawn } = await import('node:child_process')
    const group = note.group ?? null
    // Read before the loop below: no wait between ending the older note and starting this one.
    const sound = await readSound()
    const icon = await iconPath()
    // A newer note of the same group (one chat, one meeting) takes the older one's place: end it
    // here, marked, so its quiet exit is not taken for a failure.
    for (const w of waiting) {
      if (group && w.group === group && !w.replaced) {
        w.replaced = true
        w.kill()
      }
    }
    // From the spawn: the wait for the sound is not alerter's time.
    const started = Date.now()
    const child = spawn(bin, alerterArgs(note, icon, sender, app, sound), { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    child.stdout?.on('data', (c: Uint8Array) => (out += Buffer.from(c).toString('utf8')))
    const entry = { group, replaced: false, kill: () => child.kill() }
    waiting.push(entry)
    while (waiting.length > MAX_WAITING) {
      const old = waiting.shift()
      if (old) {
        old.replaced = true
        old.kill()
      }
    }
    let failed = false
    child.on('error', (e: Error) => {
      failed = true
      orca.log(`alerter: ${e.message}`)
    })
    child.on('close', (code: number | null) => {
      const i = waiting.indexOf(entry)
      if (i >= 0) waiting.splice(i, 1)
      if (wasClicked(out)) {
        void open(note.target)
        return
      }
      if (entry.replaced || disposed) return
      // Nothing shown (an old alerter, a bad flag, no permission): Orca's notification instead.
      if (failed || (code !== 0 && code !== null) || (!out.trim() && Date.now() - started < FAILED_FAST_MS)) {
        orca.log(`alerter showed nothing (exit ${code}); using Orca's notification`)
        void fallback(note)
      }
    })
  }

  return {
    async show(note) {
      const bin = await findAlerter()
      if (bin) {
        try {
          await native(bin, note)
          return
        } catch (e) {
          orca.log(`native notification failed, using Orca's: ${(e as Error).message}`)
        }
      }
      await fallback(note)
    },
    takePending() {
      const p = pending
      pending = null
      return p && Date.now() - p.at < PENDING_MS ? p.target : null
    },
    dispose() {
      disposed = true
      for (const w of waiting.splice(0)) {
        w.replaced = true
        w.kill()
      }
    }
  }
}

// ---------- web links in Orca's own browser ----------

/**
 * Where Orca's command line is. First the one inside the Orca that runs this worker: it is there
 * without Settings' "Install the orca command". The worker runs on Orca's own program (on macOS its
 * Helper, inside Orca.app), so the app is found from `exec`. Then the installed ones, and the usual
 * places of the app. On Linux only `orca-ide` names and Orca's own shim: a bare `orca` there is the GNOME screen reader.
 */
export function orcaCliPaths(home: string | undefined, exec?: string, platform?: string): string[] {
  const app = exec?.match(/^(\/.*?\.app)\//)?.[1]
  const dir = exec?.startsWith('/') ? exec.slice(0, exec.lastIndexOf('/')) : null
  const mac = [
    ...(app ? [`${app}/Contents/Resources/bin/orca`] : []),
    '/usr/local/bin/orca',
    '/opt/homebrew/bin/orca',
    ...['/Applications', ...(home ? [`${home}/Applications`] : [])].map((a) => `${a}/Orca.app/Contents/Resources/bin/orca`),
    ...(home ? [`${home}/.local/bin/orca`] : [])
  ]
  const linux = [
    ...(dir ? [`${dir}/resources/bin/orca-ide`] : []),
    ...(home ? [`${home}/.config/orca/linux-orca-cli-shim/orca`, `${home}/.local/bin/orca-ide`] : []),
    '/usr/bin/orca-ide',
    '/opt/Orca/resources/bin/orca-ide'
  ]
  if (platform === 'darwin') return [...new Set(mac)]
  if (platform === 'linux') return [...new Set(linux)]
  // Not told: the places used before, without a guess from `exec`.
  return ['/usr/local/bin/orca', '/opt/homebrew/bin/orca', ...(home ? [`${home}/.config/orca/linux-orca-cli-shim/orca`] : []), '/opt/Orca/resources/bin/orca-ide']
}

/** Orca's own reason from `--json` output on stdout, else the last line of stderr. */
export function cliError(stdout: string, stderr: string): string | null {
  try {
    const out = JSON.parse(stdout) as { error?: { message?: unknown } }
    if (typeof out?.error?.message === 'string' && out.error.message) return out.error.message.slice(0, 200)
  } catch {}
  return stderr.trim().split('\n').pop()?.slice(0, 200) || null
}

/**
 * The focused workspace as Orca's command line names it (`--worktree`), from `workspace.readContext`
 * (the `workspace:read` capability); undefined when none is focused or this Orca cannot tell.
 */
export async function focusedWorktree(readContext: () => Promise<unknown>): Promise<string | undefined> {
  try {
    const id = ((await readContext()) as { workspaceId?: unknown } | null)?.workspaceId
    if (typeof id !== 'string' || !id || id.length > 4000 || id.startsWith('-') || /[\0\n]/.test(id)) return undefined
    // As Orca maps a plugin's workspace id: an `identity:` id is a selector, any other goes after `id:`.
    return id.startsWith('identity:') ? id : `id:${id}`
  } catch {
    return undefined
  }
}

/**
 * Opens a web address in Orca's own browser, through Orca's command line (`orca open-url`): a
 * plugin has no host call for it. Newer Orcas need the workspace to open it in (`worktree`, see
 * focusedWorktree); a terminal gives its own, a plugin does not. Fails (with why) when the command
 * is not installed or refuses.
 */
export async function openInOrca(url: string, paths?: string[], worktree?: string): Promise<void> {
  if (!/^https?:\/\/\S+$/i.test(url) || url.length > 8000) throw new Error('Not a web address.')
  const { execFile } = await import('node:child_process')
  const proc = (globalThis as { process?: { env: Record<string, string | undefined>; execPath?: string; platform?: string } }).process
  const all = proc?.env ?? {}
  // Without the worker's ORCA_* variables: the command talks to this machine's Orca, never to a
  // paired server the worker may have been started for.
  const env = Object.fromEntries(Object.entries(all).filter(([k]) => !k.startsWith('ORCA_')))
  const options = { timeout: 6_000, env } as { timeout: number }
  let last = 'Orca’s command line is not installed (Orca: Settings, Install the orca command)'
  const run = (bin: string, where: string[]) =>
    new Promise<{ code: unknown; message: string } | null>((done) =>
      execFile(bin, ['open-url', '--url', url, ...where, '--json'], options, (err, stdout, stderr) =>
        done(err ? { code: (err as { code?: unknown }).code, message: (err as { killed?: boolean }).killed ? 'Orca took too long' : (cliError(String(stdout ?? ''), String(stderr ?? '')) ?? 'Orca did not open it') } : null)
      )
    )
  for (const bin of paths ?? orcaCliPaths(all.HOME, proc?.execPath, proc?.platform)) {
    let error = await run(bin, worktree ? ['--worktree', worktree] : [])
    if (!error) return
    // Not at this place (or not a program there): the next one. Anything else is Orca's own answer.
    if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'ENOTDIR') continue
    // A workspace this Orca does not know (one on a paired server): once more without it, as older
    // Orcas take; Orca's first reason if that fails too.
    if (worktree && error.message !== 'Orca took too long' && (await run(bin, [])) === null) return
    // A newer Orca with no workspace open: it asks for one in words nobody can act on.
    if (!worktree && /expected string, received undefined/i.test(error.message)) error = { ...error, message: 'Open a workspace in Orca, then try again' }
    last = error.message
    break
  }
  throw new Error(last)
}
