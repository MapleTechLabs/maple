import { assert, describe, it } from "@effect/vitest"
import { Effect, Array as Arr, String as Str } from "effect"
import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"

import { makeQueryEngineExecute } from "./query-engine"
import { tenant, makeWarehouseStub, makeTraceTimeseriesRow } from "./runtime-test-support"

describe("Registry query execution", () => {
	it.effect("executes log timeseries through its canonical definition", () =>
		Effect.gen(function* () {
			let context: string | undefined
			let profile: string | undefined
			let receivedSql = ""
			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: (_tenant, sql, options) => {
						receivedSql = sql
						context = options?.context
						profile = options?.profile
						return Effect.succeed([makeTraceTimeseriesRow({ count: 7 })])
					},
				}),
			)

			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "timeseries",
						source: "logs",
						metric: "count",
						groupBy: ["service"],
						bucketSeconds: 300,
					},
				}),
			)

			assert.strictEqual(context, "logsTimeseries")
			assert.strictEqual(profile, "aggregation")
			assert.include(receivedSql, "OrgId = 'org_test'")
			assert.deepStrictEqual(response.result, {
				kind: "timeseries",
				source: "logs",
				data: [
					{ bucket: "2026-01-01T00:00:00.000Z", series: { checkout: 7 } },
					{ bucket: "2026-01-01T00:05:00.000Z", series: {} },
				],
			})
		}),
	)

	it.effect("executes product-event timeseries and breakdowns through their definitions", () =>
		Effect.gen(function* () {
			const calls: Array<{ context: string | undefined; profile: string | undefined; sql: string }> = []
			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: (_tenant, sql, options) => {
						calls.push({ context: options?.context, profile: options?.profile, sql })
						return Effect.succeed(
							Str.includes("AS bucket")(sql)
								? [
										{
											bucket: "2026-01-01 00:00:00",
											groupName: "signup_completed",
											value: 3,
											eventCount: 5,
										},
									]
								: [{ name: "/pricing", value: 12 }],
						)
					},
				}),
			)

			const series = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "timeseries",
						source: "product_events",
						metric: "persons",
						groupBy: ["event_name"],
						filters: { eventNames: ["signup_completed"], country: "DE" },
						bucketSeconds: 300,
					},
				}),
			)
			assert.deepStrictEqual(series.result, {
				kind: "timeseries",
				source: "product_events",
				data: [
					{ bucket: "2026-01-01T00:00:00.000Z", series: { signup_completed: 3 } },
					{ bucket: "2026-01-01T00:05:00.000Z", series: {} },
				],
			})

			const breakdown = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "breakdown",
						source: "product_events",
						metric: "sessions",
						groupBy: "page_path",
						filters: { hosts: ["maple.dev"] },
						limit: 5,
					},
				}),
			)
			assert.deepStrictEqual(breakdown.result, {
				kind: "breakdown",
				source: "product_events",
				data: [{ name: "/pricing", value: 12 }],
			})

			assert.deepStrictEqual(
				Arr.map(calls, (call) => [call.context, call.profile]),
				[
					["productEventsTimeseries", "aggregation"],
					["productEventsBreakdown", "aggregation"],
				],
			)
			assert.include(calls[0]?.sql ?? "", "OrgId = 'org_test'")
			assert.include(calls[0]?.sql ?? "", "session_replays")
			assert.include(calls[1]?.sql ?? "", "Host IN ('maple.dev')")
		}),
	)

	it.effect("keeps log count execution policy on the definition", () =>
		Effect.gen(function* () {
			let context: string | undefined
			let profile: string | undefined
			let maxBlockSize: number | undefined
			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: (_tenant, _sql, options) => {
						context = options?.context
						profile = options?.profile
						maxBlockSize = options?.settings?.maxBlockSize
						return Effect.succeed([{ total: 42 }])
					},
				}),
			)

			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "count",
						source: "logs",
						filters: { search: "timeout" },
					},
				}),
			)

			assert.strictEqual(context, "logsCount")
			assert.strictEqual(profile, "discovery")
			assert.strictEqual(maxBlockSize, 512)
			assert.deepStrictEqual(response.result, {
				kind: "count",
				source: "logs",
				data: { total: 42 },
			})
		}),
	)
})
