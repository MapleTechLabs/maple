import { assert, describe, it } from "@effect/vitest"
import { runSuite } from "@maple/query-engine/benchmark"
import { Array as Arr, Effect, Redacted } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { makeTinybirdTransport, tinybirdSettings } from "./tinybird-transport"

const target = { host: "https://tinybird.test", token: Redacted.make("secret-token") }
const STATISTICS = `{"elapsed_ns":"250000000","read_rows":"8192","read_bytes":"4096","result_rows":"2"}`

/** Answers each request with the next body, and records the SQL and the headers it was sent. */
const client = (
	bodies: ReadonlyArray<string>,
	sent: Array<Readonly<{ url: string; sql: string; authorization: string | undefined }>>,
	init: ResponseInit = { headers: { "x-db-statistics": STATISTICS, "x-request-id": "req_1" } },
) =>
	HttpClient.make((request) =>
		Effect.sync(() => {
			const body = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : ""
			sent.push({ url: request.url, sql: body, authorization: request.headers.authorization })
			const text = bodies[(sent.length - 1) % bodies.length] ?? ""
			return HttpClientResponse.fromWeb(request, new Response(text, init))
		}),
	)

const sample = {
	id: "users/list",
	fingerprint: "f1",
	context: "usersList",
	profile: "list",
	sampleSql: "SELECT userId FROM users FORMAT JSON",
}

const run = (http: HttpClient.HttpClient, verifyResults = false) =>
	Effect.gen(function* () {
		const transport = yield* makeTinybirdTransport(target, { timeoutSeconds: 10, verifyResults })
		return yield* runSuite(
			transport,
			{ source: "test", samples: [sample] },
			{ runs: 2, warmup: 0, settings: tinybirdSettings({ timeoutSeconds: 10 }), verifyResults },
		)
	}).pipe(Effect.provideService(HttpClient.HttpClient, http))

describe("the Tinybird benchmark transport", () => {
	it.effect("reads elapsed time, rows and bytes from the statistics header", () =>
		Effect.gen(function* () {
			const sent: Parameters<typeof client>[1] = []
			const { results, warnings } = yield* run(client(["{}"], sent))
			const aggregates = results[0]?.aggregates
			assert.strictEqual(aggregates?.meanServerMs, 250)
			assert.strictEqual(aggregates?.meanReadRows, 8192)
			assert.strictEqual(aggregates?.meanReadBytes, 4096)
			assert.isNull(aggregates?.meanMemoryUsage)
			assert.isTrue(Arr.some(warnings, (warning) => warning.includes("no query log")))
			assert.strictEqual(sent[0]?.url, "https://tinybird.test/v0/sql")
			assert.strictEqual(sent[0]?.authorization, "Bearer secret-token")
			assert.include(sent[0]?.sql ?? "", "use_query_cache=0")
			// Tinybird answers 403 to any query log setting.
			assert.notInclude(sent[0]?.sql ?? "", "log_queries")
		}),
	)

	it.effect("hashes rows alike in any row or column order, and apart when a value changes", () =>
		Effect.gen(function* () {
			const hashes = (bodies: ReadonlyArray<string>) =>
				run(client(bodies, []), true).pipe(
					Effect.map(
						({ results }) => new Set(Arr.map(results[0]?.runs ?? [], (r) => r.resultHash)),
					),
				)
			assert.strictEqual((yield* hashes([`{"u":"a"}\n{"u":"b"}\n`, `{"u":"b"}\n{"u":"a"}\n`])).size, 1)
			assert.strictEqual((yield* hashes([`{"u":"a"}\n`, `{"u":"c"}\n`])).size, 2)
			assert.strictEqual((yield* hashes([`{"u":"a 1","n":[-1.5]}`, `{"n":[-1.5],"u":"a 1"}`])).size, 1)
			// Past 2^53, where a parsed number would round both to the same value.
			assert.strictEqual((yield* hashes([`{"n":9007199254740993}`, `{"n":9007199254740992}`])).size, 2)
		}),
	)

	it.effect("asks for one row per line when it hashes them", () =>
		Effect.gen(function* () {
			const sent: Parameters<typeof client>[1] = []
			yield* run(client([`{"u":"a"}`], sent), true)
			assert.match(sent[0]?.sql ?? "", /FORMAT JSONEachRow$/)
		}),
	)

	it.effect("fails the case on a refused query, without the token", () =>
		Effect.gen(function* () {
			const { results } = yield* run(client(["restricted"], [], { status: 403 }))
			assert.strictEqual(results[0]?.error, "Tinybird 403: restricted")
			assert.deepStrictEqual(results[0]?.runs, [])
		}),
	)

	it.effect("fails the case when the answer carries no statistics", () =>
		Effect.gen(function* () {
			const { results } = yield* run(client(["{}"], [], { status: 200 }))
			assert.include(results[0]?.error ?? "", "x-db-statistics")
		}),
	)
})
