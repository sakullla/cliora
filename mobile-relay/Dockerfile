# Multi-stage build for cliora-mobile-relay.
# Run from repository root so the sibling `mobile-protocol` path dependency is in context:
#   docker build -f mobile-relay/Dockerfile -t cliora-mobile-relay:latest .

FROM rust:1.90-slim-bookworm AS builder
WORKDIR /build

COPY mobile-protocol ./mobile-protocol
COPY mobile-relay ./mobile-relay

RUN cargo build --release --manifest-path mobile-relay/Cargo.toml

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates wget \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --no-create-home cliora

COPY --from=builder /build/mobile-relay/target/release/cliora-mobile-relay /usr/local/bin/cliora-mobile-relay

USER cliora
EXPOSE 8787
ENV CLIORA_RELAY_BIND="0.0.0.0:8787"

ENTRYPOINT ["/usr/local/bin/cliora-mobile-relay"]
