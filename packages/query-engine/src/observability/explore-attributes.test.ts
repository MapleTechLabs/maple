import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Layer } from "effect"
import { exploreAttributeKeys, exploreAttributeValues } from "./explore-attributes"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type { WarehouseExecutorApi } from "./WarehouseExecutor"
import { compiledQueryOf } from "../execution/compiled-input"
import { OrgId } from "@maple/domain"

interface CapturedCalls {
	pipeCalls: Array<{ pipe: string; params: Record<string, unknown> }>
}

const makeMockExecutor = (
	captured: CapturedCalls,
	rows: ReadonlyArray<Record<string, unknown>> = [],
): WarehouseExecutorApi => ({
	orgId: OrgId.make("org_test"),
	compiledQuery: (compiled) => compiledQueryOf(compiled).decodeRows([]).pipe(Effect.orDie),
	compiledQueryFirst: (compiled) => compiledQueryOf(compiled).decodeFirstRow([]).pipe(Effect.orDie),
	query: (pipe: string, params: Record<string, unknown>) => {
		captured.pipeCalls.push({ pipe, params })
		return Effect.succeed({ data: rows as ReadonlyArray<never> })
	},
})

const makeLayer = (executor: WarehouseExecutorApi) => Layer.succeed(WarehouseExecutor, executor)

const timeRange = { startTime: "2026-04-01 00:00:00", endTime: "2026-04-02 00:00:00" }

describe("exploreAttributeValues", () => {
	it.effect("routes source=metrics to the metric_attribute_values pipe (not span)", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }

			yield* exploreAttributeValues({ source: "metrics", timeRange, key: "group" }).pipe(
				Effect.provide(makeLayer(makeMockExecutor(captured))),
			)

			const call = captured.pipeCalls[0]
			assert.isDefined(call)
			assert.strictEqual(call.pipe, "metric_attribute_values")
			assert.strictEqual(call.params.attribute_key, "group")
		}),
	)

	it.effect("routes traces+resource scope to resource_attribute_values", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }

			yield* exploreAttributeValues({
				source: "traces",
				scope: "resource",
				timeRange,
				key: "service.name",
			}).pipe(Effect.provide(makeLayer(makeMockExecutor(captured))))

			assert.strictEqual(captured.pipeCalls[0]?.pipe, "resource_attribute_values")
		}),
	)

	it.effect("defaults traces span scope to span_attribute_values", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }

			yield* exploreAttributeValues({ source: "traces", timeRange, key: "http.method" }).pipe(
				Effect.provide(makeLayer(makeMockExecutor(captured))),
			)

			assert.strictEqual(captured.pipeCalls[0]?.pipe, "span_attribute_values")
		}),
	)
})

// The rollup's `resource` scope is fed by traces: a log read names the `log` scope for its record
// attributes and `log_resource` for its resources.
describe("source=logs reads the log scopes of the hourly rollups", () => {
	const capturingExecutor = (
		sql: Array<string>,
		rows: ReadonlyArray<Record<string, unknown>>,
	): WarehouseExecutorApi => ({
		...makeMockExecutor({ pipeCalls: [] }),
		compiledQuery: (compiled) => {
			const query = compiledQueryOf(compiled)
			sql.push(query.sql)
			return query.decodeRows(rows).pipe(Effect.orDie)
		},
	})

	it.effect("lists log record keys", () =>
		Effect.gen(function* () {
			const sql: Array<string> = []
			const keys = yield* exploreAttributeKeys({ source: "logs", timeRange, limit: 25 }).pipe(
				Effect.provide(
					makeLayer(capturingExecutor(sql, [{ attributeKey: "event.name", usageCount: 12 }])),
				),
			)

			assert.deepStrictEqual(keys, [{ key: "event.name", count: 12 }])
			assert.strictEqual(sql.length, 1)
			assert.include(sql[0], "attribute_keys_hourly")
			assert.include(sql[0], "AttributeScope = 'log'")
			assert.include(sql[0], "LIMIT 25")
		}),
	)

	it.effect(
		"lists a log's resource keys and values from its own scope, or the trace-fed one where it has none",
		() =>
			Effect.gen(function* () {
				const sql: Array<string> = []
				const keys = yield* exploreAttributeKeys({
					source: "logs",
					scope: "resource",
					timeRange,
					limit: 25,
				}).pipe(
					Effect.provide(
						makeLayer(capturingExecutor(sql, [{ attributeKey: "host.name", usageCount: 3 }])),
					),
				)
				assert.deepStrictEqual(keys, [{ key: "host.name", count: 3 }])
				yield* exploreAttributeValues({
					source: "logs",
					scope: "resource",
					timeRange,
					key: "host.name",
				}).pipe(Effect.provide(makeLayer(capturingExecutor(sql, []))))

				assert.strictEqual(sql.length, 2)
				assert.include(sql[0], "FROM attribute_keys_hourly")
				assert.include(sql[1], "FROM attribute_values_hourly")
				assert.include(sql[1], "AttributeKey = 'host.name'")
				for (const read of sql) {
					// One probe for rows in the signal's own scope picks the scope both reads filter on.
					assert.match(read, /AttributeScope = \(if\(\(SELECT count\(\) FROM \(SELECT/)
					assert.include(read, "attribute_keys_hourly.AttributeScope = 'log_resource'")
					assert.match(read, /> 0, 'log_resource', 'resource'\)\)/)
					assert.notInclude(read, "AttributeScope = 'log'")
				}
			}),
	)

	it.effect(
		"lists a metric's resource keys from its own scope, and one named metric's from its points",
		() =>
			Effect.gen(function* () {
				const sql: Array<string> = []
				const captured: CapturedCalls = { pipeCalls: [] }
				const executor: WarehouseExecutorApi = {
					...capturingExecutor(sql, []),
					query: makeMockExecutor(captured).query,
				}
				yield* exploreAttributeKeys({ source: "metrics", scope: "resource", timeRange }).pipe(
					Effect.provide(makeLayer(executor)),
				)
				assert.strictEqual(sql.length, 1)
				assert.match(sql[0] ?? "", /> 0, 'metric_resource', 'resource'\)\)/)
				assert.deepStrictEqual(captured.pipeCalls, [])

				yield* exploreAttributeKeys({
					source: "metrics",
					scope: "resource",
					metricName: "http.server.request.duration",
					metricType: "histogram",
					timeRange,
				}).pipe(Effect.provide(makeLayer(executor)))
				assert.strictEqual(sql.length, 1)
				assert.strictEqual(captured.pipeCalls[0]?.pipe, "metric_attribute_keys")
				assert.strictEqual(captured.pipeCalls[0]?.params.metric_name, "http.server.request.duration")
			}),
	)

	it.effect("lists a log record key's values", () =>
		Effect.gen(function* () {
			const sql: Array<string> = []
			const values = yield* exploreAttributeValues({
				source: "logs",
				timeRange,
				key: "event.name",
			}).pipe(
				Effect.provide(
					makeLayer(capturingExecutor(sql, [{ attributeValue: "cart.checkout", usageCount: 7 }])),
				),
			)

			assert.deepStrictEqual(values, [{ value: "cart.checkout", count: 7 }])
			assert.include(sql[0], "attribute_values_hourly")
			assert.include(sql[0], "AttributeScope = 'log'")
			assert.include(sql[0], "AttributeKey = 'event.name'")
		}),
	)
})

describe("exploreAttributeKeys", () => {
	it.effect("routes source=metrics to the metric_attribute_keys pipe", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }

			yield* exploreAttributeKeys({ source: "metrics", timeRange }).pipe(
				Effect.provide(makeLayer(makeMockExecutor(captured))),
			)

			assert.strictEqual(captured.pipeCalls[0]?.pipe, "metric_attribute_keys")
		}),
	)

	// The resource rollup holds no service: a metrics read that names one would list every service's keys.
	it.effect("keeps a service-scoped metrics resource read on the pipe that filters by service", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }
			const input = { source: "metrics", scope: "resource", service: "checkout", timeRange } as const

			yield* exploreAttributeKeys(input).pipe(Effect.provide(makeLayer(makeMockExecutor(captured))))
			yield* exploreAttributeValues({ ...input, key: "host.name" }).pipe(
				Effect.provide(makeLayer(makeMockExecutor(captured))),
			)

			assert.deepStrictEqual(
				Arr.map(captured.pipeCalls, (call) => [call.pipe, call.params["service_name"]]),
				[
					["metric_attribute_keys", "checkout"],
					["metric_attribute_values", "checkout"],
				],
			)
		}),
	)

	// `services_facets` unions four facet types, 50 rows each; the facet type
	// used to be dropped, so an environment named "development" read as a key
	// indistinguishable from a service, and `limit` was never applied.
	it.effect("labels services-source rows by facet type and applies the limit", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }
			const rows = [
				{ name: "development", count: 40, facetType: "environment" },
				{ name: "production", count: 90, facetType: "environment" },
				{ name: "payments", count: 10, facetType: "namespace" },
				{ name: "abc123", count: 5, facetType: "commit_sha" },
				{ name: "api", count: 70, facetType: "service" },
				{ name: "worker", count: 20, facetType: "service" },
			]

			const keys = yield* exploreAttributeKeys({ source: "services", timeRange, limit: 3 }).pipe(
				Effect.provide(makeLayer(makeMockExecutor(captured, rows))),
			)

			assert.strictEqual(captured.pipeCalls[0]?.pipe, "services_facets")
			assert.deepStrictEqual(keys, [
				{ key: "environment:production", count: 90, facetType: "environment" },
				{ key: "service:api", count: 70, facetType: "service" },
				{ key: "environment:development", count: 40, facetType: "environment" },
			])
		}),
	)
})
