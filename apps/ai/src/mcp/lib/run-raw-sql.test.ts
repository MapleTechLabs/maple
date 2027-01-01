import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { MAX_RAW_SQL_RESULT_ROWS, type TenantContext } from "@maple/domain/http"
import { RawSqlValidationError } from "@maple/domain/http/warehouse-errors"
import { computeBucketSecondsForRange } from "@maple/query-engine"
import { RAW_SQL_ROW_CAP_MESSAGE } from "@maple/query-engine/runtime/raw-sql"
import { runRawSql } from "./run-raw-sql"
import {
	WarehouseQueryService,
	type WarehouseQueryServiceApi,
} from "@maple/backend-core/warehouse/WarehouseQueryService"
import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"

const tenant = { orgId: "org_test" } as TenantContext

const makeStub = (
	rows: ReadonlyArray<Record<string, unknown>>,
	// Records what the call passed, undefined included.
	captured?: { sql?: string; profile?: string | undefined; context?: string | undefined },
): WarehouseQueryServiceApi =>
	makeWarehouseServiceStub({
		rawSqlQuery: (_t, sql, options) => {
			if (captured) {
				captured.sql = sql
				captured.profile = options?.profile
				captured.context = options?.context
			}
			// The warehouse drivers enforce the row cap on every raw read.
			return rows.length > MAX_RAW_SQL_RESULT_ROWS
				? Effect.fail(
						new RawSqlValidationError({
							code: "ResourceLimit",
							message: RAW_SQL_ROW_CAP_MESSAGE,
						}),
					)
				: Effect.succeed(rows)
		},
	})

// `runRawSql` records `telemetry.sql_executed` on every path, rejections
// included, so the audit service is part of every harness here — the in-memory
// one, since what is asserted below is the SQL, not the audit row.
const provide = (stub: WarehouseQueryServiceApi) =>
	Layer.merge(Layer.succeed(WarehouseQueryService, stub), AuditLogService.layerMemory)

const range = { startTime: "2026-04-01 00:00:00", endTime: "2026-04-01 01:00:00" }

describe("runRawSql", () => {
	it.effect("expands macros and returns rows + column metadata", () =>
		Effect.gen(function* () {
			const captured: {
				sql?: string
				profile?: string
				context?: string
			} = {} satisfies {
				sql?: string
				profile?: string
				context?: string
			}
			const result = yield* runRawSql({
				tenant,
				sql: "SELECT ServiceName, count() AS c FROM traces WHERE $__orgFilter GROUP BY ServiceName",
				...range,
				granularitySeconds: 60,
			}).pipe(Effect.provide(provide(makeStub([{ ServiceName: "api", c: 3 }], captured))))

			// $__orgFilter expanded to the scoped predicate before execution.
			assert.include(captured.sql ?? "", "OrgId = 'org_test'")
			assert.strictEqual(captured.profile, "rawInteractive")
			assert.strictEqual(captured.context, "mcp.run_sql")
			assert.strictEqual(result.rowCount, 1)
			assert.deepStrictEqual([...result.columns], ["ServiceName", "c"])
		}),
	)

	it.effect("fails with RawSqlValidationError when $__orgFilter is missing", () =>
		Effect.gen(function* () {
			const exit = yield* runRawSql({
				tenant,
				sql: "SELECT count() FROM traces",
				...range,
				granularitySeconds: 60,
			}).pipe(Effect.provide(provide(makeStub([]))), Effect.exit)

			assert.isTrue(exit._tag === "Failure")
			if (exit._tag === "Failure") {
				const err = exit.cause
				assert.include(JSON.stringify(err), "MissingOrgFilter")
			}
		}),
	)

	it.effect("rejects DDL/DML keywords", () =>
		Effect.gen(function* () {
			const exit = yield* runRawSql({
				tenant,
				sql: "DROP TABLE traces WHERE $__orgFilter",
				...range,
				granularitySeconds: 60,
			}).pipe(Effect.provide(provide(makeStub([]))), Effect.exit)

			assert.isTrue(exit._tag === "Failure")
		}),
	)

	it.effect("rejects results above the hard row cap", () =>
		Effect.gen(function* () {
			const rows = Array.from({ length: MAX_RAW_SQL_RESULT_ROWS + 1 }, (_, value) => ({ value }))
			const exit = yield* runRawSql({
				tenant,
				sql: "SELECT value FROM traces WHERE $__orgFilter",
				...range,
				granularitySeconds: 60,
			}).pipe(Effect.provide(provide(makeStub(rows))), Effect.exit)

			assert.isTrue(exit._tag === "Failure")
			assert.include(JSON.stringify(exit), "ResourceLimit")
		}),
	)
})

describe("runRawSql without a granularity", () => {
	const bucketFor = (startTime: string, endTime: string) =>
		runRawSql({
			tenant,
			sql: "SELECT $__interval_s AS s FROM traces WHERE $__orgFilter",
			startTime,
			endTime,
		}).pipe(
			Effect.map((result) => result.granularitySeconds),
			Effect.provide(provide(makeStub([]))),
		)

	it.effect("uses the signed-in raw-SQL policy: 300s floor, coarser for long windows", () =>
		Effect.gen(function* () {
			const short = yield* bucketFor("2026-04-01 00:00:00", "2026-04-01 00:05:00")
			const long = yield* bucketFor("2026-04-01 00:00:00", "2026-04-08 00:00:00")
			assert.strictEqual(short, 300)
			assert.strictEqual(
				long,
				computeBucketSecondsForRange("2026-04-01 00:00:00", "2026-04-08 00:00:00", "rawSql"),
			)
			assert.isTrue(short < long)
		}),
	)
})
