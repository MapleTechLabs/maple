# @maple-dev/vite

## 0.1.2

### Patch Changes

- 2e52d1a: An upload the API's rate limit refuses waits as long as the API asks before it tries again, so a large build uploads all its source maps.

## 0.1.1

### Patch Changes

- 1cd98c2: `mapleLocal()` starts one local server when two dev servers in the same process start on the same store at once, and no longer hands out a reused server that a release had just dropped.

## 0.1.0

### Minor Changes

- a05fa87: `mapleLocal()` runs a Maple local server beside `vite dev`. Each project gets its own store in `.maple/local/data` and its own port, so its telemetry never mixes with another project's or with `~/.maple/data`. The server starts with the dev server, stays up across Vite restarts and stops when the dev server closes. The browser bundle gets its URL as `import.meta.env.VITE_MAPLE_ENDPOINT`, server code Vite runs gets `MAPLE_ENDPOINT` and `OTEL_EXPORTER_OTLP_ENDPOINT`, and the startup banner links the dashboard. `mode: "memory"` keeps telemetry for one run only. It needs the Maple CLI (`maple`) on PATH, or `MAPLE_BIN`. `vite build`, `vite preview` and Vitest are unaffected.
- 262e616: New package `@maple-dev/vite`: `mapleSourceMaps()` source maps for any Vite build, no Alchemy needed. It turns on hidden source maps, gives each built JS file a debug id, moves the maps out of the deployed output and uploads them to Maple at the end of `vite build`, with `MAPLE_API_KEY` (or `apiKey`). Without a key it warns and keeps the maps on disk; `failOnError` fails the build on a failed upload. `@maple-dev/alchemy` shares the same plugin core and upload planning, with no behaviour change.
