---
title: "Effect SDK on Cloudflare Workers"
description: "Set up the Effect SDK on Cloudflare Workers with explicit flush() in ctx.waitUntil and in-isolate buffering."
group: "Instrumentation"
order: 4
navLabel: "Cloudflare Workers"
sdk: "effect"
---

The `/cloudflare` entry point of `@maple-dev/effect-sdk` is built for Cloudflare Workers. [Install the SDK](/docs/sdks/effect#install) first. A Worker has no long-running process: the isolate handles a request, returns a response, and the runtime may suspend it at any moment. A background export fiber does not run reliably between invocations, so this entry point buffers telemetry inside the isolate. It sends the buffer when you call `flush(env)`, which you schedule with `ctx.waitUntil`.

> **Other Cloudflare Workers guides:** Deploying with Alchemy and want automatic source maps? See [Cloudflare Workers: Alchemy & source maps](/docs/guides/cloudflare-workers-alchemy). Not using Effect? See [native OTLP export](/docs/guides/instrumentation-cloudflare-workers) (zero-code) or [Wrangler + OTel SDK & source maps](/docs/guides/cloudflare-workers-wrangler).

## Why Workers are different

- **No background fiber.** Spans, logs and metrics accumulate in memory inside the isolate and are only sent when you call `flush()`.
- **Configuration on first flush.** You can call `make()` at module scope without `env`. The SDK reads the endpoint, ingest key and resource attributes from `env` on the first `flush(env)` call.
- **Manual lifecycle.** `ctx.waitUntil(telemetry.flush(env))` keeps the isolate alive long enough to send the batch after the response is returned.

## Quick start

```typescript
import * as MapleCloudflareSDK from "@maple-dev/effect-sdk/cloudflare"
import { HttpRouter } from "effect/http"
import { Layer } from "effect"
import { Routes } from "./routes"

const telemetry = MapleCloudflareSDK.make({ serviceName: "my-worker" })

const { handler } = HttpRouter.toWebHandler(Routes.pipe(Layer.provideMerge(telemetry.layer)))

export default {
	async fetch(req: Request, env: Env, ctx: ExecutionContext) {
		const res = await handler(req)
		ctx.waitUntil(telemetry.flush(env))
		return res
	},
}
```

Merge `telemetry.layer` into the same Effect runtime that runs your routes, because the tracer has to be in scope when spans are created. A separate per-request runtime does not work.

Runtimes that own a per-request scope can use `telemetry.requestLayer` instead of calling `flush` themselves. `requestLayer` is the same layer plus a flush when the scope closes, and it reads `env` from the `WorkerEnvironment` service exported by this entry point.

## No-op mode

When no ingest key is set (neither `ingestKey` nor `MAPLE_INGEST_KEY`) and the endpoint is Maple's hosted ingest, the SDK runs in no-op mode. Each `flush()` still empties the buffers so they do not grow for the life of the isolate, but nothing is sent. The first flush logs one `console.info` line starting with `[MapleCloudflareSDK] no ingest key configured`. The same code can therefore run in preview environments that have no key.

Against any other endpoint, such as a local `maple start` or your own collector, a keyless Worker exports without an `Authorization` header.

## Failure handling

A batch is kept for another try when the request throws (for example a network error) or the ingest answers `408`, `429` or `5xx`. The batch goes back into the buffer ahead of newer telemetry, and that signal waits 60 seconds, or as long as the response's `Retry-After` says, kept between 1 second and 10 minutes. Flushes in that time skip the signal without logging. Traces, logs and metrics each wait on their own. The SDK sets no timer: the batch goes out with the first `flush()` after the wait, and is lost if Cloudflare discards the isolate before then.

Any other `4xx`, including a `401` from a wrong key, drops the batch, because sending it again gets the same answer. A `413` is split into smaller requests first, and the items that are too large on their own are dropped. One request is split at most 16 times; whatever is still refused after that is dropped too.

Errors are logged to `console.error` and never reach your handler.

## Cloudflare-specific config

`make()` accepts the [common options](/docs/sdks/effect#configuration-reference) marked for Cloudflare (`serviceName`, `region`, `endpoint`, `ingestKey`, `serviceVersion`, `serviceNamespace`, `environment`, `repositoryUrl`, `attributes`), the [span options](/docs/sdks/effect#dropping-spans) (`excludeLogSpans`, `dropSpanNames`, `dropSpanSubtrees`, `dropSpan`, `anticipatedErrorIdentifiers`, `isAnticipatedError`, `baggageAttributes`), `traceSampleRate`, plus these:

| Option        | Type     | Default       | Description                              |
| ------------- | -------- | ------------- | ---------------------------------------- |
| `tracesPath`  | `string` | `/v1/traces`  | OTLP traces path appended to `endpoint`  |
| `logsPath`    | `string` | `/v1/logs`    | OTLP logs path appended to `endpoint`    |
| `metricsPath` | `string` | `/v1/metrics` | OTLP metrics path appended to `endpoint` |

`anticipatedErrorIdentifiers` also matches an error that crossed an HTTP boundary. Such an error is a decoded body rather than the class that raised it, so a failure shaped `{ error: { _tag } }` (the envelope convention many APIs use) is matched on the body's `_tag`. Client-side spans are classified the same as the server-side spans they mirror, with no separate identifiers to configure.

`dropSpanNames` suppresses protocol-level chatter. For example, `["McpServer/Notifications."]` drops MCP notification spans without dropping handler spans. Use `dropSpanSubtrees` instead when the children should go too.

## Endpoint resolution

The endpoint is the first of:

1. `config.endpoint`
2. `env.MAPLE_ENDPOINT`
3. `env.OTEL_EXPORTER_OTLP_ENDPOINT`
4. The ingest for `config.region`, then for `env.MAPLE_REGION`: `https://ingest.maple.dev` for `us`, `https://ingest.eu.maple.dev` for `eu`
5. `https://ingest.maple.dev`

Any explicit endpoint beats any region. On hosted Maple, a `MAPLE_INGEST_KEY` secret is usually all you need, plus `MAPLE_REGION=eu` for an EU organization.

The SDK also reads these variables from `env`: `OTEL_SERVICE_NAME`, `MAPLE_ENVIRONMENT`, `MAPLE_REPOSITORY_URL`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_EXPORTER_OTLP_HEADERS` ([export headers](/docs/sdks/effect-server#export-headers)), and the commit SHA variables listed on the [server page](/docs/sdks/effect-server#environment-variables).

Head sampling is set with the `traceSampleRate` option ([Sampling](/docs/sdks/effect-server#sampling)). `make()` does not read `OTEL_TRACES_SAMPLER`, because a Worker's `env` arrives after its first span has started.

## Verify

1. Set the key as a secret with `wrangler secret put MAPLE_INGEST_KEY` (an ingest key from **Settings → Ingestion**), then deploy with `wrangler deploy`.
2. Send a few requests to the Worker.
3. In Maple, open **Explore → Traces**. Each request should show up as one trace, rooted at the server span for the request.

## Troubleshooting

Run `wrangler tail` and look for lines starting with `[MapleCloudflareSDK]`:

- **`no ingest key configured`.** The Worker has no `MAPLE_INGEST_KEY` in `env`. Set it with `wrangler secret put MAPLE_INGEST_KEY`.
- **`rejected with 401`**. The key is wrong, or it belongs to the other region. An EU key needs `MAPLE_REGION=eu`. The line appears once per status, and telemetry is dropped until the key is fixed.
- **Only one `flush failed` line.** An outage is logged once per signal. Retries every 60s stay silent, and `flush recovered` follows when export works again.
- **No lines and no data.** `ctx.waitUntil(telemetry.flush(env))` is not being called, so the isolate stops before the request is sent. Or `telemetry.layer` is provided to a different runtime than your routes.

## Next steps

- [Explore traces](/docs/explore/traces)
- [Cloudflare integration](/docs/integrations/cloudflare)
- [Create alert rules](/docs/alerting/alert-rules)
- [OpenTelemetry conventions](/docs/concepts/otel-conventions)
