# Cliora Mobile Relay (`cliora-mobile-relay`)

Standalone, stateless, end-to-end encrypted (E2EE) WebSocket relay for Cliora Mobile Remote Control (`cliora-remote-v2`).

Desktop instances maintain an **outbound-only** WebSocket connection to `cliora-mobile-relay`, so you never need to expose inbound ports on your home or office router. All session messages, code diffs, approvals, and PTY terminal streams remain end-to-end encrypted with X25519 + Ed25519 + ChaCha20-Poly1305 between your desktop and paired mobile devices — the relay only sees opaque ciphertext frames and routing metadata (`room_id`, `conn_id`).

## Security & Architecture Guarantees

- **Zero plaintext inspection**: The relay never holds any Ed25519/X25519/AEAD session keys and never parses, logs, or modifies `RelayFrame::Forward` payloads.
- **Zero disk persistence**: Active rooms and replay nonces live strictly in volatile memory and are deleted immediately when peers disconnect.
- **HMAC room-token authentication**: Every WebSocket peer must authenticate with a signed `RelayFrame::Register` (`HMAC-SHA256`, constant-time verification, timestamp skew check, and in-memory nonce replay rejection) before joining a room.
- **Explicit availability & atomic host preemption**: When a desktop host reconnects after sleep or a network switch with a newer `session_epoch`, the relay atomically preempts the stale half-open host socket (`host_replaced`) while keeping connected mobile clients in the room and emitting `client_connected` + `host_online`. When the host disconnects or times out, clients immediately receive `host_offline`.
- **Bounded resources & pre-auth protection**: Enforces an 8 MiB maximum binary frame cap (accommodating 5 MiB encrypted media attachments), per-IP pre-auth rate limiting (`429`), pre-auth unauthenticated WS concurrency caps, global connection limits (`503` on `/ws` while `/healthz` remains reachable), per-room client caps, active room caps, per-connection bounded outbound queues, and heartbeat idle timeouts.

## Build from Source

Requires Rust `>= 1.100` (matching the rest of the Cliora repository):

```bash
cargo build --release --manifest-path mobile-relay/Cargo.toml
# Binary: mobile-relay/target/release/cliora-mobile-relay
```

Run tests and lint checks:

```bash
cargo test --manifest-path mobile-relay/Cargo.toml
cargo clippy --manifest-path mobile-relay/Cargo.toml --all-targets -- -D warnings
```

## Quick Start

### Option A: Single-user shared room token (simplest)

Generate a strong random token and run the relay:

```bash
export CLIORA_RELAY_TOKEN="$(openssl rand -base64 32)"
cliora-mobile-relay --bind 127.0.0.1:8787
```

Enter your public `wss://<your-domain>/ws`, chosen Room ID (e.g. `workstation-main`), and the same token in Cliora Desktop **Settings → Mobile Remote Control → Self-Hosted Relay**.

### Option B: Master server secret with per-room derived tokens (multi-desktop / multi-user)

```bash
export CLIORA_RELAY_SECRET="$(openssl rand -base64 32)"
cliora-mobile-relay --bind 127.0.0.1:8787
```

Derive a room-specific token without sharing the master secret:

```bash
cliora-mobile-relay derive-token --room-id studio-mac --secret-file /etc/cliora-relay/secret
```

### Room Token Byte Contract (`--token` and `--secret`)

Both `openssl rand -base64 32` (Option A) and `cliora-mobile-relay derive-token` (Option B) produce a standard Base64 string encoding 32 random/HMAC-derived bytes, matching `PairingTicket.relay_room_token_b64`.

- **Canonical client key**: Base64-decode standard Base64 room tokens into their 32 raw key bytes (falling back to raw UTF-8 bytes for custom non-Base64 passphrases) before signing `RelayRegister` with `mobile_protocol::RelayRegister::build`.
- **Server interoperability**: `cliora-mobile-relay` accepts both the 32 raw bytes (`derive_room_token` / Base64-decoded `relay_room_token_b64`) and the verbatim UTF-8 bytes of the pasted Base64 string in both `--secret` and `--token` modes, so direct Rust callers and pasted Settings tokens always authenticate consistently.

> **Note:** Always terminate TLS (`wss://`) in front of `cliora-mobile-relay` using Caddy, Nginx, Traefik, or Cloudflare Tunnel when exposed to the internet. Although Cliora encrypts all session traffic end-to-end, TLS protects WebSocket upgrades and room metadata on the wire.

## Endpoints

| Endpoint | Method | Description |
|---|---|---|
| `/healthz` | `GET`, `HEAD` | Returns `200 OK` JSON with `status`, `protocol`, `uptime_secs`, `active_rooms`, `active_connections`, `max_connections`, `max_frame_bytes`, and `web_push_relay_enabled`. Contains **no** room IDs, client IDs, or secrets. |
| `/ws` | `GET` (WebSocket Upgrade) | Binary `cliora-remote-v2` `RelayFrame` endpoint for desktop hosts (`role: "host"`) and mobile clients (`role: "client"`). |
| `/webpush/deliver` *(optional)* | `POST` | HMAC-authenticated stateless `aes128gcm` Web Push forwarder (enabled only when `--enable-web-push` / `CLIORA_RELAY_ENABLE_WEB_PUSH=true` is set). Reuses a bounded TTL DNS-pinned HTTP client pool while enforcing per-request private/loopback SSRF checks. |
| `/*` *(optional)* | `GET`, `HEAD` | Serves read-only static Web/PWA companion files with HTTP/1.1 keep-alive, LRU hot-asset caching, `ETag`/`304`, `gzip` compression, `X-Frame-Options: DENY`, PWA-compatible `Content-Security-Policy`, and SPA fallback to `index.html` when `--web-dir` / `CLIORA_RELAY_WEB_DIR` is configured. Unconfigured relays return `404 Not Found`; `/healthz`, `/ws`, and `/webpush/deliver` always take precedence. |
| `/metrics` *(optional, separate listener)* | `GET`, `HEAD` | Served exclusively on `--metrics-bind <ADDR>` (`CLIORA_RELAY_METRICS_BIND`, disabled by default). Exposes OpenMetrics/Prometheus counters and gauges (active rooms/connections, auth, replay, rate limits, host preemptions, slow-consumer disconnects, forwarded frames/bytes, WebPush outcomes) with **zero** `room_id`, `conn_id`, or secret labels. |

## CLI Flags & Environment Variables

CLI flags override environment variables.

| CLI Flag | Environment Variable | Default | Description |
|---|---|---|---|
| `--bind <ADDR>` | `CLIORA_RELAY_BIND` | `0.0.0.0:8787` | TCP listen address |
| `--secret <STR>` | `CLIORA_RELAY_SECRET` | — | Master secret for per-room HMAC token derivation |
| `--secret-file <PATH>` | `CLIORA_RELAY_SECRET_FILE` | — | Read master secret from file (trailing CR/LF trimmed) |
| `--token <STR>` | `CLIORA_RELAY_TOKEN` | — | Static shared room token accepted for any valid `room_id` |
| `--token-file <PATH>` | `CLIORA_RELAY_TOKEN_FILE` | — | Read static room token from file (trailing CR/LF trimmed) |
| `--max-frame-bytes <N>` | `CLIORA_RELAY_MAX_FRAME_BYTES` | `8388608` (8 MiB) | Max binary WebSocket frame size (`1024..=8388608`) |
| `--max-connections <N>` | `CLIORA_RELAY_MAX_CONNECTIONS` | `1024` | Max total concurrent WebSocket connections |
| `--max-rooms <N>` | `CLIORA_RELAY_MAX_ROOMS` | `256` | Max concurrent active rooms |
| `--max-clients-per-room <N>` | `CLIORA_RELAY_MAX_CLIENTS_PER_ROOM` | `16` | Max concurrent mobile clients per room |
| `--heartbeat-secs <N>` | `CLIORA_RELAY_HEARTBEAT_SECS` | `20` | Relay `Ping` heartbeat interval |
| `--timeout-secs <N>` | `CLIORA_RELAY_TIMEOUT_SECS` | `60` | Peer idle timeout before disconnect |
| `--auth-timeout-secs <N>` | `CLIORA_RELAY_AUTH_TIMEOUT_SECS` | `10` | HTTP upgrade + `Register` timeout |
| `--clock-skew-secs <N>` | `CLIORA_RELAY_CLOCK_SKEW_SECS` | `300` | Allowed `Register.timestamp` clock skew |
| `--outbound-queue <N>` | `CLIORA_RELAY_OUTBOUND_QUEUE` | `512` | Bounded outbound frame queue depth per peer |
| `--web-dir <DIR>` | `CLIORA_RELAY_WEB_DIR` | *(disabled in bare binary; `/usr/share/cliora-mobile-web` in official Docker images)* | Directory of static Web/PWA companion assets (`mobile-app/dist`) to serve on `GET /*` |
| `--enable-web-push` | `CLIORA_RELAY_ENABLE_WEB_PUSH` | `false` | Enable stateless VAPID Web Push ciphertext forwarding (`POST /webpush/deliver`) |
| `--trusted-proxies <CIDR,...>` | `CLIORA_RELAY_TRUSTED_PROXIES` | *(empty — direct peer IP only)* | Comma-separated IPv4/IPv6 CIDR list of trusted reverse proxies; merges `X-Forwarded-For` headers and extracts the real client IP right-to-left for per-IP rate limiting. Forged headers from untrusted peers are ignored. |
| `--log-format <text\|json>` | `CLIORA_RELAY_LOG_FORMAT` | `text` | Structured desensitized `stderr` log format (`text` or `json`) |
| `--log-level <LEVEL>` | `CLIORA_RELAY_LOG_LEVEL` | `info` | Minimum log level (`error`, `warn`, `info`, `debug`) |
| `--metrics-bind <ADDR>` | `CLIORA_RELAY_METRICS_BIND` | *(disabled)* | Optional separate HTTP listener serving OpenMetrics `GET /metrics` (bind to loopback e.g. `127.0.0.1:9090` so metrics stay private) |
| `--max-unauth-connections <N>` | `CLIORA_RELAY_MAX_UNAUTH_CONNECTIONS` | `128` | Max concurrent pre-auth WebSocket handshakes |
| `--rate-limit-burst <N>` | `CLIORA_RELAY_RATE_LIMIT_BURST` | `120` | Per-IP pre-auth request burst (`0` disables) |
| `--rate-limit-per-sec <N>` | `CLIORA_RELAY_RATE_LIMIT_PER_SEC` | `30` | Per-IP pre-auth token refill rate per second (`0` disables) |

The relay **fails closed** on startup if neither a secret nor a token is configured, or if both are configured simultaneously. If `--web-dir` / `CLIORA_RELAY_WEB_DIR` is set to a non-existent or non-directory path, startup also fails closed.

## Optional Same-Origin Web/PWA Companion Hosting

When `--web-dir` (or `CLIORA_RELAY_WEB_DIR`) points to a built `mobile-app/dist` directory, `cliora-mobile-relay` serves the Cliora Web/PWA companion directly from the same origin as `/ws`:

```bash
# From the repository root, install both the shared UI and mobile dependencies.
npm ci
npm --prefix mobile-app ci
npm --prefix mobile-app run build
export CLIORA_RELAY_TOKEN="$(openssl rand -base64 32)"
cliora-mobile-relay \
  --bind 127.0.0.1:8787 \
  --web-dir ./mobile-app/dist
```

This enables zero-install mobile browser pairing via `https://<your-relay-domain>/#pair=...`:

- **Zero plaintext & secret isolation**: Pairing tickets are carried in the URL fragment (`#pair=...`), which browsers never transmit in HTTP requests or proxy logs. All E2EE cryptography runs in the mobile browser and `/ws` continues forwarding strictly opaque ciphertext frames.
- **Strict static security & LRU cache**: Requests containing `..`, `.`, percent-encoded traversal, backslashes, control/NUL bytes, or symlinks escaping `--web-dir` are rejected with `404 Not Found` (never falling back to `index.html`). All static responses (200 and 304) include `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and a PWA/Service-Worker/WebSocket-compatible `Content-Security-Policy`; hot assets are cached with bounded LRU eviction (`index.html` uses `Cache-Control: no-store` while `/assets/*` uses immutable long-lived caching).
- **Reserved endpoints protected**: `/healthz` and `/ws` are always routed first and can never be shadowed by static files.

## Self-Hosting Deployment Guides

### 1. systemd (Linux)

Install the binary to `/usr/local/bin/cliora-mobile-relay` and place your token in `/etc/cliora-relay/token` (`chmod 600`):

```ini
# /etc/systemd/system/cliora-mobile-relay.service
[Unit]
Description=Cliora Stateless E2EE Mobile Relay
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
DynamicUser=yes
LoadCredential=relay_token:/etc/cliora-relay/token
ExecStart=/usr/local/bin/cliora-mobile-relay \
  --bind 127.0.0.1:8787 \
  --token-file %d/relay_token \
  --trusted-proxies 127.0.0.1/32,::1/128 \
  --enable-web-push \
  --log-format json \
  --metrics-bind 127.0.0.1:9090
Restart=on-failure
RestartSec=3s
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
MemoryMax=256M

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now cliora-mobile-relay
curl -fsS http://127.0.0.1:8787/healthz
```

### 2. Caddy Reverse Proxy (Automatic HTTPS / WSS + Real Client IP)

```caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:8787 {
        # Caddy appends the real remote IP to X-Forwarded-For automatically.
        header_up X-Real-IP {remote_host}
    }
}
```

Caddy automatically negotiates HTTPS certificates, appends the client IP to `X-Forwarded-For`, and forwards WebSocket upgrades for `wss://relay.example.com/ws`, `https://relay.example.com/healthz`, and `https://relay.example.com/webpush/deliver`. Run `cliora-mobile-relay` with `--trusted-proxies 127.0.0.1/32,::1/128` (or your Docker bridge CIDR) so per-IP rate limiting isolates each real client instead of sharing a single `127.0.0.1` bucket.

### 3. Nginx Reverse Proxy (WSS + Real Client IP)

```nginx
server {
    listen 443 ssl http2;
    server_name relay.example.com;

    # ssl_certificate / ssl_certificate_key ...

    location = /healthz {
        proxy_pass http://127.0.0.1:8787/healthz;
        proxy_set_header Host $host;
    }

    location = /ws {
        proxy_pass http://127.0.0.1:8787/ws;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 120s;
        proxy_send_timeout 120s;
        proxy_buffering off;
    }

    location = /webpush/deliver {
        proxy_pass http://127.0.0.1:8787/webpush/deliver;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Real-IP $remote_addr;
    }

    # Optional: include when `--web-dir` / `CLIORA_RELAY_WEB_DIR` is enabled for Web/PWA hosting.
    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
```

Pass `--trusted-proxies 127.0.0.1/32,::1/128` (or the reverse proxy's LAN/Docker CIDR) to `cliora-mobile-relay` so Nginx's `X-Forwarded-For` chain is honored right-to-left. Never expose `--metrics-bind` (e.g. `127.0.0.1:9090`) through the public Nginx/Caddy server block.

### 4. Docker / Docker Compose (GHCR Prebuilt Multi-Arch Image)

Official multi-arch images (`linux/amd64` and `linux/arm64`) are published to GitHub Container Registry on every GitHub release:

```text
ghcr.io/sakullla/cliora-mobile-relay:latest
ghcr.io/sakullla/cliora-mobile-relay:<version>
```

Quick start with [`mobile-relay/docker-compose.yml`](./docker-compose.yml):

```bash
cd mobile-relay
openssl rand -base64 32 > relay_token.txt
chmod 600 relay_token.txt
# The release container reads the secret as UID 10001. On Linux with local
# bind-mounted Compose secrets, grant only this UID read access.
setfacl -m u:10001:r relay_token.txt
docker compose up -d
curl -fsS http://127.0.0.1:8787/healthz
```

If the service reports permission denied when reading the secret, check the UID mapping and container access with `docker compose run --rm --entrypoint sh cliora-mobile-relay -c 'id && test -r /run/secrets/relay_token'`. Use the mapped host UID for rootless Docker. Where ACLs are unavailable install a dedicated container-owned token file with mode 0400. Keep the file private and never print its contents in diagnostic logs.

In **Settings → Mobile Remote Control → Network → Verify self-hosted relay**, run the saved configuration checks. Verify health, room authentication and desktop presence separately. A successful health check does not prove that the upgrade route accepts connections or that the desktop is online. A 503 calls for retrying and checking capacity. When the room is full, check connected devices and limits before retrying. Official GHCR images bundle the matching `mobile-app/dist` Web/PWA assets at `/usr/share/cliora-mobile-web` with `CLIORA_RELAY_WEB_DIR` enabled out of the box; app-only deployments can disable static hosting via `CLIORA_RELAY_WEB_DIR=""`, or mount a custom bundle over `/usr/share/cliora-mobile-web`. Finally open a paired phone over the intended network, check the active route and verify a live device. The sanitized report can be previewed before copying.

Pin a specific release tag or listen address with environment variables:

```bash
CLIORA_RELAY_IMAGE_TAG=0.4.260 CLIORA_RELAY_LISTEN=127.0.0.1:8787 docker compose up -d
```

To build locally from source instead of pulling from GHCR (run from the repository root so `mobile-protocol/`, `src/`, and `mobile-app/` are in the build context — this image also bundles `mobile-app/dist` at `/usr/share/cliora-mobile-web` and enables `CLIORA_RELAY_WEB_DIR` by default):

```bash
docker build -f mobile-relay/Dockerfile -t cliora-mobile-relay:latest .
```

To disable bundled static Web/PWA hosting on either the GHCR release image or a locally built image, pass `-e CLIORA_RELAY_WEB_DIR=""`. To serve custom static assets, mount them read-only over `/usr/share/cliora-mobile-web` (see the commented volume in [`mobile-relay/docker-compose.yml`](./docker-compose.yml)).
