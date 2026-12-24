// The gateway keeps every error span and samples the rest, so each read must weigh both, on the real
// ClickHouse engine (chDB): 1 error beside 9 kept spans that stand for 99 is 1%, not 10%.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CH } from "@maple/query-engine"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { OrgId } from "@maple/domain"
import { DateTime, Array as Arr, Schema, String as Str } from "effect"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = OrgId.make("org_sampled")
const HOUR_MS = 3_600_000
const START_MS = Math.floor(DateTime.nowUnsafe().epochMilliseconds / HOUR_MS) * HOUR_MS - 4 * HOUR_MS
const chDateTime = (ms: number): string =>
	Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))

const decodeRow = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ errorRate: Schema.Finite, bucket: Schema.String })),
)

const decodeValue = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ value: Schema.Finite })))
const decodeRoute = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ spanCount: Schema.Finite, errorCount: Schema.Finite })),
)

describeWithChdb("sampled error rate on chDB", () => {
	let root: string
	let db: Chdb

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-sampled-error-rate-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		const span = (hour: number, index: number) => {
			const isError = index === 0
			return `('${ORG}', '${chDateTime(START_MS + hour * HOUR_MS + index * 60_000)}', 't${hour}-${index}', 's${hour}-${index}', '', 'GET', 'Server', 'api', '${isError ? "Error" : "Ok"}', map(), map('http.route', '/orders', 'SampleRate', '${isError ? 1 : 11}'))`
		}
		const spans = Arr.flatMap(Arr.range(0, 2), (hour) =>
			Arr.map(Arr.range(0, 9), (index) => span(hour, index)),
		)
		db.exec(
			`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, StatusCode, ResourceAttributes, SpanAttributes) VALUES ${Arr.join(spans, ", ")}`,
		)
	})

	afterAll(() => {
		db?.close()
		if (root) rmSync(root, { recursive: true, force: true })
	})

	const read = (sql: string) =>
		Arr.filter(Str.split("\n")(db.query(normalizeSqlForClickHouseClient(sql))), Str.isNonEmpty)
	const window = {
		orgId: ORG,
		startTime: chDateTime(START_MS),
		endTime: chDateTime(START_MS + 3 * HOUR_MS - 1000),
	}

	const errorRates = (opts: { readonly rootOnly?: boolean; readonly allMetrics?: boolean }) => {
		const { sql } = CH.compileUnsafe(
			CH.tracesTimeseriesQuery({
				metric: "error_rate",
				needsSampling: false,
				...opts,
				bucketSeconds: 3600,
			}),
			{ ...window, bucketSeconds: 3600 },
		)
		return Arr.map(read(sql), (line) => decodeRow(line).errorRate)
	}

	test("every route draws the estimated rate", () => {
		const expected = 1 / (1 + 9 * 11)
		// `allMetrics` over entry spans is what the services pages read, from the overview rollups.
		for (const opts of [{ rootOnly: true, allMetrics: true }, { rootOnly: true }, {}]) {
			const rates = errorRates(opts)
			expect(rates).toHaveLength(3)
			for (const rate of rates) expect(rate).toBeCloseTo(expected, 9)
		}
	})

	test("top operations and route usage count requests, not stored spans", () => {
		const valueOf = (sql: string) => Arr.map(read(sql), (line) => decodeValue(line).value)
		const expected = { count: 300, error_rate: 0.01 } as const
		for (const metric of ["count", "error_rate"] as const) {
			const rollup = CH.topOperationsRollupQuery({ metric, serviceName: "api" })
			const raw = CH.topOperationsQuery({ metric })
			for (const sql of [
				CH.compileUnsafe(rollup, window).sql,
				CH.compileUnsafe(raw, { ...window, serviceName: "api" }).sql,
			]) {
				const values = valueOf(sql)
				expect(values).toHaveLength(1)
				expect(values[0]).toBeCloseTo(expected[metric], 9)
			}
		}
		const routes = read(CH.compileUnsafe(CH.routeUsageQuery({}), window).sql)
		expect(Arr.map(routes, (line) => decodeRoute(line))).toEqual([{ spanCount: 300, errorCount: 3 }])
	})
})
