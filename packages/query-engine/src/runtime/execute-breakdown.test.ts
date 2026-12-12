import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema, Array as Arr, String as Str } from "effect"
import { ServiceName } from "@maple/domain"
import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import { QueryEngineValidationError } from "@maple/domain/http/query-engine"
import { WarehouseUpstreamError } from "@maple/domain/http/warehouse-errors"
import { makeQueryEngineExecute } from "./query-engine"
import { tenant, makeWarehouseStub } from "./runtime-test-support"

describe("raw breakdown span budget", () => {
	// Four days, span-name grouping: not servable from the entry-span rollup.
	const spanNameBreakdown = new QueryEngineExecuteRequest({
		startTime: "2026-01-01 00:00:00",
		endTime: "2026-01-05 00:00:00",
		query: {
			kind: "breakdown",
			source: "traces",
			metric: "count",
			groupBy: "span_name",
			filters: { serviceName: ServiceName.make("checkout") },
		},
	})

	const stubWithVolume = (
		volume: Effect.Effect<ReadonlyArray<Record<string, unknown>>, WarehouseUpstreamError>,
	) => {
		const ran: Array<string> = []
		const execute = makeQueryEngineExecute(
			makeWarehouseStub({
				sqlQuery: (_tenant, sql) => {
					if (Str.includes("FROM service_usage")(sql)) return volume
					ran.push(sql)
					return Effect.succeed([])
				},
			}),
		)
		return { execute, ran }
	}

	it.effect("refuses a breakdown whose services hold more spans than the budget, before scanning", () =>
		Effect.gen(function* () {
			// Only checkout counts: the other service is outside the filter. 64-bit
			// sums may arrive as JSON strings.
			const { execute, ran } = stubWithVolume(
				Effect.succeed([
					{
						serviceName: "checkout",
						spanCount: "300000000",
						firstHourSpanCount: "0",
						lastHourSpanCount: "0",
					},
					{
						serviceName: "ingest",
						spanCount: "5000000000",
						firstHourSpanCount: "0",
						lastHourSpanCount: "0",
					},
				]),
			)

			const failure = yield* Effect.flip(execute(tenant, spanNameBreakdown))

			assert.ok(Schema.is(QueryEngineValidationError)(failure))
			assert.include(Arr.join(failure.details, "\n"), "Narrow the time range to 64 hours or less")
			assert.deepStrictEqual(ran, [])
		}),
	)

	it.effect("runs a breakdown whose services fit the budget even when the org does not", () =>
		Effect.gen(function* () {
			const { execute, ran } = stubWithVolume(
				Effect.succeed([
					{
						serviceName: "checkout",
						spanCount: "50000000",
						firstHourSpanCount: "0",
						lastHourSpanCount: "0",
					},
					{
						serviceName: "ingest",
						spanCount: "5000000000",
						firstHourSpanCount: "0",
						lastHourSpanCount: "0",
					},
				]),
			)

			yield* execute(tenant, spanNameBreakdown)

			assert.strictEqual(ran.length, 1)
			assert.include(ran[0] ?? "", "FROM traces")
		}),
	)

	it.effect("runs the breakdown when the span estimate fails", () =>
		Effect.gen(function* () {
			const { execute, ran } = stubWithVolume(
				Effect.fail(
					new WarehouseUpstreamError({
						pipeName: "breakdownSpanEstimate",
						message: "temporary failure",
						upstreamStatus: 503,
					}),
				),
			)

			yield* execute(tenant, spanNameBreakdown)

			assert.strictEqual(ran.length, 1)
		}),
	)
})
