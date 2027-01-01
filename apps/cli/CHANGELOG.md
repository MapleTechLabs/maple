# @maple/cli

## 0.8.0

### Minor Changes

- adc4289: `maple incidents` lists what is alerting in your workspace, and `maple incidents ack`, `unack` and `resolve` answer an incident from the terminal.

### Patch Changes

- 16b8cb7: `maple archive` commands no longer delete a `calibration/` folder in the archive directory.
- fe80f27: `maple archive list --signal` filters the summary and JSON output too, and refuses an unknown signal.
- dbcb4b2: `maple breakdown --limit` above 100 now returns the first 100 groups from a workspace instead of failing.
- d7c2076: When a checkpoint fails on a store that never had one, `maple start` no longer says the previous one still stands.
- 4f3281e: `maple start` keeps accepting telemetry and answering queries while a checkpoint copies the store. Before, a checkpoint of a large store paused the server until the copy was done. Telemetry that arrives during a checkpoint is only in the next one, so a crash can lose one checkpoint interval plus the time two checkpoints take. `maple stop` now cancels a copy that is still running instead of letting it finish.
- 7ee7845: `maple start` sends less telemetry about itself: a request is no longer traced through event projections when none are active.
- d7c2076: Commands that `maple start` and `maple schema` suggest now carry your `--data-dir`, so pasting one acts on the store the message is about. With no store yet, `maple schema` says so.
- d7c2076: With `--key`, `maple send-test` and `maple run` send to the region of the workspace you are signed in to, or the one `MAPLE_REGION` names, instead of always the US.
- adc4289: `maple checkpoint` and `maple restore` no longer give up on a large store. The last check reopens the restored copy in a new process, and that process was stopped after 30 seconds however much data it had to load.
- a04c3a8: `maple start` stores large exports faster: an export of more than 200 KB of rows now goes into the database in pieces of up to 4 MB (one row larger than that still goes in by itself), so 1,000 spans are answered about four times sooner.
- 16b8cb7: Local ingest rules: redactions of a shared resource are kept when its spans, logs or metrics match different rules, and instrumentation scope and span link attributes are redacted as they are by Maple Cloud.
- f7106a6: In the local dashboard, "Clear filters" on traces, services and metrics now empties the search box as well as the search.
- f7106a6: When the local server is down, the local dashboard names the command that starts it, `maple start`.
- 3801f67: `maple checkpoint` and other maintenance commands no longer fail with "ownership is uncertain" when another one is just starting or finishing. They now report that it is active, or go ahead once it is done.
- 16b8cb7: `maple logout` revokes the key at the API that issued it even when `MAPLE_API_URL` points at another one. When the key cannot be revoked, it says so and exits with code 1 instead of reporting success.
- dbcb4b2: `maple metrics show <name>` finds a metric in a local store even when fifty newer metrics have longer names that contain it.
- fe80f27: `maple checkpoint` says when no server is running, and how to start one, instead of `local query failed (0)`.
- 4d5234b: In remote mode, `--env` now works together with `--offset` on `maple traces` and `maple logs`, and `maple log-patterns --env` clusters the full 10,000-log sample instead of the newest 100 logs.
- 4d5234b: In remote mode, `maple services` lists every service instead of the first 100, and `maple metrics --limit` above 100 returns that many metrics.
- fe80f27: `maple schema migrate` and `maple schema abandon` exit 1 when they stop to ask for `--yes`, as `reset` and `restore` do.
- dbcb4b2: When `maple services --service` or `--env` matches nothing, the message names the filter instead of saying the window has no services.
- 2e52d1a: `maple sourcemaps upload` skips a map that maps no sources, instead of failing the whole upload on it.
- 2e52d1a: `maple sourcemaps upload` waits and retries when the API's rate limit refuses a map, instead of failing the upload.
- fe80f27: Closing the terminal now shuts a foreground `maple start` down cleanly, so the next start no longer finds the store dirty.
- 65e7f12: The local UI follows the refreshed Maple design: steadier tables, clearer failure messages, and menus that close on Tab and Escape.
- Updated dependencies [80c8a7d]
- Updated dependencies [4a74d34]
- Updated dependencies [4d5234b]
- Updated dependencies [4a74d34]
- Updated dependencies [f7106a6]
- Updated dependencies [f7106a6]
- Updated dependencies [f3b3848]
- Updated dependencies [dbcb4b2]
- Updated dependencies [16b8cb7]
- Updated dependencies [4d5234b]
- Updated dependencies [96df052]
    - @maple-dev/effect-sdk@0.20.0

## 0.7.1

### Patch Changes

- Updated dependencies [7bb9d8a]
    - @maple-dev/effect-sdk@0.19.1

## 0.7.0

### Minor Changes

- e98d76f: Three read commands, each working in local and remote mode with JSON output by default and `--format table` for a terminal.

    - `maple span <trace-id> <span-id>` inspects one span: its name, kind, status and duration, the platform it ran on, and its complete span and resource attributes. `--timestamp` gives a time near the span so the read skips locating the trace. In remote mode an AI agent span also carries its decoded messages and tool calls.
    - `maple tables [table...]` is the catalog behind `maple query`: every table with its time column, or the columns, sorting key and notes of up to five named tables.
    - `maple freshness` reports the newest received timestamp per signal (traces, logs, metrics), its lag behind the end of the window and the last hour with data.

### Patch Changes

- Updated dependencies [4f5589f]
- Updated dependencies [a51d6ec]
- Updated dependencies [2326ab7]
- Updated dependencies [282f7ba]
- Updated dependencies [7c967c4]
- Updated dependencies [bab6a63]
- Updated dependencies [1b02280]
- Updated dependencies [55821ce]
- Updated dependencies [c5f0085]
    - @maple-dev/effect-sdk@0.19.0

## 0.6.4

### Patch Changes

- Updated dependencies [6d3cab7]
- Updated dependencies [de6ecda]
- Updated dependencies [4d8088d]
    - @maple-dev/effect-sdk@0.18.0

## 0.6.3

### Patch Changes

- Updated dependencies [6794ee4]
- Updated dependencies [0f0d253]
    - @maple-dev/effect-sdk@0.17.2

## 0.6.2

### Patch Changes

- Updated dependencies [edb4a4c]
- Updated dependencies [c50dd39]
- Updated dependencies [c50dd39]
    - @maple-dev/effect-sdk@0.17.1

## 0.6.1

### Patch Changes

- Updated dependencies [01a97f2]
    - @maple-dev/effect-sdk@0.17.0

## 0.6.0

### Minor Changes

- 6cfae23: New `maple sourcemaps inject <dir>` and `maple sourcemaps upload <dir>`. `inject` gives every built JS file that has a source map a debug id (derived from the file and its map, so re-running changes nothing), registers it on the file's first line so errors thrown while the file loads still carry it, and writes it into the map; `--dry-run` reports without writing. Maps outside the build directory are never touched. `upload` sends each map to the logged-in workspace, once per JS file that uses it, matched by debug id or by `--service`, `--release` (defaults to the build directory's git commit) and the file path, with `--url-prefix` for the path the files are served under. Maps over 10 MiB (the largest Maple can symbolicate with) and index maps (`sections`) are skipped with a warning, and a run that uploads nothing fails.

## 0.5.0

### Minor Changes

- 21b116c: Your coding agent can now set Maple up for you. Copy the agent prompt on the dashboard's connect step: it carries a single-use handoff code that signs the CLI in once (`MAPLE_API_URL=<api> MAPLE_HANDOFF=<code> maple auth login`, or the same variables on the install script). `maple onboarding report <stage> <status>` shows the agent's progress on the connect step, `maple onboarding keys` prints the ingest endpoint and public key, and `maple onboarding verify --service <name> --env <environment>` waits for a trace from that service and environment.

### Patch Changes

- 6cb8beb: Refusals that are yours to fix no longer count as CLI failures in telemetry: `maple checkpoint` while another checkpoint or restore holds the store, a `maple start` flag or environment variable it cannot use, and a login that was denied, expired, used a spent handoff code or a token the API refused. `maple get|post|...` still records a 4xx answer, but its request span no longer closes as an error. Messages and exit codes are unchanged.
- bea666e: `maple start` under a supervisor (Docker, systemd, launchd) no longer reports the same refusal on every restart. A flag or environment variable it cannot use (a short `MAPLE_LOCAL_ACCESS_TOKEN`, a bad `--host`) now exits 78 like a dirty or stale store, so a supervisor that honours it stops retrying. A refusal is reported once a day while it repeats, even when the restarts are far apart; the backoff still applies only to tight loops.
- Updated dependencies [a49f40c]
- Updated dependencies [0aec646]
- Updated dependencies [7601363]
    - @maple-dev/effect-sdk@0.16.0

## 0.4.0

### Minor Changes

- f794daa: `maple promql '<query>'` runs PromQL over your metrics from the terminal, against the local store or a hosted workspace. `--since` / `--start` / `--end` pick the window, `--step` the resolution and `--instant` evaluates once at its end. `--format table` prints each series with its last value, min, average, max and a sparkline; a syntax error points at its position. `maple promql metrics [filter]` lists the Prometheus metric names a query can select.
- 151ff30: Add `maple get`, `maple post`, `maple put`, `maple patch` and `maple api <method>` to call any Maple API endpoint as the logged-in user. `-d key=value` (or `key:=<json>`, with `a[b]` nesting) builds the query string or JSON body, `-H` adds headers, `--input` sends a raw JSON body, and `-i` prints the response status and headers.

### Patch Changes

- Updated dependencies [817980c]
- Updated dependencies [e604502]
- Updated dependencies [b7842dd]
- Updated dependencies [dcb4277]
    - @maple-dev/effect-sdk@0.15.0

## 0.3.6

### Patch Changes

- Updated dependencies [c022d7f]
- Updated dependencies [613df48]
- Updated dependencies [58c2b10]
- Updated dependencies [04fd697]
    - @maple-dev/effect-sdk@0.14.1

## 0.3.5

### Patch Changes

- Updated dependencies [82843de]
- Updated dependencies [83e69e9]
- Updated dependencies [a9720c2]
- Updated dependencies [a8506ba]
    - @maple-dev/effect-sdk@0.14.0

## 0.3.4

### Patch Changes

- 0bfd6bd: Maple Local now closes its store when the host process exits before scope teardown (another handler calling `process.exit()`, or a write to a closed stdout), so the next start no longer fails with a dirty-store error. A session sharing another session's server that finds a dirty store during takeover now logs the refusal and recovery steps once instead of retrying forever.

## 0.3.3

### Patch Changes

- 08119e1: The local server now allows the `traceparent`, `tracestate`, `baggage` and `b3` request headers from the local dashboard, so an instrumented dashboard's queries and status probes no longer fail CORS preflight.

## 0.3.2

### Patch Changes

- c9fef22: `maple start` no longer refuses with "already running" in a container image without `ps` when a stale PID file names an unrelated live process (such as the container's init). `maple schema` commands run as PID 1 no longer mistake a dead server's PID file for a live server.
- Updated dependencies [1c7c733]
    - @maple-dev/effect-sdk@0.13.1

## 0.3.1

### Patch Changes

- ee8d5de: Maple Local inserts OTLP exports that arrive together in one statement per table, instead of one statement each. Five traces exports sent at once now each answer in about the time one takes alone, where before each waited for the inserts ahead of it. An export still answers only after its rows are committed, and a query reads every row queued before it.
- Updated dependencies [534647e]
- Updated dependencies [ef33c0d]
- Updated dependencies [41da0c2]
- Updated dependencies [13abd6c]
    - @maple-dev/effect-sdk@0.13.0

## 0.3.0

### Minor Changes

- 1da4ff9: Load explicitly configured external projector modules in Maple Local with a versioned registration contract and repeatable `--projector-module` paths, including background starts.

### Patch Changes

- Updated dependencies [bf01691]
- Updated dependencies [1da4ff9]
    - @maple-dev/effect-sdk@0.12.1
    - @maple/eventing-core@0.1.0

## 0.2.0

### Minor Changes

- 830b398: `maple start --in-memory` runs Maple Local with a throwaway store that lasts one run, for CI jobs, tests and quick sessions. It never touches `~/.maple/data`. On Linux the store lives on `/dev/shm` when at least 1 GiB is free there, otherwise in the OS temp dir, and it is deleted when the server stops. The flag can't be combined with `--background`, `--data-dir`, `--reset`, `--checkpoint-interval`, `--on-dirty-store` or `--minimum-raw-telemetry-retention-days`. Stop it with Ctrl-C. The container image accepts `start --in-memory` too; run it with `--shm-size=1g` or more to keep the store in RAM.

## 0.1.0

### Minor Changes

- b17c821: `maple start` can require credentials when it is reachable beyond loopback. Set `MAPLE_LOCAL_INGEST_KEY` to require a key on OTLP ingest (`Authorization: Bearer` or `x-maple-ingest-key`), and `MAPLE_LOCAL_ACCESS_TOKEN` to require sign-in for the dashboard and query API. The bundled dashboard shows a sign-in page, scripts send the token as a Bearer token, and CLI commands send it when the variable is set. Without them, a non-loopback start still runs and the banner warns that it is open.
- 807c8c1: Maple Local ships as a container image, `ghcr.io/mapletechlabs/maple`, for running it on a server or a container platform. It requires `MAPLE_LOCAL_INGEST_KEY` and `MAPLE_LOCAL_ACCESS_TOKEN`, keeps everything on a `/data` volume, runs unprivileged, listens on `$PORT` when the platform sets one, and recovers from an unclean stop on its own. See the Self-hosting docs.

## 0.0.30

### Patch Changes

- Updated dependencies [af2b366]
- Updated dependencies [75a59ca]
- Updated dependencies [f34141f]
- Updated dependencies [c463f5c]
- Updated dependencies [7216bb9]
    - @maple-dev/effect-sdk@0.12.0

## 0.0.29

### Patch Changes

- Updated dependencies [832b7db]
    - @maple-dev/effect-sdk@0.11.0

## 0.0.28

### Patch Changes

- Updated dependencies [737e082]
    - @maple-dev/effect-sdk@0.10.2

## 0.0.27

### Patch Changes

- b2e0da6: `maple service-map` now lists the databases services call (from `db.system.name` and `db.namespace`), and with `-s <service>` that service's external HTTP, messaging and RPC calls, so dependencies that run no OpenTelemetry SDK show up in the terminal too. The JSON output is now an object: `edges`, `databases`, and `external` when `-s` is set. `-s` now keeps only the edges touching that service, inbound and outbound, filtered in the query rather than from the top 200 edges, and an unknown service name lists the known ones. Remote mode prints service edges only, and its `-s` keeps outbound edges.
- Updated dependencies [ed8a412]
    - @maple-dev/effect-sdk@0.10.1

## 0.0.26

### Patch Changes

- 9381435: `maple start` no longer spins when a supervisor restarts it after a failure that retrying cannot fix. It exits with status 78 (tell systemd `RestartPreventExitStatus=78`), waits before exiting when the same failure repeats, and reports it to telemetry at most once an hour. A libchdb the system refuses to load now says so and names the reinstall command.

## 0.0.25

### Patch Changes

- c99708f: Releases are now signed. `maple update` verifies each release's Ed25519 signature before it trusts the checksum, and the installer does the same (on macOS it needs `brew install openssl@3`).

    To install a release from before signing, pass `--insecure-skip-signature` to `maple update` or set `MAPLE_SKIP_SIGNATURE=1` for the installer.

- 3901dab: `maple update` now shows each step as it runs (manifest check, download, checksum, unpack, install) with a spinner, and the download gets a live progress bar with size and speed. Piped or CI output prints only the finished steps.
- 0d53337: The local dashboard looks like Maple again. It bundles the Geist fonts, uses the shared design tokens (amber in light mode, colored JSON highlighting), and no longer flashes dark on a light-mode OS. Service colors now show in the traces list, logs, metrics, span and session panels and every service filter, and severity colors show in the logs filter. Logs strip ANSI color codes, show `+N lines` for multi-line bodies, and only rail errors and warnings. New 5m, 15m, 30m and 12h time ranges. Fixes: the service map panel now matches its node when a service reports several environments, abandoned browser sessions no longer show as active forever, "Throughput by operation" is a per-second rate, and a failed metric preview says so.
- f73ef32: The local service page opens with the same four charts as Maple Cloud: latency (p50/p95/p99), throughput, Apdex and error rate. Error rates on the page are colored from 1% up, not only above 5%, and the per-operation error rate is toned.
- c5f67c5: The local trace page has a real header: the root span as the title, then total duration, span and service counts, status, HTTP code, environment, a copyable trace ID and the per-service time share. The span panel shows where the span sits in the trace, Escape closes it, and loading shows the page's shape instead of a spinner. The traces list gains a Status column. Fixes HTTP status codes going missing for apps on the current HTTP semantic conventions (`http.response.status_code`).

## 0.0.24

### Patch Changes

- e248fee: Add `maple changelog` to read what changed in a release (`--since <version>` for every release after one). After an upgrade, the first interactive run names the new version and points at it, and `maple update` prints the command to run.
- 9dfb924: Query output names its timezone: JSON timestamps are ISO-8601 UTC (`2026-10-13T16:09:29.577Z`) and table times end in `Z`. In local mode, `maple traces`, `maple slow-traces`, `maple trace` and `maple logs` include links into the local UI. `maple logs --attributes` returns every log attribute, e.g. `requestId`.
