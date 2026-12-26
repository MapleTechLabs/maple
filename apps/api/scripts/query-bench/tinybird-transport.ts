// A benchmark transport over Tinybird's SQL API, for a query's cost on the managed warehouse's data.
// It reports elapsed time, rows and bytes; memory and ProfileEvents need `system.query_log`.
import { createHash } from "node:crypto"
import * as Bench from "@maple/query-engine/benchmark"
import {
	Array as Arr,
	BigInt,
	Clock,
	Effect,
	Number as Num,
	Option,
	Order,
	Redacted,
	Schema,
	String as Str,
} from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"

export interface TinybirdTarget {
	/** The API origin, without a trailing slash. */
	readonly host: string
	readonly token: Redacted.Redacted
}

export interface TinybirdTransportOptions {
	readonly timeoutSeconds: number
	readonly verifyResults: boolean
}

/** ClickHouse's own query summary, which the API passes through on every answer. */
const STATISTICS_HEADER = "x-db-statistics"
const Summary = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

/** The settings a run pins. The API refuses the query log's, so there are no logs to collect. */
export const tinybirdSettings = (options: {
	readonly timeoutSeconds: number
	readonly threads?: number
}): Readonly<Record<string, string>> => ({
	max_execution_time: String(options.timeoutSeconds),
	use_query_cache: "0",
	use_query_condition_cache: "0",
	...Option.match(Option.fromUndefinedOr(options.threads), {
		onNone: () => undefined,
		onSome: (threads) => ({ max_threads: String(threads) }),
	}),
})

const failed = (message: string) => new Bench.BenchmarkError({ message })

const JsonRow = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
const STRING_OR_NUMBER = /"(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*/g

/** One row with its keys sorted. Numbers keep their digits: parsed, two large ones could hash alike. */
const canonicalRow = (line: string) =>
	Schema.decodeEffect(JsonRow)(
		line.replace(STRING_OR_NUMBER, (token) => (token.startsWith('"') ? token : `{"$number":"${token}"}`)),
	).pipe(
		Effect.mapBoth({
			onSuccess: Bench.canonicalJson,
			onFailure: () => failed("Tinybird returned invalid JSONEachRow results."),
		}),
	)

/** A hash of the `JSONEachRow` rows the runner asks for; `unordered` rows hash the same in any order. */
const hashRows = Effect.fnUntraced(function* (body: string, results: "ordered" | "unordered") {
	const lines = Arr.filter(Str.split("\n")(Str.trim(body)), Str.isNonEmpty)
	const rows = yield* Effect.forEach(lines, canonicalRow)
	const canonical = results === "ordered" ? rows : Arr.sort(rows, Order.String)
	return `tinybird-rows-v1:${createHash("sha256").update(Arr.join(canonical, "\n")).digest("hex")}`
})

/** Runs each case as one read of `/v0/sql`, posted so a long statement fits. */
export const makeTinybirdTransport = Effect.fn("bench.tinybirdTransport")(function* (
	target: TinybirdTarget,
	options: TinybirdTransportOptions,
) {
	const http = yield* HttpClient.HttpClient
	const execute: Bench.BenchmarkTransport["execute"] = (sql, results) =>
		Effect.gen(function* () {
			const request = HttpClientRequest.post(`${target.host}/v0/sql`).pipe(
				HttpClientRequest.bearerToken(target.token),
				HttpClientRequest.bodyText(sql),
			)
			const startedAt = yield* Clock.currentTimeNanos
			const response = yield* http.execute(request)
			const body = yield* response.text
			const finishedAt = yield* Clock.currentTimeNanos
			if (response.status !== 200)
				return yield* failed(`Tinybird ${response.status}: ${Str.slice(0, 1_000)(body)}`)
			const summary = yield* Schema.decodeEffect(Summary)(
				response.headers[STATISTICS_HEADER] ?? "",
			).pipe(Effect.mapError(() => failed(`Tinybird sent no ${STATISTICS_HEADER} header.`)))
			const verify = results ?? (options.verifyResults ? "unordered" : "skip")
			const resultHash = verify === "skip" ? undefined : yield* hashRows(body, verify)
			return {
				queryId: response.headers["x-request-id"] ?? "",
				wallMs: Num.divideUnsafe(Number(BigInt.subtract(finishedAt, startedAt)), 1_000_000),
				summary,
				...(resultHash !== undefined && { resultHash }),
			}
		}).pipe(
			// The request carries the token, so a transport failure names only its kind.
			Effect.catchTag("HttpClientError", (error) =>
				Effect.fail(failed(`Tinybird request failed (${error.reason._tag}). Check TINYBIRD_HOST.`)),
			),
			Effect.timeoutOrElse({
				duration: `${Num.sum(options.timeoutSeconds, 5)} seconds`,
				orElse: () => Effect.fail(failed("Tinybird request timed out.")),
			}),
		)
	return {
		execute,
		collectLogs: () =>
			Effect.succeed({
				entries: [],
				warnings: ["Tinybird exposes no query log: memory and ProfileEvents are absent."],
			}),
	} satisfies Bench.BenchmarkTransport
})
