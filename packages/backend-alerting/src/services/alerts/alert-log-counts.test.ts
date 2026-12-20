import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Exit } from "effect"
import {
	OrgId,
	WarehouseQuotaExceededError,
	WarehouseInvalidSqlError,
	WarehouseUpstreamError,
} from "@maple/domain/http"
import { prepareRawSql } from "@maple/query-engine/runtime"
import { makeRecordingTracer, spansNamed } from "@maple/backend-testing/recording-tracer"
import { batchLogCounts } from "./alert-log-counts"

const endMs = Date.parse("2026-01-01T00:05:00Z")
const prefix = "SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp) AND "
const rule = (predicate: string) => ({
	signalType: "raw_query" as const,
	orgId: OrgId.make("org_counts"),
	rawQuerySql: prefix + predicate,
	windowMinutes: 5,
	evaluationIntervalMinutes: 1,
	slowedIntervalMinutes: null,
})
const api = rule(
	"ServiceName = 'api' AND LogAttributes['kind'] IN ('x', 'y') AND ResourceAttributes['env'] != 'dev'",
)
const jobs = rule("ServiceName = 'jobs' AND SeverityNumber >= 17 AND Body NOT IN ('x', 'y')")

describe("claimed log count batches", () => {
	it.effect("keeps literal predicates, checks both bounds and reads once across concurrent callers", () =>
		Effect.gen(function* () {
			{
				let calls = 0
				const reads = yield* batchLogCounts(
					[api, jobs, rule("ServiceName = 'web' AND Body LIKE 'failed%'")],
					endMs,
					{
						evaluate: (tenant, request) =>
							Effect.gen(function* () {
								calls++
								assert.strictEqual(tenant.orgId, api.orgId)
								if (request.source.kind !== "raw_sql")
									return yield* Effect.die("expected raw SQL")
								const prepared = yield* prepareRawSql({
									sql: request.source.sql,
									orgId: tenant.orgId,
									startTime: request.startTime,
									endTime: request.endTime,
									granularitySeconds: 300,
									workload: "alert",
									wholeRange: true,
								}).pipe(Effect.orDie)
								assert.include(prepared.sql, "OrgId = 'org_counts'")
								assert.include(
									prepared.sql,
									"Timestamp >= toDateTime('2026-01-01 00:00:00') AND Timestamp < toDateTime('2026-01-01 00:05:00')",
								)
								assert.include(
									prepared.sql,
									"countIf(ServiceName = 'api' AND LogAttributes['kind'] IN ('x', 'y') AND ResourceAttributes['env'] != 'dev')",
								)
								assert.include(prepared.sql, "ServiceName IN ('api', 'jobs', 'web')")
								yield* Effect.yieldNow
								return [
									{ groupKey: "1", value: 0, sampleCount: 1, hasData: true },
									{ groupKey: "0", value: 9, sampleCount: 1, hasData: true },
								]
							}),
					},
				)
				assert.strictEqual(calls, 0)
				const results = yield* Effect.all([...reads.values()], { concurrency: "unbounded" })
				assert.strictEqual(calls, 1)
				assert.deepStrictEqual(results, [
					[{ groupKey: "all", value: 9, sampleCount: 1, hasData: true }],
					[{ groupKey: "all", value: 0, sampleCount: 1, hasData: true }],
					undefined, // A missing slot must retry individually, never count as zero.
				])
			}
			{
				// retries ambiguous grouped results and keeps the engine's no-data sentinel
				const rows = Arr.map(["api", "jobs"], (name) => ({
					...api,
					rawQuerySql: `SELECT concat(LogAttributes['key'], ':', LogAttributes['kind']) AS group, count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp) AND ServiceName = '${name}' GROUP BY group`,
				}))
				for (const groupKey of ["all", "0", "7unknown"]) {
					const reads = yield* batchLogCounts(rows, endMs, {
						evaluate: () =>
							Effect.succeed([{ groupKey, value: 1, sampleCount: 1, hasData: true }]),
					})
					assert.deepStrictEqual(yield* Effect.all([...reads.values()]), [undefined, undefined])
				}
				const empty = [{ groupKey: "all", value: null, sampleCount: 0, hasData: false }]
				const reads = yield* batchLogCounts(rows, endMs, { evaluate: () => Effect.succeed(empty) })
				assert.deepStrictEqual(yield* Effect.all([...reads.values()]), [empty, empty])
			}
			{
				// never combines organizations, windows, budgets or arbitrary SQL
				const rows = [
					api,
					{ ...api, orgId: OrgId.make("another_org") },
					{ ...api, windowMinutes: 10 },
					{ ...api, evaluationIntervalMinutes: 5 },
					{ ...api, slowedIntervalMinutes: 10 },
					...Arr.map(
						[
							"ServiceName = 'api' OR 1 = 1",
							"ServiceName = 'api' AND rand() > 0",
							"ServiceName = 'api' AND LogAttributes['x'] IN (SELECT Body FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp))",
							"ServiceName = 'api' GROUP BY ServiceName",
							"ServiceName = 'api' -- AND Body = 'a'",
							"ServiceName = 'api' AND Body = 'a''b'",
							"ServiceName = 'api'; SELECT 1",
							"ServiceName = 'api' AND Body = 'x' AND Timestamp < now()",
						],
						rule,
					),
				]
				const reads = yield* batchLogCounts(rows, endMs, {
					evaluate: () => Effect.die("unexpected read"),
				})
				assert.strictEqual(reads.size, 0)
			}
		}),
	)

	for (const setting of ["max_execution_time", "max_memory_usage"] as const) {
		it.effect(`a combined ${setting} failure requests individual reads`, () =>
			Effect.gen(function* () {
				const reads = yield* batchLogCounts([api, jobs], endMs, {
					evaluate: () =>
						Effect.fail(
							new WarehouseQuotaExceededError({
								setting,
								message: "limit",
								pipeName: "rawSqlQuery",
							}),
						),
				})
				assert.deepStrictEqual(yield* Effect.all([...reads.values()]), [undefined, undefined])
			}),
		)
	}

	it.effect("falls back on rejected SQL but shares an outage without retrying each rule", () =>
		Effect.gen(function* () {
			const rejected = yield* batchLogCounts([api, jobs], endMs, {
				evaluate: () =>
					Effect.fail(
						new WarehouseInvalidSqlError({ message: "unsupported", pipeName: "rawSqlQuery" }),
					),
			})
			const { tracer, spans } = makeRecordingTracer()
			assert.deepStrictEqual(
				yield* Effect.all([...rejected.values()]).pipe(Effect.withTracer(tracer)),
				[undefined, undefined],
			)
			assert.deepStrictEqual(
				Arr.map(spansNamed(spans, "AlertsService.readLogCounts"), (span) =>
					span.attributes.get("maple.alert.log_count_fallback"),
				),
				["invalid_sql"],
			)
			let calls = 0
			const unavailable = yield* batchLogCounts([api, jobs], endMs, {
				evaluate: () => {
					calls++
					return Effect.fail(
						new WarehouseUpstreamError({
							message: "down",
							upstreamStatus: 503,
							pipeName: "rawSqlQuery",
						}),
					)
				},
			})
			const results = yield* Effect.forEach([...unavailable.values()], Effect.exit)
			assert.lengthOf(results, 2)
			assert.isTrue(Arr.every(results, Exit.isFailure))
			assert.strictEqual(calls, 1)
		}),
	)
})
