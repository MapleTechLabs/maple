import { assert, describe, it } from "@effect/vitest"
import { Effect, String as Str } from "effect"
import { OrgId } from "@maple/domain"
import { WarehouseSchemaDriftError } from "@maple/domain/http/warehouse-errors"
import { compiledQueryOf } from "../execution/compiled-input"
import { metricTemporality } from "./metric-temporality"
import { WarehouseExecutor, type WarehouseExecutorApi } from "./WarehouseExecutor"

const timeRange = { startTime: "2026-04-01 00:00:00", endTime: "2026-04-02 00:00:00" }

type Rows = ReadonlyArray<Record<string, unknown>>

const catalogRow = (temporalities: number, temporalityUnknown: number) => ({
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
})

/** Answers the catalog read and the raw read, recording which ran. */
const executor = (
	reads: Array<"catalog" | "raw">,
	answers: { readonly catalog: Rows | "missing column"; readonly raw?: Rows },
): WarehouseExecutorApi => ({
	orgId: OrgId.make("org_test"),
	compiledQuery: (compiled) => {
		const query = compiledQueryOf(compiled)
		const catalog = Str.includes("FROM metric_catalog")(query.sql)
		reads.push(catalog ? "catalog" : "raw")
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
) =>
	metricTemporality({ metricName: "jobs.processed", metricType, timeRange }).pipe(
		Effect.provideService(WarehouseExecutor, executor(reads, answers)),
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
				catalog: [catalogRow(2, 1)],
				raw: [{ temporalities: 1 }],
			})
			assert.deepStrictEqual(result, { temporalities: ["delta", "cumulative"], source: "raw" })
			assert.deepStrictEqual(reads, ["catalog", "raw"])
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
