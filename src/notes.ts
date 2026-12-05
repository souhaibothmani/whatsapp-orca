// What a new message's desktop notification says, and when there is none. Pure: tested on its own.
import type { Msg } from './protocol.ts'
import type { Note } from './notify.ts'

/** Notifications per account in this window: at most `BURST_MAX`. */
export const BURST_MS = 10_000
export const BURST_MAX = 3

/** The text of a notification: plain text; media get a label, then their caption. */
export function noteText(msg: Pick<Msg, 'kind' | 'text' | 'media' | 'poll' | 'location'> & { viewOnce?: boolean }): string {
  if (msg.viewOnce) return 'View once message'
  const text = msg.text.replace(/\s+/g, ' ').trim()
  const withCaption = (label: string) => (text ? `${label}: ${text}` : label)
  switch (msg.kind) {
    case 'text':
    case 'system':
      return text
    case 'image':
      return withCaption('📷 Photo')
    case 'video':
      return withCaption('🎥 Video')
    case 'gif':
      return withCaption('GIF')
    case 'voice':
      return '🎤 Voice message'
    case 'audio':
      return '🎵 Audio'
    case 'document': {
      const label = msg.media?.name ? `📄 Document: ${msg.media.name}` : '📄 Document'
      return text ? `${label} · ${text}` : label
    }
    case 'sticker':
      return 'Sticker'
    case 'location':
      return msg.location?.name ? `📍 Location: ${msg.location.name}` : '📍 Location'
    case 'contact':
      return text ? `👤 Contact: ${text}` : '👤 Contact'
    case 'poll':
      return msg.poll?.name ? `📊 Poll: ${msg.poll.name}` : '📊 Poll'
    case 'deleted':
      return 'This message was deleted'
    default:
      return 'New message'
  }
}

/**
 * The notification for one message.
 * @param name the display name of a jid (contact, group, member)
 * @param account the account's label when several accounts are linked, else null
 */
export function noteFor(acct: string, chat: string, msg: Msg, name: (jid: string) => string, account: string | null): Note {
  const group = chat.endsWith('@g.us')
  // Who, then where: the sender, then the group (and the account when there are several).
  const title = msg.from ? name(msg.from) : group ? 'Group' : name(chat)
  const subtitle = [group ? name(chat) : '', account ?? ''].filter(Boolean).join(' · ') || undefined
  // "@391234…" in the text becomes the member's name, as in the chat.
  const body = (noteText(msg) || 'New message').replace(/@(\d{5,})/g, (all, d: string) => {
    const j = msg.mentions.find((x) => x.split('@')[0].split(':')[0] === d)
    return j ? `@${name(j)}` : all
  })
  return { title, subtitle, body, target: { acct, chat, id: msg.id }, group: chat }
}

/** Why a chat gets no notification now: muted, or open in a visible panel (read there). */
export function quietReason(
  muteUntil: number | undefined,
  focus: Iterable<{ acct: string; chat: string; at: number }>,
  acct: string,
  chat: string,
  focusMs: number,
  nowMs = Date.now()
): 'muted' | 'open' | null {
  if (muteUntil !== undefined && (muteUntil === -1 || muteUntil > nowMs / 1000)) return 'muted'
  for (const f of focus) if (f.acct === acct && f.chat === chat && nowMs - f.at < focusMs) return 'open'
  return null
}

/** Chats with unread messages, muted chats left out (they never notify either). */
export function unreadChats(chats: Iterable<{ unread: number; muteUntil: number }>, nowMs = Date.now()): number {
  let n = 0
  for (const c of chats) if (c.unread > 0 && quietReason(c.muteUntil, [], '', '', 0, nowMs) !== 'muted') n++
  return n
}

type StatusBarCall = (
  method: 'statusBar.update',
  params: { id: string; text?: string; tooltip?: string; visible?: boolean }
) => Promise<unknown>

/**
 * The status bar counter ("💬 N", hidden at 0). It calls Orca only when the text changes, and never
 * throws. Declaring the item in the manifest also keeps the worker running with no panel open.
 */
export function createBadge(call: StatusBarCall, log: (m: string) => void): (n: number) => Promise<void> {
  let shown: string | null = null
  return async (n) => {
    const text = n > 0 ? `💬 ${n > 999 ? '999+' : n}` : ''
    if (text === shown) return
    shown = text
    try {
      await call('statusBar.update', text ? { id: 'unread', text, visible: true, tooltip: `${n} unread ${n === 1 ? 'chat' : 'chats'}` } : { id: 'unread', visible: false })
    } catch (e) {
      // Shown again on the next change.
      shown = null
      log(`status bar: ${(e as Error).message}`)
    }
  }
}
