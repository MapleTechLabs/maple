/**
 * The request path, apart from the Worker class so tests can drive it: the Access check first,
 * then routing, then D1 reads and the page. Every refusal is a bare 403 that names no check.
 */
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { Cause, Effect, Option, Schema } from "effect"
import { type HttpClient, HttpServerResponse } from "effect/http"
import { ACCESS_JWT_HEADER, type JwksCache, verifyAccessJwt } from "./access/index.ts"
import { HTML_CONTENT_TYPE, routeOf, SECURITY_HEADERS, type Route } from "./routes.ts"
import { readAccessConfig, readD1 } from "./runtime-env.ts"
import { readFeatureOrgs, readInventory } from "./store/index.ts"
import { renderErrorPage, renderFeaturePage, renderInventoryPage, renderNotFoundPage } from "./ui/index.ts"

/** The parts of a request the handler reads. */
export interface RequestLike {
	readonly method: string
	readonly url: string
	readonly headers: { readonly get: (name: string) => string | null }
}

export interface HandlerDeps<R> {
	readonly jwks: JwksCache
	/** Starts an admin collection in the background; the Worker passes it through `waitUntil`. */
	readonly startCollect: Effect.Effect<void, never, R>
}

const htmlResponse = (body: string, status: number) =>
	HttpServerResponse.text(body, { status, contentType: HTML_CONTENT_TYPE, headers: SECURITY_HEADERS })

const forbidden = () =>
	HttpServerResponse.text("Forbidden", {
		status: 403,
		contentType: "text/plain; charset=utf-8",
		headers: SECURITY_HEADERS,
	})

const notFoundPage = Effect.suspend(() => renderNotFoundPage())

const serve = <R>(deps: HandlerDeps<R>, route: Route, db: D1Database) =>
	Effect.gen(function* () {
		switch (route._tag) {
			case "Inventory": {
				const view = yield* readInventory(db)
				const html = yield* renderInventoryPage(view, { window: route.window })
				return htmlResponse(html, 200)
			}
			case "Feature": {
				const view = yield* readFeatureOrgs(db, route.key, route.window)
				const html = Option.isSome(view) ? yield* renderFeaturePage(view.value) : yield* notFoundPage
				return htmlResponse(html, Option.isSome(view) ? 200 : 404)
			}
			case "Collect": {
				yield* deps.startCollect
				return HttpServerResponse.text("Collection started\n", {
					status: 202,
					contentType: "text/plain; charset=utf-8",
					headers: SECURITY_HEADERS,
				})
			}
			case "NotFound":
				return yield* notFoundPage.pipe(Effect.map((html) => htmlResponse(html, 404)))
		}
	}).pipe(
		Effect.mapError(
			(error) => new PageFailed({ page: "The usage data could not be read.", cause: error }),
		),
	)

/** A request that ends in the error page: it fails inside the server span, then renders outside. */
class PageFailed extends Schema.TaggedError<PageFailed>()("@maple/internal/PageFailed", {
	page: Schema.String,
	cause: Schema.Defect(),
}) {}

/** The method for `http.request.method`: a known one, else OTel's `_OTHER`, so a client cannot mint values. */
const methodOf = (method: string): string =>
	method === "GET" || method === "HEAD" || method === "POST" ? method : "_OTHER"

/** The route's template for `http.route`: never the path, which holds a key. */
const templateOf = (route: Route): string => {
	switch (route._tag) {
		case "Inventory":
			return "/"
		case "Feature":
			return "/feature/:key"
		case "Collect":
			return "/admin/collect"
		case "NotFound":
			return "unmatched"
	}
}

/** One request: Access, route, serve. */
export const handleRequest =
	<R>(deps: HandlerDeps<R>) =>
	(
		request: RequestLike,
		env: Record<string, unknown>,
	): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R | HttpClient.HttpClient> => {
		const url = new URL(request.url)
		const route = routeOf(request.method, url, request.headers.get("sec-fetch-site"))
		const template = templateOf(route)
		return respond(deps, request, env, route).pipe(
			Effect.tap((response) =>
				Effect.annotateCurrentSpan("http.response.status_code", response.status),
			),
			Effect.tapError(() => Effect.annotateCurrentSpan("http.response.status_code", 500)),
			Effect.withSpan("internal.request", {
				kind: "server",
				attributes: { "http.request.method": methodOf(request.method), "http.route": template },
			}),
			Effect.catchTag("@maple/internal/PageFailed", (failure) =>
				Effect.logError("Internal page failed").pipe(
					Effect.annotateLogs({ "error.message": summarizeCause(Cause.fail(failure.cause)) }),
					Effect.andThen(renderErrorPage(failure.page)),
					Effect.map((html) => htmlResponse(html, 500)),
				),
			),
		)
	}

const respond = <R>(deps: HandlerDeps<R>, request: RequestLike, env: Record<string, unknown>, route: Route) =>
	Effect.gen(function* () {
		// Missing Access settings refuse every request: the check is never skipped.
		const access = yield* Effect.result(readAccessConfig(env))
		if (access._tag === "Failure") {
			yield* Effect.logError("Internal Worker has no Access settings; refusing every request").pipe(
				Effect.annotateLogs({ "maple.internal.env.missing": access.failure.key }),
			)
			return forbidden()
		}
		const verified = yield* Effect.result(
			verifyAccessJwt(deps.jwks, access.success, request.headers.get(ACCESS_JWT_HEADER)),
		)
		if (verified._tag === "Failure") {
			yield* Effect.annotateCurrentSpan("maple.internal.access.denied", verified.failure.reason)
			yield* Effect.logWarning("Access JWT refused").pipe(
				Effect.annotateLogs({ "maple.internal.access.denied": verified.failure.reason }),
			)
			return forbidden()
		}
		yield* Effect.annotateCurrentSpan("maple.internal.route", route._tag)
		if (route._tag === "Feature") yield* Effect.annotateCurrentSpan("maple.internal.feature", route.key)
		if (route._tag === "Inventory" || route._tag === "Feature") {
			yield* Effect.annotateCurrentSpan("maple.internal.window_days", route.window)
		}
		const db = yield* Effect.result(readD1(env))
		if (db._tag === "Failure") {
			yield* Effect.logError("Internal Worker is missing a binding").pipe(
				Effect.annotateLogs({ "maple.internal.env.missing": db.failure.key }),
			)
			return yield* new PageFailed({ page: "The usage database is not bound.", cause: db.failure })
		}
		return yield* serve(deps, route, db.success)
	})
