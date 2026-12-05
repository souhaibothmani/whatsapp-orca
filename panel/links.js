// Web links: in Orca's own browser or in the computer's, as the person chooses. The same file in
// every Orca plugin of this set (Slack, WhatsApp, Mail, Morgen): change it in one, copy it to all.
//
// A click on a link shows a small menu where the pointer is: "Open in Orca", "Open in your
// browser", and "Always" to stop asking. Alt (Option) + click asks again. Orca's browser is reached
// through the plugin's worker, which runs Orca's command line (`orca open-url`). The choice is
// kept with the panel's state (keep.js): the panel loads it before its first screen.

import { keep, kept } from './keep.js'

const KEY = 'links.where'
let lastPoint = { x: 40, y: 40 }
let menu = null

// Where the last click or key press was: the menu opens there.
document.addEventListener('pointerdown', (e) => (lastPoint = { x: e.clientX, y: e.clientY }), true)
document.addEventListener('keydown', (e) => {
  const r = e.target?.getBoundingClientRect?.()
  if (r && r.width) lastPoint = { x: r.left + 8, y: r.bottom }
}, true)
let altHeld = false
document.addEventListener('pointerdown', (e) => (altHeld = e.altKey), true)
// From the keyboard, Alt counts as it is now (not as at the last click).
document.addEventListener('keydown', (e) => (altHeld = e.altKey), true)

function remembered() {
  const v = kept(KEY)
  return v === 'orca' || v === 'browser' ? v : null
}

function remember(where) {
  keep(KEY, where)
}

/** The menu's look: Orca's theme colours, so it matches every panel. */
function styleOnce() {
  if (document.getElementById('link-menu-style')) return
  const s = document.createElement('style')
  s.id = 'link-menu-style'
  s.textContent = `
.link-menu { position: fixed; z-index: 1000; min-width: 210px; max-width: calc(100vw - 16px); padding: 4px;
  border: 1px solid var(--orca-border, #2c2c2c); border-radius: 8px; background: var(--orca-popover, #232323);
  color: var(--orca-foreground, #e8e8e8); box-shadow: 0 8px 24px rgb(0 0 0 / 35%); font: 13px/1.3 system-ui, sans-serif; }
.link-menu .lm-url { padding: 6px 8px 4px; color: var(--orca-muted-foreground, #8b8b8b); font-size: 11.5px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.link-menu button { display: block; width: 100%; padding: 7px 8px; border: 0; border-radius: 6px; background: none;
  color: inherit; font: inherit; text-align: left; cursor: pointer; }
.link-menu button:hover, .link-menu button:focus-visible { background: var(--orca-accent, #2f2f2f); outline: none; }
.link-menu label { display: flex; align-items: center; gap: 6px; padding: 6px 8px 4px; color: var(--orca-muted-foreground, #8b8b8b);
  font-size: 12px; border-top: 1px solid var(--orca-border, #2c2c2c); margin-top: 4px; cursor: pointer; }`
  document.head.append(s)
}

function closeMenu() {
  if (!menu) return
  const { el, back } = menu
  menu = null
  el.remove()
  window.removeEventListener('pointerdown', onOutside, true)
  window.removeEventListener('keydown', onKey, true)
  back?.focus?.()
}

function onOutside(e) {
  if (menu && !menu.el.contains(e.target)) closeMenu()
}

function onKey(e) {
  if (!menu) return
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopImmediatePropagation()
    closeMenu()
  } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && menu.el.contains(document.activeElement)) {
    e.preventDefault()
    const items = [...menu.el.querySelectorAll('button')]
    const at = items.indexOf(document.activeElement)
    items[(at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus()
  }
}

/**
 * The computer's browser: 'opened', 'cancelled' (the person said no to Orca's question), or
 * 'failed' (Orca wants it right after a click).
 */
async function outside(url, opts) {
  try {
    const r = await opts.outside(url)
    return r?.opened !== false ? 'opened' : r?.reason === 'cancelled' ? 'cancelled' : 'failed'
  } catch {
    return 'failed'
  }
}

async function go(url, where, opts) {
  if (where === 'browser') {
    if ((await outside(url, opts)) === 'failed') opts.onError?.('The link did not open: click it again.')
    return
  }
  try {
    await opts.inOrca(url)
  } catch (e) {
    const why = e?.message || 'unknown error'
    // The computer's browser instead, while the click still counts (Orca needs one). After a slow
    // try it no longer does: the menu comes back, and its click opens the link.
    if (navigator.userActivation?.isActive !== false) {
      const r = await outside(url, opts)
      if (r === 'cancelled') return
      if (r === 'opened') return void opts.onError?.(`Orca's browser did not open (${why}): opened in your browser.`)
    }
    showMenu(url, opts, `Orca's browser did not open (${why}).`)
  }
}

/**
 * Opens a web link as chosen. `opts.inOrca(url)` opens it in Orca's browser (a promise that fails
 * when it could not); `opts.outside(url)` opens it in the computer's browser (Orca's
 * shell.openExternal: a promise of { opened }); `opts.onError(text)` shows a short note.
 */
export function openLink(url, opts) {
  if (!/^https?:\/\//i.test(url || '')) return
  const saved = remembered()
  if (saved && !altHeld) return void go(url, saved, opts)
  showMenu(url, opts, null)
}

/** The menu at the last click; `note` (when Orca's browser failed) is shown above the choices. */
function showMenu(url, opts, note) {
  styleOnce()
  closeMenu()
  const back = document.activeElement
  const el = document.createElement('div')
  el.className = 'link-menu'
  el.setAttribute('role', 'menu')
  el.setAttribute('aria-label', 'Open link')
  const shown = document.createElement('div')
  shown.className = 'lm-url'
  shown.textContent = url.replace(/^https?:\/\//i, '')
  shown.title = url
  const always = document.createElement('input')
  always.type = 'checkbox'
  const label = document.createElement('label')
  label.append(always, 'Always, don’t ask again')
  const item = (text, where) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.setAttribute('role', 'menuitem')
    b.textContent = text
    b.addEventListener('click', () => {
      if (always.checked) remember(where)
      closeMenu()
      void go(url, where, opts)
    })
    return b
  }
  const why = document.createElement('div')
  why.className = 'lm-url'
  why.textContent = note ?? ''
  el.append(...(note ? [why] : []), shown, item('Open in Orca', 'orca'), item('Open in your browser', 'browser'), label)
  document.body.append(el)
  // Where the click was, kept inside the panel.
  const w = el.offsetWidth
  const hgt = el.offsetHeight
  el.style.left = `${Math.max(8, Math.min(lastPoint.x, innerWidth - w - 8))}px`
  el.style.top = `${lastPoint.y + hgt + 8 > innerHeight ? Math.max(8, lastPoint.y - hgt - 4) : lastPoint.y + 4}px`
  menu = { el, back }
  // Tab out of it: it closes, as a click outside does.
  el.addEventListener('focusout', (e) => {
    if (menu?.el === el && e.relatedTarget && !el.contains(e.relatedTarget)) closeMenu()
  })
  // The click that opened it is already over (a click comes after its pointerdown). On the window,
  // before the panel's own key handling (its Esc would close other things).
  window.addEventListener('pointerdown', onOutside, true)
  window.addEventListener('keydown', onKey, true)
  // After a failed Orca try, the browser is the likely next choice. A menu that comes back late
  // does not take the keys of someone already typing elsewhere.
  const typing = back && (back.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(back.tagName))
  if (!note || !typing) el.querySelectorAll('button')[note ? 1 : 0]?.focus()
}

/** "Ask every time" again (a menu entry of the panel can call it). */
export function forgetLinkChoice() {
  keep(KEY, undefined)
}
