import { provideAfterResponse } from "@maple/backend-platform/after-response"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { IsolateAge } from "@maple/infra/isolate-age"
import { WorkerPlatformLive, forIsolate, bridgeHandler, waitUntilOfEvent } from "@maple/infra/worker-http"
/**
 * The api Worker's request path: the route graph built once per isolate on
 * the first request, and the `fetch` handler the bridge serves around it.
 */
import { cachedRecoverable } from "@maple/infra/cached-recoverable"
import type { HttpEffect } from "alchemy/Http"
import {
	Number as Num,
	Cause,
	Config,
	Context,
	Effect,
	Exit,
	Layer,
	Option,
	Scope,
	String as Str,
} from "effect"
import { FetchHttpClient, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import {
	API_CORS_RESPONSE_HEADERS,
	API_TIMING_ALLOW_ORIGIN,
	apiCorsPreflightResponse,
} from "@maple/backend-platform/http/api-cors"
import {
	aiUnavailableResponse,
	forwardsToAi,
	forwardsToSecurityAudit,
	forwardToAi,
	forwardToSecurityAudit,
	securityAuditUnavailableResponse,
} from "./ai-forward"
import { v2ShareBodyTooLargeResponse, v2WorkerUnavailableResponse } from "../http/v2-worker-unavailable"
import { loggablePath } from "../http/api-observability"
import { normalizeRoutePath } from "../http/route-path"
import {
	AiWorkerFetcher,
	type MapleDbConnection,
	SecurityAuditWorkerFetcher,
} from "@maple/backend-platform/bindings"
import { DatabasePgLive } from "@maple/backend-platform/DatabasePgLive"
import { recordRenderedFailure } from "@maple/backend-platform/http/rendered-failure"
import { withPgConnectionScope } from "@maple/backend-platform/pg-connection-scope"
import type { ApiPortsLayer } from "./bindings"
import { VCS_SYNC_BATCH_PATH } from "./vcs-sync-dispatch"

/**
 * The route graph as the bridge's handler, built for the isolate.
 *
 * The load-bearing parameter is the third: the graph may require nothing from
 * the request context beyond the router and its own markers, so a service a
 * handler reads per request fails the build naming itself instead of failing
 * every request with "Service not found".
 *
 * The output parameter is deliberately open. The composed graph surfaces the
 * service layers it was provided, and pinning it to `never` only ever appeared
 * to hold: until the MCP routes moved out, `McpLive` widened the whole
 * composition to `any` and the constraint was satisfied vacuously.
 */
export const buildIsolateHandler = <ROut, E>(
	isolate: Context.Context<never>,
	routes: Layer.Layer<
		ROut,
		E,
		HttpRouter.HttpRouter | HttpRouter.Request<"Error" | "GlobalError" | "Requires", unknown>
	>,
	memoMap?: Layer.MemoMap,
) =>
	forIsolate(isolate)(
		memoMap === undefined
			? HttpRouter.toHttpEffect(routes)
			: Effect.gen(function* () {
					const scope = yield* Scope.Scope
					// Request markers describe handler requirements, not services consumed while building.
					// HttpRouter.toHttpEffect erases the same phantom markers internally.
					// A fresh router is essential: only services may be shared across these graphs.
					const context = yield* Layer.buildWithMemoMap(
						// oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- phantom request markers, see above
						(routes as Layer.Layer<ROut, E, HttpRouter.HttpRouter>).pipe(
							Layer.provideMerge(Layer.fresh(HttpRouter.layer)),
						),
						memoMap,
						scope,
					)
					// oxlint-disable-next-line effecttsgo/return-effect-in-gen, effecttsgo/any-unknown-in-error-context -- Return the handler for later requests, never run it during the build. HttpRouter types its error as unknown; bridgeHandler discharges it.
					return Context.get(context, HttpRouter.HttpRouter).asHttpEffect()
				}),
	).pipe(Effect.map(bridgeHandler))

/** `query` and `boot` serve the busiest dashboard routes without building the whole graph. */
export type AppGraph = "full" | "query" | "boot"

/** The route graph as one request handler, built once per isolate on the first request, over the Worker's ports. */
export const buildApp = (
	isolate: Context.Context<never>,
	ports: ApiPortsLayer,
	graph: AppGraph = "full",
	memoMap?: Layer.MemoMap,
) =>
	Effect.gen(function* () {
		if (graph === "query") {
			const { QueryRoutes } = yield* Effect.promise(() => import("../runtime/query-http-graph"))
			return yield* buildIsolateHandler(
				isolate,
				QueryRoutes.pipe(
					Layer.provideMerge(WorkerPlatformLive),
					Layer.provideMerge(DatabasePgLive),
					Layer.provide(ports),
				),
				memoMap,
			)
		}
		if (graph === "boot") {
			const { BootRoutes } = yield* Effect.promise(() => import("../runtime/boot-http-graph"))
			return yield* buildIsolateHandler(
				isolate,
				BootRoutes.pipe(
					Layer.provideMerge(WorkerPlatformLive),
					Layer.provideMerge(DatabasePgLive),
					Layer.provide(ports),
				),
				memoMap,
			)
		}
		const [{ HttpServicesLive }, { AllRoutes, ApiAuthLive }] = yield* Effect.all([
			Effect.promise(() => import("../runtime/service-graph")),
			Effect.promise(() => import("../runtime/http-graph")),
		])
		return yield* buildIsolateHandler(
			isolate,
			AllRoutes.pipe(
				Layer.provideMerge(HttpServicesLive),
				Layer.provideMerge(ApiAuthLive),
				Layer.provideMerge(WorkerPlatformLive),
				Layer.provideMerge(DatabasePgLive),
				Layer.provideMerge(FetchHttpClient.layer),
				Layer.provide(ports),
			),
			memoMap,
		)
	})

/**
 * Share service instances, but never build two graphs concurrently. Layer's
 * internal waiters are fibers; a native Promise hands a waiting graph back to
 * its own Workers request I/O context, just like cachedRecoverable does.
 */
export const makeAppGraphs = (isolate: Context.Context<never>, ports: ApiPortsLayer) =>
	Effect.gen(function* () {
		const memo = yield* Layer.makeMemoMap
		let tail = Promise.resolve()
		const build = (graph: AppGraph) =>
			Effect.uninterruptibleMask((restore) =>
				Effect.suspend(() => {
					const previous = tail
					let release!: () => void
					// @effect-diagnostics-next-line newPromise:off -- a native Promise hands the waiter back to its own Workers I/O context
					tail = new Promise<void>((resolve) => {
						release = resolve
					})
					// Wait uninterruptibly for ownership; a cancelled waiter must not unlock
					// the next build while its predecessor is still using the shared memo.
					return Effect.promise(() => previous).pipe(
						Effect.andThen(restore(buildApp(isolate, ports, graph, memo))),
						Effect.ensuring(Effect.sync(() => release())),
					)
				}),
			)
		return {
			app: yield* cachedRecoverable(build("full")),
			queryApp: yield* cachedRecoverable(build("query")),
			bootApp: yield* cachedRecoverable(build("boot")),
		}
	})

const pathOf = (url: string): string => {
	return Option.match(Str.indexOf("?")(url), {
		onNone: () => url,
		onSome: (query) => Str.slice(0, query)(url),
	})
}

const isV2Path = (path: string): boolean => {
	const normalized = normalizeRoutePath(path)
	return normalized === "/v2" || Str.startsWith("/v2/")(normalized)
}

/** The anonymous share bodies are a token and a few small fields; nothing legitimate comes close. */
export const SHARE_BODY_MAX_BYTES = Num.multiply(64, 1024)

const BODYLESS_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"])
const CONTENT_LENGTH_RE = /^\d+$/

/**
 * A share body that is too large or of unknown length (chunked), refused before the route graph,
 * because the router buffers and decodes the body before the share rate limit can run.
 */
export const oversizedShareBody = (
	method: string,
	path: string,
	headers: Readonly<Record<string, string | undefined>>,
) => {
	const normalized = normalizeRoutePath(path)
	if (!Str.startsWith("/v2/share/")(normalized) || BODYLESS_METHODS.has(method)) return false
	const declared = headers["content-length"]
	return (
		declared === undefined ||
		!CONTENT_LENGTH_RE.test(declared) ||
		!(Number(declared) <= SHARE_BODY_MAX_BYTES)
	)
}

/** The smallest graph that serves this path. */
export const graphForPath = (path: string): AppGraph => {
	const normalized = normalizeRoutePath(path)
	const isUnder = (prefix: string) => normalized === prefix || Str.startsWith(`${prefix}/`)(normalized)
	if (isUnder("/internal/query-engine")) return "query"
	return normalized === "/api/auth/session" || isUnder("/internal/billing") ? "boot" : "full"
}

/** The route graph could not finish bootstrapping: the canonical v2 fallback, or a plain 504 for the rest. */
const unavailableResponse = (path: string) =>
	HttpServerResponse.fromWeb(
		isV2Path(path)
			? v2WorkerUnavailableResponse()
			: new Response("The API worker is temporarily unavailable.", { status: 504 }),
	)

/**
 * The last point the cause still exists: the bridge's `safeHttpEffect` renders it and logs nothing
 * when every reason is `ErrorReporter.isIgnored`. Interrupts are client aborts and stay silent.
 */
const recordEscapedCause = (method: string, path: string, cause: Cause.Cause<unknown>) => {
	if (Cause.hasInterruptsOnly(cause)) return Effect.void
	const first = Cause.prettyErrors(cause)[0]
	return recordRenderedFailure({
		group: "route-graph",
		operation: `${method} ${loggablePath(path)}`,
		errorType: first?.name ?? "Unknown",
		summary: "Cause escaped the route graph",
		message: first?.message ?? "",
		status: 500,
		stack: first?.stack,
		cause,
	})
}

/**
 * The request handler the bridge serves. Liveness and preflights answer before
 * the route graph exists: neither needs the domain graph, authentication, the
 * database scope or the route codecs, and a cold isolate can report health
 * when an unrelated binding is unavailable. Everything else runs the router
 * under one Postgres connection for the request.
 */
export const makeFetch = <E>(
	app: Effect.Effect<HttpEffect, E>,
	ports: Layer.Layer<MapleDbConnection | AiWorkerFetcher | SecurityAuditWorkerFetcher>,
	/** The smaller graphs; a request for one left out runs on `app`. */
	small: Partial<Record<Exclude<AppGraph, "full">, Effect.Effect<HttpEffect, E>>> = {},
	vcsSyncBatch?: Effect.Effect<
		HttpServerResponse.HttpServerResponse,
		never,
		HttpServerRequest.HttpServerRequest
	>,
	/** How this event defers work past its response; tests pass a recorder. */
	afterResponseRunner: Effect.Effect<
		(work: Effect.Effect<void>) => Effect.Effect<void>,
		never,
		RuntimeContext
	> = waitUntilOfEvent,
) =>
	IsolateAge.useSync((isolateAge) => {
		const serve = Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest
			const path = pathOf(request.url)
			if (request.method === "GET" && path === "/health") {
				// The revision this isolate is running, so the deploy that just
				// uploaded a script can assert the script is the one now serving.
				// Alchemy isolates per-resource failures, so a red deploy still
				// leaves every sibling Worker updated and this one on the old
				// bundle. The body stays `OK` and the answer stays graph-free.
				const revision = yield* Config.option(Config.String("COMMIT_SHA")).pipe(
					Effect.map(Option.filter((sha) => sha.length > 0)),
					Effect.orElseSucceed(Option.none<string>),
				)
				return HttpServerResponse.text("OK", {
					headers: Option.match(revision, {
						onNone: () => API_CORS_RESPONSE_HEADERS,
						onSome: (sha) => ({ ...API_CORS_RESPONSE_HEADERS, "x-maple-revision": sha }),
					}),
				})
			}
			// A queue batch handed over the self binding; graph-free, like the queue consumer it stands in for.
			if (vcsSyncBatch !== undefined && request.method === "POST" && path === VCS_SYNC_BATCH_PATH) {
				return yield* vcsSyncBatch
			}
			// The unattributed 500s all landed within ~60ms of an isolate's first request, so the
			// span carries that shape. Counted before the graph builds, so build failures count too,
			// and before the forward, so a forwarded call's cold cost splits by both isolates.
			yield* isolateAge.record

			if (oversizedShareBody(request.method, path, request.headers)) {
				return HttpServerResponse.fromWeb(
					v2ShareBodyTooLargeResponse(API_CORS_RESPONSE_HEADERS, SHARE_BODY_MAX_BYTES),
				)
			}

			// The agent surfaces moved to maple-ai; this origin keeps serving them.
			// Ahead of the route graph on purpose: that is the whole point of the
			// split, so a `/mcp` call no longer builds `AllRoutes` and `ApiAuthLive`.
			// What the forward preserves, and the one header it replaces, is spelled
			// out in `ai-forward.ts`.
			if (forwardsToAi(request.method, path)) {
				const aiWorker = yield* AiWorkerFetcher
				if (Option.isNone(aiWorker)) {
					yield* Effect.logError("AI worker binding is missing").pipe(
						Effect.annotateLogs({ method: request.method, path: loggablePath(path) }),
					)
					return aiUnavailableResponse()
				}
				return yield* forwardToAi(aiWorker.value, request)
			}

			if (forwardsToSecurityAudit(request.method, path)) {
				const securityAuditWorker = yield* SecurityAuditWorkerFetcher
				if (Option.isNone(securityAuditWorker)) {
					yield* Effect.logError("Security audit worker binding is missing").pipe(
						Effect.annotateLogs({ method: request.method, path: loggablePath(path) }),
					)
					return securityAuditUnavailableResponse()
				}
				return yield* forwardToSecurityAudit(securityAuditWorker.value, request)
			}

			const graph = graphForPath(path)
			const built = yield* Effect.exit(graph === "full" ? app : (small[graph] ?? app))
			if (Exit.isFailure(built)) {
				yield* Effect.logError("API worker route graph failed to build", built.cause).pipe(
					Effect.annotateLogs({ method: request.method, path: loggablePath(path) }),
				)
				return unavailableResponse(path)
			}

			const afterResponse = yield* afterResponseRunner
			const response = yield* withPgConnectionScope(built.value).pipe(
				Effect.tapCause((cause) => recordEscapedCause(request.method, path, cause)),
				provideAfterResponse(afterResponse),
			)

			return response
		}).pipe(Effect.map(HttpServerResponse.setHeader("timing-allow-origin", API_TIMING_ALLOW_ORIGIN)))
		// Outside the wrapper, so the preflight stays byte-equal to HttpRouter.cors.
		return Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest
			if (request.method === "OPTIONS") return HttpServerResponse.fromWeb(apiCorsPreflightResponse())
			return yield* serve
		}).pipe(
			// oxlint-disable-next-line effecttsgo/strict-effect-provide -- the request IS the boundary the ports belong to.
			Effect.provide(ports),
		)
	})
