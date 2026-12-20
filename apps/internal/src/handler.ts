/**
 * The request path, apart from the Worker class so tests can drive it: the Access check first,
 * then routing, then D1 reads and the page. Every refusal is a bare 403 that names no check.
 */
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { Cause, Effect, Option } from "effect"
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
		Effect.catchTag("@maple/internal/StoreError", (error) =>
			Effect.logError("Internal page read failed").pipe(
				Effect.annotateLogs({
					"error.message": summarizeCause(Cause.fail(error)),
					"maple.internal.d1.operation": error.operation,
				}),
				Effect.andThen(renderErrorPage("The usage data could not be read.")),
				Effect.map((html) => htmlResponse(html, 500)),
			),
		),
	)

/** One request: Access, route, serve. */
export const handleRequest =
	<R>(deps: HandlerDeps<R>) =>
	(
		request: RequestLike,
		env: Record<string, unknown>,
	): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R | HttpClient.HttpClient> =>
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
			const route = routeOf(request.method, new URL(request.url), request.headers.get("sec-fetch-site"))
			yield* Effect.annotateCurrentSpan("maple.internal.route", route._tag)
			if (route._tag === "Feature")
				yield* Effect.annotateCurrentSpan("maple.internal.feature", route.key)
			if (route._tag === "Inventory" || route._tag === "Feature") {
				yield* Effect.annotateCurrentSpan("maple.internal.window_days", route.window)
			}
			const db = yield* Effect.result(readD1(env))
			if (db._tag === "Failure") {
				yield* Effect.logError("Internal Worker is missing a binding").pipe(
					Effect.annotateLogs({ "maple.internal.env.missing": db.failure.key }),
				)
				return yield* renderErrorPage("The usage database is not bound.").pipe(
					Effect.map((html) => htmlResponse(html, 500)),
				)
			}
			return yield* serve(deps, route, db.success)
		}).pipe(Effect.withSpan("internal.request"))
