import {
	effectiveAssertions,
	firstFailedAssertion,
	uptimeHttpRequest,
	type UptimeMonitorConfig,
} from "@maple/domain/uptime"
import {
	Array as Arr,
	Clock,
	Effect,
	Number as Num,
	Option,
	Record as Rec,
	String as Str,
	Struct,
} from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { describeHttpClientError, guard, readTextPrefix } from "@maple/safe-fetch"
import { invalid, validateConfig } from "./uptime-monitor-validation"

export interface UptimeHttpTestResult {
	readonly ok: boolean
	readonly statusCode: number | null
	readonly durationMs: number
	readonly failedAssertion: string | null
	readonly error: string | null
	readonly headers: Readonly<Record<string, string>>
	readonly bodyPrefix: string | null
	readonly bodyTruncated: boolean
}

/** Body read to evaluate a test's assertions; only `TEST_BODY_PREFIX_CHARS` of it is returned. */
const TEST_BODY_READ_BYTES = Num.multiply(64, 1024)
const TEST_BODY_PREFIX_CHARS = 2048

type TestOutcome =
	| {
			readonly _tag: "response"
			readonly statusCode: number
			readonly durationMs: number
			readonly headers: Readonly<Record<string, string>>
			readonly body: string | null
			readonly truncated: boolean
	  }
	| { readonly _tag: "failed"; readonly error: string }

export const makeTestHttp = (baseClient: HttpClient.HttpClient) => {
	// Scoped per hop, so an unread body is cancelled on exit. A cross-origin redirect drops
	// the configured headers and keeps only the user-agent we set, as the probe does.
	const testClient = guard(HttpClient.withScope(baseClient), {
		strictRedirects: true,
		ownHeaders: ["user-agent"],
	})

	return Effect.fn("UptimeMonitorsService.testHttp")(function* (raw: UptimeMonitorConfig) {
		if (raw._tag !== "http") {
			return yield* invalid(
				`Only HTTP checks can be tested before saving; a ${raw._tag} monitor runs after it is created`,
			)
		}
		const config = yield* validateConfig("http", raw)
		if (config._tag !== "http") return yield* invalid("Only HTTP checks can be tested before saving")
		// The same request and verdict as the scraper's probe, minus the trace header.
		const outgoing = uptimeHttpRequest(config)
		const request = HttpClientRequest.make(outgoing.method)(outgoing.url, {
			headers: outgoing.headers,
		})
		const started = yield* Clock.currentTimeMillis
		const outcome: TestOutcome = yield* testClient
			.execute(
				outgoing.body === null
					? request
					: HttpClientRequest.bodyText(request, outgoing.body.text, outgoing.body.contentType),
			)
			.pipe(
				Effect.flatMap((response) =>
					Effect.gen(function* () {
						const currentTimeMs = yield* Clock.currentTimeMillis
						const durationMs = Num.subtract(currentTimeMs, started)
						const body =
							config.method === "HEAD"
								? Option.none<{
										readonly text: string
										readonly truncated: boolean
									}>()
								: yield* readTextPrefix(response, TEST_BODY_READ_BYTES).pipe(Effect.asSome)
						return {
							_tag: "response" as const,
							statusCode: response.status,
							durationMs,
							headers: Rec.fromEntries(
								Arr.flatMap(Struct.keys(response.headers), (k) => {
									const v = response.headers[k]
									return v === undefined ? [] : ([[k, v]] as const)
								}),
							),
							body: Option.match(body, {
								onNone: () => null,
								onSome: (read) => read.text,
							}),
							truncated: Option.match(body, {
								onNone: () => false,
								onSome: (read) => read.truncated,
							}),
						}
					}),
				),
				Effect.timeout(config.timeoutMs),
				Effect.scoped,
				Effect.catchTags({
					"@maple/safe-fetch/UrlValidationError": (error) =>
						Effect.succeed({ _tag: "failed" as const, error: error.message }),
					HttpClientError: (error) =>
						Effect.succeed({
							_tag: "failed" as const,
							error: describeHttpClientError(error),
						}),
					TimeoutError: () =>
						Effect.succeed({
							_tag: "failed" as const,
							error: `No response within ${config.timeoutMs} ms`,
						}),
				}),
			)
		// Workers can't dial a loopback or private origin; Cloudflare answers that (and an
		// unresolvable name) itself with a bare 530 "error code: 1016" instead of failing.
		const unreachable =
			outcome._tag === "response" &&
			outcome.statusCode === 530 &&
			outcome.body !== null &&
			Str.trim(outcome.body) === "error code: 1016"
		if (outcome._tag === "failed" || unreachable) {
			const currentTimeMs = yield* Clock.currentTimeMillis
			return {
				ok: false,
				statusCode: null,
				durationMs: Num.subtract(currentTimeMs, started),
				failedAssertion: null,
				error:
					outcome._tag === "failed"
						? outcome.error
						: `Couldn't reach ${new URL(config.url).hostname}: it doesn't resolve to a public address`,
				headers: {},
				bodyPrefix: null,
				bodyTruncated: false,
			} satisfies UptimeHttpTestResult
		}
		const failedAssertion = firstFailedAssertion(effectiveAssertions(config.assertions), outcome)
		return {
			ok: failedAssertion === null,
			statusCode: outcome.statusCode,
			durationMs: outcome.durationMs,
			failedAssertion,
			error: null,
			headers: outcome.headers,
			bodyPrefix: outcome.body === null ? null : Str.slice(0, TEST_BODY_PREFIX_CHARS)(outcome.body),
			bodyTruncated:
				outcome.truncated || (outcome.body !== null && outcome.body.length > TEST_BODY_PREFIX_CHARS),
		} satisfies UptimeHttpTestResult
	})
}
