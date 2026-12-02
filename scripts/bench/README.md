# Effect UI migration benchmark

Before/after performance of the dashboard (`apps/web`) across the Foldkit to Effect UI migration,
and of the landing (`apps/landing`). Both sides are production builds (`vite build`, `astro build`)
of two git refs, each in its own worktree, served by one static server and driven in headless
Chromium (playwright-core) with no backend: every API read is answered in the browser.

## Run it

```bash
# 1. Check out and build both refs (once per pair of refs; ~10 min).
bun scripts/bench/prepare.ts --before origin/main --after eui/phase4 --landing

# 2. Every scenario, 5 runs each, CPU 1x and 4x.
bun scripts/bench/run.ts

# Flags
bun scripts/bench/run.ts --scenario render,navigation,dashboards,load   # any subset
bun scripts/bench/run.ts --runs 9 --throttle 1,4,6                     # runs per case and side, CPU throttle rates
bun scripts/bench/run.ts --smoke                                       # 1 run, prints every sample (proves it runs)
bun scripts/bench/run.ts --verbose                                     # prints samples and unanswered API calls
bun scripts/bench/run.ts --dir /path/to/worktrees --out /path/to/results
```

`prepare.ts` creates `<dir>/wt-before` and `<dir>/wt-after` (default `$TMPDIR/maple-ui-bench`,
override with `--dir` or `MAPLE_BENCH_DIR`), runs `bun install --frozen-lockfile`, builds
`packages/effect-sdk` and `packages/browser`, then the web app with one fixed env (self-hosted auth,
the API and Electric on fake origins the harness answers, no telemetry key, no replay, no lab), and
the landing with `--landing`. Re-running it on an existing worktree checks out the ref again and
rebuilds; `--skip-install` skips the install, `--only before|after` builds one side.

`run.ts` writes `<out>/<timestamp>.json` (every sample, plus median, p95, min, max per metric) and
`<out>/<timestamp>.md` (before, after, delta % on the medians, p95s). `--out` defaults to
`scripts/bench/results/` (gitignored). Runs alternate which side goes first.

Measure on a quiet machine: no builds, tests or other browsers running, on power, the same
Chromium for both sides (the newest `chromium_headless_shell-*` under `~/Library/Caches/ms-playwright`,
or `PLAYWRIGHT_CHROMIUM_PATH`). The summary prints the load average at start.

`discover.ts --side before|after <routes...>` prints the API calls a route makes and which ones the
stub leaves unanswered (404), for adding fixtures; `--shot <dir>` saves a screenshot per route.

## Scenarios

| Scenario     | What it does                                                                                                                                                                                                                                                                                                                        | Main metrics                                                                                                                                  |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `render`     | Cold load of heavy pages (logs 2,000 rows, traces 1,000, a 5,000-span trace waterfall, service map of 150 services / 400 edges, services list of 150 with sparklines, overview charts, metrics catalog of 1,000); then Reload in place (re-render with an equal answer); then a 30-step wheel scroll (or a 40-step pan on the map). | time to content, time to settled, long tasks, total blocking time, CDP script / layout / style time, heap after GC, dropped frames, p95 frame |
| `navigation` | Cold load of `/services`, then client link clicks through 10 more routes (logs, traces, a trace, metrics, service map, errors, dashboards list, a dashboard, overview, a service), then Back x3 and Forward x2.                                                                                                                     | click to content, click to settled, main thread, `fullLoad` (1 when the click loaded a new document instead of routing)                       |
| `dashboards` | Boards of 20, 50 and 200 query tiles (stats, charts by service, trace tables), and a 20-tile board whose charts carry 10k points x 10 series and whose tables 500 rows. Per board: load, scroll through to the last tile, Reload, then in edit mode a 60-step tile drag and a 40-step resize.                                       | first tile, on-screen tiles painted, all tiles painted, heap, blocking time, frames during scroll / drag / resize                             |
| `load`       | Cold first load (fresh context, empty cache) of `/`, `/services`, `/logs`, `/traces`, a dashboard, and the landing's `/`, `/pricing/`, `/features/`; plus the entry's static size from `dist/index.html`.                                                                                                                           | JS KB over the wire (gzip) and decoded, JS requests, FCP, LCP, time to content, TTI                                                           |

Definitions:

- **Content**: a route's selector matches enough elements (and, for client navigation, the URL and
  page heading match), polled every frame. **Settled**: the last DOM mutation before 300 ms of quiet,
  so a page that draws in several passes is timed to its final commit.
- **Long tasks / total blocking time**: `longtask` entries over the step (blocking = the part of each
  over 50 ms). **scriptMs / layoutMs / styleMs**: CDP `Performance.getMetrics` deltas over the step.
- **Frames**: rAF intervals during a gesture; dropped = frames missed against 60 Hz.
- **TTI**: end of the last long task before a 5 s window with none, never before FCP or the content (the Lighthouse
  rule without its network condition).
- Step times are compared in epoch ms (`performance.timeOrigin + now`), so a click that loads a new
  document is still timed end to end; such steps are flagged `fullLoad: 1`, and their main-thread
  numbers cover the new document only.

## Parity of input

- Both builds come from `prepare.ts` with the same env, and both are served by `lib/server.ts` (same
  gzip, same cache headers). Not `vite preview`: its version differs between the refs.
- Every API call goes to `http://bench-api.maple.test` and every Electric shape to
  `http://bench-sync.maple.test`, both answered with `context.route` by `lib/stub.ts` from
  `lib/fixtures.ts`: a seeded generator keyed on the request, so both builds receive byte-identical
  answers for the same request. Rows are in the wire shapes the web data layer reads
  (`packages/query-engine/src/route-rows.ts`, `packages/web-data/src/warehouse/*`).
- Dashboards are `lib/boards.ts` documents (decoded against `DashboardDocument` when generated), sent
  on the stubbed `dashboards` shape. The first live poll per shape answers "up to date"; later polls
  answer 429 with Retry-After, so no request is held open (a held, intercepted request keeps an
  HTTP/1.1 connection slot even after its document unloads, which stalled the next document).
- A tile drop saves the layout (`PATCH /v2/dashboards/:id`, echoed by the stub), and the page then
  waits for the save's Electric txid, which the stub never sends, so both builds turn editing off
  after the drag. The board is opened again with `?mode=edit` before the resize.
- The app's own telemetry (`/ingest/*`: traces, logs, replay meta) still runs in both builds with an
  empty ingest key; the stub accepts and drops it. Its cost is in both sides' numbers.
- Calls with no fixture (secondary panels: alert status, saved views, deploy markers, replays) get a
  404 on both sides; `--verbose` lists them per case.
- Client navigation clicks a link the harness pins over the page (a real pointer click), so neither
  build's sidebar layout decides what is clicked. Buttons (Reload, Edit) are found by their text.
- The session is self-hosted mode with a token in `sessionStorage`; the stub accepts it.

## Files

- `prepare.ts`: worktrees and builds. `run.ts`: the runner. `discover.ts`: route and fixture survey.
- `lib/browser.ts` (launch, cold context, CPU throttle), `lib/probe.js` (in-page recorder),
  `lib/measure.ts` (steps), `lib/stub.ts` + `lib/fixtures.ts` + `lib/boards.ts` (input),
  `lib/server.ts`, `lib/report.ts`, `lib/scenario.ts`.
- `scenarios/{render,navigation,dashboards,load}.ts`.
