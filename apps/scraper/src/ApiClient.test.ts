import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Logger, Redacted, References, Array as Arr, String as Str } from "effect"
import { FetchHttpClient } from "effect/http"

import { ApiClient } from "./ApiClient"
import { ScraperEnv, type ScraperEnvConfig } from "./Env"

const testEnv: ScraperEnvConfig = {
	MAPLE_API_URL: "http://api.test",
	SD_INTERNAL_TOKEN: Redacted.make("internal-token"),
	MAPLE_INGEST_URL: "http://ingest.test",
	SCRAPER_CONCURRENCY: 10,
	SCRAPER_RECONCILE_INTERVAL_SECONDS: 60,
	SCRAPER_OTLP_MAX_DATA_POINTS: 10_000,
	SCRAPER_OTLP_MAX_BODY_BYTES: 4 * 1024 * 1024,
	UPTIME_CONCURRENCY: 20,
	UPTIME_ORG_CONCURRENCY: 4,
	PORT: 0,
}

const TestLayer = ApiClient.layer.pipe(
	Layer.provide(Layer.mergeAll(FetchHttpClient.layer, Layer.succeed(ScraperEnv, testEnv))),
)

interface RecordedRequest {
	url: string
	method: string
	headers: Record<string, string>
	body: string | null
}

const stubFetch = (
	recorded: Array<RecordedRequest>,
	respond: (url: string) => Response,
): typeof globalThis.fetch =>
	(async (input: string | URL | Request, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input)
		const headers: Record<string, string> = {}
		new Headers(init?.headers).forEach((value, key) => {
			headers[key] = value
		})
		recorded.push({
			url,
			method: init?.method ?? "GET",
			headers,
			body:
				typeof init?.body === "string"
					? init.body
					: init?.body instanceof Uint8Array
						? new TextDecoder().decode(init.body)
						: null,
		})
		return respond(url)
	}) as typeof globalThis.fetch

const VALID_TARGET = {
	id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	orgId: "org_1",
	name: "Node",
	serviceName: "node",
	targetType: "prometheus",
	url: "https://node.example.com/metrics",
	scrapeUrl: "https://node.example.com/metrics",
	authHeaders: { Authorization: "Bearer stored-token" },
	subTargetKey: null,
	scrapeIntervalSeconds: 15,
	labels: { env: "prod" },
	ingestKey: "maple_pk_org_1_key",
}

describe("ApiClient", () => {
	it.effect("lists targets with the internal bearer and decodes the payload", () =>
		Effect.gen(function* () {
			const recorded: Array<RecordedRequest> = []
			const client = yield* ApiClient
			const targets = yield* client.listTargets.pipe(
				Effect.provideService(
					FetchHttpClient.Fetch,
					stubFetch(recorded, () => Response.json([VALID_TARGET])),
				),
			)

			assert.strictEqual(recorded[0]?.url, "http://api.test/api/internal/scrape-targets")
			assert.strictEqual(recorded[0]?.headers.authorization, "Bearer internal-token")
			assert.lengthOf(targets, 1)
			assert.strictEqual(targets[0]?.id, VALID_TARGET.id)
			assert.deepStrictEqual(targets[0]?.labels, { env: "prod" })
			assert.strictEqual(targets[0]?.ingestKey, "maple_pk_org_1_key")
			assert.deepStrictEqual(targets[0]?.authHeaders, { Authorization: "Bearer stored-token" })
		}).pipe(Effect.provide(TestLayer)),
	)

	it.effect("logs a skipped uptime monitor by id, without the row's contents", () => {
		const logged: Array<string> = []
		const capture = Logger.layer([
			Logger.make(({ fiber, message }) => {
				logged.push(
					JSON.stringify({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) }),
				)
			}),
		])
		return Effect.gen(function* () {
			const client = yield* ApiClient
			const id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
			const unrunnable = {
				id,
				orgId: "org_1",
				name: "API",
				serviceName: null,
				intervalSeconds: 60,
				// A method this scraper does not send, beside a header that must stay out of the log.
				config: {
					_tag: "http",
					url: "https://api.example.com/health",
					method: "s3cr3t-in-a-bad-field",
					headers: { authorization: "Bearer s3cr3t-token" },
					assertions: [],
					timeoutMs: 10_000,
				},
				ingestKey: "maple_pk_org_1_key",
			}
			const targets = yield* client.listUptimeTargets.pipe(
				Effect.provideService(
					FetchHttpClient.Fetch,
					stubFetch([], () => Response.json([unrunnable])),
				),
			)
			assert.lengthOf(targets, 0)
			const lines = Arr.filter(logged, Str.includes("Skipping an uptime monitor"))
			assert.lengthOf(lines, 1)
			assert.isTrue(Arr.every(lines, Str.includes(id)))
			assert.isFalse(Arr.some(logged, Str.includes("s3cr3t")))
		}).pipe(Effect.provide(Layer.merge(TestLayer, capture)))
	})

	it.effect("does not re-post results after a dropped connection, which may have landed", () =>
		Effect.gen(function* () {
			const recorded: Array<RecordedRequest> = []
			const client = yield* ApiClient
			const error = yield* client
				.reportResults([
					{ targetId: VALID_TARGET.id, scrapedAt: 1750000000000, error: null } as never,
				])
				.pipe(
					Effect.provideService(
						FetchHttpClient.Fetch,
						stubFetch(recorded, () => {
							throw new TypeError("connection reset")
						}),
					),
					Effect.flip,
				)
			assert.strictEqual(error.status, null)
			assert.lengthOf(recorded, 1)
		}).pipe(Effect.provide(TestLayer)),
	)
})
