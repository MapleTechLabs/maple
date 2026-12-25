# CI performance

The baseline is [CI run 35671651855](https://github.com/MapleTechLabs/maple/actions/runs/35671651855):
10m16s end to end, including runner queueing. The package-test job took 484s,
with 439s in its test step. Backend alone took 330.55s across 148 files;
UI took 94.87s across 73 files. Fixed API/web sharding missed the backend
when services moved out of API, leaving the longest suite unsharded.

`scripts/ci/plan-tests.ts` discovers workspace test scripts from the root
workspace patterns and tracked manifests. It sizes Vitest shards against a 140s
estimated test budget and packs small suites into lanes with the same budget.
Per-file rates for the large suites are measured from CI run 35725366619
(api 2.3s, web 0.55s, …; backend was re-measured at 2.0s on run 42756486011 and 2.6s on run 43639788554, and on cold run 48774281317 backend at 3.2s and api at 4.1s); small suites that take over 10s cold carry their own measured rate (run 48777019599) and unknown suites get 0.2s/file,
plus a per-suite startup cost. The planner
counts tracked test/spec files other than the API and backend warehouse suites
that require `CLICKHOUSE_E2E=1` or `TINYBIRD_LOCAL_E2E=1`. Their Vitest configs
avoid importing these fully disabled files until the corresponding flag is set.
Files containing both regular and opt-in tests stay in the normal run. Each lane
runs the original package scripts through Turbo. Vitest owns discovery and shard
assignment.

**Only affected suites get a lane.** The planner reads the changed files from
the `changes` job and keeps the workspaces that own them, the workspaces whose
`<pkg>#test` task lists a `$TURBO_ROOT$/` input that matched, and every
transitive dependent. A test/spec entry point alone reaches only its owner and
declared readers. Shared helpers and other source files still reach dependents,
even when the same diff edits tests. A changed file outside every workspace
(other than `docs/` and root markdown), or any `base` path (lockfile, CI config,
root tsconfig), plans every suite. Before this, six of ten lanes on a typical PR were 100% Turbo
cache hits (1-4s of work, run 38901779054) that still paid setup and a queue slot.

The AI suite took 234s across 124 files on [run 50492083283](https://github.com/MapleTechLabs/maple/actions/runs/50492083283),
leaving too little room for startup and other suites under the 240s limit.
At 1.9s per file the planner splits it across two shards.

A full plan produces 22 lanes, including eleven backend shards, three API shards,
two web shards, two AI shards and four small lanes. A synthetic fivefold increase in files stays under GitHub's
256-job limit. The planner tests run in change detection and cover workspace
ownership, contiguous shard
coverage, bounded estimates, new workspaces, the matrix limit and the
affected-set rules. Run locally with:

```sh
bun test scripts/ci/plan-tests.test.ts
CHANGED_FILES='["packages/ui/src/index.ts"]' bun scripts/ci/plan-tests.ts
```

Each runner executes one Turbo task at a time and 4 Vitest workers on the 4-vCPU / 16 GiB
`ubuntu-latest` runners, keeping runner usage inside the org's 20-job concurrency cap while
staying well below 16 GiB RSS. Browser suites pack together first so Chromium is only
restored on lanes that need it. Bun-native suites pack into the same lanes, listed in
`bun-filters`, and run in a second Turbo invocation without the Vitest flags `bun test`
rejects.

`scripts/ci/plan-tests.ts --with-targets` also computes reachability for `cli`
(`@maple/cli`, `@maple/local-ui`) and `workers` (`@maple/api`, `@maple/ai`) from the
workspace dependency graph so backend/db/web edits skip `local-checkpoint-native`, and
UI/browser/local-server edits skip `workers-e2e`. `local-checkpoint-native` has one leg each for
the native probes, the chDB-backed CLI test files and the PromQL compliance suite
(`PROMQL_SHARD=1/6..6/6`, `otel`, and `promql-source`). The two test legs run 4-wide across the
4-vCPU runner, and the PromQL leg exists only when PromQL, query-engine, or local-warehouse paths change. In `clickhouse-schema-e2e`,
`clickhouse-cli apply` runs once into a template database (`CLICKHOUSE_E2E_TEMPLATE_DB`),
and each suite clones that migrated schema into its own isolated database in ~1s.

The lane step writes its elapsed time to the job summary and fails above 240s,
cold dependency builds included, with a five-minute hard timeout. That catches
slower tests inside existing files, which file-count sizing cannot predict. Fix
a budget failure from the Vitest file timings (real waits, repeated setup, an
oversized file) or update the per-file estimate; do not raise the budget.

The file-count projection is a capacity model. The measured fivefold suite run
below validates the test setup separately. More shards
consume more runner setup time and require available organization concurrency;
[GitHub schedules matrix jobs according to runner availability](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idstrategymatrix).
No change to a matrix can guarantee constant end-to-end latency with fixed runner
capacity. Compare the first cold and warm runs after merging against the linked
baseline, recording queue delay, longest test lane, total runner minutes, and
cache hits. If queueing dominates, adjust
runner capacity or reduce repeated setup before adding further shards.

## Measured Vitest and fixture improvements

The indexed PGlite fixture replaces per-test tar extraction with a precomputed
filesystem tree. A CPU profile of `AlertsService.test.ts` showed repeated
`analyzePath`, `lookupPath`, and path normalization among the main costs.
The fixture has 1,375 files but only 27 directories: the previous loader checked
each file's ancestors again on every database boot. `FixtureMemoryFS` creates
those directories once and copies the fixture bytes into a new MEMFS instance.
By default each test database is a fresh instance with its own transactions,
rows, DDL and session settings. Vitest still isolates test modules.

Sequential suites that only change rows can call `useFreshTestDb()` once at file
scope. Its factory reuses the first database after truncating all application
tables, resetting identities and clearing the edge cache between tests. A second
harness in the same test gets its own database. Use `createTestDb` for concurrent
tests, DDL, session settings, or tests that deliberately close the database.

Global setup caches the fixture by PGlite package metadata, V8 version, migration
names/content, and fixture format. It provides the selected path to workers, so
they do not import the migrator and hash the SQL again. Atomic writes prevent
partially written fixtures; unique staging names also cover concurrent projects.
The isolation tests verify that one database's DDL and session settings do not
leak into another, and that a cache hit does not rewrite the fixture.

UI defaults to Node, with explicit `@vitest-environment jsdom` directives on the
DOM suites. Pure calculations no longer initialize a browser environment. (Superseded:
DOM suites now run in Chromium, see [Native browser tests](#native-browser-tests).)

The measurements below use the same worker count before and after. They exclude
installation/build time and GitHub queueing, and are single paired runs rather
than statistical confidence intervals. [Recorded results](benchmarks/ci-2026-09-22.json)
include versions, counts, CPU time, memory, and an outcome fingerprint.

| Workload                                              |   Before |   After | Reduction |
| ----------------------------------------------------- | -------: | ------: | --------: |
| Full backend, Linux, 2 CPUs / 2 workers               |  214.61s | 153.83s |     28.3% |
| Full UI, same Linux container                         |   23.38s |  16.80s |     28.1% |
| 5× backend, macOS, 2 workers                          |  433.26s | 323.99s |     25.2% |
| Fresh database boot, Linux, mean of 29 warmed samples | 117.70ms | 63.47ms |     46.1% |

Linux used `node:24.18.0-bookworm-slim` on arm64, capped at two CPUs and 6 GiB,
with Bun 1.4.0 and Vitest 4.1.10. Original test outcomes were preserved: backend
passed 1,808 original tests plus two new fixture tests, and UI passed all 674.
API (441) and AI (679) also passed against the new shared fixture.

The fivefold run executed five independent Vitest projects over the entire
backend suite: **9,050 passed, 890 existing integration/environment skips**, in
both runs. Every test identity and pass/skip outcome matched. Both runs used the
same snapshot cache and Node compile-cache setting; the only restore change was
tar versus indexed MEMFS. Node compile caching is not enabled in the shipped
configuration: it did not improve the separate Linux full-suite experiment.
Reported peak child RSS remained about 2 GiB for backend; this is not aggregate
container RSS, and no memory reduction is claimed.

The repeat-run harness behind these numbers (`scripts/ci/benchmark-vitest.py`)
was removed in October 2026; it is in git history.

Workflow lint, planner tests, source lint, and formatting passed. The backend
`typecheck:test` command has 218 existing diagnostics; the diagnostic set was
unchanged and none are in the modified fixture files. These suite measurements
do not claim a post-merge GitHub end-to-end time: compare that against the linked
CI run once the workflow executes on GitHub.

## Vitest 5 upgrade

The workspace catalog now uses Vitest 5.0.1, including `lib/unitflow`, which
previously declared its own version. Node 24.18.0 and Vite 8.2.2 already meet
the new requirements. The Effect adapter now uses Vitest's public `TestRunner`
API; the remaining patch defers that lookup for Bun's Vitest shim and preserves
the existing abort-signal guard. Vitest 5's default mock cleanup is retained.

Execution evals now install the shared PGlite global setup too. Collection was
validated with a placeholder credential and an unmatched test-name filter:
all 44 cases collected without running model calls. Browser tests still used
jsdom at this point; the move to Browser Mode is described below.

The optimization comparisons above were measured on Vitest 4.1.10. They are
not measurements of the version upgrade itself.

All 38 JavaScript workspace test commands passed on the upgrade: 11,216 Vitest
tests and 596 Bun-native tests. Existing environment-gated skips were retained.
The backend test typecheck has the identical 218 diagnostics as before the
upgrade. [Upgrade validation results](benchmarks/vitest-5-2026-09-22.json)
record each suite and its report hash.

The upgraded runner also passed the fivefold backend workload: 9,050 passed,
890 existing skips, zero failures, in 281.60 seconds with two workers on macOS.
This run did not enable Node compile caching; the earlier Vitest 4 fivefold run
did, so the elapsed times are not a controlled comparison of Vitest versions.

## Native browser tests

DOM tests now run in headless Chromium through `@vitest/browser-playwright`.
The five affected workspaces are web, local-ui, UI, browser, and browser-session.
Use `*.browser.test.ts` / `*.browser.test.tsx` for DOM tests; ordinary
`*.test.ts` files remain in Node. Each workspace's original `test` command runs
both projects, and native Vitest sharding distributes their files together.
There are no remaining jsdom dependencies or environment directives.

After installing dependencies, install Chromium once:

```sh
bun run --cwd packages/ui playwright install chromium
bun run --cwd packages/ui test
bun run --cwd apps/web test
```

The CI planner detects the browser provider dependency and installs/caches the
pinned Chromium only on lanes containing a browser workspace. The existing
240-second lane budget remains in force. The Ubuntu runner's system libraries
already support Chromium, as in the existing browser performance job.

Tests retain their behavioral assertions. ESM mocks expose complete exports;
Clerk fixtures update a hoisted state instead of relying on module reloading.
The filesystem docs-link check runs in Node. Sign-in tests cancel native
navigation through the Navigation API, and mocked router links prevent their
default navigation, keeping the test iframe alive. The shared jsdom API shims
have been deleted.

SVG geometry tests explicitly exercise the canvas-unavailable fallback, with
fixed measurements and controlled observer delivery. A separate test loads the
real stylesheet and verifies painted canvas pixels and resizing through the
native ResizeObserver. The session-capture benchmarks also run in Chromium.

Sequential measurements on the same macOS machine, Vitest 5.0.1 and two workers:

| Suite | jsdom median | Chromium median | Reduction |
| ----- | -----------: | --------------: | --------: |
| UI    |       12.46s |           6.49s |     47.9% |
| Web   |       60.49s |          37.70s |     37.7% |

Each median uses three successful runs. All original tests passed; UI adds one
native-rendering test. Five copies of the entire mixed Node/browser UI suite
passed 3,375 tests in 34.88s, still with two workers. The (since removed) benchmark
runner replicated both projects, with unique browser instance names.
[Measurements and validation](benchmarks/browser-mode-2026-09-22.json) record
individual timings, report hashes, counts and versions. Install/build/download
time is excluded; these numbers do not claim GitHub end-to-end latency.

## Type-aware lint memory

`bun run lint` runs its oxlint passes in a row (`lint:core`, then `lint:ui` for
apps/web, apps/local-ui and packages/views). One pass over everything peaked at about 16 GB
locally, and on the 16 GB runner the effect-lint job was killed with SIGTERM after about three
minutes. Split, the largest pass (apps/web) peaks at about 13.5 GB.
