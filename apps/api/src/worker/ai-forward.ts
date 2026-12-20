/**
 * Forwarding sibling Worker surfaces off api's hostname:
 *   - maple-ai serves `/mcp` and the chat paths (by zone route on deployed stages, and over
 *     `AI_WORKER` where no route exists).
 *   - maple-security-audit serves `/api/security-audit/*` writes and settings over
 *     `SECURITY_AUDIT_WORKER`; api keeps its reads (`SecurityAuditReadsApiGroup`) warm in-process.
 */
import { isAiRoutedPath } from "@maple/infra/ai-routes"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Effect, Option, String as Str } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { API_CORS_RESPONSE_HEADERS } from "@maple/backend-platform/http/api-cors"
import { normalizeRoutePath } from "../http/route-path"

/**
 * The paths maple-ai serves. On deployed stages a zone route sends them straight to maple-ai,
 * so this forward carries them only where no route exists (dev stages, workers.dev, or query-bearing `/mcp`).
 */
export const forwardsToAi = (_method: string, path: string): boolean =>
	isAiRoutedPath(normalizeRoutePath(path))

/**
 * The security audit's writes and its settings read, served by `maple-security-audit` beside
 * `SecurityAuditWorkflow`. Zone routes cannot match HTTP methods, so these always forward here.
 */
export const forwardsToSecurityAudit = (method: string, path: string): boolean => {
	const normalized = normalizeRoutePath(path)
	return Str.startsWith("/api/security-audit/")(normalized) && !servesSecurityAuditRead(method, normalized)
}

/**
 * The security audit's reads (`SecurityAuditReadsApiGroup`) are answered here, on a warm isolate,
 * instead of paying a cold start. The settings read forwards to maple-security-audit because it
 * resolves the audit model defaults.
 */
const servesSecurityAuditRead = (method: string, path: string): boolean =>
	method === "GET" && path !== "/api/security-audit/settings"

/** maple-ai could not be reached. CORS headers included: an investigation's conversation calls this from a browser. */
export const aiUnavailableResponse = (): HttpServerResponse.HttpServerResponse =>
	HttpServerResponse.text("maple-ai is unavailable", {
		status: 503,
		headers: API_CORS_RESPONSE_HEADERS,
	})

/** maple-security-audit could not be reached. CORS headers included for browser callers. */
export const securityAuditUnavailableResponse = (): HttpServerResponse.HttpServerResponse =>
	HttpServerResponse.text("maple-security-audit is unavailable", {
		status: 503,
		headers: API_CORS_RESPONSE_HEADERS,
	})

/** The W3C header carrying this hop's span, sampled flag included, as `apps/web`'s fetch wrapper writes it. */
const traceparentOf = (span: { readonly traceId: string; readonly spanId: string }): string =>
	`00-${span.traceId}-${span.spanId}-01`

const forwardToWorker = (
	fetcher: Fetcher,
	request: HttpServerRequest.HttpServerRequest,
	target: {
		readonly logMessage: string
		readonly unavailable: () => HttpServerResponse.HttpServerResponse
	},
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
			Effect.logError(target.logMessage, error).pipe(
				Effect.annotateLogs({ method: request.method, path: request.url }),
				Effect.as(target.unavailable()),
			),
		),
	)

/**
 * Forward one request to maple-ai and answer with its response, propagating this hop's `traceparent`.
 */
export const forwardToAi = (
	fetcher: Fetcher,
	request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
	forwardToWorker(fetcher, request, {
		logMessage: "Forwarding to the AI worker failed",
		unavailable: aiUnavailableResponse,
	})

/**
 * Forward one `/api/security-audit/*` write or settings request to maple-security-audit,
 * propagating this hop's `traceparent`.
 */
export const forwardToSecurityAudit = (
	fetcher: Fetcher,
	request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
	forwardToWorker(fetcher, request, {
		logMessage: "Forwarding to the security-audit worker failed",
		unavailable: securityAuditUnavailableResponse,
	})
