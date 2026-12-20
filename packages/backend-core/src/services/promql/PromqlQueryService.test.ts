import * as Policy from "@maple/domain/policy"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Logger, Schema, Array as Arr, Record as Rec, String as Str } from "effect"

import { formatWarehouseDateTime } from "@maple/query-engine"
import { METRIC_UNIT_SEPARATOR } from "@maple/query-engine/ch"
import { compiledQueryOf, type CompiledQueryInput } from "@maple/query-engine/execution"
import { WarehouseConfigError, type TenantContext } from "@maple/domain/http"
import { MAX_PROMQL_QUERY_LENGTH, OrgId, UserId } from "@maple/primitives"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import {
	compiledQueryAnswering,
	compiledQueryReading,
	makeWarehouseServiceStub,
} from "@maple/backend-core/warehouse/warehouse-test-support"
import { WarehouseResponseLimitError } from "@maple/query-engine/execution"
import { PromqlBadQueryError, PromqlQueryService } from "./PromqlQueryService"

const tenant: TenantContext = {
	orgId: Schema.decodeSync(OrgId)("org_promql"),
	userId: Schema.decodeSync(UserId)("user_promql"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

// Every case here fails before reading: the stub dies if a query reaches the warehouse.
const TestLayer = Layer.effect(PromqlQueryService, PromqlQueryService.make).pipe(
	Layer.provide(Layer.succeed(WarehouseQueryService, makeWarehouseServiceStub())),
)

const failureOf = (input: { query: string; startMs: number; endMs: number; stepMs: number }) =>
	Effect.gen(function* () {
		const service = yield* PromqlQueryService
		return yield* Effect.flip(service.query(tenant, input))
	}).pipe(Effect.provide(TestLayer))

describe("PromqlQueryService", () => {
	it.effect("reports invalid PromQL as a bad query with its position", () =>
		Effect.gen(function* () {
			const error = yield* failureOf({ query: "sum(rate(x[5m])", startMs: 0, endMs: 0, stepMs: 0 })
			expect(error._tag).toBe("@maple/backend/promql/PromqlBadQueryError")
			expect(error.message).toMatch(/syntax error|unexpected end/)

			// refuses a range query over a range vector or string as a bad query, as Prometheus does
			const matrix = yield* failureOf({ query: "up[5m]", startMs: 0, endMs: 60_000, stepMs: 15_000 })
			expect(matrix._tag).toBe("@maple/backend/promql/PromqlBadQueryError")
			expect(matrix.message).toMatch(/invalid expression type "range vector" for range query/)
			const text = yield* failureOf({ query: '"x"', startMs: 0, endMs: 60_000, stepMs: 15_000 })
			expect(text._tag).toBe("@maple/backend/promql/PromqlBadQueryError")
		}),
	)

	it.effect("fails cleanly when a selector's buckets would not fit in memory", () =>
		Effect.gen(function* () {
			// The catalog knows `up`; every bounded read reports the response ceiling.
			const warehouse = makeWarehouseServiceStub({
				compiledQuery: compiledQueryAnswering(() => [
					{ metricName: "up", metricType: "gauge", unit: "", isMonotonic: 0 },
				]),
				compiledQueryBounded: () =>
					Effect.fail(new WarehouseResponseLimitError({ kind: "bytes", message: "too big" })),
			})
			const layer = Layer.effect(PromqlQueryService, PromqlQueryService.make).pipe(
				Layer.provide(Layer.succeed(WarehouseQueryService, warehouse)),
			)
			const error = yield* Effect.gen(function* () {
				const service = yield* PromqlQueryService
				return yield* Effect.flip(
					service.query(tenant, { query: "up", startMs: 0, endMs: 3_600_000, stepMs: 60_000 }),
				)
			}).pipe(Effect.provide(layer))
			expect(error._tag).toBe("@maple/backend/promql/PromqlExecutionError")
			expect(error.message).toMatch(/too many samples/)
		}),
	)

	it.effect("counts a histogram once against the per-selector metric limit", () =>
		Effect.gen(function* () {
			// 40 histograms are 120 Prometheus series families (_bucket, _count, _sum) but 40 metrics.
			const catalog = Arr.makeBy(40, (i) => ({
				metricName: `lat${i}`,
				metricType: "histogram",
				unit: "s",
				isMonotonic: 0,
			}))
			const answer = (
				_tenant: unknown,
				compiled: CompiledQueryInput<unknown>,
				opts: { context?: string },
			) =>
				compiledQueryOf(compiled)
					.decodeRows(opts.context === "promqlCatalog" ? catalog : [])
					.pipe(Effect.orDie)
			const warehouse = makeWarehouseServiceStub({
				// SAFETY: the service hands the stub plain compiled queries, never a capability compile.
				compiledQuery: answer as never,
				// SAFETY: as above; selector reads go through the bounded read.
				compiledQueryBounded: answer as never,
			})
			const result = yield* Effect.gen(function* () {
				const service = yield* PromqlQueryService
				return yield* service.query(tenant, {
					query: '{__name__=~"lat.*"}',
					startMs: 3_600_000,
					endMs: 3_600_000,
					stepMs: 0,
				})
			}).pipe(
				Effect.provide(
					Layer.effect(PromqlQueryService, PromqlQueryService.make).pipe(
						Layer.provide(Layer.succeed(WarehouseQueryService, warehouse)),
					),
				),
			)
			expect(result.resultType).toBe("vector")
		}),
	)
})

const T0 = Date.UTC(2026, 6, 15, 12)

const selectorRow = (attributes: Record<string, string>) => ({
	series: JSON.stringify(attributes),
	// A selector row names its metric with the stored unit after U+001F; this one has none.
	metricName: "http.requests\u001f",
	serviceName: "api",
	attributes,
	resourceAttributes: { "service.name": "api" },
	le: "0",
	...Rec.fromEntries(
		Arr.map(
			["firstT", "firstV", "lastT", "lastV", "prevT", "prevV", "count", "sum", "min", "max"],
			(field) => [field, [1]] as const,
		),
	),
	...Rec.fromEntries(
		Arr.map(
			["sumSquares", "resetSum", "resets", "changes", "sumT", "sumTT", "sumTV", "staleT"],
			(field) => [field, [0]] as const,
		),
	),
	end: [T0],
	values: [[]],
})

/** A series discovery row: one stored metric's label set. */
const labelsRow = (metricName: string, attributes: Record<string, string>) => ({
	metricName: `${metricName}\u001f`,
	labelKey: JSON.stringify([metricName, attributes]),
	serviceName: "api",
	attributes,
	resourceAttributes: { "service.name": "api" },
	bounds: [],
})

/** A trace or span id of one repeated hex digit. */
const hexId = (digit: string, length: 16 | 32): string => Str.repeat(length)(digit)

/** One histogram series' exemplars as the warehouse returns them: newest first here, on purpose. */
const EXEMPLARS_ROW = {
	metricName: `http.duration${METRIC_UNIT_SEPARATOR}s`,
	labelKey: "1",
	serviceName: "api",
	attributes: { "http.route": "/checkout" },
	resourceAttributes: { "service.name": "api" },
	timestamps: [1_750_000_000_000, 1_749_999_990_000],
	values: [0.9, 0.2],
	traceIds: [hexId("b", 32), hexId("a", 32)],
	spanIds: [hexId("b", 16), ""],
}

/** Answers each warehouse read by the table it reads, recording the SQL that ran. */
const recordingWarehouse = (
	catalog?: ReadonlyArray<Record<string, unknown>>,
	exemplarRows: ReadonlyArray<Record<string, unknown>> = [EXEMPLARS_ROW],
	/** The keys the `metric_resource` scope holds; none is a window or cluster without the scope. */
	metricResourceKeys: ReadonlyArray<string> = ["host.name", "service.version", "k8s.pod.name"],
) => {
	const statements: Array<string> = []
	const rowsFor = (sql: string): ReadonlyArray<Record<string, unknown>> => {
		if (Str.includes("ExemplarsTraceId")(sql)) return exemplarRows
		if (Str.includes("AS labelKey")(sql)) {
			if (!Str.includes("FROM metrics_sum")(sql) && !Str.includes("FROM metrics_gauge")(sql)) return []
			return catalog === undefined
				? [
						labelsRow("http.requests", { "http.route": "/checkout" }),
						labelsRow("http.requests", { "http.route": "/cart" }),
					]
				: [
						labelsRow("m_7", { "http.route": "/checkout" }),
						labelsRow("m_140", { "http.route": "/cart" }),
					]
		}
		if (Str.includes("HAVING (value != '')")(sql) && Str.includes("service.namespace")(sql)) {
			return [{ value: "api" }, { value: "worker" }]
		}
		if (Str.includes("HAVING (value != '')")(sql)) {
			return Str.includes("FROM metrics_gauge")(sql) ? [{ value: "pod-2" }] : [{ value: "pod-1" }]
		}
		if (Str.includes("FROM metrics_sum")(sql)) {
			return [selectorRow({ "http.route": "/checkout" }), selectorRow({ "http.route": "/cart" })]
		}
		if (Str.includes("MetricDescription")(sql)) {
			return [
				{
					metricName: "http.requests",
					metricType: "sum",
					unit: "1",
					description: "Requests",
					isMonotonic: 1,
				},
				{
					metricName: "http.duration",
					metricType: "histogram",
					unit: "s",
					description: "Latency",
					isMonotonic: 0,
				},
			]
		}
		if (Str.includes("FROM metric_catalog")(sql)) {
			return catalog ?? [{ metricName: "http.requests", metricType: "sum", unit: "", isMonotonic: 1 }]
		}
		if (
			Str.includes("FROM attribute_keys_hourly")(sql) &&
			Str.includes("AttributeScope = 'metric_resource'")(sql)
		) {
			return Arr.map(metricResourceKeys, (attributeKey) => ({ attributeKey, usageCount: 5 }))
		}
		// The trace-fed scope: a key only spans carry, which no metric resource has.
		if (
			Str.includes("FROM attribute_keys_hourly")(sql) &&
			Str.includes("AttributeScope = 'resource'")(sql)
		) {
			return [
				{ attributeKey: "host.name", usageCount: 5 },
				{ attributeKey: "cloud.region", usageCount: 5 },
			]
		}
		if (Str.includes("FROM metric_resources")(sql)) return [{ attributeValue: "checkout-7d9" }]
		if (Str.includes("FROM attribute_keys_hourly")(sql)) {
			return [
				{ attributeKey: "http.route", usageCount: 10 },
				{ attributeKey: "http_route", usageCount: 1 },
			]
		}
		if (Str.includes("FROM attribute_values_hourly")(sql)) return [{ attributeValue: "/checkout" }]
		return []
	}
	const warehouse = makeWarehouseServiceStub({
		compiledQuery: compiledQueryReading((query) => {
			statements.push(query.sql)
			// The real executor refuses any read that is not single-tenant; so does this stub.
			if (query.tenantScope !== "single-tenant")
				return Effect.die(`refused ${query.tenantScope} read: ${query.sql}`)
			return Effect.succeed(rowsFor(query.sql))
		}),
		// Selector reads are size-bounded; record them the same way.
		compiledQueryBounded: (_tenant, compiled) => {
			const query = compiledQueryOf(compiled)
			statements.push(query.sql)
			// The real executor refuses any read that is not single-tenant; so does this stub.
			if (query.tenantScope !== "single-tenant")
				return Effect.die(`refused ${query.tenantScope} read: ${query.sql}`)
			return query.decodeRows(rowsFor(query.sql)).pipe(Effect.orDie)
		},
	})
	const layer = Layer.effect(PromqlQueryService, PromqlQueryService.make).pipe(
		Layer.provide(Layer.succeed(WarehouseQueryService, warehouse)),
	)
	return { statements, layer }
}

const window = { startMs: T0 - 3_600_000, endMs: T0 }

const ORG_FILTER = /OrgId = 'org_promql'/

it.effect("PromqlQueryService discovery", () =>
	Effect.gen(function* () {
		{
			// returns the label sets a match[] selector selects, read through org-scoped queries
			const { statements, layer } = recordingWarehouse()
			yield* Effect.gen(function* () {
				const service = yield* PromqlQueryService
				const series = yield* service.series(tenant, {
					...window,
					matches: ['http_requests_total{http_route=~"/c.*"}'],
				})
				expect(series.data).toEqual([
					{ __name__: "http_requests_total", http_route: "/checkout", job: "api" },
					{ __name__: "http_requests_total", http_route: "/cart", job: "api" },
				])
				expect(statements.length).toBe(2)
				for (const sql of statements) expect(sql).toMatch(ORG_FILTER)
			}).pipe(Effect.provide(layer))
		}
		{
			// answers a match[] without a metric name for an org with more metrics than a query may read
			const catalog = Arr.makeBy(150, (i) => ({
				metricName: `m_${i}`,
				metricType: "gauge",
				unit: "",
				isMonotonic: 0,
			}))
			const { statements, layer } = recordingWarehouse(catalog)
			yield* Effect.gen(function* () {
				const service = yield* PromqlQueryService
				const input = { ...window, matches: ['{job="api"}'] }
				const series = yield* service.series(tenant, input)
				expect(series.data).toEqual([
					{ __name__: "m_7", http_route: "/checkout", job: "api" },
					{ __name__: "m_140", http_route: "/cart", job: "api" },
				])
				const names = yield* service.labelNames(tenant, input)
				expect(names.data).toEqual(["__name__", "http_route", "job"])
				const routes = yield* service.labelValues(tenant, { ...input, name: "http_route" })
				expect(routes.data).toEqual(["/cart", "/checkout"])
				// One read per metric table the catalog resolves to, not one per metric.
				const reads = Arr.filter(statements, (sql) => Str.includes("AS labelKey")(sql))
				expect(reads).toHaveLength(3)
				for (const sql of reads) expect(sql).toMatch(ORG_FILTER)
			}).pipe(Effect.provide(layer))
		}

		// refuses a match[] that is not a selector or matches everything
		yield* Effect.gen(function* () {
			const service = yield* PromqlQueryService
			const notSelector = yield* Effect.flip(
				service.series(tenant, { ...window, matches: ["sum(up)"] }),
			)
			expect(notSelector.message).toMatch(/not a series selector/)
			const empty = yield* Effect.flip(service.series(tenant, { ...window, matches: ['{job=~".*"}'] }))
			expect(empty.message).toMatch(/at least one non-empty matcher/)
		}).pipe(Effect.provide(TestLayer))

		{
			// reads resource label values from the metric resource scope
			const { statements, layer } = recordingWarehouse()
			yield* Effect.gen(function* () {
				const service = yield* PromqlQueryService
				yield* service.labelValues(tenant, { ...window, matches: [], name: "host_name" })
				const valuesSql = Arr.filter(statements, (sql) =>
					Str.includes("attribute_values_hourly")(sql),
				)
				expect(valuesSql).toHaveLength(1)
				expect(valuesSql[0]).toMatch(/AttributeScope = 'metric_resource'/)
				expect(valuesSql[0]).toMatch(/AttributeKey IN \('host\.name'\)/)
				expect(Arr.some(statements, (sql) => Str.includes("FROM metric_resources")(sql))).toBe(false)
			}).pipe(Effect.provide(layer))
		}
		{
			// reads the trace-fed resource scope, and says so, where the window holds no metric resources
			const { statements, layer } = recordingWarehouse(undefined, undefined, [])
			const warnings: Array<string> = []
			const logger = Logger.layer([Logger.make(({ message }) => void warnings.push(String(message)))])
			yield* Effect.gen(function* () {
				const service = yield* PromqlQueryService
				const names = yield* service.labelNames(tenant, { ...window, matches: [] })
				expect(names.data).toContain("cloud_region")
				const pods = yield* service.labelValues(tenant, {
					...window,
					matches: [],
					name: "cloud_region",
				})
				expect(pods.data).toEqual(["/checkout"])
				const valuesSql = Arr.filter(statements, (sql) =>
					Str.includes("attribute_values_hourly")(sql),
				)
				expect(valuesSql).toHaveLength(1)
				expect(valuesSql[0]).toMatch(/AttributeScope = 'resource'/)
				// Never silently: each read that fell back logged it.
				expect(warnings).toHaveLength(2)
				expect(warnings[0]).toContain("holds no metric_resource keys")
			}).pipe(Effect.provide(Layer.merge(layer, logger)))
		}
		{
			// lists metric names from the catalog and jobs from the metric tables
			const { layer } = recordingWarehouse()
			yield* Effect.gen(function* () {
				const service = yield* PromqlQueryService
				const names = yield* service.labelValues(tenant, { ...window, matches: [], name: "__name__" })
				expect(names.data).toEqual(["http_requests_total"])
				const jobs = yield* service.labelValues(tenant, { ...window, matches: [], name: "job" })
				expect(jobs.data).toEqual(["api", "worker"])
			}).pipe(Effect.provide(layer))
		}
		{
			// honors a discovery limit on metadata and label values
			const { layer } = recordingWarehouse()
			yield* Effect.gen(function* () {
				const service = yield* PromqlQueryService
				const metadata = yield* service.metadata(tenant, { ...window, limit: 1 })
				expect([...metadata.keys()]).toEqual(["http_duration_seconds"])
				const filtered = yield* service.metadata(tenant, { ...window, metric: "http_requests_total" })
				expect([...filtered.keys()]).toEqual(["http_requests_total"])
			}).pipe(Effect.provide(layer))
		}

		// refuses an invalid label name
		yield* Effect.gen(function* () {
			const service = yield* PromqlQueryService
			const error = yield* Effect.flip(
				service.labelValues(tenant, { ...window, matches: [], name: "bad-name" }),
			)
			expect(error.message).toMatch(/invalid label name/)
		}).pipe(Effect.provide(TestLayer))
	}),
)

/** A warehouse whose selector reads find nothing: the catalog and hint label reads answer. */
const emptySelectorWarehouse = () => {
	const contexts: Array<string> = []
	const answer = (_tenant: unknown, compiled: CompiledQueryInput<unknown>, opts: { context?: string }) => {
		const query = compiledQueryOf(compiled)
		contexts.push(opts.context ?? "")
		const rows =
			opts.context === "promqlCatalog"
				? [{ metricName: "http.requests", metricType: "sum", unit: "", isMonotonic: 1 }]
				: opts.context === "promqlHintLabels" && Str.includes("FROM metrics_sum")(query.sql)
					? [labelsRow("http.requests", { "http.route": "/checkout" })]
					: []
		return query.decodeRows(rows).pipe(Effect.orDie)
	}
	const warehouse = makeWarehouseServiceStub({
		// SAFETY: the service hands the stub plain compiled queries, never a capability compile.
		compiledQuery: answer as never,
		// SAFETY: as above; selector reads go through the bounded read.
		compiledQueryBounded: answer as never,
	})
	const layer = Layer.effect(PromqlQueryService, PromqlQueryService.make).pipe(
		Layer.provide(Layer.succeed(WarehouseQueryService, warehouse)),
	)
	return { contexts, layer }
}

describe("PromqlQueryService warnings", () => {
	const at = { startMs: T0, endMs: T0, stepMs: 0 }

	it.effect("reads target_info from every metric table, one tenant's, and does not call it unknown", () =>
		Effect.gen(function* () {
			{
				const { statements, layer } = recordingWarehouse()
				yield* Effect.gen(function* () {
					const service = yield* PromqlQueryService
					// The catalog has no such metric: the series is synthesized from the resources reporting.
					const answer = yield* service.query(tenant, {
						query: 'sum(target_info{k8s_cluster_name="prod"})',
						...at,
					})
					expect(answer.warnings).toEqual([])
					const reads = Arr.filter(statements, Str.includes("AS reports"))
					expect(reads).toHaveLength(1)
					const [read = ""] = reads
					for (const table of [
						"metrics_sum",
						"metrics_gauge",
						"metrics_histogram",
						"metrics_exponential_histogram",
					]) {
						expect(read).toContain(`FROM ${table}\n`)
						expect(read).toContain(`${table}.OrgId = 'org_promql'`)
					}
					// The rollup answers from where its coverage starts, one tenant's too.
					expect(read).toContain("FROM metric_resources\n")
					expect(read).toContain("metric_resources.OrgId = 'org_promql'")
				}).pipe(Effect.provide(layer))
			}
			{
				// reads target_info from raw points alone on a warehouse without metric_resources
				const statements: Array<string> = []
				const warehouse = makeWarehouseServiceStub({
					compiledQuery: compiledQueryAnswering(() => []),
					compiledQueryBounded: (_tenant, compiled) => {
						const query = compiledQueryOf(compiled)
						statements.push(query.sql)
						// A cluster that has not applied the migration yet.
						if (Str.includes("FROM metric_resources")(query.sql)) {
							return Effect.fail(
								new WarehouseConfigError({
									message: "Table default.metric_resources does not exist",
									pipeName: "promqlSelector",
									clickhouseType: "UNKNOWN_TABLE",
								}),
							)
						}
						return query.decodeRows([]).pipe(Effect.orDie)
					},
				})
				yield* Effect.gen(function* () {
					const service = yield* PromqlQueryService
					const answer = yield* service.query(tenant, { query: "target_info", ...at })
					expect(answer.resultType).toBe("vector")
					// The spliced read, then its raw-only twin: every metric table and no rollup.
					expect(statements).toHaveLength(2)
					const [, twin = ""] = statements
					expect(twin).not.toContain("metric_resources")
					expect(twin).toContain("FROM metrics_gauge\n")
					expect(twin).toContain("metrics_gauge.OrgId = 'org_promql'")
				}).pipe(
					Effect.provide(
						Layer.effect(PromqlQueryService, PromqlQueryService.make).pipe(
							Layer.provide(Layer.succeed(WarehouseQueryService, warehouse)),
						),
					),
				)
			}
		}),
	)

	it.effect("reads the exemplars of the series a query's selectors select, one tenant's", () =>
		Effect.gen(function* () {
			{
				const { statements, layer } = recordingWarehouse([
					{ metricName: "http.duration", metricType: "histogram", unit: "s", isMonotonic: 0 },
					{ metricName: "http.requests", metricType: "sum", unit: "", isMonotonic: 1 },
				])
				yield* Effect.gen(function* () {
					const service = yield* PromqlQueryService
					const answer = yield* service.exemplars(tenant, {
						query: 'histogram_quantile(0.9, sum by (le) (rate(http_duration_seconds_bucket{job="api"}[5m])))',
						...window,
					})
					expect(answer).toEqual({
						data: [
							{
								source: expect.any(String),
								labels: {
									__name__: "http_duration_seconds_bucket",
									job: "api",
									http_route: "/checkout",
								},
								exemplars: [
									{
										timestampMs: 1_749_999_990_000,
										value: 0.2,
										traceId: hexId("a", 32),
										spanId: "",
									},
									{
										timestampMs: 1_750_000_000_000,
										value: 0.9,
										traceId: hexId("b", 32),
										spanId: hexId("b", 16),
									},
								],
							},
						],
						warnings: [],
					})
					const reads = Arr.filter(statements, Str.includes("ExemplarsTraceId"))
					expect(reads).toHaveLength(1)
					const [read = ""] = reads
					expect(read).toContain("FROM metrics_histogram")
					expect(read).toMatch(ORG_FILTER)
					// Two names of one histogram read one stored series: reported once, and `le` selects none away.
					const twice = yield* service.exemplars(tenant, {
						query: 'http_duration_seconds_sum / http_duration_seconds_bucket{le="0.5"}',
						...window,
					})
					expect(Arr.map(twice.data, (found) => found.labels.__name__)).toEqual([
						"http_duration_seconds_sum",
					])
					// A selector no series of which matches reports nothing: the matchers are checked on the labels.
					const other = yield* service.exemplars(tenant, {
						query: 'http_duration_seconds_bucket{job="worker"}',
						...window,
					})
					expect(other.data).toEqual([])
				}).pipe(Effect.provide(layer))
			}

			// exemplars: refuses bad PromQL and reads nothing for a query without a selector
			yield* Effect.gen(function* () {
				const service = yield* PromqlQueryService
				const error = yield* Effect.flip(service.exemplars(tenant, { query: "sum(", ...window }))
				expect(error).toBeInstanceOf(PromqlBadQueryError)
				expect(yield* service.exemplars(tenant, { query: "vector(1)", ...window })).toEqual({
					data: [],
					warnings: [],
				})
			}).pipe(Effect.provide(TestLayer))

			{
				// names the nearest labels when a label matcher can match no series
				const { contexts, layer } = emptySelectorWarehouse()
				yield* Effect.gen(function* () {
					const service = yield* PromqlQueryService
					const answer = yield* service.query(tenant, {
						query: 'http_requests_total{service_name="api"}',
						...at,
					})
					expect(answer.warnings).toEqual([
						'no sampled series of "http_requests_total" in the query window has a label "service_name"; did you mean "job"?',
					])
					expect(Arr.every(contexts, (context) => context !== "")).toBe(true)
				}).pipe(Effect.provide(layer))
			}
			{
				// warns when a selector keeps more metrics than its name-filtered reads cover
				const catalog = Arr.makeBy(2_101, (i) => ({
					metricName: `m_${i}`,
					metricType: "gauge",
					unit: "",
					isMonotonic: 0,
				}))
				const { layer } = recordingWarehouse(catalog)
				yield* Effect.gen(function* () {
					const service = yield* PromqlQueryService
					const omitted = yield* service.series(tenant, {
						...window,
						matches: ['{__name__=~"m_.*", __name__!="m_0"}'],
					})
					expect(omitted.warnings).toEqual(["results truncated due to limit"])
					// Every metric of the table reads unfiltered, so nothing is left out.
					const all = yield* service.series(tenant, { ...window, matches: ['{__name__=~"m_.*"}'] })
					expect(all.warnings).toEqual([])
				}).pipe(Effect.provide(layer))
			}
		}),
	)

	it.effect("rejects oversized queries and match[] selectors with PromqlBadQueryError", () => {
		const { statements, layer } = recordingWarehouse()
		return Effect.gen(function* () {
			const service = yield* PromqlQueryService
			const oversized = Str.repeat(MAX_PROMQL_QUERY_LENGTH + 1)("a")

			const queryErr = yield* Effect.flip(
				service.query(tenant, { query: oversized, startMs: T0, endMs: T0, stepMs: 0 }),
			)
			expect(queryErr).toBeInstanceOf(PromqlBadQueryError)

			const widgetErr = yield* Effect.flip(
				service.widget(tenant, {
					query: oversized,
					startTime: formatWarehouseDateTime(T0 - 60_000),
					endTime: formatWarehouseDateTime(T0),
				}),
			)
			expect(widgetErr).toBeInstanceOf(PromqlBadQueryError)

			const matchErr = yield* Effect.flip(service.series(tenant, { ...window, matches: [oversized] }))
			expect(matchErr).toBeInstanceOf(PromqlBadQueryError)
			expect(statements).toHaveLength(0)
		}).pipe(Effect.provide(layer))
	})
})
