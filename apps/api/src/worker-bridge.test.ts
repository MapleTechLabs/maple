import { WorkerPlatformLive, isolateContext } from "@maple/infra/worker-http"
import { IsolateAge } from "@maple/infra/isolate-age"
import { assert, describe, it } from "@effect/vitest"
import * as MapleCloudflareSDK from "@maple-dev/effect-sdk/cloudflare"
import { v2WorkerUnavailableDefinition } from "@maple/domain/http/v2-worker-unavailable"
import { workerTelemetryConfig } from "@maple/infra/worker-telemetry"
import { McpOAuthProtocolError } from "@maple/backend/services/auth/McpOAuthService"
import { TransitionConflictError } from "@maple/backend/platform/transition-row"
import { PromqlBadQueryError, PromqlExecutionError } from "@maple/backend/services/promql/PromqlQueryService"
import { DpopProofRejected } from "@maple/backend/services/auth/device/dpop-proof"
import { DeviceTokenRejected } from "@maple/backend/services/auth/DeviceCredentialsService"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type { HttpEffect } from "alchemy/Http"
import {
	Context,
	Effect,
	Exit,
	Layer,
	Logger,
	Option,
	Schema,
	Scope,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import {
	AiWorkerFetcher,
	MapleDbConnection,
	SecurityAuditWorkerFetcher,
} from "@maple/backend/platform/bindings"
import { workerEnvLayer } from "@maple/infra/worker-runtime"
import { cachedRecoverable } from "@maple/infra/cached-recoverable"
import { recordRenderedFailure } from "@maple/backend/http/rendered-failure"
import { runAfterResponse } from "@maple/backend/platform/after-response"
import { SHARE_BODY_MAX_BYTES, buildIsolateHandler, makeFetch, oversizedShareBody } from "./worker/http"
import { apiTelemetryOptions } from "./telemetry-options"

/**
 * One request the way alchemy's bridge runs it — `makeRequestHandler` is the
 * bridge's own fetch path, the SDK telemetry is built into the event's scope
 * exactly as `WorkerTelemetry` registers it, and the scope closes after the
 * same macrotask yield the bridge makes. Pins the paths that must not depend
 * on the route graph (liveness, preflights, the graph failing to build) and
 * that a routed answer exports as a server span.
 */
const ExportedAttribute = Schema.Struct({
	key: Schema.String,
	value: Schema.Record(Schema.String, Schema.Unknown),
})
const ExportedSpan = Schema.Struct({
	name: Schema.String,
	kind: Schema.optionalKey(Schema.Finite),
	status: Schema.Struct({ code: Schema.optionalKey(Schema.Finite) }),
	attributes: Schema.Array(ExportedAttribute),
	events: Schema.optionalKey(
		Schema.Array(Schema.Struct({ name: Schema.String, attributes: Schema.Array(ExportedAttribute) })),
	),
})
type ExportedSpan = typeof ExportedSpan.Type
/** OTLP `SPAN_KIND_SERVER`. Effect names server spans by method alone, so kind is what marks one. */
const SERVER_KIND = 2
const ExportedTraces = Schema.Struct({
	resourceSpans: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({ scopeSpans: Schema.Array(Schema.Struct({ spans: Schema.Array(ExportedSpan) })) }),
		),
	),
})
const decodeExportedTraces = Schema.decodeUnknownSync(ExportedTraces)

const ExportedLogRecord = Schema.Struct({
	severityText: Schema.optionalKey(Schema.String),
	body: Schema.optionalKey(Schema.Struct({ stringValue: Schema.optionalKey(Schema.String) })),
})
const ExportedLogs = Schema.Struct({
	resourceLogs: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				scopeLogs: Schema.Array(Schema.Struct({ logRecords: Schema.Array(ExportedLogRecord) })),
			}),
		),
	),
})
const decodeExportedLogs = Schema.decodeUnknownSync(ExportedLogs)

interface RecordedRequest {
	readonly url: string
	readonly body: string | null
}

const stubFetch =
	(recorded: Array<RecordedRequest>): typeof globalThis.fetch =>
	async (input: string | URL | Request, init?: RequestInit) => {
		recorded.push({
			url: input instanceof Request ? input.url : String(input),
			body: typeof init?.body === "string" ? init.body : null,
		})
		return new Response("{}", { status: 200 })
	}

const exportedSpans = (recorded: ReadonlyArray<RecordedRequest>): Array<ExportedSpan> => {
	const traceRequests = Arr.filter(recorded, (request) => Str.endsWith("/v1/traces")(request.url))
	const resources = Arr.flatMap(
		traceRequests,
		(request) => decodeExportedTraces(JSON.parse(request.body ?? "{}")).resourceSpans ?? [],
	)
	return Arr.flatMap(resources, (resource) => Arr.flatMap(resource.scopeSpans, (scope) => scope.spans))
}

const serverSpans = (recorded: ReadonlyArray<RecordedRequest>): Array<ExportedSpan> =>
	Arr.filter(exportedSpans(recorded), (span) => span.kind === SERVER_KIND)

const logBodies = (recorded: ReadonlyArray<RecordedRequest>): Array<string> => {
	const logRequests = Arr.filter(recorded, (request) => Str.endsWith("/v1/logs")(request.url))
	const resources = Arr.flatMap(
		logRequests,
		(request) => decodeExportedLogs(JSON.parse(request.body ?? "{}")).resourceLogs ?? [],
	)
	const records = Arr.flatMap(resources, (resource) =>
		Arr.flatMap(resource.scopeLogs, (scope) => scope.logRecords),
	)
	return Arr.flatMap(records, (record) =>
		record.body?.stringValue === undefined ? [] : [record.body.stringValue],
	)
}

/** One attribute as its rendered value — OTLP JSON carries ints as strings anyway. */
const attributeOf = (span: ExportedSpan | undefined, key: string): string | undefined => {
	const value =
		span === undefined
			? undefined
			: Option.getOrUndefined(Arr.findFirst(span.attributes, (attribute) => attribute.key === key))
					?.value
	const rendered = value === undefined ? undefined : Rec.values(value)[0]
	if (rendered === undefined) return undefined
	return typeof rendered === "string" || typeof rendered === "number" || typeof rendered === "boolean"
		? String(rendered)
		: JSON.stringify(rendered)
}

const statusCodeOf = (span: ExportedSpan | undefined): number | undefined => {
	const value = attributeOf(span, "http.response.status_code")
	return value === undefined ? undefined : Number(value)
}

/** What error tracking will group this span's failure under. */
const exceptionTypeOf = (span: ExportedSpan | undefined): string | undefined => {
	const event =
		span?.events === undefined
			? Option.none()
			: Arr.findFirst(span.events, (candidate) => candidate.name === "exception")
	const value = Option.isNone(event)
		? undefined
		: Option.getOrUndefined(
				Arr.findFirst(event.value.attributes, (attribute) => attribute.key === "exception.type"),
			)?.value
	const rendered = value === undefined ? undefined : Rec.values(value)[0]
	if (rendered === undefined) return undefined
	return typeof rendered === "string" || typeof rendered === "number" || typeof rendered === "boolean"
		? String(rendered)
		: JSON.stringify(rendered)
}

const env = {
	MAPLE_INGEST_KEY: "maple_sk_test",
	MAPLE_ENDPOINT: "http://ingest.test",
	COMMIT_SHA: "deadbeefcafe",
}

/** No stage database or AI Worker exists in these requests; `Config` reads resolve against `env`. */
const noPorts = Layer.mergeAll(
	Layer.succeed(MapleDbConnection, Option.none()),
	Layer.succeed(AiWorkerFetcher, Option.none()),
	Layer.succeed(SecurityAuditWorkerFetcher, Option.none()),
	workerEnvLayer(env),
)

class GraphBuildFailure extends Schema.TaggedError<GraphBuildFailure>()("GraphBuildFailure", {
	message: Schema.String,
}) {}

/** A route graph that answers everything with 404, as the real one does for an unknown path. */
const notFoundApp: Effect.Effect<HttpEffect> = Effect.succeed(
	Effect.succeed(HttpServerResponse.text("Not Found", { status: 404 })),
)

/** A graph that renders its own 500, the shape the unattributed prod 500s arrive in. */
const renderedServerErrorApp: Effect.Effect<HttpEffect> = Effect.succeed(
	Effect.succeed(HttpServerResponse.text("", { status: 500 })),
)

/** A handler whose inner span fails with `error`, which the route answers as a 4xx. */
const answeredAs4xx = (
	error:
		| McpOAuthProtocolError
		| TransitionConflictError
		| PromqlBadQueryError
		| PromqlExecutionError
		| DpopProofRejected
		| DeviceTokenRejected,
): Effect.Effect<HttpEffect> =>
	Effect.succeed(
		Effect.fail(error).pipe(
			Effect.withSpan("Probe.inner"),
			Effect.orElseSucceed(() => HttpServerResponse.text("", { status: 400 })),
		),
	)

/** A graph whose handler dies, so the cause is still live when it leaves the router. */
const dyingApp: Effect.Effect<HttpEffect> = Effect.succeed(Effect.die(new Error("handler exploded")))

/** One route that answers with the bearer it was called with — the header a leaked request would get wrong. */
const EchoGroup = HttpApiGroup.make("echo").add(
	HttpApiEndpoint.get("echo", "/echo", { success: Schema.String }),
)
class EchoApi extends HttpApi.make("EchoApi").add(EchoGroup) {}
const EchoHandlersLive = HttpApiBuilder.group(EchoApi, "echo", (handlers) =>
	Effect.succeed(
		handlers.handle("echo", () =>
			Effect.map(
				HttpServerRequest.HttpServerRequest,
				(request) => request.headers["authorization"] ?? "",
			),
		),
	),
)

/**
 * One route that logs from inside its handler, the way `ApiErrorBoundaryLive`
 * logs a defect before answering `ApiUnexpectedError`.
 *
 * The graph is built under the isolate's context, not the first event's, and
 * the HttpApi group layers wrap every handler in the context they were built
 * in — so a handler's logger is the one the build captured. This pins that it
 * is still the event's, and that what a route logs reaches the exporter: a
 * boundary that logs into a dropped batch is a 500 with no cause anywhere.
 */
const LoggingGroup = HttpApiGroup.make("logging").add(
	HttpApiEndpoint.get("logging", "/logging", { success: Schema.String }),
)
class LoggingApi extends HttpApi.make("LoggingApi").add(LoggingGroup) {}
const LoggingHandlersLive = HttpApiBuilder.group(LoggingApi, "logging", (handlers) =>
	Effect.succeed(
		handlers.handle("logging", () =>
			Effect.logError("boundary answered with a server error").pipe(Effect.as("logged")),
		),
	),
)

/** One route that records a rendered failure the way the boundaries do, to pin which span it lands on. */
const RecordingGroup = HttpApiGroup.make("recording").add(
	HttpApiEndpoint.get("recording", "/recording", { success: Schema.String }),
)
class RecordingApi extends HttpApi.make("RecordingApi").add(RecordingGroup) {}
const RecordingHandlersLive = HttpApiBuilder.group(RecordingApi, "recording", (handlers) =>
	Effect.succeed(
		handlers.handle("recording", () =>
			recordRenderedFailure({
				group: "recording",
				operation: "recording",
				errorType: "WarehouseQueryError",
				summary: "Route answered with a server error",
				message: "memory limit exceeded",
				status: 502,
				cause: new Error("memory limit exceeded"),
			}).pipe(Effect.as("recorded")),
		),
	),
)

const event = (
	method: string,
	path: string,
	app: Effect.Effect<HttpEffect, unknown>,
	headers?: Record<string, string>,
	afterResponseRunner?: Effect.Effect<(work: Effect.Effect<void>) => Effect.Effect<void>>,
) =>
	Effect.gen(function* () {
		// A fresh isolate per event, so every request here is its isolate's first.
		const fetch = yield* makeFetch(app, noPorts, app, undefined, afterResponseRunner).pipe(
			Effect.provide(IsolateAge.layer),
		)
		const recorded: Array<RecordedRequest> = []
		const realFetch = globalThis.fetch
		globalThis.fetch = stubFetch(recorded)
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				globalThis.fetch = realFetch
			}),
		)

		const request = yield* Scope.make()
		// One tag under two types: the SDK reads its env where the bridge provides the Worker's.
		const services = yield* Layer.buildWithScope(
			Layer.mergeAll(
				MapleCloudflareSDK.make(workerTelemetryConfig(apiTelemetryOptions)).requestLayer.pipe(
					Layer.provide(Layer.succeed(MapleCloudflareSDK.WorkerEnvironment, env)),
				),
				Layer.succeed(Cloudflare.WorkerEnvironment, env),
			),
			request,
		)
		// Alchemy currently erases this helper's return type to any. Restore its boundary contract.
		const fetchEvent:
			| Effect.Effect<Response, never, Scope.Scope | Cloudflare.WorkerEnvironment>
			| undefined = Cloudflare.Workers.makeRequestHandler(fetch)({
			kind: "Cloudflare.Workers.WorkerEvent",
			type: "fetch",
			input: new Request(`http://api.maple.test${path}`, {
				method,
				...(headers === undefined ? undefined : { headers }),
			}),
		})
		assert.isDefined(fetchEvent)
		const response: Response = yield* fetchEvent.pipe(Effect.provide(services), Scope.provide(request))
		const body = yield* Effect.promise(() => response.text())
		yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
		yield* Scope.close(request, Exit.void)
		return {
			response,
			body,
			server: serverSpans(recorded),
			spans: exportedSpans(recorded),
			logs: logBodies(recorded),
		}
	}).pipe(Effect.scoped)

describe("the api Worker through alchemy's bridge", () => {
	it.effect("hands a route's after-response work to the event instead of running it first", () =>
		Effect.gen(function* () {
			const handedOver: Array<Effect.Effect<void>> = []
			let ran = false
			const app: Effect.Effect<HttpEffect> = Effect.succeed(
				runAfterResponse(
					Effect.sync(() => {
						ran = true
					}),
				).pipe(Effect.as(HttpServerResponse.text("ok"))),
			)
			const result = yield* event(
				"GET",
				"/deferred",
				app,
				undefined,
				Effect.succeed((work) => Effect.sync(() => handedOver.push(work))),
			)
			assert.strictEqual(result.response.status, 200)
			assert.isFalse(ran)
			yield* Effect.forEach(handedOver, (work) => work, { discard: true })
			assert.isTrue(ran)
		}),
	)

	it.effect("records isolate age for successful requests and graph-build failures", () =>
		Effect.gen(function* () {
			const success = yield* event(
				"GET",
				"/ok",
				Effect.succeed(Effect.succeed(HttpServerResponse.text("ok"))),
			)
			const failed = yield* event(
				"GET",
				"/broken",
				Effect.fail(new GraphBuildFailure({ message: "fixture" })),
			)
			// Forwarded paths count too; this one answers 503 because the fixture has no binding.
			const forwarded = yield* event(
				"POST",
				"/mcp",
				Effect.succeed(Effect.succeed(HttpServerResponse.text("ok"))),
			)
			assert.strictEqual(success.response.status, 200)
			assert.strictEqual(failed.response.status, 504)
			assert.strictEqual(forwarded.response.status, 503)
			assert.strictEqual(success.response.headers.get("timing-allow-origin"), "*")
			for (const result of [success, failed, forwarded]) {
				assert.strictEqual(attributeOf(result.server[0], "maple.isolate.request_ordinal"), "1")
				assert.strictEqual(attributeOf(result.server[0], "maple.isolate.age_ms"), "0")
			}
		}),
	)

	it.effect("shares dependency instances without sharing routers between graphs", () =>
		Effect.gen(function* () {
			let acquisitions = 0
			const dependency = Layer.effectDiscard(
				Effect.sync(() => {
					acquisitions++
				}),
			)
			const memo = yield* Layer.makeMemoMap
			const echo = yield* buildIsolateHandler(
				Context.empty(),
				HttpApiBuilder.layer(EchoApi).pipe(
					Layer.provide(EchoHandlersLive),
					Layer.provide(WorkerPlatformLive),
					Layer.provide(dependency),
				),
				memo,
			)
			const logging = yield* buildIsolateHandler(
				Context.empty(),
				HttpApiBuilder.layer(LoggingApi).pipe(
					Layer.provide(LoggingHandlersLive),
					Layer.provide(WorkerPlatformLive),
					Layer.provide(dependency),
				),
				memo,
			)
			assert.strictEqual(acquisitions, 1)
			const own = yield* event("GET", "/echo", Effect.succeed(echo), { authorization: "first" })
			const other = yield* event("GET", "/echo", Effect.succeed(logging))
			const fresh = yield* event("GET", "/echo", Effect.succeed(echo), { authorization: "second" })
			assert.strictEqual(own.response.status, 200)
			assert.strictEqual(other.response.status, 404)
			assert.strictEqual(fresh.body, '"second"')
		}),
	)

	it.effect("answers liveness without the route graph", () =>
		Effect.gen(function* () {
			const { response, body } = yield* event(
				"GET",
				"/health",
				Effect.die("the graph must not be built"),
			)
			assert.strictEqual(response.status, 200)
			assert.strictEqual(body, "OK")
			assert.strictEqual(response.headers.get("access-control-allow-origin"), "*")
			// What `deploy-prd.yml` asserts against to catch a partial deploy.
			assert.strictEqual(response.headers.get("x-maple-revision"), "deadbeefcafe")
		}),
	)

	it.effect("answers a preflight without the route graph", () =>
		Effect.gen(function* () {
			const { response } = yield* event(
				"OPTIONS",
				"/v2/traces",
				Effect.die("the graph must not be built"),
			)
			assert.strictEqual(response.status, 204)
			assert.include(response.headers.get("access-control-allow-headers") ?? "", "Authorization")
			assert.isNull(response.headers.get("timing-allow-origin"))
		}),
	)

	it.effect("refuses an oversized share body before the route graph, and only on the share surface", () =>
		Effect.gen(function* () {
			const ok = Effect.succeed(Effect.succeed(HttpServerResponse.text("ok")))
			const tooLarge = { "content-length": String(SHARE_BODY_MAX_BYTES + 1) }
			const refused = yield* event("POST", "/v2/share/widget-data", Effect.die("not built"), tooLarge)
			const small = yield* event("POST", "/v2/share/widget-data", ok, { "content-length": "512" })
			const elsewhere = yield* event("POST", "/v2/dashboards", ok, tooLarge)
			const chunked = yield* event("POST", "/v2/share/widget-data", Effect.die("not built"), {
				"transfer-encoding": "chunked",
			})
			const read = yield* event("GET", "/v2/share/resolve", ok)
			assert.strictEqual(refused.response.status, 413)
			assert.strictEqual(refused.response.headers.get("access-control-allow-origin"), "*")
			const body: unknown = JSON.parse(refused.body)
			assert.nestedInclude(body, {
				"error.code": "payload_too_large",
				"error.type": "invalid_request_error",
			})
			assert.strictEqual(chunked.response.status, 413)
			assert.strictEqual(small.response.status, 200)
			assert.strictEqual(elsewhere.response.status, 200)
			assert.strictEqual(read.response.status, 200)
		}),
	)

	it.effect("a route graph that fails to build answers the v2 envelope and a plain 504 elsewhere", () =>
		Effect.gen(function* () {
			const broken = Effect.fail(new GraphBuildFailure({ message: "binding unavailable" }))
			const v2 = yield* event("GET", "/v2/traces", broken)
			assert.strictEqual(v2.response.status, v2WorkerUnavailableDefinition.status)
			assert.strictEqual(
				v2.response.headers.get("retry-after"),
				String(v2WorkerUnavailableDefinition.retryAfterSeconds),
			)
			assert.strictEqual(JSON.parse(v2.body).error.code, v2WorkerUnavailableDefinition.code)
			const other = yield* event("GET", "/internal/errors/escalation-policy", broken)
			assert.strictEqual(other.response.status, 504)
			assert.strictEqual(other.body, "The API worker is temporarily unavailable.")
		}),
	)

	it.effect("a graph built on the first request serves the second request with ITS headers", () =>
		Effect.gen(function* () {
			// A lazily built graph, exactly as `buildApp` builds it: the first
			// event's fiber runs the build. Without `buildIsolateHandler`, the HttpApi
			// group layer captured that fiber's context and every later request ran
			// under the first request's `HttpServerRequest`.
			const app = yield* cachedRecoverable(
				buildIsolateHandler(
					Context.empty(),
					HttpApiBuilder.layer(EchoApi).pipe(
						Layer.provide(EchoHandlersLive),
						Layer.provide(WorkerPlatformLive),
					),
				),
			)
			const first = yield* event("GET", "/echo", app, { authorization: "Bearer first" })
			assert.strictEqual(first.response.status, 200)
			assert.strictEqual(first.body, JSON.stringify("Bearer first"))
			const second = yield* event("GET", "/echo", app, { authorization: "Bearer second" })
			assert.strictEqual(second.response.status, 200)
			assert.strictEqual(second.body, JSON.stringify("Bearer second"))
		}),
	)

	it.effect("a log emitted inside a route handler is exported", () =>
		Effect.gen(function* () {
			const app = yield* cachedRecoverable(
				buildIsolateHandler(
					Context.empty(),
					HttpApiBuilder.layer(LoggingApi).pipe(
						Layer.provide(LoggingHandlersLive),
						Layer.provide(WorkerPlatformLive),
					),
				),
			)
			const { response, logs } = yield* event("GET", "/logging", app)
			assert.strictEqual(response.status, 200)
			assert.include(logs, "boundary answered with a server error")
		}),
	)

	it.effect("a log emitted inside a route handler is exported when the init installed a logger", () =>
		Effect.gen(function* () {
			// Alchemy's init runs under its own console logger, and the graph is
			// built under the init's context. `isolateContext` is what keeps that
			// logger out of the captured context; without it every handler's log
			// line went to the console and never to the event's exporter.
			const initLogs: Array<unknown> = []
			const init = yield* Layer.build(
				Logger.layer([
					Logger.make(({ message }) => {
						initLogs.push(message)
					}),
				]),
			)
			const app = yield* cachedRecoverable(
				buildIsolateHandler(
					isolateContext(init),
					HttpApiBuilder.layer(LoggingApi).pipe(
						Layer.provide(LoggingHandlersLive),
						Layer.provide(WorkerPlatformLive),
					),
				),
			)
			const { response, logs } = yield* event("GET", "/logging", app)
			assert.strictEqual(response.status, 200)
			assert.include(logs, "boundary answered with a server error")
			assert.deepStrictEqual(initLogs, [])
		}),
	)

	it.effect("a 5xx no seam recorded stays anonymous and carries the isolate shape", () =>
		Effect.gen(function* () {
			const { response, server } = yield* event("GET", "/boom", renderedServerErrorApp)
			assert.strictEqual(response.status, 500)
			// The exit is a success, so the tracer flags the span from the status alone.
			assert.strictEqual(server[0]?.status.code, 2 /* Error */)
			// Nothing named it, which is exactly what the generic type means.
			assert.strictEqual(exceptionTypeOf(server[0]), "HttpServerErrorResponse")
			assert.strictEqual(Number(attributeOf(server[0], "maple.isolate.age_ms")), 0)
			assert.strictEqual(Number(attributeOf(server[0], "maple.isolate.request_ordinal")), 1)
		}),
	)

	it.effect("a cause escaping the route graph reaches error tracking under its own name", () =>
		Effect.gen(function* () {
			const { response, server, logs } = yield* event("GET", "/boom", dyingApp)
			assert.strictEqual(response.status, 500)
			assert.include(logs, "Cause escaped the route graph")
			assert.strictEqual(attributeOf(server[0], "error.type"), "Error")
			// The real exception survives instead of being relabelled by the tracer.
			assert.strictEqual(exceptionTypeOf(server[0]), "Error")
		}),
	)

	it.effect("a failure recorded inside an HttpApi handler lands on the server span", () =>
		Effect.gen(function* () {
			const app = yield* cachedRecoverable(
				buildIsolateHandler(
					Context.empty(),
					HttpApiBuilder.layer(RecordingApi).pipe(
						Layer.provide(RecordingHandlersLive),
						Layer.provide(WorkerPlatformLive),
					),
				),
			)
			const { server } = yield* event("GET", "/recording", app)
			assert.strictEqual(exceptionTypeOf(server[0]), "WarehouseQueryError")
		}),
	)

	it.effect("a backend failure the api answers as a 4xx never exports as an Error span", () =>
		Effect.forEach(
			[
				new McpOAuthProtocolError({ error: "invalid_request", message: "Request body is too large" }),
				new TransitionConflictError({
					message: "moved first",
					table: "investigations",
					id: "inv",
					expected: ["diagnosed"],
					target: "investigating",
				}),
				new PromqlBadQueryError({ message: "empty query" }),
				new PromqlExecutionError({ message: "too many series" }),
				new DpopProofRejected({ reason: "replay", message: "The proof jti was already used." }),
				new DeviceTokenRejected({ reason: "expired", message: "Device token expired" }),
			],
			(error) =>
				Effect.gen(function* () {
					const { response, spans } = yield* event("POST", "/register", answeredAs4xx(error))
					assert.strictEqual(response.status, 400)
					const inner = Arr.findFirst(spans, (span) => span.name === "Probe.inner")
					assert.isTrue(Option.isSome(inner), error._tag)
					assert.deepStrictEqual(
						Arr.filter(spans, (span) => span.status.code === 2 /* Error */),
						[],
						error._tag,
					)
				}),
			{ discard: true },
		),
	)

	it.effect("a routed answer is recorded as a server span with its status", () =>
		Effect.gen(function* () {
			const { response, server } = yield* event("GET", "/nope", notFoundApp)
			assert.strictEqual(response.status, 404)
			assert.strictEqual(server.length, 1)
			assert.notStrictEqual(server[0]?.status.code, 2 /* Error */)
			assert.strictEqual(statusCodeOf(server[0]), 404)
		}),
	)

	it.effect("refuses oversized share bodies even with repeated slashes or uppercase path segments", () =>
		Effect.gen(function* () {
			const { response } = yield* event("POST", "//V2//Share/token-1", notFoundApp, {
				"content-length": String(SHARE_BODY_MAX_BYTES + 1),
			})
			assert.strictEqual(response.status, 413)
		}),
	)

	it.effect("refuses share bodies with malformed content-length headers before the route graph", () =>
		Effect.gen(function* () {
			for (const bad of ["", " ", "-1", "NaN", "12.5", "1e2", " 512", "512 "]) {
				assert.isTrue(
					oversizedShareBody("POST", "/v2/share/widget-data", { "content-length": bad }),
					`expected malformed content-length ${JSON.stringify(bad)} to be refused`,
				)
			}
			assert.isTrue(oversizedShareBody("POST", "/v2/share/widget-data", {}))
			assert.isTrue(
				oversizedShareBody("POST", "/v2/share/widget-data", {
					"content-length": String(SHARE_BODY_MAX_BYTES + 1),
				}),
			)
			assert.isFalse(oversizedShareBody("POST", "/v2/share/widget-data", { "content-length": "0" }))
			assert.isFalse(
				oversizedShareBody("POST", "/v2/share/widget-data", {
					"content-length": String(SHARE_BODY_MAX_BYTES),
				}),
			)
			for (const bad of ["", "-1", "NaN"]) {
				const { response } = yield* event("POST", "/v2/share/widget-data", Effect.die("not built"), {
					"content-length": bad,
				})
				assert.strictEqual(response.status, 413)
			}
		}),
	)
})
