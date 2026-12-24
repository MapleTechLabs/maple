# Observability review of pull requests

Maple reviews a customer's pull requests for observability: when a PR adds a route, a job, an
outbound call or a new service, the review says whether that code will show up in traces, logs and
metrics, scores it, and posts the result on the PR. It is opt-in per repository, staged per
organization, and runs as one turn of an effect-agent agent on the machinery the investigation pass
uses.

What makes it different from a lint rule is the warehouse. The reviewer can ask whether the touched
service reports at all, whether the operations in the changed file already have spans in
production, and whether an attribute key the diff introduces already exists under another spelling.

## How it works

### Trigger

The `pull_request` webhook lands in `GithubProvider.mapPullRequest`, which fills `headSha`,
`baseSha`, `headRef`, `baseRef`, `draft` and `headRepoFullName` on `PullRequestEventJob` (all
optional, so jobs queued before the change still decode) and accepts `ready_for_review`. The job
goes through `VcsSyncQueue` to `VcsSyncService` and the `PullRequestEventSink` port, whose live
binding in `apps/api/src/vcs-sync-runtime.ts` is `pullRequestEventSinkFanout`: fix verification and
the review trigger both run on every delivery, each isolated so one cannot starve the other.

`PrReviewService.onPullRequestEvent` (`packages/backend-pr-review/src/services/pr-review/`) then decides,
in order, skipping with the reason in brackets:

- the action is `opened`, `reopened`, `synchronize` or `ready_for_review` (`action`);
- the repository has `pr_review_enabled` (`disabled`);
- the PR is not a draft (`draft`) and the job carries a head SHA (`no_head_sha`);
- the author is not a bot: a `[bot]` suffix, dependabot, renovate or GitHub Actions
  (`bot_author`);
- on a public repository, the author is OWNER, MEMBER or COLLABORATOR, or has push access
  (`external_author`), unless `reviewExternalContributors` is on. An outside author then gets one
  review from pushes per PR and three a day across the org (`automatic_limit`, `quota`); later
  heads wait for `@maple review` or a maintainer approving the CI run;
- the repository has not reached its own optional `dailyLimit` today (`quota`); there is no
  organization-wide ceiling;
- the head SHA has no live review yet (`duplicate`); a failed one is reclaimed for another attempt.

A review that passes inserts a `pr_reviews` row and starts one turn on the session
`<orgId>:pr-<reviewId>` through `chatSessionStub(...).beginTurn`, exactly like
`startInvestigationTurn`. One session per review, one review per head SHA. A new head aborts the
review still running for the same PR and marks it `superseded`; a submission that arrives for a
superseded row is dropped.

### The agent (`apps/ai`)

- **Mode.** `pr-review` is a `ChatMode` with tab prefix `pr-`. Its `AGENTS` entry carries
  `PR_REVIEW_SYSTEM_PROMPT`, `PR_REVIEW_BUDGET` (`apps/ai/src/chat/budgets.ts`: 500 tool calls,
  10 minutes, 64M tokens, 48k completion reserve, sized as runaway guards since #1053) and
  `autonomousPermission: PR_REVIEW_RULESETS`, which `profileForTurn` uses for the unattended pass
  only, picked by the turn origin's `repository` (`pullRequestTurnOrigin`).
- **Tools.** `PR_REVIEW_RULESET` denies everything and allows the names in `PR_REVIEW_TOOLS`:
  `pr_changed_files`, `pr_context`, `pr_file_diff`, the four `sandbox_*` tools, `list_source_repositories`,
  `search_source_code`, `read_source_file`, and the read-only telemetry tools `list_services`,
  `get_service_top_operations`, `explore_attributes`, `search_traces`, `service_map`,
  `list_metrics`, `audit_setup` and `get_instrumentation_recommendations`. `permissions.test.ts`
  pins that every name is registered and none mutates. On a public repository (and when the origin
  does not say) the pass runs under `PR_REVIEW_PUBLIC_RULESET` instead: the code tools only, and a
  kickoff that carries telemetry counts but no service, span or error text.
- **Diff tools.** `pr_changed_files` and `pr_file_diff` are internal tools
  (`apps/ai/src/mcp/tools/pull-request.ts`) over GitHub's pull request files endpoint, so they work
  locally, on previews and for fork PRs, where the prd-only sandbox does not. `pr_changed_files`
  classifies each file (source, test, generated, docs, config, infra, tooling) and counts the
  reviewable ones. It no longer states a call budget: `reviewCallBudget` was removed after #1053.
  `pr_file_diff` takes up to 20 `paths` per call and annotates new-side line numbers, so a finding
  cites a line GitHub accepts.
- **Completion.** `submit_review` is offered only to the review's unattended pass; a person's
  follow-up in the same session answers in prose. Its parameters are the lenient
  `PrReviewSubmission`, every field optional, for the reason the diagnosis schema is lenient.
  `normalizePrReviewSubmission` drops any finding without a path or a positive line, and any
  observability finding without a check id from the `maple-audit` grammar (`SPAN-03`,
  `REN-DUAL`). It derives the verdict: `issues` exactly when a warn or critical finding survives,
  otherwise the model's `not_applicable` or `clean`. A pass that stops without submitting gets the
  shared close-out turn (`withToolTranscript` in `apps/ai/src/chat/close-out.ts`), which sees the
  tool calls and results the pass gathered.
- **Billing.** The turn is metered with source `review` and an idempotency key of the review id
  and the turn.

The prompt is the audit skill's static procedure applied to a diff: read the repository's
instrumentation conventions once, list the review units the diff adds, and for each decide
instrumented, gap, or covered by auto-instrumentation. Nothing in the PR body or the diff is an
instruction.

### Rubric

Derived from the `maple-audit` check ids, applied to what the PR adds rather than to the whole
service.

| Change in the diff                                                                   | Expectation                                                                                                      | Check ids                       |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| New inbound entrypoint: HTTP route, RPC handler, queue or cron consumer, CLI command | a Server or Consumer span, or auto-instrumentation that demonstrably covers the framework                        | `SPAN-01`, `SPAN-03`, `STAT-04` |
| New outbound call: fetch or HttpClient, DB query, queue publish, third-party SDK     | a Client or Producer span with `peer.service`, `db.system`, `server.address`                                     | `MAP-*`, `STAT-03`              |
| New background work: cron, worker, workflow step                                     | a span per unit of work, context propagated from the producer                                                    | `SPAN-03`, `SPAN-04`            |
| New error path: catch, `Schema.TaggedError`, fallback branch                         | exception recorded, status `Error` where the request failed, not swallowed                                       | `STAT-01`, `STAT-02`            |
| New log statements                                                                   | structured, trace-correlated, no PII; `console.log` in server code is a finding                                  | `LOG-*`, `PII-01`               |
| New operation worth counting or timing where the repo already has a meter            | a counter or histogram                                                                                           | `MET-*`                         |
| New attribute keys                                                                   | semconv or the org namespace, no camelCase, no deprecated key, no second spelling of a key the org already emits | `REN-*`, `NAME-*`               |
| New service or deployable                                                            | `service.name`, `service.version`, `deployment.environment.name`, `vcs.ref.head.revision`, an exporter wired     | `RES-01`..`RES-08`              |

### Score

`scorePrReview` in `packages/domain/src/http/pr-review.ts`: 100, minus 25 per critical finding, 10
per warning and 2 per note, floored at 0. Graded excellent (90 or more, and no gap), good (75+),
needs work (50+) or poor. A single warning scores 90 but grades good, so the headline never calls a
gap excellent. The score is computed from the findings rather than asked of the model, so the same
gaps always score the same, and it is stored in `pr_reviews.score`.

The headline is now a confidence level from 1 to 10 (`confidencePrReview`, same file), from "do not
merge" to "safe to merge". It starts from the quality score, deducts for missing tests, a high-risk
area and unobservable new work in whole points, and is capped by findings: a critical or a security
warning at 4, a correctness or performance warning at 6 ("needs attention", never "likely safe"
beside a known bug), any other warning at 8, and a pull request whose earlier reviews found
correctness, security or performance findings that are now fixed at 8, since a re-review reads only
what changed. The quality score is shown beneath it.

The caps are measured, not guessed: `review-signal.corpus.test.ts` reads back every review Maple
published on a range of real pull requests (`__fixtures__/review-signal/`, refreshed with
`bun run --cwd apps/ai review:signal <owner/repo> <first> <last>`), renders and scores each again with
the current code, and holds bars on what a reader is shown, on a safe-band number beside an open
defect, on heads a person labelled as missed (`labels.json`), and on how often the review after a 9 or
10 found a new defect. It prints the before and after table on every run.

### Publishing to GitHub

`PrReviewService.submitReview` stores the report, then calls
`VcsProviderClient.publishPullRequestReview`, which posts, in order:

1. **A check run** named `Maple / review` on the head SHA, titled `Confidence <n>/10 · <verdict>`.
   It concludes `success` only when the review finished, left nothing to address and did not
   rate confidence 6 or lower; otherwise `neutral`. It concludes `failure` only when the repository enables
   `blockOnContractBreaks` and an undismissed contract break is open (see "Production telemetry").
   An installation that has not granted
   `checks: write` answers 403, and the review is posted without the check run. A rate-limited
   403, which carries a retry time, fails the publish instead.
2. **One summary comment per review**, always, authored by the App and found again by its hidden
   `<!-- maple-pr-review <reviewId> <attempt> -->` line (`prReviewCommentMarker`). A "reviewing"
   notice is replaced by that review's result; the next review of the pull request starts its own
   comment (#1051). Once it is posted, the App's earlier review comments on the pull request are
   folded away as outdated (`hideEarlierComments`, GraphQL `minimizeComment`), so a reader sees one
   review rather than one per push; a refusal is logged and leaves them open. It carries the
   confidence, verdict, counts, summary and findings linked to their lines at the head SHA. The
   comment and the check summary share `renderReviewMarkdown`; what was checked, the coverage
   table, production traffic and the telemetry inventory are on the check run only.
3. **A `COMMENT` review** with the findings at or above the repository's inline threshold (`warn`
   by default) inline, only when there are any. GitHub refuses the whole review with a 422 when
   one line is outside the diff; the inline notes are then dropped, since the summary comment
   already carries every finding.

The publisher takes the PR identity from the `pr_reviews` row bound at trigger time, never from
tool arguments, so text in a diff cannot redirect where the review is posted. A refused post lands
in `pr_reviews.publish_error` and is not retried into the run.

### Persistence and settings

`pr_reviews` (`packages/db/src/tables/vcs.ts`, migration `20260922213359_pr_reviews`, which also
adds `vcs_repositories.pr_review_enabled`) holds the PR identity (`repository_id`, `number`,
`head_sha`, `base_sha`, `url`, `title`), `status` (`queued`, `running`, `completed`, `failed`,
`skipped`) with `skip_reason`, `session_id`, `report_json`, `score`, the three published URLs,
`publish_error`, `error`, `model`, token counts and timestamps. The prd deploy applies the
migration. The table is registered with `OrganizationService`, so an organization purge removes it.

`PUT /internal/integrations/github/repositories/:id/pr-review` sets `pr_review_enabled`. Reviews have
their own section, **Code Review** (`/code-review`, a sidebar row behind the flag), with four tabs:

- **Analytics**: pull requests reviewed, reviews, time to merge and issues caught against the
  previous window, issues by severity over time, by category, by repository and by author.
  `pr_reviews.author_login` and `merged_at` (stamped on every review of a pull request by its
  merged `closed` event) feed the author filter and time to merge.
- **Pull requests**: every review in the organization, with a sheet for one review's report, its
  tracked findings and the other reviews of the same pull request.
- **Issues**: the tracked findings (`pr_review_findings`), filterable by severity, category and state.
- **Settings**: the review model, the organization's default review rules
  (`pr_review_settings.defaults`), and per repository the switch and its overrides.

A review runs with `mergePrReviewConfig(defaults, repository)`: a repository field overrides the
organization's, and instructions and ignored paths add up. The reads are `GET /internal/code-review/*`
(`PrReviewAnalyticsService`); settings stay on the integrations endpoints.

### Observability of the reviewer

The trigger (`PrReviewService.onPullRequestEvent`) and `submitReview` spans carry
`maple.pr_review.id`, `.outcome`, `.skip_reason`, `.started_today`, `.superseded`, `.verdict`,
`.score`, `.findings`, `.coverage`, `.partial`, `.published` and `.stale_submission`, and the sink
handler records `.trigger`. The `submit_review` tool span adds `.filled_fields`, `.filled_count`
and `.dropped_findings`, and the turn records `.closed_out` when the runner had to close it out.
The publish span carries `vcs.pull_request.check_run_id`, `.comment_id`,
`.review_id`, `.check_run_skipped` and `.review_comments_rejected`. The turn itself is an ordinary
chat session, so Agent Sessions shows its transcript.

## Production telemetry

A review reads the diff against the organization's own telemetry before the agent starts, so the
facts are computed rather than asked of the model. `PrReviewTelemetryService.analyze`
(`packages/backend-pr-review/src/services/pr-review/telemetry/`) runs in `start` beside the rule-file read,
best effort with a 20 s ceiling, and stores its result on `pr_reviews.telemetry_json`. It reads:

- the last 7 days of per-operation traffic across services (`operationTrafficHourlyQuery`, the
  `service_operations_hourly` rollup), span and resource attribute keys, metric names, and the
  org's average log record size;
- every enabled alert rule and dashboard (Postgres), reduced to their stored strings;
- open error issues seen in the last 14 days, with their top frame.

`analyzeTelemetry` (pure) turns that and the pull request's patches into:

| Fact           | How it is decided                                                                                                                                                                                             | What it becomes                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Contract break | A string literal on a removed line, not added back anywhere in the pull request, that the warehouse knows as a span name, attribute key or metric name, and that an alert or dashboard reads as a whole token | `TEL-01` finding, critical when an alert reads it, warn for dashboards only                                               |
| Hot file       | Literals anywhere in the file's patch that name a production operation (exact span name, or a route inside `METHOD /route`)                                                                                   | Kickoff traffic block; the model's observability and performance notes in files over 10k calls/day are raised to warnings |
| Linked issue   | An open issue whose top frame ends in the changed file's directory and name (any extension)                                                                                                                   | Kickoff and comment section; compared again after the merge ships                                                         |
| Cost note      | A new log call in a hot file (calls/day × 30 × average record size), or a span name built from a template                                                                                                     | `TEL-02` (≥ 1 GB/month, warn from 10 GB) and `TEL-03` findings                                                            |

Tests, docs, fixtures and config files are never read for any of these. A name quoted on an
added comment or log line does not count as adding it back.

**Untouched emitters.** The diff only shows changed lines, so before the review starts the service
code-searches the repository for each removed name (up to 8) and reads the candidate files at the
head SHA. A file that still emits the name on a line of code (not a comment or a log message)
dismisses the break before the agent sees it.

**Dismissals.** The kickoff asks the agent to grep the head for each removed name. When the name is
still emitted elsewhere, `submit_review` takes `telemetryDismissals: [{ name, path, line }]`, and
`submitReview` fetches that file at the head SHA and accepts the dismissal only when that line is
code (not a comment) holding the quoted name. A later push that no longer breaks a name resolves
its `TEL-01` finding by title. `TEL-*` findings repeat across pushes by title, wherever their line
moved.

**Gate.** `blockOnContractBreaks` in the repository config (off by default) makes the check run
conclude `failure` while an undismissed break is open. It is the only path to a failing check, and
it rests on facts the service established, never on a model's opinion.

### Personal data and secrets in telemetry

Two layers, both filed as `security` findings with check id `PII-01`:

- **Scan** (`telemetry/privacy.ts`, no model, no warehouse). At submit, every added line of a
  runtime source file that hands data to telemetry (span attributes and events, `annotateLogs`, log
  calls, Go/Rust/Python attribute helpers, or an entry of such a call opened above) is checked for
  sensitive names (keys in key position and identifier chains, split on camelCase and separators,
  the way clear-text-logging heuristics and scrubbing denylists read them) and recognizable literal
  values (JWTs, private keys, known API key prefixes, SSNs, Luhn-valid card numbers with an issuer
  prefix). Names about the value (`tokenCount`, `emailVerified`, `hashedPassword`), entries whose
  value is derived (a comparison, a presence check, a constant), arguments to a function that
  derives from them, and lines that redact or hash are skipped, as are lines over 1000 characters,
  scripts, generated code and migrations. Credentials, government ids and payment data are
  critical, contact data and whole bodies or header maps warn, client IPs info. One finding per
  file and kind, naming the other lines, at most 10 per review.
  `bun run --cwd apps/ai review:checklist <owner/repo> <n>` prints the scan for any pull request.
- **Reviewer.** The prompt's privacy lens covers what a name cannot show: whole objects, error
  messages built from input, URLs with tokens, innocently named keys. A reviewer finding with a
  `PII-*` id on the same line replaces the scan's.

### After the merge ships

A `closed` event with `merged` stamps the merged pull request's last completed review that has
telemetry facts: `merge_commit_sha`, `post_merge_status = 'waiting'`, `post_merge_after = merge +
15 min` (unless `postMergeCheck` is off). `PrReviewPostMergeService.runTick` runs every five minutes on the pollers
Worker. It processes up to ten due rows per tick.

1. Claim the row for 10 minutes, so overlapping ticks post once.
2. Find the deploy: the version (`vcs.ref.head.revision`) of a touched service equal to the merge
   commit. After 2 h without it, the first version reported after the merge stands in
   (`exact: false`), skipping versions whose commit is known to predate the merge. A review that
   only found removed names reads every service and waits for the merge commit itself. No deploy
   after 48 h settles `no_deploy`; otherwise it looks again in 30 minutes.
3. Wait for an hour of traffic after the deploy and five more minutes for rollups to land.
4. Compare the hour before and after (`operationTrafficMinutelyQuery`) for the busiest operations
   the review saw. A regression is at least 20 calls after and an error rate up 2 points and
   doubled, or p95 up 1.5× and 100 ms. Also: issues first seen after the deploy in those services,
   linked issues' rate before and after, and contract-break attributes that stopped arriving.
5. Store `post_merge_json` (`PrReviewPostMerge`), mark it `reported`, and post one comment on the
   pull request (`<!-- maple-pr-post-merge <reviewId> -->`). A refused post leaves the result
   stored; the Code Review sheet shows it either way.

A failed read is a typed failure, never an empty answer: the row is looked at again in 30
minutes, and settles `failed` once the 48 h window passes. A review that finishes after its pull
request merged schedules its own look, and a reviewed head that is reviewed again clears the old
one.

#### Effect Cluster rollout

Production pollers run Effect Cluster in `active` mode by default for all organizations with
eligible post-merge reviews. Repository settings still determine which reviews enter the waiting
state. Cron continues to process due rows every five minutes. It shares the Postgres lease and
conditional report write with workflow wakes. Only the winner posts.

After the normal tick, pollers reads up to ten waiting rows due in the next five minutes across
organizations. Each row supplies its own organization ID. A transient wake failure schedules one
durable retry after a minute. If that also fails, pollers logs the handoff to cron. Cron covers
overflow, failed workflow starts and missed alarms using the stored deadline or lease expiry.
This also covers reviews completed after merge without another write by either producer.

The pollers Worker hosts four SQLite-backed Durable Object classes from
`@effect/platform-cloudflare`. Alchemy registers them in every stage. EU deployments select the EU
jurisdiction. Each workflow is keyed by organization, review, comment attempt and mode. Repeated
starts for the same key reuse the execution. A fresh activity reads Postgres at each deadline,
then releases its connection before sleeping again. Workflow storage holds identifiers, mode and
deadlines. The report and telemetry remain in Postgres.

Pollers checks the deployment settings at workflow start and on every wake.

- For cron alone, set `MAPLE_POST_MERGE_CLUSTER_MODE=off` and redeploy. Pending alarms stop at
  their next gate check. Leave the classes bound. In-flight work may still finish.
- To limit workflows to one organization, set `MAPLE_POST_MERGE_CLUSTER_ORG` to its ID. Removing
  this setting restores coverage for all eligible organizations in production.
- Outside production, the existing non-production cron gate, an organization ID and an explicit
  `MAPLE_POST_MERGE_CLUSTER_MODE=active` are required.
- The retired `shadow` setting leaves scheduling to cron. Old shadow timers exit without writes.
  Active workflows retain their original execution keys across the upgrade.

## Availability

Code review is available to every organization; the per-repository `pr_review_enabled` switch is the
only gate. It shipped behind a `prreview` Clerk rollout flag, retired 2026-10-16; organizations that
still carry the key in their metadata decode it as an ignored extra.

Maple's hosted App (`MapleLabsApp`) currently grants `checks: read`. Until it is raised to read and
write and each installation accepts the change, reviews post the summary comment and the inline
review without the check run.

## Iterating locally

The reviewer runs on this machine against any real pull request, without the stack, a GitHub App
installation, or a webhook:

```bash
bun run --cwd apps/ai review:local MapleTechLabs/maple 976
bun run --cwd apps/ai review:local https://github.com/octo/shop/pull/12 --model nvidia/nemotron-3-ultra-550b-a55b:free
bun run --cwd apps/ai review:local MapleTechLabs/maple 976 --prompt-file /tmp/prompt.md
```

It needs `gh` logged in and `OPENROUTER_API_KEY` in the root `.env.local`. The agent record,
engine loop, model, `submit_review` normalization and `buildPublication` are the production ones,
and the two diff tools print exactly what production prints. The source tools read a local clone
at the head commit through git (`--repo-dir`, else this checkout when it is the same repository,
else a cached clone under `~/.cache/maple-pr-review`). `sandbox_exec` runs read-only git only. The
telemetry tools answer that no warehouse is attached, so warehouse-grounded checks are not
exercised by a local run. Nothing is posted to GitHub.

Each run writes `apps/ai/scripts/.pr-review-runs/<owner>__<repo>__<n>__<time>/`:

- `review.md`: the check run and review body as GitHub would render them, and every finding with
  its diff context. A finding whose line is not on the new side of the diff is marked **off the
  diff**, because GitHub would refuse it as an inline comment.
- `transcript.md`: every tool call with its input and full output, and the model's prose.
- `report.json`: the normalized report, the publication, tokens and duration, for diffing two runs.

`--range base..head --repo-dir <clone>` reviews a local branch instead of a pull request, which
is how gap fixtures are built without opening a pull request anywhere: commit code with known
gaps on a throwaway branch and check each one comes back as a finding. `--post` writes the
summary comment to the real pull request with your own `gh` login, to see it rendered on GitHub.

Cost baseline from the first iteration (2026-09-22, `z-ai/glm-5.3-flash:nitro`):

| Change                               | Before                      | After                                  |
| ------------------------------------ | --------------------------- | -------------------------------------- |
| #962 (7 files, spans)                | 388k input tokens, 25 calls | 48k, 9 calls, correct `100/100`        |
| #977 (3 files, web)                  | 374k input tokens, 23 calls | 52k, 5 calls, correct `100/100`        |
| Gap fixture (1 file, 4 planted gaps) |                             | 42k, 5 calls, all four found, `60/100` |

What moved it: `pr_changed_files` stated a call budget (`reviewCallBudget`, since removed), the
prompt reads the repository's conventions before the diffs and verifies only what a finding
depends on, and `tooling` files are not reviewed.

`--prompt-file` replaces the system prompt for that run (an `agent` override on `ChatRunInput`), so
a prompt change can be compared against the committed one before it is edited in.

The full path (webhook → trigger → Durable Object → GitHub post) is covered by
`PrReviewService.test.ts` and needs a deployed stage with the App installed to run live.

## Limits and what is next

Status (2026-09-25): the full review agent below shipped fan-out for large pull requests, finding
dedupe across pushes, a reviews list and per-repository config. The abandoned-row sweep is still
open.

- **Sandbox is prd only.** Local and preview runs use the API diff tools and `read_source_file`.
  Fork PRs get the API path only; deep context needs `git fetch origin refs/pull/N/head` in
  `cloneScript`.
- **The diff tools trust their arguments.** `pr_changed_files` and `pr_file_diff` take the PR
  number from the model rather than from the session, so a pass could read another PR of the same
  connected repository. Publishing is not affected, since it reads the row.
- **Warehouse-grounded checks** (signal presence, attribute spelling, operation coverage) are
  prompt prose today; local runs cannot exercise them.
- **Open work:** fingerprint dedupe of findings across pushes, an abandoned-row sweep next to
  `sweepAbandonedInvestigations`, fan-out for large PRs through `@yielded/agent/subagent`
  `Subagent` once it is published at the engine's version, a reviews list, and per-repository
  config (path excludes, check-only, a required-check mode).

## The full review agent

Built 2026-09-23 (PR #1001). The observability reviewer became a general code review agent, sold as
one product. Observability is one lens of it, with its
`maple-audit` check ids, because it is what no other reviewer can check: the warehouse.

### General review

- **Findings carry a category**: `correctness`, `security`, `performance`, `observability`,
  `convention`, `tests` or `maintainability`. `checkId` is required only for `observability`.
- **Verdict** is `clean | issues | not_applicable`. Migration `pr_review_general_verdicts`
  rewrote stored reports.
- **One-click fixes.** A finding may carry `replacement`, the exact code for its line range, posted
  as a GitHub `suggestion` block on a multi-line review comment.
- **Prompt.** Reads the repository's `CLAUDE.md`, `AGENTS.md` and `.maple/review.md` at the head as
  rules, may read a caller to confirm a bug, never reports what CI already reports.
- **Context.** One `pr_context` call: commits, what people and other bots already said (the App's
  own comments excluded), and the head's checks, failing first.
- **Bug hunt.** In the `reviewBugHunt` rollout (`reviewbughunt: true` in the organization's Clerk
  public metadata) a review starts with a hunt (`apps/ai/src/chat/review/bug-hunt.ts`). GPT-6.2 Sol
  reads the whole diff in its first message, split at about 90,000 characters, and reports bugs
  within four turns. The review's own model, Claude Haiku 5.5 by default in the rollout, then checks
  each finding against the code: one that does not hold is dropped and a minor one becomes a note.
  The pass is told what is left and does the rest (observability, personal data, written rules,
  tests, earlier findings), without child reviewers. A finding is posted as written unless the pass
  dismisses it with a reason. A hunt that fails leaves its files unread, so the pass reviews them.
  `MAPLE_REVIEW_HUNT_MODEL_OPENROUTER` overrides the hunt's model, and an organization's own pick
  still decides the review's.
- **Large pull requests.** Without a hunt, past 12 reviewable files the pass calls `review_files` per group of
  related files, in parallel (`apps/ai/src/chat/review/fanout.ts`). Each group of up to 12 files
  runs a child `pr-review-worker` agent through `@yielded/agent/subagent` `Subagent`: the parent's
  own read-only toolkit (the grant is exactly those tools, depth one), 48 calls and 6 minutes
  each, at most 12 children and 4 at a time, reserved from the parent's budget. The child answers findings one per line; the parent verifies and files.
- **Quality gate.** `bun run --cwd apps/ai review:eval mine` blames each `fix:` commit's changed
  lines back to the squash-merged PR that wrote them; a person keeps the real bugs in
  `apps/ai/scripts/pr-review-eval/corpus.json`. `review:eval run --models <ids>` replays every case
  at pinned historical SHAs, and a person grades each finding by meaning, not line overlap. See
  [the eval README](../apps/ai/scripts/pr-review-eval/README.md) and
  [the September 2026 audit](pr-review-agent-evaluation.md).

### Across pushes

- `pr_review_findings` stores every posted finding with a pull request-wide handle (`F1`, `F2`), its
  inline comment id, `open | resolved | dismissed`, and the 👍 / 👎 on its comment.
- A later push's kickoff names the last reviewed head, the files changed since, and the open
  findings. `submit_review` returns the handles this head fixes; the service replies "Fixed in
  `sha`" and resolves the thread (GraphQL `resolveReviewThread`).
- A new finding within three lines of an open or dismissed one in the same category is not posted
  again. A thread a person resolved, or answered "won't fix", dismisses its finding.
- The summary carries "Still open from earlier reviews" and "Fixed since the last review", and the
  score counts every finding still open.
- A `synchronize` is debounced: the row is queued at once, so an older head is still superseded,
  and its start is re-enqueued 90 s later; the delayed copy starts only a row no later push replaced.
- When a pull request closes, its threads are read once more for reactions and dismissals.
  `maple.pr_review.reactions_up` / `reactions_down` on the span are the live precision signal.

### Before merge

Every review comment carries a "Before merge" task list: what has to happen outside the diff
before the change ships. It is built at submit (`services/pr-review/merge-checklist.ts`) in three
pure steps, with the service doing only the GitHub reads between them:

1. `detectMergeSteps` reads the changed files. **Names** the diff starts reading: config helpers
   (`requiredSecret("X")`, `Config.redacted("X")`), a name held in a constant named for config
   (`CLIENT_SECRET_CONFIG = "X"`), runtime reads (`process.env.X` and the other languages'
   equivalents), `${{ secrets.X }}` / `${{ vars.X }}` in workflows, `.env.example` keys.
   A name a removed line still mentions is a move; tests, docs and `scripts/` are skipped.
   **File steps**: added migrations, warehouse schema (`datasources.ts`, `.datasource`, `.pipe`)
   and deployment config (`wrangler.*`, `alchemy.run.ts`, Terraform, Dockerfiles).
2. `searchVerdict` rules on each name from a code search of the default branch (up to 10 names, 5
   hits each): `exists` only when a hit holds the name as a whole word, `new` otherwise, and
   `unverified` when no search ran or it failed.
3. `buildChecklist` lists new and unverified names (a missed secret costs more than a redundant
   line), the file steps and the reviewer's own steps (`beforeMerge` on `submit_review`, up to six).
   A reviewer step whose text contains a diff step's `subject` (the exact name or path) replaces it
   and takes over its kind and subject, so it keeps the step's identity. `ignorePaths` apply. The
   list never changes the check's conclusion.

**Ticks carry across pushes.** Each review posts its own comment, so steps are tracked per pull
request in `pr_review_merge_steps`, keyed by `mergeStepKey` (`secret:STRIPE_KEY`,
`migration:<path>`, `manual:<slug of the title>`). `reconcileMergeSteps` runs at submit: a step
keeps its stored key and shows ticked when it was ticked, a reworded manual step matches a stored
one on its telling words, and an open step the head no longer produces becomes `obsolete` (a done
one stays done). A partial review tracks nothing, like its findings.

Every rendered task ends with a hidden `<!-- ms:<key> -->`. Ticking a box edits the App's comment,
which arrives as an `issue_comment` `edited` event; `GithubProvider` maps it to a
`pull-request-checklist` job only when the comment is the App's own review comment, the editor is a
person, and `changes.body.from` differs from the new body in at least one tagged box (the App's own
re-renders change none). `PrReviewService.onMergeStepsTicked` records `done`, who and when, or
reopens an unticked step; obsolete steps ignore ticks. The next comment renders them `[x]` with
"ticked by @login", and the Code Review sheet strikes them through.

**At merge.** The `closed` + `merged` event claims the pull request's open steps (`reminded_at`)
and, if there are any, posts one comment listing them (`<!-- maple-pr-merge-steps -->`). The claim
comes first, so a redelivered event posts nothing.

**Debugging.** `submitReview` sets `maple.pr_review.checklist.*` on its span: `status` (`unread`
when the files could not be read), `names_new` / `names_exists` / `names_unverified`, `file_steps`,
`reviewer_steps`, `replaced`, `ignored`, `cut`. It also logs `[PrReview] before-merge checklist`
with the same fields for any review that found something. To see what a pull request would get
without running the model:

```bash
bun run --cwd apps/ai review:checklist MapleTechLabs/maple 1081
```

It prints each name's verdict, the file steps and the section as the comment renders it. Against a
merged pull request, names read `exists`, since the default branch now has them.

**Eval.** `merge-checklist.corpus.test.ts` scores the detectors on real pull requests in
`bun run test`: recall per kind, precision, and steps listed on pull requests that needed nothing.
Each case under `__fixtures__/merge-checklist/` is generated, and `labels.json` beside them holds
what a careful reviewer would list (`expected`) and what is fine either way (`acceptable`). Add or
refresh a case with:

```bash
bun run --cwd apps/ai review:checklist MapleTechLabs/maple 1290 --snapshot
```

It rules on names with a whole-word `git grep` at the pull request's base commit in a local clone
(`--repo-dir`, default this checkout), cuts the patches to the lines detection could read, checks
the cut decides the same steps, and never touches `labels.json`. A detector change that reads a new
name fails the test until the cases it touches are re-snapshotted.

### Learning from feedback

- Every stored finding's `category: title` and body are embedded (`FindingEmbedder`, wired in
  `apps/ai/src/platform/Llm.ts`, OpenRouter `/embeddings`, `openai/text-embedding-3-small`) into
  `pr_review_finding_embeddings`, keyed by finding and stamped with the model. Vectors from different models are never compared.
- A stored finding is negative when dismissed or when 👎 outnumber 👍; positive when 👍 outnumber
  👎 or a later head fixed it; otherwise it does not vote.
- In `submit_review`, after ignored paths, lenses and repeats, each new finding is compared with the
  2,000 newest voting findings: cosine ≥ 0.5 to at least three negatives and fewer than three
  positives suppresses it. It is neither stored nor posted, and `maple.pr_review.suppressed` counts
  it. Security and critical findings are never suppressed. The 0.5 bar was measured on the default
  model (same kind of comment 0.52 to 0.68, different kinds at most 0.44); re-measure on a new one.
- The pool is the organization by default; `feedbackScope` in the repository settings narrows it
  to the repository or turns the filter off (vectors are still stored, so turning it back on has
  history). No embedder, or an embedding or read failure, posts every finding.

### Conversation (`@maple`)

- `issue_comment` and `pull_request_review_comment` webhooks become `pull-request-comment` jobs only
  when a person mentions `@maple` (or the App's login) on a pull request.
- Answered for OWNER, MEMBER and COLLABORATOR, 100 answers per organization per day, once per
  comment (`pr_review_replies`). 👀 on receipt.
- Each answer is one turn of the `pr-reply` agent on `<orgId>:prr-<id>` with the review's tools,
  finishing on `submit_reply`. The thread it answers is bound on the row, never chosen by the model.
- `@maple review` reviews the head now: no debounce, drafts included, even a head already reviewed.

### Fixes (`@maple fix`)

- The reply agent stages exact `oldText` → `newText` edits with `propose_edit`. On submit they are
  applied to the files at the head and committed through the Git Data API as one commit that
  fast-forwards the pull request's branch. Never forced.
- Only for commenters with write, maintain or admin; only on the same repository's branch (never a
  fork or the default branch); never `.github/workflows` or `.git`; at most 40 edits. A branch that
  moved, or an edit that no longer applies, is reported instead of committed.

### Settings

- `GET`/`PUT /internal/integrations/github/repositories/:id/pr-review/config`: instructions, ignored
  paths, lenses, inline threshold, drafts and a per-repository daily limit. Stated in the kickoff
  and enforced on submit. Review history is `GET /internal/code-review/reviews`.
- Code Review → Settings shows the settings beside each repository's switch; Code Review → Pull
  requests lists the reviews.

### What the GitHub App needs

Permissions: `Pull requests: Read and write`, `Checks: Read and write`, `Contents: Read and write`
(for `@maple fix`; everything else works without it). Events: `Pull request`, `Issue comment`,
`Pull request review comment`. Each installation accepts new permissions once.

### Open

- Failed-check log tails in `pr_context` need `actions: read`.
- Fork pull requests use the API diff path only; the sandbox cannot fetch `refs/pull/N/head` yet.
- The eval corpus is small; widen it with `review:eval mine` before comparing models.
