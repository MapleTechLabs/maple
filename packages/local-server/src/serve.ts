// BOUNDARY-FILE: This module intentionally carries opaque values; callers decode them before domain use.
// The local Maple server: OTLP/HTTP ingest + a raw SQL query API + the bundled
// SPA, all on one port, backed by an embedded chDB. `maple start` calls `startServer`.

import { ProjectorRegistry } from "@maple/eventing-core"
import {
	Number as Num,
	BigInt as Big,
	DateTime,
	Duration,
	Clock,
	Config,
	Context,
	Effect,
	Exit,
	Fiber,
	Layer,
	Metric,
	Option,
	Predicate,
	Result,
	Schema,
	type Scope,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import * as ManagedRuntime from "effect/ManagedRuntime"
import { resolve } from "node:path"
import { gunzipSync } from "node:zlib"
import { connectionHostForBindHost, isLoopbackHostname, serverUrl } from "./local-address"
import { MAPLE_VERSION } from "./version"
import {
	acquireChdb,
	type Chdb,
	ChdbClosedError,
	ChdbError,
	configureRawTelemetryRetentionDays,
	MAX_QUERY_SIZE_BYTES,
	readRawTelemetryRetentionDays,
	rawTelemetryTtlStatements,
} from "./chdb"
import { awaitCheckpointBackup, cancelCheckpointBackup, startCheckpointBackup } from "./checkpoint-backup"
import { InsertBatcher, isInsertShutdownError } from "./insert-batcher"
import {
	eventingControlSnapshotPath,
	type EventConsumerFailure,
	type EventingControlStoreError,
	LocalEventingControlConfig,
	LocalEventingControlStore,
	writeControlSnapshot,
} from "./eventing/control-store"
import { ensureEventConsumerToken, eventConsumerTokenMatches } from "./eventing/consumer-auth"
import {
	LocalEventingProjectors,
	LocalEventingRuntime,
	type LocalEventingRuntimeApi,
} from "./eventing/runtime"
import { encodeLogs, encodeMetrics, encodeTraces, type EncodedBatch, OtlpFieldError } from "./otlp/encode"
import {
	checkOtlpProfilesJson,
	encodeProfiles,
	isSupportedProfilesVersion,
	MAX_PROFILE_ROWS_BYTES,
	PROFILES_PATHS,
	PROFILES_VERSION_HEADER,
	ProfilesTooLarge,
	randomProfileId,
} from "./otlp/profiles"
import { checkOtlpJson } from "./otlp/json"
import {
	decodeLogsRequest,
	decodeMetricsRequest,
	decodeProfilesRequest,
	decodeTraceRequest,
	encodeExportResponse,
	encodeProfilesExportResponse,
} from "./otlp/proto"
import {
	CURRENT_LOCAL_SCHEMA,
	LOCAL_SCHEMA_MANIFEST,
	LOCAL_SCHEMA_SQL,
	SCHEMA_FINGERPRINT,
} from "./schema-identity"
import { hasSubject, resumePendingDelete, runScopedDelete, ScopedDeleteRequest } from "./scoped-delete"
import { assertCurrentPhysicalSchema } from "./schema-physical"
import {
	countArrayRows,
	prepareLocalQuery,
	READ_ONLY_REJECTION_PREFIX,
	ReadOnlyQueryRejected,
} from "./query-guard"
import {
	accessDenied,
	type CredentialAttempts,
	issueSession,
	LOGIN_ACTION_PATH,
	LOGIN_PATH,
	LoginThrottle,
	loginPage,
	hasValidSession,
	NO_REMOTE_AUTH,
	type RemoteAuth,
	retryAfterSeconds,
	throttleClientKey,
	safeNextPath,
	secretMatches,
	sessionCookie,
} from "./remote-auth"
import { applyLocalIngestRules, localIngestRulesPath, makeLocalIngestRulesSource } from "./ingest-rules"
import { localServiceMapRollupLoop } from "./service-map-rollup"
import { ensureStoreMarkerDurable, storeHasData } from "./store-version"
import { describeError, errnoCode } from "./store-errors"
import { RetiredDayAuthority, retireLiveDayInServer } from "./archives/retention"
import { ensureMaintenanceToken, hasMaintenanceToken } from "./maintenance-auth"
import { encodeJson } from "./json"
import {
	ingestSession,
	SESSION_CHUNK_HEADERS,
	SESSION_EVENTS_PATH,
	SESSION_REPLAYS_BLOB_PATH,
	SESSION_REPLAYS_META_PATH,
	sessionBodyLimit,
	type SessionRoute,
	sessionRouteFor,
} from "./session-ingest"

/** Resolves a request path to a static asset (the bundled SPA). Returns
 *  `undefined` to fall through to the SPA shell (client-side routing). */
export interface AssetResolver {
	(pathname: string): { readonly body: Uint8Array | string; readonly contentType: string } | undefined
}

export interface ServerOptions {
	readonly hostname: string
	/** URL hostnames permitted to use the embedded UI same-origin. This also
	 * rejects browser DNS-rebinding hosts that were never advertised. */
	readonly browserHosts: readonly string[]
	/** Exact separately hosted UI origin allowed to reach the local listener;
	 * empty or omitted when no hosted UI may connect (`--offline`). */
	readonly corsOrigin?: string | undefined
	/** Host clients should use, reported by `/local/status`; defaults to the
	 * connect address of `hostname`. */
	readonly advertiseHost?: string | undefined
	readonly port: number
	readonly dataDir: string
	readonly configFile?: string
	readonly minimumRawTelemetryRetentionDays?: number
	/** Loaded from `--projector-module` under the PID claim, before any store preparation. */
	readonly projectors?: ProjectorRegistry
	/** Serves the bundled SPA; omit to disable the UI (API-only). */
	readonly assets?: AssetResolver
	/** Ingest key and access token; omit for an open loopback server. */
	readonly auth?: RemoteAuth
	/** Host-owned request instrumentation. The embedded runtime never enables cloud exporters itself. */
	readonly telemetryLayer?: Layer.Layer<never>
}

export class ServerBindError extends Schema.TaggedError<ServerBindError>()("@maple/cli/ServerBindError", {
	hostname: Schema.String,
	port: Schema.Number,
	code: Schema.optional(Schema.String),
	message: Schema.String,
}) {}

/** A server option that cannot be honoured, e.g. a malformed allowed origin. */
export class LocalServerConfigError extends Schema.TaggedError<LocalServerConfigError>()(
	"@maple/cli/LocalServerConfigError",
	{ message: Schema.String, source: Schema.String },
) {}

/** Fail fast when the port is taken. Not atomic (the real bind can still lose
 *  a race), but it keeps a busy port from costing a reset or a wipe.
 *  `portOption` names how the caller picks another port (`--port` for the CLI). */
export const ensurePortFree = (
	hostname: string,
	port: number,
	portOption = "--port",
): Effect.Effect<void, ServerBindError> =>
	Effect.try({
		try: () => Bun.listen({ hostname, port, socket: { data() {} } }).stop(true),
		catch: (error) => {
			const code = errnoCode(error)
			const base = {
				hostname,
				port,
				message:
					code === "EADDRINUSE"
						? `port ${port} on ${hostname} is already in use; choose another with ${portOption}, or stop whatever holds it`
						: `cannot bind ${hostname}:${port}: ${describeError(error)}`,
			}
			return new ServerBindError(code === undefined ? base : { ...base, code })
		},
	})

/** Vite dev server origins for apps/local-ui (`vite --port 4319`), which proxies here. */
export const LOCAL_UI_DEV_ORIGINS = [
	"http://127.0.0.1:4319",
	"http://localhost:4319",
	"http://[::1]:4319",
] as const

export const ALLOWED_ORIGINS_ENV = "MAPLE_LOCAL_ALLOWED_ORIGINS"

export interface BrowserOriginPolicy {
	readonly browserHosts: readonly string[]
	/** Exact origins, besides same-origin, allowed on every route. */
	readonly trustedOrigins: ReadonlySet<string>
	/** Origins only honoured when the request itself targets loopback. */
	readonly loopbackDevOrigins: ReadonlySet<string>
	/** Accept same-origin from any Host on routes the access token guards: a
	 * rebinding page can reach them but never holds the session cookie. */
	readonly anySameOriginHost: boolean
}

const parseOrigin = (value: string): string | undefined => {
	const parsed = Result.try(() => new URL(value))
	if (Result.isFailure(parsed)) return undefined
	const url = parsed.success
	return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined
}

export const makeBrowserOriginPolicy = (options: {
	readonly browserHosts: readonly string[]
	readonly hostedOrigin?: string | undefined
	readonly extraOrigins?: string | undefined
	readonly anySameOriginHost?: boolean
}): Result.Result<BrowserOriginPolicy, LocalServerConfigError> => {
	const trusted = new Set<string>()
	const hosted = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(options.hostedOrigin), Str.trim))
	if (hosted) {
		const origin = parseOrigin(hosted)
		if (origin === undefined)
			return Result.fail(
				new LocalServerConfigError({
					source: "hosted UI origin",
					message: `invalid origin ${hosted}`,
				}),
			)
		trusted.add(origin)
	}
	for (const entry of Str.split(",")(options.extraOrigins ?? "")) {
		const value = Str.trim(entry)
		if (value === "") continue
		const origin = parseOrigin(value)
		if (origin === undefined)
			return Result.fail(
				new LocalServerConfigError({
					source: ALLOWED_ORIGINS_ENV,
					message: `invalid origin ${encodeJson(value)} in ${ALLOWED_ORIGINS_ENV}; expected e.g. http://localhost:5173`,
				}),
			)
		trusted.add(origin)
	}
	return Result.succeed({
		browserHosts: options.browserHosts,
		trustedOrigins: trusted,
		loopbackDevOrigins: new Set(LOCAL_UI_DEV_ORIGINS),
		anySameOriginHost: options.anySameOriginHost ?? false,
	})
}

/** `/v1/*`, and the profiles export, which the spec serves under `/v1development/` until RC. */
const isIngestPath = (pathname: string): boolean =>
	Str.startsWith("/v1/")(pathname) || PROFILES_PATHS.has(pathname)

/**
 * Browser access policy. OTLP ingest (`/v1/*`) keeps accepting any loopback
 * page, so browser SDKs in local dev apps can export here. Everything else,
 * including the SQL endpoint, is limited to same-origin, the hosted UI, the
 * local-ui Vite origin, and explicitly allowed origins.
 */
export const isBrowserOriginAllowed = (
	requestUrl: URL,
	origin: string | null,
	policy: BrowserOriginPolicy,
): boolean => {
	// SDKs, collectors, the CLI, and same-origin browser GETs (which send no Origin).
	// OTLP and /health stay open to any Host; elsewhere the Host must be one this
	// server answers to, so a DNS-rebinding page's plain GET is refused too.
	if (origin === null)
		return (
			isIngestPath(requestUrl.pathname) ||
			requestUrl.pathname === "/health" ||
			policy.anySameOriginHost ||
			isLoopbackHostname(requestUrl.hostname) ||
			policy.browserHosts.includes(requestUrl.hostname)
		)
	const parsed = Result.try(() => new URL(origin))
	if (Result.isFailure(parsed)) return false
	const originUrl = parsed.success
	if (policy.trustedOrigins.has(originUrl.origin)) return true
	const loopbackRequest = isLoopbackHostname(requestUrl.hostname)
	if (loopbackRequest && policy.loopbackDevOrigins.has(originUrl.origin)) return true
	if (isIngestPath(requestUrl.pathname) && loopbackRequest && isLoopbackHostname(originUrl.hostname))
		return true
	// Bun constructs requestUrl from the client's Host header. Keep that behavior:
	// this comparison is the load-bearing DNS-rebinding check for non-loopback UI traffic.
	// Compare host (including port), not scheme: a TLS reverse proxy may preserve
	// Host while forwarding to this HTTP listener. A rebinding page cannot present
	// a loopback name, so loopback aliases of this listener count as same-origin.
	return (
		originUrl.host === requestUrl.host &&
		((policy.anySameOriginHost && !isIngestPath(requestUrl.pathname)) ||
			policy.browserHosts.includes(originUrl.hostname) ||
			isLoopbackHostname(originUrl.hostname))
	)
}

/** Build CORS headers for an origin that has already passed
 * `isBrowserOriginAllowed`. Echoing it preserves browser OTLP ingest between
 * loopback aliases and ports without restoring wildcard CORS.
 *
 * `authorization` is allowed because every browser SDK sends
 * `Authorization: Bearer <ingest key>` once one is configured — the same bundle
 * that ships to production is what people point at `maple start`. Rejecting the
 * header in preflight blocked those pages entirely (and `@maple-dev/browser`,
 * which requires an ingest key, could never reach local mode at all). Nothing
 * is weakened by allowing it: this listener authenticates nothing, it gates on
 * request origin, and `/v1/*` never reads the header's value. */
export const corsHeadersForAllowedOrigin = (
	origin: string | null,
): Readonly<Record<string, string>> | undefined =>
	origin !== null
		? {
				"access-control-allow-origin": origin,
				"access-control-allow-methods": "GET, POST, OPTIONS",
				// Instrumented dashboards propagate W3C and B3 trace context on
				// queries and status probes as well as SDK ingest requests. A profiles
				// export names its wire version in a header of its own, a replay chunk
				// describes itself in the x-maple-* chunk headers.
				"access-control-allow-headers": `content-type, content-encoding, authorization, x-maple-sdk, x-maple-ingest-key, traceparent, tracestate, baggage, b3, ${PROFILES_VERSION_HEADER}, ${Arr.join(SESSION_CHUNK_HEADERS, ", ")}`,
				"access-control-allow-private-network": "true",
				vary: "Origin",
			}
		: undefined

const withCors = (response: Response, headers: Readonly<Record<string, string>> | undefined): Response => {
	if (headers) for (const [name, value] of Rec.toEntries(headers)) response.headers.set(name, value)
	return response
}

const json = (body: unknown, status = 200): Response =>
	new Response(encodeJson(body), {
		status,
		headers: { "content-type": "application/json" },
	})

const text = (body: string, status = 200, contentType = "text/plain"): Response =>
	new Response(body, { status, headers: { "content-type": contentType } })

/** A message for a thrown value of unknown shape that is never `{}` or
 * `[object Object]`; an unhelpful value was fingerprinted as `Error: {}` in
 * production, so the last resort names the shape instead. */
export const describeThrown = (error: unknown): string => {
	if (error instanceof Error && error.message !== "") return error.message
	if (typeof error === "string" && error !== "") return error
	if (error !== null && typeof error === "object") {
		// Both reads are inside Result.try: `message` may be a getter that throws, and
		// reading it outside would defeat the whole point of this function.
		const described = Result.try({
			try: () => {
				// `in` narrows without invoking the getter; the read below is what can
				// throw, and it is inside Result.try for exactly that reason.
				if ("message" in error) {
					const message = error.message
					if (typeof message === "string" && message !== "") return message
				}
				const json = encodeJson(error)
				// `{}` here means every own property was non-enumerable or unserializable
				// (a `Response`, a class instance) — the empty object is the bug, so say so.
				if (json !== undefined && json !== "{}") return json
				return undefined
			},
			catch: () => undefined,
		})
		if (Result.isSuccess(described) && described.success !== undefined) return described.success
		return `non-serializable ${error.constructor?.name ?? "object"} thrown`
	}
	return `${typeof error} thrown: ${String(error)}`
}

type Signal = "traces" | "logs" | "metrics"

/** Decompressed OTLP bodies above this are refused, so a gzip bomb cannot exhaust memory. */
export const MAX_DECOMPRESSED_OTLP_BYTES = Num.multiply(Num.multiply(256, 1024), 1024)

class OtlpBodyTooLarge extends Schema.TaggedError<OtlpBodyTooLarge>()("@maple/cli/OtlpBodyTooLarge", {
	message: Schema.String,
	maximumBytes: Schema.Number,
}) {}

class OtlpDecodeFailed extends Schema.TaggedError<OtlpDecodeFailed>()("@maple/cli/OtlpDecodeFailed", {
	message: Schema.String,
}) {}

const isBufferTooLarge = Schema.is(Schema.Struct({ code: Schema.Literal("ERR_BUFFER_TOO_LARGE") }))

/** The body as sent, or gunzipped when the content-encoding says gzip. Any other compression is refused by name. */
const inflateBody = (
	raw: Uint8Array,
	contentEncoding: string | null,
	maximumBytes: number,
): Result.Result<Uint8Array, OtlpBodyTooLarge | OtlpDecodeFailed> => {
	const encoding = Str.toLowerCase(Str.trim(contentEncoding ?? ""))
	if (encoding === "" || encoding === "identity") return Result.succeed(raw)
	if (!Str.includes("gzip")(encoding))
		return Result.fail(
			new OtlpDecodeFailed({
				message: `unsupported content-encoding "${encoding}"; send gzip or no compression`,
			}),
		)
	return Result.try({
		try: (): Uint8Array => gunzipSync(raw, { maxOutputLength: maximumBytes }),
		catch: (error) =>
			isBufferTooLarge(error)
				? new OtlpBodyTooLarge({
						message: `decompressed body exceeds ${maximumBytes} bytes`,
						maximumBytes,
					})
				: new OtlpDecodeFailed({ message: describeThrown(error) }),
	})
}

const parseJsonBody = (bytes: Uint8Array): Result.Result<unknown, OtlpDecodeFailed> =>
	Result.try({
		try: (): unknown =>
			Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(new TextDecoder().decode(bytes)),
		catch: (error) => new OtlpDecodeFailed({ message: describeThrown(error) }),
	})

/** Decode an OTLP profiles export. Same framing as the other signals; the payload is the
 *  pprof-shaped `v1development` request. */
function decodeProfiles(
	raw: Uint8Array,
	contentType: string,
	contentEncoding: string | null,
	maximumBytes = MAX_DECOMPRESSED_OTLP_BYTES,
): Result.Result<unknown, OtlpBodyTooLarge | OtlpDecodeFailed> {
	const inflated = inflateBody(raw, contentEncoding, maximumBytes)
	if (Result.isFailure(inflated)) return inflated
	const bytes = inflated.success
	if (Str.includes("json")(contentType))
		return parseJsonBody(bytes).pipe(
			Result.flatMap((body) =>
				Result.mapError(checkOtlpProfilesJson(body), (message) => new OtlpDecodeFailed({ message })),
			),
		)
	return Result.mapError(decodeProfilesRequest(bytes), ({ message }) => new OtlpDecodeFailed({ message }))
}

/** Decode an OTLP request body (protobuf by default, JSON when content-type
 *  says so), transparently gunzipping a gzip content-encoding. */
function decodeOtlp(
	signal: Signal,
	raw: Uint8Array,
	contentType: string,
	contentEncoding: string | null,
	maximumBytes = MAX_DECOMPRESSED_OTLP_BYTES,
): Result.Result<unknown, OtlpBodyTooLarge | OtlpDecodeFailed> {
	const inflated = inflateBody(raw, contentEncoding, maximumBytes)
	if (Result.isFailure(inflated)) return inflated
	const decodedBytes = inflated.success
	if (Str.includes("json")(contentType))
		return parseJsonBody(decodedBytes).pipe(
			Result.flatMap((body) =>
				Result.mapError(checkOtlpJson(signal, body), (message) => new OtlpDecodeFailed({ message })),
			),
		)
	const decode = { traces: decodeTraceRequest, logs: decodeLogsRequest, metrics: decodeMetricsRequest }[
		signal
	]
	return Result.mapError(decode(decodedBytes), ({ message }) => new OtlpDecodeFailed({ message }))
}

function encodeFor(signal: Signal, req: unknown): EncodedBatch[] {
	switch (signal) {
		case "traces":
			return encodeTraces(req)
		case "logs":
			return encodeLogs(req)
		case "metrics":
			return encodeMetrics(req)
	}
}

interface IngestResult {
	readonly response: Response
	readonly accepted: number
	readonly requestBytes: number
}

/** Receives outbox event IDs whose readiness could not be recorded after
 *  their rows were already committed to the warehouse. */
export interface ReadinessRetry {
	readonly retry: (eventIds: readonly string[]) => void
}

const NO_READINESS_RETRY: ReadinessRetry = { retry: () => undefined }

/** An ingest step that ends the request early; the carried result is the response. */
class IngestStopped extends Schema.TaggedError<IngestStopped>()("@maple/cli/IngestStopped", {
	message: Schema.String,
	response: Schema.instanceOf(Response),
	accepted: Schema.Number,
	requestBytes: Schema.Number,
}) {}

const stopIngest = (response: Response, requestBytes: number, accepted = 0): IngestStopped =>
	new IngestStopped({ message: `HTTP ${response.status}`, response, accepted, requestBytes })

/**
 * A malformed field, an in-batch identity collision, or an event the outbox
 * rejects fails identically on every retry, so it is a 400; OTLP exporters
 * retry 503 and would resend the batch until it is dropped.
 */
const projectionFailure =
	(signal: Signal, requestBytes: number, status: 400 | 503) =>
	(error: { readonly message: string }): Effect.Effect<never, IngestStopped> =>
		Effect.fail(stopIngest(text(`event projection ${signal}: ${error.message}`, status), requestBytes))

const localIngestRules = makeLocalIngestRulesSource(localIngestRulesPath())

// A 500 body never reaches telemetry (it can quote rows), so the span names where ingest
// stopped instead: the stage, the datasource, the error tag and chDB's numeric code.
const annotateIngestFailure = (
	stage: "encode" | "insert" | "internal",
	cause: unknown,
	datasource?: string,
) =>
	Effect.gen(function* () {
		yield* Effect.annotateCurrentSpan("maple.ingest.failure_stage", stage)
		if (datasource !== undefined)
			yield* Effect.annotateCurrentSpan("maple.ingest.failure_datasource", datasource)
		if (Predicate.hasProperty(cause, "_tag") && Predicate.isString(cause._tag))
			yield* Effect.annotateCurrentSpan("maple.ingest.failure_tag", cause._tag)
		const code = chdbErrorCode(cause)
		if (Option.isSome(code)) yield* Effect.annotateCurrentSpan("db.response.status_code", code.value)
	})

/** The numeric code of a chDB exception ("Code: 241. DB::Exception: ..."), never its text. */
export const chdbErrorCode = (cause: unknown): Option.Option<string> =>
	Option.fromNullishOr(/\bCode: (\d+)\b/.exec(describeThrown(cause))?.[1])

const ingest = (
	inserts: Pick<InsertBatcher, "insert">,
	authority: RetiredDayAuthority,
	signal: Signal,
	req: Request,
	readiness: ReadinessRetry = NO_READINESS_RETRY,
): Effect.Effect<IngestResult, never, LocalEventingRuntime> =>
	Effect.gen(function* () {
		const eventing = yield* LocalEventingRuntime
		// A client that hangs up mid-body rejects here. It is a caller outcome, so 400 it.
		const raw = yield* Effect.tryPromise({
			try: () => req.arrayBuffer(),
			catch: (error) => stopIngest(text(`read ${signal} body: ${describeThrown(error)}`, 400), 0),
		}).pipe(Effect.map((buffer) => new Uint8Array(buffer)))
		const requestBytes = raw.length
		const contentType = req.headers.get("content-type") ?? ""
		const contentEncoding = req.headers.get("content-encoding")
		const decoded = yield* Effect.fromResult(decodeOtlp(signal, raw, contentType, contentEncoding)).pipe(
			Effect.mapError((failure) =>
				stopIngest(
					text(
						`decode ${signal}: ${failure.message}`,
						Schema.is(OtlpBodyTooLarge)(failure) ? 413 : 400,
					),
					requestBytes,
				),
			),
		)
		// Customer ingest rules run first, so dropped or redacted data never reaches events or chDB.
		const { rules, reloaded } = localIngestRules()
		if (reloaded)
			yield* Effect.forEach(rules.problems, (problem) => Effect.logWarning(problem), { discard: true })
		// A value the rules cannot read (a malformed int or bytes) is the sender's fault: 400.
		const ruled = yield* Effect.try({
			try: () => applyLocalIngestRules(signal, decoded, rules.compiled),
			catch: (error) =>
				stopIngest(text(`decode ${signal}: ${describeThrown(error)}`, 400), requestBytes),
		})
		if (Num.sum(ruled.dropped, ruled.redactedValues) > 0)
			yield* Effect.annotateCurrentSpan({
				"maple.ingest.rules.dropped_items": ruled.dropped,
				"maple.ingest.rules.redacted_values": ruled.redactedValues,
			})
		const rejectProjection = (status: 400 | 503) => projectionFailure(signal, requestBytes, status)
		const evaluation = yield* eventing
			.evaluateOtlp(signal, decoded, (rangeDate) => authority.isRetired(rangeDate))
			.pipe(
				Effect.catchTags({
					"@maple/cli/OtlpFieldError": rejectProjection(400),
					"@maple/cli/eventing/SourceOccurrenceCollision": rejectProjection(400),
					"@maple/cli/eventing/StagedOccurrenceUnrecoverable": rejectProjection(503),
					"@maple/cli/eventing/SourceOccurrenceInvalid": rejectProjection(503),
					"@maple/eventing-core/ProjectionInvalid": rejectProjection(503),
					"@maple/cli/eventing/ControlStoreFailed": rejectProjection(503),
				}),
				Effect.catchDefect((defect) => rejectProjection(503)({ message: describeThrown(defect) })),
			)
		// A malformed field is the sender's fault, not ours: reject the batch with a
		// 400 naming the field instead of silently storing a bad value.
		let batches = yield* Effect.try({
			try: () => encodeFor(signal, decoded),
			catch: (error) =>
				Schema.is(OtlpFieldError)(error)
					? stopIngest(text(`decode ${signal}: ${error.message}`, 400), requestBytes)
					: stopIngest(text(`encode ${signal}: ${describeThrown(error)}`, 500), requestBytes),
		}).pipe(
			Effect.tapError((stopped) =>
				stopped.response.status >= 500 ? annotateIngestFailure("encode", undefined) : Effect.void,
			),
		)
		const staged = yield* eventing.persistFailures(evaluation.failures).pipe(
			Effect.andThen(
				evaluation.events.length > 0
					? eventing.stage(evaluation.events, evaluation.eventSourceFingerprints)
					: Effect.succeed({ inserted: 0, deduplicated: 0, dropped: 0, eventIds: [] }),
			),
			Effect.catchTags({
				"@maple/cli/eventing/OutboxEventRejected": rejectProjection(400),
				"@maple/cli/eventing/ControlStoreFailed": rejectProjection(503),
			}),
			Effect.catchDefect((defect) => rejectProjection(503)({ message: describeThrown(defect) })),
		)
		let rejected = 0
		batches = Arr.map(batches, (batch) => {
			const filtered = authority.filterBatch(batch.datasource, batch.ndjson)
			rejected = Num.sum(rejected, filtered.rejected)
			return { ...batch, ndjson: filtered.ndjson, rowCount: filtered.accepted }
		})
		const readyEventIds = [...evaluation.recoveredEventIds, ...staged.eventIds]
		// Queued rows commit even if this fiber is interrupted while it waits on the
		// batcher, so the wait and the readiness marking after it run as one step.
		const accepted = yield* Effect.uninterruptible(
			Effect.gen(function* () {
				const accepted = yield* inserts
					.insert(Arr.filter(batches, (batch) => batch.rowCount > 0))
					.pipe(
						Effect.catchTag("@maple/cli/LocalInsertError", (error) =>
							annotateIngestFailure("insert", error.cause, error.datasource).pipe(
								Effect.andThen(
									Effect.fail(
										stopIngest(
											isInsertShutdownError(error)
												? text("server is shutting down", 503)
												: text(
														`chDB insert (${error.datasource}): ${describeThrown(error.cause)}`,
														500,
													),
											requestBytes,
											error.accepted,
										),
									),
								),
							),
						),
					)
				// The rows are committed: a 5xx here would make exporters resend the batch
				// and double-count it, so readiness is retried in the background instead.
				if (readyEventIds.length > 0) {
					const marked = yield* Effect.exit(eventing.markReady(readyEventIds))
					if (Exit.isFailure(marked)) readiness.retry(readyEventIds)
				}
				return accepted
			}),
		)
		const droppedEvents = staged.dropped
		const errorMessage = rejected > 0 ? "telemetry from permanently retired UTC days was rejected" : ""
		if (Str.includes("json")(contentType)) {
			const rejectedField =
				signal === "traces"
					? { rejectedSpans: rejected }
					: signal === "logs"
						? { rejectedLogRecords: rejected }
						: { rejectedDataPoints: rejected }
			const response = json(rejected > 0 ? { partialSuccess: { ...rejectedField, errorMessage } } : {})
			if (droppedEvents > 0) response.headers.set("x-maple-eventing-dropped", String(droppedEvents))
			return { response, accepted, requestBytes }
		}
		const response = new Response(encodeExportResponse(signal, rejected, errorMessage), {
			status: 200,
			headers: { "content-type": "application/x-protobuf" },
		})
		if (droppedEvents > 0) response.headers.set("x-maple-eventing-dropped", String(droppedEvents))
		return { response, accepted, requestBytes }
	}).pipe(
		Effect.catchTag("@maple/cli/IngestStopped", ({ response, accepted, requestBytes }) =>
			Effect.succeed({ response, accepted, requestBytes }),
		),
		// Anything thrown outside a mapped step keeps its old meaning: a 500 with a real message.
		Effect.catchDefect((defect) =>
			annotateIngestFailure("internal", defect).pipe(
				Effect.as({
					response: text(`ingest ${signal}: ${describeThrown(defect)}`, 500),
					accepted: 0,
					requestBytes: 0,
				}),
			),
		),
	)

/**
 * `POST /v1development/profiles`. Its own handler, not a fourth `Signal`: profiles carry no
 * events to project and the ingest rules do not read them, so the path is decode, flatten, insert.
 */
const ingestProfiles = (
	inserts: Pick<InsertBatcher, "insert">,
	req: Request,
	maximumRowBytes = MAX_PROFILE_ROWS_BYTES,
): Effect.Effect<IngestResult> =>
	Effect.gen(function* () {
		// A sender on another wire layout would decode into the wrong fields: refuse it first.
		if (!isSupportedProfilesVersion(req.headers.get(PROFILES_VERSION_HEADER)))
			return yield* stopIngest(
				text("unsupported OTLP profiles development version; this server reads 1", 400),
				0,
			)
		const raw = yield* Effect.tryPromise({
			try: () => req.arrayBuffer(),
			catch: (error) => stopIngest(text(`read profiles body: ${describeThrown(error)}`, 400), 0),
		}).pipe(Effect.map((buffer) => new Uint8Array(buffer)))
		const requestBytes = raw.length
		const contentType = req.headers.get("content-type") ?? ""
		const decoded = yield* Effect.fromResult(
			decodeProfiles(raw, contentType, req.headers.get("content-encoding")),
		).pipe(
			Effect.mapError((failure) =>
				stopIngest(
					text(
						`decode profiles: ${failure.message}`,
						Schema.is(OtlpBodyTooLarge)(failure) ? 413 : 400,
					),
					requestBytes,
				),
			),
		)
		const nowMs = yield* Clock.currentTimeMillis
		const { batches } = yield* Effect.try({
			try: () =>
				encodeProfiles(
					decoded,
					Big.multiply(BigInt(nowMs), 1_000_000n),
					randomProfileId,
					maximumRowBytes,
				),
			catch: (error) => {
				if (Schema.is(OtlpFieldError)(error))
					return stopIngest(text(`decode profiles: ${error.message}`, 400), requestBytes)
				// Too many rows is the request's size, not a fault here: nothing of it is stored.
				if (Schema.is(ProfilesTooLarge)(error))
					return stopIngest(text(`encode profiles: ${error.message}`, 413), requestBytes)
				return stopIngest(text(`encode profiles: ${describeThrown(error)}`, 500), requestBytes)
			},
		})
		const accepted = yield* Effect.uninterruptible(inserts.insert(batches)).pipe(
			Effect.catchTag("@maple/cli/LocalInsertError", (error) =>
				annotateIngestFailure("insert", error.cause, error.datasource).pipe(
					Effect.andThen(
						Effect.fail(
							stopIngest(
								isInsertShutdownError(error)
									? text("server is shutting down", 503)
									: text(
											`chDB insert (${error.datasource}): ${describeThrown(error.cause)}`,
											500,
										),
								requestBytes,
								error.accepted,
							),
						),
					),
				),
			),
		)
		const response = Str.includes("json")(contentType)
			? json({})
			: new Response(encodeProfilesExportResponse(0, ""), {
					status: 200,
					headers: { "content-type": "application/x-protobuf" },
				})
		return { response, accepted, requestBytes }
	}).pipe(
		Effect.catchTag("@maple/cli/IngestStopped", ({ response, accepted, requestBytes }) =>
			Effect.succeed({ response, accepted, requestBytes }),
		),
		Effect.catchDefect((defect) =>
			Effect.succeed({
				response: text(`ingest profiles: ${describeThrown(defect)}`, 500),
				accepted: 0,
				requestBytes: 0,
			}),
		),
	)

interface QueryResult {
	readonly response: Response
	readonly rowCount: number
	readonly durationMs: number
	readonly sqlLength: number | undefined
}

// A client-closed request status (nginx convention); the body is never read.
const CLIENT_CLOSED = 499

const handleQuery = (
	db: Chdb,
	authority: RetiredDayAuthority,
	maintenanceToken: string,
	req: Request,
): Effect.Effect<QueryResult> =>
	Effect.gen(function* () {
		const started = performance.now()
		const finish = (response: Response, sqlLength: number | undefined, rowCount = 0): QueryResult => ({
			response,
			rowCount,
			durationMs: Num.round(Num.subtract(performance.now(), started), 0),
			sqlLength,
		})
		const body = yield* Effect.result(readBoundedJson(req, MAX_QUERY_SIZE_BYTES))
		if (Result.isFailure(body)) return finish(bodyFailureResponse(body.failure), undefined)
		const decoded = Schema.decodeUnknownResult(Schema.Struct({ sql: Schema.String }))(body.success)
		if (Result.isFailure(decoded)) return finish(text("missing 'sql' string", 400), undefined)
		const sql = decoded.success.sql
		if (req.signal.aborted) return finish(text("client closed request", CLIENT_CLOSED), sql.length)
		// Trusted local tooling (checkpoint probes, maintenance) authenticates with
		// the maintenance token; browsers cannot read it and never send the header.
		const allowWrites = hasMaintenanceToken(maintenanceToken, req)
		const prepared = prepareLocalQuery(db, sql, { allowWrites })
		if (Result.isFailure(prepared)) {
			const failure = prepared.failure
			return finish(
				Schema.is(ReadOnlyQueryRejected)(failure)
					? text(`${READ_ONLY_REJECTION_PREFIX}${failure.message}`, 400)
					: text(`query failed: ${failure.message}`, 400),
				sql.length,
			)
		}
		const { kind, sql: statement } = prepared.success
		if (kind === "write" && authority.hasRetiredDays())
			return finish(
				text("local SQL writes are disabled after the first UTC day is retired", 405),
				sql.length,
			)
		// The engine call below blocks the thread; skip it for a caller that already left.
		if (req.signal.aborted) return finish(text("client closed request", CLIENT_CLOSED), sql.length)
		const output = Result.try({
			try: () => db.queryBytes(statement, "JSONEachRow"),
			catch: (error) => error,
		})
		if (Result.isFailure(output))
			// 400, not 500: a failing statement is a problem with the submitted SQL,
			// and a 5xx would make the shared warehouse executor retry it.
			return finish(
				Schema.is(ChdbClosedError)(output.failure)
					? text("server is shutting down", 503)
					: text(`query failed: ${describeThrown(output.failure)}`, 400),
				sql.length,
			)
		const bytes = output.success
		// Read statements already emit a JSON array (`output_format_json_array_of_rows`).
		if (kind === "write" || bytes.length === 0)
			return finish(text("[]", 200, "application/json"), sql.length)
		return finish(
			new Response(bytes, { status: 200, headers: { "content-type": "application/json" } }),
			sql.length,
			countArrayRows(bytes),
		)
	})

// The UI is apps/local-ui's build, so this mirrors its worker's header set
// (apps/local-ui/src/worker-entry.ts) minus HSTS, which plain-http loopback ignores.
const UI_CONTENT_SECURITY_POLICY = Arr.join(
	[
		"default-src 'self'",
		"script-src 'self' 'wasm-unsafe-eval'",
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' data:",
		"font-src 'self' data:",
		"connect-src 'self' http://127.0.0.1:* http://localhost:*",
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'none'",
		"frame-ancestors 'none'",
	],
	"; ",
)

const UI_SECURITY_HEADERS = {
	"content-security-policy": UI_CONTENT_SECURITY_POLICY,
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
	"referrer-policy": "no-referrer",
	"cross-origin-opener-policy": "same-origin",
	"permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
} as const satisfies Readonly<Record<string, string>>

const uiResponse = (body: Uint8Array | string, contentType: string): Response =>
	new Response(body, { headers: { ...UI_SECURITY_HEADERS, "content-type": contentType } })

export function serveAsset(assets: AssetResolver, pathname: string): Response {
	const path = pathname === "/" ? "index.html" : Str.replace(/^\//, "")(pathname)
	const hit = assets(path)
	if (hit) return uiResponse(hit.body, hit.contentType)
	// Unknown path → serve the SPA shell so the client router can take over.
	const shell = assets("index.html")
	if (shell) return uiResponse(shell.body, "text/html")
	return text("UI not built", 404)
}

/** The services every request effect may use; `startServer` builds them into one runtime. */
type RequestServices = LocalEventingRuntime | LocalEventingControlStore

/** Runs a request's effect on the server's tracing runtime (see `startServer`).
 *  The effect always succeeds with a `Response`. */
type SpanRunner = <A>(effect: Effect.Effect<A, never, RequestServices>) => Promise<A>

// A 5xx response surfaced through the Effect error channel so the Server span
// fails; `response` is handed back untouched in `recoverResponse`. The message
// is the status only: bodies can quote rows or SQL and must not reach telemetry.
class IngestRejected extends Schema.TaggedError<IngestRejected>()("@maple/cli/IngestRejected", {
	response: Schema.instanceOf(Response),
	status: Schema.Number,
	message: Schema.String,
}) {}

// The Effect tracer derives span status from the effect's outcome. OTel HTTP
// Server semantics treat 4xx as a successful server outcome (the caller sent a
// bad request) and only 5xx as Error. Annotate every rejection, but fail inside
// the Server span only for 5xx; recover the original response outside the span.
const recordServerResponse = (response: Response): Effect.Effect<Response, IngestRejected> =>
	Effect.gen(function* () {
		if (response.status >= 400) {
			yield* Effect.annotateCurrentSpan({ "error.type": `HTTP ${response.status}` })
			if (response.status >= 500)
				return yield* new IngestRejected({
					response,
					status: response.status,
					message: `HTTP ${response.status}`,
				})
		}
		return response
	})

const recoverResponse = <R>(
	self: Effect.Effect<Response, IngestRejected, R>,
): Effect.Effect<Response, never, R> =>
	Effect.match(self, { onFailure: (error) => error.response, onSuccess: (response) => response })

/** Mutable listener state reported by `/local/status`. */
interface ServerStatus {
	url: string
	readonly dataDir: string
	lastIngestAtMs: number | null
	/** Last scoped delete that may have changed the store; checkpoint refresh reads it. */
	lastDeleteAtMs: number | null
}

/** OTLP-ingest request as a `Server`-kind span, mirroring the Rust gateway
 *  (`apps/ingest`): `maple.signal`, item count, request size, HTTP semconv. */
const ingestSpan = (
	inserts: InsertBatcher,
	authority: RetiredDayAuthority,
	readiness: ReadinessRetry,
	status: ServerStatus,
	signal: Signal,
	req: Request,
): Effect.Effect<Response, never, LocalEventingRuntime> =>
	recoverResponse(
		Effect.gen(function* () {
			const { response, accepted, requestBytes } = yield* ingest(
				inserts,
				authority,
				signal,
				req,
				readiness,
			)
			if (accepted > 0 && response.status < 300) status.lastIngestAtMs = yield* Clock.currentTimeMillis
			yield* Effect.annotateCurrentSpan({
				"http.request.body.size": requestBytes,
				"maple.ingest.item_count": accepted,
				"http.response.status_code": response.status,
			})
			return yield* recordServerResponse(response)
		}).pipe(
			Effect.withSpan(`POST /v1/${signal}`, {
				kind: "server",
				attributes: {
					"maple.signal": signal,
					"http.request.method": "POST",
					"http.route": `/v1/${signal}`,
				},
			}),
		),
	)

/** One name for both profiles paths: a span name is a fixed string, the path is `http.route`. */
const PROFILES_INGEST_SPAN_NAME = "POST /v1development/profiles"

const profilesIngestSpan = (
	inserts: Pick<InsertBatcher, "insert">,
	status: Pick<ServerStatus, "lastIngestAtMs">,
	route: string,
	req: Request,
): Effect.Effect<Response> =>
	recoverResponse(
		Effect.gen(function* () {
			const { response, accepted, requestBytes } = yield* ingestProfiles(inserts, req)
			if (accepted > 0 && response.status < 300) status.lastIngestAtMs = yield* Clock.currentTimeMillis
			yield* Effect.annotateCurrentSpan({
				"http.request.body.size": requestBytes,
				"maple.ingest.item_count": accepted,
				"http.response.status_code": response.status,
			})
			return yield* recordServerResponse(response)
		}).pipe(
			Effect.withSpan(PROFILES_INGEST_SPAN_NAME, {
				kind: "server",
				attributes: {
					"maple.signal": "profiles",
					"http.request.method": "POST",
					"http.route": route,
				},
			}),
		),
	)

const SESSION_ROUTE_PATHS = {
	meta: SESSION_REPLAYS_META_PATH,
	blob: SESSION_REPLAYS_BLOB_PATH,
	events: SESSION_EVENTS_PATH,
} as const satisfies Record<SessionRoute, string>

/** One fixed `{method} {http.route}` span name per route. */
const SESSION_SPAN_NAMES = {
	meta: "POST /v1/sessionReplays/meta",
	blob: "POST /v1/sessionReplays/blob",
	events: "POST /v1/sessionEvents",
} as const satisfies Record<SessionRoute, string>

/** Browser session ingest as a `Server`-kind span, named and attributed like the Rust gateway's. */
const sessionIngestSpan = (
	inserts: Pick<InsertBatcher, "insert">,
	status: Pick<ServerStatus, "lastIngestAtMs">,
	route: SessionRoute,
	req: Request,
): Effect.Effect<Response> =>
	recoverResponse(
		Effect.gen(function* () {
			const body = yield* Effect.result(readBoundedBytes(req, sessionBodyLimit(route)))
			const { response, accepted, dropped } = Result.isFailure(body)
				? { response: bodyFailureResponse(body.failure), accepted: 0, dropped: 0 }
				: yield* ingestSession(route, inserts, req.headers, body.success)
			if (accepted > 0 && response.status < 300) status.lastIngestAtMs = yield* Clock.currentTimeMillis
			yield* Effect.annotateCurrentSpan({
				...(Result.isSuccess(body) ? { "http.request.body.size": body.success.length } : undefined),
				"maple.ingest.item_count": accepted,
				"maple.ingest.dropped_items": dropped,
				"http.response.status_code": response.status,
			})
			return yield* recordServerResponse(response)
		}).pipe(
			Effect.withSpan(SESSION_SPAN_NAMES[route], {
				kind: "server",
				attributes: {
					"maple.signal": route === "events" ? "session_events" : "session_replays",
					"http.request.method": "POST",
					"http.route": SESSION_ROUTE_PATHS[route],
				},
			}),
		),
	)

/** `/local/query` request as a `Server`-kind span. The SQL text is not
 *  recorded: it carries user filter values and leaves the machine. */
const querySpan = (
	db: Chdb,
	authority: RetiredDayAuthority,
	maintenanceToken: string,
	req: Request,
): Effect.Effect<Response> =>
	recoverResponse(
		Effect.gen(function* () {
			const { response, rowCount, durationMs, sqlLength } = yield* handleQuery(
				db,
				authority,
				maintenanceToken,
				req,
			)
			yield* Effect.annotateCurrentSpan({
				"db.system.name": "clickhouse",
				"db.duration_ms": durationMs,
				"result.rowCount": rowCount,
				"http.response.status_code": response.status,
				...Option.match(Option.fromUndefinedOr(sqlLength), {
					onNone: () => undefined,
					onSome: (sqlLength) => ({ "db.query.length": sqlLength }),
				}),
			})
			return yield* recordServerResponse(response)
		}).pipe(
			Effect.withSpan("POST /local/query", {
				kind: "server",
				attributes: { "http.request.method": "POST", "http.route": "/local/query" },
			}),
		),
	)

/** Admission closes before retirement and reopens only after all previously
 * accepted ingest/query work has drained and the durable transition finishes.
 * `shutdown` closes it for good, interrupts admitted and exclusive work that runs
 * on a fiber, and resolves once all of it has stopped, so the engine is never
 * closed under a running request. */
export class RequestQuiescenceGate {
	#active = 0
	#maintenance = false
	/** An exclusive operation's work has begun and not yet ended. */
	#maintenanceWorking = false
	/** An exclusive operation was cut off after its work began: the store may be half-changed. */
	#maintenanceInterrupted = false
	#shuttingDown = false
	#exclusiveSettled: Promise<void> = Promise.resolve()
	#drained: Array<() => void> = []
	readonly #fibers = new Set<Fiber.Fiber<unknown, unknown>>()
	/** The one operation running beside admitted requests. */
	#alongside: Fiber.Fiber<unknown, unknown> | undefined

	/** Admit work; with its `fiber`, shutdown interrupts it instead of waiting for it. */
	enter(fiber?: Fiber.Fiber<unknown, unknown>): (() => void) | null {
		if (this.#maintenance || this.#shuttingDown) return null
		this.#active = Num.increment(this.#active)
		if (fiber !== undefined) this.#fibers.add(fiber)
		let released = false
		return () => {
			if (released) return
			released = true
			if (fiber !== undefined) this.#fibers.delete(fiber)
			this.#active = Num.decrement(this.#active)
			if (this.#active === 0) {
				for (const resolve of this.#drained.splice(0)) resolve()
			}
		}
	}

	/** `exclusiveEffect` for Promise work. A started promise cannot be stopped, so shutdown waits for it. */
	exclusive<A>(work: () => Promise<A>): Promise<A> {
		return Effect.runPromise(this.exclusiveEffect(Effect.promise(work), "wait"))
	}

	/** Run `work` beside admitted requests, one at a time; it may close the gate for a part of itself.
	 *  Shutdown interrupts it and waits until it has stopped. */
	alongside<A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E | MaintenanceInProgressError, R> {
		return Effect.acquireUseRelease(
			Effect.withFiber((fiber) => {
				if (this.#alongside !== undefined || this.#shuttingDown)
					return Effect.fail(MaintenanceInProgressError.create())
				this.#alongside = fiber
				return Effect.void
			}),
			() => work,
			() =>
				Effect.sync(() => {
					this.#alongside = undefined
				}),
		)
	}

	/** Whether closing the engine now leaves the store consistent: no maintenance is or was cut off
	 *  mid-way. A checkpoint copy does not count, since it only reads the live store. */
	leavesStoreClean(): boolean {
		return !this.#maintenanceWorking && !this.#maintenanceInterrupted
	}

	/** Close admission for good, interrupt fiber-run work, and wait for everything admitted to stop. */
	async shutdown(): Promise<{ readonly maintenanceInterrupted: boolean }> {
		this.#shuttingDown = true
		await Effect.runPromise(
			Fiber.interruptAll([
				...this.#fibers,
				...(this.#alongside === undefined ? [] : [this.#alongside]),
			]),
		)
		await Promise.all([this.#drain(), this.#exclusiveSettled])
		return { maintenanceInterrupted: this.#maintenanceInterrupted }
	}

	#drain(): Promise<void> {
		if (this.#active === 0) return Promise.resolve()
		// @effect-diagnostics-next-line newPromise:off -- Promise-based drain for Bun's server shutdown
		return new Promise<void>((resolve) => this.#drained.push(resolve))
	}

	/** Run `work` alone; closing is uninterruptible and reopening always runs. With
	 *  `"wait"`, shutdown waits for it rather than interrupting it. */
	exclusiveEffect<A, E, R>(
		work: Effect.Effect<A, E, R>,
		onShutdown: "interrupt" | "wait" = "interrupt",
	): Effect.Effect<A, E | MaintenanceInProgressError, R> {
		return Effect.acquireUseRelease(
			Effect.withFiber((fiber) => {
				if (this.#maintenance || this.#shuttingDown)
					return Effect.fail(MaintenanceInProgressError.create())
				this.#maintenance = true
				if (onShutdown === "interrupt") this.#fibers.add(fiber)
				const settled = Promise.withResolvers<void>()
				this.#exclusiveSettled = settled.promise
				return Effect.succeed({ fiber, settle: settled.resolve })
			}),
			() =>
				Effect.promise(() => this.#drain()).pipe(
					// Work still waiting when shutdown begins never starts, waited-for or not.
					Effect.andThen(
						Effect.suspend(() => {
							if (this.#shuttingDown) return Effect.fail(MaintenanceInProgressError.create())
							this.#maintenanceWorking = true
							return Effect.void
						}),
					),
					Effect.andThen(work),
				),
			({ fiber, settle }, exit) =>
				Effect.sync(() => {
					if (this.#maintenanceWorking && Exit.hasInterrupts(exit))
						this.#maintenanceInterrupted = true
					this.#maintenanceWorking = false
					this.#maintenance = false
					this.#fibers.delete(fiber)
					settle()
				}),
		)
	}
}

class MaintenanceInProgressError extends Schema.TaggedError<MaintenanceInProgressError>()(
	"@maple/cli/MaintenanceInProgress",
	{ message: Schema.String },
) {
	static create() {
		return new MaintenanceInProgressError({ message: "another server maintenance operation is active" })
	}
}

class RequestBodyTooLargeError extends Schema.TaggedError<RequestBodyTooLargeError>()(
	"@maple/cli/RequestBodyTooLarge",
	{ message: Schema.String, maximumBytes: Schema.Number },
) {
	static create(maximumBytes: number) {
		return new RequestBodyTooLargeError({
			message: `request body exceeds ${maximumBytes} bytes`,
			maximumBytes,
		})
	}
}

class InvalidJsonBody extends Schema.TaggedError<InvalidJsonBody>()("@maple/cli/InvalidJsonBody", {
	message: Schema.String,
}) {}

type BodyFailure = RequestBodyTooLargeError | InvalidJsonBody

const readBoundedBytes = (req: Request, maximumBytes: number): Effect.Effect<Uint8Array, BodyFailure> =>
	Effect.gen(function* () {
		const contentLength = req.headers.get("content-length")
		if (contentLength !== null && /^[0-9]+$/.test(contentLength)) {
			const declared = Number(contentLength)
			if (!Number.isSafeInteger(declared) || declared > maximumBytes)
				return yield* RequestBodyTooLargeError.create(maximumBytes)
		}
		if (req.body === null) return new Uint8Array(0)
		const body = req.body
		return yield* Effect.acquireUseRelease(
			Effect.sync(() => body.getReader()),
			(reader) => {
				const chunks: Uint8Array[] = []
				const pump = (total: number): Effect.Effect<Uint8Array, BodyFailure> =>
					Effect.tryPromise({
						try: () => reader.read(),
						catch: (error) =>
							new InvalidJsonBody({ message: `read request body: ${describeThrown(error)}` }),
					}).pipe(
						Effect.flatMap((next): Effect.Effect<Uint8Array, BodyFailure> => {
							if (next.done) return Effect.succeed(Buffer.concat(chunks, total))
							// The host types body chunks as `any`; anything but bytes is not a body we read.
							const value: unknown = next.value
							if (!(value instanceof Uint8Array))
								return Effect.fail(
									new InvalidJsonBody({ message: "read request body: chunk is not bytes" }),
								)
							const nextTotal = Num.sum(total, value.byteLength)
							if (nextTotal > maximumBytes)
								return Effect.tryPromise({
									try: () => reader.cancel(),
									catch: () =>
										new InvalidJsonBody({ message: "cancel request body failed" }),
								}).pipe(
									Effect.ignore,
									Effect.andThen(
										Effect.fail(RequestBodyTooLargeError.create(maximumBytes)),
									),
								)
							chunks.push(value)
							return pump(nextTotal)
						}),
					)
				return pump(0)
			},
			(reader) => Effect.sync(() => reader.releaseLock()),
		)
	})

const decodeJsonText = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))

const bodyFailureResponse = (failure: BodyFailure): Response =>
	Schema.is(RequestBodyTooLargeError)(failure) ? text(failure.message, 413) : text("invalid JSON body", 400)

const readBoundedJson = (req: Request, maximumBytes: number): Effect.Effect<unknown, BodyFailure> =>
	readBoundedBytes(req, maximumBytes).pipe(
		Effect.flatMap((bytes) =>
			Effect.fromResult(
				Result.mapError(
					decodeJsonText(new TextDecoder().decode(bytes)),
					() => new InvalidJsonBody({ message: "invalid JSON body" }),
				),
			),
		),
	)

/** The 409 and 413 a maintenance request reports on purpose; any other body failure is a 400. */
const recoverBodyFailure = <R>(
	self: Effect.Effect<Response, BodyFailure, R>,
): Effect.Effect<Response, never, R> =>
	self.pipe(
		Effect.catchTags({
			"@maple/cli/RequestBodyTooLarge": (error) => Effect.succeed(text(error.message, 413)),
			"@maple/cli/InvalidJsonBody": () => Effect.succeed(text("invalid JSON body", 400)),
		}),
	)

/** Run `work` inside the gate. Only a request that commits nothing is interrupted on
 *  shutdown: an ingest whose rows commit must still answer, or exporters resend them. */
const admitted = <R>(
	gate: RequestQuiescenceGate,
	work: Effect.Effect<Response, never, R>,
	onShutdown: "interrupt" | "wait",
): Effect.Effect<Response, never, R> =>
	Effect.acquireUseRelease(
		Effect.withFiber((fiber) =>
			Effect.succeed(gate.enter(onShutdown === "interrupt" ? fiber : undefined)),
		),
		(leave) => (leave ? work : Effect.succeed(text("server maintenance in progress", 503))),
		(leave) => Effect.sync(() => leave?.()),
	)

/** Background retries for outbox readiness after the rows are committed. A retry
 *  cut short by shutdown is reported through `onGiveUp`, like one out of attempts. */
class ReadinessRecovery implements ReadinessRetry {
	static readonly DELAYS_MS = [100, 500, 2_000, 5_000, 15_000]
	/** Pending retries, with the number of events each carries. */
	readonly #timers = new Map<ReturnType<typeof setTimeout>, number>()
	#stopped = false

	readonly #markReady: (eventIds: readonly string[]) => void
	readonly #gate: RequestQuiescenceGate
	readonly #onGiveUp: (eventCount: number) => void

	constructor(
		markReady: (eventIds: readonly string[]) => void,
		gate: RequestQuiescenceGate,
		onGiveUp: (eventCount: number) => void,
	) {
		this.#markReady = markReady
		this.#gate = gate
		this.#onGiveUp = onGiveUp
	}

	retry(eventIds: readonly string[], attempt = 0): void {
		if (this.#stopped) return this.#onGiveUp(eventIds.length)
		const delay = ReadinessRecovery.DELAYS_MS[attempt]
		if (delay === undefined) return this.#onGiveUp(eventIds.length)
		// @effect-diagnostics-next-line globalTimers:off -- timers of the Promise-based recovery loop
		const timer = setTimeout(() => {
			this.#timers.delete(timer)
			const leave = this.#gate.enter()
			// Maintenance holds admission; wait for it without spending an attempt.
			if (leave === null) return this.retry(eventIds, attempt)
			const marked = Result.try(() => this.#markReady(eventIds))
			leave()
			if (Result.isFailure(marked)) this.retry(eventIds, Num.increment(attempt))
		}, delay)
		this.#timers.set(timer, eventIds.length)
	}

	stop(): void {
		this.#stopped = true
		for (const [timer, eventCount] of this.#timers) {
			clearTimeout(timer)
			this.#onGiveUp(eventCount)
		}
		this.#timers.clear()
	}
}

const handleRetirement = (
	db: Chdb,
	authority: RetiredDayAuthority,
	gate: RequestQuiescenceGate,
	token: string,
	req: Request,
): Effect.Effect<Response> => {
	const unauthorized = requireMaintenance(token, req)
	if (unauthorized) return Effect.succeed(unauthorized)
	return Effect.gen(function* () {
		const body = yield* readBoundedJson(req, MAX_RETIREMENT_BODY_BYTES)
		const decoded = Schema.decodeUnknownResult(
			Schema.Struct({
				archiveDir: Schema.NonEmptyString,
				rangeDate: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
				sealingLagHours: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
			}),
			{ onExcessProperty: "error" },
		)(body)
		if (Result.isFailure(decoded)) return text("invalid retirement fields", 400)
		const record = decoded.success
		return yield* gate
			.exclusiveEffect(
				retireLiveDayInServer({
					db,
					authority,
					archiveDir: record.archiveDir,
					rangeDate: record.rangeDate,
					sealingLagHours: record.sealingLagHours,
				}),
				"wait",
			)
			.pipe(
				Effect.map(json),
				Effect.catch((error) => Effect.succeed(text(`retirement failed: ${error.message}`, 409))),
			)
	}).pipe(recoverBodyFailure)
}

class EventingStartupError extends Schema.TaggedError<EventingStartupError>()(
	"@maple/cli/eventing/StartupFailed",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

const CHECKPOINT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_CHECKPOINT_BODY_BYTES = Num.multiply(4, 1024)
const MAX_PROJECTION_BODY_BYTES = Num.multiply(512, 1024)
const MAX_CONSUMER_BODY_BYTES = Num.multiply(16, 1024)
const MAX_RETIREMENT_BODY_BYTES = Num.multiply(16, 1024)
const MAX_DELETE_BODY_BYTES = Num.multiply(16, 1024)

const ScopedDeleteBody = Schema.Struct({ ...ScopedDeleteRequest.fields, dryRun: Schema.Boolean })

/** `maple delete`: removes a service's or namespace's rows from raw and derived tables while admission is closed. */
const handleScopedDelete = (
	db: Chdb,
	dataDir: string,
	gate: RequestQuiescenceGate,
	status: ServerStatus,
	token: string,
	req: Request,
): Effect.Effect<Response> => {
	const unauthorized = requireMaintenance(token, req)
	if (unauthorized) return Effect.succeed(unauthorized)
	return Effect.gen(function* () {
		const body = yield* readBoundedJson(req, MAX_DELETE_BODY_BYTES)
		const decoded = Schema.decodeUnknownResult(ScopedDeleteBody, { onExcessProperty: "error" })(body)
		if (Result.isFailure(decoded)) return text("invalid delete fields", 400)
		const { dryRun, ...request } = decoded.success
		if (!hasSubject(request)) return text("a delete needs service or namespace", 400)
		const work = runScopedDelete(db, LOCAL_SCHEMA_MANIFEST, dataDir, request, { dryRun })
		const report = yield* gate.exclusiveEffect(
			dryRun
				? work
				: // Even a failed delete may have changed rows, so the next checkpoint refresh must run.
					work.pipe(
						Effect.ensuring(
							Effect.map(Clock.currentTimeMillis, (nowMs) => {
								status.lastDeleteAtMs = nowMs
							}),
						),
					),
		)
		return json(report)
	}).pipe(
		Effect.catchTags({
			"@maple/cli/MaintenanceInProgress": (error) => Effect.succeed(text(error.message, 409)),
			"@maple/cli/RequestBodyTooLarge": (error) => Effect.succeed(text(error.message, 413)),
			"@maple/cli/InvalidJsonBody": () => Effect.succeed(text("invalid JSON body", 400)),
			"@maple/cli/ScopedDeleteError": (error) =>
				Effect.succeed(text(`scoped delete failed: ${error.message}`, 409)),
		}),
	)
}

/** Typed, authenticated replacement for sending BACKUP through /local/query. */
const handleCheckpointBackup = (
	db: Chdb,
	dataDir: string,
	gate: RequestQuiescenceGate,
	token: string,
	req: Request,
): Effect.Effect<Response, never, LocalEventingControlStore> => {
	const unauthorized = requireMaintenance(token, req)
	if (unauthorized) return Effect.succeed(unauthorized)
	return Effect.gen(function* () {
		const body = yield* readBoundedJson(req, MAX_CHECKPOINT_BODY_BYTES)
		const decoded = Schema.decodeUnknownResult(
			Schema.Struct({
				checkpointId: Schema.String.check(Schema.isPattern(CHECKPOINT_ID)),
			}),
			{ onExcessProperty: "error" },
		)(body)
		if (Result.isFailure(decoded)) return text("invalid checkpoint fields", 400)
		const checkpointId = Str.toLowerCase(decoded.success.checkpointId)
		const controlStore = yield* LocalEventingControlStore
		// The gate has drained every admitted request and stays closed until the engine has listed
		// what it copies, so neither database changes between captures. New requests then run
		// beside the copy itself.
		const capture = gate.exclusiveEffect(
			controlStore.captureSnapshot.pipe(Effect.tap(() => startCheckpointBackup(db, checkpointId))),
			"wait",
		)
		const control = yield* gate.alongside(
			Effect.uninterruptibleMask((restore) =>
				capture.pipe(
					Effect.tap(() =>
						restore(awaitCheckpointBackup(db, checkpointId, () => req.signal.aborted)),
					),
					Effect.onError(() => cancelCheckpointBackup(db, checkpointId)),
					// Short, so shutdown waits for it: cut off, it would leave its temporary file behind.
					Effect.flatMap((bytes) =>
						writeControlSnapshot(eventingControlSnapshotPath(dataDir, checkpointId), bytes),
					),
				),
			),
		)
		return json({ checkpointId, control })
	}).pipe(
		Effect.catchTags({
			"@maple/cli/MaintenanceInProgress": (error) => Effect.succeed(text(error.message, 409)),
			"@maple/cli/RequestBodyTooLarge": (error) => Effect.succeed(text(error.message, 413)),
			"@maple/cli/InvalidJsonBody": () => Effect.succeed(text("invalid JSON body", 400)),
			"@maple/cli/CheckpointBackupFailed": (error) =>
				Effect.succeed(text(`checkpoint backup failed: ${error.message}`, 400)),
			"@maple/cli/eventing/ControlStoreFailed": (error) =>
				Effect.succeed(text(`checkpoint backup failed: ${error.message}`, 400)),
		}),
	)
}

/** A 403 unless `req` carries the maintenance token. */
const requireMaintenance = (token: string, req: Request): Response | null =>
	hasMaintenanceToken(token, req) ? null : text("maintenance authorization required", 403)

const handleProjectionActivation = (
	gate: RequestQuiescenceGate,
	token: string,
	req: Request,
): Effect.Effect<Response, never, LocalEventingRuntime> => {
	const unauthorized = requireMaintenance(token, req)
	if (unauthorized) return Effect.succeed(unauthorized)
	return Effect.gen(function* () {
		const eventing = yield* LocalEventingRuntime
		const body = yield* readBoundedJson(req, MAX_PROJECTION_BODY_BYTES)
		// Recursive schema validation and full registry compilation happen while
		// normal ingest/query admission remains open.
		const activation = yield* eventing.prepareActivation(body).pipe(Effect.result)
		if (Result.isFailure(activation))
			return text(`invalid event projection: ${activation.failure.message}`, 400)
		return yield* gate.exclusiveEffect(eventing.commitActivation(activation.success)).pipe(
			Effect.andThen(eventing.listActive),
			Effect.map((active) => json({ active })),
			Effect.catchTags({
				"@maple/cli/eventing/ProjectionActivationConflict": (error) =>
					Effect.succeed(text(error.message, 409)),
				"@maple/cli/MaintenanceInProgress": (error) => Effect.succeed(text(error.message, 409)),
				"@maple/cli/eventing/ControlStoreFailed": (error) =>
					Effect.succeed(text(`event projection activation failed: ${error.message}`, 500)),
			}),
			Effect.catchDefect((defect) =>
				Effect.succeed(text(`event projection activation failed: ${describeThrown(defect)}`, 500)),
			),
		)
	}).pipe(recoverBodyFailure)
}

const recoverEventConsumerFailure = <R>(
	self: Effect.Effect<Response, EventConsumerFailure, R>,
): Effect.Effect<Response, never, R> =>
	self.pipe(
		Effect.catchTags({
			"@maple/cli/eventing/EventConsumerDeliveryGap": (error) =>
				Effect.succeed(
					json(
						{
							error: error._tag,
							message: error.message,
							consumerId: error.consumerId,
							generation: error.generation,
							droppedEvents: error.droppedEvents,
						},
						409,
					),
				),
			"@maple/cli/eventing/EventConsumerInputInvalid": (error) =>
				Effect.succeed(text(error.message, 400)),
			"@maple/cli/eventing/EventConsumerNotFound": (error) => Effect.succeed(text(error.message, 404)),
			"@maple/cli/eventing/EventConsumerConflict": (error) => Effect.succeed(text(error.message, 409)),
			"@maple/cli/eventing/EventConsumerLeaseConflict": (error) =>
				Effect.succeed(text(error.message, 409)),
			"@maple/cli/eventing/ControlStoreFailed": (error) =>
				Effect.succeed(text(`event consumer operation failed: ${error.message}`, 500)),
		}),
		Effect.catchDefect((defect) =>
			Effect.succeed(text(`event consumer operation failed: ${describeThrown(defect)}`, 500)),
		),
	)

const ConsumerIdSchema = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9._-]{0,63}$/u))

/** Decodes a bounded consumer body, then runs the store call under ordinary admission. */
const consumerRequest = <A, S extends Schema.Top & { readonly DecodingServices: never }>(
	gate: RequestQuiescenceGate,
	req: Request,
	schema: S,
	invalidMessage: string,
	run: (eventing: LocalEventingRuntimeApi, decoded: S["Type"]) => Effect.Effect<A, EventConsumerFailure>,
	status = 200,
): Effect.Effect<Response, never, LocalEventingRuntime> =>
	Effect.gen(function* () {
		const eventing = yield* LocalEventingRuntime
		const body = yield* readBoundedJson(req, MAX_CONSUMER_BODY_BYTES)
		const decoded = Schema.decodeUnknownResult(schema, { onExcessProperty: "error" })(body)
		if (Result.isFailure(decoded)) return text(invalidMessage, 400)
		return yield* admitted(
			gate,
			run(eventing, decoded.success).pipe(
				Effect.map((result) => json(result, status)),
				recoverEventConsumerFailure,
			),
			"wait",
		)
	}).pipe(recoverBodyFailure)

const handleConsumerRegistration = (
	gate: RequestQuiescenceGate,
	maintenanceToken: string,
	req: Request,
): Effect.Effect<Response, never, LocalEventingRuntime> =>
	Effect.suspend(() => {
		const unauthorized = requireMaintenance(maintenanceToken, req)
		if (unauthorized) return Effect.succeed(unauthorized)
		return consumerRequest(
			gate,
			req,
			Schema.Struct({
				consumerId: ConsumerIdSchema,
				startAt: Schema.Literals(["beginning", "latest"]),
			}),
			"invalid event consumer registration fields",
			(eventing, { consumerId, startAt }) => eventing.registerConsumer(consumerId, startAt),
			201,
		)
	})

const handleConsumerDisable = (
	gate: RequestQuiescenceGate,
	maintenanceToken: string,
	req: Request,
): Effect.Effect<Response, never, LocalEventingRuntime> =>
	Effect.suspend(() => {
		const unauthorized = requireMaintenance(maintenanceToken, req)
		if (unauthorized) return Effect.succeed(unauthorized)
		return consumerRequest(
			gate,
			req,
			Schema.Struct({ consumerId: ConsumerIdSchema }),
			"invalid event consumer disable fields",
			(eventing, { consumerId }) => eventing.disableConsumer(consumerId),
		)
	})

const consumerUnauthorized = (consumerToken: string, req: Request): Response | null =>
	eventConsumerTokenMatches(consumerToken, req.headers.get("x-maple-event-consumer-token"))
		? null
		: text("event consumer authorization required", 403)

const handleConsumerClaim = (
	gate: RequestQuiescenceGate,
	consumerToken: string,
	req: Request,
): Effect.Effect<Response, never, LocalEventingRuntime> =>
	Effect.suspend(() => {
		const unauthorized = consumerUnauthorized(consumerToken, req)
		if (unauthorized) return Effect.succeed(unauthorized)
		return consumerRequest(
			gate,
			req,
			Schema.Struct({
				consumerId: ConsumerIdSchema,
				limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
				leaseSeconds: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 300 })),
			}),
			"invalid event consumer claim fields",
			(eventing, { consumerId, limit, leaseSeconds }) =>
				eventing.claimReady(consumerId, limit, leaseSeconds),
		)
	})

const handleConsumerAcknowledgement = (
	gate: RequestQuiescenceGate,
	consumerToken: string,
	req: Request,
): Effect.Effect<Response, never, LocalEventingRuntime> =>
	Effect.suspend(() => {
		const unauthorized = consumerUnauthorized(consumerToken, req)
		if (unauthorized) return Effect.succeed(unauthorized)
		return consumerRequest(
			gate,
			req,
			Schema.Struct({
				consumerId: ConsumerIdSchema,
				leaseToken: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
				throughSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
			}),
			"invalid event consumer acknowledgement fields",
			(eventing, { consumerId, leaseToken, throughSequence }) =>
				eventing.acknowledgeClaim(consumerId, leaseToken, throughSequence),
		)
	})

const handleOutboxAdministration = (
	gate: RequestQuiescenceGate,
	token: string,
	req: Request,
	action: "abandon" | "accept-gap",
): Effect.Effect<Response, never, LocalEventingRuntime> => {
	const unauthorized = requireMaintenance(token, req)
	if (unauthorized) return Effect.succeed(unauthorized)
	return Effect.gen(function* () {
		const eventing = yield* LocalEventingRuntime
		const body = yield* readBoundedJson(req, MAX_PROJECTION_BODY_BYTES)
		if (action === "abandon") {
			const decoded = Schema.decodeUnknownResult(
				Schema.Struct({
					eventIds: Schema.Array(Schema.NonEmptyString.check(Schema.isMaxLength(256))).check(
						Schema.isMinLength(1),
						Schema.isMaxLength(1000),
					),
				}),
				{ onExcessProperty: "error" },
			)(body)
			if (Result.isFailure(decoded)) return text("invalid outbox abandonment fields", 400)
			return yield* gate.exclusiveEffect(eventing.abandonEvents(decoded.success.eventIds)).pipe(
				Effect.map((result) => json(result)),
				Effect.catchTags({
					"@maple/cli/MaintenanceInProgress": (error) => Effect.succeed(text(error.message, 409)),
					"@maple/cli/eventing/OutboxAdministrationInvalid": (error) =>
						Effect.succeed(text(error.message, 400)),
					"@maple/cli/eventing/ControlStoreFailed": (error) =>
						Effect.succeed(text(`event consumer operation failed: ${error.message}`, 500)),
				}),
				Effect.catchDefect((defect) =>
					Effect.succeed(text(`event consumer operation failed: ${describeThrown(defect)}`, 500)),
				),
			)
		}
		const decoded = Schema.decodeUnknownResult(
			Schema.Struct({
				consumerId: ConsumerIdSchema,
				generation: Schema.Int.check(Schema.isGreaterThan(0)),
			}),
			{ onExcessProperty: "error" },
		)(body)
		if (Result.isFailure(decoded)) return text("invalid delivery gap acknowledgement fields", 400)
		const { consumerId, generation } = decoded.success
		return yield* admitted(
			gate,
			eventing.acceptDeliveryGap(consumerId, generation).pipe(
				Effect.map((gap) => json(gap)),
				recoverEventConsumerFailure,
			),
			"wait",
		)
	}).pipe(recoverBodyFailure)
}

const decodeOutboxQuery = Schema.decodeUnknownResult(
	Schema.Struct({
		state: Schema.optionalKey(Schema.Literals(["ready", "staged"])),
		limit: Schema.optionalKey(
			Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 1000 })),
		),
		after: Schema.optionalKey(
			Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
		),
	}),
	{ onExcessProperty: "error" },
)

/** A read the store could not serve is a 500 naming the read. */
const readFailed =
	(label: string) =>
	<R>(self: Effect.Effect<Response, EventingControlStoreError, R>): Effect.Effect<Response, never, R> =>
		self.pipe(
			Effect.catchTag("@maple/cli/eventing/ControlStoreFailed", (error) =>
				Effect.succeed(text(`${label} failed: ${error.message}`, 500)),
			),
			Effect.catchDefect((defect) =>
				Effect.succeed(text(`${label} failed: ${describeThrown(defect)}`, 500)),
			),
		)

const handleEventingRead = (
	token: string,
	req: Request,
	url: URL,
): Effect.Effect<Response, never, LocalEventingRuntime> => {
	const unauthorized = requireMaintenance(token, req)
	if (unauthorized) return Effect.succeed(unauthorized)
	return Effect.gen(function* () {
		const eventing = yield* LocalEventingRuntime
		if (url.pathname === "/local/eventing/health")
			return yield* eventing.health.pipe(Effect.map(json), readFailed("eventing health read"))
		if (url.pathname === "/local/eventing/projections")
			return yield* eventing.listActive.pipe(Effect.map(json), readFailed("projection read"))
		if (url.pathname === "/local/eventing/consumers")
			return yield* eventing.listConsumers.pipe(Effect.map(json), readFailed("consumer read"))
		if (url.pathname === "/local/eventing/outbox") {
			const query = decodeOutboxQuery(Rec.fromEntries(url.searchParams))
			if (Result.isFailure(query)) return text(`invalid outbox query: ${query.failure.message}`, 400)
			const { state = "ready", limit = 100, after = 0 } = query.success
			return yield* (
				state === "ready" ? eventing.listReady(limit, after) : eventing.listStaged(limit, after)
			).pipe(Effect.map(json), readFailed("outbox read"))
		}
		return text("not found", 404)
	})
}

const MAX_LOGIN_BODY_BYTES = Num.multiply(4, 1024)

const authRejections = Metric.counter("maple.local.auth_rejections_total", {
	description:
		"Requests refused: a missing or wrong ingest key or access token, a throttled guess, or a disallowed origin or Host",
	incremental: true,
})

/** `GET /login`: the sign-in page, or home for a browser already signed in. */
const signInPage = (auth: RemoteAuth, req: Request, url: URL): Response => {
	if (auth.accessToken === undefined || hasValidSession(auth, req, DateTime.nowUnsafe().epochMilliseconds))
		return new Response(null, { status: 303, headers: { location: "/" } })
	return loginPage({ next: safeNextPath(url.searchParams.get("next")) })
}

/** `POST /local/auth/login`: exchange the access token for a session cookie. */
const loginSpan = (
	auth: RemoteAuth,
	attempts: CredentialAttempts,
	req: Request,
	url: URL,
): Effect.Effect<Response> =>
	Effect.gen(function* () {
		const accessToken = auth.accessToken
		if (accessToken === undefined) return text("not found", 404)
		const body = yield* Effect.result(readBoundedBytes(req, MAX_LOGIN_BODY_BYTES))
		if (Result.isFailure(body)) return bodyFailureResponse(body.failure)
		const form = new URLSearchParams(new TextDecoder().decode(body.success))
		const next = safeNextPath(form.get("next"))
		const nowMs = yield* Clock.currentTimeMillis
		// Check, compare and record in one synchronous step, so parallel attempts cannot pass together.
		const attempt = yield* Effect.sync(() => {
			const retryAfterMs = attempts.throttle.retryAfterMs(attempts.client, nowMs)
			if (retryAfterMs > 0) return { outcome: "throttled" as const, retryAfterMs }
			if (secretMatches(accessToken, form.get("token"))) return { outcome: "ok" as const }
			attempts.throttle.recordFailure(attempts.client, nowMs)
			return { outcome: "invalid" as const }
		})
		yield* Effect.annotateCurrentSpan({ "maple.auth.outcome": attempt.outcome })
		if (attempt.outcome === "throttled") {
			const response = loginPage({
				error: "Too many failed attempts. Try again in a minute.",
				next,
				status: 429,
			})
			response.headers.set("retry-after", retryAfterSeconds(attempt.retryAfterMs))
			return response
		}
		if (attempt.outcome === "invalid")
			return loginPage({ error: "That access token is not valid.", next, status: 401 })
		return new Response(null, {
			status: 303,
			headers: {
				location: next,
				"set-cookie": sessionCookie(req, url, issueSession(accessToken, nowMs)),
			},
		})
	}).pipe(
		Effect.withSpan("POST /local/auth/login", {
			kind: "server",
			attributes: { "http.request.method": "POST", "http.route": LOGIN_ACTION_PATH },
		}),
	)

interface ServerContext {
	readonly db: Chdb
	readonly inserts: InsertBatcher
	readonly options: ServerOptions
	readonly policy: BrowserOriginPolicy
	readonly runSpan: SpanRunner
	readonly authority: RetiredDayAuthority
	readonly gate: RequestQuiescenceGate
	readonly maintenanceToken: string
	readonly consumerToken: string
	readonly readiness: ReadinessRetry
	readonly status: ServerStatus
	readonly auth: RemoteAuth
	readonly loginThrottle: LoginThrottle
	/** Counts a refusal (401, 429, origin or Host 403) without a span: they come in floods. */
	readonly countRejection: (route: "ingest" | "read") => void
}

/** `GET /local/status`: identity and liveness for the CLI probe and the UI. */
const statusResponse = (status: ServerStatus): Response =>
	json({
		service: "maple-local",
		pid: process.pid,
		version: MAPLE_VERSION,
		url: status.url,
		dataDir: status.dataDir,
		lastIngestAtMs: status.lastIngestAtMs,
		lastDeleteAtMs: status.lastDeleteAtMs,
	})

/** The part of Bun's `Server` the handler uses. */
interface RequestServer {
	/** The connection's peer address. */
	readonly requestIP: (req: Request) => { readonly address: string } | null
	/** Seconds a connection may stay silent, 0 for no limit. */
	readonly timeout: (req: Request, seconds: number) => void
}

/** The `Bun.serve` fetch handler, closed over the chDB connection. Each ingest
 *  and query request is run through `runSpan` so it leaves a trace; `/health`,
 *  `/local/status` and `OPTIONS` are skipped (no health-check noise). */
const makeFetch =
	(context: ServerContext) =>
	async (req: Request, server: RequestServer): Promise<Response> => {
		const { db, options, runSpan, authority, gate, maintenanceToken, consumerToken } = context
		const url = new URL(req.url)
		const origin = req.headers.get("origin")
		const route = isIngestPath(url.pathname) ? "ingest" : "read"
		if (!isBrowserOriginAllowed(url, origin, context.policy)) {
			context.countRejection(route)
			return origin === null
				? text("request host not allowed; use the advertised host (--advertise-host)", 403)
				: text("browser origin not allowed", 403)
		}
		const attempts: CredentialAttempts = {
			throttle: context.loginThrottle,
			client: throttleClientKey(server.requestIP(req)?.address ?? "unknown"),
		}
		const corsHeaders = corsHeadersForAllowedOrigin(origin)
		const respond = (response: Response): Response => withCors(response, corsHeaders)
		if (req.method === "OPTIONS")
			return new Response(null, {
				status: 204,
				...Option.match(Option.fromUndefinedOr(corsHeaders), {
					onNone: () => undefined,
					onSome: (corsHeaders) => ({ headers: corsHeaders }),
				}),
			})
		const denied = accessDenied(
			context.auth,
			{ maintenanceToken, consumerToken },
			req,
			url,
			DateTime.nowUnsafe().epochMilliseconds,
			attempts,
		)
		if (denied !== null) {
			if (denied.status === 401 || denied.status === 429) context.countRejection(route)
			return respond(denied)
		}
		if (url.pathname === "/health") return respond(text("OK"))
		if (url.pathname === LOGIN_PATH && req.method === "GET")
			return respond(signInPage(context.auth, req, url))
		if (url.pathname === LOGIN_ACTION_PATH)
			return respond(
				req.method === "POST"
					? await runSpan(loginSpan(context.auth, attempts, req, url)).then((response) => {
							if (response.status === 401 || response.status === 429)
								context.countRejection("read")
							return response
						})
					: // A reload of a failed sign-in lands here; show the form again.
						new Response(null, { status: 303, headers: { location: LOGIN_PATH } }),
			)
		if (req.method === "GET" && url.pathname === "/local/status")
			return respond(statusResponse(context.status))
		if (req.method === "POST") {
			const signal: Signal | undefined =
				url.pathname === "/v1/traces"
					? "traces"
					: url.pathname === "/v1/logs"
						? "logs"
						: url.pathname === "/v1/metrics"
							? "metrics"
							: undefined
			if (signal !== undefined)
				return respond(
					await runSpan(
						admitted(
							gate,
							ingestSpan(
								context.inserts,
								authority,
								context.readiness,
								context.status,
								signal,
								req,
							),
							"wait",
						),
					),
				)
			if (PROFILES_PATHS.has(url.pathname))
				return respond(
					await runSpan(
						admitted(
							gate,
							profilesIngestSpan(context.inserts, context.status, url.pathname, req),
							"wait",
						),
					),
				)
			const sessionRoute = sessionRouteFor(url.pathname)
			if (sessionRoute !== undefined)
				return respond(
					await runSpan(
						admitted(
							gate,
							sessionIngestSpan(context.inserts, context.status, sessionRoute, req),
							"wait",
						),
					),
				)
			if (url.pathname === "/local/query")
				return respond(
					await runSpan(
						admitted(gate, querySpan(db, authority, maintenanceToken, req), "interrupt"),
					),
				)
			if (url.pathname === "/local/eventing/outbox/abandon")
				return respond(
					await runSpan(handleOutboxAdministration(gate, maintenanceToken, req, "abandon")),
				)
			if (url.pathname === "/local/eventing/consumers/accept-gap")
				return respond(
					await runSpan(handleOutboxAdministration(gate, maintenanceToken, req, "accept-gap")),
				)
			if (url.pathname === "/local/checkpoint/backup") {
				// Nothing is sent until the copy ends, and Bun closes a silent connection after 10s.
				if (hasMaintenanceToken(maintenanceToken, req)) server.timeout(req, 0)
				return respond(
					await runSpan(handleCheckpointBackup(db, options.dataDir, gate, maintenanceToken, req)),
				)
			}
			if (url.pathname === "/local/eventing/projections")
				return respond(await runSpan(handleProjectionActivation(gate, maintenanceToken, req)))
			if (url.pathname === "/local/eventing/consumers")
				return respond(await runSpan(handleConsumerRegistration(gate, maintenanceToken, req)))
			if (url.pathname === "/local/eventing/consumers/disable")
				return respond(await runSpan(handleConsumerDisable(gate, maintenanceToken, req)))
			if (url.pathname === "/local/eventing/claims")
				return respond(await runSpan(handleConsumerClaim(gate, consumerToken, req)))
			if (url.pathname === "/local/eventing/acks")
				return respond(await runSpan(handleConsumerAcknowledgement(gate, consumerToken, req)))
			if (url.pathname === "/local/maintenance/delete")
				return respond(
					await runSpan(
						handleScopedDelete(db, options.dataDir, gate, context.status, maintenanceToken, req),
					),
				)
			if (url.pathname === "/local/retention/retire") {
				// Silent while it verifies every shard, like the checkpoint above.
				if (hasMaintenanceToken(maintenanceToken, req)) server.timeout(req, 0)
				return respond(await runSpan(handleRetirement(db, authority, gate, maintenanceToken, req)))
			}
		}
		if (req.method === "GET" && Str.startsWith("/local/eventing/")(url.pathname))
			return respond(await runSpan(handleEventingRead(maintenanceToken, req, url)))
		if (req.method === "GET" && options.assets) return respond(serveAsset(options.assets, url.pathname))
		return respond(text("not found", 404))
	}

/** How long shutdown waits for interrupted requests and maintenance to stop
 *  before the engine closes anyway; `maple stop` gives the process 15s. */
const SHUTDOWN_DRAIN_MS = 10_000

/** Start the server as a scoped resource. Opens chDB (bootstrapping the schema)
 *  before binding, so a failure surfaces before we accept traffic, and ties both
 *  the chDB connection and the listening socket to the current `Scope`. When the
 *  scope closes, admission closes and in-flight work drains before the socket
 *  and then chDB close (reverse acquisition order). Resolves with the bound
 *  port once listening. */
export const startServer = (
	options: ServerOptions,
): Effect.Effect<
	{ readonly port: number },
	ChdbError | EventingStartupError | ServerBindError | LocalServerConfigError,
	Scope.Scope
> =>
	Effect.gen(function* () {
		const extraOrigins = yield* Config.String(ALLOWED_ORIGINS_ENV).pipe(
			Config.option,
			Effect.map(Option.getOrUndefined),
			Effect.orElseSucceed(() => undefined),
		)
		const policy = yield* Effect.fromResult(
			makeBrowserOriginPolicy({
				browserHosts: options.browserHosts,
				hostedOrigin: options.corsOrigin,
				extraOrigins,
				anySameOriginHost: options.auth?.accessToken !== undefined,
			}),
		)
		const existingRetention = yield* Effect.try({
			try: () => readRawTelemetryRetentionDays(options.dataDir),
			catch: (error) =>
				new ChdbError({
					message: `failed to load persistent raw telemetry retention: ${describeThrown(error)}`,
				}),
		})
		const requestedRetention = options.minimumRawTelemetryRetentionDays
		if (requestedRetention !== undefined)
			yield* Effect.try({
				try: () => rawTelemetryTtlStatements(requestedRetention),
				catch: (error) =>
					new ChdbError({
						message: `failed to load persistent raw telemetry retention: ${describeThrown(error)}`,
					}),
			})
		if (
			existingRetention !== undefined &&
			requestedRetention !== undefined &&
			requestedRetention < existingRetention
		)
			return yield* new ChdbError({
				message: `failed to load persistent raw telemetry retention: refusing to shorten persistent raw telemetry retention from ${existingRetention} to ${requestedRetention} days`,
			})
		const retention = {
			requested: requestedRetention,
			effective: requestedRetention ?? existingRetention,
		}
		const schemaIdentity = {
			version: CURRENT_LOCAL_SCHEMA.version,
			digest: CURRENT_LOCAL_SCHEMA.digest,
			fingerprint: SCHEMA_FINGERPRINT,
		}
		const recordStoreIdentity = ensureStoreMarkerDurable(
			options.dataDir,
			schemaIdentity,
			MAPLE_VERSION,
		).pipe(
			Effect.mapError(
				(error) =>
					new ChdbError({
						message: `could not durably record local-store identity: ${error.message}`,
					}),
			),
		)
		// A fresh store is about to be bootstrapped with the current schema, so its
		// identity is known now. Recording it before the engine creates any files
		// means a startup failure below leaves a store the next start recognises,
		// instead of one that looks like an unversioned legacy store.
		if (!storeHasData(options.dataDir)) yield* recordStoreIdentity
		const gate = new RequestQuiescenceGate()
		// A maintenance operation cut off mid-way leaves the store marked open, so
		// the next start treats it as an unclean shutdown.
		const db = yield* acquireChdb(
			{
				dataDir: options.dataDir,
				schemaSql: LOCAL_SCHEMA_SQL,
				...Option.match(Option.fromUndefinedOr(options.configFile), {
					onNone: () => undefined,
					onSome: (configFile) => ({ configFile }),
				}),
				...Option.match(Option.fromUndefinedOr(retention.effective), {
					onNone: () => undefined,
					onSome: (effective) => ({ rawTelemetryRetentionDays: effective }),
				}),
			},
			() => gate.leavesStoreClean(),
		)
		// Request spans, eventing metrics, and the eventing services share one runtime;
		// disposing it closes the control store (WAL checkpoint) and flushes telemetry.
		const eventingLayer = Layer.mergeAll(
			LocalEventingRuntime.layer,
			LocalEventingControlStore.layer,
		).pipe(
			Layer.provide(Layer.succeed(LocalEventingControlConfig, { dataDir: options.dataDir })),
			Layer.provide(
				Layer.succeed(LocalEventingProjectors, options.projectors ?? new ProjectorRegistry()),
			),
		)
		const runtime = yield* Effect.acquireRelease(
			Effect.sync(() =>
				ManagedRuntime.make(Layer.mergeAll(options.telemetryLayer ?? Layer.empty, eventingLayer)),
			),
			(rt) => Effect.promise(() => rt.dispose()),
		)
		const services = yield* runtime.contextEffect.pipe(
			Effect.mapError(
				(error) =>
					new EventingStartupError({
						cause: error,
						message:
							error._tag === "@maple/cli/eventing/ControlStoreFailed"
								? `failed to open local eventing control store: ${error.message}`
								: `failed to compile local event projections: ${error.message}`,
					}),
			),
		)
		// `CREATE ... IF NOT EXISTS` does not repair a table whose physical
		// definition was altered out of band. Inspect the opened store before the
		// listener is bound; a mismatch fails startup rather than allowing new
		// query code to run against a partially old layout.
		yield* Effect.try({
			try: () => assertCurrentPhysicalSchema(db, retention.effective),
			catch: (error) =>
				new ChdbError({
					message: `local physical-schema verification failed: ${describeThrown(error)}`,
				}),
		})
		yield* recordStoreIdentity
		// The ALTER statements have now been accepted by the running database.
		// Only after that validation succeeds does a requested value become the
		// durable configuration used by subsequent launches.
		if (retention.requested !== undefined) {
			const requested = retention.requested
			yield* configureRawTelemetryRetentionDays(options.dataDir, requested).pipe(
				Effect.mapError(
					(error) =>
						new ChdbError({
							message: `failed to persist raw telemetry retention: ${error.message}`,
						}),
				),
			)
		}
		const authority = yield* Effect.try({
			try: () => new RetiredDayAuthority(options.dataDir),
			catch: (error) =>
				new ChdbError({
					message: `failed to enforce retired-day authority: ${describeThrown(error)}`,
				}),
		}).pipe(
			// Checkpoint restore may have resurrected retired rows. Replay before
			// the listener is bound, so no restored representation is observable.
			Effect.tap((loaded) =>
				loaded.replay(db).pipe(
					Effect.mapError(
						(error) =>
							new ChdbError({
								message: `failed to enforce retired-day authority: ${error.message}`,
							}),
					),
				),
			),
		)
		// A delete that failed or crashed midway is journaled; finish it before
		// serving. A failure keeps the journal for the next `maple delete` to resume.
		yield* resumePendingDelete(db, LOCAL_SCHEMA_MANIFEST, options.dataDir).pipe(
			Effect.catchTag("@maple/cli/ScopedDeleteError", (error) =>
				Effect.logWarning(`interrupted scoped delete is still pending: ${error.message}`),
			),
		)
		const maintenanceToken = yield* ensureMaintenanceToken(options.dataDir).pipe(
			Effect.mapError(
				(error) =>
					new ChdbError({
						message: `failed to load maintenance token: ${error.message}`,
					}),
			),
		)
		const consumerToken = yield* ensureEventConsumerToken(options.dataDir).pipe(
			Effect.mapError(
				(error) =>
					new EventingStartupError({
						cause: error,
						message: `failed to load event consumer token: ${error.message}`,
					}),
			),
		)
		// Released after the listener and before chDB, which closes last: rows queued by a
		// request that outlived the drain still commit, and later ones are refused.
		const inserts = yield* Effect.acquireRelease(
			Effect.sync(() => InsertBatcher.attach(db)),
			(batcher) => Effect.sync(() => batcher.close()),
		)
		const runSpan: SpanRunner = (effect) => runtime.runPromise(effect)
		const eventing = Context.get(services, LocalEventingRuntime)
		const readiness = new ReadinessRecovery(
			(eventIds) => runtime.runSync(eventing.markReady(eventIds)),
			gate,
			(eventCount) =>
				runtime.runFork(
					Effect.logWarning(
						`event outbox readiness could not be recorded for ${eventCount} events; they stay staged until a retry of the batch or \`abandon\``,
					),
				),
		)
		const status: ServerStatus = {
			url: "",
			dataDir: resolve(options.dataDir),
			lastIngestAtMs: null,
			lastDeleteAtMs: null,
		}
		const server = yield* Effect.acquireRelease(
			Effect.try({
				try: () =>
					Bun.serve({
						port: options.port,
						hostname: options.hostname,
						fetch: makeFetch({
							db,
							inserts,
							options,
							policy,
							runSpan,
							authority,
							gate,
							maintenanceToken,
							consumerToken,
							readiness,
							status,
							auth: options.auth ?? NO_REMOTE_AUTH,
							loginThrottle: new LoginThrottle(),
							countRejection: (route) => {
								runtime.runFork(
									Metric.update(
										Metric.withAttributes(authRejections, { "maple.auth.route": route }),
										1,
									),
								)
							},
						}),
					}),
				catch: (error) =>
					new ServerBindError({
						hostname: options.hostname,
						port: options.port,
						message: `failed to bind ${options.hostname}:${options.port}: ${describeThrown(error)}`,
					}),
			}),
			(s) =>
				Effect.gen(function* () {
					// Queued exports are admitted requests: commit them now rather than on
					// the next tick. Then stop admitting, interrupt queries and Effect
					// maintenance, and wait for everything admitted. chDB closes after this.
					readiness.stop()
					inserts.flush()
					yield* Effect.all(
						[Effect.promise(() => gate.shutdown()), Effect.promise(() => s.stop(false))],
						{ concurrency: "unbounded" },
					).pipe(Effect.timeoutOption(Duration.millis(SHUTDOWN_DRAIN_MS)))
					yield* Effect.promise(() => s.stop(true))
				}),
		)
		// Forked after the listener, so scope close interrupts it first; each hour
		// runs inside the admission gate, so shutdown and maintenance drain it.
		yield* Effect.forkScoped(
			localServiceMapRollupLoop({
				db,
				gate,
				isRetiredDay: (rangeDate) => authority.isRetired(rangeDate),
			}),
		)
		const port = server.port ?? options.port
		status.url = serverUrl(options.advertiseHost ?? connectionHostForBindHost(options.hostname), port)
		return { port }
	})

export const __testables = {
	admitted,
	decodeOtlp,
	handleQuery,
	handleConsumerAcknowledgement,
	handleConsumerClaim,
	handleOutboxAdministration,
	handleConsumerDisable,
	handleConsumerRegistration,
	handleCheckpointBackup,
	handleEventingRead,
	handleScopedDelete,
	handleProjectionActivation,
	ingest,
	ingestProfiles,
	loginSpan,
	profilesIngestSpan,
	readBoundedJson,
	ReadinessRecovery,
	recordServerResponse,
	RequestQuiescenceGate,
}
