---
title: "Maple CLI reference"
description: "Reference for every maple CLI command: start a local server, query traces, logs, metrics, and SQL, inspect errors, manage archives, and upload source maps."
group: "Reference"
order: 6
navLabel: "CLI"
---

The `maple` binary is one CLI with two backends: the local server it starts itself (`maple start`) and a Maple Cloud workspace (`maple auth login`). Every query command runs against whichever backend is [resolved](#auth-and-configuration) for that invocation. Output is JSON by default, clean enough to pipe into `jq` or an agent.

If you are new to the CLI, start with the [Maple Local](/docs/local-mode) walkthrough, or [use the CLI with Maple Cloud](#using-the-cli-with-hosted-maple).

**Jump to:** [Command index](#command-index) · [Global flags](#global-flags) · [Hosted Maple](#using-the-cli-with-hosted-maple) · [Auth & config](#auth-and-configuration) · [Server endpoints](#server-endpoints) · [Environment variables](#environment-variables) · [Troubleshooting](#troubleshooting)

## Command index

| Command                                                                                                                                                                                          | What it does                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| [`maple start`](#maple-start) · [`stop`](#maple-stop) · [`reset`](#maple-reset)                                                                                                                  | Run the local server, stop it, or clear its live data                                 |
| [`maple status`](#maple-status) · [`doctor`](#maple-doctor) · [`send-test`](#maple-send-test) · [`run`](#maple-run-command)                                                                      | Check local and remote status, diagnose setup, send a test trace, or run an app       |
| [`maple checkpoint`](#maple-checkpoint) · [`restore`](#maple-restore)                                                                                                                            | Take a restore point of the local store, or roll back to one                          |
| [`maple archive …`](#maple-archive)                                                                                                                                                              | Export sealed days to Parquet and manage those archives                               |
| [`maple delete`](#maple-delete)                                                                                                                                                                  | Delete one service's or namespace's local telemetry                                   |
| [`maple schema …`](#maple-schema)                                                                                                                                                                | Inspect and migrate the local store's schema                                          |
| [`maple update`](#maple-update) · [`changelog`](#maple-changelog)                                                                                                                                | Upgrade a script-installed binary, read the release notes                             |
| [`maple services`](#maple-services) · [`diagnose`](#maple-diagnose-service-name) · [`service-map`](#maple-service-map) · [`top-ops`](#maple-top-ops-service-name)                                | Services, their health, dependencies and hottest operations                           |
| [`maple traces`](#maple-traces) · [`trace`](#maple-trace-trace-id) · [`span`](#maple-span-trace-id-span-id) · [`slow-traces`](#maple-slow-traces)                                                | Search spans, inspect one trace or one span, find the slowest                         |
| [`maple errors`](#maple-errors) · [`error`](#maple-error-fingerprint-hash)                                                                                                                       | Error groups by fingerprint, and one group in detail                                  |
| [`maple sourcemaps inject`](#maple-sourcemaps-inject-dir) · [`upload`](#maple-sourcemaps-upload-dir)                                                                                             | Add debug ids to a build, upload its source maps                                      |
| [`maple logs`](#maple-logs) · [`log-patterns`](#maple-log-patterns) · [`log-diff`](#maple-log-diff)                                                                                              | Search logs, or cluster them into templates                                           |
| [`maple attributes keys`](#maple-attributes-keys) · [`values`](#maple-attributes-values-key)                                                                                                     | Discover attribute keys and their values                                              |
| [`maple metrics`](#maple-metrics) · [`metrics show`](#maple-metrics-show-metric-name) · [`metrics exemplars`](#maple-metrics-exemplars-metric-name) · [`query`](#maple-query-sql)                | List metrics, read one over time, find the traces behind its peaks, run read-only SQL |
| [`maple tables`](#maple-tables-table) · [`freshness`](#maple-freshness)                                                                                                                          | What SQL can read, and whether each signal is still arriving                          |
| [`maple promql`](#maple-promql-query) · [`promql metrics`](#maple-promql-metrics-filter)                                                                                                         | Run PromQL over metrics, list the names it can select                                 |
| [`maple users`](#maple-users) · [`user`](#maple-user-user-id) · [`events`](#maple-events)                                                                                                        | Your apps' end users and product events (remote mode)                                 |
| [`maple mcp`](#maple-mcp) · [`mcp overview`](#maple-mcp-overview-service)                                                                                                                        | Monitor MCP servers, tools, clients and failures (remote mode)                        |
| [`maple incidents …`](#maple-incidents)                                                                                                                                                          | List, acknowledge and resolve alert incidents (remote mode)                           |
| [`maple deployments …`](#maple-deployments)                                                                                                                                                      | Record deploys from CI and inspect what each one changed (remote mode)                |
| [`maple timeseries`](#maple-timeseries) · [`breakdown`](#maple-breakdown) · [`compare`](#maple-compare)                                                                                          | Bucketed metrics, top-N breakdowns, two windows side by side                          |
| [`maple auth …`](#maple-auth-login) · [`whoami`](#maple-whoami) · [`use`](#maple-use-localremoteauto)                                                                                            | Sign in to a workspace, see the resolved backend, pin one                             |
| [`maple onboarding …`](#maple-onboarding)                                                                                                                                                        | Report a coding agent's Maple setup to the onboarding run                             |
| [`maple api <method> <path>`](#maple-api-method-path) · [`get`](#maple-api-method-path) · [`post`](#maple-api-method-path) · [`put`](#maple-api-method-path) · [`patch`](#maple-api-method-path) | Send any request to the Maple API as the signed-in user                               |

## Global flags

Accepted by every command, in any position (`maple --local traces` and `maple traces --local` both work):

| Flag                     | Description                                                                       |
| ------------------------ | --------------------------------------------------------------------------------- |
| `--local`                | Force local mode (requires a running `maple start`)                               |
| `--remote`               | Force remote mode (requires `maple auth login`)                                   |
| `--debug`                | Print the compiled SQL and per-query timing to stderr; stdout stays clean JSON    |
| `--format <json\|table>` | Output format, default `json`. `table` renders a flat row set as an aligned table |

Most **query** commands also share a set of filter flags. Which ones apply is listed per command below; the shapes are always the same:

| Flag               | Alias | Default | Description                                                                             |
| ------------------ | ----- | ------- | --------------------------------------------------------------------------------------- |
| `--since <range>`  |       | `6h`    | Relative window ending now: a number and `m`, `h`, `d` or `w` (`30m`, `6h`, `7d`, `2w`) |
| `--start <time>`   |       |         | Absolute start, `YYYY-MM-DD HH:mm:ss` UTC or ISO-8601. Alone, the window runs to now    |
| `--end <time>`     |       |         | Absolute end, same formats. Alone, the window is `--since` back from it                 |
| `--service <name>` | `-s`  |         | Filter by service name                                                                  |
| `--env <name>`     | `-e`  |         | Filter by deployment environment, for example `production`                              |
| `--limit <n>`      | `-n`  | `20`    | Maximum number of results                                                               |
| `--offset <n>`     |       | `0`     | Pagination offset                                                                       |

## Server commands

Local mode only. `maple start` is the long-lived process that owns the embedded ClickHouse connection; every other command talks to it over HTTP.

### `maple start`

Start the local ingest and query server.

| Flag                                         | Default         | Description                                                                                                                                                                                                            |
| -------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--host <address>`                           | `127.0.0.1`     | Bind address. Off loopback, set `MAPLE_LOCAL_INGEST_KEY` and `MAPLE_LOCAL_ACCESS_TOKEN`, or the UI, OTLP ingest and raw SQL are open to the network (see [Server endpoints](#server-endpoints))                        |
| `--advertise-host <host>`                    |                 | Hostname printed for clients and used by the bundled UI. Defaults to the bind address (`--host`)                                                                                                                       |
| `--port <int>`                               | `4318`          | Port for OTLP ingest, the query API and the bundled UI (auto-falls back to a free port when `4318` is busy unless passed explicitly)                                                                                   |
| `--data-dir <path>`                          | `~/.maple/data` | Embedded ClickHouse data directory                                                                                                                                                                                     |
| `--hosted-ui`                                | `false`         | Point the dashboard banner at the auto-updating hosted UI at `local.maple.dev` instead of serving the bundled same-origin UI                                                                                           |
| `--open`                                     | `false`         | Open the local dashboard in your browser once ready                                                                                                                                                                    |
| `--offline`                                  | `false`         | Deprecated compatibility flag (the bundled same-origin UI is now the default; passing `--offline` overrides `--hosted-ui`)                                                                                             |
| `--background`, `-d`                         | `false`         | Run detached, logging to `~/.maple/maple.log`; stop with `maple stop`                                                                                                                                                  |
| `--reset`                                    | `false`         | Wipe live data before starting, keeping checkpoints. For an incompatible upgrade                                                                                                                                       |
| `--checkpoint-interval <dur>`                | `30m`           | How often to refresh the restore point while running (`45s`, `2h`, or `off`)                                                                                                                                           |
| `--on-dirty-store <policy>`                  | `fail`          | What to do when the store was not cleanly closed: `fail`, `wipe` or `restore-checkpoint`                                                                                                                               |
| `--chdb-config-file <path>`                  |                 | Your own ClickHouse config for the embedded engine, instead of the generated one. Must keep backups enabled for checkpoints to work                                                                                    |
| `--minimum-raw-telemetry-retention-days <n>` |                 | Persist a retention floor for the raw tables (90 to 3,650 days). Survives reset and restore                                                                                                                            |
| `--in-memory`                                | `false`         | Keep telemetry for this run only, in a throwaway store deleted on exit, with no checkpoints. Cannot be combined with `-d`, `--data-dir`, `--reset`, `--checkpoint-interval`, `--on-dirty-store` or the retention floor |
| `--projector-module <path>`                  |                 | Load a trusted local projector `.mjs` module. Repeatable. The module runs with Maple's permissions                                                                                                                     |

```bash
maple start                    # foreground, bundled same-origin UI on :4318
maple start --open             # start and open the bundled UI in your browser
maple start --hosted-ui        # link to the hosted local.maple.dev UI instead
maple start -d --port 4400     # detached on a custom port
maple start --in-memory        # throwaway store, deleted on exit
maple start --host 0.0.0.0 --advertise-host maple.home.arpa
```

The default recovery policy is `fail`, so an unclean shutdown never silently deletes telemetry. What each policy does, and how reset and restore protect the store, is on [Checkpoints and archives](/docs/local-mode/checkpoints-and-archives).

### `maple stop`

Stop a running server. Reads the PID file beside the data directory.

| Flag                | Default         | Description                          |
| ------------------- | --------------- | ------------------------------------ |
| `--data-dir <path>` | `~/.maple/data` | Data directory of the server to stop |

### `maple status`

Show the configured default mode (`auto`, `local` or `remote`), whether a local server is running (using `MAPLE_LOCAL_URL` or live discovery), and whether a hosted Maple workspace is signed in. Text by default; pass `--format json` for JSON.

### `maple doctor`

Diagnose your local and OpenTelemetry setup: checks for `libchdb` (via `MAPLE_LIBCHDB`, beside the binary, or in `~/.maple/bin`), probes the local server, checks that `maple start` can open the default store when none is running, checks your login with Maple Cloud if signed in, and audits shell `OTEL_EXPORTER_OTLP_*` variables (flagging unencoded spaces in `Authorization=Bearer ...` headers and missing `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf` when targeting loopback). Exits non-zero when a check fails, such as a login that was revoked. Text by default; pass `--format json` for JSON.

### `maple send-test`

Send a synthetic 2-span OTLP/HTTP JSON test trace (`GET /test` with a child `SELECT healthcheck` span) to `<endpoint>/v1/traces` to verify ingest end-to-end. Exits non-zero on a non-2xx response. Text by default; pass `--format json` for JSON.

| Flag               | Alias | Default      | Description                                                                                                                                                                                                     |
| ------------------ | ----- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--endpoint <url>` |       | _(resolved)_ | OTLP/HTTP base URL. Defaults to the running local server, or Maple Cloud when `--key` or `MAPLE_INGEST_KEY` is set: the region in `MAPLE_REGION` (`us` or `eu`), else the one of the workspace you signed in to |
| `--key <key>`      |       |              | Maple ingest key sent as `x-maple-ingest-key` (falls back to `MAPLE_INGEST_KEY`, or `MAPLE_LOCAL_INGEST_KEY` when targeting local)                                                                              |
| `--service <name>` | `-s`  | `maple-test` | Service name for the synthetic trace                                                                                                                                                                            |

```bash
maple send-test                                           # send to the running local server
maple send-test --key "$MAPLE_INGEST_KEY" -s checkout-api # send to Maple Cloud
```

### `maple run <command...>`

Run a command with Maple OpenTelemetry environment variables pre-configured (`MAPLE_ENDPOINT`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`, `OTEL_SERVICE_NAME`, plus `MAPLE_INGEST_KEY` and `OTEL_EXPORTER_OTLP_HEADERS=x-maple-ingest-key=<key>` when an ingest key is resolved). Clears conflicting per-signal `OTEL_EXPORTER_OTLP_{TRACES,LOGS,METRICS}_{ENDPOINT,PROTOCOL,HEADERS}` overrides in the child environment and forwards the child's exit code.

- **`<command...>`**: command and arguments to run (place `--` before flags intended for the child command)

| Flag               | Alias | Default      | Description                                                                                                                                                                                                                 |
| ------------------ | ----- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--service <name>` | `-s`  | _(inferred)_ | `OTEL_SERVICE_NAME` (defaults to inferring from `package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, or the directory name)                                                                                            |
| `--endpoint <url>` |       | _(resolved)_ | `OTEL_EXPORTER_OTLP_ENDPOINT` (defaults to the running local server, or Maple Cloud when `--key` or `MAPLE_INGEST_KEY` is set: the region in `MAPLE_REGION` (`us` or `eu`), else the one of the workspace you signed in to) |
| `--key <key>`      |       |              | Maple ingest key (falls back to `MAPLE_INGEST_KEY`, or `MAPLE_LOCAL_INGEST_KEY` when targeting local)                                                                                                                       |

```bash
maple run -- bun run dev
maple run -s checkout-api --key "$MAPLE_INGEST_KEY" -- node server.js
```

### `maple reset`

Delete live data so the next `maple start` bootstraps fresh. Checkpoints under `<data-dir>/backups` are kept. Refuses to run while a server owns the store.

| Flag                | Default         | Description                    |
| ------------------- | --------------- | ------------------------------ |
| `--data-dir <path>` | `~/.maple/data` | Store whose live data to clear |
| `--yes`, `-y`       | `false`         | Skip the confirmation prompt   |

### `maple checkpoint`

Create and validate a restorable checkpoint of the local store. Works out of the box against a running `maple start`.

| Flag                | Default         | Description                 |
| ------------------- | --------------- | --------------------------- |
| `--host <address>`  | `127.0.0.1`     | Host of the running server  |
| `--port <int>`      | `4318`          | Port of the running server  |
| `--data-dir <path>` | `~/.maple/data` | The server's data directory |

If the server was started with a custom data directory, pass the same one. Without `--port`, the command reads the server's address from the store's discovery file.

### `maple restore`

Restore the local store from the current checkpoint. Refuses to run while a server owns the store. The existing store is moved beside the data directory as `<data-dir>.quarantine-<ids>`, never deleted. `maple schema gc` lists it and `--apply` removes it.

| Flag                     | Default         | Description                                                |
| ------------------------ | --------------- | ---------------------------------------------------------- |
| `--data-dir <path>`      | `~/.maple/data` | Store to restore                                           |
| `--checkpoint-id <uuid>` |                 | Restore one specific checkpoint instead of the current one |
| `--yes`, `-y`            | `false`         | Skip the confirmation prompt                               |

```bash
maple restore --yes
maple restore --checkpoint-id 01234567-89ab-4cde-8fab-0123456789ab --yes
```

### `maple delete`

Delete one service's or namespace's telemetry from the local store, in the raw tables and every derived rollup. Local mode only. Without `--yes` it only prints what would be deleted.

| Flag                 | Description                                                                          |
| -------------------- | ------------------------------------------------------------------------------------ |
| `--service <name>`   | The `service.name` whose telemetry to delete                                         |
| `--namespace <name>` | The `service.namespace` whose telemetry to delete. With `--service`, both must match |
| `--env <name>`       | Only rows whose deployment environment equals this value                             |
| `--before <age\|ts>` | Only rows older than an age (`7d`, `12h`) or a UTC timestamp, floored to the hour    |
| `--yes`              | Delete. Without it the command is a dry run                                          |

```bash
maple delete --service checkout-pr-42          # preview
maple delete --namespace pr-42 --yes
maple delete --service api --before 7d --yes
```

### `maple archive`

Local mode only. Export whole UTC days of the six raw telemetry tables from a checkpoint into Parquet files, and manage those exports. How archives work is explained on [Checkpoints and archives](/docs/local-mode/checkpoints-and-archives#archives).

| Subcommand                                                       | What it does                                                                                                                                                                               |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `archive create <YYYY-MM-DD> <signal>`                           | Export one day of one signal. `--checkpoint-id` picks the checkpoint. Refuses days past retention, and refuses to replace an archived day with fewer rows unless you pass `--allow-shrink` |
| `archive list [--output summary\|paths\|json] [--signal <name>]` | List archived days. `paths` prints Parquet file paths for DuckDB and needs `--signal`                                                                                                      |
| `archive verify [--signal <name>]`                               | Re-check the SHA-256 of every archived file                                                                                                                                                |
| `archive expire <YYYY-MM-DD> --apply`                            | Delete one archived day across all six signals. The day must already be retired with `archive retire-live`                                                                                 |
| `archive retire-live <YYYY-MM-DD> --apply`                       | Delete a day from the live store once all six signals are archived and verified. The day must be at least `--sealing-lag-hours` (default `24`) past UTC midnight                           |
| `archive gc [--keep <n>] [--apply]`                              | Delete replaced copies of re-exported days, keeping the newest `n` per signal and day (default `1`). Without `--apply` it only prints the plan                                             |
| `archive reconcile`                                              | Finish an interrupted `create` or `gc` without exporting again                                                                                                                             |
| `archive rebuild <signal>`                                       | Rebuild a signal's `catalog.jsonl` from its manifests                                                                                                                                      |

Signals: `logs`, `traces`, `metrics_sum`, `metrics_gauge`, `metrics_histogram`, `metrics_exponential_histogram`.

Common flags: `--data-dir` (default `~/.maple/data`), `--archive-dir` (default `~/.maple/archive`) and `--scratch-root` (default `~/.maple/scratch`). `gc`, `expire` and `retire-live` change nothing unless you pass `--apply`. `reconcile` acts by default; pass `--dry-run` to print the plan without changing anything.

Export settings are fixed: one writer thread, 10,000-row row groups, and files of at most 500,000 rows or 256 MiB. Older releases had `archive calibrate`; `archive create` still accepts its `--config` flag but ignores it.

### `maple schema`

Inspect and migrate the local store's schema. Needed when `maple start` says the store has a different schema after an upgrade: run `maple stop`, `maple schema migrate --yes`, then `maple start`. Most upgrades open the store as is.

| Subcommand                                  | What it does                                                                                                                                                                                   |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema status`                             | Show the store's schema identity and migration journal state                                                                                                                                   |
| `schema plan`                               | Show the deterministic migration plan for this store                                                                                                                                           |
| `schema migrate [--dry-run] [--yes]`        | Migrate a populated store into a staged current-schema store. Needs a stopped server; keeps the original as a rollback point                                                                   |
| `schema abandon [--yes]`                    | Quarantine an unfinished staged target, preserving the active source (also when the source was left dirty)                                                                                     |
| `schema gc [--apply] [--release-preserved]` | List what restores, resets and migrations set aside (quarantined stores, migration sources, stale locks). `--apply` deletes it; `--release-preserved` also unpins the checkpoints a reset kept |

All five take `--data-dir <path>` (default `~/.maple/data`).

### `maple update`

Update a script-installed binary to the latest release: download, verify the checksum and release signature, install in place.

| Flag                        | Description                                                                        |
| --------------------------- | ---------------------------------------------------------------------------------- |
| `--check`                   | Only report whether a newer version is available                                   |
| `--tag <vX.Y.Z>`            | Install a specific release instead of the latest                                   |
| `--insecure-skip-signature` | Install even if the signature is missing or invalid. The checksum is still checked |

Homebrew installs refuse `maple update` so the package manager stays in charge; run `brew upgrade maple` instead.

### `maple changelog`

Print the release notes for the installed version. `--since <version>` prints every release after that version instead (`maple changelog --since 0.0.20`). Text by default; `--format json` for JSON.

## Services

### `maple services`

List active services with throughput, error rate and P95 latency. Flags: `--since` / `--start` / `--end`, `--env`, `--service`/`-s` (services whose name contains the text), `--limit` (default `50`).

### `maple diagnose <service-name>`

Deep-dive one service: health, top errors, recent traces and logs.

- **`<service-name>`**: the service to diagnose
- Flags: `--since` / `--start` / `--end`, `--env`

### `maple service-map`

Service dependency edges with call counts, errors and latency. Flags: `--since` / `--start` / `--end`, `--service`, `--env`.

- `edges`: service-to-service calls, drawn when an instrumented callee continues the caller's trace
- `databases`: calls from client spans with `db.system.name` (or the legacy `db.system`), keyed by system and `db.namespace`
- `external`: HTTP, messaging and RPC targets that are not a traced service; listed only with `--service`, since that query is scoped to one caller

Databases and external calls are local-only. In remote mode the command prints `edges`, and `--service` keeps that service's outbound edges only; locally it keeps both directions.

### `maple top-ops <service-name>`

Top operations (span names) for a service, ranked by a metric.

- **`<service-name>`**: the service to inspect
- `--metric <count|avg_duration|p50_duration|p95_duration|p99_duration|error_rate|apdex>`: ranking metric, default `count`
- Flags: `--since` / `--start` / `--end`, `--limit`

## Traces

### `maple traces`

Search traces and spans.

| Flag                      | Description                                                                                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--span-name <substr>`    | Filter by span name (substring, case-insensitive)                                                                                                                                           |
| `--errors`                | Only traces with errors                                                                                                                                                                     |
| `--min-duration-ms <int>` | Minimum duration in milliseconds                                                                                                                                                            |
| `--max-duration-ms <int>` | Maximum duration in milliseconds                                                                                                                                                            |
| `--http-method <method>`  | Filter by HTTP method (`GET`, `POST`, …)                                                                                                                                                    |
| `--attr <key[=value]>`    | Filter by span attribute: `key=value` for an exact match, a bare `key` for spans that have it. Repeatable against a local store with `--span-name`; Maple Cloud takes one. Not with `--env` |

Plus `--since` / `--start` / `--end`, `--service`, `--env`, `--limit`, `--offset`.

```bash
maple traces --service api --min-duration-ms 500 --errors --since 1h
```

### `maple trace <trace-id>`

Inspect one trace: the full span tree plus correlated logs.

- **`<trace-id>`**: the trace to inspect, 32 hex characters
- Flags: `--since` / `--start` / `--end`. With none set, the command looks back 24 hours, then up to 30 days. Maple Cloud finds a trace by its id alone, so they only matter against a local store

### `maple span <trace-id> <span-id>`

Inspect one span of a trace: its name, kind, status and duration, the platform it ran on when its attributes name one, and its complete span and resource attribute maps (`maple trace` shows a trimmed set per span). In remote mode an AI agent span also carries its decoded messages and tool calls in the JSON output.

- **`<trace-id>`**: the trace the span belongs to, 32 hex characters
- **`<span-id>`**: the span to inspect, 16 hex characters (a `spanId` from `maple trace`)
- `--timestamp`: a time near the span, such as its trace's start. The command then reads the hour around it instead of locating the trace first

```bash
maple span 4bf92f3577b34da6a3ce929d0e0e4736 00f067aa0ba902b7 --format table
```

### `maple slow-traces`

The slowest traces with duration stats. Flags: `--since` / `--start` / `--end`, `--service`, `--env`, `--limit`.

## Errors

### `maple errors`

Error groups by fingerprint, with count, affected services and last seen. Flags: `--since` / `--start` / `--end`, `--service`, `--env`, `--limit`.

### `maple error <fingerprint-hash>`

One error group in detail: sample traces and a timeseries.

- **`<fingerprint-hash>`**: the fingerprint from `maple errors`
- Flags: `--since` / `--start` / `--end`, `--service`, `--limit` (sample traces; remote mode returns at most 20)

### `maple sourcemaps inject <dir>`

Gives a debug id to every built JS file under `<dir>` that has a source map, and writes the id into the map. Run it after the build, before deploying and uploading; re-running changes nothing. Maps outside `<dir>` are never touched.

- Flags: `--dry-run` reports what would change without writing

### `maple sourcemaps upload <dir>`

Uploads every source map under `<dir>` whose JS file is there too, so error stacks show original source. Needs a signed-in workspace (remote mode). Skips maps over 10 MiB and index maps; exits non-zero when nothing uploads or an upload fails. See [Source maps](/docs/errors/source-maps).

- `--service`: the `service.name` the maps belong to
- `--release`: the `service.version`; defaults to the directory's git commit when `--service` is set
- `--url-prefix`: the path the files are served under, prepended to each file path, for example `assets/`

## Logs

### `maple logs`

Search logs.

| Flag                 | Alias | Description                                                    |
| -------------------- | ----- | -------------------------------------------------------------- |
| `--severity <level>` |       | `TRACE`, `DEBUG`, `INFO`, `WARN`, `ERROR` or `FATAL`           |
| `--search <text>`    | `-q`  | Substring match on the body                                    |
| `--trace-id <id>`    |       | Only logs from one trace                                       |
| `--attributes`       |       | Include every log attribute on each entry, not only error keys |

Plus `--since` / `--start` / `--end`, `--service`, `--env`, `--limit`, `--offset`.

### `maple log-patterns`

Cluster logs into templates to surface the noisiest patterns. Flags: `--since` / `--start` / `--end`, `--service`, `--env`, `--severity`, `--search`/`-q`, `--limit`.

### `maple log-diff`

What changed in the logs between two windows: templates that are new, gone, or whose share of the logs at least doubled or halved. A rise in traffic alone flags nothing. Give the windows as [`maple compare`](#maple-compare) does: `--around <time>` (30 minutes on each side) or all four of `--previous-start`, `--previous-end`, `--current-start`, `--current-end`. Also `--service`, `--env`, `--severity`, `--search`/`-q`, `--limit`.

```bash
maple log-diff --around "2026-09-25 22:00:00" --service checkout
```

## Attributes

### `maple attributes keys`

Discover the attribute keys present in your data.

| Flag                                   | Default  | Description                               |
| -------------------------------------- | -------- | ----------------------------------------- |
| `--source <traces\|metrics\|services>` | `traces` | Where to look                             |
| `--scope <span\|resource>`             | `span`   | Span or resource attributes (traces only) |

Plus `--service`, `--since` / `--start` / `--end`, `--limit`.

### `maple attributes values <key>`

List the values seen for one attribute key.

- **`<key>`**: the attribute key
- Flags: same as `attributes keys`

## Metrics and raw SQL

### `maple metrics`

List available metrics. Flags: `--since` / `--start` / `--end`, `--service`, `--search`/`-q`, `--limit`.

### `maple metrics show <metric-name>`

One metric's values over time, per service. Monotonic counters are shown as a per-second rate, every other type as the average per bucket.

- **`<metric-name>`**: the exact metric name, from `maple metrics`
- `--bucket <seconds>`: bucket size, default about 60 buckets over the window
- Flags: `--since` / `--start` / `--end`, `--service`, `--env` (local mode only)

```bash
maple metrics show http.server.request.count --since 1h
```

### `maple metrics exemplars <metric-name>`

List the traces behind a metric's highest values: the exemplars SDKs record alongside data points, mostly on histograms. Open one with [`maple trace <trace-id>`](#maple-trace-trace-id). Works in local and remote mode.

- **`<metric-name>`**: the exact metric name, from `maple metrics`
- `--bucket <seconds>`: the bucket size exemplars are ranked within, default about 30 buckets over the window
- `--per-bucket <n>`: exemplars kept per bucket, highest value first, from 1 to 20 (default 3)
- Flags: `--since` / `--start` / `--end`, `--service`, `--env`, `--limit`

```bash
maple metrics exemplars http.server.request.duration --since 1h --format table
maple metrics exemplars http.server.request.duration -s checkout --per-bucket 1
```

### `maple promql '<query>'`

Run a PromQL query over your metrics, in local and remote mode. Metric names are Prometheus-style, translated from OTel: `http.server.request.duration` in seconds is `http_server_request_duration_seconds`, its histogram reads as `_bucket`, `_count` and `_sum`, and `job` is the service name. The [Prometheus API](/docs/reference/prometheus) describes the name translation in full.

- **`<query>`**: the PromQL expression; quote it in single quotes
- `--since` (default `1h`) / `--start` / `--end`: the window to evaluate over, at most 7 days
- `--step <duration>`: the range resolution (`30s`, `1m`, `1h` or seconds), default a round step giving 60 to 120 points
- `--instant`: evaluate once at the window's end instead of over it

`--format table` prints one row per series with its last value, min, average and max, its point count and a sparkline. Labels that every series shares are printed once above the table. JSON output is the same in both modes.

At most 20 series (the highest peaks) and the last 200 points of each are returned. A note says when more matched.

A syntax error is reported with its position before anything is sent:

```text
error: invalid PromQL at position 50: syntax error near ")"
  rate(http_server_request_duration_seconds_count[5m)
                                                    ^
```

```bash
maple promql 'sum by (job) (rate(http_server_request_duration_seconds_count[5m]))' --format table
maple promql 'histogram_quantile(0.95, sum by (le) (rate(http_server_request_duration_seconds_bucket[5m])))' --since 6h --step 5m
maple promql 'topk(5, process_memory_usage_bytes)' --instant
```

### `maple promql metrics [filter]`

List the Prometheus metric names PromQL can select, sorted.

- **`[filter]`**: keep names containing this text, any case
- Flags: `--since` / `--start` / `--end`, `--limit` (default 200)

### `maple query "<sql>"`

Run a read-only ClickHouse `SELECT`, for anything the typed commands don't cover. Writes, multiple statements and table functions are rejected.

- **`<sql>`**: the query to run
- Flags: `--since` / `--start` / `--end`, the window the macros use

The macros `$__orgFilter`, `$__timeFilter(col)`, `$__startTime`, `$__endTime` and `$__interval_s` expand in both modes (see [SQL](/docs/reference/sql)). Locally, SQL without macros also runs as written. Remote queries must include `$__orgFilter` and return at most 100 rows.

Quote the SQL in single quotes so the shell leaves `$__` alone:

```bash
maple query "SELECT ServiceName, count() FROM traces GROUP BY ServiceName ORDER BY 2 DESC"   # local
maple query 'SELECT ServiceName, count() AS spans FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) GROUP BY ServiceName' --since 1h
```

### `maple tables [table...]`

The catalog behind `maple query`: with no argument, every table with its time column; with table names (at most five), their columns, sorting key and notes on enum casing, units and how to read the raw OpenTelemetry shapes such as span events and links, exemplars and histogram buckets. Read it before writing SQL instead of guessing names. Local mode reads the catalog built into the binary; remote mode asks the workspace.

```bash
maple tables --format table
maple tables traces logs
```

### `maple freshness`

The newest received timestamp per signal (traces, logs, metrics), how far it lags behind the end of the window, and the last hour that had data. Use it before reading silence as an outage: one service gone quiet while its signals keep arriving is the service, every signal stalled at once is ingest. Timestamps in the last hour of the window are exact for logs and metrics and minute-grained for traces; older activity is hour-grained.

- Flags: `--since` (default `7d`) / `--start` / `--end`. The window covers at most 30 days.

```bash
maple freshness --format table
```

## Users and product events

These commands read a workspace, so they need `maple auth login` and run in remote mode only. All three default to `--since 7d` and accept `--start` / `--end`.

### `maple users`

The end users your apps identified with `identify()` or a `user.id` attribute, most recently seen first.

- `--search, -q <text>`: part of a user's id, name or email
- `--errors`: only users with errors or failed requests
- `--group <id>`: only users in this group (account), repeatable
- `--property, -p <key=value>`: only users whose user property matches, repeatable; `key` alone matches any value
- `--limit, -n` (default `25`) / `--cursor <token>`: page size, and the `nextCursor` of the previous page

```bash
maple users --format table
maple users -p plan=pro --errors
```

### `maple user <user-id>`

One user: identity, user properties, sessions, recent product events, issues and failed requests.

```bash
maple user user_123 --format table
```

### `maple events`

Product event names (`track()`, server-side events, page views) with how often each fired and how many sessions, people and accounts it reached.

- `--kind <custom|navigation|screen>`: `track()` or server events, page views, or mobile screens
- `--search, -q <text>`: part of the event name
- `--limit, -n` (default `50`)

```bash
maple events --kind custom --format table
```

## MCP servers

Monitor MCP servers reporting OpenTelemetry MCP spans. Remote mode only (requires `maple auth login`). Both commands default to `--since 24h` and accept `--start` / `--end`.

### `maple mcp`

List active MCP servers with their protocol version, tool call count, failure rate, P95 latency, tool count and top client.

```bash
maple mcp --format table
```

### `maple mcp overview <service>`

Inspect one MCP server's tools, clients (with P50/P95 latency) and error groups, or drill into a single tool.

- **`<service>`**: MCP server service name (from `maple mcp`)

| Flag              | Description                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------------- |
| `--tool <name>`   | Drill into one tool (`gen_ai.tool.name`), with error groups and sample failed or slowest calls |
| `--client <name>` | Filter by client family, for example `Claude Code` or `Cursor`                                 |
| `--kind <kind>`   | Filter by client kind: `agent`, `script`, `internal` or `unknown`                              |
| `--errors`        | Only failed tool calls (`error.type` set)                                                      |

Plus `--since` (default `24h`) / `--start` / `--end`.

```bash
maple mcp overview maple-ai --format table
maple mcp overview maple-ai --tool run_sql --errors --since 6h
```

## Alert incidents

### `maple incidents`

What is alerting now, most recently triggered first. Reads a workspace, so it needs `maple auth login` and runs in remote mode only.

- `--status <open|resolved|all>` (default `open`)
- `--paged-me`: only incidents an escalation step paged you for
- `--rule <id>`: only incidents of this alert rule (`alrt_…`)
- `--limit, -n` (default `20`, at most `100`) / `--cursor <token>`: page size, and the `nextCursor` of the previous page

| Subcommand               | What it does                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------- |
| `incidents ack <id>`     | Acknowledge an open incident (`inc_…`), which pauses its reminders and escalation   |
| `incidents unack <id>`   | Clear the acknowledgement, so reminders resume                                      |
| `incidents resolve <id>` | Resolve an open incident by hand and send the all-clear to the destinations it used |

```bash
maple incidents --format table
maple incidents --paged-me
maple incidents ack inc_tC4d9V79DCDzgbGKhAnff9
```

## Deployments

### `maple deployments`

Record deploys from CI and inspect what each one changed. Remote mode only (`--local` is refused; requires `maple auth login` or `MAPLE_API_URL` and `MAPLE_API_TOKEN`). For an Alchemy stack's resource graph, wrap its state store with `recordDeploys` from `@maple-dev/alchemy`.

Recorded deploys are rolling out. Until they are on for your organization, `record` is refused; contact support to turn them on. `record --dry-run` only prints the payload, so it needs neither a sign-in nor the rollout.

| Subcommand              | What it does                                                                              |
| ----------------------- | ----------------------------------------------------------------------------------------- |
| `deployments record`    | Record a deploy in the logged-in workspace: its release, outcome and the services shipped |
| `deployments list`      | List recorded deploys, newest first                                                       |
| `deployments show <id>` | Show one recorded deploy (`depl_…`), its runtime wiring and diff from the previous deploy |

`record` flags:

| Flag                            | Default      | Description                                                                    |
| ------------------------------- | ------------ | ------------------------------------------------------------------------------ |
| `--stack <name>`                | _(required)_ | What was deployed: the app, stack or service                                   |
| `--stage <name>`                | _(required)_ | The stage deployed, for example `prd`                                          |
| `--service <name>`              | _(required)_ | OTel `service.name` shipped by this deploy (repeatable; at least one required) |
| `--release <sha>`               |              | Commit shipped; defaults to `GITHUB_SHA` in GitHub Actions                     |
| `--environment <name>`          |              | `deployment.environment.name` the deploy targets                               |
| `--outcome <succeeded\|failed>` | `succeeded`  | How the deploy ended; record failed deploys too                                |
| `--idempotency-key <key>`       |              | Retry key; defaults to the GitHub Actions run id and attempt                   |
| `--dry-run`                     | `false`      | Print the JSON payload that would be uploaded without uploading anything       |

`list` flags: `--stack <name>`, `--stage <name>`, `--limit <n>` (`1` to `100`, default `20`), `--cursor <token>` (pagination cursor from a previous page).

`show <id>` flags: `--all` includes deploy-time dependency edges (`depends_on`), which are hidden by default.

```bash
maple deployments record --stack api --stage prd --service api --service worker
maple deployments list --stack api --stage prd --format table
maple deployments show depl_0123456789abcdef --all
```

## Analytics

### `maple timeseries`

Time-bucketed trace metrics: count, latency quantiles and error rate per bucket. Local mode also returns apdex.

| Flag                                                              | Default | Description                                                                              |
| ----------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------- |
| `--group-by <none\|service\|span_name\|status_code\|http_method>` | `none`  | Split the series by a dimension                                                          |
| `--span-name <substr>`                                            |         | Filter by span name                                                                      |
| `--errors`                                                        | `false` | Only errored spans                                                                       |
| `--bucket <seconds>`                                              | `60`    | Bucket size. In remote mode the default follows the window, aiming for about 100 buckets |

Plus `--since` / `--start` / `--end`, `--service`, `--env`.

### `maple breakdown`

Top-N breakdown of traces by a dimension.

| Flag                                                        | Default     | Description           |
| ----------------------------------------------------------- | ----------- | --------------------- |
| `--group-by <service\|span_name\|status_code\|http_method>` | `span_name` | Dimension to group by |
| `--span-name <substr>`                                      |             | Filter by span name   |
| `--errors`                                                  | `false`     | Only errored spans    |

Plus `--since` / `--start` / `--end`, `--service`, `--env`, `--limit`.

### `maple compare`

Compare service health between two windows, for regression detection. Give **either** `--around` **or** all four explicit bounds.

| Flag                                            | Description                                                                   |
| ----------------------------------------------- | ----------------------------------------------------------------------------- |
| `--around <ts>`                                 | Compare the 30 minutes before and after this UTC time (`YYYY-MM-DD HH:mm:ss`) |
| `--current-start <ts>` / `--current-end <ts>`   | The "current" window                                                          |
| `--previous-start <ts>` / `--previous-end <ts>` | The baseline window                                                           |
| `--env <name>`                                  | Filter by deployment environment                                              |

## Using the CLI with hosted Maple

The query commands also work against a hosted Maple organization. Sign in once:

```bash
maple auth login                                   # US organizations
maple auth login --api-url https://api.eu.maple.dev # EU organizations
maple use remote                                   # optional: stop auto-detecting
maple services --since 1h
```

`maple auth login` opens your browser, and you approve the CLI for one organization. The CLI then holds an [API key](/docs/reference/authentication#api-keys) that acts with your role in that organization and expires after 90 days. The key appears under **Settings → Keys** with the description "Created by maple auth login". Run `maple auth login` again when it expires, and `maple auth logout` to revoke it.

Every query command works in remote mode, `maple query` included. The server commands (`start`, `stop`, `reset`, `checkpoint`, `restore`, `delete`, `archive`, `schema`) always act on the local store. Which region your organization is in is on [Regions](/docs/reference/regions).

## Auth and configuration

### `maple auth login`

Sign in to a hosted Maple workspace. Opens your browser to approve the CLI; the credential is stored in the macOS keychain, or on Linux in the Secret Service through `secret-tool`, where available, otherwise in `~/.maple/config.json` (mode `0600`). `maple login` is a shorthand for the same command.

| Flag              | Description                                                                                          |
| ----------------- | ---------------------------------------------------------------------------------------------------- |
| `--api-url <url>` | Maple API base URL, default `https://api.maple.dev`                                                  |
| `--with-token`    | Read an existing API token from stdin instead of opening a browser, so it stays out of shell history |

```bash
maple auth login
echo "$MAPLE_TOKEN" | maple auth login --with-token
MAPLE_HANDOFF=<code> maple auth login
```

A handoff code works once and for an hour, and only over HTTPS. Signing in with one also reports the `connect_agent` stage of your [onboarding run](#maple-onboarding). The handoff command is meant for your coding agent to run. If you type it yourself, start the line with a space so the code stays out of your shell history. Shells with `HISTCONTROL=ignorespace` or `setopt HIST_IGNORE_SPACE` skip a line that starts with a space.

### `maple auth status`

Show and validate the active login: API URL, user, workspace and where the credential is stored.

### `maple auth logout`

Revoke the credential with the API that issued it, whatever `MAPLE_API_URL` is set to, and remove it locally. If the API cannot be reached, the login is still removed from this machine, and the command says the key was not revoked and exits with code 1. `maple logout` is the shorthand. A token supplied through `MAPLE_API_TOKEN` cannot be removed this way; unset the variable instead.

### `maple whoami`

Show the resolved mode (local or remote) and the target it would talk to, plus any pinned default.

### `maple use <local|remote|auto>`

Pin the default backend so commands stop auto-detecting, or `auto` to clear the pin.

**Mode resolution**, per command, in priority order:

1. An explicit `--local` or `--remote` flag.
2. The default pinned with `maple use`.
3. Auto-detect, in this order:
    - An explicitly set `MAPLE_LOCAL_URL` means local.
    - Otherwise a stored credential means remote.
    - Otherwise the CLI probes the local server (`GET /local/status`, falling back to `/health` for older binaries).

If neither backend is available, the CLI prints what to do next.

### `maple onboarding`

Commands a coding agent runs while it sets Maple up for you, so the connect step in Maple shows its progress live. Hosted Maple only: they always use the stored login and refuse `--local`. Sign in first with the handoff code from the agent prompt (`MAPLE_HANDOFF=<code> maple auth login`).

| Command                                    | Description                                                                                                                                                                                                    |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maple onboarding status`                  | Print your latest onboarding run and each stage's status                                                                                                                                                       |
| `maple onboarding report <stage> <status>` | Report a stage. Stages: `connect_agent`, `analyze_project`, `instrument_app`, `send_verification`, `receive_verification`, `prepare_production`. Status: `active`, `waiting`, `completed`, `skipped`, `failed` |
| `maple onboarding keys`                    | Print the ingest endpoint and your organization's public ingest key. Never the private key                                                                                                                     |
| `maple onboarding verify --service <name>` | Poll for a trace with a span from the service (last 15 minutes, every 5 seconds) and report `receive_verification`                                                                                             |

`report` flags: `--note <text>` (short plain text, never file contents, paths, output or secrets), `--service <name>` (repeatable), `--trace-id <id>`, `--run-status completed|failed` to close the run.

Reporting never fails the setup: a closed run prints `run is closed; stop reporting`, a missing run prints a note, and a network error prints a warning, all with exit code 0.

`verify` also takes these flags:

- `--env <name>` counts only traces from that `deployment.environment.name`. Pass the one you just configured, so another deployment of the same service never verifies it.
- `--timeout <seconds>` sets how long to poll (default `120`).

A refused key or a bad request fails at once. Network and server errors are retried until the timeout. On success `verify` prints the trace id and its dashboard link. On timeout it reports the stage as `waiting` and exits 1 with what to check (region, key, init order, exporter errors).

```bash
maple onboarding report instrument_app active --note "Instrumenting 2 services"
maple onboarding verify --service checkout-api --env development
maple onboarding report prepare_production completed --run-status completed
```

## Raw API requests

### `maple api <method> <path>`

Send a request to any Maple API endpoint as the signed-in user and print the response. JSON is pretty-printed, other bodies are printed as they arrive, and a server-sent event stream is passed through while it stays open. Requests always go to the hosted workspace from `maple auth login` (or `MAPLE_API_URL` and `MAPLE_API_TOKEN`); `--local` is refused.

`maple get`, `maple post`, `maple put` and `maple patch` are shorthands for `maple api` with that method. `DELETE` is only available as `maple api delete`, because `maple delete` removes local telemetry.

- **`<method>`**: `GET`, `POST`, `PUT`, `PATCH` or `DELETE`, in any case
- **`<path>`**: the API path, such as `/v2/services`. Only a path is accepted, never a full URL, so the stored token cannot be sent to another host
- `--data`/`-d <field>`, repeatable: `key=value` for a string, `key:=<json>` for a number, boolean or array, and brackets for nesting (`metadata[team]=core`, `ids[]=a`). Fields become the query string for `GET` and `DELETE`, and a JSON body otherwise
- `--input <file>`: a raw JSON request body from a file, or `-` for standard input, instead of `-d`
- `--header`/`-H <header>`, repeatable: an extra request header, such as `-H "Idempotency-Key: abc"`. `Authorization` is refused; the stored login supplies it
- `--include`/`-i`: print the response status and headers to stderr

A response outside the `2xx` range exits with an error that names the status and the API's error message. Redirects are reported, not followed.

```bash
maple get /v2/dashboards -d limit=5
maple post /v2/dashboards -d name="Checkout" --include
maple api delete /v2/dashboards/dash_…
```

## Server endpoints

`maple start` binds `127.0.0.1` by default. `--host` or `MAPLE_LOCAL_BIND_HOST` can select another address. Every route below is then reachable from the network, so set the two secrets below whenever you do.

| Method    | Path                                                                                                          | Auth                 | Purpose                                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------------- |
| `GET`     | `/health`                                                                                                     | None                 | Liveness probe, returns `OK`                                                            |
| `POST`    | `/v1/traces`                                                                                                  | Ingest key           | OTLP traces ingest, answers with an OTLP export response                                |
| `POST`    | `/v1/logs`                                                                                                    | Ingest key           | OTLP logs ingest                                                                        |
| `POST`    | `/v1/metrics`                                                                                                 | Ingest key           | OTLP metrics ingest                                                                     |
| `POST`    | `/local/query`                                                                                                | Access token         | Run SQL: `{ "sql": "..." }` in, a bare JSON array of rows out                           |
| `GET`     | `/local/status`                                                                                               | Access token         | Server identity, version and last ingest time. Used by mode auto-detect                 |
| `GET`     | `/login`, `POST /local/auth/login`                                                                            | None                 | Sign-in page; exchanges the access token for a session cookie                           |
| `GET`     | any other path                                                                                                | Access token         | The bundled UI (served by default). Signed-out page loads go to `/login`                |
| `OPTIONS` | `*`                                                                                                           | None                 | CORS and private-network preflight, for the configured hosted UI origin only            |
| `POST`    | `/local/checkpoint/backup`                                                                                    | Maintenance token    | Take a checkpoint. `maple checkpoint` calls this                                        |
| `POST`    | `/local/maintenance/delete`                                                                                   | Maintenance token    | Delete one service's or namespace's telemetry. `maple delete` calls this                |
| `POST`    | `/local/retention/retire`                                                                                     | Maintenance token    | Delete one UTC day from the live tables. `maple archive retire-live --apply` calls this |
| `GET`     | `/local/eventing/health`, `/projections`, `/consumers`, `/outbox`                                             | Maintenance token    | Read local event projection and consumer state                                          |
| `POST`    | `/local/eventing/projections`, `/consumers`, `/consumers/disable`, `/consumers/accept-gap`, `/outbox/abandon` | Maintenance token    | Administer local event projections and consumers                                        |
| `POST`    | `/local/eventing/claims`, `/local/eventing/acks`                                                              | Event consumer token | Claim and acknowledge local events                                                      |

**Ingest key** and **Access token** apply only when `MAPLE_LOCAL_INGEST_KEY` and `MAPLE_LOCAL_ACCESS_TOKEN` are set (each at least 16 characters; `openssl rand -hex 32` makes a good one). Unset, those routes check nothing, and on a non-loopback bind anyone who can reach the port can read all local telemetry through `/local/query` and write to it through OTLP. `maple start` warns when that is the case.

- The ingest key goes in `Authorization: Bearer <key>` or `x-maple-ingest-key`, the same headers Maple's hosted ingest accepts, so an exporter configured for Maple only needs its endpoint changed. It never grants a read.
- The access token signs browsers in through `/login` (a 30-day, HttpOnly session cookie; rotating the token signs everyone out) and is accepted as `Authorization: Bearer <token>` by scripts. CLI commands send it when `MAPLE_LOCAL_ACCESS_TOKEN` is set in their environment. Ten failed attempts within a minute from one IP (including wrong Bearer tokens) return `429` until the minute passes, with a 100-attempt server-wide ceiling; existing sessions are unaffected.
- With an access token set, the dashboard works on whatever hostname reaches it (a platform URL, a reverse proxy), without `--advertise-host`.

The maintenance token is sent in `x-maple-maintenance-token` and the event consumer token in `x-maple-event-consumer-token`. `maple start` creates them on first run as `<data-dir>.maintenance-token` and `<data-dir>.event-consumer-token` (mode `0600`). Anyone who can read those files can call the token routes, including `/local/retention/retire`, which deletes data. The event routes are described in the [local event consumers design doc](https://github.com/MapleTechLabs/maple/blob/main/docs/local-event-consumers.md).

OTLP bodies may be protobuf (the default) or JSON, optionally gzip-encoded. The `/local/query` handler owns the output format: it strips any trailing `FORMAT <ident>`, appends `FORMAT JSONEachRow`, and wraps the rows into a JSON array, so clients POST their compiled SQL verbatim.

### Behind an authenticating proxy

A server exposed through a proxy that checks its own credentials (Cloudflare Access, an auth gateway) also needs those credentials on every CLI request. Set `MAPLE_LOCAL_HEADERS` to comma-separated `name=value` pairs, the same format as `OTEL_EXPORTER_OTLP_HEADERS` (values may be percent-encoded). The CLI sends them only to the `MAPLE_LOCAL_URL` origin, and never in place of a header it already sets:

```bash
MAPLE_LOCAL_URL=https://maple.example.com \
MAPLE_LOCAL_HEADERS='CF-Access-Client-Id=<id>,CF-Access-Client-Secret=<secret>' \
maple services
```

For Cloudflare Access with your own identity instead of a service token, sign in once with `cloudflared`:

```bash
cloudflared access login https://maple.example.com
MAPLE_LOCAL_URL=https://maple.example.com maple services
```

When `MAPLE_LOCAL_URL` is https on another host and `MAPLE_LOCAL_HEADERS` carries no Access credential, the CLI asks `cloudflared access token` for the cached token once per command and sends it as `cf-access-token`. Without `cloudflared` or a cached token it sends nothing extra. If the proxy still refuses or redirects to a sign-in page, the command says so and names both fixes.

## Environment variables

**Runtime** (CLI and server):

| Variable                     | Default                   | Purpose                                                                                                                                                        |
| ---------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAPLE_LOCAL_BIND_HOST`      | `127.0.0.1`               | Server bind host and the CLI's default local target; wildcards map to loopback                                                                                 |
| `MAPLE_LOCAL_ADVERTISE_HOST` | the bind host             | Host printed for clients and used by the bundled UI                                                                                                            |
| `MAPLE_LOCAL_URL`            | bind host + `4318`        | Explicit base URL for CLI queries and mode detection                                                                                                           |
| `MAPLE_LOCAL_INGEST_KEY`     |                           | Required on OTLP ingest (`/v1/*`) when set. At least 16 characters                                                                                             |
| `MAPLE_LOCAL_ACCESS_TOKEN`   |                           | Required on the dashboard and query API when set, and sent by CLI commands. At least 16 characters                                                             |
| `MAPLE_LOCAL_HEADERS`        |                           | Comma-separated `name=value` headers the CLI sends to the `MAPLE_LOCAL_URL` origin, for a proxy in front of the server                                         |
| `MAPLE_LOCAL_UI_URL`         | `https://local.maple.dev` | The hosted UI origin `maple start --hosted-ui` links to and allows through CORS                                                                                |
| `MAPLE_LIBCHDB`              | _(auto)_                  | Explicit path to `libchdb`. Otherwise resolved beside the binary, then `~/.maple/bin/libchdb.{so,dylib}`                                                       |
| `MAPLE_API_URL`              | `https://api.maple.dev`   | Remote API base URL                                                                                                                                            |
| `MAPLE_API_TOKEN`            |                           | Remote bearer token; overrides the stored credential                                                                                                           |
| `MAPLE_ORG_ID`               |                           | Remote organization override                                                                                                                                   |
| `MAPLE_HANDOFF`              |                           | One-time handoff code from Maple's agent prompt; `maple auth login` signs in with it instead of opening a browser                                              |
| `MAPLE_DEBUG`                |                           | `1` enables `--debug`                                                                                                                                          |
| `MAPLE_FORMAT`               | `json`                    | `json` or `table`, same as `--format`                                                                                                                          |
| `MAPLE_NO_UPDATE_CHECK`      |                           | Any non-empty value disables the startup update check (the Homebrew wrapper sets it). The check runs at most once per 24 hours, only when stderr is a terminal |

**CLI telemetry.** The CLI sends its own traces and metrics (service `maple-cli`) to Maple by default. See [What connects to the internet](/docs/local-mode#what-connects-to-the-internet) for what is recorded.

| Variable            | Default                                                                           | Purpose                                                                                                                                                    |
| ------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAPLE_TELEMETRY`   | on                                                                                | `off` disables the CLI's own telemetry entirely. Any other value leaves it on                                                                              |
| `MAPLE_INGEST_KEY`  | a key built into the binary                                                       | Ingest key used for the CLI's own telemetry                                                                                                                |
| `MAPLE_ENDPOINT`    | `https://ingest.maple.dev` (`https://ingest.eu.maple.dev` with `MAPLE_REGION=eu`) | Where the CLI's own telemetry is sent. `OTEL_EXPORTER_OTLP_ENDPOINT` is not read, so exporting it for your app in the same shell does not redirect the CLI |
| `MAPLE_ENVIRONMENT` | `ci` when `CI` is set, otherwise `cli`                                            | `deployment.environment` reported on the CLI's own telemetry                                                                                               |

**Install script** (`scripts/install.sh`):

| Variable              | Default        | Purpose                                                  |
| --------------------- | -------------- | -------------------------------------------------------- |
| `MAPLE_VERSION`       | `latest`       | Release tag to install                                   |
| `MAPLE_INSTALL_DIR`   | `~/.maple/bin` | Where the two-file bundle lands                          |
| `MAPLE_BIN_DIR`       | _(auto)_       | Where `maple` is symlinked onto `PATH`                   |
| `MAPLE_SKIP_CHECKSUM` | `0`            | `1` skips SHA-256 verification (air-gapped mirrors only) |
| `MAPLE_HANDOFF`       |                | Signs the installed CLI in with this handoff code        |

`~/.maple/config.json` stores `apiUrl`, `orgId`, `defaultMode` and, when the keychain is unavailable, the token. Environment variables take precedence over stored values.

## Troubleshooting

**`libchdb` not found.** The binary loads `libchdb` from beside its own path, then falls back to `~/.maple/bin`. Homebrew keeps `maple` and `libchdb` together; the install script keeps them in `~/.maple/bin`. If you moved files by hand, keep `libchdb.so` or `.dylib` beside `maple`, or set `MAPLE_LIBCHDB` to its full path. Running from source has no sibling library, so set `MAPLE_LIBCHDB` or drop one into `~/.maple/bin`.

**Homebrew installed, but `maple` still runs the old binary.** A script-installer symlink is earlier on `PATH`. Confirm with `command -v maple`, then remove the old symlink or run `curl -fsSL https://maple.dev/cli/uninstall | sh` before reinstalling with Homebrew.

**`maple is already running (PID …)`.** Another server owns this data directory. Stop it with `maple stop`, or start a second instance on its own port and store: `maple start --port 4400 --data-dir ~/.maple/data-2`.

**Refused store after an upgrade.** `was built from a different schema identity` means the store can be migrated with its data: run `maple schema migrate --yes`, see [`maple schema`](#maple-schema). `is incompatible with this build's chDB` means it cannot be opened: reinstall the version that wrote it, or clear the live data with `maple reset --yes` (or `maple start --reset` in one step). Both keep checkpoints.

**Store was not cleanly closed.** The default `--on-dirty-store fail` stops rather than guess. Restart with `--on-dirty-store restore-checkpoint` to roll back to the last good checkpoint, or `wipe` to discard live data. Neither touches checkpoints.

**Browser asks to "access devices on your local network", or CORS errors.** Using `--hosted-ui` loads the dashboard from `local.maple.dev`, a public origin reaching your loopback server, which trips Chrome's private network gate. Drop `--hosted-ui` so `maple start` serves the bundled dashboard same-origin (the default). For a wildcard LAN bind, also set `--advertise-host` to the hostname the browser will use; other hosts and origins are rejected.

**Authentication proxy blocks the bundled UI.** The UI works behind TLS with browser-managed authentication such as a session cookie or HTTP auth. It does not inject a bearer token or copy an entry-page query parameter into its `/local/query` and OTLP requests.

**No data appearing.** Confirm the exporter points at the advertised host and port and the server is up (`maple whoami`, or `curl <host>:4318/health`). Widen the time range; the default is `--since 6h`. A successful ingest answers `200` with an OTLP export response: `{}` for JSON. If it holds a `partialSuccess` instead, some records were rejected, and its `errorMessage` says why.

**`No Maple backend found`.** Neither backend could be resolved. Start local mode (`maple start`), sign in to a workspace (`maple auth login`), or force one with `--local` / `--remote`.
