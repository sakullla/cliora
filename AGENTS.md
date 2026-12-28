# Repository Guidelines

## Project Structure & Module Organization

Cliora is a React/TypeScript desktop CLI manager powered by Tauri 2 and Rust.

- `src/features/`: feature UI; `src/components/`: shared components; `src/lib/`: helpers and typed native IPC; `src/types/`: frontend contracts.
- `src/adapters/`: the single frontend adapter package.
- `src-tauri/src/adapters/`: the single backend adapter package: registry, capability ports, CLI implementations, and quota providers.
- `src-tauri/crates/`: internal Cargo workspace crates inside `src-tauri/Cargo.toml` with zero dependency on `tauri`, `wry`, `webview2`, or `src-tauri/src/adapters/`:
  - `cliora-core`: pure domain types, `safe_fs`, `process_environment`, `background_process`, `windows_registry`, `process_tree`, `terminal_replay`, `workspace_files`, `credentials`, `native_format`, `portable_crypto`, `skill_manifest`, and `secret_primitives`.
  - `cliora-storage`: SQLite `database` and schema migrations (depends only on `cliora-core` + `rusqlite`).
  - `cliora-acp-core`: pure ACP protocol v1/v2, `timeline`, `capabilities`, `media`, `permission_profile`, `services`, `io`, and HTTP/WebSocket `transport`.
  - `cliora-remote-core`: pure SSH target/proxy/password/operations/read-cache/agent-protocol/agent-store/agent-bootstrap/agent-pool and Twiglane SSH trust/config primitives.
- `src-tauri/src/`: `cliora` (`cliora_lib`) desktop shell, Tauri commands, adapters, launch, history, sync, and re-exports of the workspace crates. Sibling standalone manifests (`mobile-protocol/`, `mobile-relay/`, `remote-agent/`, `mobile-app/src-tauri/`) remain independent of `src-tauri/Cargo.toml`.
- `mobile-app/`: the phone app and PWA, one React interface for both, with its own tokens, dictionaries and build; see `mobile-app/README.md`.
- `tests/ui/`: Playwright specs; `tests/native/`: Node tests; other `tests/` subdirectories and `src-tauri/tests/`: Rust test sources. Sanitized inputs live in `tests/fixtures/`.
- `src/assets/tools/` and `src-tauri/icons/`: visual assets. `scripts/` contains verification utilities; `docs/` holds design and verification material.

## Build, Test, and Development Commands

Install Node.js, Rust 1.100+ (required by the Tauri 2 / deep-link / single-instance stack), and platform-specific Tauri prerequisites, then run `npm ci`.

The app registers the `cliora://` scheme through the deep-link plugin; `cliora://review` is the inbound side of the Twiglane review protocol implemented in `src-tauri/src/twiglane.rs` (v3, with strict v2 compatibility). Windows development builds and Linux register the scheme at runtime, macOS only through an installed bundle, so scheme registration is not verified by a build.

- `npm run tauri dev`: run the desktop application.
- `npm run dev`: run the frontend only; native storage is unavailable in browser mode.
- `npm run build`: type-check TypeScript and build with Vite.
- `npx playwright install chromium-headless-shell`: install the browser test prerequisite.
- `npm run verify:projects`: reuse the current build (rebuild when inputs change) and run the business-project, large picker, and dialog menu regressions.
- `npm run build:mobile`: type-check and build the phone app into `mobile-app/dist`, which its Playwright specs (`tests/ui/mobile`) read.
- `npm run verify`: run Node tests, Playwright tests, and the frontend build.
- `npm run test:unit:all`: run Rust workspace library tests (`--workspace --lib`), then Node tests.
- `cargo test --manifest-path src-tauri/Cargo.toml --workspace --lib`: run all Rust workspace library tests.
- `cargo test --manifest-path src-tauri/Cargo.toml -p cliora-core --lib` (or `-p cliora-storage`, `-p cliora-acp-core`, `-p cliora-remote-core`): fast incremental compile & test for non-Tauri core crates (`[profile.dev]` and `[profile.test]` use `debug = "line-tables-only"` while preserving `opt-level = 3` on `argon2`/`blake2`; same-machine Windows measured timings: incremental compile+test `cliora-core` 2.4s, `cliora-storage` 2.4s, `cliora-acp-core` 2.4s, `cliora-remote-core` 8.5s, 4-core-crate warm `--lib` 2.7s; warm no-op `--workspace --all-targets` clippy 1.2s–1.8s vs 44.3s pre-split full clippy; full post-split/pruned `cargo test --workspace --lib` 39.0s [229 passed, 3 ignored] and `npm run test:unit:all` 43.0s vs pre-split baseline ~241s Rust `--lib` / 234.5s `npm run test:unit:all` on commit `f2e49a0b`).
- `cargo clippy --manifest-path src-tauri/Cargo.toml --workspace --all-targets`: run the Rust workspace lint check used in CI.
- `npm run tauri build -- --no-bundle`: build a desktop executable.

## Coding Style & Naming Conventions

Match existing code: two-space indentation, single quotes, and semicolons in TypeScript; four-space indentation and snake_case functions/modules in Rust. Use PascalCase React component filenames and colocated `*.module.css` styles. TypeScript enables strict and unused-code checks. No ESLint or Prettier configuration is present.

## Navigation & Interface Density

- Visual rules (one primary button per screen, green for running, rows, cards, when secondary actions show, session names) are in `docs/architecture/paper-white.md`. Follow them for every page change.
- The sidebar is in `src/styles/shell.css`. On the workbench it lists the sessions above one row of navigation icons; folded (`--rail-folded-w`: `56px`, on macOS `76px`, the width of the traffic lights), it keeps the session icons, expand, new session and one menu button. Every other page, and a workbench without sessions, has a `240px` sidebar (`--nav-rail-w`) with a name beside each icon, which only the user folds to icons (`--nav-folded-w`). The workbench entry there counts the waiting and running sessions. Sessions are listed on the workbench only. The two folds are stored apart. At window widths up to `760px` the navigation becomes a top bar and the sessions move into the switcher in the title bar.
- The session title bar starts at one place in every session (`--stage-pad`), beside a conversation and a terminal alike. Do not align it with the content below.
- Interface density (`src/lib/interfaceDensity.ts`, `src/styles/tokens.css`) is `compact`, `standard` or `relaxed`. Automatic never picks `compact`. Heights that JavaScript lays out with live in `DENSITY_METRICS` and must equal the tokens; a Node test compares them.
- The CLIs on the tools page are one line that slides sideways and never wraps; the input of a new conversation is at the bottom from the start; the home page has the repositories, last used first, above the managed CLIs.
- A name column never gets `minmax(0, …)` beside columns that take their content's width: give it a readable minimum (the repository list keeps 140px, or the whole name) and start the one-line layout only where all columns fit at their widest (relaxed density, English, a missing checkout). After changing the repository rows, run `CLIORA_LAYOUT_SCAN=<folder> npx playwright test workspace-projects --grep "layout scan"` on a fresh build; it measures window widths from 720 to 3000px, every 12px, and is not part of the suite.
- Selection, badges, cards and spacing use the shared tokens; `tests/native/style-tokens.test.mjs` rejects literals and the old selection styles, without exceptions for pending files.
- Codex and Claude records are read again after the upgrades that classify injected messages, and may then store the message kind `agent_notification` (Codex `<subagent_notification>` since 0.4.291, Claude `<task-notification>` since 0.4.292). 0.4.290 and earlier do not know that kind: a Codex or Claude session that holds one reports a damaged body cache there (`会话正文缓存损坏`, or `子会话缓存损坏` for a Claude subagent) until a record scan of that version reads its log again. 0.4.291 reads everything 0.4.292 writes: it knows the kind, ignores the added `skillName`, and has the same database version (44); until its own scan it shows skill instructions as project context without the name. Release notes must say so.
- The phone app follows "The phone" in `docs/architecture/paper-white.md`. Its text lives in `mobile-app/src/i18n/areas/` in both languages; `tests/native/mobile-ui-text.test.mjs` rejects text written into a component, the raw `message` of a failure, and keys that nothing uses. Errors reach a page through `useErrorText`, never as `error.message`. A toast must not cover anything to tap below it: `tests/ui/mobile/toast.spec.ts` compares the boxes, and a page that does not use `Page` marks its scrolling part with `data-toast-room`. After changing a screen, run `node scripts/capture-mobile.mjs --size all --theme all --locale all --strict` on a fresh build. It is Chromium with synthetic data: iOS, Android, real keyboards, the push services of browsers and real Git repositories are unverified until recorded otherwise.
- This layout is verified in Chromium with synthetic IPC only. Window buttons, dragging, display scaling and fonts on macOS, Windows and Linux are unverified until native evidence is recorded.

## Testing Guidelines

Use `*.spec.ts` for Playwright tests and `*.test.mjs` for Node tests. Add regression coverage for changed behavior and sanitized fixtures for CLI formats. No numeric coverage threshold is configured. Browser mocks do not establish native platform acceptance; record actual platform evidence separately.

The browser suite is CPU-bound: a new page and a cold app load cost about 0.9 CPU-seconds before any action runs. Most `ui` specs therefore import `test` and `expect` from `tests/ui/sharedPage.ts`, which runs each test on one page per worker and resets it between tests; every test stays independent and checks that reset before it starts. Tests that use `page.clock`, granted permissions, a second page or context, or `test.use` context options are marked `freshPage('reason')` or keep importing from `@playwright/test`. Set `PLAYWRIGHT_SHARED_PAGE=0` to give every test a new context and page when looking for cross-test pollution or collecting traces and videos. The fixture uses Playwright private fixtures, so re-check it whenever `@playwright/test` is upgraded. Add a variant (theme, width, locale) only when the variant itself can fail. Wait on DOM, IPC, or `expect.poll` state rather than `waitForTimeout`. Keep a fixed wait only as a deliberate "nothing else happens within N ms" window, and say so in a comment. `playwright.config.ts` defines three projects. `terminal-gpu` matches `workbench-webgl.spec.ts` and `workbench-terminal-webgl.spec.ts` via `testMatch` on one SwiftShader worker. `terminal` matches `workbench-terminal.spec.ts` on at most `PLAYWRIGHT_TERMINAL_WORKERS` workers (default 3). `ui` runs every other spec via `testIgnore`. The terminal projects are listed first so they never become the tail of the run.

`npm run build && node scripts/measure-memory.mjs` measures the web side after long use (14 mixed sessions, synthetic IPC): JS heap, nodes, listeners, WebGL contexts and switch cost in Chromium, or the web content process of a WKWebView of its own with `--engine webkit` on macOS. Compare two builds with `--dist <folder>`; it is not part of the suite. Rows of a hidden conversation are released, so view state a reader can change inside the timeline belongs in `useViewMemory`, not in `useState`.

## UI Capture

Run `node scripts/verify-ui-captures.mjs` to build and capture the entire desktop gallery through **one Vite preview server and one shared Chromium browser** with a bounded concurrent page pool. It writes `docs/verification/product-ui-ux/index.html`, `README.md`, and a unified `manifest.json` (recording `acceptance: { kind: 'playwright-synthetic-ipc', nativePlatform: 'unverified' }`, `shots`, and `failures`). The pictures are not a local project and are not native platform acceptance. Do not resize or cover the Cliora window to produce these Playwright captures; the script sets its own viewport.

Common options for `verify-ui-captures.mjs` and `capture-product-ux.mjs`:

- `--skip-build`: reuse the current `dist/` build without running `tsc -b && vite build`.
- `--list`: print all capture areas (`home`, `tools`, `configuration`, `library`, `rule-results`, `records`, `memory`, `sync`, `settings`, `workbench`).
- `--only workbench,memory`: capture only the listed areas; `--workbench-only 'workbench-acp-*'` further narrows `workbench` scenes.
- `--theme all|light|dark`: defaults to `all`. In default curated mode, each scene is assigned a single target theme (`sceneTheme`) before page launch, avoiding double-execution waste while keeping both themes represented.
- `--size all|1360,900,720`: defaults to `1360` (minimum native desktop width is `720`; `640` requires explicit `--size` or `CLIORA_CAPTURE_640=1` / `--compat-640`). `1920` and `2560` capture whole 1080p and 2K screens (`1920x1080`, `2560x1440`); every other width keeps its area's own height. The `settings-cli` scene is the exception: it lowers the window to `480` at every width so that the list scrolls under its sticky heading.
- `--full`: expand every area to its full scene list across all requested `theme × width` combinations.
- `--locale zh|en|all` (or `CLIORA_CAPTURE_LOCALE`): defaults to `zh`, which keeps the existing folders and file names. `en` writes `en/<area>/` with `-en` file suffixes; `all` runs zh then en. Every shot in `manifest.json` records its `locale`. Scenes name controls by their Chinese text through `captureText` in `scripts/capture-ready.mjs`, which looks up the English text in `src/i18n/catalog.ts`.
- `--density compact|standard|relaxed` (`verify-ui-captures.mjs`): fixes the interface density of every page and records it in the manifest's `matrix`. Without it each page uses the automatic rule, which follows the available screen height: `relaxed` from 1440 CSS pixels, `standard` below. `compact` is only ever chosen by hand. File names do not carry the density, so give each run its own output directory.
- `CLIORA_CAPTURE_JOBS`: concurrent page pool size inside the single shared Chromium browser (default `3`; set `1` for serial execution).
- `CLIORA_PRODUCT_CAPTURE_OUT` / `CLIORA_CAPTURE_OUT`: override the output directory so a focused run does not replace an existing full gallery.
- `CLIORA_PREVIEW_URL`: attach to an already-running preview/dev server (for example `http://127.0.0.1:1420` during `npm run tauri dev`) instead of starting an ephemeral Vite preview.

Individual area modules (`scripts/capture-ui.mjs`, `scripts/capture-workbench.mjs`, `scripts/capture-configuration.mjs`, `scripts/capture-memory.mjs`, `scripts/capture-sync.mjs`, `scripts/capture-library-rule-results.mjs`) can also be executed directly with the same `--theme`, `--size`, `--only`, `--full`, and `--list` flags. For example:

```sh
node scripts/verify-ui-captures.mjs --skip-build --only workbench
CLIORA_PREVIEW_URL=http://127.0.0.1:1420 node scripts/capture-ui.mjs --tools --theme light --size 1360
```

- `workbench` covers the redesigned centered direct-prompt launcher, conversation-first Chat/ACP timeline, expanded/collapsed process pills, `@`/`/` composer menus, Layer-1 blocking cards (permission, batch approval, access, elicitation, auth), ended recovery, Layer-2 status/queue bar, focused Changes & Diff drawer (plus error state), active PTY & split panes, macOS `40px` chrome + `72px` folded sidebar (`trafficLightPosition {x:14, y:20}`), and `720px` narrow desktop layout.
- Non-workbench areas cover redesigned Home & workspace projects/worktrees, Tools (quota, plugins, agents, skills, MCP conflict), Configuration & read-only native-login accounts, Library (prompts, MCP batch, rules & rule-results), Records & Usage (including Grok & Qoder CN), Memory, WebDAV Sync, and Settings/Remote hosts/Write recovery.
- `scripts/capture-feedback.mjs` stays separate because it rebuilds the reported desktop screenshots of both feedback rounds (the first seven, the `paper-*` scenes: the workbench with 18 sessions, a new conversation, the pages, and the Windows title bar with the sidebar folded, and the `redesign-*` scenes: the sidebar open and folded, a long reply, a running patch, the Inspector's turns, records search and notifications, tools) and measures the first screen: visible repositories, configurations and sessions, and where the conversation starts. It defaults to the light theme at `1160` (the reported `1160x780` window), `1920` and `2560`, adds `1440` for the two tools scenes whenever several widths are asked for, writes `docs/verification/feedback-scenes/` (or `CLIORA_CAPTURE_OUT`), and records `metrics` for every shot. `CLIORA_PRODUCT_BUILD_OUT` points it at another build for a before/after comparison, `CLIORA_CAPTURE_SOURCE` names that build in the manifest, `--density` works as in `verify-ui-captures.mjs`, every shot records the density it used, and `--allow-overflow` records overflow without failing, for a build whose defects are already known. Its data in `scripts/capture-feedback-fixtures.mjs` is synthetic; keep real names and paths out of it.
- `scripts/capture-review-roundtrip.mjs` stays separate because it drives both Cliora and Twiglane previews together (defaulting to 3 key moments; `--full` records all intermediate and feedback states in both themes).
- Shared Playwright fixtures (`scripts/capture-workspace-fixtures.mjs`, `scripts/capture-prompt-fixtures.mjs`, `scripts/capture-review-fixtures.mjs`) and `previousCaptureCleanup` (`scripts/capture-ready.mjs`) are preserved; every shot checks for zero `pageerror` and zero horizontal overflow, prunes obsolete PNGs owned by the previous manifest only on a clean run, and closes Chromium and Vite preview cleanly in `finally` blocks.

## Commit & Pull Request Guidelines

Recent history uses `fix:` and `feat:` prefixes, often with Chinese summaries. Keep commits focused. PRs should explain behavior changes, link relevant issues, list validation results, and include screenshots for UI changes. Identify unverified platform behavior explicitly.

## Architecture & Security

Adapter architecture is a mandatory repository constraint:

- Keep adapter implementations under **at most two module/package roots**: `src-tauri/src/adapters/` for Rust and `src/adapters/` for TypeScript. The `src-tauri/` Cargo workspace (`src-tauri/crates/*`) separates non-Tauri core libraries for incremental compilation and testing only; Rust adapters stay exclusively inside `src-tauri/src/adapters/` and must never be split across crates or relocated into another package root.
- Group each CLI and quota supplier in its own directory within those roots. Its paths, native commands/protocols, schemas, parsers, configuration mappings, query templates, and authentication/session environment variables (including `remove_environment`) belong there.
- Shared services and UI consume capability interfaces and registry metadata. Do not dispatch on concrete CLI/provider IDs in commands, account/resource/usage services, or shared UI.
- Register implementations at a composition root. Adding a CLI or supplier must not require editing service switch statements or adding parallel hardcoded ID catalogs.
- Split independent capabilities (configuration/launch, accounts, plugins, agents, official quota, third-party quota). Unsupported capabilities are absent or explicitly unavailable with a reason; do not silently substitute providers/authentication.
- Expose management support through registry descriptors and hide unsupported tabs/actions. Preserve errors and recovery controls for supported capabilities that temporarily fail; do not infer support from CLI names in shared UI.
- Discover existing CLI logins through the account adapter's native-directory/observation ports. Keep read-only native login snapshots separate from managed account records: never automatically adopt, copy credentials, refresh tokens, or expose logout controls merely to display a login. Native paths and environment overrides remain adapter-owned; return sanitized identity/status only.
- Tested CLI releases are evidence, not exact version locks. Adapters own compatibility ranges and known breakage exclusions; allow ordinary patch/minor updates and validate native capabilities/responses. Do not replace CLI version policy with protocol/template/schema version checks, which remain exact.
- Keep state machines, concurrency/cancellation, safe filesystem/process primitives, credential access policy, cache/scheduling, and transaction/backup logic in shared services. Adapters must not bypass these protections.
- Keep domain/IPC contracts independent of concrete implementations, synchronize Rust/TypeScript changes, document extension points, and test registry-based extension when changing adapter contracts.
- Keep prompt secrets inside `src-tauri/src/secrets/`. A prompt body holds only `{{cliora-secret:<uuid>}}`. Values live behind the shared `CredentialStore` boundary. Keep them out of SQLite, search/previews, clipboard copies, export bundles, WebDAV sync, remote-host context, logs, audit rows and errors. The broker checks the live installation and its explicit grant on each access. Fixed scripts require their executor grant. “Let AI use” binds a selected secret to the built-in approved-read operation of the dedicated local AI installation. It permits a desktop approval request and is revocable. Inserting or syncing a reference alone grants nothing. Controlled use runs a fixed executor without a shell and masks its output. Only a desktop-approved raw read may return values to the caller. One approval can cover several references. Only an explicit session decision permits repeat reads of those references in the same live local workbench CLI session or MCP connection and installation. External terminal reads require approval per request. A failed batch returns no values. Record a closed-set audit entry for each reference.
- The MCP stdio helper and the CLI helper reach that broker over the per-user local IPC transport (0700 domain socket on Unix, current-user DACL named pipe on Windows) and never open the database. Adapters own their native MCP mapping (`mcp_location`); shared services own the per-target `cliora-secrets-<toolId>` installation through the existing preview/commit/CAS flow, and shared UI reads the secret MCP capability from registry descriptors instead of branching on a CLI id.
- `SecretMcpCapability` is evidence, not a claim: a configuration mapping, a successful write, a protocol probe or a CLI name cannot publish `supported`. Only a complete live acceptance record in `src-tauri/src/adapters/secret_access.rs` does, cross-checked against `docs/verification/secret-access.md`; without one the target stays `unverified` and the UI keeps the CLI fallback built from local metadata. The live verification (`CLIORA_LIVE_SECRET_TESTS`, `CLIORA_LIVE_SECRET_PLAN`, `CLIORA_LIVE_SECRET_TOOLS`, `CLIORA_LIVE_SECRET_CANARY`) is explicit because it may incur inference cost; ordinary unit and browser tests must run without a CLI or a model and use synthetic canaries only.

Update TypeScript and Rust contracts together when changing IPC. Use the shared database and versioned migrations. Store managed secrets through the shared credential boundary (private local files on macOS, the system credential store elsewhere); never commit real keys or private native configurations.
