// BOUNDARY-FILE: This module owns unparsed external values and narrows them before domain use.
// Shared flush core (platform-agnostic)
//
// The buffer-drain → OTLP-encode → POST machinery shared by every flushable
// preset (Cloudflare, server, client). Each preset owns only its config
// resolution (env-lazy on Workers, env-auto-detect on Node, programmatic in the
// browser) and its transport (plain `fetch` vs `fetch(keepalive)`); everything
// downstream of a resolved endpoint lives here.
import { isMapleIngestEndpoint } from "@maple/browser-session/region"
import {
	Array as Arr,
	Cause,
	Data,
	DateTime,
	Duration,
	Effect,
	Number as Num,
	Option,
	Record as Rec,
	Redacted,
	Result,
	String as Str,
} from "effect"
import * as OtlpResource from "effect/observability/OtlpResource"
import type { LogBuffer, LogRecord } from "./flushable-logger.js"
import type { MetricBuffer } from "./flushable-metrics.js"
import type { OtlpSpan, SpanBuffer } from "./flushable-tracer.js"
import type { ReportDrop } from "./export-drop.js"
import { millisToNanos, nowMillis } from "./time.js"

/** Disable a signal for this long after a failed POST so a broken collector isn't hammered. */
const COOLDOWN_MS = 60_000

/** Upper bound on one default-transport POST. A request that never answers must not hold its flush. */
const EXPORT_TIMEOUT_MS = 10_000

/** Items per request, as Effect's `OtlpExporter` batches them; a 413 halves a request further. */
const MAX_ITEMS_PER_REQUEST = 1000

/** A server-sent `Retry-After` replaces the cooldown, within these bounds. */
const MIN_RETRY_AFTER_MS = 1000
const MAX_RETRY_AFTER_MS = 600_000
/**
 * Splits one chunk's 413s may make. Enough to isolate one oversized item in 1000 (about
 * 10 levels); a request refused whatever its size stops after this many and is dropped.
 */
const MAX_413_SPLITS = 16

/** A non-2xx answer, which decides whether a batch is retried, split or dropped. */
export class ExportRejected extends Data.TaggedError("ExportRejected")<{
	readonly status: number
	/** From `Retry-After`, already bounded. */
	readonly retryAfterMs: number | undefined
}> {
	override get message() {
		return `OTLP ${this.status}`
	}
}

/** `Retry-After` in seconds or as an HTTP date, bounded; `undefined` when absent or unreadable. */
export const parseRetryAfter = (
	value: string | null | undefined,
	now: number = nowMillis(),
): number | undefined => {
	if (value === null || value === undefined || Str.trim(value) === "") return undefined
	const seconds = Number(value)
	const date = DateTime.make(value)
	const ms = Number.isFinite(seconds)
		? Num.multiply(seconds, 1000)
		: Option.isSome(date)
			? Num.subtract(DateTime.toEpochMillis(date.value), now)
			: Number.NaN
	if (!Number.isFinite(ms)) return undefined
	return Num.clamp(ms, { minimum: MIN_RETRY_AFTER_MS, maximum: MAX_RETRY_AFTER_MS })
}

/** A 4xx other than 408 (timeout) and 429 (rate limit): sending it again cannot succeed. */
const isPermanent = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 429

/** Upper bound on how long a serialized flush waits for the one before it. */
const FLUSH_LINK_TIMEOUT_MS = 15_000

/**
 * Minimal resource shape consumed by {@link buildResolved}. Structurally
 * satisfied by `ResolvedResource` from `server/resource.ts` (server +
 * Cloudflare) and by the object the browser client builds inline — so this
 * module never has to import the env-reading server resolver, keeping the
 * client bundle free of `process.env`.
 */
export interface ResourceInput {
	readonly endpoint: string | undefined
	readonly ingestKey: Redacted.Redacted | undefined
	/** Extra request headers (`OTEL_EXPORTER_OTLP_HEADERS`), names lower-cased. The SDK's own win. */
	readonly headers?: Record<string, string> | undefined
	readonly resource: {
		readonly serviceName: string
		readonly serviceVersion: string | undefined
		readonly attributes: Record<string, unknown>
	}
}

/** Fully resolved, ready-to-POST OTLP context for one isolate/process. */
export interface Resolved {
	readonly tracesUrl: string
	readonly logsUrl: string
	readonly metricsUrl: string
	readonly resource: OtlpResourceLike
	readonly scope: { readonly name: string }
	readonly headers: Record<string, string>
	readonly noOp: boolean
}

interface OtlpResourceLike {
	readonly attributes: ReadonlyArray<{ readonly key: string; readonly value: unknown }>
	readonly droppedAttributesCount: number
}

/** Per-signal cooldown bookkeeping (mutated in place by {@link flushSignal}). */
export interface SignalState {
	disabledUntil: number
	/** Failed flushes in a row. Only the first is logged; a success resets it. */
	failures: number
	/** The last status a batch was dropped for, so each status is logged once. */
	rejectedStatus: number | undefined
}

export const makeSignalState = (): SignalState => ({
	disabledUntil: 0,
	failures: 0,
	rejectedStatus: undefined,
})

/**
 * Why a flush runs, which decides how it treats cooldowns and the buffers.
 * - `Regular`: timer or manual flush; a signal in cooldown waits it out.
 * - `Hidden` / `Unload` (browser): each signal goes out as at most two requests, its newest items
 *   first in a body of at most `tailBytes()`. `Unload` (`pagehide`) also sends past a cooldown.
 * - `Final` (`dispose`): sends everything past a cooldown, seals the buffers, then sends what
 *   ended meanwhile, so nothing buffered before it returns is left behind.
 * `Unload` and `Final` ignore the cooldown because no later flush is coming.
 */
export type FlushMode =
	| { readonly _tag: "Regular" }
	| { readonly _tag: "Hidden"; readonly tailBytes: () => number }
	| { readonly _tag: "Unload"; readonly tailBytes: () => number }
	| { readonly _tag: "Final" }

export const regularFlush: FlushMode = { _tag: "Regular" }
export const finalFlush: FlushMode = { _tag: "Final" }

/**
 * How a preset delivers an encoded OTLP body. The default {@link fetchTransport}
 * is a plain POST; the browser client swaps in a `keepalive` POST so flushes on
 * `pagehide` survive the unload.
 */
export interface FlushTransport {
	readonly post: (url: string, headers: Record<string, string>, body: unknown) => Promise<void>
}

/** Whether extra headers carry a credential Maple's ingest accepts, so the export is not keyless. */
export const hasCredentialHeader = (headers: Record<string, string> | undefined): boolean =>
	Boolean(headers?.authorization || headers?.["x-maple-ingest-key"])

/**
 * Turn a resolved resource into ready-to-POST URLs + headers. Shared by all
 * presets. `keyless` is each preset's answer to "no ingest key": the env-driven
 * server and Cloudflare presets disable export only against Maple's hosted
 * ingest, which rejects keyless writes, and send to any other endpoint (a local
 * `maple start`, a self-hosted collector). The browser client's key is auth
 * only, so it always `"send"`s without `Authorization` for a proxy to complete.
 */
export const buildResolved = (
	r: ResourceInput,
	opts: {
		readonly tracesPath?: string | undefined
		readonly logsPath?: string | undefined
		readonly metricsPath?: string | undefined
		readonly userAgent: string
		readonly keyless: "disable-at-maple-ingest" | "send"
	},
): Resolved => {
	// `r.endpoint` is always defined in practice (every resolver falls back to
	// the region's public ingest); guard anyway.
	const base = r.endpoint ?? "https://ingest.maple.dev"
	const baseUrl = Str.endsWith("/")(base) ? Str.slice(0, -1)(base) : base
	const tracesUrl = `${baseUrl}${opts.tracesPath ?? "/v1/traces"}`
	const logsUrl = `${baseUrl}${opts.logsPath ?? "/v1/logs"}`
	const metricsUrl = `${baseUrl}${opts.metricsPath ?? "/v1/metrics"}`
	const headers: Record<string, string> = {
		...r.headers,
		"content-type": "application/json",
		"user-agent": opts.userAgent,
		// Browsers refuse to let a page set `user-agent`, so the same
		// `<sdk>/<version>` also rides a header they do allow. Ingest records it
		// as `maple.sdk`; its CORS allow-list must include it (it does).
		"x-maple-sdk": opts.userAgent,
	} satisfies Record<string, string>
	if (r.ingestKey) headers.authorization = `Bearer ${Redacted.value(r.ingestKey)}`
	return {
		tracesUrl,
		logsUrl,
		metricsUrl,
		resource: makeOtlpResource(r.resource),
		scope: { name: r.resource.serviceName },
		headers,
		noOp:
			r.ingestKey === undefined &&
			!hasCredentialHeader(r.headers) &&
			opts.keyless === "disable-at-maple-ingest" &&
			isMapleIngestEndpoint(baseUrl),
	}
}

const makeOtlpResource = (resource: {
	readonly serviceName: string
	readonly serviceVersion: string | undefined
	readonly attributes: Record<string, unknown>
}): OtlpResourceLike => {
	const attrs: Array<{ readonly key: string; readonly value: unknown }> = []
	for (const [key, value] of Rec.toEntries(resource.attributes)) {
		attrs.push({ key, value: OtlpResource.unknownToAttributeValue(value) })
	}
	attrs.push({ key: "service.name", value: { stringValue: resource.serviceName } })
	if (resource.serviceVersion) {
		attrs.push({ key: "service.version", value: { stringValue: resource.serviceVersion } })
	}
	return { attributes: attrs, droppedAttributesCount: 0 }
}

// OTLP/JSON writes non-finite numbers as strings; plain JSON would write `null`.
const otlpJsonReplacer = (_key: string, value: unknown): unknown =>
	typeof value === "number" && !Number.isFinite(value) ? String(value) : value

/** An OTLP/JSON request body, as Effect's `OtlpSerialization.layerJson` writes it. */
export const encodeOtlpJson = (body: unknown): string => {
	const json = JSON.stringify(body)
	return Str.includes("null")(json) ? JSON.stringify(body, otlpJsonReplacer) : json
}

/** Plain `fetch` POST. Throws on non-2xx so {@link flushSignal} records a cooldown. */
const send = async (
	url: string,
	headers: Record<string, string>,
	body: unknown,
	signal: AbortSignal,
): Promise<void> => {
	const res = await fetch(url, { method: "POST", headers, body: encodeOtlpJson(body), signal })
	if (!res.ok) {
		throw new ExportRejected({
			status: res.status,
			retryAfterMs: parseRetryAfter(res.headers.get("retry-after")),
		})
	}
}

/**
 * {@link send}, aborted after {@link EXPORT_TIMEOUT_MS}. Rejects on non-2xx or
 * timeout so {@link flushSignal} restores the batch and cools down.
 */
const post = (url: string, headers: Record<string, string>, body: unknown): Promise<void> =>
	Effect.runPromise(
		Effect.tryPromise({
			try: (signal) => send(url, headers, body, signal),
			catch: (cause) => new Cause.UnknownError(cause),
		}).pipe(Effect.timeout(EXPORT_TIMEOUT_MS)),
	)

/** Default transport: plain `fetch` (server + Cloudflare). */
export const fetchTransport: FlushTransport = { post }

type Delivery<A> =
	| { readonly _tag: "Sent" }
	| { readonly _tag: "Rejected"; readonly chunk: ReadonlyArray<A>; readonly status: number }
	| {
			readonly _tag: "Failed"
			readonly chunk: ReadonlyArray<A>
			readonly cause: unknown
			readonly retryAfterMs: number | undefined
	  }

/**
 * POST one chunk. A 413 halves it until it fits, so one oversized item is dropped
 * on its own and the rest still arrive. Any other permanent 4xx drops the chunk:
 * restoring it would put the same refused batch in front of every later flush.
 * Transient failures (network, timeout, 408, 429, 5xx) come back for a retry.
 */
const deliver = async <A>(
	chunk: ReadonlyArray<A>,
	post: (items: ReadonlyArray<A>) => Promise<void>,
	splits: { remaining: number } = { remaining: MAX_413_SPLITS },
): Promise<Array<Delivery<A>>> => {
	const result = await Effect.runPromise(
		Effect.result(
			Effect.tryPromise({
				try: () => post(chunk),
				// The fetch transport wraps its errors; unwrap so a rejection is seen as one.
				catch: (thrown) => {
					const cause = Cause.isUnknownError(thrown) ? thrown.cause : thrown
					return cause instanceof ExportRejected ? cause : new Cause.UnknownError(cause)
				},
			}),
		),
	)
	if (Result.isSuccess(result)) return [{ _tag: "Sent" }]
	const cause = result.failure
	if (cause._tag === "ExportRejected") {
		if (cause.status === 413 && chunk.length > 1 && splits.remaining > 0) {
			splits.remaining = Num.decrement(splits.remaining)
			const half = Num.round(Num.divideUnsafe(chunk.length, 2), 0)
			return [
				...(await deliver(chunk.slice(0, half), post, splits)),
				...(await deliver(chunk.slice(half), post, splits)),
			]
		}
		if (isPermanent(cause.status)) return [{ _tag: "Rejected", chunk, status: cause.status }]
		return [{ _tag: "Failed", chunk, cause, retryAfterMs: cause.retryAfterMs }]
	}
	return [{ _tag: "Failed", chunk, cause: cause.cause, retryAfterMs: undefined }]
}

const flushSignal = async <A>(args: {
	readonly url: string
	readonly headers: Record<string, string>
	readonly buffer: {
		readonly drain: () => Array<A>
		readonly epoch: () => number
		readonly restore: (items: ReadonlyArray<A>, drainedAt: number) => void
	}
	readonly body: (items: ReadonlyArray<A>) => unknown
	readonly state: SignalState
	readonly signal: string
	readonly transport: FlushTransport
	readonly logPrefix: string
	readonly mode: FlushMode
	/** Items the endpoint refused for good; metrics, which are cumulative, pass none. */
	readonly onRejected?: ((count: number) => void) | undefined
}): Promise<void> => {
	const { url, headers, buffer, body, state, signal, transport, logPrefix, mode, onRejected } = args
	const ignoreCooldown = mode._tag === "Unload" || mode._tag === "Final"
	// Silent: the failure line already announced the cooldown, and this runs on every flush tick.
	if (!ignoreCooldown && state.disabledUntil > 0 && nowMillis() < state.disabledUntil) return
	state.disabledUntil = 0
	// A purge (consent withdrawn) while the POST is out bumps the epoch, so a failed batch stays dropped.
	const drainedAt = buffer.epoch()
	const batch = buffer.drain()
	if (batch.length === 0) return
	// Asked per signal, right before the split: the room depends on what the
	// signals before this one have just reserved.
	const tail = mode._tag === "Hidden" || mode._tag === "Unload" ? mode.tailBytes() : undefined
	const newestTail = tail !== undefined && tail !== 0
	const chunks = newestTail ? newestFirst(batch, body, tail) : Arr.chunksOf(batch, MAX_ITEMS_PER_REQUEST)
	const delivered = await Promise.all(
		Arr.map(chunks, (chunk) => deliver(chunk, (items) => transport.post(url, headers, body(items)))),
	)
	// The newest-first split posts its tail first; restores go back in drain order.
	const outcomes = Arr.flatten(newestTail ? Arr.reverse(delivered) : delivered)
	const rejected = Arr.filter(outcomes, (outcome) => outcome._tag === "Rejected")
	const rejectedCount = Arr.reduce(rejected, 0, (sum, outcome) => Num.sum(sum, outcome.chunk.length))
	if (rejectedCount > 0) {
		onRejected?.(rejectedCount)
		const [firstRejected] = rejected
		// Once per status: a revoked key would otherwise log on every flush.
		if (firstRejected !== undefined && state.rejectedStatus !== firstRejected.status) {
			state.rejectedStatus = firstRejected.status
			console.error(
				`${logPrefix} ${signal} rejected with ${firstRejected.status}; ${rejectedCount} item(s) dropped, not retried`,
			)
		}
	}
	const failed = Arr.filter(outcomes, (outcome) => outcome._tag === "Failed")
	const [first] = failed
	if (first === undefined) {
		// Not the unload flush: its transport reports a POST the page could not wait for as sent,
		// so it proves nothing. A real recovery is announced by the next regular flush, and not
		// by one whose items were all just dropped as rejected.
		if (state.failures > 0 && rejectedCount === 0 && mode._tag !== "Unload") {
			const attempts = state.failures === 1 ? "1 failed attempt" : `${state.failures} failed attempts`
			console.info(`${logPrefix} ${signal} flush recovered after ${attempts}`)
			state.failures = 0
		}
		return
	}
	// One restore, back in drain order.
	buffer.restore(
		Arr.flatMap(failed, ({ chunk }) => chunk),
		drainedAt,
	)
	const retryAfter = Arr.reduce(failed, 0, (longest, outcome) =>
		Num.max(longest, outcome.retryAfterMs ?? 0),
	)
	state.disabledUntil = Num.sum(nowMillis(), retryAfter > 0 ? retryAfter : COOLDOWN_MS)
	state.failures = Num.increment(state.failures)
	// Once per outage: an endpoint a browser blocks fails every cooldown for the whole session.
	if (state.failures === 1) {
		console.error(
			`${logPrefix} ${signal} flush failed; cooldown ${Num.round(Duration.toSeconds(Num.subtract(state.disabledUntil, nowMillis())), 0)}s, retries stay quiet until one succeeds:`,
			first.cause,
		)
	}
}

/**
 * Split a batch for a document that may be unloading: the newest items that
 * fit `maxBytes` (UTF-8) in one body, issued first so it gets the keepalive
 * attempt, then everything older in a second. Only the tail is measured, so a
 * large backlog is not serialized here. No split when nothing or everything fits.
 */
const newestFirst = <A>(
	items: ReadonlyArray<A>,
	body: (items: ReadonlyArray<A>) => unknown,
	maxBytes: number,
): Array<ReadonlyArray<A>> => {
	const encoder = new TextEncoder()
	const size = (chunk: ReadonlyArray<A>) => encoder.encode(encodeOtlpJson(body(chunk))).byteLength
	const envelope = size([])
	let start = items.length
	let bytes = envelope
	while (start > 0) {
		// +1 for the comma that joins it to the tail.
		const previous = Num.decrement(start)
		const itemBytes = Num.subtract(size(items.slice(previous, start)), envelope)
		const next = Num.sum(bytes, Num.increment(itemBytes))
		if (next > maxBytes) break
		bytes = next
		start = previous
	}
	return start > 0 && start < items.length ? [items.slice(start), items.slice(0, start)] : [items]
}

/**
 * Wrap a flush body so it logs its failure rather than rejecting.
 *
 * Every flush is documented never to reject: they are fired as `void flush()`
 * from auto-flush timers, `pagehide`/`visibilitychange` handlers, and
 * `ctx.waitUntil`, where a rejection is an unhandled rejection — fatal under
 * `--unhandled-rejections=strict` — caused purely by telemetry. `runFlush`
 * already absorbs per-signal transport errors; this covers everything around it,
 * chiefly resource resolution.
 */
export const guardFlush =
	<Args extends ReadonlyArray<unknown>>(logPrefix: string, run: (...args: Args) => Promise<void>) =>
	async (...args: Args): Promise<void> => {
		const outcome = await Effect.runPromise(
			Effect.result(
				Effect.tryPromise({
					try: () => run(...args),
					catch: (cause) => new Cause.UnknownError(cause),
				}),
			),
		)
		if (Result.isFailure(outcome)) console.error(`${logPrefix} flush failed:`, outcome.failure.cause)
	}

/**
 * Serialize drains: each call waits for the one before it, then drains. The
 * wait is bounded, so a flush that never settles delays later ones by at most
 * {@link FLUSH_LINK_TIMEOUT_MS} instead of blocking them for the process lifetime.
 */
export interface SerializedFlush<Args extends ReadonlyArray<unknown>> {
	(...args: Args): Promise<void>
	/**
	 * Start in this task, past a drain in flight: a page going away cannot wait
	 * its turn. Calls queued after it still wait for it.
	 */
	readonly now: (...args: Args) => Promise<void>
}

export const makeSerializedFlush = <Args extends ReadonlyArray<unknown>>(
	run: (...args: Args) => Promise<void>,
): SerializedFlush<Args> => {
	let tail: Promise<void> = Promise.resolve()
	const queued = (...args: Args): Promise<void> => {
		const start = tail
		const next = start.then(() => run(...args))
		tail = settledWithin(start, next, FLUSH_LINK_TIMEOUT_MS)
		return next
	}
	const now = (...args: Args): Promise<void> => {
		const before = tail
		const next = run(...args)
		const own = settledWithin(Promise.resolve(), next, FLUSH_LINK_TIMEOUT_MS)
		tail = Promise.all([before, own]).then(() => undefined)
		return next
	}
	return Object.assign(queued, { now })
}

/**
 * Resolves when `promise` settles or `ms` after `start` resolves, whichever is
 * first. The timer starts with the drain, so queued calls stay one at a time.
 * Never rejects.
 */
const settledWithin = (start: Promise<void>, promise: Promise<unknown>, ms: number): Promise<void> =>
	new Promise<void>((resolve) => {
		let timer: ReturnType<typeof setTimeout> | undefined
		let settled = false
		const done = () => {
			settled = true
			clearTimeout(timer)
			resolve()
		}
		// Registered now, so the timer is gone before the caller's `await` resumes.
		promise.then(done, done)
		void start.then(() => {
			if (!settled) timer = setTimeout(resolve, ms)
		})
	})

/**
 * Drain the span + log buffers and POST them. Errors are swallowed per signal
 * (see {@link flushSignal}); the returned promise never rejects.
 *
 * - `noOp`: drain so the buffers don't grow unbounded, fire `onNoOp` (one-shot
 *   "telemetry disabled" notice), never POST.
 * - empty buffers: short-circuit without a request.
 * - `mode` (default `Regular`): see {@link FlushMode}. With a split, every
 *   request is issued before `runFlush` returns, traces first.
 */
export const runFlush = async (args: {
	readonly resolved: Resolved
	readonly spans: SpanBuffer
	readonly logs: LogBuffer
	readonly metrics: MetricBuffer
	readonly tracesState: SignalState
	readonly logsState: SignalState
	readonly metricsState: SignalState
	readonly transport: FlushTransport
	readonly logPrefix: string
	readonly onNoOp?: (() => void) | undefined
	readonly mode?: FlushMode | undefined
	/** Checked again before `Final`'s second pass; false purges the buffers and sends nothing. */
	readonly canSend?: (() => boolean) | undefined
	readonly reportDrop?: ReportDrop | undefined
}): Promise<void> => {
	const {
		resolved: r,
		spans,
		logs,
		metrics,
		tracesState,
		logsState,
		metricsState,
		transport,
		logPrefix,
		onNoOp,
		mode = regularFlush,
		canSend,
		reportDrop,
	} = args

	const seal = (): void => {
		spans.seal()
		logs.seal()
		metrics.seal()
	}

	if (r.noOp) {
		if (mode._tag === "Final") seal()
		spans.drain()
		logs.drain()
		metrics.drain()
		onNoOp?.()
		return
	}

	const sendAll = (pass: FlushMode) =>
		Promise.all([
			flushSignal({
				url: r.tracesUrl,
				headers: r.headers,
				buffer: spans,
				body: (items) => makeTracesBody(items, r),
				state: tracesState,
				signal: "traces",
				transport,
				logPrefix,
				mode: pass,
				onRejected: reportDrop?.("traces", "rejected"),
			}),
			flushSignal({
				url: r.logsUrl,
				headers: r.headers,
				buffer: logs,
				body: (items) => makeLogsBody(items, r),
				state: logsState,
				signal: "logs",
				transport,
				logPrefix,
				mode: pass,
				onRejected: reportDrop?.("logs", "rejected"),
			}),
			flushSignal({
				url: r.metricsUrl,
				headers: r.headers,
				buffer: metrics,
				body: (items) => makeMetricsBody(items, r, metrics.startTimeUnixNano),
				state: metricsState,
				signal: "metrics",
				transport,
				logPrefix,
				mode: pass,
			}),
		])

	await sendAll(mode)
	if (mode._tag !== "Final") return
	// What ended during that POST goes out too. A signal whose final POST just failed is in
	// cooldown again, so this pass leaves it alone rather than retrying a dead collector at once.
	seal()
	if (canSend !== undefined && !canSend()) {
		spans.drain()
		logs.drain()
		metrics.drain()
		return
	}
	await sendAll(regularFlush)
}

const makeTracesBody = (spans: ReadonlyArray<OtlpSpan>, r: Resolved) => ({
	resourceSpans: [{ resource: r.resource, scopeSpans: [{ scope: r.scope, spans }] }],
})

const makeLogsBody = (logs: ReadonlyArray<LogRecord>, r: Resolved) => ({
	resourceLogs: [{ resource: r.resource, scopeLogs: [{ scope: r.scope, logRecords: logs }] }],
})

type MetricSnapshot = ReturnType<MetricBuffer["drain"]>[number]

const metricAttributes = (attributes: Readonly<Record<string, string>> | undefined) =>
	OtlpResource.entriesToAttributes(Rec.toEntries(attributes ?? {}))

// Matches Effect's `OtlpMetrics` so both engines report the same units.
const ucumUnits: ReadonlyMap<string, string> = new Map([
	["nanoseconds", "ns"],
	["microseconds", "us"],
	["milliseconds", "ms"],
	["seconds", "s"],
	["bytes", "By"],
])
const unitOf = (attributes: Readonly<Record<string, string>> | undefined): string => {
	const unit = attributes?.["unit"] ?? attributes?.["time_unit"] ?? ""
	return ucumUnits.get(unit) ?? unit
}

/** A counter or gauge value: bigints stay integers (as a decimal string past 2^53). */
const numberValue = (value: number | bigint) =>
	typeof value === "bigint"
		? { asInt: Number.isSafeInteger(Number(value)) ? Number(value) : value.toString() }
		: { asDouble: value }

const makeMetricsBody = (
	snapshots: ReadonlyArray<MetricSnapshot>,
	r: Resolved,
	startTimeUnixNano: string,
) => {
	const timeUnixNano = String(millisToNanos(nowMillis()))
	const times = { startTimeUnixNano, timeUnixNano }
	// One metric per name, its series as data points, as Effect's exporter groups them.
	const byName = new Map<string, Record<string, unknown> & { readonly points: Array<unknown> }>()
	const metrics: Array<Record<string, unknown>> = []
	const add = (
		snapshot: MetricSnapshot,
		kind: string,
		data: Record<string, unknown>,
		points: Array<unknown>,
	) => {
		const existing = byName.get(snapshot.id)
		if (existing !== undefined) {
			existing.points.push(...points)
			return
		}
		const entry = { points }
		byName.set(snapshot.id, entry)
		metrics.push({
			name: snapshot.id,
			...(snapshot.description ? { description: snapshot.description } : undefined),
			unit: unitOf(snapshot.attributes),
			[kind]: { ...data, dataPoints: points },
		})
	}

	for (const snapshot of snapshots) {
		const attributes = metricAttributes(snapshot.attributes)
		switch (snapshot.type) {
			case "Counter":
				add(snapshot, "sum", { aggregationTemporality: 2, isMonotonic: snapshot.state.incremental }, [
					{ attributes, ...times, ...numberValue(snapshot.state.count) },
				])
				break
			case "Gauge":
				add(snapshot, "gauge", {}, [{ attributes, ...times, ...numberValue(snapshot.state.value) }])
				break
			case "Frequency":
				add(
					snapshot,
					"sum",
					{ aggregationTemporality: 2, isMonotonic: true },
					Arr.map([...snapshot.state.occurrences], ([key, count]) => ({
						attributes: [...attributes, { key: "key", value: { stringValue: key } }],
						...times,
						asInt: count,
					})),
				)
				break
			case "Histogram": {
				let previous = 0
				const finiteBuckets = Arr.filter(snapshot.state.buckets, ([bound]) => Number.isFinite(bound))
				const bucketCounts = Arr.map(finiteBuckets, ([, cumulative]) => {
					const count = Num.subtract(cumulative, previous)
					previous = cumulative
					return count
				})
				bucketCounts.push(Num.subtract(snapshot.state.count, previous))
				add(snapshot, "histogram", { aggregationTemporality: 2 }, [
					{
						attributes,
						...times,
						count: snapshot.state.count,
						sum: snapshot.state.sum,
						min: snapshot.state.min,
						max: snapshot.state.max,
						explicitBounds: Arr.map(finiteBuckets, ([bound]) => bound),
						bucketCounts,
					},
				])
				break
			}
			case "Summary":
				add(snapshot, "summary", {}, [
					{
						attributes,
						...times,
						count: snapshot.state.count,
						sum: snapshot.state.sum,
						quantileValues: Arr.flatMap(snapshot.state.quantiles, ([quantile, value]) =>
							value === undefined ? [] : [{ quantile, value }],
						),
					},
				])
				break
		}
	}

	return {
		resourceMetrics: [
			{
				resource: r.resource,
				scopeMetrics: [{ scope: r.scope, metrics }],
			},
		],
	}
}
