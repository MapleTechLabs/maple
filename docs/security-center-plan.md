# Security Center: plan

Status, 2026-10-23: phases 0 to 2 are in a PR stack (`feat/security-audit-*`), internal-only.

- `packages/security-audit`: the vendored skill, its validators as the runtime contract, prompts
  assembled from its blocks, and the engine (the skill's parent as code).
- `apps/ai`: agents, read-only source tools, `bun run --cwd apps/ai security:local <repo-dir>`
  (phase 0), and `SecurityAuditWorkflow` (one durable step per agent).
- `packages/backend-security` + `packages/db`: the org-scoped store and its tables.
- No target code executes yet: execution-bound leads stay `needs_validation` until sandbox v2.

First measured run (quick, scoped to `apps/sandbox/src`, budget 10): 8 invocations, about 3.7M
input tokens, no findings, six real hardening notes; the upstream validators pass on its output.

Phase 0 eval, 2026-10-24: 57% of 21 known bugs raised as `needs_validation` across Maple and five
public repos, about $13 per scoped run (see "Phase 0 results").

Anthropic models stream a tool call with no arguments without its parameter end, which the agent
engine rejects, so every audit tool takes a required argument.

The Security Center is the place in Maple that keeps an organization secure across everything
Maple can see: source code, telemetry, and connected infrastructure. This document plans its
first module, the **deep code scan**: a scheduled, whole-repository vulnerability audit that
finds real, independently verified bugs, not lint.

## Baseline: Cloudflare's `security-audit` skill

The methodology is [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill)
(MIT, pinned at `c1c8a8c1471069fb0e188eeaff69b8e8db6564a8`), run in its **`deep` profile**. It is
the skill that seeded Cloudflare's own vulnerability discovery harness
([Build your own vulnerability harness](https://blog.cloudflare.com/build-your-own-vulnerability-harness)).
We adopt it as written and build the platform it assumes, rather than inventing our own method.

The six phases, as the skill defines them:

1. **Reconnaissance.** Four parallel research agents (product and stack; principals and controls;
   entry surfaces and sinks; local execution and deployment visibility), plus focused agents per
   distinct subsystem. The parent writes `architecture.md` (about 1,000 words max) and a
   deterministic `coverage-ledger.json`: one unit per material surface x boundary x subsystem x
   attack class (x lifecycle mode in `deep`), with stable `coverage_id`s derived from canonical
   source references.
2. **Coverage-led hunting waves.** One isolated hunter per unit (or a few related units). Each
   hunter prompt carries `architecture.md`, its units, and the selected attack-class blocks
   **copied verbatim** from `ATTACK-CLASSES.md` and the domain companions. Hunters return one JSON
   object: per-unit disposition (`covered` | `candidate` | `blocked`), the checks they ran,
   candidates, hardening notes, and `uncovered` surfaces. After each wave a fresh **coverage
   critic** proposes missing units and reassignments. In `deep`, waves repeat until a post-wave
   critic and a separate final-clean critic both return no work.
3. **Candidate validation.** Every unique fingerprint goes to a fresh verifier that did not hunt
   it, is told to refute it, re-reads every cited line, and reproduces the result itself.
   Verdict: `confirmed`, `needs_validation` (an exact blocker, no severity) or `rejected`.
4. **Structured output.** `findings.json` against `report-schema.json`, checked by
   `validate-findings.cjs` and `validate-coverage-ledger.cjs`.
5. **Independent record verification.** Another fresh verifier per final record. A material
   replacement (stronger verdict, changed root cause, trace, impact or severity) needs yet another
   fresh verifier before it applies.
6. **Report.** Derived from the verified records and the ledger only.

The rules that make it deep, all kept:

- A finding needs a lower-trust principal, a crossed boundary, an affected resource and an
  observed result. Defense-in-depth gaps and checklist deviations are hardening notes.
- The agent that checks a finding never found it. Severity only on `confirmed`, never above the
  demonstrated impact.
- Coverage is the ledger, not prose. A unit closes only with reviewed paths and checks.
- Runs are additive: the next run reads prior ledgers and findings, carries unchanged confirmed
  records (re-verified), re-opens changed source, and turns prior gaps into current work.
  Cloudflare measured that one run finds about half of what repeated runs find. **The scheduled
  cycle is how we get the other half.**

### What Cloudflare learned scaling it (from the post)

Built into this plan, not rediscovered:

- Use a different model for validation than for discovery. Keep the harness model-agnostic.
- Persistence before parallelism: every stage result goes to the database as it arrives.
- Keep live context under about 25% of the window; the ledger is the external memory.
- Require a proof-of-concept test that runs against the **untouched** code. Hunters edited source
  to make exploits work and wrote tautological tests until this was enforced.
- Classify model responses explicitly: a transient API error can arrive as text in a `200 OK`.
- Static analyzers bolted on as tools went unused ("invoked zero times in a month"). We do not
  build them first.
- Flag shallow runs (zero findings, thin checks) and requeue them.
- Dedup is deterministic indexing first (files, functions, boundaries, rare tokens), an agent only
  over the short candidate list. Stable cross-run keys reopen records instead of duplicating.
- Their numbers for calibration: a ~30k LOC repo gave ~100 raw, 80 distinct, ~10
  critical/high/exploitable findings in about 3 hours; the worst fleet run took just over 14
  hours; validation rejection fell from 40% to 11% as hunters improved.

## Scale: Maple is 28x their benchmark

Maple is about 840k lines of non-test source. One `deep` run over all of it is likely thousands
of agent invocations and well over a day. So the cycle is a **rolling deep audit**:

- **Baseline run** (once, then on demand): `deep` over the whole repo. Establishes the full ledger.
- **Rolling slices** (on the cycle, e.g. nightly): a `deep` _scoped run_ over the next slice of
  subsystems by priority. The skill records everything else `out_of_scope`, never `covered`, so
  every slice adds evidence to one growing ledger and a full rotation equals another full pass.
- **Change revalidation** (on push to the default branch, or daily): the skill's prior-run rules
  applied to the diff. Changed source behind a confirmed record or a covered unit becomes a
  `prior_*_changed_source` unit, and new entry surfaces get units. This is how findings close and
  regressions reopen.

Slice priority uses the skill's own ranking: lowest-trust surfaces first, most valuable boundaries
(credentials, cross-tenant data, code execution, release authority), then prior gaps and changed
source.

## What already exists

| Piece              | Where                                              | Role in the scan                                                            |
| ------------------ | -------------------------------------------------- | --------------------------------------------------------------------------- |
| Repository sandbox | `apps/sandbox`, `@maple/backend/sandbox/contract`  | Checkout at a sha, mirror + R2 seed, `env -i`, unprivileged, read-only tree |
| GitHub App         | `vcs_repositories`, `GithubAppClient.mintCloneUrl` | One-repo, read-only clone tokens, never in argv                             |
| Agent engine       | `apps/ai/src/chat/*`, `@yielded/agent`             | Agent records, budgets, rulesets, close-out, Code Mode                      |
| Durable runs       | `durableStep`, `ClickHouseSchemaApplyWorkflow`     | Workflow per run, per-step retries, survives deploys                        |
| Findings plumbing  | `FindingEmbedder`, PR review findings lifecycle    | Similarity for dedup, dismissals                                            |
| Scheduling         | `apps/alerting/src/scheduled.ts` tick dispatch     | Cron tick that finds due work                                               |
| Traces             | warehouse, `route_usage`, `service_map`            | Production reachability (see below)                                         |

## Architecture

The skill's **parent** is trusted code: a Cloudflare Workflow (`SecurityAuditWorkflow`, apps/ai).
It is the only writer of shared state, exactly as the skill requires. Every agent invocation is one
durable step that returns a structured result; the parent validates it and updates the ledger.

```
cron / push ──► SecurityAuditService.dueRuns() ──► Workflow instance `audit-<target>-<sha>-<slice>`
  setup       pin sha, load prior ledger + findings, write run-metadata, budget gate
  prepare     sandbox checkout; trusted dependency install (lockfile only, scripts off)
  recon       4 research agents + focused agents (parallel) ──► architecture.md, ledger seed
  hunt        wave: N hunters in parallel (worker pool) ──► ledger update per result
              post-wave critic ──► missing units / reassignments ──► next wave
              final-clean critic ──► done when it returns nothing
  validate    fresh verifier per fingerprint (validation model) ──► confirmed | needs_validation | rejected
  verify      fresh verifier per final record; material replacement ──► another fresh verifier
  dedup       deterministic index over prior org findings, agent only on the shortlist
  judge       production reachability from Maple telemetry (our addition, no severity change)
  report      REPORT / FINDINGS-DETAIL / NEEDS-VALIDATION from records; notify
```

### Vendoring the skill

`packages/security-audit/` holds the upstream files unchanged under `skill/` with the pinned
commit and license, plus our code:

- **Prompt assembly**: builds hunter, critic and verifier prompts from the verbatim blocks the
  ledger unit names (`ordinary_attack_class_block`, `selected_companion_blocks`), as the skill's
  required prompt order specifies. A test fails if an assembled prompt is missing a selected block
  or paraphrases one.
- **Ledger and findings schemas** as Effect Schema, mirroring `report-schema.json` and the ledger
  state table. The upstream `validate-*.cjs` and their test fixtures run in CI as a parity gate
  against our schemas, so an upstream bump that tightens the contract fails loudly.
- An upgrade is a pinned-commit bump plus the parity gate, the same way we treat library updates.

### Agent invocations

Each recon agent, hunter, critic and verifier is a separate agent with its own record in
`agents.ts`-style definitions (`audit-recon`, `audit-hunter`, `audit-critic`, `audit-verifier`), its
own read-only ruleset, and the existing sandbox tools plus a new `sandbox_run` for bounded
execution (below). Results are structured output decoded at the step boundary; a malformed or
prose-wrapped result is discarded and re-run with a fresh agent, never repaired (skill rule).

Runtime limits: an invocation is bounded (target 20 minutes, under `TURN_STALE_MS` = 25 min) and
the depth comes from many invocations, not long ones. Whether invocations run inside the Workflow
step or in a per-invocation Durable Object (for transcripts and heartbeats like `ChatSession`) is
the first spike in phase 0.

Models: discovery and validation on **different** frontier models, both resolved per stage. The PR
review eval showed flash-class models catch 0/5 seeded bugs; they are not candidates here.

### Sandbox v2: execution the skill will accept

The skill only executes target code in an OS-enforced sandbox with **all** of: no external
network (isolated loopback allowed), an empty allowlisted environment, a read-only target and
toolchain, writes only to the agent's own `scratch/`, and explicit CPU, memory, process,
file-size, disk and wall-clock limits. Evidence leaves scratch only through **trusted parent-side
promotion** (no-follow descriptor walk, regular file, link count one, size bounds; the skill's
11-step procedure). Missing any of it, every candidate that needs execution stays
`needs_validation`. This is the difference between deep and very deep, so it is a core workstream:

| Control           | Today                                                                    | Needed                                                                                                                |
| ----------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| No egress         | `unshare -n`, fails closed, `CAP_SYS_ADMIN` on Cloudflare **unverified** | Verified on the real runtime, or platform egress deny                                                                 |
| Empty environment | `env -i` with an allowlist, verified in image                            | Keep; scratch-local `HOME`, `TMPDIR`, caches                                                                          |
| Read-only target  | `chmod -R a+rX,go-w` + `runuser`                                         | Keep; toolchain and `node_modules` read-only too                                                                      |
| Per-agent scratch | none                                                                     | `/audit/<run>/agents/<id>/scratch`, owned by the agent uid, nothing else writable                                     |
| Resource limits   | `timeout` only                                                           | `prlimit`/`ulimit`: CPU, address space, nproc, fsize, plus a disk quota                                               |
| Promotion         | none                                                                     | A small trusted helper in the image, run as root after the agent's processes exit, implementing the 11 steps verbatim |
| Dependencies      | none installed                                                           | Trusted prepare step: lockfile install with lifecycle scripts disabled, before any agent runs, then read-only         |

`verify:image` grows a case for each control (an escape attempt per row), and the phase gate is
that it passes on the deployed Cloudflare runtime, not only in local Docker.

PoC discipline from the post: a `confirmed` record's reproduction is a test that fails against the
untouched checkout. The verifier runs it itself in a fresh scratch copy.

#### The executor (plan, 2026-10-27)

Execution runs in its own container class, `Executor` in `apps/sandbox`, never the per-repository
read sandbox: an executor lives for one run and is thrown away, so target code never shares a
container with the git mirror or another run. Four platform primitives carry the design, all on
the `Container` binding (`workers-types` 5.x):

- `container.start({ enableInternet: false })`: egress denied by the platform, not by `unshare -n`
  (whose `CAP_SYS_ADMIN` is unverified on Cloudflare).
- `interceptOutboundHttp(host, fetcher)`: a made-up plain-HTTP host (`registry.maple.internal`)
  routed to a Worker entrypoint, the pattern `DirectoryBackup` uses for `backups.sandbox.internal`.
  Package managers point at it (`registry=`, `GOPROXY`, `index-url`, a Maven mirror, git
  `url.insteadOf`), so there is no TLS interception and no CA to trust.
- The **registry gateway** behind that host: an allowlist of public registries plus the org's
  configured private hosts, GET/HEAD only, bounded responses, the org's read-only credential added
  per request. The token never enters the container, so target code cannot read or leak it. Git
  fetches need one POST: smart HTTP posts to `/git-upload-pack`. The gateway allows exactly that
  path on allowlisted git hosts, with request and response size caps and a deadline, and never
  `git-receive-pack`, so a git dependency can be fetched but nothing can be pushed.
- Dependency cache: `DirectoryBackup` to R2 keyed by `(lockfile hash, toolchain)`, already proven by
  the mirror backups. `snapshotContainer()` is the faster path if the scheduling policy allows it.

A run has two container starts:

1. **Prepare** (parent-run, before any agent): internet off, only the gateway intercepted. The
   package manager reads target-controlled lockfiles and configs, so it runs under the same
   controls as Execute (unprivileged uid, `prlimit` bounds, writes only to the cache directory),
   never as root. Lockfile installs with install scripts off: `npm ci` /
   `pnpm install --frozen-lockfile` / `bun install --frozen-lockfile`, each `--ignore-scripts`;
   `uv sync --frozen --no-build`; `go mod download`; `cargo fetch --locked`. Gradle and Maven
   resolution runs the target's build scripts, so JVM prepare is target code outright: JVM stays
   source-only until those controls are verified on prepare, not only on execute. Toolchain
   versions the repository pins (`.nvmrc`, `go.mod`'s `go`, `rust-toolchain.toml`,
   `.java-version`) install through the gateway too, and the result is cached.
2. **Execute**: the cache restored read-only, internet off, no intercepts at all; loopback only.
   Each agent gets its own uid and a size-bounded tmpfs scratch; `prlimit` bounds address space,
   processes, file size and CPU; the promotion helper copies evidence out after its processes exit.

Private dependencies stop being a blocker per host, not per run: `scanDependencies` already names
each private source (`.npmrc: private source npm.pkg.github.com`), so the run label becomes "no
credential configured for npm.pkg.github.com" with a link to add one. Credentials are stored like
`OrgOpenRouterKeyService`'s key: encrypted, write-only through the API, one row per (host, scope).
For GitHub Packages, check first whether the GitHub App installation token can read packages;
otherwise the org adds a token with `read:packages`.

`executionProfile`'s `hasSandbox(ecosystem)` turns on per ecosystem as each ships: Node first, then
Go and Rust (installs run no code), JVM last. One ecosystem's failed prepare leaves only it
source-only. The measure of the whole workstream is the eval set rerun: how many `needs_validation`
leads become `confirmed`.

**Phase 0, the platform probe.** `src/executor-probe.ts` holds every check the design rests on
(egress DNS/TCP/HTTPS blocked, loopback, the plain-HTTP and HTTPS intercepts with internet off, the
container's CA, `unshare -n`, privilege drop, `prlimit` address-space/file-size/process limits,
cgroups, tmpfs and read-only bind mounts, instance resources) plus `snapshotContainer()`. The
sandbox Worker's hourly cron runs it once per probe version on prd and logs one line per check
(`maple.executor.probe.*`, in Maple's internal org). Locally,
`bun run --cwd apps/sandbox verify:executor-probe` runs the same script under `--network none`:
2026-10-27, every check Docker can answer behaves as expected (egress blocked, loopback, uid drop,
both limits enforced, tmpfs and read-only binds mount). Only the Cloudflare run answers the
intercepts, the CA and the instance limits.

**Probe v1 on prd (2026-10-27, US and EU identical).** The container starts with internet off; the
plain-HTTP gateway answers; an intercepted HTTPS host presents a certificate the container does not
trust (so the plain-HTTP design stands); uid drop and every `prlimit` hold; tmpfs and read-only
binds mount; cgroup2 is writable; root holds every capability and `unshare -n` works, so
`CAP_SYS_ADMIN` is available. `snapshotContainer()` is unsupported, so the dependency cache is
`DirectoryBackup`. The instance (`standard-2`) is 1 vCPU, 6 GB, 11 GB disk. Two surprises: public
DNS hangs rather than failing (still no answer), and **a raw TCP connect to `1.1.1.1:443` is
accepted with internet off**, so "internet off" cannot be the only egress control until it is
known whether bytes flow.

**Probe v2.** Egress detectors that only call a leak an answer no proxy could forge: plain HTTP to
a public IP whose redirect echoes a made-up path, a TLS handshake against a trusted certificate for
`one.one.one.one`, a DNS query sent straight to `1.1.1.1:53`, and plain HTTP over IPv6. An accepted
then dropped connection, a hung one or an error page from the runtime is `blocked`. Every detector
runs twice: in the container's namespace, and inside Execute's isolation (`isolated()`: a fresh
`unshare --net` with only loopback, entered as nobody with no capabilities and `no_new_privs`).
Also: nobody cannot `nsenter` the container's namespace, a bounded tmpfs scratch stops a write past
its size, and cgroup `memory.max` / `pids.max` kill and stop. Execute uses the namespace whatever
the platform answers, which settles open decision 2.

`verify:executor-probe` runs the script twice in Docker: `--network none` (every check but the
gateway must hold), then a **positive control** on a network with internet and a stand-in gateway,
where every egress detector must catch the leak, the gateway must answer, and every `isolated-*`
check must still hold. The unit tests run each detector against local fakes of what the runtime
might do (accept and close, accept and hang, a 502 page, an untrusted certificate, a silent or
empty resolver).

### Production reachability (our addition)

Cloudflare's validation system has a "Judgment" stage that asks whether a finding is reachable in
production, using wiki, Jira, git and config. Maple has the traces. After verification, a
`judge` step joins each confirmed record's entrypoint to telemetry: requests to the route in the
last 7 days, distinct callers, whether the service is deployed, error and auth-failure shapes on
that path. It ranks and annotates. It never changes a verdict or severity, which stay the skill's
evidence-bound call.

### Data model (Postgres, `packages/db/src/tables/security-audit.ts`)

- `security_audit_targets`: org, repository, branch, cadence (baseline, slices, revalidation),
  budget (max agent invocations per run and per month), enabled.
- `security_audit_runs`: target, sha, profile, scope paths, kind (`baseline` | `slice` |
  `revalidation`), workflow instance id, status (`in_progress` | `complete` | `incomplete` + reason),
  invocations planned/spent, timings, cost.
- `security_coverage_units`: the ledger, one row per `coverage_id` per run, with the skill's state
  table enforced (status, owner, reviewed paths, checks, fingerprints, unresolved, attempts).
- `security_findings`: one row per fingerprint per target across runs: current verdict, severity
  and confidence (confirmed only), the schema-typed record (jsonb), first/last seen sha and run,
  status (`open` | `fixed` | `dismissed` | `accepted_risk`), reachability annotation.
- `security_finding_events`: verdict changes, carries, regressions, dismissals, fixes.

Agent transcripts, `architecture.md`, promoted artifacts and the generated reports go to R2,
referenced from the rows. Findings are org-admin only (new `security:read` scope for keys); secret
values never leave the sandbox; nothing with exploit detail is posted to a public GitHub surface.

## Cost

The skill measures budget in agent invocations, so we do too, and `run-metadata.budget` is
enforced by the Workflow with the skill's reservation order (critics and validation reserved
before any hunter). Rough shape for one Maple slice: 4-8 recon, 40-150 hunters across 2-4 waves,
2 critics per wave, 1-2 verifiers per candidate. A baseline over all of Maple is likely
1,500-4,000 invocations. Dollars depend on the models and are measured in phase 0, not guessed
here.

## Phases

### Phase 0: run the skill as-is, measure (no new infrastructure)

1. Run the unmodified skill in `deep` profile locally (Claude Code, Opus 5.5) over **scoped slices
   of Maple** at the parent sha of known fixes: the security stacks #711-#719, #1674-#1678,
   #1683-#1687, and the 21 real defects from the deepsec sweep. Score which known bugs land as
   `confirmed` or `needs_validation`. This is our labelled set; Cloudflare had none.
2. Record invocations, wall clock, tokens and cost per slice, and how many candidates stayed
   `needs_validation` only because execution was unavailable.
3. Spike: one hunter as a Workflow step vs a Durable Object; one invocation on each candidate model.

Exit: the skill finds a meaningful share of the known bugs, and we know the cost per slice.

### Phase 0 results (2026-10-24)

Harness: `bun run --cwd apps/ai security:eval <cases.json>...` (`apps/ai/scripts/security-audit-eval.ts`,
cases in `apps/ai/scripts/security-audit-eval/cases/`). A case is one scoped run at a commit that still holds
its known bugs; a bug is graded by hand against the run's records. Maple cases name only PR numbers,
commits and paths; graded detail stays outside the repository. Source-only throughout (no sandbox),
`quick` profile, budget 16 invocations, concurrency 3, discovery `anthropic/claude-sonnet-5.5`,
validation `anthropic/claude-opus-5.5`.

| Slice                        | Runs | Known bugs | Hit (needs_validation) | Miss | Cost  | Cost per run | Invocations per run |
| ---------------------------- | ---- | ---------- | ---------------------- | ---- | ----- | ------------ | ------------------- |
| Maple, TypeScript            | 9    | 15         | 7 (47%)                | 8    | $145  | $16.1        | 13.8                |
| Maple, Rust (ingest)         | 1    | 1          | 1                      | 0    | $17   | $16.8        | 16                  |
| Public, Python (aiohttp)     | 1    | 1          | 1                      | 0    | $7.7  | $7.7         | 15                  |
| Public, Go (chall-manager)   | 1    | 1          | 1                      | 0    | $6.9  | $6.9         | 16                  |
| Public, Rust (redlib)        | 1    | 1          | 1                      | 0    | $9.7  | $9.7         | 16                  |
| Public, Java (pgjdbc)        | 1    | 1          | 1                      | 0    | $10.4 | $10.4        | 15                  |
| Public, JavaScript (ws)      | 1    | 1          | 0                      | 1    | $3.9  | $3.9         | 13                  |
| **All, final configuration** | 15   | 21         | 12 (57%)               | 9    | $200  | $13.4        | 14.3                |

- **No `confirmed` records.** Without execution the skill cannot confirm, so every hit is
  `needs_validation`. All 28 needs_validation records cite missing execution; 5 cite nothing else,
  the other 23 also need a deployment or owner fact.
- **Unrelated records:** 12, spot-checked privately; none were false positives.
- **Wall clock:** about 8 minutes per run. Input is about 4.6M tokens per run.
- **Reconnaissance is 56% of spend** and does not shrink with scope: a one-file Maple scope cost
  $10 of recon. Hunters cost $0.15 to $1.20 each. Grouping bugs that share a commit into one slice
  is what kept the eval affordable; raising the budget adds hunters cheaply.
- **Misses:** 9; in each the hunter reviewed the unit and passed it, and none was lost to budget
  at 16. Categories are in the private results. Of multi-part fixes, usually one part was raised.
- **Engine issues found:** `openai/gpt-6.1-sol` (the old validation default) refused verifier
  prompts as cybersecurity risk or answered prose, dropping every candidate (2 runs, $22.5,
  superseded above); the default is now Opus. The same root cause often lands as two records (4 runs); critic units missing `canonical_refs.lifecycle` are refused by the ledger; a failed agent's tokens are not
  metered (the provider bill ran up to 3% above the engine's own sum).
- **Total spend:** $235 by the engine's metering, $242 by the provider key, including calibration
  and the superseded runs.

Recommendations: `quick` with budget 16 to 24 for slices (budget 10 deferred the unit holding a
known bug); `standard` only for slices with a prior candidate. Keep discovery on Sonnet 5.5 and
validation on Opus 5.5. Prompt caching for reconnaissance and a shared recon pass per commit are
the largest cost levers. Sandbox v2 is what turns hits into `confirmed`.

### Phase 1: sandbox v2

Every row of the sandbox table, verified by `verify:image` on the deployed runtime. Nothing in
phase 2 executes target code until this passes. Order: the platform probe (above) on prd, then the
executor with prepare and the gateway for Node, then org registry credentials, then `sandbox_run`
and promotion for agents, then Go, Rust, Python and JVM.

### Phase 2: the harness, manual trigger, internal org

`packages/security-audit` (vendored skill, prompt assembly, schemas, parity gate), tables and
migration, `SecurityAuditWorkflow` with all six phases, ledger persistence per result, budget
gate, shallow-run requeue, `security:local` runner for the same pipeline over a local clone. Run
the baseline on `MapleTechLabs/maple` and hand-triage the result before anything else.

### Phase 2.5: customer readiness

The method is language-neutral; the platform around it is not. Before a customer repo is scanned:

- **Multi-language eval.** Phase 0 only measures Maple (TypeScript). Add public repos with
  published security advisories and known fix commits in each main language (Python, Go, Rust,
  Java, plus JS/TS outside Maple), scored the same way at the parent sha of each fix.
- **Toolchain images.** Recon picks a per-ecosystem sandbox image (node/bun today; add Python,
  Go, Rust, JVM). A repo without a matching image runs source-only, and the report says so.
- **Dependency tiers.** Public lockfile dependencies go through the trusted prepare install. Private
  registries, private submodules and internal packages have no credentials, so those repos fall
  back to source-only, with execution-bound candidates labelled `needs_validation`.
- **Hostile-code isolation.** Customer code is untrusted in a way Maple's is not. Sandbox v2 gets
  an external review and cross-tenant escape tests (one org's scan cannot reach another org's
  checkout, scratch or artifacts) before any customer code executes.
- **Metering.** Paid in AI credits, Autumn billing source `security_audit`, cycle cadence
  and slice size sized to the plan, hard stop between steps. Large monorepos get slower rotations,
  never silent truncation.
- **Size limits.** Checkout size and history depth checks at prepare (LFS, very large repos); a
  repo that does not fit is refused with a reason, not partially scanned and reported as covered.

**Phase 2.5 status, 2026-10-24.** Landed (platform parts, branch `feat/security-audit-readiness`):

- **Metering.** Audits are paid in AI credits (`ai_credits`), like chat (changed 2026-10-25;
  it was a hidden per-invocation allowance no plan included). Each granted agent bills its sandbox
  fee (`SECURITY_AUDIT_SANDBOX_FEE_USD`, default $0.02) when it is reserved, and OpenRouter's cost
  with the AI credit markup (20%) once it answers: two plain Autumn tracks, source
  `security_audit`, keyed by run, agent and kind. `startRun` refuses with a 402
  (`SecurityAuditNotInPlanError`) when the plan has no AI credits, or none left without overage.
  The org's monthly spend limit counts the same billed dollars and stops a run between agents.
  Known gap: the Autumn track is fire-and-forget, so charges are lost while Autumn is down;
  reconcile them later from `security_audit_org_reservations`. The fee is a flat estimate of
  sandbox time (a standard-2 container is about $0.13 an hour at full use), not a measurement.
- **Size limits.** Target creation and run start refuse a repository GitHub reports as over
  `SECURITY_AUDIT_MAX_REPOSITORY_BYTES`, before any clone. After the clone, prepare measures
  commits, tracked files and bytes, and Git LFS files; a repository over a limit
  (`security-audit/limits.ts`, env-overridable) is refused and the run is marked failed with the
  reason. Only LFS files that look like source or config count against the LFS limit
  (`SECURITY_AUDIT_MAX_LFS_SOURCE_FILES`, default 0); other LFS files (media, models, archives)
  are skipped and named in a run note.
- **Execution label.** Prepare detects ecosystems (node/bun, Python, Go, Rust, JVM) and private
  dependency signals (registries, credentials, submodules, local `replace`, SSH git deps) and
  stores an `executionProfile` on the run; every run is `source_only` with reasons, shown in the
  reports and on the run page.
- **GitHub only.** Targets resolve only through an active GitHub-connected repository.

Waits on phase 1 (sandbox v2): per-ecosystem toolchain images, the trusted dependency install,
hostile-code isolation with its external review and cross-tenant escape tests, and so any
`executable` run. The multi-language eval ran with phase 0 (see "Phase 0 results"): one public repo per language so far.

What we can honestly ship at the end of this phase: full deep scans for JS/TS repos without
private dependencies, and source-only deep review for everything else with execution-bound
findings clearly labelled. GitHub only until another `VcsProviderId` exists. Cross-repo tracing
waits until customers' findings show attack paths crossing repositories.

### Phase 3: the cycle

Targets with cadences, rolling slices, push-triggered revalidation, carry-forward of prior records,
fixed/regressed detection, deterministic dedup, notifications through alert destinations for new
confirmed high/critical findings.

### Phase 4: Security Center UI and reachability

`/security` in `apps/web`: Overview (coverage over time from the ledger), Findings (trace, PoC,
verifier verdicts, reachability), Needs validation (owner checks), Runs (ledger and spend),
Settings. The `judge` step.

### Phase 5: fixing

The post's Fixer: apply a patch, the PoC test must flip fail-to-pass, the branch is opened for a
human and never merged automatically. Reuses the PR reviewer's `propose_edit` and Git Data API path.

### Later modules (separate plans)

Telemetry scans (secrets and PII in spans and logs, auth anomalies), runtime dependency CVEs from
resource attributes, infrastructure posture through the connected integrations.

## Open decisions

1. Phase 0 model and spend ceiling: a scoped deep slice of Maple on Opus 5.5 could run to hundreds
   of dollars. Which slices, and what cap?
2. ~~If `CAP_SYS_ADMIN` is not available on Cloudflare Containers, do we accept platform egress
   controls?~~ Settled by probe v1: it is available, and Execute runs in its own network
   namespace on top of `enableInternet: false`.
3. Trusted dependency install in prepare (lockfile, scripts off) so hunters can run tests: accept
   the install-time exposure, or source-only for repos without a vendored toolchain?
4. Customer product from phase 2.5 behind a flag, or internal-only until the cycle and UI exist.
