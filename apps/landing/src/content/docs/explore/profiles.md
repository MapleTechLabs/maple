---
title: "Continuous profiling and flame graphs"
description: "Set up continuous CPU profiling with the Maple Effect SDK or any OTLP profiles producer, then read flame graphs and top functions per service and per span."
group: "Explore"
order: 3.5
navLabel: "Profiles"
---

**Early access.** [Contact support](/contact) to enable profiling. Check the [profile allowance and rates](/docs/reference/billing) before you start.

Continuous profiling samples where your services spend CPU time (or allocate memory, depending on the producer) and renders the call stacks as a flame graph and a top-functions table. Open a service's **Profiles** tab for the whole service, or open a span's **Profile** tab in a trace to see only the samples recorded while that span ran.

## Set up with the Effect SDK (Node.js and Bun)

`@maple-dev/effect-sdk/server` includes a built-in continuous CPU profiler with no native addon. It drives the runtime's sampling profiler through `node:inspector` (Node.js 20.16+ and Bun), aggregates stacks per window, links each sample to the active Effect span, and exports OTLP profiles to Maple.

Profiling is off by default. If you [already have an Effect tracer](#use-an-existing-effect-tracer), use `Maple.profilingLayer()`. If Maple handles your traces, pass `profiling: true` to `Maple.layer()` to turn it on with the defaults.

```typescript
import { Maple } from "@maple-dev/effect-sdk/server"

const TracerLive = Maple.layer({
	serviceName: "my-service",
	profiling: true,
})
```

It also works with `MapleFlush.make({ serviceName: "my-service", profiling: true })`. Under `MapleFlush`, profiling exports on its own window timer (separate from manual `flush()` calls), runs at most one profiler even if `layer` is built more than once, and stops cleanly when `dispose()` runs.

### Use an existing Effect tracer

If you already configure an OpenTelemetry provider through an Effect layer, use `Maple.profilingLayer()` on its own. It exports only CPU profiles. Your tracer still creates and exports spans, and the profiler uses their trace and span IDs to link samples.

```typescript
import { Maple } from "@maple-dev/effect-sdk/server"
import { Layer } from "effect"

// MyTracerLive is your existing Effect tracer layer.
const TelemetryLive = Maple.profilingLayer({ serviceName: "my-service" }).pipe(
	Layer.provideMerge(MyTracerLive),
)
```

Provide `TelemetryLive` to your app in place of `MyTracerLive`. Use the same `serviceName` as your tracer. See the [server setup example](/docs/sdks/effect-server#profile-with-a-custom-tracer) for how to compose the layers and send profiles to a separate endpoint.

To verify span linking, run CPU-intensive work inside a sampled `Effect.withSpan`. After one export window, open **Services → your service → Profiles**, then find the span in **Traces** and open its **Profile** tab. Your existing provider must send the trace to the same Maple organization for you to see the span there. If you send traces elsewhere, you can still view the service flame graph and set `linkSpans: false` to skip span tracking.

### Profiling options

Pass these options directly to `Maple.profilingLayer()`. With `Maple.layer()` or `MapleFlush.make()`, put them inside `profiling`.

```typescript
import { Maple } from "@maple-dev/effect-sdk/server"

const TracerLive = Maple.layer({
	serviceName: "my-service",
	profiling: {
		window: "60 seconds",
		samplingIntervalMicros: 10_000,
		linkSpans: true,
	},
})
```

| Option                   | Default        | Description                                                                                                                                                                                                    |
| ------------------------ | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `window`                 | `"60 seconds"` | How often a profile is exported (`Duration.Input`, minimum `1 second`). Each export restarts V8's profiler, which pauses the event loop for a few milliseconds to tens of milliseconds, so keep windows coarse |
| `samplingIntervalMicros` | `10_000`       | Microseconds between samples (`10_000` = 100 Hz, minimum `100`). A smaller interval resolves shorter spans at higher CPU overhead                                                                              |
| `linkSpans`              | `true`         | Attribute each sample to the sampled Effect span running at that instant so spans show a **Profile** tab. Adds one stored row per stack per span instead of one per stack                                      |

### Runtime behavior and limits

- **Unsupported runtimes**: the profiler loads `node:inspector` lazily via `process.getBuiltinModule`. On runtimes without it (such as Cloudflare Workers or Node.js older than 20.16), the SDK logs one warning (`[MapleProfiler] profiling is off`) and runs traces, logs and metrics normally.
- **Idle services**: windows with no on-CPU samples send nothing.
- **Shutdown**: when the layer's scope closes (or `dispose()` is called), the SDK stops the profiler and exports the final partial window within `shutdownTimeout` (default 3 seconds).
- **Span linking**: the SDK observes Effect fiber evaluation to track which sampled span is on the CPU. CPU work inside a raw promise continuation (code after an `await` inside `Effect.promise`) is not linked to the enclosing span. One window records up to 131,072 span switches; past that limit, later samples in the same window still export without a span link.

## Send OTLP profiles from any producer

Maple's ingest gateway accepts the OpenTelemetry OTLP profiles signal over HTTP, so any producer or OpenTelemetry Collector that exports OTLP profiles works without the Effect SDK.

| Setting      | Value                                                                                                                                                             |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Endpoint     | `POST https://ingest.maple.dev/v1/profiles` or `/v1development/profiles` (EU: `https://ingest.eu.maple.dev`)                                                      |
| Protocol     | OTLP over HTTP only (gRPC is not accepted for profiles)                                                                                                           |
| Auth         | `Authorization: Bearer maple_sk_…`, `x-maple-ingest-key: maple_sk_…`, or a [source token](/docs/reference/authentication#source-tokens) with **Profiles** enabled |
| Content-Type | `application/x-protobuf` (recommended) or `application/json`                                                                                                      |
| Compression  | `Content-Encoding: gzip` or uncompressed                                                                                                                          |
| Wire version | OTLP `ExportProfilesServiceRequest` development version 1 (`otlp-profiles-development-version: 1`, optional; omitted defaults to `1`)                             |

### Attributes and correlation

Maple reads these fields from each exported profile:

- `service.name` resource attribute — attaches the profile to that service on the **Services** page.
- `deployment.environment.name` (or legacy `deployment.environment`) — populates the environment switcher.
- `service.version` and `service.instance.id` — stored alongside each sample.
- Sample `Link` (`trace_id` 16 bytes, `span_id` 8 bytes) — links the sample to a span so it appears on that span's **Profile** tab and in trace-scoped queries.
- `sample_type` and unit (for example `cpu` in `nanoseconds`, or `alloc_space` in `bytes`) — shown in the profile header and formatted accordingly.

Stacks deeper than 256 frames keep their leaf side under a `(truncated)` root. Unsymbolized native frames render as `<mapping>+0x<address>` (or `0x<address>` when no mapping file is present).

### OpenTelemetry Collector

If you collect profiles with an OpenTelemetry Collector (for example from the OTLP receiver or an eBPF/pprof receiver), export them over `otlp_http` to Maple:

```yaml
exporters:
    otlp_http/maple:
        endpoint: https://ingest.maple.dev
        compression: gzip
        headers:
            x-maple-ingest-key: ${env:MAPLE_INGEST_KEY}
        sending_queue:
            batch: {}

service:
    pipelines:
        profiles:
            receivers: [otlp] # or your profiles receiver
            exporters: [otlp_http/maple]
```

EU organizations use `https://ingest.eu.maple.dev`. Start the Collector with `--feature-gates=service.profilesSupport` if your Collector release keeps the profiles pipeline behind a feature gate.

## Use with Maple Local

[Maple Local](/docs/local-mode) accepts OTLP profiles on `http://127.0.0.1:4318/v1development/profiles` and `/v1/profiles` with no ingest key. Point `MAPLE_ENDPOINT=http://127.0.0.1:4318` (or `OTEL_EXPORTER_OTLP_ENDPOINT`) at it, turn on `profiling: true` in the Effect SDK or point your Collector at port `4318`, and profiles appear on the local service detail page and span panels.

## Inspect profiles in Maple

### Service Profiles tab

Open **Services**, pick a service, and open the **Profiles** tab. It shows:

- **Flame graph**: an aggregate icicle chart of every call stack sampled in the selected time range and environment, widest paths on the left.
- **Top functions**: the top 15 functions ranked by self and total time.

<figure class="shot">
  <img src="/screenshots/docs/profiles-01-service.webp" alt="The Profiles tab of the checkout-api service showing a CPU flame graph across 31 stacks with All frames and Own code toggles, function search, and a Top functions table below." loading="lazy" />
  <figcaption>A service's Profiles tab: the aggregate CPU flame graph and Top functions table over the selected window.</figcaption>
</figure>

### Span Profile tab

Open a trace and click any span. When linked samples exist for that span or its descendants, a **Profile** tab appears in the span panel with a compact flame graph and top 8 functions covering that subtree.

<figure class="shot">
  <img src="/screenshots/docs/profiles-02-span.webp" alt="A checkout trace waterfall with the charge span selected and its Profile tab open, showing 34.7ms of CPU sampled while the span and its descendants ran as a compact flame graph." loading="lazy" />
  <figcaption>A span's Profile tab inside a trace, showing only the CPU samples linked to that span and its descendants.</figcaption>
</figure>

### Reading the flame graph

- **All frames / Own code**: switch to **Own code** to hide `node_modules/`, runtime built-ins (`node:`, `bun:`, `internal/`) and native frames so time spent in a library rolls up to the function in your code that called it. Stacks that never enter your code fold into `(libraries and runtime)`.
- **Search functions**: filter by function name or file path; the header shows what share of the profile matches.
- **Select a frame**: click any frame to see its file and line, **Self**, **Total**, **Of profile**, and **Of its caller**.
- **Navigate**: double-click a frame to zoom into it, `Ctrl + scroll` to zoom, drag to pan, `W A S D` to navigate, `Esc` to zoom out and deselect, or click **Reset zoom**.

## Query profiles from an assistant

The [MCP server](/docs/reference/mcp) exposes `profile_hotspots`, which ranks a service's heaviest functions by self and total time, optionally scoped to one `trace_id`, `sample_type` (such as `cpu`, `wall`, `alloc_space`) or `environment`.

## Billing and retention

- **Billing**: profiles are metered per GB of decoded OTLP profile data. See [Billing and plans](/docs/reference/billing) for included allowances, overage rates, and overage caps.
- **Retention**: continuous profiles default to 14 days and can be changed per organization or per source under **Settings → Retention**. See [Retention](/docs/reference/retention).

## Troubleshooting

- **"No profiles in this window".** Wait for one full export window (60 seconds by default) while the service is handling work; idle windows send nothing. Check that `service.name` matches the service you opened and that the selected environment filter includes it.
- **`402` from `/v1development/profiles` or `/v1/profiles`.** Your organization's plan does not have profiles enabled yet or hit its profiles overage cap. Check **Settings → Billing & usage**, or contact support if your account needs early access turned on.
- **`400` about the development version.** If your sender sets `otlp-profiles-development-version`, it must be `1` (or omit the header).
- **No Profile tab on a span.** The tab appears only when samples carry a link to that span or one of its descendants. Check that `linkSpans` is not `false`, that the span was sampled, and that the CPU work ran inside Effect evaluation rather than after an `await` in `Effect.promise`. Look for `[MapleProfiler]` warnings in your service logs if a busy window exceeded 131,072 span switches.
- **`[MapleProfiler] profiling is off` in logs.** The runtime does not expose `node:inspector` via `process.getBuiltinModule` (for example Cloudflare Workers or Node.js older than 20.16), or another inspector session blocked startup.
- **gRPC exporter fails.** Profiles ingest is HTTP only; switch the profiles exporter to `otlp_http`.

## Next steps

- [Effect SDK on servers](/docs/sdks/effect-server): full server configuration for `@maple-dev/effect-sdk`.
- [Services](/docs/explore/services): latency, error rate, deploys and profiles per service.
- [Traces](/docs/explore/traces): inspect spans alongside their linked profiles and logs.
- [Ingest API](/docs/reference/ingest#profiles): wire limits, headers and status codes.
