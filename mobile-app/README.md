# Cliora Mobile Companion (`mobile-app/`)

Dedicated Tauri 2 Mobile companion application for Cliora Remote Control (`cliora-remote-v1`, R1–R11), designed for portrait mobile touch screens (`360px`–`430px`, validated at `390×844`) with zero desktop SPA responsive fallback.

## Architecture

- **Frontend (`mobile-app/src/`)**: React 19 + TypeScript + Vite 8 + `@xterm/xterm` mobile UI.
  - Reuses zero-`@tauri-apps/*` shared models, types, Diff engine, batch approval logic, ACP event folding, and i18n catalog from the root repository via the `@cliora/*` path alias (`../src/*`).
  - Pure testable mobile domain models live in `mobile-app/src/models/companionModels.ts` (Attention prioritization, three-state connection transitions, read-only & high-risk capability gating, PTY width ownership & accessory key encoding, offline overview cache freshness).
  - Full bilingual support (`zh` / `en`) synchronized with desktop terminology.
- **Native Shell & E2EE Engine (`mobile-app/src-tauri/`)**: Standalone Tauri 2 Mobile Rust crate (`staticlib`, `cdylib`, `rlib`, `mobile_entry_point`) implementing persistent device Ed25519 identity, multi-desktop host profiles, QR/text pairing, mutual X25519 + Ed25519 + ChaCha20-Poly1305 E2EE, multi-path route failover (`LAN -> Tailscale -> Tunnel -> Self-Hosted Relay`), ACP/PTY catch-up cursors, offline overview caching, and local notifications.

## Security & Scope Invariants (R10 / R11)

- Zero official cloud relay or cloud account requirement: direct LAN/Tailscale preferred, optional user tunnel or self-hosted `cliora-mobile-relay`.
- Prompt Secrets red line: mobile can never approve or read raw Prompt Secrets; pending secret requests render as read-only "Return to desktop" cards with aliases and countdown only.
- High-risk persistent permission rules and `autoApprove` / YOLO launches remain locked until explicitly enabled on desktop.
- Desktop heavy-config writes (CLI config edits, plugin/agent/skill/MCP installs, prompt/rule CRUD, WebDAV sync, memory writes, SSH host CRUD) are intentionally omitted.

## Development & Verification

```bash
# Install frontend dependencies
npm --prefix mobile-app install

# Type-check & build mobile web bundle (outputs to mobile-app/dist)
npm --prefix mobile-app run build

# Run mobile pure model unit tests (from repo root)
node --test tests/native/mobile-companion-models.test.mjs

# Run 390x844 mobile companion Playwright E2E suite (from repo root)
npx playwright test tests/ui/mobile-companion.spec.ts

# Run Rust companion engine tests & clippy
cargo test --manifest-path mobile-app/src-tauri/Cargo.toml
cargo clippy --manifest-path mobile-app/src-tauri/Cargo.toml --all-targets -- -D warnings
```

## iOS / Android Native Packaging

See [src-tauri/MOBILE_BUILD.md](./src-tauri/MOBILE_BUILD.md) for full `tauri android` / `tauri ios` initialization, manifest/Info.plist permissions, and platform-gated Linux host verification notes (Android APK/AAB requires JDK 17 + Android SDK/NDK; iOS Xcode/IPA requires macOS + Xcode).
