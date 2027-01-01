# Source build for a local image. Build context: repo root (workspace deps @maple/domain +
# @maple-dev/effect-sdk + @maple-dev/probes). Runs from source, so it carries no probe targets.
# Deploys use Dockerfile.prebuilt (apps/scraper/alchemy.run.ts).

# Pulls out just what `bun install` reads. This stage reruns on any change, but its output
# is identical unless a manifest changed, so the install below stays cached.
FROM oven/bun:1.4.5 AS manifests
WORKDIR /src
COPY . .
RUN mkdir /out \
	&& cp --parents package.json bun.lock bunfig.toml scripts/patch-tools.ts \
		apps/*/package.json packages/*/package.json lib/*/package.json examples/*/package.json /out/ \
	&& cp -r patches /out/patches

FROM oven/bun:1.4.5 AS runner
WORKDIR /app

COPY --from=manifests /out/ ./
RUN --mount=type=cache,target=/root/.bun/install/cache \
	bun install --frozen-lockfile

# Build the workspace SDK consumed by the scraper; reruns only when its inputs change.
# It bundles browser-session and sdk-core, and emits types through the dts tsconfig.
COPY packages/tsconfig.effect-sdk.dts.json packages/
COPY packages/browser-session packages/browser-session
COPY packages/sdk-core packages/sdk-core
COPY packages/effect-sdk packages/effect-sdk
RUN bun run --cwd packages/effect-sdk build
COPY packages/probes packages/probes
RUN bun run --cwd packages/probes build

# Everything else last: an edit outside the SDK and the manifests costs one COPY.
COPY . .

USER bun

EXPOSE 3475

CMD ["bun", "run", "apps/scraper/src/main.ts"]
