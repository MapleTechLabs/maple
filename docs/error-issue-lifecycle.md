# The error issue lifecycle

How an error goes from "something threw in production" to "fixed, and we checked".

This is the flow both humans and agents are meant to follow. If you are changing anything under
`packages/backend-errors/src/services/errors/`, this page is the contract you are changing.

## The pieces

| Thing         | Where it lives                                              | What it is                                                           |
| ------------- | ----------------------------------------------------------- | -------------------------------------------------------------------- |
| Occurrence    | ClickHouse / Tinybird                                       | One exception, one row. Never mutated.                               |
| Fingerprint   | `cityHash64(org, service, type, frames, message signature)` | The identity of an error _class_.                                    |
| User key      | `maple.fingerprint` span or exception-event attribute       | Replaces the fingerprint (`{{default}} x` extends it with `x`).      |
| Grouping key  | `error_grouping_keys`                                       | Computed by the tick per hash; hashes sharing one are one issue.     |
| Candidate     | `error_fingerprint_candidates`                              | A fingerprint seen, but not yet promoted (only past the day budget). |
| **Issue**     | `error_issues`                                              | The durable, assignable record. Owns its fingerprint.                |
| Alias         | `error_issue_fingerprints`                                  | More fingerprints an issue owns, merged or re-keyed.                 |
| Incident      | `error_incidents`                                           | A time-bounded flare-up _under_ an issue.                            |
| Investigation | `investigations`                                            | One AI diagnostic run. Zero or more per issue.                       |
| Verification  | `error_issue_verifications`                                 | One post-merge "did that actually work?" check.                      |

The type and stack come from the first OTel `exception` event; the message is the span's
status message, else that event's. Only spans missing both fall back to `exception.*` span
attributes, then `error.type` / `error.message`. A span with no message or stack, and no
type beyond a status code (`500`, `_OTHER`), is keyed and titled by its span
(`POST /queue/run (no exception)`, `GET /orders (500)`), and is `Unknown Error` only when
the span has no name either. Such an error has no previous hash: the hash every one of
them shared was a bucket, so they open as their own issues and the bucket goes quiet. The
SQL in `error_events_mv`
(`packages/domain/src/tinybird/materializations.ts`) owns this precedence.

In Maple's own org (`MAPLE_INTERNAL_ORG_ID`), an error that only pull request previews (`pr-<n>`)
saw opens no issue; one that already has an issue counts towards it as usual. Every other org's
previews are treated as any environment.

**An incident is a flare-up. An issue is the bug.** An issue can flare up ten times; it gets
fixed once.

## The flow

```
        occurrences
             │
             ▼
     ┌───────────────┐   promoted at once while the org has opened fewer than
     │   candidate   │   EarlyPromotionsPerDay (10) error issues in a day;
     └───────┬───────┘   past that, held until PROMOTION_MIN_OCCURRENCES (3),
             │           notifying nobody, pruned after 7 days unseen.
             │           Held rows are reconsidered only when seen again,
             │           not when budget frees up; ties go oldest first
             ▼
         ┌────────┐        the errors tick opens an incident and notifies
         │ triage │◄────┐  per the org's error notification policy
         └───┬────┘     │
             │          │  snooze expiry
   AI investigation     │
   (if the org enabled it)
             │          │
             ▼          │
        ┌─────────┐     │
        │  todo   │─────┤
        └────┬────┘     │
             ▼          │
      ┌─────────────┐   │
      │ in_progress │───┤   claimed: one lease, so two agents can't both fix it
      └──────┬──────┘   │
             ▼          │
       ┌───────────┐    │
       │ in_review │    │   a fix is proposed, a PR is attached
       └─────┬─────┘    │
             │ PR merges│
             ▼          │
       ┌───────────┐    │
       │ verifying │    │   nobody acts. Maple watches for a window sized by
       └─────┬─────┘    │   the issue's severity and its own pre-merge rate
             │          │
    ┌────────┼────────┐ │
    ▼        ▼        ▼ │
 verified  not_fixed  inconclusive
    │        │          │
    │        └──────────┴──► back to in_progress / in_review
    ▼
 ┌──────┐   low/medium/untriaged: closed automatically.
 │ done │   high/critical: the verdict is posted, a human closes it.
 └──┬───┘
    │ an occurrence from a build that postdates the fix
    ▼
┌───────────┐
│ regressed │  NOT `triage`. The issue remembers it was fixed once, so the
└───────────┘  next person doesn't fix the same bug a second time
```

**Why the budget, not a flat threshold.** The first thing a trial user does is throw one error
and look for it, so a single occurrence has to become an issue. The threshold exists because one
unapplied migration once minted 2,531 issues in three days. The budget keeps both: the count is of
error issues the org opened in the rolling last day (`error_issues_org_kind_created_idx`), it is
only read when a below-threshold fingerprint is waiting, and a window with more one-offs than the
budget promotes the oldest ones. A storm spends the budget in one window and everything after it
waits for the threshold, so it adds at most 10 one-off issues a day. Each early-promoted issue opens a
`first_seen` incident like any other, so for an org with auto-investigation on it can also start
up to that many extra triage passes a day, still inside the daily triage budget. An org with any
issue is scanned every tick (`withState` in `ErrorsService.runTick`), so a trial org's first error
now keeps it on the per-minute scan until retention clears the issue.

The notification policy's `minOccurrenceCount` is compared with the count an incident opens
with. An early-promoted issue opens with its real count (often 1), so the policy applies as set;
past the budget a promoted issue opens with at least `PROMOTION_MIN_OCCURRENCES` (3), and values of
3 or less only matter for later incidents on the issue: a regression, or a new `first_seen` incident
after an earlier one auto-resolved, which can open with a single occurrence. Policy writes run in one transaction under the per-org advisory lock
that destination deletes take, and reject destinations the org does not own.

`cancelled` and `wontfix` are the exits off to the side. `wontfix` takes an optional `snoozeUntil`
and wakes back into `triage` when it expires.

## Who owns which edge

Three actors move issues:

- **Humans and agents** move an issue through the states that record an _intention_: `triage`,
  `todo`, `in_progress`, `in_review`, `done`, `cancelled`, `wontfix`.
- **The errors tick** (every minute) owns `regressed`. It records an _observation_: this error
  fired from a build that was not running when it was resolved. It would overwrite any human
  claim to the contrary on its next pass.
- **The verification tick** (every minute) owns `verifying` and the exit from it.

`regressed` and `verifying` are therefore in `MACHINE_OWNED_WORKFLOW_STATES`: legal edges in
`WORKFLOW_TRANSITIONS` because the ticks travel them, but filtered out of every surface that lets
somebody _choose_ a state: the web state picker, the bulk bar, and the `transition_error_issue`
MCP tool, which rejects them with an explanation. That tool also takes `triage`/`todo`/`regressed`
to `in_review` as two recorded moves, claiming the issue (`in_progress`) first, since a fix is
proposed by whoever holds it; the table itself keeps `in_review` reachable only from `in_progress`.

The source of truth is `WORKFLOW_TRANSITIONS` in
`packages/domain/src/http/errors.ts`. The moves Maple makes by itself (a fixed issue regressing, a snooze waking)
and the snooze rule they share (`snoozeHolds`, `issueReopenFor`) live in
`packages/domain/src/error-issue-lifecycle.ts`, whose tests hold every one of them to an edge of
that table. The MCP tool description is rendered from it at registration
time by `describeWorkflowTransitions()`, so the rules an agent is told can never drift from the
rules the server enforces.

## Where the AI enters

There are **three** places, each with a different job.

### 1. Auto-investigation on a new incident

Off by default; an admin opts in per org (`ai_triage_settings`). When an incident opens (first-seen
or regression), `maybeEnqueueTriage` starts an investigation, subject to a daily budget in runs and
in model passes (`maxRunsPerDay`, `maxPassesPerDay`; one investigation is one pass).

Three gates stand between an open incident and that pass, cheapest first, and every refusal lands
on the `AiTriageEnqueue.maybeStartInvestigation` span as `maple.investigation.start_result`:

1. **The issue's own history** (`evaluateIssueGate`, no model). An issue past `triage`/`regressed`
   is somebody's already; one diagnosed within the last week (a day for alerts) is
   answered already, unless the incident is a `regression`; a pass still under way answers for
   this flare-up too. This is where the repeats die: an error incident auto-resolves after thirty
   quiet minutes and the next occurrence opens a fresh one, so an issue firing on a retry cadence
   opened 83 incidents in five days and was diagnosed, identically, on fifteen of them.
2. **The decision model** (`IncidentClassifier` → maple-ai's `POST /internal/triage/classify`,
   Clef on Workers AI). It answers what the incident is (`investigate` / `monitor` / `noise`),
   how bad, whether a customer noticed, and whether one of the service's recent diagnoses already
   explains it. `evaluateIncidentGate` skips confident noise (`noise`) and confident matches
   (`covered_by_prior`), never anything the detector called `high` or `critical`, and only ever
   raises the severity the run is seeded with. A skipped noise incident labels its issue's
   severity if nobody had, without escalating. No verdict (no binding, no token, a failed or
   slow call) always reads as investigate. A broken classifier must not become a policy of
   dropping incidents.
3. **The daily budget**, judged by the severity the classifier settled on, so the reserve for
   `high`/`critical` is reachable by an incident the detector left unclassified.

A manual start (`force`) passes the first two; the quota still applies.

The run is one turn of the investigate agent on the investigation's `ChatSession` Durable Object:
it gathers the evidence, tests the rival explanations itself, and closes on `submit_diagnosis`. A
pass that stops in prose or dies on a model error gets one close-out turn over its own tool
transcript; a pass that still files nothing is marked `failed` with `no_diagnosis`. The report's
`ruledOut` records the explanations it tested and dropped, which makes a conclusion readable a
week later. (Until 2026-09 this was a planner → hypothesis lanes → validator workflow;
the handoffs lost the evidence and most passes never reached a verdict.)

The result lands back on the issue as an `ai_triage` timeline event plus an applied severity.
Severity is what escalates, so an AI-set severity can page people (`issue_escalations`), gated on
the run's own confidence.

### 2. An agent working the issue over MCP

An external coding agent claims an issue, reads its timeline, fixes the bug, and attaches a PR.
The lease is what keeps two agents off the same bug; it renews on every action and is dropped when
the issue closes.

**Doing the work takes the claim.** `propose_fix` and a transition to `in_progress` both acquire
the lease. This fixes the flow's worst failure. For as long as claiming was a separate step an agent was merely _told_ to take, it was
never taken once: across 50 live issues in the internal org every `lease_holder` was null, and the
most common MCP error in the org was `Illegal transition from 'triage' to 'in_review'`, which is
`propose_fix` being rejected on an issue nobody had claimed. Agents responded by hand-walking
`transition_error_issue` instead, which "worked" and left the lease empty. A guarantee that depends
on an agent reading a rule is not a guarantee.

The agent-facing map of this flow lives in the `maple://instructions` MCP resource
(`apps/ai/src/mcp/resources/instructions.ts`), and the
error-issue tasks in `apps/ai/src/evals/tools/tasks.ts` check a real model still picks these tools. Keep both in sync with
this page.

### 3. Post-merge verification

When a linked PR merges, the issue moves to `verifying` and a window opens. Its length comes from
the issue's severity band and its own pre-merge occurrence rate, so it is six hours for a noisy
error and days for a rare one.

When the window closes, the tick reads the warehouse first. **The deterministic evidence decides
most cases**: occurrences are split against `baselineVersionsJson`, a snapshot of the builds the
issue had been seen from at merge time. An occurrence from a build already in that set is an old
client still in the wild; one from a build absent from it is the fix demonstrably not working, and
that alone refutes the fix without asking an agent anything.

Only a _clean_ window goes to an agent, and it is asked the inverted question: "find anything
that contradicts this fix holding". That explains the mapping in
`verdictFromInvestigationStatus`, which reads backwards until you hold that question. An agent
that _establishes_ a cause means `not_fixed`, and an agent that finds nothing means `verified`.

An inconclusive verdict re-arms exactly one longer window and then gives up, so an issue can never
loop in verification without a human ever seeing it.

## Rules worth not re-deriving

- **Every state write is guarded on the state it was decided from.** `applyTransition` and the
  alert/integration reopen go through `transitionRow`
  (`packages/backend-platform/src/platform/transition-row.ts`): the UPDATE carries
  `workflow_state IN (<what was read>)`, so a concurrent move wins and the late writer gets a 409.
  The errors tick's regression carries the same guard in its own bulk UPDATE (`applyRegressions`
  in `error-tick-persistence.ts`, `workflow_state = 'done'`) and skips the rows it lost. A fixed
  alert or integration issue that fires again lands in `regressed` too, never `triage`.
- **A pull request link is verified once.** GitHub reports `merged: true` on every event after the
  merge, so a later edit or a redelivery must not reopen a settled check. The guard is on the link
  row, so unlinking a PR and linking it again is a new link and verifies again.
- **A link's PR state only moves forward.** Webhooks and attach both write through
  `applyPullRequestState`: `merged` is final, and a view older than the stored provider
  `updated_at` is dropped, so a late `closed` or a summary read before the merge changes nothing.
- **One verification row cannot starve the rest.** The tick reads due rows least recently
  touched first. A row whose issue or link is gone is settled as `abandoned`. One whose
  occurrences cannot be read is touched and goes to the back of the queue with its window
  unchanged: it stays `waiting` for as long as its org's warehouse keeps failing, and is tried
  again when its turn comes round, but it no longer sits ahead of rows that can be judged.
- **Retention deletes an issue's children by issue id.** There are no FK cascades. Incidents,
  evaluator state, events, aliases, pull request links, verifications and escalations go with the
  issue. Investigations stay: each keys a chat session whose storage only `apps/ai` can release.
  Notification outbox rows in a terminal status are pruned after 30 days.

- **Never make the claim a step an agent has to remember.** Any new tool that starts work on an
  issue takes the lease itself. See above for what happened when it did not.
- **An issue with a linked PR should not be closed by hand.** The merge opens the verification
  window and the verdict closes it. Closing early throws the check away.
- **`verified` does not always mean closed.** Low, medium and untriaged issues auto-close; high and
  critical get the verdict posted and wait for a human. The cost of a wrong auto-close scales with
  severity; the value of saving a click does not.
- **A regression is not a new bug.** `lastResolvedAt`, `regressionCount` and the `regressed` state
  exist so that the second person to pick up an issue knows it was fixed once already.
- **Versions are compared by membership, never by ordering.** `maple-cli` reports semver and the
  Workers report git SHAs; "newer than the fix" is not a question those strings can answer.
- **Severity has three sources with a precedence**: manual > ai > detector (`IssueSeveritySource`).
- **Every change that moves a fingerprint bumps `FINGERPRINT_VERSION`.** A bump keeps issues:
  while it settles, `error_fingerprint_lineage` records each new hash's previous one and the tick
  re-keys the issue onto it. `fingerprint-version.test.ts` fails when the hash inputs move
  without a bump. The views compute the previous version's hash from the `PREVIOUS_*` rules in
  `fingerprint.ts`: a bump first resets those to the rules it replaces, then adds its own.
  Where a bump folds several old issues into one hash, the tick merges them and keeps the one
  being worked. Their old hashes need not arrive together: every tick checks each new hash's
  current owner against the owners of its previous hashes, so an old issue that shows up in a
  later tick, or a new hash that opened its own issue while lineage could not be read, is folded
  then. Once they agree the check writes nothing. Two issues a bump folded share one hash, so
  unmerging them does not hold: the next tick folds them again. A bump that splits a hash does
  not split an issue that already exists: every new hash whose previous hash has an owner joins
  that owner, so only errors first seen after the bump get the finer grouping. The error-spike detector
  adds to a re-keyed hash's 7 day baseline the history of its previous hashes, read from
  lineage, so it is judged against its history and not against the hours since the bump.
- **The grouping key merges hashes after the warehouse made them, never splits one.** The hash is
  deliberately fine (throw site plus message), so one bug used to open an issue per bundle chunk,
  install root or caller. The first time the tick sees a hash it reads one sample event and its
  span (`errorGroupingSamplesQuery`, `errorGroupingSpansQuery`), computes `groupingKey`
  (`packages/domain/src/tinybird/grouping.ts`) and stores it in `error_grouping_keys`. Hashes
  sharing a key go through the bump path above: a new hash joins the issue its siblings belong to
  (a `group` alias, no new incident), issues the key unites are folded into the one being worked,
  and new hashes sharing a key in one window open one issue. A sample whose span cannot be read is
  left unkeyed, because its `maple.fingerprint` is unknown. Unmerging pins the issue's hashes
  (`pinned`), so the tick never groups them again. A key change bumps `GROUPING_KEY_VERSION`, and
  stored keys are recomputed as their hashes recur, never-keyed hashes first. A key never folds a
  settled issue (`wontfix`, `done`, `cancelled`): a new hash joins the busiest live sibling instead,
  and a pin carries over a version bump to the new hash. Measured with `errors:replay --labels` on
  two weeks of production errors from 32 orgs, blind-labelled: issues fell 9.7% and 8.9%, and 91%
  of the merges it adds are one bug. Keying on a cause chain's root type and keeping the first named
  caller for every error were measured too and lowered F1, so they are not in it.
  A minified browser bundle renames functions and content-hashed files every deploy, so where the
  host binds the source map bucket, a key that reads frames (`frames`, `type-function`) is computed
  from the stack mapped through the org's source maps instead: the in-app frames' original file and
  function, never a line or column (rule `source-mapped`). A frame with no recovered function name
  reads as its file plus its original source line's text (ends trimmed, inner text verbatim, so a
  formatting-only edit of the throw line can split the issue); one with neither keeps the raw key, so two
  throw sites in one file never share a key on the file alone. A stack that maps nothing keys exactly
  as before, and every rule above frames (custom keys, org rules, chunk loads, type and message)
  keeps its priority. Whether the org has any map is part of `config_digest`, so its first upload
  re-keys its keys once; a sample whose build registered debug ids waits for its map (one hour from
  first sighting) even before the org has any. Known limit: in an org that already has maps, a hash
  whose map arrives after that hour keeps the raw key it was given; uploads do not re-key it, so
  it joins its release's mapped issue only if that key matches. Upload maps in the deploy step.
  A stored key is never replaced while its map is pending, its lookup failed, or the mapped stack
  gives no identity (no name, no source text); an unmapped throw site never keys on its callers.
- **Org grouping rules and detaching.** An org can add rules without a deploy
  (`packages/domain/src/tinybird/grouping-rules.ts`, `PUT /grouping-rules`, needs
  `error_policy:manage`): `merge` joins every error matching its globs into one issue per service,
  `library-frames` and `app-frames` change which frames the key reads. Rules only merge. A change
  makes every stored key stale (`config_digest`), so keys are recomputed as hashes recur; folds
  already made stay. A fingerprint the key joined (`group` alias) can be detached from the issue
  page or MCP (`detach_error_fingerprint`): the alias goes, the hash is pinned, and its next
  occurrence opens its own issue. Merged-in hashes come back by unmerging instead.
  `GET /issues/:id/similar` suggests open issues of the same service and type whose messages share
  at least half their words; suggestions only, never merges.
- **Merging moves fingerprints, not history.** A merged issue is archived with
  `merged_into_issue_id`, and its hashes become aliases of the kept issue
  (`error_issue_fingerprints`), so the tick lands their next occurrences there. Its timeline, PRs
  and investigations stay on it, and its open incident is closed without a notification. Unmerge
  hands the hashes back; the occurrences that landed on the kept issue meanwhile stay there. A
  merged `wontfix` issue's hashes are no longer suppressed: they land on the kept issue.

## The files

| Concern                                 | File                                                                                                                    |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| State machine, transitions, labels      | `packages/domain/src/http/errors.ts`                                                                                    |
| Verification windows, verdicts          | `packages/domain/src/http/fix-verification.ts`                                                                          |
| Transitions, leases, timeline events    | `packages/backend-errors/src/services/errors/ErrorIssueWorkflowService.ts`                                              |
| Merging and unmerging issues            | `packages/backend-errors/src/services/errors/ErrorIssueMergeService.ts`                                                 |
| Grouping keys (which hashes are one)    | `packages/domain/src/tinybird/grouping.ts`, `packages/backend-errors/src/services/errors/grouping-keys.ts`              |
| Org rules, why-grouped, similar issues  | `packages/domain/src/tinybird/grouping-rules.ts`, `packages/backend-errors/src/services/errors/ErrorGroupingService.ts` |
| The errors tick (incidents, regression) | `packages/backend-errors/src/services/errors/error-tick-persistence.ts`                                                 |
| Starting an investigation               | `packages/backend-errors/src/services/errors/ai-triage-enqueue.ts`                                                      |
| The gates in front of it                | `packages/backend-errors/src/services/errors/investigation-gate.ts`, `IncidentClassifier.ts`, `apps/ai/src/triage/`     |
| The investigate agent and its close-out | `apps/ai/src/chat/turn-runner.ts`, `apps/ai/src/chat/prompts.ts`                                                        |
| Writing a diagnosis back                | `packages/backend-errors/src/services/errors/apply-diagnosis.ts`                                                        |
| PR links and verification windows       | `packages/backend-errors/src/services/errors/IssueFixVerificationService.ts`                                            |
| The verification tick                   | `packages/backend-errors/src/services/errors/FixVerificationTickService.ts`                                             |
| What agents are told                    | `apps/ai/src/mcp/resources/instructions.ts`                                                                             |

## Testing it locally

- **Seed exceptions:** `bun run seed:demo:env`, then `MAPLE_DEV_ENV_FILE=.env.screenshots bun dev api web ingest alerting`
  and `bun run seed:demo -- --reset --follow`. The alerting Worker skips its crons off production unless
  `MAPLE_ALERTING_ALLOW_NONPROD=1` is set (the screenshot env sets it).
- **Run the tick now:** `bun run errors:tick` fires the alerting minute cron once instead of waiting
  for it. That cron runs the alert and escalation lanes too, not only the errors tick and fix
  verification, so alert rules evaluate (and may notify) on the same fire. `--url` targets a branch stack's `<branch>.alerting.localhost`.
- **Measure a grouping change before shipping it:** `bun run errors:replay -- --file <sample>` groups
  a sample of real error events as production does (hash, then grouping key) and with the proposal in
  `scripts/errors-replay/candidate.ts`, checks the TS mirror is in parity with production's hashes, and
  lists the largest merges to read for false positives. Fewer issues is not better on its own: draw
  pairs (`--draw`, and `--changed` for the pairs the proposal decides differently), have them labelled
  "same bug or not" blind, by raters who never see which grouping put a pair where, and score
  precision, recall and F1 with `--labels`. Check the winner on a second week it was not tuned on. The
  script header has the export query; samples and labels hold customer data and stay out of the repo.
- **The list without a backend:** `/lab/errors` renders the real list view over fixtures.
