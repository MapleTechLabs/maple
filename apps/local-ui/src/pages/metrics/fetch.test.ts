import { ceil, floor } from "@maple/math"
import { MAX_SPARKLINES_POINTS } from "@maple/query-client"
import { Array as Arr, Effect, Schema, String as Str } from "effect"
import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http"
import { describe, expect, it } from "vitest"
import { fetchSparklines } from "./fetch"

const QueryBody = Schema.Struct({ sql: Schema.String })
const decodeQueryBody = Schema.decodeUnknownSync(Schema.fromJsonString(QueryBody))

const extractSql = (request: HttpClientRequest.HttpClientRequest): string => {
	if (request.body._tag !== "Uint8Array") {
		throw new Error(`Expected Uint8Array request body, got ${request.body._tag}`)
	}
	return decodeQueryBody(new TextDecoder().decode(request.body.body)).sql
}

const extractBucketSeconds = (sql: string): number => {
	const match = /toStartOfInterval\([^,]+,\s*toIntervalSecond\((\d+)\)\)|INTERVAL\s+(\d+)\s+SECOND/iu.exec(
		sql,
	)
	const raw = match?.[1] ?? match?.[2]
	if (raw === undefined) {
		throw new Error(`Could not find bucketSeconds interval in compiled SQL:\n${sql}`)
	}
	return Number(raw)
}

const extractMetricNames = (sql: string): ReadonlyArray<string> => {
	const inMatch = /MetricName\s+IN\s*\(([^)]+)\)/iu.exec(sql)
	if (inMatch?.[1] !== undefined) {
		return Arr.map(Str.split(",")(inMatch[1]), (part) => Str.replace(/^'|'$/gu, "")(Str.trim(part)))
	}
	const eqMatch = /MetricName\s*=\s*'([^']+)'/iu.exec(sql)
	if (eqMatch?.[1] !== undefined) return [eqMatch[1]]
	throw new Error(`Could not find MetricName predicate in compiled SQL:\n${sql}`)
}

const THIRTY_DAYS_SECONDS = 30 * 86_400
const THIRTY_DAY_BOUNDS = {
	startTime: "2026-01-01 00:00:00.000",
	endTime: "2026-01-31 00:00:00.000",
} as const

const sixtyMetricNames = Arr.makeBy(60, (i) => `http.server.metric_${i}`)

const runWithFakeHttp = (bucketSeconds: number) => {
	const captured: Array<{ readonly bucketSeconds: number; readonly metricNames: ReadonlyArray<string> }> =
		[]
	const client = HttpClient.make((request) =>
		Effect.sync(() => {
			const sql = extractSql(request)
			const compiledBucketSeconds = extractBucketSeconds(sql)
			const metricNames = extractMetricNames(sql)
			captured.push({ bucketSeconds: compiledBucketSeconds, metricNames })
			const rows = Arr.map(metricNames, (metricName) => ({
				bucket: "2026-01-30 23:00:00.000",
				metricName,
				avgValue: 1.5,
				sumValue: 3,
				dataPointCount: 2,
			}))
			return HttpClientResponse.fromWeb(
				request,
				new Response(JSON.stringify(rows), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			)
		}),
	)
	return Effect.runPromise(
		fetchSparklines(
			[["gauge", [...sixtyMetricNames]]],
			THIRTY_DAY_BOUNDS,
			bucketSeconds,
			"http://127.0.0.1:4318",
		).pipe(Effect.provideService(HttpClient.HttpClient, client)),
	).then((sparklines) => ({ sparklines, captured }))
}

describe("fetchSparklines batching and coarsening", () => {
	it("splits 60 metrics over 30 days into batches whose worst-case rows stay under MAX_SPARKLINES_POINTS", async () => {
		const { sparklines, captured } = await runWithFakeHttp(3600)

		const expectedMaxBucketsPerMetric = ceil(THIRTY_DAYS_SECONDS / 3600) + 2
		const expectedBatchSize = floor(MAX_SPARKLINES_POINTS / expectedMaxBucketsPerMetric)

		expect(captured.length).toBe(ceil(sixtyMetricNames.length / expectedBatchSize))
		expect(Arr.map(captured, (c) => c.metricNames.length)).toEqual([13, 13, 13, 13, 8])
		for (const batch of captured) {
			expect(batch.bucketSeconds).toBe(3600)
			const maxRows = batch.metricNames.length * (ceil(THIRTY_DAYS_SECONDS / batch.bucketSeconds) + 2)
			expect(maxRows).toBeLessThanOrEqual(MAX_SPARKLINES_POINTS)
		}
		expect(Arr.map(sparklines, (s) => s.metricName).sort()).toEqual([...sixtyMetricNames].sort())
	})

	it("coarsens bucketSeconds when even one metric over 30 days would exceed MAX_SPARKLINES_POINTS", async () => {
		const { sparklines, captured } = await runWithFakeHttp(60)

		const expectedCoarsened = ceil(THIRTY_DAYS_SECONDS / (MAX_SPARKLINES_POINTS - 2))
		expect(expectedCoarsened).toBe(260)
		expect(captured.length).toBe(60)
		for (const batch of captured) {
			expect(batch.bucketSeconds).toBe(expectedCoarsened)
			expect(batch.metricNames.length).toBe(1)
			const maxRows = batch.metricNames.length * (ceil(THIRTY_DAYS_SECONDS / batch.bucketSeconds) + 2)
			expect(maxRows).toBeLessThanOrEqual(MAX_SPARKLINES_POINTS)
		}
		expect(Arr.map(sparklines, (s) => s.metricName).sort()).toEqual([...sixtyMetricNames].sort())
	})
})
