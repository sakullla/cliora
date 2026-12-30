# Cliora Mobile Companion (`mobile-app/`)

The installed PWA and the Tauri 2 Android/iOS app use the same React interface and `cliora-remote-v2` protocol. Both target portrait touch screens.

## Starting a session

**New session** starts with the last project and tool; type and press Start. Chat or Terminal, another folder, a worktree, a preset or a past session are one tap away. The tool list reflects the enabled installations on the paired computer. A failed chat launch can be switched to Terminal while keeping the folder and draft. A start that succeeds after the page was left is offered as a message and does not interrupt. A start without an answer may have worked: look at the list of sessions first.

New sessions default to Normal. YOLO requires Full Control, the desktop permission for persistent rules and autoApprove, and support from the tool in the selected mode. Changing the mode or tool clears YOLO. Local terminals launched by phone open in the workbench without changing the desktop terminal preference. They are in the list on Home. The screen keeps the desktop grid, so swipe horizontally to read long lines. It has the palette of the desktop terminal, light or dark with the phone, and keeps text readable when the tool coloured its output for the other theme. The desktop keeps up to 5000 lines per terminal that scrolled away, so the phone can scroll back to them: drag up and down for that. In a tool that reads the mouse the drag scrolls the tool, which needs the permission to write.

## Home

- **Unread.** A conversation with a new reply, a completed or a failed turn since the last visit has a heavier name and a dot; a terminal only when it ends. The filter has "Unread" and More has "Mark all as read". What was read is kept on this phone, per computer, for up to 200 sessions. Sessions found when a computer is paired count as read, and so does one that was started and finished between two looks of this phone.
- **All computers.** With two or more computers the switcher offers one list of all of them, at most one read every four seconds per computer and only while the list is visible. A session of another computer opens after that computer was reached; otherwise the page stays and says why. The search finds sessions by name on every connected computer and reads the history of the one in use.

## Conversations and terminals

- Short replies (up to 12, in Settings, part of the backup) and suggestions of the CLI fill the empty message box. "Recently sent" lists up to 20 messages of the conversation; ArrowUp in an empty box brings back the last one.
- Selected text of a reply, a code block or a step can be quoted. While something is selected, its message stands still.
- The input of a terminal takes several lines. A tool that accepts a paste as one piece gets them together, otherwise each line is a command of its own and is confirmed first. Drafts of terminals may hold passwords, so they are kept in memory only.

### Files

Pictures travel inside the message. Files are uploaded first, in chunks of 256 KiB that go on where the computer stopped, up to 5 MiB each and 8 pictures and files per message. The computer stores them under `sakullla/cliora-uploads` in the local data folder of the user, outside every repository and outside the protected data folder of Cliora, under random names; on Unix the folders are 0700 and the files 0600. One phone can hold 200 MiB that were not sent.

They are deleted 24 hours after the last chunk when they were not sent, 7 days after their session was closed, and at once with the history of the session. Files of a queued message stay. The check runs at the start and every hour.

Attaching a file asks for no approval; what the agent reads later through Cliora does. Sessions on SSH hosts and remote endpoints and terminals take no files. When the computer refuses a message because a file is gone, the phone asks for each file and marks only the missing ones, which then get a new upload.

## Notifications

Alerts of the app and background push share four kinds per computer. The computer that pushes filters by the kinds chosen for it, also while another one is in use; the page says so. "Mute this session" is in More of a conversation and of a terminal: completions and failures stay silent, approvals and questions still come. A muted conversation is followed through a restore by the id of its CLI; a muted terminal is forgotten once the computer no longer lists it. Session names appear only after "Show session names in notifications" was turned on. Commands, code, paths and replies never do. A turn that the user stopped is not reported as completed, and a phone that was revoked gets no push.

## Older computers

A computer names what it supports in `host_status.features` (`reply_marker`, `attachment_upload`, `push_preferences`). Without a name its feature is not offered: no unread marks, no files, and push of every kind with the explanation. `tests/ui/mobile/older-desktop.spec.ts` walks through the app with such a computer.

## Keeping the two clients in sync

Build with `npm --prefix mobile-app run build`. The native shell, desktop web server and relay image consume `mobile-app/dist`. Rebuild the desktop and the relay web assets along with the mobile app when shipping changes. The build stamps the service worker with the current static asset list so the installed PWA can restart offline and load the QR decoder. Pairing and live RPC still require a reachable desktop.

Keep feature UI, permissions and typed RPC calls in the shared frontend. Add each mobile command to `lib/mobileClient.ts`, `lib/webEngine/engine.ts`, Rust `commands.rs` and the Tauri handler list. Check both clients with the same desktop fixtures. The launcher reads the selected desktop's current catalog and directories, including drive roots. A phone's photo picker is only used for local images.

Both clients accept the full pairing link, a live QR scan or a photo of the code. Only the desktop web origin can redeem a short code. The native app and relay PWA never send short codes to another origin. A newly installed iOS PWA may have separate storage from the browser. Install first and pair inside the installed app. Each installation keeps its own identity.

Local notifications suppress alerts for the foreground conversation. The native shell uses the OS notification plugin. The PWA can use the service worker and separately subscribe to Web Push on supported computers. Raw LAN discovery is native-only. The browser can use compatible routes advertised by the desktop or configured in Settings.

## Architecture

- **Frontend (`mobile-app/src/`)**: React 19 + TypeScript + Vite 8 + `@xterm/xterm` mobile UI.
  - Reuses zero-`@tauri-apps/*` shared models, types, Diff engine, batch approval logic, ACP event folding, and i18n catalog from the root repository via the `@cliora/*` path alias (`../src/*`).
  - Pure testable mobile domain models live in `mobile-app/src/models/companionModels.ts` (Attention prioritization, three-state connection transitions, read-only & high-risk capability gating, PTY width ownership & accessory key encoding, offline overview cache freshness).
  - All text is in `src/i18n/areas/` in Chinese and English. `tests/native/mobile-ui-text.test.mjs` rejects text in components, also in object properties and through variables of the same file, the raw `message` of a failure, and unused keys. `useErrorText` turns a failure into words; it keeps the reason a computer gives and words a timeout or a lost line itself.
  - Pages are built from `src/components/ui`; the rules are in `docs/architecture/paper-white.md` under "The phone".
- **Native Shell & E2EE Engine (`mobile-app/src-tauri/`)**: Standalone Tauri 2 Mobile Rust crate (`staticlib`, `cdylib`, `rlib`, `mobile_entry_point`) implementing persistent device Ed25519 identity, multi-desktop host profiles, QR/text pairing, mutual X25519 + Ed25519 + ChaCha20-Poly1305 E2EE, multi-path route failover (`LAN -> Tailscale -> Tunnel -> Self-Hosted Relay`), ACP/PTY catch-up cursors, offline overview caching, and local notifications.

## Security & Scope Invariants (R10 / R11)

- Zero official cloud relay or cloud account requirement: direct LAN/Tailscale preferred, optional user tunnel or self-hosted `cliora-mobile-relay`.
- Prompt Secrets red line: mobile can never approve or read raw Prompt Secrets; pending secret requests are one line of text with aliases and a countdown.
- High-risk persistent permission rules and `autoApprove` / YOLO launches remain locked until explicitly enabled on desktop.
- Desktop heavy-config writes (CLI config edits, plugin/agent/skill/MCP installs, prompt/rule CRUD, WebDAV sync, memory writes, SSH host CRUD) are intentionally omitted.

## Known limits

- The computer says that something moved, not which session. While it keeps speaking without a visible change, the command of a request that was replaced by one that looks the same can stay on Home until the next summary, about 0.4 seconds and the time of the answer. If the waiting session itself moves all the time and its command was the same three times in a row, it can stay until the text was read again, at most 1.5 seconds after the last read. The conversation itself always shows the current request.
- iOS and Android devices with their cameras, file pickers and text selection, real keyboards, the push services of browsers and real Git repositories have not been verified; the tests and pictures are Chromium with a simulated computer.
- If a worktree was created and the start then failed, the computer does not say where the worktree is. The protocol has no field for it.
- A note on a changed line that was not saved lives in memory only, until the app is closed or reloaded.
- Background push works for one computer at a time. A subscription of an earlier version whose computer cannot be confirmed is shown as off and has to be turned on again.
- When the browser changes its push address, alerts can be missed until the Notifications page is opened.

## Development & Verification

```bash
# Install frontend dependencies
npm --prefix mobile-app install

# Type-check & build mobile web bundle (outputs to mobile-app/dist)
npm --prefix mobile-app run build

# Check mobile models, IPC coverage and web protocol interoperability
node --test tests/native/mobile-*.test.mjs

# Run the PWA and simulated native bridge scenarios in Chromium
npx playwright test tests/ui/mobile

# Draw every screen from synthetic data and check overflow, primary buttons and touch targets.
# --strict also fails when a scene could not be drawn.
node scripts/capture-mobile.mjs --size all --theme all --locale all --strict

# Compare with the pictures of an earlier build
node scripts/capture-mobile.mjs --dist /tmp/earlier-dist --out /tmp/shots/before
node scripts/capture-mobile.mjs --out /tmp/shots/after --compare /tmp/shots/before

# Work on a build of your own instead of mobile-app/dist
(cd mobile-app && npx vite build --outDir /tmp/mobile-dist --emptyOutDir && node scripts/precache.mjs /tmp/mobile-dist)
CLIORA_MOBILE_DIST_DIR=/tmp/mobile-dist npx playwright test tests/ui/mobile

# Run Rust companion engine tests & clippy
cargo test --manifest-path mobile-app/src-tauri/Cargo.toml
cargo clippy --manifest-path mobile-app/src-tauri/Cargo.toml --all-targets -- -D warnings
```

## iOS / Android Native Packaging

See [src-tauri/MOBILE_BUILD.md](./src-tauri/MOBILE_BUILD.md) for full `tauri android` / `tauri ios` initialization, manifest/Info.plist permissions, and platform-gated Linux host verification notes (Android APK/AAB requires JDK 17 + Android SDK/NDK; iOS Xcode/IPA requires macOS + Xcode).
