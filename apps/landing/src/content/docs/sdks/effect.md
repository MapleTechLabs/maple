---
title: "Maple Effect SDK for OpenTelemetry"
description: "OpenTelemetry traces, logs, and metrics for Effect apps on Node.js, Bun, Deno, browsers, Cloudflare Workers, Effect UI, and Foldkit."
group: "Instrumentation"
order: 1
navLabel: "Effect"
sdk: "effect"
---

`@maple-dev/effect-sdk` is Maple's SDK for Effect applications. It runs on Node.js, Bun, Deno, browsers and Cloudflare Workers. It provides an Effect Layer that sets up OpenTelemetry traces, logs and metrics, fills in resource attributes from the runtime and sends everything to Maple's ingest for your region. In most setups an ingest key from **Settings → Ingestion** is the only configuration it needs.

## Install

For Effect 4 (`effect` 4.1.6 or later):

```bash
npm install @maple-dev/effect-sdk effect
```

### Effect 3

The SDK needs Effect 4. On Effect 3, send traces, logs and metrics to Maple with Effect's own OTLP layer:

```bash
npm install effect@^3.21 @effect/platform@^0.96 @effect/opentelemetry@^0.63
```

```typescript
import { Otlp } from "@effect/opentelemetry"
import { FetchHttpClient } from "@effect/platform"
import { Effect, Layer } from "effect"

const MapleLive = Otlp.layerJson({
	baseUrl: "https://ingest.maple.dev", // EU: https://ingest.eu.maple.dev
	headers: { Authorization: `Bearer ${process.env.MAPLE_INGEST_KEY}` },
	resource: {
		serviceName: "my-app",
		attributes: { "deployment.environment.name": "production" },
	},
}).pipe(Layer.provide(FetchHttpClient.layer))

const program = Effect.log("Hello from Effect!").pipe(Effect.withSpan("hello-maple"))

Effect.runPromise(program.pipe(Effect.provide(MapleLive)))
```

The options on the pages below describe the Effect 4 SDK.

## Pick your platform

The SDK ships five entry points, each with its own page:

- [**Server**](/docs/sdks/effect-server): Node.js, Bun, Deno. Background export fiber, configuration from environment variables, graceful shutdown.
- [**Browser**](/docs/sdks/effect-client): single-page apps. Configuration passed in code, browser metadata added to resource attributes, session replay.
- [**Cloudflare Workers**](/docs/sdks/effect-cloudflare): short-lived isolates. In-isolate buffering, `flush()` in `ctx.waitUntil`, configuration read from the Worker `env` on first flush.
- [**Effect UI**](/docs/sdks/effect-ui): Effect UI (`effect/ui`) apps. Navigation traces, Command and query interaction stories, scrubbed args, failure reports and slow-phase spans.
- [**Foldkit**](/docs/sdks/effect-foldkit): Foldkit apps. Wraps the browser entry point and groups Command spans under page loads and navigations, with crash reports and slow-phase spans.

Already have an OpenTelemetry provider on Node.js or Bun? [Add CPU profiling to your existing Effect tracer](/docs/sdks/effect-server#profile-with-a-custom-tracer) with `Maple.profilingLayer()`. Your provider keeps its global configuration, sampler and exporters.

## Custom spans

Use `Effect.withSpan` to trace operations. Add attributes with `Effect.annotateCurrentSpan`:

```typescript
import { Effect } from "effect"

const processOrder = (orderId: string) =>
	Effect.gen(function* () {
		yield* Effect.annotateCurrentSpan("order.id", orderId)
		yield* Effect.annotateCurrentSpan("payment.method", "card")
		const result = yield* chargePayment(orderId)
		return result
	}).pipe(Effect.withSpan("process-order"))
```

Service map edges come from instrumented client spans that propagate `traceparent` to an instrumented callee, not from attributes such as `peer.service`. See [Service map](/docs/explore/service-map).

## Log correlation

`Effect.log` includes the trace context when called inside a span, with no extra setup:

```typescript
const program = Effect.gen(function* () {
	yield* Effect.log("Processing started")
	yield* doWork()
	yield* Effect.log("Processing complete")
}).pipe(Effect.withSpan("process"))
```

Logs emitted inside spans are correlated with the active trace in the Maple dashboard.

## Configuration reference

Options for `Maple.layer()` on the server and browser entry points, and for `make()` on the Cloudflare entry point. The span options apply to every entry point. The Cloudflare-only options are on the [Cloudflare page](/docs/sdks/effect-cloudflare#cloudflare-specific-config).

| Option                        | Type                              | Entry points       | Description                                                                                                                                                                                                       |
| ----------------------------- | --------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serviceName`                 | `string`                          | all                | Service name on traces, logs and metrics. Required in the browser. On the server and Cloudflare it falls back to `OTEL_SERVICE_NAME`, then `"unknown"`                                                            |
| `region`                      | `"us" \| "eu"`                    | all                | Region of your Maple organization. Defaults to `"us"`. Server and Cloudflare fall back to `MAPLE_REGION`. Ignored when an endpoint is set in config or env                                                        |
| `endpoint`                    | `string`                          | all                | Ingest base URL, for a proxy, collector or [Maple Local](/docs/local-mode). Overrides `region`. Server and Cloudflare fall back to `MAPLE_ENDPOINT`, then `OTEL_EXPORTER_OTLP_ENDPOINT`, then the region's ingest |
| `ingestKey`                   | `string`                          | all                | Ingest key, sent as `Authorization: Bearer`. Server and Cloudflare fall back to `MAPLE_INGEST_KEY`. Maple's hosted ingest rejects requests without one                                                            |
| `serviceVersion`              | `string`                          | all                | Service version. Server and Cloudflare fall back to the commit SHA from the environment                                                                                                                           |
| `serviceNamespace`            | `string`                          | all                | Logical group, emitted as the `service.namespace` resource attribute                                                                                                                                              |
| `environment`                 | `string`                          | all                | Deployment environment. Server and Cloudflare fall back to `MAPLE_ENVIRONMENT`, `RAILWAY_ENVIRONMENT_NAME`, `DEPLOYMENT_ENV`, `VERCEL_ENV`, `NODE_ENV`, then `"development"`                                      |
| `repositoryUrl`               | `string`                          | server, Cloudflare | Repository URL, emitted as `vcs.repository.url.full`. Falls back to `MAPLE_REPOSITORY_URL`, then GitHub Actions or Vercel git metadata                                                                            |
| `attributes`                  | `Record<string, unknown>`         | all                | Extra resource attributes. They take precedence over `OTEL_RESOURCE_ATTRIBUTES` entries with the same key                                                                                                         |
| `privacy`                     | `PrivacyOptions`                  | browser            | Consent gating, visitor-id storage and email capture. See [Privacy](/docs/sdks/effect-client#privacy)                                                                                                             |
| `replay`                      | `ClientReplayConfig`              | browser            | Session replay settings. See [Session Replay & Sessions](/docs/sdks/effect-client#session-replay-and-sessions)                                                                                                    |
| `emitSessionMeta`             | `boolean`                         | browser            | Post session metadata rows for sessions without a recording. Default `true`                                                                                                                                       |
| `maxBatchSize`                | `number`                          | server             | Max telemetry items per export batch                                                                                                                                                                              |
| `maxQueueSize`                | `number`                          | server             | Spans and log records held for export, per signal, before new ones are dropped. Default `2048`, or `maxBatchSize` if larger                                                                                       |
| `onDrop`                      | `(drop: ExportDrop) => void`      | all                | Called with `{ signal, count, total, reason }` when the SDK drops telemetry: `queue_full`, or `rejected` on presets with a `flush()`. Without it the SDK warns on `console` at 1, 10, 100, ... dropped            |
| `loggerExportInterval`        | `Duration.Input`                  | server, browser    | Export interval for logs                                                                                                                                                                                          |
| `metricsExportInterval`       | `Duration.Input`                  | server             | Export interval for metrics                                                                                                                                                                                       |
| `tracerExportInterval`        | `Duration.Input`                  | server, browser    | Export interval for traces                                                                                                                                                                                        |
| `shutdownTimeout`             | `Duration.Input`                  | server, browser    | Graceful shutdown timeout                                                                                                                                                                                         |
| `profiling`                   | `boolean \| ProfilingOptions`     | server             | Continuous CPU profiling on Node.js (20.16+) and Bun. Off by default. Pass `true` for defaults or `{ window, samplingIntervalMicros, linkSpans }`. See [Continuous profiling](/docs/explore/profiles)             |
| `excludeLogSpans`             | `boolean`                         | all                | Skip Effect log spans in OTLP log attributes. Default `false`                                                                                                                                                     |
| `dropSpanNames`               | `ReadonlyArray<string>`           | all                | Drop spans whose name starts with any of these prefixes. Only the matching span is dropped; its children still export                                                                                             |
| `dropSpanSubtrees`            | `ReadonlyArray<string>`           | all                | Drop spans whose name starts with any of these prefixes, together with every span under them. See [Dropping spans](#dropping-spans)                                                                               |
| `dropSpan`                    | `(span: FinishedSpan) => boolean` | all                | Called with each finished span (`name`, `kind`, `attributes`, `exit`). Return `true` to drop it                                                                                                                   |
| `anticipatedErrorIdentifiers` | `ReadonlyArray<string>`           | all                | `_tag` / `Error.name` values of expected failures. Spans failing only with these export as `Ok`, with no `exception` event                                                                                        |
| `isAnticipatedError`          | `(error: unknown) => boolean`     | all                | Predicate form of `anticipatedErrorIdentifiers`, for failures a tag can't single out                                                                                                                              |
| `traceSampleRate`             | `number`                          | server, Cloudflare | Share of new traces to export, `0` to `1`. Default: every trace. See [Sampling](/docs/sdks/effect-server#sampling)                                                                                                |
| `baggageAttributes`           | `ReadonlyArray<string>`           | all                | W3C Baggage keys to copy onto every span as attributes. Off by default. See [Baggage](#baggage)                                                                                                                   |

### Dropping spans

Use `dropSpanNames` to remove a span on its own, for example protocol chatter. Use `dropSpanSubtrees` to remove a noisy loop entirely, such as an idle job-queue poll and every query it runs:

```typescript
const TracerLive = Maple.layer({
	serviceName: "worker",
	dropSpanSubtrees: ["JobQueue.poll"],
	anticipatedErrorIdentifiers: ["DuplicateDocument"],
})
```

A dropped subtree starts unsampled. Outgoing HTTP calls under it send `traceparent` with the sampled flag off, so downstream services that honor the flag drop their part of the trace too.

Errors inside the subtree never reach error tracking. Keep real work (processing a job the poll found) outside the dropped span, or drop only the empty polls with `dropSpan`.

Effect's span levels give the same result without a Maple option: `Effect.withSpan("JobQueue.poll", { level: "Debug" })` with `Tracer.MinimumTraceLevel` set to `"Info"`.

### Expected failures

`anticipatedErrorIdentifiers` and `isAnticipatedError` keep expected outcomes (a duplicate, a not-found, a rejected login) visible as traces without counting them as errors. A span still exports as `Error` if its cause contains a defect, or if it is a server span that answered with a 5xx. Spans whose failure carries Effect's `ErrorReporter.ignore` flag, such as unmatched-route 404s, are dropped.

### Baggage

W3C Baggage travels with a request, but nothing stores it by default. `baggageAttributes` copies the keys you name onto every span, as attributes of the same name:

```typescript
const TracerLive = Maple.layer({
	serviceName: "api",
	baggageAttributes: ["tenant.id", "plan"],
})
```

It is opt-in and an allowlist because baggage can carry user data: a key you did not name is never stored. An attribute a span sets itself wins over the copy.

On a server the SDK reads the `baggage` header of the request being served, so the HTTP server span and every span under it carry the keys, with no middleware to add. Baggage you put in scope yourself through Effect's `HttpTraceContext.CurrentBaggage` (effect 4.1.8 or later) wins over the header, and is the only source outside a request, for example in the browser.

> In Effect 3, duration fields use the `Duration.DurationInput` type instead of `Duration.Input`.

The region endpoints are `https://ingest.maple.dev` (US) and `https://ingest.eu.maple.dev` (EU). An ingest key only works in the region it was created in. See [Regions](/docs/reference/regions).
