---
title: "Effect SDK on servers"
description: "Set up the Maple Effect SDK on Node.js, Bun, or Deno for OpenTelemetry traces, logs, metrics, continuous profiling, and server-side track() events."
group: "Instrumentation"
order: 2
navLabel: "Server"
sdk: "effect"
---

The server entry point of `@maple-dev/effect-sdk` runs on Node.js, Bun and Deno. [Install the SDK](/docs/sdks/effect#install) first. It uses Effect's `Otlp.layerJson` exporter with a background fiber that batches and ships telemetry to Maple's ingest endpoint. It reads its configuration from environment variables when you do not pass it in code.

## Quick start

```typescript
import { Maple } from "@maple-dev/effect-sdk"
import { Effect } from "effect"

const TracerLive = Maple.layer({
	serviceName: "my-effect-app",
})

const program = Effect.gen(function* () {
	yield* Effect.log("Hello from Effect!")
}).pipe(Effect.withSpan("hello-maple"))

Effect.runPromise(program.pipe(Effect.provide(TracerLive)))
```

The default import (`@maple-dev/effect-sdk`) resolves to the server build under Node.js. You can also import the entry point explicitly:

```typescript
import { Maple } from "@maple-dev/effect-sdk/server"
```

Set `MAPLE_INGEST_KEY` to an ingest key from **Settings → Ingestion** (use the private key, `maple_sk_…`) and the SDK picks it up. With nothing else set, telemetry goes to the US ingest, `https://ingest.maple.dev`. For an EU organization, set `MAPLE_REGION=eu` or pass `region: "eu"`, and it goes to `https://ingest.eu.maple.dev`.

The server layer always exports. There is no disable switch. A missing ingest key does not turn export off, so a keyless app pointed at [Maple Local](/docs/local-mode) or your own OTLP collector still sends telemetry.

A keyless app cannot send to Maple Cloud ingest: every request is rejected with `401`, and the SDK logs a one-time warning. For local development that exports nothing without a key, point `MAPLE_ENDPOINT` at a sink you control, or import `MapleFlush` from `@maple-dev/effect-sdk/server` and call `MapleFlush.make(...)` (which buffers in memory and exports nothing when no key is set). See [Configuration reference](/docs/sdks/effect#configuration-reference) for every option.

## Dynamic probes for Effect

The private pilot can capture one approved argument from a named `Effect.fn` on Bun 1.4.5 or Node.js 24 with Effect 4.2.1. You choose the modules and the capture policy once. Later, an operator can request a brief sample through MCP or approve a suggestion in an investigation. The event goes on the function's existing Effect span.

For example, suppose a slow checkout has a `Pricing.quote` span. You want to check whether the slow requests use the same plan. Leave the business function unchanged.

```ts
// pricing.ts
import { Effect } from "effect"

export const quote = Effect.fn("Pricing.quote")(function* (plan: string, orderId: string) {
	return yield* lookupPrice(plan, orderId)
})
```

Install the private tarball supplied by Maple alongside `@maple-dev/effect-sdk` and `effect`. Start in staging with synthetic requests. The following preload discovers named functions in the selected file. It allows only the `plan` parameter on pricing operations and drops any value outside the two known plans.

```ts
// register.ts
import { installEffectProbes } from "@maple-dev/probes/effect"

export const probes = installEffectProbes({
	modules: [new URL("./pricing.ts", import.meta.url)],
	allow: ({ spanName, parameter }) => spanName.startsWith("Pricing.") && parameter === "plan",
	allowValue: ({ value }) => value === "free" || value === "pro",
})
```

Merge the polling layer into your long-running application once. Use a separate server-side API key with `probes:read` and `probe_reports~checkout~staging:write`. Keep your ingest key in `MAPLE_INGEST_KEY`. The two layers must use the same service and environment.

```ts
// server.ts
import { Maple } from "@maple-dev/effect-sdk/server"
import { Effect, Layer } from "effect"
import { probes } from "./register.ts"
import { server } from "./app.ts"

const service = "checkout"
const environment = "staging"
const telemetry = Layer.merge(
	Maple.layer({ serviceName: service, environment }),
	probes.layer({
		service,
		environment,
		apiUrl: process.env.MAPLE_API_URL ?? "",
		apiKey: process.env.MAPLE_PROBE_SDK_KEY ?? "",
		reportTargets: true,
	}),
)

await Effect.runPromise(server.pipe(Effect.provide(telemetry)))
```

Set `MAPLE_API_URL` to your regional Maple API origin and preload the registration before any application imports.

```sh
bun --preload ./register.ts ./server.ts
# or
node --import ./register.ts ./server.ts
```

In an authorized [MCP client](/docs/reference/mcp#dynamic-probes), try this request.

> List probe targets for checkout in staging. If Pricing.quote is bound and no capture is running, ask me before capturing plan for 60 seconds with a maximum of five events per process. Verify delivery, inspect the stored span, and stop that revision even if verification fails.

Run a few synthetic checkouts after approval. Look for `maple.probe.arg.plan` on a `maple.probe` event. A matching plan is evidence about the sampled calls. It cannot establish why a checkout was slow.

Both callbacks are required. `allow` selects eligible parameters at startup. `allowValue` checks each value before export. Only an explicit `true` spends an event from the capture budget. Without a value policy, the SDK exposes no probe targets.

The pilot scans unbundled ESM files for unique literal operation names and simple named parameters. It skips destructuring, defaults, dynamic names and modules that reference `eval`. Review the selected files before adding new operations. The same policy applies to future matching functions. Only enable values that are safe to store in traces and share with the model.

A saved Effect checks for an active probe each time it runs. The SDK follows the fiber through asynchronous work, failure and interruption. Sampling still applies. Closing the application scope stops polling and disarms the probes. Existing telemetry stays subject to your normal retention policy.

## Environment variables

The server layer reads these variables when the matching config option is not set:

| Variable                      | Used for                                                                                                               |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `MAPLE_INGEST_KEY`            | Ingest key, sent as a bearer token. Omitted from requests when unset                                                   |
| `MAPLE_REGION`                | `us` (default) or `eu`. Only used when no endpoint is set anywhere                                                     |
| `MAPLE_ENDPOINT`              | Ingest base URL, for a proxy, collector or Maple Local. Overrides the region                                           |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Endpoint fallback when `MAPLE_ENDPOINT` is unset                                                                       |
| `OTEL_SERVICE_NAME`           | Service name when `serviceName` is not passed. Without either, the name is `unknown`                                   |
| `MAPLE_ENVIRONMENT`           | Deployment environment                                                                                                 |
| `MAPLE_REPOSITORY_URL`        | Repository URL, emitted as `vcs.repository.url.full`                                                                   |
| `OTEL_RESOURCE_ATTRIBUTES`    | Extra resource attributes as `key=value` pairs                                                                         |
| `OTEL_TRACES_SAMPLER`         | Head sampler when `traceSampleRate` is not passed. See [Sampling](#sampling)                                           |
| `OTEL_TRACES_SAMPLER_ARG`     | Ratio for the `traceidratio` samplers, `0` to `1`                                                                      |
| `OTEL_EXPORTER_OTLP_HEADERS`  | Export request headers for `OTEL_EXPORTER_OTLP_ENDPOINT`, as `name=value` pairs. See [Export headers](#export-headers) |

**Ingest endpoint:** `endpoint` option, then `MAPLE_ENDPOINT`, then `OTEL_EXPORTER_OTLP_ENDPOINT`, then the ingest for `region` or `MAPLE_REGION`, then `https://ingest.maple.dev`. Any explicit endpoint beats any region setting.

**Commit SHA** (first match wins):

1. `COMMIT_SHA`
2. `RAILWAY_GIT_COMMIT_SHA`
3. `VERCEL_GIT_COMMIT_SHA`
4. `CF_PAGES_COMMIT_SHA`
5. `RENDER_GIT_COMMIT`

**Deployment environment** (first match wins):

1. `MAPLE_ENVIRONMENT`
2. `RAILWAY_ENVIRONMENT_NAME`
3. `DEPLOYMENT_ENV`
4. `VERCEL_ENV`
5. `NODE_ENV`
6. Falls back to `"development"`

Set `MAPLE_ENVIRONMENT` explicitly whenever you want a custom environment label (for example `"staging"` when `NODE_ENV` is `"production"`).

**Repository URL:** `MAPLE_REPOSITORY_URL`, then `GITHUB_SERVER_URL` + `GITHUB_REPOSITORY` (GitHub Actions), then `VERCEL_GIT_REPO_OWNER` + `VERCEL_GIT_REPO_SLUG`.

The SDK also detects the **runtime** (Node.js, Bun, Deno) and **cloud provider** (Railway, Vercel, Cloudflare, Render). It adds them as `maple.runtime` and `maple.provider` resource attributes, along with `process.runtime.name` and `process.runtime.version` (for example `22.11.0` on Node.js). Cloudflare Workers and edge runtimes report no `process.runtime.version`.

## Sampling

Every trace is exported by default. `traceSampleRate` keeps a share of them:

```typescript
const TracerLive = Maple.layer({
	serviceName: "my-effect-app",
	// Keep one trace in ten.
	traceSampleRate: 0.1,
})
```

The decision is made once, where a trace starts, from its trace id. A span that joins an existing trace follows that trace's decision, whether its parent ran in this process or arrived in a `traceparent` header. Kept traces carry the W3C threshold (`tracestate: ot=th:...`), so Maple weights each one by the inverse of the rate and [request counts stay realistic](/docs/concepts/sampling-throughput).

Without the option, `Maple.layer` and `MapleFlush.make` read the OpenTelemetry variables. The option always wins over them.

| `OTEL_TRACES_SAMPLER`                      | Result                                                       |
| ------------------------------------------ | ------------------------------------------------------------ |
| `always_on`, `parentbased_always_on`       | Every trace (the default)                                    |
| `always_off`, `parentbased_always_off`     | No new traces                                                |
| `traceidratio`, `parentbased_traceidratio` | The share in `OTEL_TRACES_SAMPLER_ARG`, `1` when it is unset |

A name and its `parentbased_` form behave the same, because a child always follows its parent here. Any other sampler name logs one warning and samples everything.

- The weight is recorded by the service that starts the trace. A downstream service that joins it keeps the decision but not the weight, because only `traceparent` is propagated between Effect services, so its request counts are not scaled up. Sample at the edge and read rates there, or keep downstream services unsampled.
- A dropped trace exports none of its spans, failed ones included, so error tracking sees the kept share of errors. Logs and server-side `track()` events are not sampled; a log line can name a trace that was dropped.
- The weight Maple stores is capped at 10000, so a rate below `0.0001` undercounts.

## Export headers

`OTEL_EXPORTER_OTLP_HEADERS` adds headers to the trace, log, metric and profile export requests, for a collector or proxy that needs its own:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT="https://collector.internal:4318"
OTEL_EXPORTER_OTLP_HEADERS="X-Scope-OrgID=team-a,x-api-key=abc%20123"
```

The headers belong to that exporter: they are sent only when `OTEL_EXPORTER_OTLP_ENDPOINT` is the endpoint in use. With `MAPLE_ENDPOINT`, an `endpoint` option or the default Maple ingest they are ignored, so a credential set for another backend is never sent to Maple.

Values may be URL-encoded. A pair with an invalid name or value is skipped with one warning. The headers the SDK sets itself win: an ingest key replaces an `Authorization` entry, and `content-type`, `user-agent` and `x-maple-sdk` cannot be overridden. Without an ingest key, an `Authorization` or `x-maple-ingest-key` entry authenticates the export. Server-side `track()` events do not use these headers.

## Deployment platform notes

Managed platforms expose the commit SHA automatically. Railway and Vercel expose the environment automatically too; everywhere else, `NODE_ENV` is used as a fallback or you can set `MAPLE_ENVIRONMENT` explicitly:

| Platform         | Commit SHA env var       | Environment                                             |
| ---------------- | ------------------------ | ------------------------------------------------------- |
| Railway          | `RAILWAY_GIT_COMMIT_SHA` | `RAILWAY_ENVIRONMENT_NAME` (automatic)                  |
| Vercel           | `VERCEL_GIT_COMMIT_SHA`  | `VERCEL_ENV` (automatic)                                |
| Cloudflare Pages | `CF_PAGES_COMMIT_SHA`    | `NODE_ENV` or set `MAPLE_ENVIRONMENT`                   |
| Render           | `RENDER_GIT_COMMIT`      | `NODE_ENV` or set `MAPLE_ENVIRONMENT`                   |
| Other hosts      | `COMMIT_SHA` (set in CI) | `NODE_ENV`, or set `MAPLE_ENVIRONMENT`/`DEPLOYMENT_ENV` |

On other hosts, set `COMMIT_SHA` in your build pipeline and `MAPLE_ENVIRONMENT` at runtime.

## Continuous profiling

Turn on continuous CPU profiling on Node.js (20.16+) and Bun with `profiling: true`:

```typescript
const TracerLive = Maple.layer({
	serviceName: "my-effect-app",
	profiling: true,
})
```

The profiler uses `node:inspector` with no native addon, exports OTLP profiles every 60 seconds (100 Hz by default), and links each sample to the active Effect span so spans show a **Profile** tab in traces. Pass `{ window, samplingIntervalMicros, linkSpans }` to customize it. It also works with `MapleFlush.make({ profiling: true })`, and turns itself off with a one-time warning on runtimes without an inspector. See [Continuous profiling](/docs/explore/profiles) for every option and how to read flame graphs.

### Profile with a custom tracer

Use `Maple.profilingLayer()` if your app already sets up an OpenTelemetry provider. It exports only CPU profiles. Your provider keeps control of span creation, context propagation, sampling and trace export. You can leave its global configuration in place.

The profiler reads Effect's `Tracer.Tracer` at startup. If you register a global OpenTelemetry provider, make sure your Effect layer exposes its tracer. Here, `MyTracerLive` is that layer and `program` is your application.

```typescript
import { Maple } from "@maple-dev/effect-sdk/server"
import { Effect, Layer } from "effect"
import { program } from "./app.js"
import { MyTracerLive } from "./telemetry.js"

const TelemetryLive = Maple.profilingLayer({
	serviceName: "checkout",
	window: "30 seconds",
}).pipe(Layer.provideMerge(MyTracerLive))

Effect.runPromise(program.pipe(Effect.provide(TelemetryLive)))
```

Build `TelemetryLive` once at the application root. `Layer.provideMerge` gives the profiler access to your tracer and keeps the other services from `MyTracerLive` available to your app. A plain `Layer.merge` builds the two layers independently, so the profiler can miss your tracer.

Match `serviceName` and `environment` to the values on your traces. The profiler reads the [server environment variables](#environment-variables) independently of your provider.

- **Shared collector.** If your collector accepts OTLP profiles over HTTP, the profiler can use the existing `OTEL_EXPORTER_OTLP_ENDPOINT`. The SDK appends `/v1development/profiles` to the base URL.
- **Separate destination.** If that endpoint sends traces to another vendor, set `endpoint` on `Maple.profilingLayer()` to your Maple ingest URL (`https://ingest.maple.dev` or `https://ingest.eu.maple.dev`) and set `MAPLE_INGEST_KEY` to your private key. This leaves your provider's trace destination unchanged.

Pass the [profiling options](/docs/explore/profiles#profiling-options) directly to `Maple.profilingLayer()`. Set `linkSpans: false` to collect service profiles without wrapping your tracer. If you already enable profiling through `Maple.layer` or `MapleFlush.make`, use that profiler on its own.

## Server-side `track()`

Some funnel steps only happen on the backend: a `signup_completed` in a webhook handler, a `plan_started` when billing confirms a subscription. `MapleEvents` posts those to Maple's [product events endpoint](/docs/product-events/api) so they land next to the browser SDK's `track()` calls, keyed to the same person.

```typescript
import { MapleEvents } from "@maple-dev/effect-sdk/server"
import { Effect } from "effect"

const EventsLive = MapleEvents.layer({ serviceName: "billing" })

const onSubscriptionCreated = Effect.fn("onSubscriptionCreated")(function* (
	userId: string,
	orgId: string,
	plan: string,
) {
	const events = yield* MapleEvents.MapleEvents
	yield* events.track("plan_started", { userId, groupId: orgId, attributes: { plan } })
})
```

`track(name, options)` buffers the event and returns immediately. Batches go out every 5 seconds, at 100 events, and when the layer's scope closes. `track` never fails the caller: a rejected batch is dropped with a rate-limited console warning.

Every field of `options` is optional: `userId`, `groupId`, `visitorId` (the browser cookie value, if your backend has it), `sessionId`, `timestamp`, `url`, `pagePath`, and `attributes` (coerced and capped exactly like the browser `track()`). Maple drops an event whose `timestamp` is more than 30 days old or a day ahead, and the SDK warns when it does.

The endpoint and ingest key resolve the same way as the tracer (`endpoint`/`ingestKey` in config, else `MAPLE_ENDPOINT`, `OTEL_EXPORTER_OTLP_ENDPOINT` or the region, and `MAPLE_INGEST_KEY`). Without a key, events are dropped with a one-shot warning.

Outside an Effect runtime, `MapleEvents.makeHandle(config)` returns a plain `{ track, identify, groupIdentify, flush, dispose }`. Call `dispose()` on shutdown so the last batch is sent.

### User and account properties

You can send properties such as a user's plan or an account's seat count on any event, or on their own with `identify` and `groupIdentify`:

```typescript
const recordPlanStarted = Effect.gen(function* () {
	const events = yield* MapleEvents.MapleEvents
	yield* events.track("plan_started", { userId, groupId: orgId, set: { plan }, groupSet: { plan } })

	// After sign-in: the user's properties, and the device they used before it.
	yield* events.identify(userId, {
		visitorId,
		set: { role: "admin" },
		setOnce: { signup_channel: "api" },
	})

	yield* events.groupIdentify(orgId, { seats: 12, industry: "fintech" })
})
```

`set` replaces a property, `setOnce` keeps the first value it ever had, and `unset` removes it. The `group*` forms do the same on the account. See [User and account properties](/docs/product-events/api#user-and-account-properties) for the rules.

## Verify

1. Start your application and send it a few requests.
2. In Maple, open **Explore → Traces**. The layer exports spans every 5 seconds and metrics every 10 seconds by default.
3. Each request should show up as one trace, with the spans you created with `Effect.withSpan` (or an HTTP server span, if you use Effect's HTTP server) at the root.

Your service also appears on the **Services** page once its first spans arrive.

## Troubleshooting

- **A warning about sending without an ingest key.** `MAPLE_INGEST_KEY` is not set in the process environment and no `ingestKey` was passed. Every request to Maple's ingest is rejected with `401`.
- **`401` responses with a key set.** The key is wrong, or it belongs to the other region. A key from an EU organization needs `MAPLE_REGION=eu` (or `region: "eu"`), and a US key needs the default region.
- **Telemetry goes somewhere else.** If `MAPLE_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT` is set, it wins over the region. A Kubernetes operator or platform can set `OTEL_EXPORTER_OTLP_ENDPOINT` for you; unset it or set `MAPLE_ENDPOINT` to the ingest you want.
- **Network.** From the machine running the app, run `curl -i https://ingest.maple.dev/v1/traces -X POST`. Any HTTP status code means the host can reach Maple.

## Next steps

- [Explore traces](/docs/explore/traces)
- [Continuous profiling](/docs/explore/profiles)
- [Track errors](/docs/errors/overview)
- [Create alert rules](/docs/alerting/alert-rules)
- [OpenTelemetry conventions](/docs/concepts/otel-conventions)
