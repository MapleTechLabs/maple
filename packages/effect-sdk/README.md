# @maple-dev/effect-sdk

OpenTelemetry traces, logs, and metrics for [Effect](https://effect.website) applications, powered by [Maple](https://maple.dev).

## Install

```bash
npm install @maple-dev/effect-sdk effect
```

## Server

Auto-detects commit SHA and deployment environment from common platform env vars (Railway, Vercel, Cloudflare Pages, Render).

`Maple.layer` always exports. The endpoint defaults to the public Maple ingest for your region (`https://ingest.maple.dev`, or `https://ingest.eu.maple.dev` with `region: "eu"` / `MAPLE_REGION=eu`), so supplying an ingest key is usually all you need. A missing key does **not** switch export off — that keeps keyless setups working against a local `maple start` sink or your own OTLP collector. Keyless against the public ingest is the one combination that can't work (it 401s), and it logs a one-shot warning.

> `MapleFlush.make` and the Cloudflare `make()` differ in one case: keyless against the public ingest, they no-op instead of warning. Keyless against any other endpoint, they export like `Maple.layer`.

```typescript
import { Maple } from "@maple-dev/effect-sdk/server"
import { Effect } from "effect"

const TracerLive = Maple.layer({ serviceName: "my-app" })

const program = Effect.log("Hello!").pipe(Effect.withSpan("hello"))

Effect.runPromise(program.pipe(Effect.provide(TracerLive)))
```

### CPU profiling with an existing tracer

On Node.js 20.16+ and Bun, `Maple.profilingLayer()` exports CPU profiles and links samples to spans from your existing Effect tracer. Provide your tracer layer with `Layer.provideMerge` so the profiler can read it at startup and your app keeps the other services it provides.

```typescript
import { Maple } from "@maple-dev/effect-sdk/server"
import { Layer } from "effect"

const TelemetryLive = Maple.profilingLayer({ serviceName: "my-app" }).pipe(Layer.provideMerge(MyTracerLive))
```

Match your tracer's service name and set the profile destination with the server options or environment variables below. Pass [profiling options](https://maple.dev/docs/explore/profiles/#profiling-options) directly to `Maple.profilingLayer()`. If you already use `Maple.layer()`, enable profiling there with `profiling: true`.

### Environment Variables

| Variable                      | Description                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `MAPLE_INGEST_KEY`            | Maple ingest key. Required by the public ingest                                                                     |
| `MAPLE_REGION`                | `us` (default) or `eu`. Used only when no endpoint is set                                                           |
| `MAPLE_ENDPOINT`              | Ingest endpoint URL. Defaults to the region's public ingest                                                         |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Endpoint fallback, honored when `MAPLE_ENDPOINT` is unset                                                           |
| `MAPLE_ENVIRONMENT`           | Deployment environment override                                                                                     |
| `MAPLE_REPOSITORY_URL`        | Repository URL, emitted as `vcs.repository.url.full`                                                                |
| `OTEL_SERVICE_NAME`           | Service name fallback when `serviceName` is omitted                                                                 |
| `OTEL_RESOURCE_ATTRIBUTES`    | Extra resource attributes, `key=value` pairs (later writers win)                                                    |
| `OTEL_TRACES_SAMPLER`         | Head sampler, used when `traceSampleRate` is omitted. See [Sampling](#sampling)                                     |
| `OTEL_TRACES_SAMPLER_ARG`     | Ratio for the `traceidratio` samplers, `0` to `1`                                                                   |
| `OTEL_EXPORTER_OTLP_HEADERS`  | Export request headers for `OTEL_EXPORTER_OTLP_ENDPOINT`, `name=value` pairs. See [Export headers](#export-headers) |

Commit SHA is auto-detected from `COMMIT_SHA`, `RAILWAY_GIT_COMMIT_SHA`, `VERCEL_GIT_COMMIT_SHA`, `CF_PAGES_COMMIT_SHA`, or `RENDER_GIT_COMMIT`.

Environment is auto-detected from `MAPLE_ENVIRONMENT`, then `RAILWAY_ENVIRONMENT_NAME`, then `DEPLOYMENT_ENV`, then `VERCEL_ENV`, then `NODE_ENV`, falling back to `"development"`. Set `MAPLE_ENVIRONMENT` explicitly when you want a custom label (for example `"staging"` instead of `NODE_ENV=production`).

### Sampling

Every trace is exported by default. `traceSampleRate` keeps a share of them:

```typescript
const TracerLive = Maple.layer({
	serviceName: "my-effect-app",
	// Keep one trace in ten.
	traceSampleRate: 0.1,
})
```

The decision is made once, where a trace starts, from its trace id. A span that
joins an existing trace follows that trace's decision, whether its parent ran in
this process or arrived in a `traceparent` header. Kept traces carry the W3C
threshold (`tracestate: ot=th:...`), so Maple weights each one by the inverse of
the rate and request counts stay realistic.

Without the option, `Maple.layer` and `MapleFlush.make` read the OTel-standard
variables. The option always wins over them.

| `OTEL_TRACES_SAMPLER`                      | Result                                                       |
| ------------------------------------------ | ------------------------------------------------------------ |
| `always_on`, `parentbased_always_on`       | Every trace (the default)                                    |
| `always_off`, `parentbased_always_off`     | No new traces                                                |
| `traceidratio`, `parentbased_traceidratio` | The share in `OTEL_TRACES_SAMPLER_ARG`, `1` when it is unset |

A name and its `parentbased_` form behave the same: a child always follows its
parent here. Any other sampler name logs one warning and samples everything.

Things to know:

- The weight is recorded by the service that starts the trace. A downstream
  service that joins it keeps the decision but not the weight, because only
  `traceparent` is propagated between Effect services, so its request counts
  are not scaled up. Sample at the edge and read rates there, or keep
  downstream services unsampled.
- A dropped trace exports none of its spans, failed ones included, so error
  tracking sees the kept share of errors. Logs and server-side `track()`
  events are not sampled; a log line can name a trace that was dropped.
- The weight Maple stores is capped at 10000, so a rate below `0.0001`
  undercounts.
- The Cloudflare `make` takes the option only. It does not read
  `OTEL_TRACES_SAMPLER`, because a Worker's `env` arrives after its first span
  has started.

### Export headers

`OTEL_EXPORTER_OTLP_HEADERS` adds headers to the trace, log, metric and profile
export requests, for a collector or proxy that needs its own:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT="https://collector.internal:4318"
OTEL_EXPORTER_OTLP_HEADERS="X-Scope-OrgID=team-a,x-api-key=abc%20123"
```

The headers belong to that exporter: they are sent only when
`OTEL_EXPORTER_OTLP_ENDPOINT` is the endpoint in use. With `MAPLE_ENDPOINT`, an
`endpoint` option or the default Maple ingest they are ignored, so a credential
set for another backend is never sent to Maple.

Values may be URL-encoded. A pair with an invalid name or value is skipped with
one warning. The headers the SDK sets itself win: an ingest key (`ingestKey` or
`MAPLE_INGEST_KEY`) replaces an `Authorization` entry, and `content-type`,
`user-agent` and `x-maple-sdk` cannot be overridden. Without an ingest key, an
`Authorization` or `x-maple-ingest-key` entry authenticates the export. The
Cloudflare `make` reads the variables from `env`. Server-side `track()` events
do not use these headers.

## Cloudflare Workers

The Workers preset uses a custom flushable tracer + Effect logger — Workers don't run Node-style background tasks, so spans and logs are buffered in-isolate and drained inside `ctx.waitUntil()` after each request. Construct once at module scope; `flush(env)` resolves env lazily on the first call.

```typescript
import * as MapleCloudflareSDK from "@maple-dev/effect-sdk/cloudflare"
import { Layer } from "effect"
import { HttpRouter } from "effect/http"

const telemetry = MapleCloudflareSDK.make({
	serviceName: "my-worker",
	// Optional: drop noisy spans before they hit OTLP (prefix match).
	// dropSpanNames: ["McpServer/Notifications."],
	// Optional: classify expected 4xx failures as successful spans.
	// anticipatedErrorIdentifiers: ["@my-app/http/NotFoundError"],
})

const { handler } = HttpRouter.toWebHandler(Routes.pipe(Layer.provideMerge(telemetry.layer)))

export default {
	async fetch(req: Request, env: Env, ctx: ExecutionContext) {
		const res = await handler(req)
		ctx.waitUntil(telemetry.flush(env))
		return res
	},
}
```

`telemetry.layer` MUST live in the same runtime as your routes — provide it to the layer composition you hand to `HttpRouter.toWebHandler`, not a separate per-request runtime, or your spans won't pick up the Tracer reference.

When no ingest key is set (neither `ingestKey` nor `MAPLE_INGEST_KEY`) and the endpoint is the public Maple ingest, the SDK runs in no-op mode: buffers are drained so they don't grow across the isolate's lifetime, but no requests are made. Against any other endpoint (a local `maple start`, your own collector) it exports without an `Authorization` header. After a transient flush failure (network, timeout, 408, 429, 5xx), the failed batch is restored ahead of newer telemetry and that signal sleeps 60s, or as long as the response's `Retry-After` says (1s to 10min), before retrying. A batch the endpoint refuses for good is not retried: a 413 halves the request until only the oversized items are dropped (at most 16 splits per request, so one refused at any size costs a bounded number of POSTs), and any other 4xx drops the batch, logged once per status. Requests carry at most 1000 items. Trace and log cooldowns are independent. An outage is logged once per signal (`flush failed`), its retries are silent, and one `flush recovered` line follows when export works again.

### Cloudflare-specific options

The [span options](#span-options) apply here too.

| Option            | Description                                                   |
| ----------------- | ------------------------------------------------------------- |
| `excludeLogSpans` | Skip Effect log spans in OTLP log attributes. Default `false` |
| `tracesPath`      | OTLP traces path appended to `endpoint`. Default `/v1/traces` |
| `logsPath`        | OTLP logs path appended to `endpoint`. Default `/v1/logs`     |

The same `MAPLE_ENDPOINT` / `MAPLE_REGION` / `MAPLE_INGEST_KEY` / `MAPLE_ENVIRONMENT` env vars apply, read from the Workers `env` binding.

Server spans follow the OTEL HTTP semantic conventions for status: a 5xx response marks the span `Error` (with an `HttpServerErrorResponse` exception event) even when the handler returned it as a plain response — which is what `HttpRouter.toWebHandler` and alchemy's Worker bridge do with a defect — while 4xx responses stay `Ok`.

### alchemy Workers

Alchemy's Worker bridge owns the request lifecycle: it traces every fetch with Effect's HTTP tracer, opens a scope per event and closes it after the response through `ctx.waitUntil`. `telemetry.requestLayer` plugs into that — the same exporters plus a flush when the scope closes — so there is no `waitUntil` to write:

```typescript
import * as Telemetry from "alchemy/Telemetry"

export default class Api extends Cloudflare.Worker<Api>()(
	"api",
	props,
	Effect.gen(function* () {
		// ...
		return { fetch: HttpRouter.toHttpEffect(AppLayer) }
	}).pipe(Effect.provide(Telemetry.layer(telemetry.requestLayer))),
) {}
```

`@maple-dev/alchemy/telemetry` wraps this as `Maple.Telemetry({ serviceName, ingestKey })`, which also binds the ingest key onto the Worker at deploy time.

## Client (Browser and React Native)

All configuration must be provided programmatically since browsers don't have access to environment variables.

```typescript
import { Maple } from "@maple-dev/effect-sdk/client"
import { Effect } from "effect"

const TracerLive = Maple.layer({
	serviceName: "my-frontend",
	ingestKey: "maple_pk_...",
	region: "eu", // omit for the US region
})

const program = Effect.log("Hello!").pipe(Effect.withSpan("hello"))

Effect.runPromise(program.pipe(Effect.provide(TracerLive)))
```

`Maple.layer` sends telemetry every 5 seconds (`tracerExportInterval`), when the tab is
hidden or closes, and when the layer is released. `OtlpExporter.Flusher` sends what is
pending. It runs the same engine as [`MapleFlush.make`](#client--browser), which adds
global error capture, Web Vitals and a `flush()` you can call outside Effect.

### React Native

Use the explicit `@maple-dev/effect-sdk/client` entry point with a compatible
Effect 4 version (see `peerDependencies`). `Maple.layer` and `MapleFlush.make`
can export Effect traces, logs, and metrics using the runtime's `fetch`,
`AbortController`, `TextEncoder`, and `TextDecoder`. `identify()` and `clearIdentity()` still
control `user.id` on Effect spans.

React Native's `window` does not imply a browser DOM. Browser sessions, replay,
and automatic `session.id` linking are skipped when `document` is absent;
browser session events (`track`) are not exported in this environment. Native
app lifecycle flushing and global native error capture require integration by
the host app; the browser handlers below do not provide those integrations.

Regression coverage uses React Native-shaped globals and the real OTLP layers
with a mocked HTTP transport. It does not certify a particular Expo, Hermes,
or device version.

### Uncaught errors (built in)

`MapleFlush.make` from `/client` registers `error` and `unhandledrejection`
handlers, so a throw that never went through an Effect span still reaches error
tracking. Each one becomes a span with status `Error` and an `exception` event —
the same shape a failed Effect span produces, so browser crashes group beside
server-side errors rather than in a silo.

Turn it off with `captureGlobalErrors: false` when another tracker already owns
the page's global handlers.

To drop some of them, pass `errors` with `ignore`, `allowUrls`, `denyUrls` or
`beforeCapture`, the options `@maple-dev/browser` takes. It covers
`captureException` too. Failures of Effect spans are filtered by
`anticipatedErrorIdentifiers` and `isAnticipatedError` instead.

An error your app _catches_ never reaches those handlers — catching it is what
stops it. Report those explicitly; a React error boundary is the usual caller,
and without this a boundary-caught crash is invisible in production:

```typescript
const telemetry = MapleFlush.make({ serviceName: "my-frontend", ... })

class ErrorBoundary extends Component<Props, State> {
	componentDidCatch(error: unknown, info: ErrorInfo) {
		telemetry.captureException(error, {
			name: "browser.react_error_boundary",
			attributes: { "maple.react.component_stack": info.componentStack ?? "" },
		})
	}
	// …
}
```

### Session replay & sessions (built in)

The browser presets (`Maple.layer` and `MapleFlush.make`) record **rrweb session replays by default** — no separate browser SDK needed. Every span carries a `session.id`, the session appears in Maple's Sessions UI with its linked traces, and the recording is playable next to them.

```typescript
const TracerLive = Maple.layer({
	serviceName: "my-frontend",
	ingestKey: "maple_pk_...",
	region: "eu", // omit for the US region
	replay: {
		sampleRate: 0.1, // record 10% of sessions (default 1)
		maskAllInputs: true, // default
		maskAllText: false, // default
		canvasFps: 1, // record <canvas> (e.g. charts) at 1 fps; off by default, never with maskAllText
	},
})
```

- **Bundle size:** the replay engine (rrweb included) loads through a dynamic import, so it lands in a code-split chunk (~360 kB) fetched only when replay is enabled _and_ the session is sampled. The base client bundle stays ~13 kB.
- **Vendored dependency:** rrweb (MIT) is bundled into that chunk rather than declared in `dependencies`, so it will not appear in your lockfile or in `npm ls` output. Note it directly if your license or supply-chain audit enumerates transitive packages.
- **Opt out** with `replay: { enabled: false }`. Unsampled or disabled sessions still appear in the Sessions UI (metadata rows + linked traces, no recording); turn that off too with `emitSessionMeta: false`.
- **Tab lifecycle:** recording suspends on `visibilitychange → hidden` (flushing the tail with `keepalive`) and resumes when the tab becomes visible again, rotating to a fresh session after 30 minutes of inactivity.
- **Identify users** at any point — the id is attached to the session's next-posted metadata row _and_ stamped as `user.id` on every span the client tracer creates from then on (traces become user-attributable, not just session-grouped). Spans created before you call it stay anonymous. Pass `null` or `undefined` after sign-out to make future telemetry anonymous again.

```typescript
import { identify } from "@maple-dev/effect-sdk/client"

identify(user.id)
identify(null)
```

Inside an Effect program (e.g. once a login flow resolves the user) use the Effect-returning form:

```typescript
import { Maple } from "@maple-dev/effect-sdk/client"

yield * Maple.identify(user.id)
```

- **Clear the identity** on logout with `clearIdentity()` — the explicit inverse of `identify()`. Metadata rows and spans go back to anonymous (no `user.id`) from then on; the session itself continues.

```typescript
import { clearIdentity } from "@maple-dev/effect-sdk/client"

clearIdentity()

// or, inside an Effect program:
import { Maple } from "@maple-dev/effect-sdk/client"
yield * Maple.clearIdentity
```

- **Identify with the full identity**, not just an id — email, name, and the company/team the Sessions UI groups by. Each call replaces the identity rather than merging it (merging would leak a signed-out user's email into whoever signs in next on a shared device).

```typescript
identify({
	id: user.id,
	email: user.email,
	groupId: org.id,
	groupName: org.name,
	traits: { plan: "pro" },
})
```

- **Custom events** with `track(name, props)` — recorded as a `session_events` row with `Type='custom'`, so a product event reads inline in the session transcript next to the clicks and requests around it. Calls made before the client finishes starting are queued.

```typescript
import { track } from "@maple-dev/effect-sdk/client"

track("checkout_completed", { plan: "pro", seats: 12 })

// or, inside an Effect program:
yield * Maple.track("checkout_completed", { plan: "pro" })
```

- **Cross-subdomain visitors.** The persistent visitor id lives in localStorage _and_ a cookie scoped to your registered domain, so a marketing site on `example.com` and the app on `app.example.com` resolve to the same `VisitorId` — that is what links an anonymous pre-signup visit to the account it becomes. Session ids stay per-origin. Scope it with `privacy: { crossSubdomainCookie, cookieDomain }`.

- **Consent.** `privacy: { requireConsent: true }` holds all capture until `setConsent(true)`. Global Privacy Control is honored by default and suppresses the persistent visitor id. A span exports only if capture was open when it started and stayed open, so nothing from before a grant or across a revoke is sent.

If `@maple-dev/browser` is also on the page, it owns the session and this SDK's replay/emission stands down automatically — exactly one recorder runs, and spans link to that session via the shared sink. Use one or the other for replay, not both.

### Auth via a proxy

In the browser, `ingestKey` is auth only: it sets the `Authorization: Bearer` header and never decides
whether a feature runs. Leave it unset and traces, logs, metrics, session rows and replay all still
send, just without that header. That is the setup for a first-party proxy (to get past ad blockers,
or to keep the key out of the bundle): point `endpoint` at the proxy and have it attach the key.

```typescript
const TracerLive = Maple.layer({
	serviceName: "my-frontend",
	endpoint: "https://telemetry.myapp.com", // adds Authorization server-side
})
```

`replay.enabled` and `emitSessionMeta` are the only switches for replay and session rows. Keyless
against Maple's hosted ingest cannot work (it answers 401), so that one combination logs a warning.

## Foldkit

`@maple-dev/effect-sdk/foldkit` instruments a [Foldkit](https://github.com/foldkit/foldkit) app. It builds on `MapleFlush.make` (flush on unload, sessions, replay, global error capture) and wraps the config you pass to `Runtime.makeApplication`:

```typescript
import { MapleFoldkit } from "@maple-dev/effect-sdk/foldkit"
import { Runtime } from "foldkit"
import type { UrlRequest } from "foldkit/navigation"
import type { Url } from "foldkit/url"

const maple = MapleFoldkit.make({
	serviceName: "acme-web",
	ingestKey: "maple_pk_...",
	routeName: (pathname) => routeOfPath(pathname)._tag,
})

Runtime.run(
	Runtime.makeApplication(
		maple.instrument({
			Model,
			init,
			update,
			view,
			resources: ResourcesLive,
			container,
			routing: {
				onUrlRequest: (request: UrlRequest) => Message.ClickedLink({ request }),
				onUrlChange: (url: Url) => Message.ChangedUrl({ url }),
			},
		}),
	),
)
```

Annotate the `routing` callback parameters: TypeScript cannot infer them through `instrument`.

What it records:

- **Commands.** Foldkit runs every Command in a span named after it. Those spans are grouped under a `pageload <route>` or `navigate <route>` span, together with the Commands their result Messages start, and `HttpClient`/RPC spans nest inside with `traceparent` sent to your backend. Each Command carries `maple.foldkit.message`, the Message that started it.
- **Only Commands that did work.** A Command that finished without starting a child span (focus, scroll, a hover delay) is dropped. Failed Commands always export; `keepCommands` exports named ones regardless.
- **Scrubbed args.** Command args become span attributes in Foldkit. By default only args whose key ends in `Id`/`Ids`, booleans and nulls export; every other value is `[redacted]`. `commandArgs: { allow: ["provider"] }` exports more keys by name, `"all"` and `"none"` switch it wholesale.
- **Crashes.** A runtime crash is reported as an exception with the Message that crashed it and the last 20 Message tags, then flushed.
- **Slow phases.** `update` over 16ms and `view` or DOM patch over 50ms become `foldkit.update`, `foldkit.view` and `foldkit.patch` spans. Set `slowPhases` to change the budgets (`0` records every run) or `false` to turn it off.
- **Navigation length.** A navigation never runs past 30 seconds from its start; one that hits the cap or is open when the page goes away carries `maple.navigation.interrupted: true`.
- **Web vitals.** With `webVitals: true` (a `MapleFlush.make` option), LCP, CLS, INP, FCP and TTFB are reported as `browser.web_vital` log events linked to the `pageload` span.

| Option                 | Default                               |                                                                               |
| ---------------------- | ------------------------------------- | ----------------------------------------------------------------------------- |
| `commandArgs`          | `"ids"`                               | Which Command args export                                                     |
| `keepCommands`         | `[]`                                  | Commands exported even without a child span                                   |
| `sampleCommands`       | `{}`                                  | Per-Command sample rates outside a navigation, e.g. `{ SendHeartbeat: 0.01 }` |
| `navigationSampleRate` | `1`                                   | Share of navigations traced; their Commands follow the decision               |
| `routeName`            | the path                              | Navigation span name from the URL path, e.g. a route template                 |
| `slowPhases`           | `{ Update: 16, View: 50, Patch: 50 }` | Slow-phase budgets in ms, or `false`                                          |

Every `MapleFlush.make` option is accepted too.

## Manual flush

On the server, `Maple.layer` batches in the background and exports on a timer, on batch overflow, or when its scope closes. There is no way to force an export, so a short-lived process that exits before the timer fires loses its last spans. In the browser, `Maple.layer` already flushes when the tab is hidden or closes, and `OtlpExporter.Flusher` sends what is pending from inside Effect; use `MapleFlush.make()` there to flush from code outside Effect.

`MapleFlush.make()` (available from both `/server` and `/client`) swaps the background exporter for the same buffer-backed tracer/logger the Cloudflare preset uses, and returns an explicit `flush()`:

```typescript
export interface FlushableTelemetry {
	readonly layer: Layer.Layer<never>
	readonly flush: () => Promise<void> // drain buffers → POST now (never rejects)
	readonly dispose: () => Promise<void> // stop the auto-flush timer/listeners + final flush
}
```

Both presets run a background auto-flush every 5s by default (configurable via `autoFlushInterval`, or `false` to flush purely on demand), so it's a safe drop-in for `Maple.layer` with manual flush layered on top. Effect metrics are cumulative, but the flushable presets only post a new snapshot after a metric changes; an unchanged registry does not generate a metrics request on every flush tick.

### Server / Node

```typescript
import { MapleFlush } from "@maple-dev/effect-sdk/server"

const telemetry = MapleFlush.make({ serviceName: "my-app" }) // same env auto-detect as Maple.layer

// ...provide telemetry.layer to your runtime...
await telemetry.flush() // force an export at a checkpoint
await telemetry.dispose() // before exit: stop the timer + final flush
```

### Client / Browser

```typescript
import { MapleFlush } from "@maple-dev/effect-sdk/client"

const telemetry = MapleFlush.make({
	serviceName: "my-frontend",
	ingestKey: "maple_pk_...",
	region: "eu", // omit for the US region
	// flushOnUnload: true (default) registers pagehide / visibilitychange→hidden handlers
})
// telemetry.layer keeps the replay-session trace linking from Maple.layer.
```

By default the client preset flushes on `pagehide` and `visibilitychange→hidden` so the tail of a session isn't lost when the tab goes away. Flush uses `fetch` with `keepalive`, **not** `navigator.sendBeacon`: Maple's ingest authenticates via the `Authorization` header (no query-param auth) and sendBeacon can't set headers, so it would 401 whenever an ingest key is set. `keepalive` carries the header and survives unload, within a limit: browsers cap the in-flight keepalive bodies of one document at 64 KiB combined. The SDK keeps a 48 KiB budget for them, shared with the session writes, and OTLP uses at most 32 KiB of it. On unload the newest items of each signal go first, in a body of at most about 14 KiB (less when less of the budget is free). Older items follow in a second request, which keeps `keepalive` only while it still fits OTLP's share; without it, the browser terminates that request with the document.

## Configuration

Both server and client layers accept these options:

| Option                  | Required                      | Description                                                                                |
| ----------------------- | ----------------------------- | ------------------------------------------------------------------------------------------ |
| `serviceName`           | Yes                           | Service name reported in telemetry                                                         |
| `region`                | No                            | `"us"` (default) or `"eu"`. Ignored when an endpoint is set                                |
| `endpoint`              | No                            | Ingest endpoint URL. Overrides `region`; env endpoints do too on the server                |
| `ingestKey`             | Required by the public ingest | Maple ingest key, sent only as `Authorization`. See [Auth via a proxy](#auth-via-a-proxy)  |
| `serviceVersion`        | No                            | Override auto-detected commit SHA                                                          |
| `serviceNamespace`      | No                            | Logical group, emitted as `service.namespace`                                              |
| `repositoryUrl`         | No (server / Cloudflare only) | Repository URL, emitted as `vcs.repository.url.full`                                       |
| `environment`           | No                            | Override auto-detected environment                                                         |
| `attributes`            | No                            | Additional resource attributes (highest precedence)                                        |
| `maxBatchSize`          | No (server only)              | Max batch size for export                                                                  |
| `tracerExportInterval`  | No                            | Trace export interval                                                                      |
| `loggerExportInterval`  | No                            | Log export interval                                                                        |
| `metricsExportInterval` | No (server only)              | Metrics export interval                                                                    |
| `shutdownTimeout`       | No                            | Graceful shutdown timeout                                                                  |
| `traceSampleRate`       | No (server / Cloudflare only) | Share of new traces to export, `0` to `1`. Default: every trace. See [Sampling](#sampling) |
| `onDrop`                | No                            | Called with `{ signal, count, total, reason }` when spans or log records are dropped       |

`onDrop` reports `reason: "queue_full"` when a buffer is full and, on the flushable presets,
`reason: "rejected"` when the endpoint refused a batch for good. Without it the SDK warns
on `console` when a signal's dropped total reaches 1, 10, 100, and so on.

`excludeLogSpans` (skip Effect log spans in OTLP log attributes) and the
[span options](#span-options) below are accepted by every preset. `MapleFlush.make`
replaces the four interval options with `autoFlushInterval`; it and the
Cloudflare `make` add `tracesPath`, `logsPath`, and `metricsPath`.

### Span options

Every preset (`Maple.layer`, `MapleFlush.make`, the Cloudflare `make`) takes
the same options for dropping spans and classifying expected failures:

| Option                        | Description                                                                                                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dropSpanNames`               | Span name prefixes to drop before export. Only the matching span is dropped; its children still export                                                                                |
| `dropSpanSubtrees`            | Span name prefixes whose span and every descendant are dropped, whatever the descendants are called (DB queries, HTTP calls, ...)                                                     |
| `dropSpan`                    | `(span) => boolean` on each finished span (`name`, `kind`, `attributes`, `exit`); `true` drops it                                                                                     |
| `anticipatedErrorIdentifiers` | Stable `_tag` / `Error.name` identifiers of expected failures; exported as `Ok` without an exception. A failure wrapped in an `{ error: … }` envelope is matched on the body's `_tag` |
| `isAnticipatedError`          | `(error) => boolean`, for expected failures a tag can't single out (e.g. a driver error that is only expected for a duplicate key)                                                    |
| `baggageAttributes`           | W3C Baggage keys to copy onto every span as attributes. Off by default. See [Baggage](#baggage)                                                                                       |

A server span that answered 5xx stays `Error` even when its failure is
anticipated. A span is dropped when every failure in it carries Effect's
`ErrorReporter.ignore` flag (unmatched-route 404s), it has no defect, and no
failure matches your anticipated errors (those export as `Ok` instead).

```typescript
const TracerLive = Maple.layer({
	serviceName: "worker",
	// The idle poll loop and everything under it: no spans at all.
	dropSpanSubtrees: ["JobQueue.poll"],
	// An expected outcome, not an error.
	anticipatedErrorIdentifiers: ["DuplicateDocument"],
})
```

Two things to know before using `dropSpanSubtrees`:

- The span starts unsampled, so outgoing HTTP calls under it send `traceparent`
  with the sampled flag off. Downstream services that honour it drop their part
  of the trace too.
- Errors inside the subtree never reach error tracking. Keep real work (e.g.
  processing a job a poll found) outside the dropped span, or use `dropSpan` to
  drop only the polls that found nothing.

Effect's span levels do the same without any Maple option:
`Effect.withSpan("JobQueue.poll", { level: "Debug" })` plus
`Tracer.MinimumTraceLevel` set to `"Info"` leaves that span and its subtree
unsampled.

Client-only options:

| Option                 | Default | Description                                                                       |
| ---------------------- | ------- | --------------------------------------------------------------------------------- |
| `replay.enabled`       | `true`  | Record rrweb session replays (lazy code-split chunk)                              |
| `replay.sampleRate`    | `1`     | Fraction of sessions to record, 0–1                                               |
| `replay.maskAllInputs` | `true`  | Mask all `<input>` values in the recording                                        |
| `replay.maskAllText`   | `false` | Mask all text in the recording                                                    |
| `emitSessionMeta`      | `true`  | Post session metadata rows so unrecorded sessions still appear in the Sessions UI |

### Baggage

W3C Baggage travels with a request but is not stored anywhere by default.
`baggageAttributes` copies the keys you name onto every span, as attributes of
the same name:

```typescript
const TracerLive = Maple.layer({
	serviceName: "api",
	baggageAttributes: ["tenant.id", "plan"],
})
```

It is opt-in and an allowlist because baggage can carry user data: a key you did
not name is never stored. An attribute a span sets itself wins over the copy.

On a server the SDK reads the `baggage` header of the request being served, so
the HTTP server span and every span under it carry the keys, with no middleware
to add. Baggage you put in scope yourself through Effect's
`HttpTraceContext.CurrentBaggage` (effect 4.1.8 or later) wins over the header,
and is the only source outside a request, for example in the browser.

## License

MIT
