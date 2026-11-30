import { IsolateAge } from "@maple/infra/isolate-age"
import { WorkerPlatformLive, forIsolate, bridgeHandler, waitUntilOfEvent } from "@maple/infra/worker-http"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { AfterResponse } from "@maple/backend/platform/after-response"
import {
	API_CORS_RESPONSE_HEADERS,
	API_TIMING_ALLOW_ORIGIN,
	apiCorsPreflightResponse,
} from "@maple/backend/http/api-cors"
/**
 * The AI Worker's request path: the route graph built once per isolate on the
 * first request, and the `fetch` handler the bridge serves around it.
 *
 * Request handling belongs to this Worker; platform and isolate context ownership
 * are shared with the API through @maple/infra/worker-http.
 */
import type { HttpEffect } from "alchemy/Http"
import { type Context, Effect, Exit, Layer, Array as Arr, String as Str } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import type { MapleDbConnection } from "@maple/backend/platform/bindings"
import { withPgConnectionScope } from "@maple/backend/platform/pg-connection-scope"
import { DatabasePgLive } from "@maple/backend/platform/DatabasePgLive"
import type { AiPortsLayer } from "./bindings"
import { healthResponse } from "../routes/health"
import { McpToolExecutorLoader } from "../mcp/executor-loader"

/**
 * The route graph as the bridge's handler, built for the isolate.
 *
 * The load-bearing parameter is the third: the graph may require nothing from
 * the request context beyond the router and its own markers, so a service a
 * handler reads per request fails the build naming itself instead of failing
 * every request with "Service not found".
 */
export const buildIsolateHandler = <ROut, E>(
	isolate: Context.Context<never>,
	routes: Layer.Layer<
		ROut,
		E,
		HttpRouter.HttpRouter | HttpRouter.Request<"Error" | "GlobalError" | "Requires", unknown>
	>,
) => forIsolate(isolate)(HttpRouter.toHttpEffect(routes)).pipe(Effect.map(bridgeHandler))

/** The `/mcp` graph as one request handler, built once per isolate on the first `/mcp` request. */
export const buildMcpApp = (isolate: Context.Context<never>, ports: AiPortsLayer) =>
	Effect.gen(function* () {
		const [{ McpRoutes }, { AiAuthLive }] = yield* Effect.all([
			Effect.promise(() => import("../runtime/mcp-http-graph")),
			Effect.promise(() => import("../runtime/auth-graph")),
		])
		return yield* buildIsolateHandler(
			isolate,
			McpRoutes.pipe(
				// The tool executor's graph loads on the first `tools/*` request, not here.
				Layer.provideMerge(McpToolExecutorLoader.layer),
				Layer.provideMerge(AiAuthLive),
				Layer.provideMerge(WorkerPlatformLive),
				Layer.provideMerge(DatabasePgLive),
				Layer.provide(ports),
			),
		)
	})

/** Every other route as one request handler, built once per isolate on the first such request. */
export const buildApp = (isolate: Context.Context<never>, ports: AiPortsLayer) =>
	Effect.gen(function* () {
		const [{ AllRoutes }, { AiAuthLive }] = yield* Effect.all([
			Effect.promise(() => import("../runtime/http-graph")),
			Effect.promise(() => import("../runtime/auth-graph")),
		])
		return yield* buildIsolateHandler(
			isolate,
			AllRoutes.pipe(
				Layer.provideMerge(AiAuthLive),
				Layer.provideMerge(WorkerPlatformLive),
				Layer.provideMerge(DatabasePgLive),
				Layer.provide(ports),
			),
		)
	})

/**
 * The request handler the bridge serves. Liveness answers before the route graph
 * exists: it needs neither the domain graph nor the database, and a cold isolate
 * can report health when an unrelated binding is unavailable. `/mcp` runs on its
 * own graph, so a cold `/mcp` request does not load the other routes.
 *
 * A zone route sends `/mcp` and chat here straight from api's hostname, so this
 * Worker answers that origin's preflight and `timing-allow-origin` as api does.
 * A request api forwards never brings a preflight: api answers it first.
 */
export const makeFetch = <E, EMcp = E>(
	app: Effect.Effect<HttpEffect, E>,
	ports: Layer.Layer<MapleDbConnection>,
	mcpApp: Effect.Effect<HttpEffect, E | EMcp> = app,
	/** How this event defers work past its response (audit writes, the MCP executor prewarm). */
	afterResponseRunner: Effect.Effect<
		(work: Effect.Effect<void>) => Effect.Effect<void>,
		never,
		RuntimeContext
	> = waitUntilOfEvent,
) =>
	IsolateAge.useSync((isolateAge) =>
		Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest
			const path = pathOf(request.url)
			if (request.method === "GET" && path === "/health") {
				return yield* healthResponse
			}
			// Byte-equal to api's, which answers this origin's preflights everywhere else.
			if (request.method === "OPTIONS") return HttpServerResponse.fromWeb(apiCorsPreflightResponse())

			// Before the graph builds, so its failures count too and cold and warm compare unconditioned.
			yield* isolateAge.record
			const built = yield* Effect.exit(path === "/mcp" ? mcpApp : app)
			if (Exit.isFailure(built)) {
				yield* Effect.logError("AI worker route graph failed to build", built.cause).pipe(
					Effect.annotateLogs({ method: request.method, path }),
				)
				// Headers like api's 503: a browser's chat call reaches this Worker by route.
				return HttpServerResponse.text("maple-ai is unavailable", {
					status: 503,
					headers: { ...API_CORS_RESPONSE_HEADERS, "timing-allow-origin": API_TIMING_ALLOW_ORIGIN },
				})
			}
			const afterResponse = yield* afterResponseRunner
			return yield* withPgConnectionScope(built.value).pipe(
				Effect.map(HttpServerResponse.setHeader("timing-allow-origin", API_TIMING_ALLOW_ORIGIN)),
				Effect.provideService(AfterResponse, afterResponse),
			)
		}).pipe(
			// oxlint-disable-next-line effecttsgo/strict-effect-provide -- the request IS the boundary the ports belong to.
			Effect.provide(ports),
		),
	)

const pathOf = (url: string): string => {
	return Arr.headNonEmpty(Str.split("?")(url))
}
