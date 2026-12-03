// WhatsApp's raw messages (Baileys `WAMessage`) to the panel's `Msg`. Pure: no network, no store.
import { WAMessageStubType, getContentType, normalizeMessageContent, proto } from 'baileys'
import type { WAMessage, WAMessageContent } from 'baileys'
import type { Media, Msg, MsgKind } from './protocol.ts'

/** Numbers that come as protobuf Longs, strings or numbers. */
export function num(v: unknown): number {
  if (v === null || v === undefined) return 0
  if (typeof v === 'number') return v
  if (typeof v === 'string') return Number(v) || 0
  if (typeof v === 'object' && 'toNumber' in (v as object)) return (v as { toNumber(): number }).toNumber()
  return Number(v) || 0
}

/** The user part of a jid: "391234@s.whatsapp.net" -> "391234"; device and agent dropped. */
export function userPart(jid: string | null | undefined): string {
  return String(jid ?? '').split('@')[0].split(':')[0]
}

/** Kinds of content that are no message of their own (keys, receipts, edits, reactions, votes). */
const NOT_SHOWN = new Set([
  'protocolMessage',
  'reactionMessage',
  'senderKeyDistributionMessage',
  'messageContextInfo',
  'pollUpdateMessage',
  'keepInChatMessage',
  'pinInChatMessage',
  'encReactionMessage',
  'encEventResponseMessage',
  'secretEncryptedMessage'
])

/** Stub types that show as a grey line in the chat; others are dropped. */
const SYSTEM: Partial<Record<number, (who: string, args: string[]) => string>> = {
  [WAMessageStubType.GROUP_CREATE]: (who, a) => `${who} created the group "${a[0] ?? ''}"`,
  [WAMessageStubType.GROUP_CHANGE_SUBJECT]: (who, a) => `${who} changed the group name to "${a[0] ?? ''}"`,
  [WAMessageStubType.GROUP_CHANGE_ICON]: (who) => `${who} changed the group icon`,
  [WAMessageStubType.GROUP_CHANGE_DESCRIPTION]: (who) => `${who} changed the group description`,
  [WAMessageStubType.GROUP_PARTICIPANT_ADD]: (who, a) => `${who} added ${a.join(', ')}`,
  [WAMessageStubType.GROUP_PARTICIPANT_REMOVE]: (who, a) => `${who} removed ${a.join(', ')}`,
  [WAMessageStubType.GROUP_PARTICIPANT_LEAVE]: (_who, a) => `${a.join(', ')} left`,
  [WAMessageStubType.GROUP_PARTICIPANT_INVITE]: (_who, a) => `${a.join(', ')} joined using an invite link`,
  [WAMessageStubType.GROUP_PARTICIPANT_PROMOTE]: (_who, a) => `${a.join(', ')} is now an admin`,
  [WAMessageStubType.GROUP_PARTICIPANT_DEMOTE]: (_who, a) => `${a.join(', ')} is no longer an admin`,
  [WAMessageStubType.CALL_MISSED_VOICE]: () => 'Missed voice call',
  [WAMessageStubType.CALL_MISSED_VIDEO]: () => 'Missed video call',
  [WAMessageStubType.CALL_MISSED_GROUP_VOICE]: () => 'Missed group voice call',
  [WAMessageStubType.CALL_MISSED_GROUP_VIDEO]: () => 'Missed group video call'
}

/** A "view once" photo, video or voice: the sender allows one look, on the phone. */
export function isViewOnce(raw: WAMessageContent | null | undefined): boolean {
  if (!raw) return false
  if (raw.viewOnceMessage || raw.viewOnceMessageV2 || raw.viewOnceMessageV2Extension) return true
  const c = normalizeMessageContent(raw)
  return !!(c?.imageMessage?.viewOnce || c?.videoMessage?.viewOnce || c?.audioMessage?.viewOnce)
}

/** Kinds that can be forwarded (WhatsApp's own list, less polls and events). */
export const FORWARDABLE = new Set<MsgKind>(['text', 'image', 'video', 'gif', 'voice', 'audio', 'document', 'sticker', 'location', 'contact'])

/** True when the message has something to show in a chat. */
export function isShown(m: WAMessage): boolean {
  if (m.messageStubType) return m.messageStubType === WAMessageStubType.REVOKE || SYSTEM[m.messageStubType] !== undefined
  const c = normalizeMessageContent(m.message)
  const type = getContentType(c ?? undefined)
  return !!type && !NOT_SHOWN.has(type)
}

/** A message someone else sent (no system line): the only kind that notifies. */
export function isIncoming(m: WAMessage): boolean {
  return !m.key.fromMe && !m.messageStubType
}

const jpeg = (b: Uint8Array | null | undefined) => (b && b.length ? `data:image/jpeg;base64,${Buffer.from(b).toString('base64')}` : null)

type Content = {
  kind: MsgKind
  text: string
  thumb: string | null
  media: Media | null
  context: proto.IContextInfo | null
  location: Msg['location']
  poll: Msg['poll']
}

function media(m: { mimetype?: string | null; fileLength?: unknown; seconds?: number | null; width?: number | null; height?: number | null }, name: string | null = null): Media {
  return {
    mime: m.mimetype || 'application/octet-stream',
    size: num(m.fileLength),
    name,
    seconds: m.seconds ?? null,
    width: m.width ?? null,
    height: m.height ?? null
  }
}

/** What a message's content is, in the panel's terms. */
export function content(raw: WAMessageContent | null | undefined): Content {
  const c = normalizeMessageContent(raw) ?? {}
  const base: Content = { kind: 'unsupported', text: '', thumb: null, media: null, context: null, location: null, poll: null }
  if (c.conversation) return { ...base, kind: 'text', text: c.conversation }
  if (c.extendedTextMessage) return { ...base, kind: 'text', text: c.extendedTextMessage.text ?? '', context: c.extendedTextMessage.contextInfo ?? null }
  if (c.imageMessage) {
    const m = c.imageMessage
    return { ...base, kind: 'image', text: m.caption ?? '', thumb: jpeg(m.jpegThumbnail), media: media(m), context: m.contextInfo ?? null }
  }
  if (c.videoMessage) {
    const m = c.videoMessage
    return { ...base, kind: m.gifPlayback ? 'gif' : 'video', text: m.caption ?? '', thumb: jpeg(m.jpegThumbnail), media: media(m), context: m.contextInfo ?? null }
  }
  if (c.ptvMessage) {
    const m = c.ptvMessage
    return { ...base, kind: 'video', thumb: jpeg(m.jpegThumbnail), media: { ...media(m), round: true }, context: m.contextInfo ?? null }
  }
  if (c.audioMessage) {
    const m = c.audioMessage
    const wave = m.waveform && m.waveform.length ? Buffer.from(m.waveform).toString('base64') : null
    return { ...base, kind: m.ptt ? 'voice' : 'audio', media: { ...media(m), waveform: wave }, context: m.contextInfo ?? null }
  }
  if (c.documentMessage) {
    const m = c.documentMessage
    const name = m.fileName || m.title || 'Document'
    return { ...base, kind: 'document', text: m.caption ?? '', thumb: jpeg(m.jpegThumbnail), media: { ...media(m, name), seconds: null }, context: m.contextInfo ?? null }
  }
  if (c.stickerMessage) {
    const m = c.stickerMessage
    return { ...base, kind: 'sticker', thumb: jpeg(m.pngThumbnail), media: media(m), context: m.contextInfo ?? null }
  }
  if (c.locationMessage || c.liveLocationMessage) {
    const m = (c.locationMessage ?? c.liveLocationMessage)!
    const name = 'name' in m ? (m.name ?? null) : null
    return {
      ...base,
      kind: 'location',
      text: ('address' in m ? m.address : null) ?? ('caption' in m ? m.caption : null) ?? '',
      thumb: jpeg(m.jpegThumbnail),
      location: { lat: m.degreesLatitude ?? 0, lng: m.degreesLongitude ?? 0, name },
      context: m.contextInfo ?? null
    }
  }
  if (c.contactMessage) return { ...base, kind: 'contact', text: c.contactMessage.displayName ?? 'Contact', context: c.contactMessage.contextInfo ?? null }
  if (c.contactsArrayMessage) {
    const names = (c.contactsArrayMessage.contacts ?? []).map((x) => x.displayName).filter(Boolean)
    return { ...base, kind: 'contact', text: names.join(', ') || 'Contacts', context: c.contactsArrayMessage.contextInfo ?? null }
  }
  const poll = c.pollCreationMessage ?? c.pollCreationMessageV2 ?? c.pollCreationMessageV3
  if (poll) {
    return {
      ...base,
      kind: 'poll',
      text: poll.name ?? '',
      poll: { name: poll.name ?? '', options: (poll.options ?? []).map((o) => o.optionName ?? '') },
      context: poll.contextInfo ?? null
    }
  }
  if (c.eventMessage) return { ...base, kind: 'text', text: `📅 ${c.eventMessage.name ?? 'Event'}${c.eventMessage.description ? `\n${c.eventMessage.description}` : ''}` }
  return base
}

/** The sender of a message, as a phone jid when WhatsApp gives one (LID otherwise). */
export function senderOf(m: WAMessage, me: string): string | null {
  const k = m.key
  if (k.fromMe) return me
  if (k.remoteJid?.endsWith('@g.us') || k.remoteJid === 'status@broadcast') return k.participantAlt || k.participant || m.participant || null
  return k.remoteJidAlt || k.remoteJid || null
}

const STATUS: Record<number, Msg['status']> = { 0: 'error', 1: 'pending', 2: 'sent', 3: 'delivered', 4: 'read', 5: 'read' }

/**
 * `canon` turns any jid (LID or phone) into the one the panel uses for names; `me` is the account's
 * own jid.
 */
export function toMsg(m: WAMessage, me: string, canon: (jid: string) => string, transcript: string | null = null): Msg {
  const from = senderOf(m, me)
  const t = num(m.messageTimestamp)
  const base: Msg = {
    id: m.key.id ?? '',
    fromMe: !!m.key.fromMe,
    from: from ? canon(from) : null,
    pushName: m.pushName ?? null,
    t,
    kind: 'text',
    text: '',
    thumb: null,
    media: null,
    quoted: null,
    reactions: [],
    status: m.key.fromMe ? (STATUS[m.status ?? 2] ?? 'sent') : null,
    edited: false,
    forwarded: false,
    viewOnce: false,
    mentions: [],
    transcript,
    location: null,
    poll: null
  }
  if (m.messageStubType === WAMessageStubType.REVOKE || (m.messageStubType && !m.message)) {
    const sys = m.messageStubType ? SYSTEM[m.messageStubType] : undefined
    if (sys) {
      const args: string[] = (m.messageStubParameters ?? []).map((a: unknown) => String(a))
      const jids = args.filter((a) => /@(s\.whatsapp\.net|lid)$/.test(a)).map(canon)
      const tag = (j: string) => `@${userPart(j)}`
      const who = from ? tag(canon(from)) : 'Someone'
      const shown = args.map((a) => (/@(s\.whatsapp\.net|lid)$/.test(a) ? tag(canon(a)) : a))
      return { ...base, kind: 'system', status: null, text: sys(who, shown), mentions: [...(from ? [canon(from)] : []), ...jids] }
    }
    return { ...base, kind: 'deleted', text: '' }
  }
  if (isViewOnce(m.message)) return { ...base, kind: 'unsupported', viewOnce: true, text: '' }
  const c = content(m.message)
  const raw = normalizeMessageContent(m.message)
  const ctx = c.context
  let quoted: Msg['quoted'] = null
  if (ctx?.stanzaId && ctx.quotedMessage) {
    const q = content(ctx.quotedMessage)
    quoted = { id: ctx.stanzaId, from: ctx.participant ? canon(ctx.participant) : null, text: q.text, kind: q.kind }
  }
  const reactions = new Map<string, { emoji: string; count: number; mine: boolean; from: string[] }>()
  for (const r of m.reactions ?? []) {
    if (!r.text) continue
    const who = r.key?.fromMe ? me : r.key?.participant || r.key?.remoteJid || ''
    const entry = reactions.get(r.text) ?? { emoji: r.text, count: 0, mine: false, from: [] }
    entry.count++
    if (r.key?.fromMe) entry.mine = true
    if (who) entry.from.push(canon(who))
    reactions.set(r.text, entry)
  }
  return {
    ...base,
    kind: c.kind,
    text: c.text,
    thumb: c.thumb,
    media: c.media,
    quoted,
    reactions: [...reactions.values()],
    edited: !!(m.message?.editedMessage || (m as { edited?: boolean }).edited),
    forwarded: !!ctx?.isForwarded,
    mentions: (ctx?.mentionedJid ?? []).map(canon),
    location: c.location,
    poll: c.poll,
    // A message from the phone's first sync can carry no content yet ("waiting for this message").
    ...(raw ? {} : { kind: 'unsupported' as MsgKind })
  }
}

const segmenter = new Intl.Segmenter()
/**
 * A real emoji, not a symbol that only may draw as one (©, ™, ‼ draw as text): shown as emoji by
 * default, or asked to (U+FE0F), or with a skin tone; keycaps (1️⃣) count too.
 */
export function isEmoji(s: string): boolean {
  return /\p{Emoji_Presentation}|\uFE0F|[\u{1F3FB}-\u{1F3FF}]|\u20E3/u.test(s)
}

/** The emoji in a text, one per drawn emoji. */
export function emojiIn(text: string): string[] {
  const out: string[] = []
  for (const { segment } of segmenter.segment(text)) if (isEmoji(segment)) out.push(segment)
  return out
}

/** One line for a chat list or a notification. */
export function previewLine(msg: Pick<Msg, 'kind' | 'text' | 'media' | 'poll' | 'location'> & { viewOnce?: boolean }): string {
  if (msg.viewOnce) return 'View once message'
  const label: Partial<Record<MsgKind, string>> = {
    image: '📷 Photo',
    video: '🎥 Video',
    gif: 'GIF',
    voice: '🎤 Voice message',
    audio: '🎵 Audio',
    document: `📄 ${msg.media?.name ?? 'Document'}`,
    sticker: 'Sticker',
    location: '📍 Location',
    contact: `👤 ${msg.text || 'Contact'}`,
    poll: `📊 ${msg.poll?.name ?? 'Poll'}`,
    deleted: 'This message was deleted',
    unsupported: 'Message not shown here'
  }
  const text = msg.text.replace(/\s+/g, ' ').trim()
  if (msg.kind === 'text' || msg.kind === 'system') return text
  if (msg.kind === 'contact' || msg.kind === 'poll' || msg.kind === 'document') return label[msg.kind]!
  const l = label[msg.kind] ?? ''
  return text ? `${l}: ${text}` : l
}
