import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Number as Num, String as Str } from "effect"
import { OrgId } from "@maple/domain"
import { WarehouseSchemaDriftError } from "@maple/domain/http/warehouse-errors"
import { compiledQueryOf } from "../execution/compiled-input"
import { listMetricsWithTemporality, metricTemporality } from "./metric-temporality"
import { WarehouseExecutor, type WarehouseExecutorApi } from "./WarehouseExecutor"

const timeRange = { startTime: "2026-04-01 00:00:00", endTime: "2026-04-02 00:00:00" }

type Rows = ReadonlyArray<Record<string, unknown>>

/** 2026-04-01 01:00:00 UTC, an hour of the window, in epoch seconds. */
const HOUR_ONE_SEC = 1_775_005_200
const HOUR_SEC = 3600

/** A catalog row; `unknown` is the first and last hour (epoch seconds) that names no temporality. */
const catalogRow = (
	temporalities: number,
	temporalityUnknown: number,
	unknown: readonly [fromSec: number, toSec: number] = [0, 0],
) => ({
	metricName: "jobs.processed",
	metricType: "sum",
	serviceName: "api",
	metricDescription: "",
	metricUnit: "",
	dataPointCount: 10,
	firstSeen: "2026-04-01 01:00:00",
	lastSeen: "2026-04-01 02:00:00",
	isMonotonic: 1,
	temporalities,
	temporalityUnknown,
	unknownFromSec: unknown[0],
	unknownToSec: unknown[1],
})

/** Answers the catalog read and the raw read, recording which ran and the raw read's statement. */
const executor = (
	reads: Array<"catalog" | "raw">,
	answers: { readonly catalog: Rows | "missing column"; readonly raw?: Rows },
	rawSql: Array<string> = [],
): WarehouseExecutorApi => ({
	orgId: OrgId.make("org_test"),
	compiledQuery: (compiled) => {
		const query = compiledQueryOf(compiled)
		const catalog = Str.includes("FROM metric_catalog")(query.sql)
		reads.push(catalog ? "catalog" : "raw")
		if (!catalog) rawSql.push(query.sql)
		if (catalog && answers.catalog === "missing column") {
			return Effect.fail(
				new WarehouseSchemaDriftError({
					message: "Missing columns: 'Temporalities' while processing query",
					pipeName: "metricTemporality",
				}),
			)
		}
		const rows = catalog ? answers.catalog : (answers.raw ?? [])
		return query.decodeRows(rows === "missing column" ? [] : rows).pipe(Effect.orDie)
	},
	compiledQueryFirst: (compiled) => compiledQueryOf(compiled).decodeFirstRow([]).pipe(Effect.orDie),
	query: () => Effect.succeed({ data: [] }),
})

const read = (
	reads: Array<"catalog" | "raw">,
	answers: Parameters<typeof executor>[1],
	metricType: "sum" | "gauge" = "sum",
	rawSql: Array<string> = [],
) =>
	metricTemporality({ metricName: "jobs.processed", metricType, timeRange }).pipe(
		Effect.provideService(WarehouseExecutor, executor(reads, answers, rawSql)),
	)

describe("metricTemporality", () => {
	it.effect("answers from the catalog alone when every hour names its temporality", () =>
		Effect.gen(function* () {
			const reads: Array<"catalog" | "raw"> = []
			// Two services of one metric, one delta and one cumulative.
			const result = yield* read(reads, { catalog: [catalogRow(1, 0), catalogRow(2, 0)] })
			assert.deepStrictEqual(result, { temporalities: ["delta", "cumulative"], source: "catalog" })
			assert.deepStrictEqual(reads, ["catalog"])
		}),
	)

	it.effect("adds the raw points when an hour in range was written before the column", () =>
		Effect.gen(function* () {
			const reads: Array<"catalog" | "raw"> = []
			const result = yield* read(reads, {
				catalog: [catalogRow(2, 1, [HOUR_ONE_SEC, HOUR_ONE_SEC])],
				raw: [{ temporalities: 1 }],
			})
			assert.deepStrictEqual(result, { temporalities: ["delta", "cumulative"], source: "raw" })
			assert.deepStrictEqual(reads, ["catalog", "raw"])
		}),
	)

	it.effect("reads raw points of the unknown hours only, not of the whole window", () =>
		Effect.gen(function* () {
			const rawSql: Array<string> = []
			// Two services: one names every hour, the other misses hours one and three of the day.
			const lastUnknown = Num.sum(HOUR_ONE_SEC, Num.multiply(2, HOUR_SEC))
			yield* read(
				[],
				{
					catalog: [catalogRow(2, 0), catalogRow(2, 1, [HOUR_ONE_SEC, lastUnknown])],
					raw: [{ temporalities: 2 }],
				},
				"sum",
				rawSql,
			)
			assert.strictEqual(rawSql.length, 1)
			const [sql = ""] = rawSql
			// From the first unknown hour to the end of the last one, across the services.
			assert.include(sql, `metrics_sum.TimeUnix >= fromUnixTimestamp(${HOUR_ONE_SEC})`)
			assert.include(sql, `metrics_sum.TimeUnix < fromUnixTimestamp(${Num.sum(lastUnknown, HOUR_SEC)})`)
		}),
	)

	it.effect("reads the whole window when the catalog lists nothing to bound it by", () =>
		Effect.gen(function* () {
			const rawSql: Array<string> = []
			yield* read([], { catalog: [], raw: [] }, "sum", rawSql)
			assert.strictEqual(rawSql.length, 1)
			assert.notInclude(rawSql[0] ?? "", "fromUnixTimestamp(")
		}),
	)

	it.effect("reads the whole window when the catalog answer is cut off at its row limit", () =>
		Effect.gen(function* () {
			const reads: Array<"catalog" | "raw"> = []
			const rawSql: Array<string> = []
			// 500 services that all name delta: a service past the limit may report cumulative.
			const result = yield* read(
				reads,
				{ catalog: Arr.makeBy(500, () => catalogRow(1, 0)), raw: [{ temporalities: 3 }] },
				"sum",
				rawSql,
			)
			assert.deepStrictEqual(result, { temporalities: ["delta", "cumulative"], source: "raw" })
			assert.deepStrictEqual(reads, ["catalog", "raw"])
			assert.notInclude(rawSql[0] ?? "", "fromUnixTimestamp(")
		}),
	)

	it.effect("reads the raw points on a cluster whose catalog has no such column, or no such metric", () =>
		Effect.gen(function* () {
			const reads: Array<"catalog" | "raw"> = []
			const drifted = yield* read(reads, { catalog: "missing column", raw: [{ temporalities: 2 }] })
			assert.deepStrictEqual(drifted, { temporalities: ["cumulative"], source: "raw" })
			const unlisted = yield* read(reads, { catalog: [], raw: [{ temporalities: 0 }] })
			assert.deepStrictEqual(unlisted, { temporalities: [], source: "raw" })
			assert.deepStrictEqual(reads, ["catalog", "raw", "catalog", "raw"])
		}),
	)

	it.effect("reads nothing for a gauge, which has no temporality", () =>
		Effect.gen(function* () {
			const reads: Array<"catalog" | "raw"> = []
			const result = yield* read(reads, { catalog: [] }, "gauge")
			assert.deepStrictEqual(result, { temporalities: [], source: "catalog" })
			assert.deepStrictEqual(reads, [])
		}),
	)
})

/** A catalog row as a cluster without the column returns it. */
const PLAIN_ROW = {
	metricName: "jobs.processed",
	metricType: "sum",
	serviceName: "api",
	metricDescription: "",
	metricUnit: "",
	dataPointCount: 10,
	firstSeen: "2026-04-01 01:00:00",
	lastSeen: "2026-04-01 02:00:00",
	isMonotonic: 1,
}

describe("listMetricsWithTemporality", () => {
	/** A catalog that answers `rows`, or one without the column: only a read naming it fails there. */
	const list = (rows: Rows | "missing column", sql: Array<string>) =>
		listMetricsWithTemporality({ timeRange, search: "jobs", limit: 25 }).pipe(
			Effect.provideService(WarehouseExecutor, {
				...executor([], { catalog: [] }),
				compiledQuery: (compiled) => {
					const query = compiledQueryOf(compiled)
					sql.push(query.sql)
					if (rows === "missing column" && Str.includes("Temporalities")(query.sql)) {
						return Effect.fail(
							new WarehouseSchemaDriftError({
								message: "Missing columns: 'Temporalities' while processing query",
								pipeName: "listMetricsWithTemporality",
							}),
						)
					}
					return query.decodeRows(rows === "missing column" ? [PLAIN_ROW] : rows).pipe(Effect.orDie)
				},
			}),
		)

	it.effect("names each row's temporalities from the catalog's mask, and none for a mask of 0", () =>
		Effect.gen(function* () {
			const sql: Array<string> = []
			const rows = yield* list(
				[catalogRow(2, 0), catalogRow(3, 0), catalogRow(1, 1), catalogRow(0, 1)],
				sql,
			)
			assert.deepStrictEqual(
				Arr.map(rows, (row) => row.temporalities),
				[["cumulative"], ["delta", "cumulative"], ["delta"], []],
			)
			assert.strictEqual(rows[0]?.metricName, "jobs.processed")
			// One catalog read, with the caller's filters: a list reads no raw points.
			assert.strictEqual(sql.length, 1)
			assert.include(sql[0], "groupBitOr(Temporalities)")
			assert.include(sql[0], "ILIKE '%jobs%'")
			assert.include(sql[0], "LIMIT 25")
		}),
	)

	it.effect("lists the metrics without a temporality on a cluster whose catalog has no such column", () =>
		Effect.gen(function* () {
			const sql: Array<string> = []
			const rows = yield* list("missing column", sql)
			assert.deepStrictEqual(
				Arr.map(rows, (row) => [row.metricName, row.temporalities]),
				[["jobs.processed", []]],
			)
			// The read without the column ran second, with the same filters.
			assert.strictEqual(sql.length, 2)
			assert.include(sql[0], "Temporalities")
			assert.notInclude(sql[1], "Temporalities")
			assert.include(sql[1], "ILIKE '%jobs%'")
		}),
	)
})
