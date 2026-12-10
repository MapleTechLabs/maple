# Build context: apps/ingest/
#
# The self-contained source build, used by a local `alchemy deploy` when
# dist/maple-ingest is absent; CI always takes Dockerfile.prebuilt instead. The
# ECS tasks are ARM64, so this compiles for linux/arm64 — native on an Apple
# Silicon machine, emulated (slowly, but correctly) anywhere else.
FROM rust:1.94-bookworm AS build
WORKDIR /app

# Only the compile inputs: tests/, docker/ and docs no longer invalidate this stage.
# benches/ and examples/ are here because Cargo.toml declares them by path.
COPY Cargo.toml Cargo.lock ./
COPY benches benches
COPY examples examples
COPY src src
# The registry and target/ live in BuildKit cache mounts, so a source edit recompiles
# only this crate, not the ~385 dependencies. target/ is not in the image, hence the cp.
# Cargo judges freshness by mtime, and the cache may hold another checkout's build, so
# the gateway crate is always cleaned first; dependencies stay warm.
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/git,sharing=locked \
    --mount=type=cache,target=/app/target,sharing=locked \
    cargo clean --release -p maple-ingest \
    && cargo build --release \
    && cp target/release/maple-ingest /usr/local/bin/maple-ingest

# ---
FROM debian:bookworm-slim AS runner

# The gateway runs as an unprivileged user (uid 10001). See docker/entrypoint.sh.
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates && \
    rm -rf /var/lib/apt/lists/* && \
    useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin maple-ingest && \
    install -d -o 10001 -g 10001 /var/lib/maple-ingest/wal

COPY docker/entrypoint.sh /usr/local/bin/maple-ingest-entrypoint
COPY --from=build /usr/local/bin/maple-ingest /usr/local/bin/maple-ingest
RUN chmod 0755 /usr/local/bin/maple-ingest-entrypoint

EXPOSE 3474 4317

USER 10001:10001

ENTRYPOINT ["/usr/local/bin/maple-ingest-entrypoint"]
