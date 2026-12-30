<div align="center">

<img src="src-tauri/icons/128x128@2x.png" width="96" alt="Cliora" />

# Cliora

**One desktop app for all your AI coding CLIs.**

Launch, configure, switch and revisit Codex, Claude Code, OpenCode, Kimi Code and 15 more AI coding command line tools from a single window.

[Download](https://github.com/sakullla/cliora/releases/latest) · [中文](README.md) · [Technical reference](docs/reference.md) · Companion app: [Twiglane](https://github.com/sakullla/Twiglane)

![Codex and Claude Code side by side in the Cliora workbench](docs/screenshots/workbench-en.png)

</div>

## Why Cliora

Running several AI CLIs at once usually means one config file per tool, hand-editing JSON/TOML to switch providers, hunting through terminal windows, guessing how much quota is left, and losing last week's conversation. Cliora brings all of that into one local desktop app:

- **One workbench for every session** – a built-in terminal runs multiple CLI sessions side by side, with a session rail, split view, find and quick input. Ended sessions resume in one click.
- **Configuration without hand-editing files** – keep several named profiles (provider, model, key) per CLI. Changes are previewed, backed up before writing, and can be undone.
- **Know your quota and spend** – official subscription quotas plus GLM, Kimi, MiniMax, Sub2API and New API balances; token and estimated cost by tool, model and project.
- **Find any past session** – local CLI histories are indexed for full-text search, favorites and export, and resume in their original directory.
- **All resources in one place** – MCP servers, Skills, Agents, plugins, memories and prompts, maintained once and deployed to several CLIs.

## Screenshots

| Projects and active sessions on Home | Questions and conversation history in Records |
| --- | --- |
| ![Home](docs/screenshots/home-en.png) | ![Sessions](docs/screenshots/sessions-en.png) |

![Usage trends for tokens, estimated costs and requests](docs/screenshots/usage-en.png)

> These Chromium screenshots use synthetic data. They contain no real accounts, keys or sessions.

## Everyday tasks

| Task | Where to start |
| --- | --- |
| Start a task | Choose a project and tool on Home, then type your request. Use `@` to mention files or `/` to pick a command. |
| Find a session or command | Press `Ctrl+K`. In a focused terminal on Windows or Linux, press `Ctrl+Shift+K`. On macOS, use `⌘K` throughout. |
| Compare two sessions | Open **More → Pane layout** in the workbench title bar, choose **Add pane**, then search for the other session. Double-click a pane title to enlarge it or restore the layout. |
| Revisit a conversation | Search by title or message in Records. Open a result, step through matches, then return to your previous reading position. |
| Adjust environment variables for one launch | Choose **… → Environment variables** in the configuration toolbar or the conversation header in Records. Manage reusable groups in the Library. |

**Codex terminals** pass selected ordinary variables to the shell through launch arguments when starting or resuming a session. These arguments may appear in the system process list. Mark keys and passwords as sensitive. Sensitive values travel only through the process environment and may be filtered by Codex's shell policy. Restart the session after changing variables. Cliora leaves your global configuration intact.

## Features

**Workbench** – run CLIs inside the app, many at once; choose tool, folder, normal or YOLO mode and an initial prompt, optionally in a fresh Git worktree; quick input in the title bar, find, split, paste images/files; run CLIs on remote hosts over SSH.

**On the phone** – pair a web app (PWA) or the phone app with your computer to read, answer and approve sessions and to use terminals, directly or through your own tunnel or relay, without a cloud account; unread results and the sessions of all paired computers in one list; short replies, recently sent messages, quoting selected text, photos and files; terminal input with several lines; alerts and background push by type, muted sessions, and no session names in notifications unless you turn them on. Files sent from the phone are kept in a private folder outside your repositories and deleted 24 hours after an upload that was not sent, 7 days after the session was closed, or together with its history. Verified in Chromium with a simulated computer only: iOS and Android devices and the push services of browsers are unverified.

**Profiles and accounts** – named profiles per CLI with shared common settings; model lists fetched from the provider; connectivity checks that do not call billable inference; multiple OAuth accounts (e.g. Codex, OpenCode, Pi) bound to profiles; encrypted backups before every native file write, with external edits detected first.

**Quota and usage** – official and third-party quotas on one card with manual or scheduled refresh; an embedded JavaScript editor for custom relay-site queries (no Node or Python needed); daily trends, cache hit rate and estimated cost.

**Library and resources** – prompts and long-lived rules with project and tag filters; MCP, Skills, Agents, plugins and memories in each CLI's native format; prompt secret references that keep only `{{cliora-secret:<id>}}` in the body while the value stays in the local credential store, usable by a CLI through the secret MCP entry (`list_secrets`, `list_secret_executors`, `use_secret`, `read_secret`) or the CLI fallback, with a fresh confirmation on every raw read.

**Projects and collaboration** – group related repositories into a business project; hand AI changes to [Twiglane](https://github.com/sakullla/Twiglane) for review and commit, with the result reported back; encrypted bundles or WebDAV sync between devices.

**Details** – light, dark and system themes; Chinese and English UI; tray menu for quick launches; in-app updates.

## Supported CLIs

| On by default | Enable in Settings when needed |
| --- | --- |
| Codex · Claude Code · Grok · Pi · OpenCode | oh-my-pi (OMP) · Cursor · Kimi Code · Qoder CN · ZCode · DeepSeek Harness · CodeBuddy · MiMo Code · MiniMax Code · Cline · Devin · Command Code · Antigravity · Kiro |

Capabilities differ per CLI. Unsupported features are hidden rather than substituted; see the [technical reference](docs/reference.md) for the per-tool matrix.

## Install

Download the package for your system from [Releases](https://github.com/sakullla/cliora/releases/latest):

| System | Package |
| --- | --- |
| Windows x64 | `Cliora_x.y.z_x64-setup.exe` |
| macOS (Apple silicon) | `Cliora_x.y.z_aarch64.dmg` |
| Linux x64 | `.AppImage` or `.deb` |

Cliora does not bundle the AI CLIs themselves; install them following each tool's instructions. Cliora detects installed versions and shows install or upgrade commands.

> **macOS:** the app is not notarized by Apple. On first launch, Control-click the app in Finder and choose Open, or run `xattr -dr com.apple.quarantine /Applications/Cliora.app`.

## Privacy

- Everything stays on your machine: profiles, the session index and usage statistics live in a local database. Cliora does not upload session content or usage.
- Secrets go to the system credential store (Windows and Linux) or user-only local files (macOS), never into ordinary profile records.
- Data leaves the device only when you enable WebDAV sync, encrypted, to your own server.
- Prompt secret values never enter the prompt body, the database, search or previews, copied text, export bundles, WebDAV sync or remote-host context. A prompt holds references only, and the audit trail records the id, the operation, allow/deny and a result code. A per-target installation writes the generated entry's command and installation id, never a value.

## Build from source

Requires Node.js, Rust 1.90+ and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```sh
npm ci
npm run tauri dev
npm run tauri build
npm run verify
cargo test --manifest-path src-tauri/Cargo.toml
```

README screenshots are generated with mock data by `node scripts/capture-readme.mjs` (start `npm run dev -- --port 14736` first). Architecture rules, adapter extension points and platform evidence are in the [technical reference](docs/reference.md) and [AGENTS.md](AGENTS.md); CI and releases are described in [.github/RELEASING.md](.github/RELEASING.md).

## Contributing

Issues and pull requests are welcome. Commits use `feat:` / `fix:` prefixes; include screenshots for UI changes.
