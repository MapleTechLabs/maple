import { assert, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { QueryEngineValidationError } from "@maple/domain/http/query-engine"
import { RawSqlValidationError } from "@maple/domain/http/warehouse-errors"
import { makeQueryEngineEvaluate, type AlertEvaluateRequest, type QueryEngineWarehouse } from "./query-engine"
import { tenant, makeWarehouseStub } from "./runtime-test-support"

const evaluate = (
	rawSqlQuery: QueryEngineWarehouse["rawSqlQuery"],
	sql = "SELECT value FROM otel_traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
	reducer: AlertEvaluateRequest["reducer"] = "identity",
) =>
	makeQueryEngineEvaluate(makeWarehouseStub({ rawSqlQuery }))(tenant, {
		startTime: "2026-01-01 00:00:00",
		endTime: "2026-01-01 00:05:00",
		source: { kind: "raw_sql", sql, windowMinutes: 5, intervalMinutes: 1 },
		reducer,
		sampleCountStrategy: null,
	})

it.effect("evaluate with a raw_sql source", () =>
	Effect.gen(function* () {
		{
			// translates raw warehouse limits once into the alert validation contract
			const message = "Raw SQL results may contain at most 5000000 encoded bytes"
			const failure = yield* Effect.flip(
				evaluate(() => Effect.fail(new RawSqlValidationError({ code: "ResourceLimit", message }))),
			)
			assert.ok(Schema.is(QueryEngineValidationError)(failure))
			assert.deepStrictEqual(failure.details, [message])
		}
		{
			// uses the alert profile and reduces each group with its full sample count
			const observations = yield* evaluate(
				(_tenant, _sql, options) => {
					assert.strictEqual(options.profile, "rawAlert")
					assert.strictEqual(options.context, "alertRawQuery")
					return Effect.succeed([
						{ group: "checkout", value: 10, samples: 4 },
						{ group: "checkout", value: 30, samples: 6 },
						{ group: "payments", value: 5, samples: 2 },
					])
				},
				"SELECT group, value, samples FROM otel_traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
				"max",
			)
			assert.sameDeepMembers(
				[...observations],
				[
					{ groupKey: "checkout", value: 30, sampleCount: 10, hasData: true },
					{ groupKey: "payments", value: 5, sampleCount: 2, hasData: true },
				],
			)
		}
		{
			// emits a single no-data observation when the query returns no rows
			const response = yield* evaluate(() => Effect.succeed([]))
			assert.deepStrictEqual(response, [
				{ groupKey: "all", value: null, sampleCount: 0, hasData: false },
			])
		}
		{
			// reports malformed rows before reducing them
			const error = yield* Effect.flip(
				evaluate(
					() => Effect.succeed([{ bucket: "2026-01-01 00:00:00", errors: 42 }]),
					"SELECT bucket, errors FROM otel_traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
				),
			)
			assert.ok(Schema.is(QueryEngineValidationError)(error))
			assert.strictEqual(error.message, "Invalid raw SQL alert query")
			assert.deepStrictEqual(error.details, ["Raw SQL alert queries must return a column named value."])
		}
		{
			// rejects SQL without $__orgFilter before calling the warehouse
			const error = yield* Effect.flip(
				evaluate(
					() => Effect.die(new Error("should not run")),
					"SELECT value FROM otel_traces WHERE $__timeFilter(Timestamp)",
				),
			)
			assert.ok(Schema.is(QueryEngineValidationError)(error))
			assert.include(error.details[0] ?? "", "$__orgFilter")
		}
	}),
)
