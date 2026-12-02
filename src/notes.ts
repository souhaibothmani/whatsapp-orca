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
  const title = group ? name(chat) : msg.from ? name(msg.from) : name(chat)
  const where = account ? ` · ${account}` : ''
  const subtitle = group ? (msg.from ? name(msg.from) : 'Group') + where : account ? `WhatsApp · ${account}` : 'WhatsApp'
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
