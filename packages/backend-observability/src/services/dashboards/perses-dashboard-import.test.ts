import { afterEach, assert, describe, it } from "@effect/vitest"
import { Effect, Array as Arr, String as Str } from "effect"

import { cleanupTestDbs, type TestDb } from "@maple/backend-testing/test-pglite"
import { convertPersesDashboardToPortable } from "./perses-dashboard-import"
import { at } from "@maple/backend-testing/indexed"

const trackedDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(trackedDbs))

function persesDashboard(overrides: Record<string, unknown> = {}) {
	return {
		kind: "Dashboard",
		metadata: { name: "system-overview", project: "prod" },
		spec: {
			display: { name: "System Overview", description: "Imported from Perses" },
			duration: "6h",
			datasources: {
				ClickHouseMain: {
					kind: "ClickHouseDatasource",
					spec: { directUrl: "http://clickhouse:8123" },
				},
			},
			variables: [{ kind: "TextVariable", spec: { name: "service" } }],
			panels: {
				requests: {
					kind: "Panel",
					spec: {
						display: { name: "Requests" },
						plugin: { kind: "TimeSeriesChart", spec: { unit: "number" } },
						queries: [
							{
								kind: "TimeSeriesQuery",
								spec: {
									plugin: {
										kind: "ClickHouseTimeSeriesQuery",
										spec: {
											query: "SELECT toStartOfInterval(Timestamp, INTERVAL $__interval_s SECOND) AS bucket, count() AS requests FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp) GROUP BY bucket ORDER BY bucket",
										},
									},
								},
							},
						],
					},
				},
			},
			layouts: [
				{
					kind: "Grid",
					spec: {
						items: [
							{
								x: 10,
								y: 0,
								width: 4,
								height: 5,
								content: { $ref: "#/spec/panels/requests" },
							},
						],
					},
				},
			],
		},
		...overrides,
	}
}

describe("convertPersesDashboardToPortable", () => {
	it.effect("keeps unsafe ClickHouse SQL as a placeholder", () =>
		Effect.gen(function* () {
			const input = persesDashboard({
				spec: {
					...persesDashboard().spec,
					panels: {
						unsafe: {
							kind: "Panel",
							spec: {
								display: { name: "Unsafe SQL" },
								plugin: { kind: "Table", spec: {} },
								queries: [
									{
										kind: "LogQuery",
										spec: {
											plugin: {
												kind: "ClickHouseLogQuery",
												spec: {
													query: "SELECT Timestamp, Body FROM logs ORDER BY Timestamp DESC",
												},
											},
										},
									},
								],
							},
						},
					},
					layouts: [
						{
							kind: "Grid",
							spec: {
								items: [
									{
										x: 0,
										y: 0,
										width: 6,
										height: 5,
										content: { $ref: "#/spec/panels/unsafe" },
									},
								],
							},
						},
					],
				},
			})

			const result = yield* convertPersesDashboardToPortable(input)
			const widget = at(result.dashboard.widgets, 0)

			assert.strictEqual(widget.visualization, "markdown")
			assert.include(widget.display.markdown?.content ?? "", "needs Maple org scoping")
			assert.isTrue(
				Arr.some(result.warnings, (warning) =>
					Str.includes("does not include $__orgFilter")(warning),
				),
			)
		}),
	)

	it.effect("adds Maple org scoping to ClickHouse SQL with an explicit OrgId reference", () =>
		Effect.gen(function* () {
			const input = persesDashboard({
				spec: {
					...persesDashboard().spec,
					panels: {
						logs: {
							kind: "Panel",
							spec: {
								display: { name: "Logs" },
								plugin: { kind: "Table", spec: {} },
								queries: [
									{
										kind: "LogQuery",
										spec: {
											plugin: {
												kind: "ClickHouseLogQuery",
												spec: {
													query: "SELECT Timestamp, Body FROM logs WHERE OrgId = 'external' AND $__timeFilter(Timestamp) ORDER BY Timestamp DESC LIMIT 100",
												},
											},
										},
									},
								],
							},
						},
					},
					layouts: [
						{
							kind: "Grid",
							spec: {
								items: [
									{
										x: 0,
										y: 0,
										width: 6,
										height: 5,
										content: { $ref: "#/spec/panels/logs" },
									},
								],
							},
						},
					],
				},
			})

			const result = yield* convertPersesDashboardToPortable(input)
			const widget = at(result.dashboard.widgets, 0)
			if (widget.dataSource.kind !== "raw_sql") throw new Error("expected a raw_sql data source")
			const params: Record<string, unknown> = widget.dataSource

			assert.strictEqual(widget.visualization, "table")
			assert.strictEqual(params.displayType, "table")
			assert.include(String(params.sql), "AND $__orgFilter ORDER BY")
			assert.isTrue(
				Arr.some(result.warnings, (warning) => Str.includes("explicit OrgId reference")(warning)),
			)
		}),
	)

	it.effect("imports markdown panels and generates missing layouts", () =>
		Effect.gen(function* () {
			const result = yield* convertPersesDashboardToPortable(
				persesDashboard({
					spec: {
						display: { name: "Notes" },
						duration: "30m",
						panels: {
							intro: {
								kind: "Panel",
								spec: {
									display: { name: "Intro" },
									plugin: { kind: "Markdown", spec: { text: "Hello from Perses" } },
								},
							},
						},
					},
				}),
			)

			const widget = at(result.dashboard.widgets, 0)
			assert.strictEqual(widget.visualization, "markdown")
			assert.strictEqual(widget.display.markdown?.content, "Hello from Perses")
			assert.deepStrictEqual(widget.layout, { x: 0, y: 0, w: 6, h: 5, minW: 3, minH: 3 })
			assert.isTrue(Arr.some(result.warnings, (warning) => Str.includes("no layouts")(warning)))
		}),
	)

	it.effect("refuses a file it fails on without repeating the exception", () =>
		Effect.gen(function* () {
			const failure = yield* convertPersesDashboardToPortable({
				kind: "Dashboard",
				get spec() {
					throw new Error("internal detail")
				},
			}).pipe(Effect.flip)
			assert.strictEqual(failure.message, "Invalid Perses dashboard")
			assert.deepStrictEqual(failure.details, ["Maple could not convert this file."])
		}),
	)
})
