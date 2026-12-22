# @maple-dev/vite

A Vite plugin that uploads your build's source maps to [Maple](https://maple.dev), so error stacks
show your original files, functions and code instead of minified ones.

At the end of `vite build` it:

- turns on hidden source maps (`build.sourcemap: "hidden"`) when the setting is unset or off, so no
  public `sourceMappingURL` comment is written
- gives each built JS file a debug id
- moves the maps out of the deployed output into `.maple/sourcemaps/<outDir>`, so they are never served
- uploads them to Maple

If you deploy with Alchemy, use [`@maple-dev/alchemy`](https://www.npmjs.com/package/@maple-dev/alchemy)
instead: its `Maple.SourceMaps` resource uploads as part of the deploy.

It also has `mapleLocal()`, which runs a [Maple local server](#maple-local-in-vite-dev) beside
`vite dev`.

## Install

```bash
npm install -D @maple-dev/vite
```

Needs Vite 6 or later. The plugin runs in Node.

## Usage

```typescript
// vite.config.ts
import { mapleSourceMaps } from "@maple-dev/vite"
import { defineConfig } from "vite"

export default defineConfig({
	plugins: [
		mapleSourceMaps({
			service: "web", // the service.name the app reports
			release: process.env.GITHUB_SHA, // its service.version
		}),
	],
})
```

In CI, set `MAPLE_API_KEY` to a Maple API key with the **Source maps** write scope
(`source_maps:write`), created by an engineer or admin under **Settings → Keys**:

```yaml
- run: npm run build
  env:
      MAPLE_API_KEY: ${{ secrets.MAPLE_API_KEY }}
```

`MAPLE_API_TOKEN`, which the Maple CLI reads, works too when `MAPLE_API_KEY` is not set.

Without a key, or without `service`, the plugin logs a warning and keeps the maps on disk, so a
local build works with no setup. Add `.maple` to your `.gitignore`.

## Options

| Option         | What it does                                                                                                                      |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `service`      | The `service.name` your app reports. Required to upload.                                                                          |
| `release`      | The `service.version` your app reports, such as a commit SHA. Required with `matchBy: "release"`. There is no default.            |
| `apiKey`       | The API key. Defaults to `MAPLE_API_KEY`, then `MAPLE_API_TOKEN`.                                                                 |
| `apiUrl`       | The Maple API base URL. Defaults to `MAPLE_API_URL`, then `https://api.maple.dev`.                                                |
| `urlPrefix`    | The path the files are served under, prepended to each file path. Set `static/` when `dist/app.js` is served as `/static/app.js`. |
| `matchBy`      | `"debugId"` (default) or `"release"`. See below.                                                                                  |
| `upload`       | Set `false` to only inject debug ids and move the maps, and upload them another way.                                              |
| `failOnError`  | Set `true` to fail the build when an upload fails. By default a failed upload logs a warning and the build finishes.              |
| `mapsDir`      | Where the maps go, relative to the Vite root. Defaults to `.maple/sourcemaps/<outDir basename>`, so `.maple/sourcemaps/dist`.     |
| `environments` | The Vite environments whose output is processed. Defaults to `["client"]`, the browser bundle.                                    |

## Matching maps to errors

The default, `matchBy: "debugId"`, files each map under the debug id its JS file registers at
runtime. [`@maple-dev/browser`](https://www.npmjs.com/package/@maple-dev/browser) 0.17.0 or later
reports those ids with each error, so the map is found whatever URL the file was served from.

Set `matchBy: "release"` when your telemetry reports no debug ids. Maps then upload without them
and are matched by `service`, `release` and file path, so `release` must equal the
`service.version` on your telemetry.

## Uploads

Maps upload four at a time. A request that gets a 429, a 5xx or no response is retried up to 4
times, with exponential backoff starting at 500 ms. Redirects are not followed, so the key is never
sent to another origin.

A map is skipped with a warning when:

- it is over 10 MiB
- it is an index map (one with `sections`)
- it maps no sources
- `matchBy: "release"` is set without a `release`
- its file has no debug id and no `release` is set

`failOnError` covers failed uploads and maps that cannot be read. A missing key or `service`, and
skipped maps, only warn.

## First deploy

On the first build with the plugin, a chunk whose hashed name did not change gets new contents,
because the debug id goes in after the file is named. A browser or CDN that cached that chunk may
serve the old copy for that one release. Later builds are deterministic.

## Maple Local in `vite dev`

`mapleLocal()` starts a Maple local server with the dev server, so you can see your app's traces,
logs and errors on your own machine with no account. Each project gets its own server:

- its own store in `.maple/local/data`, so its telemetry never mixes with another project's or
  with `~/.maple/data`
- its own port, picked from the project path so the dashboard keeps its address between runs
  (any free port if that one is taken)
- the dashboard bundled in the CLI, served by the same server

The server stays up across Vite restarts and stops when the dev server closes. When a server for the
same store is already running, such as one you started with `maple start --data-dir`, the plugin
uses it and leaves it running. `vite build`, `vite preview` and Vitest are unaffected.

It runs the [Maple CLI](https://maple.dev/docs/local-mode), which must be installed:

```bash
brew install Makisuo/tap/maple
# or: curl -fsSL https://maple.dev/cli/install | sh
```

```typescript
// vite.config.ts
import { mapleLocal } from "@maple-dev/vite"
import { defineConfig } from "vite"

export default defineConfig({
	plugins: [mapleLocal()],
})
```

The dashboard link appears under Vite's own URLs:

```
  ➜  Local:   http://localhost:5173/
  ➜  Maple:   http://127.0.0.1:41122/
```

Point the browser SDK at the server. `import.meta.env.VITE_MAPLE_ENDPOINT` is set only in
`vite dev`, so a build keeps sending to Maple's hosted ingest:

```typescript
import { MapleBrowser } from "@maple-dev/browser"

MapleBrowser.init({
	serviceName: "web",
	ingestKey: import.meta.env.VITE_MAPLE_INGEST_KEY,
	endpoint: import.meta.env.VITE_MAPLE_ENDPOINT,
})
```

Server code Vite runs in its own process (SSR, API routes) gets `MAPLE_ENDPOINT` and
`OTEL_EXPORTER_OTLP_ENDPOINT`, which the Maple SDKs and OpenTelemetry exporters read.

Add `.maple` to your `.gitignore`. The server's log is `.maple/local/maple.log`; when it fails to
start, the dev server keeps running and prints the end of that log.

| Option      | What it does                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------- |
| `mode`      | `"persistent"` (default) keeps telemetry between runs. `"memory"` keeps it for one run only.      |
| `dataDir`   | The store for `"persistent"` mode, relative to the Vite root. Defaults to `.maple/local/data`.    |
| `port`      | A fixed port for the server.                                                                      |
| `command`   | The Maple CLI to run. Defaults to `MAPLE_BIN`, then `maple` on PATH.                              |
| `serverEnv` | Set `false` to leave `MAPLE_ENDPOINT` and `OTEL_EXPORTER_OTLP_ENDPOINT` in the dev process alone. |

To query this project's server from a terminal, point the CLI at it with `MAPLE_LOCAL_URL`, for
example `MAPLE_LOCAL_URL=http://127.0.0.1:41122 maple traces`. Without it, the CLI looks for servers
started from `~/.maple`.

`MAPLE_ENDPOINT` and `OTEL_EXPORTER_OTLP_ENDPOINT` are process-wide. When one process runs dev
servers for two projects, the first project keeps them and the second logs a warning.

## Docs

[maple.dev/docs/errors/source-maps](https://maple.dev/docs/errors/source-maps)
