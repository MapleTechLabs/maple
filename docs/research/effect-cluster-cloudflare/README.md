# Effect Cluster on Cloudflare for Maple

Research snapshot, 2026-12-13. The local prototype passed. See the [production rollout](../../pr-review-agent-plan.md#effect-cluster-rollout)
for the current defaults. It starts workflows from the existing Postgres schedule and keeps cron as a fallback.

**Start with post-merge checks in the pollers Worker.** A review waits for a deploy, then waits for enough
traffic to compare it with the previous hour. Each review has an identity, a small number of wake-ups
and a natural end. This is a useful test of durable timers before trusting them with paging. Per-source
polling has the larger potential payoff, but also more risk from fan-out and retained state.

## What changes

The [Effect adapter](https://github.com/Effect-TS/effect/blob/main/packages/platform/cloudflare/README.md)
maps each entity ID to a SQLite-backed Durable Object. Cloudflare routes the call. A persisted RPC can
carry a primary key and a future delivery time. A workflow execution gets its own object, activity
journal and alarm. No runner fleet, shard locks or pinned Postgres sessions are required.

Maple already pins Effect 4.2.1 and Alchemy 2.0.0-beta.88. Pin
[`@effect/platform-cloudflare` 4.2.1](https://www.npmjs.com/package/@effect/platform-cloudflare/v/4.2.1)
alongside Effect for a pilot. The adapter is experimental and can change in patch releases.
`AlchemyCloudflareCluster.make` in a Worker init registers four SQLite classes and supplies the cluster
services through `cluster.provide`. Alchemy manages exports, bindings and migrations. Keep the host
stable across deploys. A move to another Worker or jurisdiction can create a second copy of the state.

## Where it helps

| Work                                                                                                                                                                                                     | Decision                                                                                                                                                                        | What still belongs to Maple                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Post-merge reviews](../../../packages/backend-pr-review/src/services/pr-review/PrReviewPostMergeService.ts)                                                                                             | One workflow per merged review. Replace the five-minute search for due reviews with durable sleeps and a slower repair scan.                                                    | Detecting a deploy still needs telemetry reads. Keep the conditional report write and only let its winner post.                                               |
| [Search Console](../../../packages/backend-integrations/src/services/integrations/SearchConsoleImportService.ts) and [cost imports](../../../packages/backend-cost/src/services/cost/CostSyncService.ts) | One entity per org and source. Serialize manual and scheduled starts, wake after backoff, and advance one bounded chunk.                                                        | Keep grant checks, cursor comparisons, idempotent writes and shared vendor quotas. Per-ID serialization cannot bound concurrency across IDs.                  |
| [Alert flows](../../../packages/backend-alerting/src/services/alerts/AlertFlowRunner.ts)                                                                                                                 | Later, try a delayed wake per run. The current minute tick selects up to 100 runs with 15 seconds of slack. Compare actual wake lag and never advance early on a stale message. | Retain the [Postgres engine](../../../packages/backend-alerting/src/services/alerts/pg-workflow-engine.ts), attempt fence, cancellation and activity journal. |
| [Notification delivery](../../../packages/backend-alerting/src/services/alerts/alert-delivery-worker.ts)                                                                                                 | A destination entity could coordinate rate limits and retries across incidents.                                                                                                 | Keep the transactional outbox, suppression checks, digest grouping and provider idempotency.                                                                  |
| Existing chat and connector objects, native Cloudflare Workflows, ingest and audit queues                                                                                                                | Leave in place. These already have their own session, migration or throughput contracts.                                                                                        | A cluster queue uses one object per queue name and lacks automatic completed-row cleanup. It is a poor default for telemetry volume.                          |

The most tempting migration is alerting because it already uses `effect/workflow`. Its custom engine also
commits domain writes, step projections and the activity result together in Postgres. A crash after the
Postgres commit but before the new SQLite journal write can replay an action. Cluster deduplication
alone cannot close that gap. A full migration needs idempotent domain commands recorded in the same
transaction as their effects, plus recovery tests at that boundary. Drain existing runs on their original engine.

## Post-merge rollout checks

1. **Verify the binding on Cloudflare.** In an isolated test stage, use synthetic IDs and no customer
   credentials. Check all four class migrations, cold starts, redeploy across a pending timer, and alarm
   recovery. Keep the [pollers gate](../../../apps/pollers/src/worker.ts) on every wake, including retries.
   Non-production stages can share live org data. Keep the Worker private and use the region's
   [storage jurisdiction](../../../packages/infra/src/region.ts) from the first deployment. Verify EU
   placement separately using [Cloudflare's jurisdiction rules](https://developers.cloudflare.com/durable-objects/reference/data-location/).
2. **Check both producers.** The [merge handler](../../../packages/backend-pr-review/src/services/pr-review/PrReviewService.ts)
   and reviews completed after merge both record waiting rows. Pollers starts workflows from those rows
   during the five minutes before each deadline. Verify that repeated starts reuse the same execution
   for an organization, review, comment attempt and mode. Check the [timing rules](../../../packages/backend-pr-review/src/services/pr-review/telemetry/post-merge.ts)
   from the initial delay through missing deploys and rollup lag.
3. **Exercise fallback.** In production, active workflows and cron share one Postgres claim across
   all eligible organizations by default. Race the two drivers and verify only one can report. Check
   that a missed alarm leaves the review available to cron. With the mode set to `off`, pending
   alarms should stop at the next gate check. Leave the Durable Object classes bound.
4. **Measure before expanding.** Compare missed and duplicate reports, p95 time past due, Postgres
   queries, warehouse calls, concurrent connections, Worker CPU, object duration, alarms, SQLite writes
   and retained bytes per completed review. Include the cron scan. Investigate duplicate posts and
   unexplained decision mismatches. No production savings have been measured.

Keep DB clients inside [`withPgConnectionScope`](../../../packages/backend-platform/src/platform/pg-connection-scope.ts)
per invocation. The cluster layer lives for the isolate. Recheck latency to Hyperdrive because a Durable
Object can run elsewhere than the placed fetch handler. Preserve the [lane budgets](../../../apps/pollers/src/schedule.ts)
and cap total simultaneous work before enabling independent timers. Send IDs and deadlines only. Avoid
credentials and raw telemetry in persisted requests, activity results and errors. Establish a deletion
path for org erasure and measure mailbox retention before starting an indefinite per-source schedule.

[Alarms run at least once](https://developers.cloudflare.com/durable-objects/api/alarms/). Use persisted
messages with stable business keys, tolerate stale wakes and keep a reconciliation path. Use
`discard: true` for delayed sends so a caller does not wait on the timer. Avoid holding idle objects
awake. A `ClusterCron` still needs an external trigger to wake its seed singleton. Replacing every cron
with a singleton adds a hop and leaves the shared batch bottleneck in place.
[Cloudflare bills for requests, duration and SQLite usage](https://developers.cloudflare.com/durable-objects/platform/pricing/).

## Reproduce the local test

Run from the repo root with Bash or Zsh, Bun and Node 24. This uses a temporary install, leaving
the workspace lockfile alone.

```bash
(
  set -eu
  lab=$(mktemp -d)
  trap 'rm -rf "$lab"' EXIT
  cp docs/research/effect-cluster-cloudflare/{worker.ts,smoke.mjs} "$lab/"
  cd "$lab"
  echo '{"private":true,"type":"module"}' > package.json
  bun add --ignore-scripts --exact effect@4.2.1 @effect/platform-cloudflare@4.2.1 \
    @effect/platform-node@4.2.1 @effect/platform-bun@4.2.1 \
    alchemy@2.0.0-beta.88 @alchemy.run/cloudflare@2.0.0-beta.88 \
    @cloudflare/workers-types@5.20261207.1 miniflare@5.20261207.0 typescript@7.0.2
  ./node_modules/.bin/tsc --skipLibCheck --noEmit --module esnext --moduleResolution bundler \
    --target esnext --strict --types @cloudflare/workers-types worker.ts
  node smoke.mjs
)
```

[The fixture](worker.ts) uses the Alchemy adapter. [The test](smoke.mjs) bundles it with Alchemy's
Rolldown Worker and Durable Object bridges and runs Miniflare with Maple's compatibility date and
workerd 1.20261207.1. It submits two concurrent requests with the same key and starts a workflow.
It stops the runtime, verifies the timer is pending, restarts against the same disk with no incoming
requests, then reads the stopped runtime's SQLite files. One wake was recorded, a second site was
empty, and the workflow completed with the random value recorded before shutdown.

The test supplies the four class declarations directly. It does not evaluate a deployment plan,
test live migrations, exercise queue or singleton calls, or connect to Maple databases. It relies on
the pinned adapter's internal table names and Miniflare's disk layout. The isolated install reported
transitive peer warnings for Distilled's Effect range and Cloudflare's unenv preset. The Worker
typecheck and local runtime test passed. Recheck the patched workspace build before a live pilot.
