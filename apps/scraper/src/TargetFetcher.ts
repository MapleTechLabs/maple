import { Number as Num, Context, Effect, Layer, Option, String as Str } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import type { InternalScrapeTarget } from "@maple/domain/http/scraper-internal"
import { describeHttpClientError, guardPinned, readTextWithin } from "@maple/safe-fetch"
import { HostResolver } from "@maple/safe-fetch/dns"
import { classifyTargetStatus } from "./policy"
import { scrapeError, type ScrapeError, withScrapeSpan } from "./ScrapeError"

interface TargetResponse {
	readonly status: number
	readonly body: string
	/** Upstream `Retry-After` in seconds (delta-seconds form), or `null` when absent. */
	readonly retryAfterSeconds: number | null
}

export interface TargetFetcherApi {
	/**
	 * GET a target's exposition text from `target.scrapeUrl` with `target.authHeaders`.
	 * Failure messages are fragments; the scraper prefixes the target's identity.
	 */
	readonly fetch: (target: InternalScrapeTarget) => Effect.Effect<string, ScrapeError>
}

/**
 * Per-request ceiling. The scrape interval bounds it so one scrape can never
 * overlap the next; the 60s cap keeps a slow upstream (PlanetScale metrics
 * under load) from parking a permit for a whole 300s interval.
 */
export const scrapeTimeoutMs = (scrapeIntervalSeconds: number): number =>
	Num.ReducerMin.combine(
		60_000,
		Num.ReducerMax.combine(1_000, Num.multiply(Num.decrement(scrapeIntervalSeconds), 1000)),
	)

/** Parse a `Retry-After` header value, honoring only the delta-seconds form. */
export const parseRetryAfterSeconds = (value: string | null): number | null => {
	if (value === null) return null
	const seconds = Number(Str.trim(value))
	return Number.isFinite(seconds) && seconds >= 0 ? seconds : null
}

/** Managed providers get their own service-map node; user-configured targets share one. */
const peerServiceOf = (targetType: InternalScrapeTarget["targetType"]): string =>
	targetType === "planetscale"
		? "planetscale-metrics"
		: targetType === "supabase"
			? "supabase-metrics"
			: "scrape-target"

/** Largest exposition body a scrape reads; past it the scrape fails instead of buffering on. */
export const MAX_SCRAPE_RESPONSE_BYTES = Num.multiply(Num.multiply(32, 1024), 1024)

const DEFAULT_HEADERS = {
	accept: "application/openmetrics-text;version=1.0.0,text/plain;version=0.0.4;q=0.5,*/*;q=0.1",
	"user-agent": "maple-prometheus-scraper",
} as const

export class TargetFetcher extends Context.Service<TargetFetcher, TargetFetcherApi>()(
	"@maple/scraper/TargetFetcher",
	{
		make: Effect.gen(function* () {
			// SSRF protection with per-hop redirect re-validation, and each hop dials the
			// address it validated: this runs inside a VPC, so a re-resolved name could
			// otherwise reach it. `Effect.timeout` aborts the in-flight fetch.
			const httpClient = yield* HttpClient.HttpClient
			const hostResolver = yield* HostResolver
			// Scoped, so unread 3xx or oversized response streams are cancelled when the scrape
			// finishes. Strict redirects drop user-supplied `authHeaders` across origins while
			// keeping only the scraper's own headers.
			const client = guardPinned(HttpClient.withScope(httpClient), hostResolver, {
				strictRedirects: true,
				ownHeaders: ["accept", "user-agent"],
			})

			// `server.address` + `url.path`, never `url.full`: PlanetScale authenticates
			// its metrics data plane with `?sig=&exp=` query params, i.e. credentials.
			// `pathname` drops the query, so the signed URL cannot leak into telemetry.
			// A user-entered target keeps only its host: its path may itself be a token.
			//
			// `peer.service` is deliberately low-cardinality (one per managed provider plus
			// `scrape-target`, never per target): a per-target name would fragment the
			// service map into a node per scrape target.
			//
			// A timeout or reset is the target's, so the span closes Ok (`withScrapeSpan`).
			const fetchTarget = (target: InternalScrapeTarget) =>
				Effect.gen(function* () {
					const parsed = Option.liftThrowable(() => new URL(target.scrapeUrl))()
					// Annotated before the fetch so a failed or timed-out scrape still
					// draws its service-map edge.
					yield* Effect.annotateCurrentSpan({
						"peer.service": peerServiceOf(target.targetType),
						"http.request.method": "GET",
						"maple.scrape.target_type": target.targetType,
						...(Option.isSome(parsed) ? { "server.address": parsed.value.host } : undefined),
						...(Option.isSome(parsed) && target.targetType !== "prometheus"
							? { "url.path": parsed.value.pathname }
							: undefined),
					})

					const result = yield* client
						.execute(
							HttpClientRequest.get(target.scrapeUrl, {
								headers: { ...DEFAULT_HEADERS, ...target.authHeaders },
							}),
						)
						.pipe(
							Effect.flatMap((response) =>
								Effect.map(
									readTextWithin(response, MAX_SCRAPE_RESPONSE_BYTES),
									(body): TargetResponse => ({
										status: response.status,
										body,
										retryAfterSeconds: parseRetryAfterSeconds(
											response.headers["retry-after"] ?? null,
										),
									}),
								),
							),
							Effect.timeout(scrapeTimeoutMs(target.scrapeIntervalSeconds)),
							Effect.scoped,
							// A URL failing SSRF validation is a config fault no cadence clears; an
							// unreachable or stalled target backs off like an upstream 5xx.
							Effect.catchTags({
								"@maple/safe-fetch/UrlValidationError": (cause) =>
									Effect.fail(
										scrapeError({
											message: `url rejected: ${cause.message}`,
											reason: "scrape_failed",
										}),
									),
								"@maple/safe-fetch/ResponseTooLargeError": () =>
									Effect.fail(
										scrapeError({
											message: `response exceeded ${Num.divideUnsafe(MAX_SCRAPE_RESPONSE_BYTES, Num.multiply(1024, 1024))} MiB`,
											reason: "scrape_failed",
										}),
									),
								"@maple/safe-fetch/HostResolutionError": (cause) =>
									Effect.fail(
										scrapeError({
											message: `dns failed: ${cause.message}`,
											reason: "target_error",
										}),
									),
								HttpClientError: (cause) =>
									Effect.fail(
										scrapeError({
											message: `request failed: ${describeHttpClientError(cause)}`,
											reason: "target_error",
										}),
									),
								TimeoutError: () =>
									Effect.fail(
										scrapeError({ message: "request timed out", reason: "target_error" }),
									),
							}),
						)

					yield* Effect.annotateCurrentSpan({
						"http.response.status_code": result.status,
						// Decoded character count, not wire bytes — hence the vendor
						// namespace rather than `http.response.body.size`.
						"maple.scrape.response_chars": result.body.length,
					})
					return result
				}).pipe(withScrapeSpan("TargetFetcher.fetchTarget", { kind: "client" }))

			// Classified outside the client span: a target's 4xx/5xx answer leaves
			// `TargetFetcher.fetchTarget` Ok, the scrape span carries the failure.
			const fetch = (target: InternalScrapeTarget) =>
				fetchTarget(target).pipe(
					Effect.flatMap((response) =>
						response.status >= 200 && response.status < 300
							? Effect.succeed(response.body)
							: Effect.fail(
									scrapeError({
										message: `returned HTTP ${response.status}`,
										reason: classifyTargetStatus(response.status),
										statusCode: response.status,
										retryAfterMs:
											response.retryAfterSeconds === null
												? null
												: Num.multiply(response.retryAfterSeconds, 1000),
									}),
								),
					),
				)

			return { fetch } satisfies TargetFetcherApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
