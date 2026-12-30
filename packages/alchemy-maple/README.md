# @maple-dev/alchemy

[Alchemy](https://alchemy.run) provider for [Maple](https://maple.dev) resources. Declare Maple dashboards, alerting, on-call, SLOs, uptime monitors, status pages, ingest configuration and API keys in your `alchemy.run.ts` — right next to the infrastructure they observe.

```bash
npm install @maple-dev/alchemy alchemy @alchemy.run/cloudflare effect
```

`alchemy` and `effect` are peer dependencies — this release is built and tested against
`alchemy@2.0.0-beta.80` and `effect@4.0.0`, the minimum supported versions.

The examples import Cloudflare from `@alchemy.run/cloudflare`, its own package since
`alchemy@2.0.0-beta.84`. On an older Alchemy, import it from `alchemy/Cloudflare`.

## Usage

```typescript
import * as Alchemy from "alchemy"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Maple from "@maple-dev/alchemy"
import { Effect, Layer } from "effect"

export default Alchemy.Stack(
	"my-app",
	{
		providers: Layer.mergeAll(Cloudflare.providers(), Maple.providers()),
		state: Cloudflare.state(),
	},
	Effect.gen(function* () {
		// A notification channel…
		const oncall = yield* Maple.AlertDestination("oncall", {
			type: "pagerduty",
			name: "On-call PagerDuty",
			integration_key: process.env.PAGERDUTY_ROUTING_KEY!,
		})

		// …an alert rule that delivers to it (dependency resolved automatically)…
		yield* Maple.AlertRule("checkout-errors", {
			name: "Checkout error rate",
			severity: "critical",
			signal_type: "error_rate",
			comparator: "gt",
			threshold: 0.05, // error rates are 0–1 ratios
			window_minutes: 5,
			destination_ids: [oncall.destinationId],
		})

		// …a dashboard…
		yield* Maple.Dashboard("service-health", {
			name: "Service health",
			tags: ["golden-signals"],
			time_range: { type: "relative", value: "12h" },
		})

		// …a scoped API key (secret captured once, kept in Alchemy state)…
		const key = yield* Maple.ApiKey("ci", {
			name: "ci-pipeline",
			scopes: ["dashboards:write"],
		})

		// …and your org's ingest keys as outputs for other resources.
		const ingest = yield* Maple.IngestKeys("ingest")
		// e.g. env: { MAPLE_INGEST_KEY: ingest.privateKey }
	}),
)
```

```bash
MAPLE_API_KEY=maple_ak_… alchemy deploy
```

## Authentication

Set `MAPLE_API_KEY` to a Maple API key (create one in the Maple dashboard, or with this provider). Requirements:

- **Dashboards** need the `dashboards:write` scope.
- **Alert rules, destinations, escalation chains, on-call schedules & maintenance windows** need `alerts:write` **and** an engineer's or admin's key.
- **Uptime monitors** need `uptime_monitors:write`, **SLOs** `slos:write`.
- **Sources** need `sources:write`, **ingest rules** `ingest_rules:write`, **attribute mappings** `attribute_mappings:write`, **scrape targets** `scrape_targets:write`. These and SLOs also need an engineer's or admin's key.
- **Status pages** need `status_pages:write`.
- **Ingest keys** need `ingest_keys:read` **and** an engineer's or admin's key.
- **API keys** need `api_keys:write` **and** an org admin's key. An engineer's key can create restricted keys, and roll or revoke the ones they created. The key you deploy with must cover every scope it gives a new key. If it expires, set `expires_in_seconds` so the new key expires no later. A key can't roll one that has more access or a later expiry than its own, or revoke one with a scope it lacks, so deleting a key from your stack needs a deploy key that covers its scopes. Rolling or deleting a key without scopes needs a deploy key without scopes.

`MAPLE_API_URL` overrides the API base URL (defaults to `https://api.maple.dev`).
`Maple.providers()` reads those variables and uses the runtime's global `fetch`.

To supply configuration or transport explicitly, compose the open provider
layer with both services. These layers are used directly; no internal default
overrides them:

```typescript
import * as Maple from "@maple-dev/alchemy"
import { Layer, Redacted } from "effect"
import { HttpClient } from "effect/http"

const mapleProviders = Maple.providersWithDependencies().pipe(
	Layer.provide(
		Layer.succeed(Maple.MapleEnvironment, {
			baseUrl: "https://maple.internal.example",
			apiKey: Redacted.make("maple_ak_…"),
		}),
	),
	Layer.provide(Layer.succeed(HttpClient.HttpClient, myHttpClient)),
)
```

`Maple.MapleApiFromHttpClient()` exposes the same environment-and-transport
seam when constructing the API client without the Alchemy provider collection.

## Resources

| Resource                                                                   | Semantics                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Maple.Dashboard`                                                          | Full CRUD over typed native v2 dashboard data (`snake_case`, see `/v2/docs`). Updates PATCH in place. Set `dashboardId` to adopt an existing dashboard, and `refresh_interval_seconds` to manage its refresh cadence.                                                                                                       |
| `Maple.AlertDestination`                                                   | Full CRUD for declaratively provisionable types (PagerDuty, incident.io, webhook, Discord, Telegram, Google Chat, Microsoft Teams, email, Linear, and chat workspaces linked in Maple). Channel secrets are write-only and accept `Redacted` values. Changing `type` replaces the destination.                              |
| `Maple.AlertRule`                                                          | Full CRUD, with one threshold or one per severity (`thresholds`, which also attach an escalation chain). `destination_ids` accepts outputs from `Maple.AlertDestination`. Lost state is recovered only when the rule's ownership tag matches the stack, stage, and logical resource. Other rules require explicit adoption. |
| `Maple.EscalationChain`, `Maple.OnCallSchedule`, `Maple.MaintenanceWindow` | Create / update / delete. Paging steps, on-call rotations and planned quiet windows.                                                                                                                                                                                                                                        |
| `Maple.Slo`                                                                | Create / update / delete. Outputs `sloId`, `alertRuleId`.                                                                                                                                                                                                                                                                   |
| `Maple.Source`                                                             | Create / update / delete. Changing `platform` replaces it. `secret` is the ingest token: captured once and preserved in Alchemy state.                                                                                                                                                                                      |
| `Maple.IngestRule`, `Maple.AttributeMapping`, `Maple.ScrapeTarget`         | Create / update / delete.                                                                                                                                                                                                                                                                                                   |
| `Maple.ApiKey`                                                             | Create / roll / revoke (the API has no key update). Changing props replaces the key; bumping the `rotate` prop rolls it in place (same name/scopes, new secret). `secret` is captured once and preserved in Alchemy state; it can never be re-read from the API.                                                            |
| `Maple.UptimeMonitor`                                                      | Create / update / delete. Props are the `POST /v2/uptime_monitors` body; the kind is `config.type`, and changing it replaces the monitor. Outputs `monitorId`, `heartbeatUrl`.                                                                                                                                              |
| `Maple.StatusPage`                                                         | Create / update / delete through the page's config document, plus `password` and `custom_domain`. Components keep their IDs by name; an unset `manual_status` leaves a responder's override alone. Outputs `statusPageId`, `components`, `customDomain.dnsRecords`.                                                         |
| `Maple.IngestKeys`                                                         | Read-only per-org singleton. Surfaces `publicKey` / `privateKey` as `Redacted` outputs; delete only stops tracking it.                                                                                                                                                                                                      |
| `Maple.SourceMaps`                                                         | Uploads a build's JavaScript source maps (see below). Re-uploads only when the maps, service, release or prefix changed. Deleting it deletes nothing: older releases still need their maps, and Maple removes maps unused for 90 days. Needs `source_maps:write`.                                                           |

## Adopting existing objects

Set the resource's ID prop to manage an object that already exists instead of creating one: `dashboardId`,
`destinationId`, `monitorId`, `statusPageId`, `sloId`, `escalationChainId`, `onCallScheduleId`,
`maintenanceWindowId`, `sourceId`, `ingestRuleId`, `attributeMappingId` or `scrapeTargetId`. The deploy updates
it to the declared props, so copy its current settings first. From then on the stack owns it: removing the
resource deletes it. Alert rules are adopted by name with Alchemy's `adopt(true)`. API keys cannot be adopted.

## Typed dashboard data

`Maple.Dashboard` props are typed against the API's own dashboard schemas, in
the v2 wire shape (`snake_case`, as `/v2/docs` documents it). A widget with an
unknown `visualization`, a `raw_sql` source without `sql`, or a refresh interval
the API doesn't offer fails type checking instead of deployment.

To share panels and dashboards across stacks, build them as values.
`DashboardData`, `DashboardWidget`, `DashboardSection`, `DashboardVariable` and
`DashboardTimeRange` are Effect schemas whose `.make` validates a definition
where you write it; decode external data with Effect Schema's decoders. The
schemas ship inside this package, so it depends on no private Maple package.

```typescript
const requests = Maple.DashboardWidget.make({
	id: "requests",
	visualization: "stat",
	data_source: {
		kind: "raw_sql",
		sql: "SELECT count() AS value FROM traces WHERE $__orgFilter",
		transform: { reduce_to_value: { field: "value", aggregate: "first" } },
	},
	display: { title: "Requests" },
	layout: { x: 0, y: 0, w: 3, h: 4 },
})

const health = Maple.DashboardData.make({
	name: "Service health",
	refresh_interval_seconds: 60,
	time_range: { type: "relative", value: "24h" },
	widgets: [requests],
})

export const program = Effect.gen(function* () {
	yield* Maple.Dashboard("service-health", health)
})
```

`refresh_interval_seconds` takes `0`, `5`, `10`, `30`, `60`, `300`, `900` or
`null`; `0` and `null` turn automatic refresh off.

## Adopting an existing dashboard

A dashboard made in the UI has no tag or name Alchemy could find it by, so name
it by its ID:

```typescript
Maple.Dashboard("service-health", { ...health, dashboardId: "dash_…" })
```

- The first deploy takes that dashboard over and updates it in place. A missing
  or mistyped ID fails the deploy; it never creates a new dashboard in its place.
- From then on the resource owns it: destroying the resource deletes it.
- The ID can't change once deployed, and changing it fails the deploy. Removing
  the prop keeps the adopted dashboard.

## Worker telemetry

`Maple.Telemetry` exports a Cloudflare Worker's traces, logs and metrics to Maple through the
Maple SDK, the way `Axiom.Telemetry` wraps alchemy's built-in exporter. Provide it on the
Worker's init Effect: at deploy time it binds the ingest key (as a secret), endpoint and
environment onto the Worker; at runtime alchemy's bridge builds the SDK into every event's
request scope, traces the request with it, and flushes after the response.

```typescript
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Maple from "@maple-dev/alchemy"
import { Telemetry } from "@maple-dev/alchemy/telemetry"
import { Effect } from "effect"

const Ingest = Maple.IngestKeys("ingest")

export default Cloudflare.Worker(
	"api",
	{ main: import.meta.url },
	Effect.gen(function* () {
		// ...
	}).pipe(Effect.provide(Telemetry({ serviceName: "api", ingestKey: Ingest }))),
)
```

The `@maple-dev/alchemy/telemetry` subpath keeps the API client out of the Worker bundle.
Omit `ingestKey` when the Worker's env already carries `MAPLE_INGEST_KEY`, or when `endpoint`
points at a local `maple start` or your own collector, which take keyless writes; the remaining
options (`anticipatedErrorIdentifiers`, `dropSpanNames`, `serviceNamespace`, …) are the SDK's
Cloudflare options, forwarded unchanged.

Full docs: [maple.dev/docs/iac/alchemy](https://maple.dev/docs/iac/alchemy).

## Source maps

`@maple-dev/alchemy/vite` gives each built JS file a debug id and moves its source maps out of the
deployed output (`.maple/sourcemaps/<outDir>` by default), so they are never served. `Maple.SourceMaps`
uploads them after the build, so error stacks in Maple show your original source. An app that does
not deploy with Alchemy uses [`@maple-dev/vite`](https://www.npmjs.com/package/@maple-dev/vite)
instead, which uploads at the end of `vite build`.

```typescript
// vite.config.ts
import { mapleSourceMaps } from "@maple-dev/alchemy/vite"

export default defineConfig({ plugins: [mapleSourceMaps()] })
```

```typescript
// alchemy.run.ts
Effect.gen(function* () {
	const web = yield* Cloudflare.Website.Vite("web")
	yield* Maple.SourceMaps("web-sourcemaps", {
		dir: ".maple/sourcemaps/client",
		service: "web", // the service.name the app reports
		release: process.env.GITHUB_SHA, // its service.version: matches maps without a debug id
		after: web.hash, // upload after the build, and re-check when it changes
		matchBy: "release", // telemetry without debug ids: see below
	})
})
```

Set `matchBy: "release"` when your telemetry reports no debug ids (Maple's SDKs other than
`@maple-dev/browser`): maps then upload without them, matched by `service`, `release` and path, so
a chunk two releases share keeps a map under each. The default, `"debugId"`, suits `@maple-dev/browser`.

The first upload happens on the first deploy that runs the build after you add the plugin; a
redeploy that skips an unchanged build finds no maps and logs a warning. On that first deploy, a
chunk whose hashed name is unchanged gets new contents (the snippet goes in after Rollup names it),
so a browser or CDN that cached it may serve the old copy for that one release; later builds are
deterministic.

The plugin runs in Node and needs `@effect/platform-node`. `dir` can also be any build output where
each JS file has its map beside it, as `maple sourcemaps upload` reads it.

## Deployments

`Maple.recordDeploys` wraps your stack's state store so each deploy is recorded on Maple's
Deployments page: the release, whether it succeeded, what changed, which resources report as which
service, and how they are wired. There is no CI step to add.

```typescript
export default Alchemy.Stack(
	"shop",
	{
		providers: Cloudflare.providers(),
		state: Maple.recordDeploys(Cloudflare.state(), {
			environment: (stage) => (stage === "prd" ? "production" : undefined),
		}),
	},
	program,
)
```

- Your store stays the only place your state lives. Writes reach it unchanged. Maple receives
  resource identity (names and ids) and wiring, never props, outputs or secrets, plus the CI run's
  commit, actor and URL when it runs in GitHub Actions.
- A deploy that stopped part way, or a run that failed, is recorded as failed. A run that creates,
  updates or replaces nothing is not recorded: `alchemy dev`, `plan`, destroys, state commands, and
  a deploy with no changes. Run `maple deployments record` in CI if every release needs a marker.
- `environment` is a name for every stage, or a function of the stage.
- To verify traffic after a deploy, use the same environment and revision that your spans report.
  Set `region` only if your spans carry `maple.region`. It accepts a string or a stage function.
  For independently built resources, `releases: { api: apiCommit }` overrides the stack revision for
  the resource named `api`. Values are expected revisions. Maple checks what actually served from
  `vcs.ref.head.revision` on spans.
- Needs `MAPLE_API_KEY` with the `deployments:write` scope (and `MAPLE_API_URL` for a self-hosted Maple),
  and the Deployments beta enabled for the workspace. Without a key, outside the beta, or when Maple
  cannot be reached, the deploy carries on with a warning.
- Each record carries when the run started and finished. A resource graph over 1 MB as JSON is
  dropped with a warning and the deploy is recorded by its services alone.
- The release defaults to the CI commit (`GITHUB_SHA`); pass `release` to set it. Resources that do
  not declare a `service.name` (Workers with `Maple.Telemetry` do) can be named with
  `services: { "<fqn>": "<service>" }`. `stages` limits recording to the stages you list.

## Local development

`Local` runs Maple Local inside `alchemy dev`: an embedded OTLP collector, query API and
chDB store that every Worker in the stack exports to, with no Maple account or keys. Declare it
once and pass it to each Worker's `Telemetry`:

```typescript
// observability.ts
import { Local } from "@maple-dev/alchemy/local"
export const Observability = Local("observability")

// alchemy.run.ts
import { localProviders } from "@maple-dev/alchemy/local"
// providers: Layer.mergeAll(Cloudflare.providers(), localProviders())

// api.ts (and every other Worker)
}).pipe(Effect.provide(Telemetry({ serviceName: "api", local: Observability }))),
```

Open the dashboard at the `dashboardUrl` output (`https://local.maple.dev`, reading from your
machine); ingest and queries never leave it.

- **Dev only.** Under `alchemy dev` the Workers export keylessly to the local endpoint and
  `ingestKey`/`endpoint` are ignored. On deploy `Local` starts nothing, its outputs are
  `undefined`, and `Telemetry` uses `ingestKey` and `endpoint` as usual, so one stack can keep both.
  `localProviders()` needs no Maple credentials.
- **One server per stack.** Every Worker that passes the same `Local` shares it; the server
  survives stack hot reloads and closes its store when `alchemy dev` exits.
- **Storage.** Data persists per stack, stage and resource under
  `.alchemy/maple-local/<hash>/data`. Set `dataDir` to keep it elsewhere.
- **Several `alchemy dev` sessions.** The listener takes `4318`, or any free port when another
  project or worktree already holds it; the Workers get the bound endpoint either way. Setting
  `port` binds exactly that port and fails if it is taken. A second session of the same stack and
  stage shares the running server instead of opening the store again, and takes the store over on
  the same port when the first session exits.
- **libchdb.** On first use the sidecar downloads the chDB release Maple pins (the same one the
  `maple` CLI ships with), verifies its sha256, and caches it in `~/.maple/cache/libchdb`
  (~330 MB, shared by every project). Set `MAPLE_LIBCHDB` to use a library you already have; a
  different chDB release is refused before the store is touched.
- **Unclean shutdowns.** Maple Local closes its store on exits observed by the JavaScript
  runtime, including another handler calling `process.exit()` before Alchemy finishes teardown.
  A death the runtime cannot observe (SIGKILL of the sidecar itself, an OOM kill, or power loss)
  can still leave it unclean. Reopening such a store can crash chDB, so it is refused. A sharing
  session logs a dirty-store takeover refusal and recovery instructions once, then stops trying
  to take over. Set `onDirtyStore: "wipe"` on `Local` to discard its data and start fresh; that
  change restarts the server and is safe to leave set.
- **Requirements.** Bun (the sidecar uses Bun's FFI), on macOS or Linux, x64 or arm64.
  Periodic checkpoints are a `maple start` feature; this store keeps none.

## Notes

- Alert rules reserve one of Maple's 20 tag slots for an `alchemy:` ownership tag, leaving up to 19 user tags. Keep the ownership tag intact. To take over an existing rule deliberately, wrap the resource in Alchemy's `adopt(true)` or deploy with `--adopt`. Use distinct rule names for different stages in the same Maple organization.
- Existing tracked dashboards and rules gain configuration snapshots on their next deploy; existing tracked rules also gain an ownership tag. If an older rule's state was lost before it had ownership tags, recovery requires explicit adoption.
- `alchemy sync` restores declared dashboard fields and alert-rule configuration. Fields omitted from those props remain unmanaged. Alert destinations default to `enabled: true` on both create and update.
- Store your Alchemy state somewhere durable: the `ApiKey.secret` output lives only there.
- The client retries 429 on every request, and 5xx on reads and deletes, with bounded exponential backoff (the v2 API allows 600 requests per 60s per key).
- Deleting an `AlertDestination` fails with a conflict while alert rules still reference it — Alchemy's dependency ordering handles this automatically when the rule is declared in the same stack.
