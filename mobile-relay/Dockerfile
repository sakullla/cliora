# Multi-stage build for cliora-mobile-relay (with bundled Web/PWA companion assets).
# Run from repository root so sibling `mobile-protocol`, `src`, and `mobile-app` are in context:
#   docker build -f mobile-relay/Dockerfile -t cliora-mobile-relay:latest .
#
# To disable static Web/PWA hosting at runtime, override the env var to empty:
#   docker run -e CLIORA_RELAY_WEB_DIR="" ...

FROM rust:1.100-slim-bookworm AS builder
WORKDIR /build

COPY mobile-protocol ./mobile-protocol
COPY mobile-relay ./mobile-relay

RUN cargo build --release --locked --manifest-path mobile-relay/Cargo.toml

FROM node:22-bookworm-slim AS web-builder
WORKDIR /build

# Shared modules under /build/src resolve React and CodeMirror from the root.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY mobile-app/package.json mobile-app/package-lock.json ./mobile-app/
RUN npm --prefix mobile-app ci --no-audit --no-fund

COPY src ./src
COPY mobile-app ./mobile-app
RUN npm --prefix mobile-app run build

FROM debian:bookworm-slim
LABEL org.opencontainers.image.title="cliora-mobile-relay" \
      org.opencontainers.image.description="Standalone stateless E2EE WebSocket relay for Cliora mobile remote control" \
      org.opencontainers.image.source="https://github.com/sakullla/cliora"

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates wget \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --no-create-home cliora

COPY --from=builder /build/mobile-relay/target/release/cliora-mobile-relay /usr/local/bin/cliora-mobile-relay
COPY --from=web-builder /build/mobile-app/dist /usr/share/cliora-mobile-web

USER cliora
EXPOSE 8787
ENV CLIORA_RELAY_BIND="0.0.0.0:8787"
ENV CLIORA_RELAY_WEB_DIR="/usr/share/cliora-mobile-web"

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD wget -qO- http://127.0.0.1:8787/healthz >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/cliora-mobile-relay"]
