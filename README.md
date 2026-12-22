# WhatsApp for Orca

WhatsApp and WhatsApp Business in Orca's right sidebar. The panel links to your phone as a linked
device, the way WhatsApp Web does: scan a QR code (or type a code on the phone) and your chats are
here. The phone stays the main device.

> This uses WhatsApp Web's own protocol through [Baileys](https://github.com/WhiskeySockets/Baileys),
> an unofficial library. WhatsApp does not allow third-party clients, and it can, rarely, block a
> number that uses one. Use it knowing that.

## What it does

1. **Link**: QR code, or "Link with phone number" (an 8-character code to type on the phone).
   Several accounts can be linked (for example WhatsApp and WhatsApp Business); the name at the top
   switches between them, renames them, unlinks them, and **mutes** one (its bell: no desktop
   notifications and no count in Orca's status bar; its chats and badges stay).
2. **Chats**: newest first, pinned on top, unread counts, muted chats (no notifications), archived
   chats folded at the bottom. Filters: All, Unread, Groups. The pencil starts a chat with a number.
   **To read**: the bookmark in a chat's header puts it in a "To read" section on top of the list
   (to read later) and marks it unread on WhatsApp, as the phone's "Mark as unread". Opening the chat
   takes it out; so does the bookmark on its row. The list is kept by this plugin, not by WhatsApp.
   **Copy messages**: hover a chat's row, click the copy icon, then **3h**, **1d**, **3d** or **7d**:
   that chat's messages of the time chosen go on the clipboard as one text, oldest first (date,
   sender, text, a line for each photo, voice message or file, and transcripts). With **+ files**
   on (the default, on macOS) the photos, videos, voice messages and documents go too, with the
   text as a .txt file and each file named in it: pasted in Orca, Finder, Mail or a chat they come
   as files; a plain text field then gets only the file names, so turn **+ files** off for text only.
   Stickers and "view once" files stay out; the downloads stop after 75 seconds and at 300 MB.
   Only the messages this computer has: when its history of the chat starts later, the note says how old the oldest one is.
3. **Chat**: messages as bubbles, with WhatsApp's formatting (`*bold*`, `_italic_`, `~strike~`,
   ``` `code` ```, quotes), links, mentions, replies, forwarded marks, reactions, edits, deleted
   messages, ticks (sent, delivered, read), polls, locations, contacts and group events.
   - **Groups**: sender names in colour; the header opens the group: description and members,
     admins first. Type `@` to mention a member (they are notified).
   - **Photos and stickers** load by themselves (up to 4 MB); a click opens a photo over the panel.
     **Videos** and **GIFs** play in the chat.
   - **Voice messages** play in a player like WhatsApp's: the voice's own sound bars (click one to
     jump there), time, speed 1×, 1.5×, 2× (kept between starts); one voice plays at a time.
     **Transcribe** turns one into text, on this computer: no audio leaves it (see below).
   - **Documents**: a card with name, size and the first page when WhatsApp gives one. Save opens
     Orca's save dialog (up to 64 MB, Orca's own limit; bigger files: Copy message, then paste in
     Finder); text files (txt, csv, json…) and pictures also preview in the panel.
   - The emoji picker (composer and reactions) starts with **Frequently used**: your five most
     used emoji. The first time it reads your messages and reactions kept here; then every reaction
     and every message you send counts.
   - Hover a message to react, reply, **forward** (to up to 5 chats, marked "Forwarded" as in
     WhatsApp), copy, edit or delete your own (for everyone), or save its file.
     Forwarding reuses WhatsApp's copy of a file: a very old photo or document whose copy WhatsApp
     has deleted arrives without its file. "View once" messages are shown only as a line here: they
     open, and stay, on the phone.
     Arrow Up in the empty box edits your last message (within 15 minutes).
     **Copy message** puts the sender (and number), chat, date, text and, on a Mac, the file itself
     (photo, video, voice, document, sticker; up to 100 MB) on the clipboard; elsewhere the text only.
     With a file, the clipboard holds files as Finder does (the text, when the message has some of
     its own, as a .txt beside the file): pasted in Orca (terminal or chat), Finder or a chat, they
     come as files; a plain text field gets the file names.
   - **Voice messages out** (macOS): with the box empty the microphone shows where Send is, as in
     WhatsApp. Click it to record: a red dot, the time and the live level show; the bin (or Esc)
     throws the recording away, the arrow (or Enter) sends it as a real voice message (Ogg Opus with its sound
     bars, as the phone records). Up to 15 minutes. Leaving the chat or closing the panel stops the
     microphone. The first time macOS asks to let **Orca** use the microphone (System Settings →
     Privacy & Security → Microphone). Orca's panel frame gets no microphone, so the plugin's worker
     records through macOS's own `osascript` (JavaScript for Automation, AVFoundation).
   - **Send**: Enter sends, Shift+Enter adds a line. The paperclip (or paste, or drop) attaches up to
     10 files of any type, up to 100 MB each; photos and MP4 videos go as photos and videos unless
     you tick "As file". The text goes with the first file.
4. **Search**: Cmd+F (Ctrl+F) or the magnifier searches chats by name or number, and the messages
   kept here: text, captions, file names and transcripts. A result opens its chat at the message. The panel takes the keyboard when
   the pointer rests on it, so Cmd+F works without a click first (never into the message box).
   **Text size**: Cmd (Ctrl) + "+" and "-" make the panel's text bigger or smaller, Cmd+0 goes
   back to the default (a little bigger than Orca's own text); the panel remembers it.
5. **Notifications**: a desktop notification for each new message (at most three in ten seconds),
   except muted chats and the chat open in a visible panel, which counts as read. The panel stays
   "offline" to WhatsApp, so the phone keeps showing its own notifications. See
   [Notifications](#notifications).

**Links** ask where to open: **Open in Orca** (Orca's own browser, through Orca's `orca` command line: on a Mac Orca installs it in /usr/local/bin from its Settings; on Linux the desktop app's own copy is used) or **Open in your browser**; tick **Always** to stop asking, Alt (Option) + click to choose again. Without the `orca` command, links open in your browser with a short note.

## Accents by holding a vowel

In every text box of the panel, hold a, e, i, o or u for a moment: the letter becomes à, è, ì, ò
or ù (Italian accents), and no "eeee" comes out. Hold e longer and è becomes é (perché). Capitals
work the same (È). A short press types the plain letter; Cmd+Z (Ctrl+Z on Linux) undoes one accent at a time.

On a Mac, holding a key opens macOS's own accent menu by default instead of repeating it. For the
plugin's direct accents, turn that off once and restart Orca:

```sh
defaults write -g ApplePressAndHoldEnabled -bool false
```

(`-bool true` brings the menu back.)

## Notifications

Each notification shows three lines: WhatsApp, then who wrote (and the group's name for a group),
then the text. Media without text show a label: 📷 Photo, 🎥 Video,
🎤 Voice message, 📄 Document: name, 📍 Location, 👤 Contact, Sticker; a caption follows the label.
With more than one account linked, the account's name follows on the second line.

On a Mac, install [alerter](https://github.com/vjeantet/alerter) once (version 26 or later:
`brew upgrade alerter` if you have an old one):

```sh
brew install vjeantet/tap/alerter
```

Then the notifications are native, with the WhatsApp icon, and a click brings Orca to the front and
opens the chat at that message. Pick the sound (or none) in Orca's **Settings**, under the plugin: **Notification sound**. Without alerter the sound is the one macOS gives Orca.

Without alerter (or off a Mac) Orca shows its own notification ("WhatsApp" as title, after the
plugin id Orca puts in front; "Sender · Group" over the text). A click
on it does not reach the plugin, but the chat waits: open the WhatsApp panel within a minute and it
opens that chat.

The status bar shows **💬 N**: the chats with unread messages, over all linked accounts (muted chats
do not count). It hides at none. Clicking it does nothing: Orca cannot open a plugin's panel from
the status bar. The item also keeps the plugin running while it is enabled: without it Orca stops
an idle plugin after about five minutes, and with the panel closed WhatsApp would disconnect and the
notifications would stop.

## Transcription on this computer

The first **Transcribe** downloads, once, to the plugin's data folder:

- ONNX Runtime's WebAssembly build (14 MB, from jsDelivr, checked against fixed SHA-256 hashes);
- the Whisper "large-v3-turbo" model, 8-bit (about 1.1 GB, from Hugging Face, fixed to one revision).

Whisper then runs in a thread of the plugin's worker, on up to 6 CPU cores: a short voice message
takes about 10-15 s, a minute and a half about a minute. It finds the language by itself. While it
works it needs about 4.5 GB of memory; the model leaves memory after five minutes without a voice
message. Only voice messages (Ogg Opus, what WhatsApp records) can be transcribed.

## Where things are kept

- The list of accounts: Orca's plugin storage.
- One random key per account: Orca's secrets (the OS keychain; plugin storage when the machine has
  no keychain).
- The session keys, chat list, contacts and the newest 1,000 messages of each chat: files sealed
  with AES-256-GCM under that key, in
  - macOS: `~/Library/Application Support/whatsapp-orca/`
  - Linux: `~/.local/share/whatsapp-orca/`
  - Windows: `%APPDATA%\whatsapp-orca\`
- Files once downloaded (pictures, stickers, voices, videos, documents): sealed files in the
  account's `media/` folder, up to 1 GB per account (the least used go first past that). Opening a
  chat again shows them without a download. They also stay in memory while used (up to 32 MB in
  the worker, 150 MB in the panel).
- Profile pictures: one sealed file per account. They show at once from it; a picture is asked
  again in the background after 3 days ("no picture" after 1 day).

Unlinking an account (switcher → bin) removes the device from the phone and deletes its files.
When the account is not connected at that moment, the files go but the phone still lists the
device: remove it there too (Settings → Linked devices).
Removing the plugin in Orca does not delete the folder above: delete it by hand if you want.

Nothing starts from zero: when Orca starts, the chat list and the messages come from these files at
once, and the connection only fetches what is new since the last time. Only the first link waits
for the phone's history.

Older messages: the phone sends its recent history when you link. "Load older messages" asks the
phone for more, 50 at a time; they arrive a moment later.

## Install and update

In Orca: Settings → Plugins → Git URL → `souhaibothmani/whatsapp-orca`. To update (keeps your
accounts), in a terminal on the machine that runs Orca:

```sh
orca plugin update souhaibothmani.whatsapp-orca
```

Do **not** use Remove to update: it deletes the plugin's storage and secrets (the account list and
keys), so every account must be linked again.

For notifications that open the chat on a click, on a Mac, install `alerter` once (version 26 or
later: `brew upgrade alerter` if you have an old one), then allow it when macOS asks. Without it,
Orca shows its own notification, with its logo (see **Notifications**):

```sh
brew install vjeantet/tap/alerter
```

## How it works

- `src/worker.ts`: the plugin's worker, the only part that talks to WhatsApp. It answers the
  panel's requests and posts what changes, in batches (Orca caps events at 256 KiB, 200 per 10 s).
- `src/session.ts`: one WhatsApp connection per account (Baileys), reconnecting with back-off;
  it fills the store from the phone's history and live events.
- `src/store.ts`, `src/auth.ts`, `src/vault.ts`: the sealed files.
- `src/convert.ts`: WhatsApp's messages to the panel's shape.
- `src/notes.ts`, `src/notify.ts`: what a notification says and when there is none; native
  notifications with alerter (`notify.ts` is shared by the Orca plugins, copied as it is).
- `src/stt.ts`, `src/stt-worker.ts`: the transcription thread (Ogg Opus decoding, Whisper).
- `src/voice.ts`, `src/voice-encode.ts`, `src/voice-worker.ts`: recording on macOS, and the
  encoding thread (Ogg Opus, only in `dist/voice-worker.mjs`).
- `panel/`: the screens, plain DOM in Orca's sandboxed frame, coloured from the `--orca-*` theme.
  The frame has no network: files come from the worker in pieces of 600 KB, uploads go to it in
  pieces of 45 KB (Orca caps a panel request at 66,560 bytes). Orca also lets a panel send at most 600
  messages in 10 s: every request goes through one queue that keeps under 450, and a refusal
  ("too many messages") is tried again after the wait Orca gives.

Orca installs a plugin from Git and never runs npm, so the worker and its libraries are bundled
into `dist/worker.mjs` and `dist/stt-worker.mjs`, which are committed. After changing `src/`:

```sh
npm install --ignore-scripts
npm run build
```

## Develop

```sh
npm test                                                   # logic + worker parts
npx tsc -p .                                               # types, against .orca/types
python3 -m http.server 8767 --bind 127.0.0.1 --directory .
CHROME=/path/to/chrome-headless-shell node dev/check.mjs out/   # the real panel, headless
XDG_DATA_HOME=/tmp/wa node dev/smoke.mjs                   # the built worker gets a real QR (never links)
```

Run the smoke check also from a copy of `dist/` and `dev/` in a folder with no `node_modules`
above it: that is how Orca runs the plugin, and a library left out of the bundle only fails there.

All names and numbers in `dev/` and `test/` are invented.

## License

GPL-3.0-or-later (see `LICENSE`). The bundled worker includes libsignal, which is GPL-3.0, so the
plugin as a whole is too. The licences of every bundled package are in `dist/THIRD-PARTY-LICENSES.txt`.
