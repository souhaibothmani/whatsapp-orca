// The requests a panel sends to the worker, and the events the worker posts back. Both sides use
// these shapes; the panel is plain JS, so this file is its documentation too.

/** A linked WhatsApp account (one phone, linked as a device, like WhatsApp Web). */
export type Account = {
  id: string
  /** The name shown in the switcher: "WhatsApp", "WhatsApp Business", or one the person chose. */
  label: string
  /** From the phone's app: the Business app links as `business`. */
  kind: 'personal' | 'business'
  /** The account's own number, digits only (no +). */
  phone: string
  /** The profile name on the phone. */
  name: string
  status: 'open' | 'connecting' | 'closed' | 'loggedOut'
  /** True while the phone still sends the history of the first link. */
  syncing: boolean
  /** No desktop notifications and no status bar count for this account. */
  muted: boolean
}

/** A QR as dark/light modules: `bits` is base64 of a bitset, row by row, `size` x `size`. */
export type QrMatrix = { size: number; bits: string }

export type LinkUpdate = {
  linkId: string
  status: 'waiting' | 'pairing' | 'linked' | 'expired' | 'failed'
  qr?: QrMatrix
  /** The 8-character code to type on the phone, when linking with a phone number. */
  code?: string
  accountId?: string
  error?: string
}

export type ChatRow = {
  id: string
  name: string
  group: boolean
  unread: number
  /** Seconds since the epoch of the newest message. */
  t: number
  archived: boolean
  pinned: boolean
  muted: boolean
  /** A group or channel where only admins write. */
  readOnly: boolean
  /** In the "To read" list (marked in Orca to read later). */
  toRead: boolean
  last: { fromMe: boolean; from: string | null; text: string; kind: MsgKind } | null
}

export type MsgKind =
  | 'text'
  | 'image'
  | 'video'
  | 'gif'
  | 'voice'
  | 'audio'
  | 'document'
  | 'sticker'
  | 'location'
  | 'contact'
  | 'poll'
  | 'deleted'
  | 'system'
  | 'unsupported'

export type Media = {
  mime: string
  size: number
  name: string | null
  seconds: number | null
  width: number | null
  height: number | null
  /** Voice messages: the loudness bars WhatsApp sends (0-100 each), base64 bytes. */
  waveform?: string | null
  /** A round video message (WhatsApp's video note), shown as a circle. */
  round?: boolean
}

export type Msg = {
  id: string
  fromMe: boolean
  /** The sender (a person, also in groups); null for system lines. */
  from: string | null
  /** The name the sender set on their phone, when no contact name is known. */
  pushName: string | null
  t: number
  kind: MsgKind
  text: string
  /** A small JPEG preview as a data: URL (images, videos, stickers, documents with one). */
  thumb: string | null
  media: Media | null
  quoted: { id: string; from: string | null; text: string; kind: MsgKind } | null
  reactions: { emoji: string; count: number; mine: boolean; from: string[] }[]
  /** Only for my own messages. */
  status: 'pending' | 'sent' | 'delivered' | 'read' | 'error' | null
  edited: boolean
  forwarded: boolean
  /** "View once": shown on the phone only; never saved, opened or forwarded here. */
  viewOnce: boolean
  mentions: string[]
  transcript: string | null
  location: { lat: number; lng: number; name: string | null } | null
  poll: { name: string; options: string[] } | null
}

export type MessagesPage = {
  messages: Msg[]
  /** Older messages exist here, or the phone can be asked for them. */
  more: boolean
}

export type Names = Record<string, string>

export type GroupInfo = {
  subject: string
  desc: string
  owner: string | null
  created: number | null
  participants: { id: string; admin: boolean }[]
  /** Only admins send. */
  announce: boolean
}

export type SearchHit = { chat: string; msg: Msg }

/** Where a notification's click goes (src/notify.ts `Target`). */
export type NoteTarget = { [key: string]: string | number | boolean | null }

declare module 'orca' {
  interface PluginRequests {
    'link.orca': { input: { url: string }; output: { ok: true } }
    'accounts.list': { input: undefined; output: { accounts: Account[] } }
    'account.remove': { input: { id: string }; output: { ok: true } }
    'account.rename': { input: { id: string; label: string }; output: { ok: true } }
    'account.mute': { input: { id: string; muted: boolean }; output: { ok: true } }
    'link.start': { input: { phone?: string }; output: { linkId: string } }
    'link.cancel': { input: { linkId: string }; output: { ok: true } }
    'chats.list': { input: { acct: string }; output: { chats: ChatRow[]; names: Names; me: string } }
    /** `chat` is the id the worker keeps it under (a LID chat moves to the phone number). */
    'messages.load': { input: { acct: string; chat: string; before?: string }; output: MessagesPage & { chat: string; names: Names } }
    'message.send': { input: { acct: string; chat: string; id?: string; text: string; replyTo?: string; mentions?: string[] }; output: Msg }
    'message.react': { input: { acct: string; chat: string; id: string; emoji: string }; output: { ok: true } }
    /** Forwards one message to up to 5 chats, as WhatsApp allows. */
    'message.forward': { input: { acct: string; chat: string; id: string; to: string[] }; output: { sent: number; failed: string[] } }
    'message.delete': { input: { acct: string; chat: string; id: string }; output: { ok: true } }
    'message.edit': { input: { acct: string; chat: string; id: string; text: string }; output: { ok: true } }
    /**
     * Copies one message to the computer's clipboard: who, chat, date and time, text, and its file
     * (macOS; up to 100 MB). `files`: files copied; `textOnly`: it has a file, only the text went;
     * `reason`: why the file was left out.
     */
    'message.copy': { input: { acct: string; chat: string; id: string }; output: { files: number; textOnly: boolean; reason: string | null } }
    /**
     * Copies a chat's messages of the last `hours` (3, 24, 72 or 168) to the clipboard, oldest first:
     * the ones kept on this computer. As one text, and on macOS (unless `files` is false) with their
     * files, the text then as a .txt. `count`: messages copied; `oldest`: the time of the oldest
     * message kept for the chat, when it is inside the span (older ones are not here); `files`: files
     * copied; `left`: files not copied, and `reason` why.
     */
    'chat.copy': {
      input: { acct: string; chat: string; hours: number; files?: boolean }
      output: { count: number; oldest: number | null; files: number; left: number; reason: string | null }
    }
    'chat.read': { input: { acct: string; chat: string }; output: { ok: true } }
    /** Puts a chat in "To read" (and marks it unread on WhatsApp), or takes it out (WhatsApp unchanged). */
    'chat.toRead': { input: { acct: string; chat: string; on: boolean }; output: { ok: true; phone: boolean } }
    'chat.refetch': { input: { acct: string; chat: string }; output: { done: 'asked' | 'recent' } }
    'chat.focus': { input: { acct: string; chat: string } | null; output: { ok: true } }
    'chat.start': { input: { acct: string; phone: string }; output: { chat: string } }
    'media.get': {
      input: { acct: string; chat: string; id: string; part: number }
      output: { mime: string; size: number; parts: number; data: string }
    }
    'upload.start': {
      input: {
        acct: string
        chat: string
        name: string
        mime: string
        size: number
        caption: string
        replyTo?: string
        asDocument: boolean
        /** A small JPEG made by the panel (base64), for photos and videos. */
        thumb?: string
        seconds?: number
        width?: number
        height?: number
      }
      output: { uploadId: string }
    }
    'upload.part': { input: { uploadId: string; index: number; data: string }; output: { ok: true } }
    'upload.finish': { input: { uploadId: string }; output: Msg }
    'upload.cancel': { input: { uploadId: string }; output: { ok: true } }
    /** Answers the text when known; else starts the job and answers null, then `stt.done` follows. */
    /** Starts the microphone (macOS); one recording at a time. */
    'voice.start': { input: { acct: string; chat: string }; output: { recId: string } }
    /** Ends a recording: `send` sends it as a voice message, else it is thrown away. */
    'voice.stop': { input: { recId: string; send: boolean; replyTo?: string }; output: { msg: Msg | null } }
    'stt.run': { input: { acct: string; chat: string; id: string }; output: { text: string | null } }
    'group.info': { input: { acct: string; chat: string }; output: GroupInfo & { names: Names } }
    'avatars.get': { input: { acct: string; ids: string[] }; output: Record<string, string | null> }
    /** Your emoji in the messages kept here (your texts and your reactions), for the picker. */
    /** `done`: the phone's sync is over, so an empty answer is final. */
    'emoji.seed': { input: { acct: string }; output: { counts: Record<string, number>; messages: number; done: boolean } }
    'search.run': { input: { acct: string; query: string }; output: { hits: SearchHit[]; names: Names } }
    /** The chat a notification left for the panel to open (Orca's own notification), once, or null. */
    'notify.pending': { input: undefined; output: { target: NoteTarget | null } }
  }

  interface PluginPanelEvents {
    'accounts.changed': { accounts: Account[] }
    'link.update': LinkUpdate
    'chats.changed': { acct: string }
    'messages.new': { acct: string; chat: string; messages: Msg[] }
    'messages.changed': { acct: string; chat: string; messages: Msg[] }
    'stt.progress': { acct: string; id: string; stage: 'download' | 'load' | 'transcribe'; percent: number | null }
    /** The microphone level (0-1), a few times a second. */
    'voice.level': { recId: string; level: number; seconds: number }
    /** The recorder stopped by itself (15 minutes, or an error); `voice.stop` still sends what it has. */
    'voice.ended': { recId: string; error: string | null }
    'stt.done': { acct: string; chat: string; id: string; text: string | null; error: string | null }
    /** A click on a native notification: open this chat at this message. */
    'notify.open': { target: NoteTarget }
  }
}
