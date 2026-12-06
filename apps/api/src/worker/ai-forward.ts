/**
 * Forwarding the agent surfaces to maple-ai.
 *
 * maple-ai serves `/mcp` and the chat paths on api's hostname, which is what
 * keeps `/mcp`'s OAuth issuer and its RFC 8707 resource identifiers on this
 * origin. Deployed stages reach it by zone route (`@maple/infra/ai-routes`);
 * this forward over the service binding covers the rest.
 *
 * Its own module because the path predicate is the contract between the two
 * Workers and is worth testing without building a route graph. The binding
 * itself arrives already narrowed, as the `AiWorkerFetcher` port.
 */
import { isAiRoutedPath } from "@maple/infra/ai-routes"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Effect, Option, String as Str } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { API_CORS_RESPONSE_HEADERS } from "@maple/backend/http/api-cors"

/**
 * The paths maple-ai serves. On deployed stages a zone route sends all but the
 * security audit straight to maple-ai, so this forward carries them only where no
 * route exists (dev stages, workers.dev). Routes cannot match a method, so the
 * security audit's writes always come through here.
 */
const normalizePath = (path: string): string => Str.toLowerCase(Str.replace(/\/{2,}/g, "/")(path))

export const forwardsToAi = (method: string, path: string): boolean => {
	const normalized = normalizePath(path)
	return (
		isAiRoutedPath(normalized) ||
		(Str.startsWith("/api/security-audit/")(normalized) && !servesSecurityAuditRead(method, normalized))
	)
}

/**
 * The security audit's reads (`SecurityAuditReadsApiGroup`) are answered here, on a warm isolate,
 * instead of paying ai's cold start. The settings read stays on ai: it reads the model defaults.
 */
const servesSecurityAuditRead = (method: string, path: string): boolean =>
	method === "GET" && path !== "/api/security-audit/settings"

/** maple-ai could not be reached. CORS headers included: an investigation's conversation calls this from a browser. */
export const aiUnavailableResponse = (): HttpServerResponse.HttpServerResponse =>
	HttpServerResponse.text("maple-ai is unavailable", {
		status: 503,
		headers: API_CORS_RESPONSE_HEADERS,
	})

/** The W3C header carrying this hop's span, sampled flag included, as `apps/web`'s fetch wrapper writes it. */
const traceparentOf = (span: { readonly traceId: string; readonly spanId: string }): string =>
	`00-${span.traceId}-${span.spanId}-01`

/**
 * Forward one request to maple-ai and answer with its response.
 *
 * Byte-transparent but for one header: the same method, the original `Host`
 * (which is what keeps `/mcp`'s OAuth `resource_metadata` pointing at this
 * origin's well-known), every other header, and both bodies as streams. An
 * investigation conversation's tail is an open `text/event-stream`, so buffering
 * either side would turn a live transcript into a hang.
 *
 * The exception is `traceparent`, which is replaced with THIS hop's server
 * span. Without it maple-ai starts a new root trace and one `/mcp` call reads
 * as two unrelated traces with no edge between the Workers on the service map.
 * Replacing rather than preserving is what parents ai's span to api's: a client
 * that sent its own `traceparent` is already this span's parent, so the trace
 * stays whole either way.
 *
 * The one expected failure is a request that cannot be rendered to the web
 * shape, which on workerd means never — the bridge's request already IS one, so
 * `toWeb` hands it back untouched. It is answered as the same 503 an absent
 * binding gets rather than widened into this handler's error channel, where it
 * would not match the bridge's `HttpEffect`. A binding call that rejects stays a
 * defect the bridge renders and reports, exactly as before the split.
 */
export const forwardToAi = (
	fetcher: Fetcher,
	request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
	Effect.gen(function* () {
		const web = yield* HttpServerRequest.toWeb(request)
		const span = yield* Effect.option(Effect.currentSpan)
		const forwarded = Option.match(span, {
			onNone: () => web,
			onSome: (current) => {
				const headers = new Headers(web.headers)
				headers.set("traceparent", traceparentOf(current))
				return new Request(web, { headers })
			},
		})
		return yield* Cloudflare.fromCloudflareFetcher(fetcher).fetch(HttpServerRequest.fromWeb(forwarded))
	}).pipe(
		Effect.catch((error) =>
			Effect.logError("Forwarding to the AI worker failed", error).pipe(
				Effect.annotateLogs({ method: request.method, path: request.url }),
				Effect.as(aiUnavailableResponse()),
			),
		),
	)
