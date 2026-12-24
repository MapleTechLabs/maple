---
title: "Next.js OpenTelemetry instrumentation"
description: "Set up OpenTelemetry in Next.js (App Router and Pages Router) with @vercel/otel to send traces, logs, and metrics to Maple."
group: "Instrumentation"
order: 6
navLabel: "Next.js"
sdk: "nextjs"
---

This guide sets up OpenTelemetry in a Next.js application with `@vercel/otel`, so the spans Next.js emits for requests, rendering, route handlers and middleware reach Maple, along with your logs and metrics. It works with the App Router and the Pages Router.

To have a coding agent do this setup, use the [maple-onboard](https://github.com/MapleTechLabs/maple/tree/main/skills/maple-onboard) skill. To check an existing setup, use [maple-audit](https://github.com/MapleTechLabs/maple/tree/main/skills/maple-audit).

## Prerequisites

- Next.js 13.4 or later. On 13.4 and 14, the instrumentation hook needs a config flag (see below). From Next.js 15 it is on by default.
- An ingest key from **Settings → Ingestion** in Maple. Use the private key (`maple_sk_…`): `instrumentation.ts` runs on the server.

## Install

```bash
npm install @vercel/otel \
  @opentelemetry/api@~1.9.1 \
  @opentelemetry/api-logs@^0.223 \
  @opentelemetry/instrumentation@^0.223 \
  @opentelemetry/resources@^2 \
  @opentelemetry/sdk-trace-base@^2 \
  @opentelemetry/sdk-logs@^0.223 \
  @opentelemetry/sdk-metrics@^2 \
  @opentelemetry/exporter-logs-otlp-proto@^0.223 \
  @opentelemetry/exporter-metrics-otlp-proto@^0.223
```

Keep the version ranges. `@vercel/otel` needs the OpenTelemetry JS 2.x packages, and without the ranges npm picks 3.x and stops with `ERESOLVE`. If the app also uses [Maple's browser SDK](/docs/frontend/nextjs#install), install `@opentelemetry/api@^1.10.0` with the override shown there.

`@vercel/otel` declares the other `@opentelemetry/*` packages as peer dependencies, so they are installed alongside it. It includes its own OTLP trace exporter. The log and metric exporters come from the standard OpenTelemetry packages.

## Configure

Create `instrumentation.ts` in the project root, next to `next.config.ts`. If your project keeps its code in `src/`, put the file at `src/instrumentation.ts` instead. Next.js calls `register()` once when each server runtime starts.

```typescript
// instrumentation.ts
import { registerOTel, OTLPHttpProtoTraceExporter } from "@vercel/otel"
import { BatchLogRecordProcessor } from "@opentelemetry/sdk-logs"
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics"
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto"
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto"

// OTEL_EXPORTER_OTLP_ENDPOINT switches to Maple Local (http://127.0.0.1:4318) without a code change.
const MAPLE_ENDPOINT = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "https://ingest.maple.dev").replace(
	/\/$/,
	"",
) // EU: https://ingest.eu.maple.dev
const MAPLE_KEY = "YOUR_INGEST_KEY"

const headers = { authorization: `Bearer ${MAPLE_KEY}` }

export function register() {
	registerOTel({
		serviceName: "my-next-app",
		attributes: {
			"deployment.environment.name": process.env.VERCEL_ENV ?? "development",
			"vcs.repository.url.full": "https://github.com/acme/my-next-app",
			"vcs.ref.head.revision": process.env.VERCEL_GIT_COMMIT_SHA,
		},
		traceExporter: new OTLPHttpProtoTraceExporter({
			url: `${MAPLE_ENDPOINT}/v1/traces`,
			headers,
		}),
		logRecordProcessors: [
			new BatchLogRecordProcessor({
				exporter: new OTLPLogExporter({ url: `${MAPLE_ENDPOINT}/v1/logs`, headers }),
			}),
		],
		metricReaders: [
			new PeriodicExportingMetricReader({
				exporter: new OTLPMetricExporter({ url: `${MAPLE_ENDPOINT}/v1/metrics`, headers }),
			}),
		],
	})
}
```

`BatchLogRecordProcessor` takes `{ exporter }` in `@opentelemetry/sdk-logs` 0.220.0 and later, including 3.x. Older releases take the exporter as the first argument. A current release accepts the exporter as a positional argument without throwing, but then exports no log records.

`traceExporter` takes an exporter instance. `OTLPHttpProtoTraceExporter` is exported by `@vercel/otel` and sends OTLP over HTTP with protobuf encoding. It also runs in the Edge runtime.

The example puts the key in source and uses the cloud endpoint unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set, which is how you point it at [Maple Local](/docs/local-mode). An ingest key can only write telemetry to your organization. It cannot read data or call the Maple API. Keeping it in source means the SDK always starts with a complete configuration, so a deploy that is missing an environment variable cannot silently turn telemetry off. That is fine for a private repository. In a public repository, keep the key out of source with [environment variables](#environment-variables) or a secret store.

### Next.js 13.4 and 14

Enable the instrumentation hook in `next.config.ts`. Skip this on Next.js 15 and later.

```typescript
// next.config.ts
export default {
	experimental: { instrumentationHook: true },
}
```

## Environment variables

When you leave out `traceExporter`, `@vercel/otel` configures an OTLP trace exporter from the standard environment variables. Set them in your hosting provider's project settings:

```bash
OTEL_SERVICE_NAME="my-next-app"
OTEL_EXPORTER_OTLP_ENDPOINT="https://ingest.maple.dev"
OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"
OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20YOUR_INGEST_KEY"
OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=production,vcs.repository.url.full=https://github.com/acme/my-next-app"
```

`instrumentation.ts` then only needs `registerOTel({ serviceName: "my-next-app" })`. The log and metric exporters from the Configure step read `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS` too, so you can construct them without a `url` or `headers`. In `OTEL_EXPORTER_OTLP_HEADERS` the space after `Bearer` is written `%20`, because the specification URL-decodes header values.

## Auto-instrumentation

Next.js emits spans for its own work, and `@vercel/otel` exports them:

- **Requests:** a root server span for every request to a page or route handler, named after the method and route.
- **Rendering:** spans for App Router rendering, Pages Router `getServerSideProps`, and route handler execution.
- **`fetch`:** outgoing `fetch()` calls from server code get client spans, and the trace context is propagated to the service you call.

Set `NEXT_OTEL_VERBOSE=1` to get more spans from Next.js internals.

Next.js does not produce metrics of its own, so the metric reader exports the metrics you record with the `@opentelemetry/api` meter.

## Custom spans

Wrap business logic in custom spans to make it visible in the trace:

```typescript
import { trace, SpanStatusCode } from "@opentelemetry/api"

const tracer = trace.getTracer("my-next-app")

export async function processOrder(orderId: string) {
	return tracer.startActiveSpan("process-order", async (span) => {
		try {
			span.setAttribute("order.id", orderId)
			span.setAttribute("payment.method", "card")
			return await chargePayment(orderId)
		} catch (error) {
			span.recordException(error as Error)
			span.setStatus({ code: SpanStatusCode.ERROR, message: (error as Error).message })
			throw error
		} finally {
			span.end()
		}
	})
}
```

Service map edges come from instrumented client spans that propagate `traceparent` to an instrumented callee, not from attributes such as `peer.service`. See [Service map](/docs/explore/service-map).

## Attributes Maple uses

Most attributes are optional. These unlock specific features.

### Commits and GitHub

Set `vcs.ref.head.revision` (the full 40-character commit SHA) and `vcs.repository.url.full` on the resource. `vcs.ref.head.revision` drives deploy markers and the **Recent deploys** panel on each service page. With the [GitHub integration](/docs/integrations/github), the two attributes also drive commit hover cards on traces. The resource in [Configure](#configure) already sets both. Read the SHA from your CI or host at build time, such as `GITHUB_SHA` or `VERCEL_GIT_COMMIT_SHA`, not from `git` at runtime:

```bash
export OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=production,vcs.repository.url.full=https://github.com/acme/api,vcs.ref.head.revision=$GITHUB_SHA"
```

### Databases

Database instrumentation sets the `db.*` attributes for you. For a driver without instrumentation, set them on a `Client` span:

```typescript
import { SpanKind } from "@opentelemetry/api"

const user = await tracer.startActiveSpan(
	"SELECT users",
	{
		kind: SpanKind.CLIENT,
		attributes: {
			"db.system.name": "postgresql",
			"db.namespace": "app",
			"db.query.text": "SELECT * FROM users WHERE id = $1",
		},
	},
	async (span) => {
		try {
			return await client.query("SELECT * FROM users WHERE id = $1", [id])
		} finally {
			span.end()
		}
	},
)
```

`db.system.name` and `db.namespace` draw the database node on the [service map](/docs/explore/service-map). `db.query.text` groups statements into query shapes, so record it with placeholders, not bound values. See [Database queries](/docs/concepts/otel-conventions#database-queries) for the full list.

## Log correlation

Log records emitted through the OpenTelemetry log SDK during an active server span carry its trace and span IDs, so Maple links each log line to its trace. To send logs from pino or winston, bridge the logger to the OpenTelemetry log SDK that `registerOTel` configured above.

## Edge runtime

`instrumentation.ts` runs in the Edge runtime as well as in Node.js. The trace exporter works in both. The metric reader exports on a 60-second timer, so metrics are only reliable from the Node.js runtime.

## Sampling

`@vercel/otel` records every trace by default and reads the standard sampler variables. To keep a share of new traces, set the standard sampler variables:

```bash
export OTEL_TRACES_SAMPLER="parentbased_traceidratio"
export OTEL_TRACES_SAMPLER_ARG="0.1" # keep 10% of new traces
```

`parentbased_traceidratio` follows the decision of the caller for requests that arrive with a `traceparent`, so a trace is kept or dropped as a whole across services. Maple can only weight sampled spans back up to the traffic you served when the sample rate reaches it, as a `th` value in `tracestate` or a `SampleRate` span attribute. Read [Sampling and throughput](/docs/concepts/sampling-throughput) before you turn sampling on.

## Shutdown and flush

On Vercel, `@vercel/otel` holds each function invocation open with the platform's `waitUntil` until the spans of that request are flushed. Logs and metrics still export on their own timers (metrics every 60 seconds), so the records of a function that is frozen right after a request can arrive late or not at all.

On a long-lived server (`next start`, a container), the batch processors export in the background. `registerOTel` returns no handle to shut the SDK down, so the last few seconds of telemetry can be lost when the process stops. Give the server a few seconds between `SIGTERM` and the kill signal.

## Browser tracing

`instrumentation.ts` only covers server code. To trace page loads and navigations in the browser, and to join the first page load to the server render's trace, follow [Frontend tracing for Next.js](/docs/frontend/nextjs).

## Verify

1. Run `next dev` or deploy, then open a page or call a route handler a few times.
2. In Maple, open **Explore → Traces**. Spans are sent in batches every 5 seconds by default.
3. Each request should show up as one trace with a single root server span named after the method and route (for example `GET /dashboard`), with rendering and `fetch` spans nested under it.

Your service also appears on the **Services** page once its first spans arrive.

## Troubleshooting

- **`401` responses.** The key is wrong, was copied from the other region, or the header is malformed. The header must be `Authorization: Bearer YOUR_INGEST_KEY`. In `OTEL_EXPORTER_OTLP_HEADERS` it is written `Authorization=Bearer%20YOUR_INGEST_KEY`. See [Ingest API status codes](/docs/reference/ingest#status-codes).
- **Wrong path or port.** Maple accepts OTLP over HTTP and gRPC on port 443, so the endpoint has no port. Endpoints set in code need the full signal path (`/v1/traces`); `OTEL_EXPORTER_OTLP_ENDPOINT` takes only the base URL.
- **Network.** From the machine running the app, run `curl -i https://ingest.maple.dev/v1/traces -X POST`. Any HTTP status code means the host can reach Maple. A timeout or DNS error means a firewall or proxy is blocking outbound HTTPS.
- **Nothing exported.** Check that `instrumentation.ts` is in the project root, or in `src/` for a `src` layout, and not inside `app/` or `pages/`. On Next.js 13.4 and 14, check that `experimental.instrumentationHook` is set.

For span names per router feature, propagation and the errors people hit, see the [Next.js OpenTelemetry guide](/guides/nextjs-opentelemetry).

## Next steps

- [Explore traces](/docs/explore/traces)
- [Track errors](/docs/errors/overview)
- [Create alert rules](/docs/alerting/alert-rules)
- [OpenTelemetry conventions](/docs/concepts/otel-conventions)
