---
title: "Maple Alchemy provider (IaC)"
description: "Add zero-boilerplate tracing, logs, and metrics to Cloudflare Workers in alchemy.run.ts, and manage Maple alerts, dashboards, and keys as code."
group: "Infrastructure as Code"
order: 1
icon: "alchemy"
navLabel: "Alchemy"
---

`@maple-dev/alchemy` connects [Alchemy](https://alchemy.run) stacks to Maple. Add one layer to a Cloudflare Worker and every request is traced, with its logs and metrics, without touching the handler. When you want more, the same package declares Maple alert rules, dashboards and keys in your `alchemy.run.ts`, so they deploy with the service they observe.

|                   |                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| Package           | [`@maple-dev/alchemy`](https://www.npmjs.com/package/@maple-dev/alchemy)                          |
| Peer dependencies | `alchemy >=2.0.0-beta.80 <3`, `effect ^4.0.0`                                                     |
| Source            | [packages/alchemy-maple](https://github.com/MapleTechLabs/maple/tree/main/packages/alchemy-maple) |

## Quick start

Get a Worker's telemetry into Maple in four steps.

### 1. Install

```bash
npm install @maple-dev/alchemy
```

`alchemy` and `effect` are peer dependencies, which your stack already has.

The examples import Cloudflare from `@alchemy.run/cloudflare`, its own package since Alchemy `2.0.0-beta.84`: add it if your stack does not have it yet. On an older Alchemy, import it from `alchemy/Cloudflare`.

### 2. Register the provider

Merge `Maple.providers()` into your stack's providers. It lets the stack read your organization's ingest key, so you never copy it by hand.

```typescript
// alchemy.run.ts
import * as Alchemy from "alchemy"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Maple from "@maple-dev/alchemy"
import { Effect, Layer } from "effect"
import Api from "./src/worker.ts"

export default Alchemy.Stack(
	"my-app",
	{
		providers: Layer.mergeAll(Cloudflare.providers(), Maple.providers()),
		state: Cloudflare.state(),
	},
	Effect.gen(function* () {
		yield* Api
	}),
)
```

### 3. Add telemetry to the Worker

Declare the ingest keys once, then provide `Telemetry` on the Worker's init Effect:

```typescript
// src/maple.ts
import * as Maple from "@maple-dev/alchemy"

export const Ingest = Maple.IngestKeys("ingest")
```

```typescript
// src/worker.ts
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Telemetry } from "@maple-dev/alchemy/telemetry"
import { Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import { Ingest } from "./maple.ts"

export default Cloudflare.Worker(
	"api",
	{ main: import.meta.url },
	Effect.gen(function* () {
		const fetch = Effect.succeed(HttpServerResponse.text("Hello from Maple"))
		return { fetch }
	}).pipe(Effect.provide(Telemetry({ serviceName: "api", ingestKey: Ingest }))),
)
```

That is the whole integration. Each request becomes a server span, Effect logs and spans inside the handler are attached to it, and the batch is sent after the response so it adds no latency.

### 4. Deploy

Create an API key in **Settings → Keys**. An org admin's key with full access is simplest; see [Authentication](#authentication) for the minimum scopes. Then deploy:

```bash
MAPLE_API_KEY=maple_ak_… alchemy deploy
```

Send a request to the Worker and open [Traces](/docs/explore/traces) in Maple. The `api` service appears within a few seconds.

> **Already have the ingest key in the Worker's env?** If `MAPLE_INGEST_KEY` is set on the Worker another way, call `Telemetry({ serviceName: "api" })` without `ingestKey`. You then don't need `Maple.providers()` or an API key at all.

## Telemetry options

`Telemetry` binds these onto the Worker at deploy time:

| Option        | Bound as                    | Notes                                                                                 |
| ------------- | --------------------------- | ------------------------------------------------------------------------------------- |
| `ingestKey`   | `MAPLE_INGEST_KEY` (secret) | A `Maple.IngestKeys` resource (its private key is used) or a `Redacted` key           |
| `endpoint`    | `MAPLE_ENDPOINT`            | Defaults to `https://ingest.maple.dev`. Use `https://ingest.eu.maple.dev` for EU orgs |
| `environment` | `MAPLE_ENVIRONMENT`         | Becomes `deployment.environment.name`, for example your Alchemy stage                 |
| `local`       | `MAPLE_ENDPOINT`            | A `Local` resource. Under `alchemy dev` only, replaces `ingestKey` and `endpoint`     |

Every other option (`serviceName`, `serviceNamespace`, `dropSpanNames`, `anticipatedErrorIdentifiers`, …) is the Effect SDK's and is forwarded unchanged. See [Effect SDK on Cloudflare Workers](/docs/sdks/effect-cloudflare) for the full list.

Import `Telemetry` from the `/telemetry` subpath, not the package root, so the Maple API client stays out of the Worker bundle.

## Local development

Under `alchemy dev` your Workers can report to Maple Local instead of your Maple organization. Maple Local is an embedded collector and store that runs inside `alchemy dev`. It needs no account or keys and keeps everything on your machine.

Declare one `Local` resource, register `localProviders()` and pass the resource to every Worker's `Telemetry`:

```typescript
// observability.ts
import { Local } from "@maple-dev/alchemy/local"

export const Observability = Local("observability")
```

```typescript
// alchemy.run.ts
import { localProviders } from "@maple-dev/alchemy/local"

export default Alchemy.Stack(
	"my-app",
	{
		providers: Layer.mergeAll(Cloudflare.providers(), localProviders()),
		state: Cloudflare.state(),
	},
	Effect.gen(function* () {
		const local = yield* Observability
		const api = yield* Api
		return { api: api.url, dashboard: local.dashboardUrl }
	}),
)
```

```typescript
// api.ts
}).pipe(Effect.provide(Telemetry({ serviceName: "api", local: Observability }))),
```

Run `alchemy dev` and open the `dashboard` output. Workers sharing one `Local` report into one store, so their traces join up across services. Outside `alchemy dev`, `Local` starts nothing and its outputs are `undefined`.

To use the same stack for hosted deploys, also pass `ingestKey` (or `endpoint`): `Telemetry` ignores both under `alchemy dev` and binds them on deploy. `Maple.providers()` reads `MAPLE_API_KEY` when the stack loads, so either keep that key set while developing or register `Maple.providers()` only when deploying.

| Prop           | Default                            | Notes                                                                          |
| -------------- | ---------------------------------- | ------------------------------------------------------------------------------ |
| `dataDir`      | `.alchemy/maple-local/<hash>/data` | One store per stack, stage and resource; it persists across `alchemy dev` runs |
| `port`         | `4318`                             | When unset, a free port is used if 4318 is taken. A port you set must be free  |
| `onDirtyStore` | `"fail"`                           | `"wipe"` discards a store left unclean by a crashed server and starts fresh    |

The first run downloads the chDB library Maple pins (the same release the `maple` CLI ships), verifies its checksum and caches it in `~/.maple/cache/libchdb` (about 330 MB, shared across projects). Set `MAPLE_LIBCHDB` to point at a copy you already have. Run `alchemy dev` with Bun, on macOS or Linux.

Maple Local closes its store on exits observed by the JavaScript runtime, including another handler calling `process.exit()` before Alchemy finishes teardown. A death the runtime cannot observe (SIGKILL of the sidecar itself, an OOM kill, or power loss) can still leave the store unclean. Reopening an unclean store could crash chDB, so Maple Local refuses to open it. Set `onDirtyStore: "wipe"` to start fresh.

A sharing session that encounters a dirty store during takeover logs the refusal and recovery instructions once, then stops trying to take over.

## Add alerts and dashboards

The same stack can declare what you watch the Worker with. Add a notification channel, an alert rule that delivers to it, and a dashboard:

```typescript
// alchemy.run.ts
import * as Alchemy from "alchemy"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Maple from "@maple-dev/alchemy"
import { Effect, Layer, Redacted } from "effect"
import Api from "./src/worker.ts"

export default Alchemy.Stack(
	"my-app",
	{
		providers: Layer.mergeAll(Cloudflare.providers(), Maple.providers()),
		state: Cloudflare.state(),
	},
	Effect.gen(function* () {
		yield* Api

		const oncall = yield* Maple.AlertDestination("oncall", {
			type: "pagerduty",
			name: "On-call PagerDuty",
			integration_key: Redacted.make(process.env.PAGERDUTY_ROUTING_KEY!),
		})

		// Alchemy creates the destination first, because the rule uses its output.
		yield* Maple.AlertRule("api-errors", {
			name: "API error rate",
			severity: "critical",
			signal_type: "error_rate",
			comparator: "gt",
			threshold: 0.05, // error rates are 0-1 ratios
			window_minutes: 5,
			service_names: ["api"],
			destination_ids: [oncall.destinationId],
		})

		yield* Maple.Dashboard("api-health", {
			name: "API health",
			tags: ["api"],
			time_range: { type: "relative", value: "12h" },
		})
	}),
)
```

Change a threshold and redeploy, and the rule is updated in place. Remove the rule from the stack and the next deploy deletes it.

| Resource                                                                        | What it manages                                                                                                                                                            |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`Maple.Dashboard`](/docs/iac/alchemy-resources#mapledashboard)                 | Dashboards, their widgets, sections and variables                                                                                                                          |
| [`Maple.AlertDestination`](/docs/iac/alchemy-resources#maplealertdestination)   | PagerDuty, incident.io, webhook, Discord, Telegram, Google Chat, Teams, email, Linear and chat channels                                                                    |
| [`Maple.AlertRule`](/docs/iac/alchemy-resources#maplealertrule)                 | Alert rules on any signal, delivering to destinations                                                                                                                      |
| [`Maple.EscalationChain`](/docs/iac/alchemy-resources#mapleescalationchain)     | Who gets notified, in order, until someone acknowledges                                                                                                                    |
| [`Maple.OnCallSchedule`](/docs/iac/alchemy-resources#mapleoncallschedule)       | On-call rotations                                                                                                                                                          |
| [`Maple.MaintenanceWindow`](/docs/iac/alchemy-resources#maplemaintenancewindow) | Planned windows that hold back notifications                                                                                                                               |
| [`Maple.Slo`](/docs/iac/alchemy-resources#mapleslo)                             | Service level objectives and their burn rate alerts                                                                                                                        |
| [`Maple.UptimeMonitor`](/docs/iac/alchemy-resources#mapleuptimemonitor)         | HTTP, TCP, DNS, multi-step and heartbeat monitors                                                                                                                          |
| [`Maple.StatusPage`](/docs/iac/alchemy-resources#maplestatuspage)               | Status pages: settings, theme, components, visibility, password and custom domain                                                                                          |
| [`Maple.Source`](/docs/iac/alchemy-resources#maplesource)                       | Telemetry sources, each with its own ingest token                                                                                                                          |
| [`Maple.IngestRule`](/docs/iac/alchemy-resources#mapleingestrule)               | Rules that drop, redact or parse telemetry before it is stored                                                                                                             |
| [`Maple.AttributeMapping`](/docs/iac/alchemy-resources#mapleattributemapping)   | Attribute copies and renames at ingest                                                                                                                                     |
| [`Maple.ScrapeTarget`](/docs/iac/alchemy-resources#maplescrapetarget)           | Prometheus endpoints Maple scrapes                                                                                                                                         |
| [`Maple.SourceMaps`](/docs/iac/alchemy-resources#maplesourcemaps)               | Source map uploads after the build when the maps or their upload settings (`service`, `release`, `urlPrefix`, `matchBy`) change, with the `@maple-dev/alchemy/vite` plugin |
| [`Maple.ApiKey`](/docs/iac/alchemy-resources#mapleapikey)                       | Scoped API keys, with rotation                                                                                                                                             |
| [`Maple.IngestKeys`](/docs/iac/alchemy-resources#mapleingestkeys)               | Your organization's ingest keys, as outputs (read-only)                                                                                                                    |

Every prop and output is in [Alchemy resources](/docs/iac/alchemy-resources). To manage something that already exists, see [Adopt existing objects](/docs/iac/alchemy-resources#adopt-existing-objects).

To upload source maps, add `mapleSourceMaps()` from `@maple-dev/alchemy/vite` to your Vite config and declare a `Maple.SourceMaps` resource after the build. See [Source maps](/docs/errors/source-maps#upload-with-alchemy).

## Record deployments

> **Beta.** Recorded deployments are rolling out. Until they are on for your organization, deploys are not recorded; contact support to turn them on.

Wrap your stack's state store with `Maple.recordDeploys` and each deploy is recorded on Maple's Deployments page: its release, whether it succeeded, what changed, and how its resources are wired. There is no CI step to add. It needs `@maple-dev/alchemy` 0.10.0 or later for every option below.

```typescript
// alchemy.run.ts
export default Alchemy.Stack(
	"my-app",
	{
		providers: Layer.mergeAll(Cloudflare.providers(), Maple.providers()),
		state: Maple.recordDeploys(Cloudflare.state(), {
			environment: (stage) => (stage === "prd" ? "production" : undefined),
		}),
	},
	program, // your stack's Effect
)
```

Add the `deployments:write` scope to the key you deploy with (see [Authentication](#authentication)):

```bash
MAPLE_API_KEY=maple_ak_… alchemy deploy --stage prd
```

All options are optional:

| Option        | What it sets                                                                                                                                  |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `environment` | The `deployment.environment.name` your spans report: a name, or a function of the stage                                                       |
| `release`     | The commit that shipped. Defaults to `GITHUB_SHA`. Match the `vcs.ref.head.revision` your spans report                                        |
| `releases`    | The commit per resource, for resources built separately from the stack: `{ search: searchCommit }`                                            |
| `services`    | The OTel `service.name` per resource, for resources that declare none: `{ search: "my-search" }`. Workers with `Telemetry` already declare it |
| `stages`      | Records only these stages, for example `["prd"]`                                                                                              |
| `region`      | The `maple.region` your spans report: a name, or a function of the stage. Leave it out if they don't carry one                                |

`services` and `releases` are keyed by the resource's fully qualified name in Alchemy. For a resource declared at the top level of the stack, that is its logical ID.

- **Your state stays in your store.** Maple receives resource names, IDs and wiring, plus the commit, actor and run URL from GitHub Actions. It never receives props, outputs or secrets.
- **Recording never fails a deploy.** If the key is missing or Maple can't be reached, the deploy continues with a warning.
- **Only deploys that create, update or replace a resource are recorded.** `alchemy dev`, `plan`, destroys, deploys with no changes and deploys that only remove resources are skipped. To mark every release, run [`maple deployments record`](/docs/reference/cli#maple-deployments) in CI.

## Authentication

`Maple.providers()` reads two environment variables at deploy time:

| Variable        | Required | Default                 | Meaning                                                                             |
| --------------- | -------- | ----------------------- | ----------------------------------------------------------------------------------- |
| `MAPLE_API_KEY` | Yes      |                         | A `maple_ak_…` API key with the scopes your resources need                          |
| `MAPLE_API_URL` | No       | `https://api.maple.dev` | API base URL. Use `https://api.eu.maple.dev` for [EU](/docs/reference/regions) orgs |

The key needs these scopes, depending on what the stack uses. Some resources also need the key to belong to an org admin:

| Resource                                                                                                                | Scope                      | Needs an org admin's key |
| ----------------------------------------------------------------------------------------------------------------------- | -------------------------- | ------------------------ |
| `Maple.IngestKeys` (used by `Telemetry`)                                                                                | `ingest_keys:read`         | No (engineer or admin)   |
| `Maple.Dashboard`                                                                                                       | `dashboards:write`         | No                       |
| `Maple.AlertRule`, `Maple.AlertDestination`, `Maple.EscalationChain`, `Maple.OnCallSchedule`, `Maple.MaintenanceWindow` | `alerts:write`             | No (engineer or admin)   |
| `Maple.UptimeMonitor`                                                                                                   | `uptime_monitors:write`    | No                       |
| `Maple.Slo`                                                                                                             | `slos:write`               | No                       |
| `Maple.Source`                                                                                                          | `sources:write`            | No                       |
| `Maple.IngestRule`                                                                                                      | `ingest_rules:write`       | No                       |
| `Maple.AttributeMapping`                                                                                                | `attribute_mappings:write` | No                       |
| `Maple.ScrapeTarget`                                                                                                    | `scrape_targets:write`     | No                       |
| `Maple.StatusPage`                                                                                                      | `status_pages:write`       | No                       |
| `Maple.SourceMaps`                                                                                                      | `source_maps:write`        | No                       |
| `Maple.recordDeploys`                                                                                                   | `deployments:write`        | No (engineer or admin)   |
| `Maple.ApiKey`                                                                                                          | `api_keys:write`           | Yes                      |

Everything marked No except dashboards also needs a key whose role is engineer or above.

A key with no scopes has full access. See [API keys and scopes](/docs/reference/api#authentication).

### Custom configuration or transport

`Maple.providers()` reads the environment and uses the runtime's global `fetch`. To source the key elsewhere, point at another deployment, or use your own `HttpClient`, build the providers with `providersWithDependencies()` and supply both services yourself:

```typescript
import * as Maple from "@maple-dev/alchemy"
import { Layer, Redacted } from "effect"
import { HttpClient } from "effect/http"

const mapleProviders = Maple.providersWithDependencies().pipe(
	Layer.provide(
		Layer.succeed(Maple.MapleEnvironment, {
			baseUrl: "https://api.eu.maple.dev",
			apiKey: Redacted.make(mySecretStore.get("maple")),
		}),
	),
	Layer.provide(Layer.succeed(HttpClient.HttpClient, myHttpClient)),
)
```

`Maple.MapleApiFromHttpClient()` gives you the same API client outside the Alchemy provider collection, for scripts that call the Maple API directly.

## Next steps

- [Alchemy resources](/docs/iac/alchemy-resources)
- [Alert rules](/docs/alerting/alert-rules)
- [Build dashboards](/docs/dashboards/build-dashboards)
- [Explore traces](/docs/explore/traces)
