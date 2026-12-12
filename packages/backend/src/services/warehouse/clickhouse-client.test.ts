import { assert, describe, it } from "@effect/vitest"
import { Effect, Array as Arr, String as Str } from "effect"
import { parseStatement } from "@maple-dev/effect-orm/sql"
import * as ClickHouseHttp from "@maple-dev/effect-clickhouse-http"
import { WarehouseDriverError } from "@maple/query-engine/execution"
import { clickHouseSessionSettings } from "./clickhouse-client"
import { makeClickHouseTestClient, requestBodyText } from "./warehouse-driver-test-support"

describe("ClickHouse-protocol session settings", () => {
	it("pins UTC on BYO ClickHouse and chDB, never on the Tinybird gateway", () => {
		assert.deepStrictEqual(clickHouseSessionSettings("clickhouse"), {
			output_format_json_quote_64bit_integers: 0,
			session_timezone: "UTC",
			cancel_http_readonly_queries_on_client_close: 1,
		})
		assert.deepStrictEqual(clickHouseSessionSettings("chdb"), {
			output_format_json_quote_64bit_integers: 0,
			session_timezone: "UTC",
		})
		// Tinybird rejects `session_timezone` as a restricted setting.
		assert.deepStrictEqual(clickHouseSessionSettings("tinybird-gateway"), {
			output_format_json_quote_64bit_integers: 0,
		})
	})
})

describe("createClickHouseSqlClient.insert is disabled (ClickHouse is read-only)", () => {
	// ClickHouse only serves reads for Maple; ingest goes to Tinybird. The CH
	// client's insert must fail loudly so it can never silently 500 against the
	// read-only query gateway ("Only SELECT or DESCRIBE … Got: InsertQuery").
	const chConfig = {
		kind: "clickhouse" as const,
		url: "https://ch.example.com",
		username: "u",
		password: "p",
		database: "default",
	}

	it.effect("fails as a config error pointing at Tinybird and issues no request", () =>
		Effect.gen(function* () {
			let fetched = 0
			const requestFetch: typeof fetch = async () => {
				fetched++
				return new Response("", { status: 200 })
			}
			const error = yield* Effect.flip(
				makeClickHouseTestClient(chConfig, requestFetch).insert("traces", [
					{ OrgId: "org_test", trace_id: "a" },
				]),
			)
			assert.instanceOf(error, WarehouseDriverError)
			assert.strictEqual(error.reason, "config")
			assert.match(error.message, /read-only|Tinybird/)
			assert.strictEqual(fetched, 0)
		}),
	)
})

describe("BYO ClickHouse redirect refusal", () => {
	// A BYO endpoint is validated when saved, not when used, so a target that
	// passed validation and then answers a query with a 307 must not be followed
	// into the internal network.
	const chConfig = {
		kind: "clickhouse" as const,
		url: "https://ch.example.com",
		username: "u",
		password: "p",
		database: "default",
	}

	it.effect("refuses a 3xx from the query endpoint and never follows the Location", () =>
		Effect.gen(function* () {
			const seen: RequestInit[] = []
			const requestFetch: typeof fetch = async (_input, init) => {
				seen.push(init ?? {})
				return new Response("", { status: 307, headers: { location: "http://169.254.169.254/" } })
			}

			const driver = yield* Effect.flip(
				makeClickHouseTestClient(chConfig, requestFetch).sql(parseStatement("SELECT 1"), undefined),
			)

			assert.instanceOf(driver, WarehouseDriverError)
			// A refused redirect is configuration, never an ordinary 4xx from the cluster.
			assert.strictEqual(driver.reason, "config")
			assert.strictEqual(driver.status, 307)
			assert.match(driver.message, /redirect responses are not allowed \(307\)/)
			// The Location is kept as context, so a refusal is diagnosable.
			assert.instanceOf(driver.cause, ClickHouseHttp.ClickHouseRedirectError)
			assert.strictEqual(driver.cause.location, "http://169.254.169.254/")
			// Exactly one request, and it opted out of automatic redirect following.
			assert.strictEqual(seen.length, 1)
			assert.strictEqual(seen[0]?.redirect, "manual")
		}),
	)

	it.effect("decodes an ordinary 2xx response through the native client", () =>
		Effect.gen(function* () {
			const requestFetch: typeof fetch = async () => new Response('{"n":1}\n', { status: 200 })
			const result = yield* makeClickHouseTestClient(chConfig, requestFetch).sql(
				parseStatement("SELECT 1"),
			)
			assert.deepStrictEqual(result.data, [{ n: 1 }])
		}),
	)
})

describe("customer ClickHouse read-only raw SQL", () => {
	const chConfig = {
		kind: "clickhouse" as const,
		url: "https://ch.example.com",
		username: "u",
		password: "p",
		database: "default",
	}
	const limits = { max_execution_time: 10, max_memory_usage: 512_000_000 }
	const refusal = (setting: string) =>
		new Response(
			`Code: 164. DB::Exception: Cannot modify '${setting}' setting in readonly mode. (READONLY)`,
			{
				status: 500,
				headers: { "x-clickhouse-exception-code": "164" },
			},
		)
	/** A server whose account profile has this `readonly` value, recording each request. */
	const server = (profile: "0" | "1" | "2", seen: Array<{ params: URLSearchParams; body: string }>) => {
		const requestFetch: typeof fetch = async (input, init) => {
			const params = new URL(String(input instanceof Request ? input.url : input)).searchParams
			const body = requestBodyText(init?.body)
			seen.push({ params, body })
			if (Str.includes("getSetting('readonly')")(body)) {
				return new Response(`{"readonly":"${profile}"}\n`, { status: 200 })
			}
			if (profile === "1" && params.has("session_timezone")) return refusal("session_timezone")
			if (profile === "2" && params.has("readonly")) return refusal("readonly")
			// A statement that sets `readonly` itself is refused the same way under Maple's readonly=1.
			if (params.get("readonly") === "1" && /SETTINGS readonly/.test(body)) return refusal("readonly")
			return new Response('{"n":1}\n', { status: 200 })
		}
		return requestFetch
	}

	it.effect("sends readonly=1 and the limits with the request", () =>
		Effect.gen(function* () {
			const seen: Array<{ params: URLSearchParams; body: string }> = []
			const result = yield* makeClickHouseTestClient(chConfig, server("0", seen)).sql(
				parseStatement("SELECT 1 AS n"),
				{ readOnly: { settings: limits } },
			)
			assert.deepStrictEqual(result.data, [{ n: 1 }])
			assert.lengthOf(seen, 1)
			assert.strictEqual(seen[0]?.params.get("readonly"), "1")
			assert.strictEqual(seen[0]?.params.get("max_execution_time"), "10")
		}),
	)

	it.effect(
		"sends readonly=2 and cancel_http_readonly_queries_on_client_close=1 for compiled vanilla ClickHouse reads",
		() =>
			Effect.gen(function* () {
				const seen: Array<{ params: URLSearchParams; body: string }> = []
				yield* makeClickHouseTestClient(chConfig, server("0", seen)).sql(
					parseStatement("SELECT 1 AS n"),
				)
				assert.strictEqual(seen[0]?.params.get("readonly"), "2")
				assert.strictEqual(seen[0]?.params.get("cancel_http_readonly_queries_on_client_close"), "1")
			}),
	)

	it.effect("falls back cleanly on compiled reads when the ClickHouse profile is already readonly=2", () =>
		Effect.gen(function* () {
			const seen: Array<{ params: URLSearchParams; body: string }> = []
			const client = makeClickHouseTestClient(chConfig, server("2", seen))
			const first = yield* client.sql(parseStatement("SELECT 1 AS n"))
			const second = yield* client.sql(parseStatement("SELECT 1 AS n"))
			assert.deepStrictEqual([first.data, second.data], [[{ n: 1 }], [{ n: 1 }]])
			assert.lengthOf(seen, 4)
			const reruns = [seen[2], seen[3]]
			assert.isTrue(Arr.every(reruns, (request) => request?.params.has("readonly") === false))
			assert.isTrue(
				Arr.every(
					reruns,
					(request) => request?.params.get("cancel_http_readonly_queries_on_client_close") === "1",
				),
			)
		}),
	)

	it.effect("keeps the limits on an account whose profile is already read-only, and asks once", () =>
		Effect.gen(function* () {
			const seen: Array<{ params: URLSearchParams; body: string }> = []
			const client = makeClickHouseTestClient(chConfig, server("2", seen))
			const first = yield* client.sql(parseStatement("SELECT 1 AS n"), {
				readOnly: { settings: limits },
			})
			const second = yield* client.sql(parseStatement("SELECT 1 AS n"), {
				readOnly: { settings: limits },
			})
			assert.deepStrictEqual([first.data, second.data], [[{ n: 1 }], [{ n: 1 }]])
			// Refused, profile asked, rerun with the limits alone; the second query goes straight through.
			assert.lengthOf(seen, 4)
			const reruns = [seen[2], seen[3]]
			assert.isTrue(Arr.every(reruns, (request) => request?.params.has("readonly") === false))
			assert.isTrue(Arr.every(reruns, (request) => request?.params.get("max_execution_time") === "10"))
		}),
	)

	it.effect("reports the refusal when the profile cannot be read, without rerunning", () =>
		Effect.gen(function* () {
			const bodies: Array<string> = []
			const requestFetch: typeof fetch = async (_input, init) => {
				const body = requestBodyText(init?.body)
				bodies.push(body)
				return Str.includes("getSetting('readonly')")(body)
					? new Response("Code: 241. DB::Exception: Memory limit exceeded", { status: 500 })
					: refusal("readonly")
			}
			const error = yield* Effect.flip(
				makeClickHouseTestClient(chConfig, requestFetch).sql(parseStatement("SELECT 1 AS n"), {
					readOnly: { settings: limits },
				}),
			)
			assert.instanceOf(error, WarehouseDriverError)
			assert.strictEqual(error.code, "164")
			assert.lengthOf(
				Arr.filter(bodies, (body) => Str.includes("SELECT 1 AS n")(body)),
				1,
			)
		}),
	)

	it.effect("never drops readonly because the statement itself drew the refusal", () =>
		Effect.gen(function* () {
			const seen: Array<{ params: URLSearchParams; body: string }> = []
			const error = yield* Effect.flip(
				makeClickHouseTestClient(chConfig, server("0", seen)).sql(
					parseStatement("SELECT 1 AS n SETTINGS readonly = 0"),
					{ readOnly: { settings: limits } },
				),
			)
			assert.instanceOf(error, WarehouseDriverError)
			assert.strictEqual(error.code, "164")
			// The statement never ran without Maple's readonly=1.
			const statements = Arr.filter(seen, (request) => Str.includes("SETTINGS readonly")(request.body))
			assert.isTrue(Arr.every(statements, (request) => request.params.get("readonly") === "1"))
		}),
	)

	it.effect("maps a readonly=1 profile refusal to an actionable config error without retrying", () =>
		Effect.gen(function* () {
			const seen: Array<{ params: URLSearchParams; body: string }> = []
			const error = yield* Effect.flip(
				makeClickHouseTestClient(chConfig, server("1", seen)).sql(parseStatement("SELECT 1 AS n")),
			)
			assert.instanceOf(error, WarehouseDriverError)
			assert.strictEqual(error.reason, "config")
			assert.strictEqual(error.code, "164")
			assert.strictEqual(
				error.message,
				"This ClickHouse account's profile is readonly=1; use readonly=2 (see docs)",
			)
			assert.lengthOf(seen, 1)
		}),
	)

	it.effect("redacts password, header secrets, and base64 credentials from ClickHouse driver errors", () =>
		Effect.gen(function* () {
			const secretConfig = {
				...chConfig,
				username: "maple_reader",
				password: "ch-super-secret-password",
				headers: {
					"CF-Access-Client-Id": "cf-id-secret-value",
					"CF-Access-Client-Secret": "cf-secret-token-value",
				},
			}
			const basicB64 = Buffer.from("maple_reader:ch-super-secret-password").toString("base64")
			const leakyFetch: typeof fetch = async () =>
				new Response(
					`Auth failed for password=ch-super-secret-password auth=${basicB64} id=cf-id-secret-value sec=cf-secret-token-value`,
					{ status: 401 },
				)
			const error = yield* Effect.flip(
				makeClickHouseTestClient(secretConfig, leakyFetch).sql(parseStatement("SELECT 1 AS n")),
			)
			assert.instanceOf(error, WarehouseDriverError)
			assert.notInclude(error.message, "ch-super-secret-password")
			assert.notInclude(error.message, basicB64)
			assert.notInclude(error.message, "cf-id-secret-value")
			assert.notInclude(error.message, "cf-secret-token-value")
			assert.notInclude(String(error.cause), "ch-super-secret-password")
			assert.notInclude(String(error.cause), basicB64)
			assert.notInclude(String(error.cause), "cf-secret-token-value")
		}),
	)
})
