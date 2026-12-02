/**
 * The API and the Electric shape proxy both builds talk to, answered in the browser with
 * `context.route`: the same generated fixtures for both sides, so the input is identical whatever
 * the app asks for. A request no handler knows is answered 404 and logged (`discover.ts` prints it).
 */
import type { BrowserContext, Request } from "playwright-core"
import { BENCH_API_ORIGIN, BENCH_SYNC_ORIGIN } from "./paths"
import { answerApi, answerSync, DEFAULT_PROFILE, type ApiAnswer, type FixtureProfile } from "./fixtures"

export interface StubOptions {
	/** How big the answers are; a scenario may change it between page loads. */
	readonly profile: FixtureProfile
	/** Delay every API answer by this many ms (0 = answer at once). */
	readonly latencyMs: number
}

export const defaultStub = (overrides: Partial<FixtureProfile> = {}): StubOptions => ({
	profile: { ...DEFAULT_PROFILE, ...overrides },
	latencyMs: 0,
})

export interface StubEntry {
	readonly method: string
	readonly path: string
	readonly status: number
	readonly body?: string | undefined
}

export interface StubLog {
	readonly entries: Array<StubEntry>
	readonly unknown: () => ReadonlyArray<StubEntry>
	readonly reset: () => void
}

const corsHeaders = (request: Request): Record<string, string> => ({
	"access-control-allow-origin": request.headers().origin ?? "*",
	"access-control-allow-credentials": "true",
	"access-control-allow-headers":
		"authorization, content-type, traceparent, tracestate, baggage, x-maple-org-id, b3",
	"access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
	"access-control-max-age": "86400",
})

export const installApiStub = async (context: BrowserContext, options: StubOptions): Promise<StubLog> => {
	const entries: Array<StubEntry> = []
	const handle = (origin: string, answer: (request: Request, url: URL) => ApiAnswer) =>
		context.route(`${origin}/**`, async (route) => {
			const request = route.request()
			const url = new URL(request.url())
			if (request.method() === "OPTIONS") {
				const requested = request.headers()["access-control-request-headers"]
				const headers = corsHeaders(request)
				if (requested !== undefined) headers["access-control-allow-headers"] = requested
				await route.fulfill({ status: 204, headers })
				return
			}
			const result = answer(request, url)
			entries.push({
				method: request.method(),
				path: url.pathname,
				status: result.status,
				body: result.status === 404 ? request.postData()?.slice(0, 400) : undefined,
			})
			if (options.latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, options.latencyMs))
			// The context may have closed while an answer was delayed; it has nowhere to go.
			await route
				.fulfill({
					status: result.status,
					headers: {
						...corsHeaders(request),
						"content-type": result.contentType ?? "application/json",
						...result.headers,
					},
					body: result.body,
				})
				.catch(() => undefined)
		})
	await handle(BENCH_API_ORIGIN, (request, url) =>
		answerApi(
			{
				method: request.method(),
				path: url.pathname,
				search: url.searchParams,
				body: request.postData() ?? undefined,
			},
			options.profile,
		),
	)
	await handle(BENCH_SYNC_ORIGIN, (_request, url) => answerSync(url.searchParams))
	// Anything else off the page's own origin (fonts, favicons, Clerk, analytics) never leaves the machine.
	await context.route(
		/^https?:\/\/(?!127\.0\.0\.1|bench-api\.maple\.test|bench-sync\.maple\.test)/,
		(route) => route.abort(),
	)
	return {
		entries,
		unknown: () => entries.filter((entry) => entry.status === 404),
		reset: () => {
			entries.length = 0
		},
	}
}
