# Deployments from Alchemy: topology and releases

For the implemented workflow and local demos, see [Deployment verification](deployment-verification.md).

Original plan written 2026-12-04 against alchemy `2.0.0-beta.84` and
`@maple-dev/alchemy` 0.8.3.

## Why

An Alchemy stack already knows what Maple guesses at:

- **The declared graph.** Each resource record (`alchemy/src/State/ResourceState.ts`) has its type,
  FQN, logical id, `attr` (physical names, ARNs, URLs), `downstream` and `bindings` (a Worker bound
  to a Hyperdrive, an R2 bucket, a queue, a Durable Object).
- **The service name.** Alchemy's default exporter sets `service.name` to the Worker or Lambda
  physical name and adds `alchemy.stack` and `alchemy.stage` (`TelemetryRuntime.ts`).
- **Ownership on cloud resources.** `alchemy::stack`, `alchemy::stage`, `alchemy::id` tags
  (`Tags.ts`).
- **When a deploy happened and what it changed.**

Maple infers the same things today: Hyperdrive to PlanetScale by name
(`packages/views/src/service-map/graph/service-map-hyperdrive.ts`), cost to service through links
a user writes by hand (`CostServiceLink`, `packages/domain/src/cost.ts`), and a release as the
moment a commit SHA first shows up in spans (`packages/query-engine/src/ch/queries/releases.ts`).

A **deployment record** is one deploy of one stack and stage: when it ran, the release it shipped,
who or what ran it, a sanitized snapshot of the resource graph, and the diff from the previous
snapshot. Topology and release data are the same upload.

## Rule: nothing changes for an org that sends none

- No change to ingest, the trace tables or the span pipeline. New Postgres tables only, additive
  migration.
- Every consumer is a decoration layer that reads deployments only when the org has one. The
  service map learns "has deployments" from the same bundle request, so an org without them pays
  no extra query (the mistake `service-map-architecture.md` records for the Cloudflare and
  PlanetScale layers).
- Inferred matching stays as the fallback. Declared data wins only where it exists, and a link a
  user wrote always beats a generated one.
- Opt-in on the client: nothing uploads unless the user adds the resource or the CLI step, and both
  do nothing without an API key, the same as `Maple.SourceMaps`.
- Removing the resource deletes nothing in Maple, the same as `Maple.SourceMaps`: past releases keep
  their records. Records expire on retention: each new record deletes the org's records older than
  90 days and its stack and stage's records beyond the newest 200.

## Two ways in, like source maps

Source maps have a CLI (`maple sourcemaps upload`) and an Alchemy resource (`Maple.SourceMaps`).
Deployments get the same pair.

### 1. CLI release markers, for any deploy

```bash
maple deployments record --stack my-app --stage prd --service my-api --release "$GITHUB_SHA"
```

The CLI records a release only (`--service`, `--release`, `--environment`), which gives **release
markers to every Maple user**, not only Alchemy users. It never reads Alchemy state: an earlier
`--from alchemy --file` path was removed because it wrote the full state, secrets included, to disk
in CI, and read it after Alchemy's lease was released, so it could capture a later deploy's state.
The wrapped state store below is the only Alchemy path.

CI metadata (run URL, actor, branch) is read from the standard CI env vars when present.

### 2. Wrapped state store (built)

```typescript
state: Maple.recordDeploys(Cloudflare.state(), { environment: "production" })
```

A resource could not run after every other resource, but the state store sees the whole deploy.
`recordDeploys` wraps the stack's store: every call goes to the real store unchanged, and the
wrapper notes which stacks and stages were written. When the store's scope closes (the end of the
run) it reads those stages back, builds the snapshot with the same allowlist the CLI uses, and posts
it. The outcome is `failed` when the run failed or any resource is left part way.

- `setOutput` is not the success signal: Alchemy only calls it for stacks that declare outputs.
- Not recorded: runs that only read (plan, state commands), `alchemy dev` (`AlchemyContext.dev`),
  rows written in local provider mode, and destroys (`deleteStack`).
- A run that changes nothing writes nothing, so it is not recorded. Use the CLI for a release
  marker on a deploy with no infrastructure change.
- Maple is never in the deploy's path: no key, a timeout (15s) or an API error is a warning.
- Checked end to end with the real `alchemy deploy` against the local sandbox: a succeeded deploy,
  a failed one (a provider that fails on purpose, recorded with the resource left `creating`), and
  a destroy (not recorded); the stored record held neither of the stack's two random secrets.

A hosted state store (Maple as the store itself) was considered and rejected: Maple would sit in
every deploy's path and hold full state, props and outputs included.

### Telemetry stamp (independent, small)

`Maple.Telemetry` (`packages/alchemy-maple/src/Telemetry.ts`) binds `MAPLE_*` env already. It also
binds the resource's FQN, stack and stage, and the SDK writes them as `alchemy.fqn`,
`alchemy.stack`, `alchemy.stage` resource attributes. Spans then join to a resource exactly instead
of by name. New attributes only, low cardinality (one value per Worker).

## Snapshot: what leaves the user's machine

Sanitized on the client, checked again on the server.

- Kept: type, FQN, logical id, status, `downstream`, bindings (target FQN and binding kind), and from
  `attr` only an allowlist of identity keys (`name`, `id`, `arn`, `url`, `scriptName`,
  `databaseName`, per known type).
- Dropped: `props` entirely, every other `attr` key. `attr` can carry secrets (`Maple.ApiKey`
  keeps its secret there).
- Versioned (`v: 1`) and decoded by an Effect Schema. Unknown resource types are kept as generic
  nodes. Alchemy 2 is still beta and its state shape moves (older rows have no `kind`), so parsing
  is tolerant and the CLI states which Alchemy versions it was tested against.
- Caps: 2000 resources, 10000 edges and 1 MB of snapshot JSON, rejected with a 400 that says which.

Test: a fixture stack containing `Maple.ApiKey` and `Maple.IngestKeys`; the uploaded body contains
no secret value.

## Server

- `POST /api/v2/deployments`, new permission `deployments:write`, API key scope the same. Idempotent
  on `(org, stack, stage, snapshot digest, release)`.
- Postgres: `deployments` (org, stack, stage, release, environment, source, CI metadata, started
  and finished times, snapshot jsonb, diff jsonb computed on insert against the previous record for
  that stack and stage). Small row counts, so jsonb and in-memory resolution are enough; no
  warehouse table.
- Resolution of resource to `service.name`, first match wins: a span's `alchemy.fqn`, the Worker or
  Lambda physical name equal to a service name, then a user link. Unresolved resources stay
  infrastructure nodes.
- CI chores this trips (from earlier new-table work): `ORG_SCOPED_TABLES`, openapi path list,
  `ios:openapi`, `gen:anticipated-errors`.

## What it feeds

**Releases.** Today a release starts when its SHA first appears in spans. A deployment adds the
real deploy time, stage, who ran it, CI link and the infra diff ("replaced Hyperdrive `db`, updated
3 Workers"). Rollout reads from data Maple already has: after the deploy finishes, the share of
traffic on the new `service.version` over time, and the gap until the old one drains. Before and
after error rate and p95 per service, anchored on the deploy time instead of first sighting.
Deploy markers on charts.

**Service map.** A "declared" contribution layer (`buildFlowElements` already takes
`{ nodes, edges, decorations }`): binding edges drawn even when idle, marked declared versus
observed. A declared edge with no traffic is a finding; traffic with no declared edge is too.

**Investigations.** The agent gets "recent deployments for these services" as context, so a spike
right after a deploy that replaced a database binding is named as such.

**Cost.** Physical names, ARNs and the `alchemy::id` tag generate cost-to-service links under the
user's own.

**Audit.** Declared resources that never appear in telemetry, for `maple-audit` and cost
recommendations.

## Phases

0. **Spike, no code shipped.** Dump Maple's own prd state, sanitize it by hand, draw it next to
   today's service map. Decides whether the graph adds enough edges to be worth it.
1. **Record.** Snapshot schema, endpoint, table, `maple deployments record` (release-only and
   `recordDeploys`). Run it in Maple's own deploy workflow. Behind the `deployments` rollout flag.
2. **Releases UI.** Deploy time, infra diff, rollout share, before and after. Hidden for orgs with
   no deployments.
3. **Service map declared layer.** Replaces name matching where declared data exists.
4. **Telemetry stamp + cost links.** `alchemy.fqn` from `Maple.Telemetry`; generated cost links.
5. **Investigations context, `Maple.Deployment` resource** once the ordering question is settled.
6. **Other sources.** The snapshot format is not Alchemy-specific: Terraform and Pulumi state map
   onto it, which is a far larger audience.

## Phase 0 results (2026-12-04, Maple `maple/prd`)

Read with `alchemy state read maple/prd --recursive --backend cloudflare` (alchemy beta.87; the
beta.84 CLI refuses the v8 store and offers to bootstrap it, which must not be accepted against
prd). 135 records, 134 resources across 57 types, 500 KB raw.

- **Sanitized snapshot is 44 KB**, 134 nodes, 55 runtime edges plus 220 deploy-time `downstream`
  edges (mostly IAM, DNS, networking: keep them, hide them by default).
- **The allowlist is required.** `attr` holds real secrets: `Alchemy.KeyPair.privateKey`,
  `Alchemy.Random.text`, `Cloudflare.ApiToken.AccountApiToken.value`,
  `Planetscale.PostgresRole.password` and `connectionUrl`. Worker `plain_text` bindings hold config
  values. None reach the snapshot; values that do repeat in it are URLs, names and account ids in
  ARNs.
- **Declared edges the map lacks:** `maple-api → maple-ai` (service binding and `ChatSession` DO),
  both `→ maple-sandbox` edges, four Workers on the `ChatSession` DO, 7 queues with producer and
  consumer, 10 R2 bindings, 3 KV, 2 workflows, 5 Hyperdrive bindings. Observed and declared agree
  on `maple-web-worker → maple-api` and `alerting → maple-ai`.
- **Name matching is unsafe.** Physical name equals `service.name` for 5 of 16 compute resources,
  and one of the 5 is wrong: Worker `maple-web` matches the browser service, the Worker reports as
  `maple-web-worker`. Logical id adds 6. Unresolved: `ingest-ec2` (reports `ingest`), `electric`,
  `otel-collector`, `sandbox`, `local-ui`. So the telemetry stamp (`alchemy.fqn` on spans) moves
  from phase 4 into phase 1, and resolution without it is a suggestion the user confirms, never
  automatic.
- **Hyperdrive is a ref, not owned** (`refMapleDbHyperdrives`), so it is absent from state. The
  binding's `id` resolves through Maple's existing Hyperdrive inventory instead.
- **Release fields exist per Worker:** `versionId` and `deploymentId` in `attr`, which a
  deployment record can carry for gradual rollouts.
- Stages map to environments directly: `prd`, `prd-eu`, `stg`, `pr-<n>`.

Spike code (scratch, not committed): a sanitizer with a leak check that searches the output for
every non-identity value, and a read-only Maple MCP caller for the observed map.

## Phase 1 prototype (2026-12-04, uncommitted)

Built after a review that changed the design: diffs are computed when read (not frozen on insert),
no digest dedupe (it hid rollbacks; a CI run key dedupes retries instead), failed deploys are
recorded with what they left part way, the server schema is closed (an `ids` key outside the
allowlist is a 400, as is any unknown top-level field), recording needs `deployments:record`
(engineer and admin) and reading `deployments:read` (every role, analyst included, since `ids`
carries only names and ids), every endpoint sits behind the `deployments` rollout flag, records
carry the recorder's `started_at` and `finished_at` beside the arrival time, and the declared
`service.name` travels in the snapshot (`Maple.Telemetry` binds `MAPLE_SERVICE_NAME`, `--map
fqn=service` covers the rest) instead of an `alchemy.fqn` span attribute.

Pieces: `@maple/domain/deployments` (schema, sanitizer, diff), `deployments` table, `/v2/deployments`
(record, list, get), `maple deployments record|list|show`, `apps/api/scripts/deployments-local.ts`.

Try it locally (no Docker or Clerk; real routes, auth and service on an embedded Postgres):

```bash
bun run --cwd apps/api deployments:local          # prints MAPLE_API_URL / MAPLE_API_TOKEN
# point a stack's recordDeploys at it (MAPLE_API_URL, MAPLE_API_KEY), then alchemy deploy
maple deployments record --stack <stack> --stage <stage> --service <service> --dry-run
maple deployments list
maple deployments show <depl_id>
```

Not yet: a reader in the dashboard (deploy markers on the releases page), the `Maple.Deployment`
Alchemy resource, and lint (`prefer-effect-*` style rules) on the new files.

## Open questions

- Ordering for the Alchemy resource (see above): do we ask Alchemy for a post-apply hook?
- Name: `deployments` (what happened) or `releases` (what shipped). The plan uses deployments for
  the record and keeps releases as the page.
- Does release-only recording via CLI go in phase 1 for non-Alchemy users? Recommended: yes, it
  is the cheapest part and the widest reach.
