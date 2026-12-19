import { assert, describe, it } from "@effect/vitest"
import { Effect, Array as Arr, String as Str } from "effect"
import { parseStatement } from "@maple-dev/effect-orm/sql"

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
