import { assert, describe, it } from "@effect/vitest"
import { Effect, String as Str } from "effect"
import { parseStatement, type ClickHouseStatement } from "@maple-dev/effect-orm/sql"
import { MAX_RAW_SQL_RESULT_BYTES } from "@maple/domain/http"
import { WarehouseDriverError, WarehouseResponseLimitError } from "@maple/query-engine/execution"
import { defined } from "../../testing/defined"
import { makeTinybirdTestClient, requestBodyText } from "./warehouse-driver-test-support"

describe("bounded Tinybird response body", () => {
	const tbConfig = { kind: "tinybird" as const, host: "https://api.tinybird.example", token: "tok" }
	const limits = { maxRows: 1000, maxBytes: MAX_RAW_SQL_RESULT_BYTES }
	const bodyOf = (bytes: number) => {
		// A valid result set padded to exactly `bytes` with trailing whitespace.
		const prefix = '{"data":[]}'
		return prefix + Str.repeat(bytes - prefix.length)(" ")
	}

	it.effect("accepts an exact-boundary response and refuses one byte over", () =>
		Effect.gen(function* () {
			const exact = makeTinybirdTestClient(
				tbConfig,
				async () => new Response(bodyOf(MAX_RAW_SQL_RESULT_BYTES)),
			)
			const result = yield* exact.sql(parseStatement("SELECT 1 FORMAT JSON"), {
				responseLimits: limits,
			})
			assert.deepStrictEqual(result.data, [])

			const over = makeTinybirdTestClient(
				tbConfig,
				async () => new Response(bodyOf(MAX_RAW_SQL_RESULT_BYTES + 1)),
			)
			const error = yield* Effect.flip(
				over.sql(parseStatement("SELECT 1 FORMAT JSON"), { responseLimits: limits }),
			)
			assert.instanceOf(error, WarehouseResponseLimitError)
			assert.strictEqual(error.kind, "bytes")
			assert.match(error.message, /5000000 encoded bytes/)
		}),
	)
})

describe("createTinybirdSqlClient.insert wire framing (the production insert path)", () => {
	// Inserts in the cloud only need to work on Tinybird. This pins that path so a
	// future change can't silently break ingest into the managed pipeline.
	const tbConfig = {
		kind: "tinybird" as const,
		host: "https://api.tinybird.co",
		token: "tok_123",
	}

	it("POSTs raw ndjson rows to the Tinybird Events API (/v0/events?name=<datasource>)", async () => {
		const captured: Array<{
			url: string
			method: string | undefined
			contentType: string | undefined
			auth: string | undefined
			body: string
		}> = []
		const requestFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const headers = new Headers(init?.headers)
			captured.push({
				url: String(input instanceof Request ? input.url : input),
				method: init?.method,
				contentType: headers.get("content-type") ?? undefined,
				auth: headers.get("authorization") ?? undefined,
				body: requestBodyText(init?.body),
			})
			return new Response("", { status: 202 })
		}) as typeof fetch

		const client = makeTinybirdTestClient(tbConfig, requestFetch)
		await Effect.runPromise(client.insert("traces", [{ trace_id: "a" }, { trace_id: "b" }]))

		assert.strictEqual(captured.length, 1)
		const req = captured[0]
		assert.isDefined(req)
		assert.strictEqual(req.method, "POST")
		assert.isTrue(Str.startsWith("https://api.tinybird.co/v0/events?name=traces")(req.url))
		assert.strictEqual(req.contentType, "application/x-ndjson")
		assert.strictEqual(req.auth, "Bearer tok_123")
		assert.strictEqual(req.body, '{"trace_id":"a"}\n{"trace_id":"b"}')
		// Tinybird ingests raw rows — never an `INSERT … FORMAT` statement (CH only).
		assert.isFalse(Str.includes("INSERT INTO")(req.body))
		assert.include(req.url, "wait=false")
	})

	it("waits for the rows to be stored when the insert is durable", async () => {
		const urls: Array<string> = []
		const requestFetch = (async (input: RequestInfo | URL) => {
			urls.push(String(input instanceof Request ? input.url : input))
			return new Response("", { status: 200 })
		}) as typeof fetch
		const client = makeTinybirdTestClient(tbConfig, requestFetch)
		await Effect.runPromise(client.insert("traces", [{ trace_id: "a" }], { durable: true }))
		assert.deepStrictEqual(urls, ["https://api.tinybird.co/v0/events?name=traces&wait=true"])
	})

	it("no-ops on an empty row set (no request issued)", async () => {
		let calls = 0
		const requestFetch = (async () => {
			calls++
			return new Response("", { status: 202 })
		}) as typeof fetch

		const client = makeTinybirdTestClient(tbConfig, requestFetch)
		await Effect.runPromise(client.insert("traces", []))

		assert.strictEqual(calls, 0)
	})
})

describe("createTinybirdSqlClient.sql wire format", () => {
	// The FORMAT decision moved to the executor, which settles the statement's
	// terminal clauses from the backend's dialect before any driver sees it. This
	// driver's whole job is to render what it was handed — the double-FORMAT
	// syntax error that broke every alerting query against managed Tinybird can no
	// longer originate here, because nothing here inspects SQL text.
	const tbConfig = {
		kind: "tinybird" as const,
		host: "https://api.tinybird.co",
		token: "tok_123",
	}

	const captureSql = async (statement: ClickHouseStatement): Promise<string> => {
		const sent: string[] = []
		const requestFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input instanceof Request ? input.url : input))
			if (Str.endsWith("/v0/sql")(url.pathname)) {
				const fromParam = url.searchParams.get("q")
				sent.push(fromParam ?? requestBodyText(init?.body))
			}
			return new Response(JSON.stringify({ meta: [], data: [], rows: 0 }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})
		}) as typeof fetch

		const client = makeTinybirdTestClient(tbConfig, requestFetch)
		await Effect.runPromise(client.sql(statement, undefined))

		assert.strictEqual(sent.length, 1)
		return defined(sent[0])
	}

	it("sends the statement as the executor rendered it", async () => {
		const sent = await captureSql(parseStatement("SELECT 1\nFORMAT JSON"))
		assert.strictEqual(sent, "SELECT 1\nFORMAT JSON")
	})

	it("keeps SETTINGS ahead of FORMAT", async () => {
		const sent = await captureSql(parseStatement("SELECT 1 SETTINGS max_execution_time=15\nFORMAT JSON"))
		assert.strictEqual(sent, "SELECT 1\nSETTINGS max_execution_time=15\nFORMAT JSON")
	})

	it("does not add a format the executor left off", async () => {
		const sent = await captureSql(parseStatement("SELECT 1"))
		assert.strictEqual(sent, "SELECT 1")
	})

	it("leaves a nested FORMAT alone", async () => {
		const sent = await captureSql(parseStatement("SELECT * FROM (SELECT 1 FORMAT JSON) AS x"))
		assert.strictEqual(sent, "SELECT * FROM (SELECT 1 FORMAT JSON) AS x")
	})
})

describe("Tinybird response decoding", () => {
	const tbConfig = { kind: "tinybird" as const, host: "https://api.tinybird.co", token: "tok" }
	const statement = parseStatement("SELECT 1 FORMAT JSON")

	// A successful (2xx) query that matches zero rows can come back with an empty
	// body. That is zero rows, so alert rules (and every compiledQuery caller) hit
	// the no-data path instead of surfacing a spurious WarehouseClientError.
	it.effect("treats an empty 2xx body as zero rows", () =>
		Effect.gen(function* () {
			const client = makeTinybirdTestClient(tbConfig, async () => new Response("", { status: 200 }))
			assert.deepStrictEqual((yield* client.sql(statement)).data, [])
		}),
	)

	it.effect("reports an HTML error page as a protocol failure, not zero rows", () =>
		Effect.gen(function* () {
			const client = makeTinybirdTestClient(
				tbConfig,
				async () => new Response("<html>upstream</html>", { status: 200 }),
			)
			const error = yield* Effect.flip(client.sql(statement))
			assert.instanceOf(error, WarehouseDriverError)
			assert.strictEqual(error.reason, "protocol")
		}),
	)

	it.effect("lifts the JSON error field and the HTTP status off a rejected query", () =>
		Effect.gen(function* () {
			const client = makeTinybirdTestClient(
				tbConfig,
				async () =>
					new Response(JSON.stringify({ error: "invalid authentication token" }), { status: 403 }),
			)
			const error = yield* Effect.flip(client.sql(statement))
			assert.instanceOf(error, WarehouseDriverError)
			const driver = error
			assert.strictEqual(driver.reason, "server")
			assert.strictEqual(driver.status, 403)
			assert.strictEqual(driver.message, "invalid authentication token")
		}),
	)

	it.effect("keeps a non-JSON error body with its status", () =>
		Effect.gen(function* () {
			const client = makeTinybirdTestClient(
				tbConfig,
				async () => new Response("<html>502 Bad Gateway</html>", { status: 502 }),
			)
			const error = yield* Effect.flip(client.sql(statement))
			assert.instanceOf(error, WarehouseDriverError)
			const driver = error
			assert.strictEqual(driver.status, 502)
			assert.match(driver.message, /^Request failed with status 502: /)
		}),
	)

	it.effect("keeps the first 16 KiB of an oversized error body instead of dropping it", () =>
		Effect.gen(function* () {
			const client = makeTinybirdTestClient(
				tbConfig,
				async () => new Response(`access denied ${Str.repeat(32 * 1024)("x")}`, { status: 403 }),
			)
			const error = yield* Effect.flip(client.sql(statement))
			assert.instanceOf(error, WarehouseDriverError)
			const driver = error
			assert.strictEqual(driver.status, 403)
			assert.match(driver.message, /^Request failed with status 403: access denied/)
			assert.strictEqual(String(driver.cause).length, 16 * 1024)
		}),
	)
})
