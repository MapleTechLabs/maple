import { Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import { type HttpClient, Headers as HttpHeaders, HttpTraceContext } from "effect/http"
import { apiProxyPath } from "./api-proxy"
import { forwardToApi } from "./api-proxy-forward"
import { OG_IMAGE_PREFIX, ogIdFromPath, shareTokenFromPath } from "./og/share-links"
import { CHART_KINDS, chartRequestFromPath, renderChartImage } from "./og/chart-image"
import type { OgRenderError, OgRenderer } from "./og/render"
import {
	fetchShareOgMeta,
	renderShareOgImage,
	shareOgMetaRewriter,
	type ShareOgCacheError,
} from "./og/share-preview"
import { apiTarget, type ApiTarget, type WebWorkerEnv } from "./worker-env"
import { APP_DOCUMENT_HEADERS, documentHeaders } from "./document-headers"

/** The assets binding rejected a request: the Worker answers it with a 500, as it always has. */
export class WebAssetsError extends Schema.TaggedError<WebAssetsError>()("@maple/web/WebAssetsError", {
	message: Schema.String,
	path: Schema.String,
	cause: Schema.Defect(),
}) {}

export type HandleRequestError = WebAssetsError | ShareOgCacheError | OgRenderError

/** HTML only. A script or stylesheet is not framed, and `frame-ancestors` on one means nothing. */
const isHtmlResponse = (response: Response): boolean =>
	Str.includes("text/html")(response.headers.get("content-type") ?? "")

const applyDocumentSecurityHeaders = (response: Response, pathname: string): Response => {
	if (!isHtmlResponse(response)) return response

	// Rebuilt field by field: a `Response` works as a `ResponseInit` (the spec
	// reads status/statusText/headers off it), but a spread does not — those are
	// prototype getters, so `{ ...response }` is an empty object and the result
	// would silently become a 200 with no headers at all.
	const headers = new Headers(response.headers)

	// The asset this document came from may carry the app set (the shell fetched at "/"), so a
	// header the path does not get is removed, not left: a share page must stay frameable.
	Arr.forEach(APP_DOCUMENT_HEADERS, ([name]) => headers.delete(name))
	Arr.forEach(documentHeaders(pathname), ([name, value]) => headers.set(name, value))

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	})
}

/**
 * Inline a share link's own `og:*` tags, when it has any.
 *
 * Applied to every viewer, not only to crawlers: sniffing user agents to serve
 * different HTML is cloaking, and the tags change nothing for a human — the app
 * replaces the head as soon as it boots.
 */
const applyShareOgMeta = (
	response: Response,
	url: URL,
	api: ApiTarget | undefined,
): Effect.Effect<Response, ShareOgCacheError, HttpClient.HttpClient> => {
	const token = shareTokenFromPath(url.pathname)
	if (api === undefined || token === undefined || !isHtmlResponse(response)) return Effect.succeed(response)

	// No meta means an org-only link, a dead one, or an API that did not answer.
	// All three keep the generic card, and none of them is worth a broken page.
	return Effect.map(
		fetchShareOgMeta(api, token),
		Option.match({
			onNone: () => response,
			onSome: (meta) => shareOgMetaRewriter(meta, url.origin).transform(response),
		}),
	)
}

const IMAGE_PREFIXES = [OG_IMAGE_PREFIX, ...Arr.map(CHART_KINDS, (kind) => kind.pathPrefix)]

const isImagePath = (pathname: string): boolean =>
	Str.endsWith(".png")(pathname) && Arr.some(IMAGE_PREFIXES, (prefix) => Str.startsWith(prefix)(pathname))

/** One request against the built SPA: OG images, the share preview, security headers, the shell fallback. */
export const handleRequest = (
	request: Request,
	env: WebWorkerEnv,
): Effect.Effect<Response, HandleRequestError, OgRenderer | HttpClient.HttpClient> => {
	const url = new URL(request.url)
	const api = apiTarget(env)
	const notFound = Effect.sync(() => new Response(null, { status: 404 }))

	const apiPath = apiProxyPath(url.pathname)
	if (apiPath !== undefined) {
		// Binding only: a public `fetch` would replace the browser's `cf-connecting-ip`.
		const proxyTarget = env.API === undefined ? undefined : api
		return forwardToApi(request, url, proxyTarget, apiPath)
	}

	// Ahead of the assets lookup: this path has no asset behind it, and the
	// 404 the assets layer returns for it would fall through to the SPA shell.
	const ogId = ogIdFromPath(url.pathname)
	if (ogId !== undefined) {
		return api === undefined ? notFound : renderShareOgImage(api, ogId, env.ASSETS)
	}

	// Also ahead of the assets lookup, and for the same reason: the SPA shell
	// answers `/alerts/…` and `/chat/chart/…` with HTML, which in an `<img>` slot is no
	// 404 anyone could diagnose.
	const chart = chartRequestFromPath(url.pathname)
	if (chart !== undefined) {
		return api === undefined ? notFound : renderChartImage(api, chart, env.ASSETS)
	}

	// An image path whose id did not parse (a lone `%`, a nested segment) is still an image path.
	if (isImagePath(url.pathname)) return notFound

	// A share page is the one document the Worker serves itself, so it is the one with a trace.
	return shareTokenFromPath(url.pathname) === undefined
		? serveDocument(request, url, env, api)
		: traceShareDocument(request, serveDocument(request, url, env, api))
}

const SHARE_ROUTE = "/share/:token"

/** A server span for a share page load. Named for the route, never the path: the token is a credential. */
const traceShareDocument = <E, R>(
	request: Request,
	serve: Effect.Effect<Response, E, R>,
): Effect.Effect<Response, E, R> =>
	Effect.useSpan(
		`${request.method} ${SHARE_ROUTE}`,
		{
			kind: "server",
			parent: Option.getOrUndefined(
				HttpTraceContext.fromHeaders(HttpHeaders.fromInput(request.headers)),
			),
			attributes: { "http.request.method": request.method, "http.route": SHARE_ROUTE },
		},
		(server) =>
			serve.pipe(
				Effect.tap((response) =>
					Effect.sync(() => server.attribute("http.response.status_code", response.status)),
				),
			),
	)

const fetchAsset = (env: WebWorkerEnv, request: Request, path: string) =>
	Effect.tryPromise({
		try: () => env.ASSETS.fetch(request),
		catch: (cause) =>
			new WebAssetsError({ message: "The assets binding rejected the request", path, cause }),
	})

/** The app shell for a path, with the path's security headers and, on a share link, its preview tags. */
const serveDocument = (
	request: Request,
	url: URL,
	env: WebWorkerEnv,
	api: ApiTarget | undefined,
): Effect.Effect<Response, WebAssetsError | ShareOgCacheError, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const assetResponse = yield* fetchAsset(env, request, url.pathname)
		if (assetResponse.status !== 404) {
			// `/version.json` is the one asset whose whole job is to be stale-free:
			// clients poll it to learn a newer bundle is deployed. Served from any
			// cache it would report the deploy the tab is already running, which is
			// exactly the answer that makes the check useless.
			if (url.pathname === "/version.json") {
				const response = new Response(assetResponse.body, assetResponse)
				response.headers.set("Cache-Control", "no-store, must-revalidate")
				return response
			}
			// `/` resolves to a real asset and returns here rather than through the
			// fallback below, so the headers have to be applied on both paths — this
			// one is the app's own front door.
			//
			// `/share/<token>` also lands here, not in the fallback: with
			// `not_found_handling: single-page-application` the assets layer answers
			// unknown paths with the shell itself, at status 200. The share preview
			// therefore has to be applied on this branch too — putting it only on
			// the fallback below silently disables it in every deployment.
			return yield* applyShareOgMeta(
				applyDocumentSecurityHeaders(assetResponse, url.pathname),
				url,
				api,
			)
		}

		// Fetch "/" rather than "/index.html": the assets layer's
		// auto-trailing-slash handling answers explicit /index.html requests
		// with a 307 to "/", which would bounce deep links to the root.
		//
		// Every SPA route lands here, which is what makes this the one place the
		// document's security headers can be set from the requested path.
		const document = yield* fetchAsset(env, new Request(new URL("/", url), request), "/")
		// Reached when the assets layer 404s rather than serving the shell — a
		// deployment without SPA not-found handling, or a request it declines.
		return yield* applyShareOgMeta(applyDocumentSecurityHeaders(document, url.pathname), url, api)
	})
