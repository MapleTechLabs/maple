// MapleCloudflareSDK — Cloudflare Workers OTLP telemetry
//
// Constructible at module scope (no env required); resolves env lazily on
// first `flush(env)`. The Tracer + Effect Logger push into in-isolate buffers;
// flush drains them to the OTLP collector via plain `fetch`.
//
// Typical wiring:
//
//   import * as MapleCloudflareSDK from "@maple-dev/effect-sdk/cloudflare"
//   const telemetry = MapleCloudflareSDK.make({ serviceName: "my-worker" })
//
//   const handler = HttpRouter.toWebHandler(
//     Routes.pipe(Layer.provideMerge(telemetry.layer)),
//   )
//
//   export default {
//     async fetch(req, env, ctx) {
//       const res = await handler(req)
//       ctx.waitUntil(telemetry.flush(env))
//       return res
//     },
//   }
//
// Runtimes that own a per-event scope — alchemy's Worker bridge, or anything
// built on `HttpEffect.toHandled` — use `requestLayer` instead of calling
// `flush` themselves: it is the same exporters plus a flush when the scope
// closes, and it reads the env from alchemy's `WorkerEnvironment` service:
//
//   // alchemy, on the Worker's init Effect:
//   Effect.provide(Telemetry.layer(telemetry.requestLayer))
//
// Errors during flush are swallowed and logged to `console.error`. After a
// failure the exporter sleeps for 60 seconds (per signal) before retrying so
// a broken collector doesn't get hammered.
//
// The buffer-drain → encode → POST machinery is shared with the server/client
// flushable presets via `../shared/flush-core.ts`; this module owns only the
// Cloudflare-specific lazy `env` resolution.

import { Context, Effect, Layer } from "effect"
import {
	buildResolved,
	fetchTransport,
	guardFlush,
	type Resolved,
	runFlush,
	makeSignalState,
} from "../shared/flush-core.js"
import { type DropOptions, makeDropReporter } from "../shared/export-drop.js"
import { type LogBuffer, makeLogBuffer } from "../shared/flushable-logger.js"
import { makeMetricBuffer } from "../shared/flushable-metrics.js"
import { makeSpanBuffer, type SpanBuffer } from "../shared/flushable-tracer.js"
import { headSamplerAt, type MapleSamplingOptions } from "../shared/head-sampler.js"
import type { MapleSpanOptions } from "../shared/span-options.js"

export type { FinishedSpan, MapleSpanOptions } from "../shared/span-options.js"
export type { MapleSamplingOptions } from "../shared/head-sampler.js"
import { makeNoOpNotice } from "../shared/no-op-notice.js"
import { resolveResourceFromEnv } from "../server/resource.js"
import { SDK_VERSION } from "../version.js"
import type { MapleRegion } from "@maple/browser-session/region"

export interface Config extends MapleSpanOptions, MapleSamplingOptions, DropOptions {
	/**
	 * Service name reported in traces, logs, and metrics. Defaults to `env.OTEL_SERVICE_NAME`,
	 * then `"unknown"`.
	 */
	readonly serviceName?: string | undefined
	readonly serviceVersion?: string | undefined
	/**
	 * Canonical https URL of the source repository, emitted as
	 * `vcs.repository.url.full`. Falls back to `env.MAPLE_REPOSITORY_URL`, then
	 * GitHub Actions / Vercel git env metadata.
	 */
	readonly repositoryUrl?: string | undefined
	/**
	 * Logical group this service belongs to, emitted as the OTel
	 * `service.namespace` resource attribute. Optional — only stamped when set.
	 */
	readonly serviceNamespace?: string | undefined
	readonly environment?: string | undefined
	/**
	 * Ingest endpoint URL (base, no path). Defaults to `env.MAPLE_ENDPOINT`,
	 * then `env.OTEL_EXPORTER_OTLP_ENDPOINT`, then the region's public ingest
	 * (`https://ingest.maple.dev`, or `https://ingest.eu.maple.dev` for `eu`).
	 */
	readonly endpoint?: string | undefined
	/**
	 * Region your Maple organization lives in: `"us"` (default) or `"eu"`.
	 * Defaults to `env.MAPLE_REGION`. Any endpoint, set here or in env, wins.
	 */
	readonly region?: MapleRegion | undefined
	/**
	 * Maple ingest key. Defaults to `env.MAPLE_INGEST_KEY`. When unset, the
	 * SDK exports without `Authorization` to a custom endpoint (a local
	 * `maple start`, a self-hosted collector), and runs in no-op mode against
	 * Maple's hosted ingest (no flushes; buffers are drained so they don't
	 * grow across the isolate's lifetime).
	 */
	readonly ingestKey?: string | undefined
	readonly attributes?: Record<string, unknown> | undefined
	/** Skip Effect log spans in OTLP log attributes. Default `false`. */
	readonly excludeLogSpans?: boolean | undefined
	/** OTLP traces path appended to `endpoint`. Default `/v1/traces`. */
	readonly tracesPath?: string | undefined
	/** OTLP logs path appended to `endpoint`. Default `/v1/logs`. */
	readonly logsPath?: string | undefined
	/** OTLP metrics path appended to `endpoint`. Default `/v1/metrics`. */
	readonly metricsPath?: string | undefined
}

/**
 * The Worker's `env`, under alchemy's exact service key: Effect resolves a
 * service by that string, so the value alchemy's Worker bridge provides to
 * every event satisfies this tag without either side importing the other. A
 * hand-written entry provides it with `Layer.succeed(WorkerEnvironment, env)`.
 */
export class WorkerEnvironment extends Context.Service<WorkerEnvironment, Record<string, unknown>>()(
	"Cloudflare.Workers.WorkerEnvironment",
) {}

export interface Telemetry {
	/**
	 * Effect Layer that installs the OTLP tracer + Effect logger. Stable across
	 * the isolate's lifetime. Provide it to whichever runtime actually runs
	 * your routes (e.g. include it in the Layer composition handed to
	 * `HttpRouter.toWebHandler`, NOT a separate per-request runtime — the
	 * Tracer reference must be in the same runtime as your handler code).
	 */
	readonly layer: Layer.Layer<never>
	/**
	 * `layer` plus a flush when the scope it is built into closes — for
	 * runtimes that own a per-event scope and close it after the response
	 * (alchemy's Worker bridge registers the close with `ctx.waitUntil`). Reads
	 * the env from {@link WorkerEnvironment}. Where the tracer ends the server
	 * span on a deferred task, `flush` yields one macrotask first, so that span
	 * is in the buffer before the drain.
	 */
	readonly requestLayer: Layer.Layer<never, never, WorkerEnvironment>
	/**
	 * Drain in-isolate buffers to the OTLP collector. Call inside
	 * `ctx.waitUntil(telemetry.flush(env))` after sending the response.
	 *
	 * - Lazy env resolution on first call.
	 * - No-op when no ingest key is configured and the endpoint is Maple's
	 *   hosted ingest (drains buffers, never POSTs; logs one info line on first
	 *   call so devs know telemetry is disabled).
	 * - Errors are caught; cooldown of 60s per signal before the next attempt.
	 *   `console.error` gets the first failure of an outage, not its retries.
	 */
	flush(env: Record<string, unknown>): Promise<void>
}

const resolveOnce = (env: Record<string, unknown>, config: Config): Resolved => {
	const r = resolveResourceFromEnv(env, { ...config, sdkType: "cloudflare" })
	return buildResolved(r, {
		tracesPath: config.tracesPath,
		logsPath: config.logsPath,
		metricsPath: config.metricsPath,
		userAgent: `maple-effect-sdk-cloudflare/${SDK_VERSION}`,
		keyless: "disable-at-maple-ingest",
	})
}

export const make = (config: Config = {}): Telemetry => {
	// The option only: `env` arrives with the first flush, after the first spans have started.
	const reportDrop = makeDropReporter({
		onDrop: config.onDrop,
		logPrefix: "[MapleCloudflareSDK]",
		hasFixedQueue: true,
	})
	const spans: SpanBuffer = makeSpanBuffer({
		...config,
		onFull: reportDrop("traces", "queue_full"),
		sampler: headSamplerAt(config.traceSampleRate),
	})
	const logs: LogBuffer = makeLogBuffer({
		excludeLogSpans: config.excludeLogSpans,
		onFull: reportDrop("logs", "queue_full"),
	})
	const metrics = makeMetricBuffer()

	let resolved: Resolved | undefined = undefined
	const noOpNotice = makeNoOpNotice(
		"[MapleCloudflareSDK]",
		"set MAPLE_INGEST_KEY, or point MAPLE_ENDPOINT at your own collector",
	)
	const tracesState = makeSignalState()
	const logsState = makeSignalState()
	const metricsState = makeSignalState()

	const layer = Layer.mergeAll(spans.tracerLayer, logs.loggerLayer, metrics.layer)

	// Never rejects: this runs inside `ctx.waitUntil`, where a rejection would
	// surface as an unhandled Worker error caused purely by telemetry.
	//
	// Not serialized: each call drains and POSTs whatever is buffered at that
	// moment, and never awaits a promise from another invocation. workerd cancels
	// the I/O of an invocation that has ended, so a shared chain could stay
	// pending forever and stop every later export in the isolate.
	const flush = guardFlush("[MapleCloudflareSDK]", async (env: Record<string, unknown>): Promise<void> => {
		// Effect defers work onto the scheduler's next macrotask
		// (`scheduleTask(task, 0)`), including `HttpMiddleware.tracer`'s
		// `span.end` and `withSpan` finalizers, while the drain below is
		// synchronous. Yield one macrotask so the spans this request just
		// produced are in the buffer before the drain.
		await new Promise<void>((resolve) => setTimeout(resolve, 0))

		if (resolved === undefined) {
			resolved = resolveOnce(env, config)
		}

		await runFlush({
			resolved,
			spans,
			logs,
			metrics,
			tracesState,
			logsState,
			metricsState,
			transport: fetchTransport,
			logPrefix: "[MapleCloudflareSDK]",
			reportDrop,
			onNoOp: noOpNotice,
		})
	})

	const requestLayer = Layer.mergeAll(
		layer,
		Layer.effectDiscard(
			Effect.gen(function* () {
				const env = yield* WorkerEnvironment
				yield* Effect.addFinalizer(() => Effect.promise(() => flush(env)))
			}),
		),
	)

	return { layer, requestLayer, flush }
}

// Convenience namespace export so call sites read as
// `MapleCloudflareSDK.make({...})` when imported as a default.
export const MapleCloudflareSDK = { make }
