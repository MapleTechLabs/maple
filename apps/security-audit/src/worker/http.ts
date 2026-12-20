/**
 * The security-audit Worker's request path: builds the route graph once per isolate on the
 * first request and serves it through alchemy's bridge.
 */
import { IsolateAge } from "@maple/infra/isolate-age"
import { WorkerPlatformLive, forIsolate, bridgeHandler, waitUntilOfEvent } from "@maple/infra/worker-http"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { AfterResponse } from "@maple/backend-platform/after-response"
import {
	API_CORS_RESPONSE_HEADERS,
	API_TIMING_ALLOW_ORIGIN,
	apiCorsPreflightResponse,
} from "@maple/backend-platform/http/api-cors"
import type { HttpEffect } from "alchemy/Http"
import { type Context, Effect, Exit, Layer, Array as Arr, String as Str } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import type { MapleDbConnection } from "@maple/backend-platform/bindings"
import { withPgConnectionScope } from "@maple/backend-platform/pg-connection-scope"
import { DatabasePgLive } from "@maple/backend-platform/DatabasePgLive"
import type { SecurityAuditPortsLayer } from "./bindings"
import { healthResponse } from "../routes/health"

const buildIsolateHandler = <ROut, E>(
	isolate: Context.Context<never>,
	routes: Layer.Layer<
		ROut,
		E,
		HttpRouter.HttpRouter | HttpRouter.Request<"Error" | "GlobalError" | "Requires", unknown>
	>,
) => forIsolate(isolate)(HttpRouter.toHttpEffect(routes)).pipe(Effect.map(bridgeHandler))

export const buildApp = (isolate: Context.Context<never>, ports: SecurityAuditPortsLayer) =>
	Effect.gen(function* () {
		const [{ SecurityAuditRoutes }, { SecurityAuditAuthLive }] = yield* Effect.all([
			Effect.promise(() => import("../runtime/http-graph")),
			Effect.promise(() => import("../runtime/auth-graph")),
		])
		return yield* buildIsolateHandler(
			isolate,
			SecurityAuditRoutes.pipe(
				Layer.provideMerge(SecurityAuditAuthLive),
				Layer.provideMerge(WorkerPlatformLive),
				Layer.provideMerge(DatabasePgLive),
				Layer.provide(ports),
			),
		)
	})

export const makeFetch = <E>(
	app: Effect.Effect<HttpEffect, E>,
	ports: Layer.Layer<MapleDbConnection>,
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
			if (request.method === "OPTIONS") return HttpServerResponse.fromWeb(apiCorsPreflightResponse())

			yield* isolateAge.record
			const built = yield* Effect.exit(app)
			if (Exit.isFailure(built)) {
				yield* Effect.logError("Security audit worker route graph failed to build", built.cause).pipe(
					Effect.annotateLogs({ method: request.method, path }),
				)
				return HttpServerResponse.text("maple-security-audit is unavailable", {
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

const pathOf = (url: string): string => Arr.headNonEmpty(Str.split("?")(url))
