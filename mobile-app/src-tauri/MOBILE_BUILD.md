# Cliora Mobile Companion (`mobile-app/src-tauri`) — iOS & Android Build Guide

`mobile-app/src-tauri` is a standalone Tauri 2 Mobile Rust crate (`crate-type = ["staticlib", "cdylib", "rlib"]` with `#[cfg_attr(mobile, tauri::mobile_entry_point)]`) implementing the companion client engine for `cliora-remote-v2`:

- Persistent per-device Ed25519 identity, multi-desktop host profiles, and passphrase-encrypted profile backups (`cliora-mobile-backup-v1`, PBKDF2-HMAC-SHA256 + ChaCha20-Poly1305) (`src/storage.rs`)
- Single-use QR/text pairing client (`cliora-pair://v2/...`) and mutual X25519 + Ed25519 E2EE transport (`src/transport.rs`)
- Multi-path route failover (`LAN -> Tailscale -> Tunnel -> Self-Hosted Relay`) with explicit three-state status (`reconnecting`, `host_offline`, `session_ended`) and `lastResponseAt`/`retryAt` diagnostics (`src/connection.rs`)
- Per-host isolated ACP `seq` catch-up, PTY replay offset tracking, and offline read-only overview caching with timestamps (`src/sync.rs`, `src/storage.rs`)
- Localized (`zh`/`en`) closed-set desensitized local OS notifications via `tauri-plugin-notification` aligned with `public/sw.js` (`src/notifications.rs`)

## Platform-Gated Unverified Items (Linux Host)

The following native mobile packaging and real-device capabilities **cannot** be built or executed on a Linux verification host and are explicitly recorded as **platform-gated unverified items**:

1. **iOS Xcode Project / IPA Packaging & Signing (macOS + Xcode required)**
   - Requires macOS, Xcode 15+, Apple Developer signing certificates/provisioning profiles, CocoaPods/Swift toolchain, and Rust Apple targets (`aarch64-apple-ios`, `aarch64-apple-ios-sim`).
   - Real-device iOS camera QR scanning and iOS APNs/local notification banner delivery are unverified on Linux.
2. **Android SDK / NDK / APK & AAB Packaging & Signing (Android SDK/NDK/JDK required)**
   - Requires JDK 17+, Android SDK (`minSdkVersion = 26`), Android NDK (r25c+), Gradle, and Rust Android targets (`aarch64-linux-android`, `armv7-linux-androideabi`, `x86_64-linux-android`).
   - Real-device Android APK/AAB installation, camera QR scanning, Android runtime notification permissions (`POST_NOTIFICATIONS`), and background WebSocket suspension behavior are unverified on Linux.

What **is** verified directly on Linux:
- `cargo test --manifest-path mobile-app/src-tauri/Cargo.toml` (unit + live integration tests against real E2EE hosts and `cliora-mobile-relay`)
- `cargo clippy --manifest-path mobile-app/src-tauri/Cargo.toml --all-targets -- -D warnings`

---

## Android Build Instructions (JDK 17 + Android SDK/NDK Host)

### Prerequisites
- Rust 1.90+ with Android targets:
  ```bash
  rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
  ```
- JDK 17+ (`JAVA_HOME`), Android SDK (`ANDROID_HOME`), Android NDK (`NDK_HOME`), and `cargo-tauri` CLI v2 (`cargo install tauri-cli --version "^2"`).
- Node.js 20+ for building `mobile-app/dist`.

### Initialize & Build
```bash
cd mobile-app
npm install
npm run build

# Generate native Android project under mobile-app/src-tauri/gen/android (first time only)
npx tauri android init
node ../scripts/mobile-release.mjs patch-android --android-dir src-tauri/gen/android

# Development on emulator / USB device
npx tauri android dev

# Release APK / AAB
npx tauri android build --apk
npx tauri android build --aab
```

### Android release checks
Run the patch command after every Android project initialization, as in CI. It adds manifest permissions, writes `app/cliora-mlkit.pro`, and syncs & verifies the Cliora Android native launcher/adaptive icons (`app/src/main/res/mipmap-*/ic_launcher*.png`, `mipmap-anydpi-v26/ic_launcher.xml`, and `values/ic_launcher_background.xml`) from `mobile-app/src-tauri/icons/icon.png` in an isolated scratch directory without modifying tracked files under `mobile-app/src-tauri/icons/`. The generated release build includes app-level `.pro` files. ML Kit discovers its registrars by reflection; stripping their public constructors can crash the app when the camera opens even with permission granted. Test a minified release APK on Android: grant camera access, cancel a scan, reopen, and scan a test pairing QR. A debug build or mocked scanner cannot validate this.

### Required Android Manifest Permissions (for generated `gen/android`)
Ensure the generated `AndroidManifest.xml` includes:
- `android.permission.INTERNET` (LAN/Tailscale/Tunnel/Relay WebSocket transport)
- `android.permission.CAMERA` (optional QR pairing scan & photo attachment capture)
- `android.permission.POST_NOTIFICATIONS` (Android 13+ local notifications via `tauri-plugin-notification`)

For LAN/Tailscale clear-text `ws://` local development on Android 9+, configure `network_security_config.xml` to allow local private IP ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`) while keeping public endpoints TLS-only (`wss://`). Note that all application payloads remain ChaCha20-Poly1305 end-to-end encrypted regardless of transport.

---

## iOS Build Instructions (macOS + Xcode Host)

### Prerequisites
- macOS with Xcode 15+ and iOS SDK (`minimumSystemVersion = 15.0`).
- Rust 1.90+ with Apple iOS targets:
  ```bash
  rustup target add aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios
  ```
- Apple Developer Team ID exported as `APPLE_DEVELOPMENT_TEAM` (or configured under `bundle.iOS.developmentTeam`).

### Initialize & Build
```bash
cd mobile-app
npm install
npm run build

# Generate native Xcode project under mobile-app/src-tauri/gen/apple (first time only)
npx tauri ios init
node ../scripts/mobile-release.mjs patch-ios --apple-dir src-tauri/gen/apple

# Simulator / USB device development
npx tauri ios dev

# Signed release IPA
npx tauri ios build --export-method app-store-connect
```

### iOS release checks
Run `node ../scripts/mobile-release.mjs patch-ios --apple-dir src-tauri/gen/apple` after every `tauri ios init`, as in CI. It injects the required `Info.plist` usage descriptions and syncs & verifies all opaque Cliora iOS `AppIcon.appiconset/AppIcon-*.png` assets from `mobile-app/src-tauri/icons/icon.png` in an isolated scratch directory without modifying tracked files under `mobile-app/src-tauri/icons/`.

### Required `Info.plist` Usage Descriptions & Capabilities (for generated `gen/apple`)
- `NSLocalNetworkUsageDescription`: Discover and connect directly to your paired Cliora desktop on LAN/Tailscale.
- `NSBonjourServices`: `["_cliora-remote._tcp"]` (required on iOS 14+ for mDNS LAN discovery).
- `NSCameraUsageDescription`: Scan Cliora desktop pairing QR codes and capture photos to attach to ACP prompts.
- `NSPhotoLibraryUsageDescription`: Attach photos from your library to ACP prompts.
- `ITSAppUsesNonExemptEncryption`: `false` (exempt standard TLS/E2EE remote control transport).

---

## Real-Device Android & iOS Verification Checklist (Platform-Gated)

Automated CI and non-macOS/non-SDK hosts validate Rust unit/E2E suites, Node interop tests, and `scripts/mobile-release.mjs` patch scripts in isolated scratch directories. Before publishing signed store/release artifacts, verify the following on physical devices:

1. **Pairing & Camera QR Scanner**: Scan a desktop `cliora-pair://v2/...` QR code in a release-minified Android APK and signed iOS IPA; verify cancel/reopen and denied-permission settings link.
2. **LAN mDNS Discovery & IP Drift**: Change desktop LAN IP and tap "Scan LAN desktops" on native Android/iOS; verify paired host IP-drift detection and 1-tap route repair (unpaired hosts never bypass pairing).
3. **Localized Lock-Screen Notifications & Tap Routing**: Trigger approval/answer/failure/completed/desktop-secret events in both `zh` and `en` locales; verify closed-set lock-screen text (zero code/diff/secret leakage, zero blind allow/deny buttons) and notification tap deep-link routing into the target host/session.
4. **PWA Web Push (iOS Safari Home Screen & Android Chrome)**: Install PWA to iOS Home Screen over HTTPS relay (`--enable-web-push`), subscribe, lock screen, and verify Apple Web Push delivery without VAPID `sub` rejection.
5. **Cellular / Wi-Fi Network Switch & Background Resume**: Suspend app for >60s, switch Wi-Fi <-> cellular, reopen, and confirm foreground liveness probe + incremental catch-up without dropping draft state.
6. **Encrypted Profile Backup Transfer**: Export `cliora-mobile-backup-v1` with passphrase on PWA/Android, import on a second device/browser with wrong passphrase rejected and correct passphrase restoring Ed25519 identity and paired hosts.
