import { assert, describe, expect, it } from "@effect/vitest"
import { Effect, Option, Array as Arr, Record as Rec, String as Str } from "effect"
import { dataSourceRawSql } from "@maple/widgets/dashboard"
import { convertGrafanaDashboardToPortable, isGrafanaDashboardJson } from "./grafana-dashboard-import"
import {
	legacyRowsDashboard,
	nodeExporterDashboard,
	sharedExportDashboard,
} from "./grafana-dashboard-import.fixtures"

type Converted = Effect.Success<ReturnType<typeof convertGrafanaDashboardToPortable>>
type Widget = Converted["dashboard"]["widgets"][number]

const widgetNamed = (converted: Converted, title: string): Widget => {
	const widget = Arr.findFirst(
		converted.dashboard.widgets,
		(candidate) => candidate.display.title === title,
	)
	assert.isTrue(Option.isSome(widget), `no widget titled ${title}`)
	return Option.getOrThrow(widget)
}

/** Every container's widgets stay inside 12 columns and never overlap. */
const expectValidGrid = (converted: Converted) => {
	const byContainer = Arr.groupBy(converted.dashboard.widgets, (widget) => widget.sectionId ?? "root")
	for (const widgets of Rec.values(byContainer)) {
		for (const [index, a] of widgets.entries()) {
			expect(a.layout.x).toBeGreaterThanOrEqual(0)
			expect(a.layout.x + a.layout.w).toBeLessThanOrEqual(12)
			expect(a.layout.w).toBeGreaterThanOrEqual(a.layout.minW ?? 1)
			for (const b of widgets.slice(index + 1)) {
				const overlap =
					a.layout.x < b.layout.x + b.layout.w &&
					b.layout.x < a.layout.x + a.layout.w &&
					a.layout.y < b.layout.y + b.layout.h &&
					b.layout.y < a.layout.y + a.layout.h
				expect(overlap, `${a.display.title} overlaps ${b.display.title}`).toBe(false)
			}
		}
	}
}

describe("convertGrafanaDashboardToPortable on a Node Exporter style board", () => {
	it.effect("turns rows into sections and keeps panels before the first row on the root canvas", () =>
		Effect.gen(function* () {
			const converted = yield* convertGrafanaDashboardToPortable(nodeExporterDashboard)
			expect(
				Arr.map(converted.dashboard.sections ?? [], ({ title, collapsed }) => ({ title, collapsed })),
			).toEqual([
				{ title: "Quick CPU / Mem / Disk", collapsed: undefined },
				{ title: "Network", collapsed: true },
			])
			const [quick, network] = converted.dashboard.sections ?? []
			const about = widgetNamed(converted, "About")
			expect(about.sectionId).toBeUndefined()
			expect(about.layout).toMatchObject({ x: 0, y: 0, w: 12, h: 3 })
			// Coordinates restart at the top of each section.
			expect(widgetNamed(converted, "CPU busy")).toMatchObject({
				sectionId: quick?.id,
				layout: { x: 0, y: 0, w: 2, h: 2 },
			})
			expect(widgetNamed(converted, "CPU basic")).toMatchObject({
				sectionId: quick?.id,
				layout: { x: 4, y: 0, w: 8, h: 4 },
			})
			expect(widgetNamed(converted, "Traffic")).toMatchObject({
				sectionId: network?.id,
				tabId: network?.tabs[0]?.id,
				layout: { x: 0, y: 0 },
			})
			expect(widgetNamed(converted, "Interfaces").layout).toMatchObject({ x: 6, y: 0, w: 6 })
			expectValidGrid(converted)
		}),
	)
})

describe("convertGrafanaDashboardToPortable on other inputs", () => {
	it.effect("runs a ClickHouse target through the org-scoped raw SQL path", () =>
		Effect.gen(function* () {
			const converted = yield* convertGrafanaDashboardToPortable(sharedExportDashboard)
			const slow = widgetNamed(converted, "Slow spans")
			expect(slow.visualization).toBe("table")
			expect(dataSourceRawSql(slow.dataSource)?.sql).toBe(
				"SELECT SpanName, count() AS value FROM traces WHERE (OrgId = 'x' AND $__timeFilter(Timestamp)) AND $__orgFilter GROUP BY SpanName",
			)
		}),
	)

	it.effect("scopes a ClickHouse query at its top level and keeps a stat's calculation", () =>
		Effect.gen(function* () {
			const ch = { type: "grafana-clickhouse-datasource", uid: "ch" }
			const panel = (
				title: string,
				type: string,
				rawSql: string,
				extra: Record<string, unknown> = {},
			) => ({
				type,
				title,
				datasource: ch,
				gridPos: { x: 0, y: 0, w: 6, h: 4 },
				targets: [{ refId: "A", rawSql }],
				...extra,
			})
			const converted = yield* convertGrafanaDashboardToPortable({
				title: "ClickHouse",
				schemaVersion: 39,
				panels: [
					panel(
						"Nested",
						"table",
						"SELECT n FROM (SELECT count() AS n FROM logs WHERE OrgId = 'x' AND $__timeFilter(Timestamp) LIMIT 5) WHERE n > 0",
					),
					panel(
						"Literal",
						"table",
						"SELECT count() AS value FROM logs WHERE OrgId = 'x' AND Body LIKE '%limit%' AND $__timeFilter(Timestamp)",
					),
					panel(
						"Subquery",
						"table",
						"SELECT count() FROM (SELECT * FROM logs WHERE OrgId = 'x' AND $__timeFilter(Timestamp))",
					),
					panel(
						"Either",
						"table",
						"SELECT count() AS value FROM logs WHERE OrgId = 'legacy' OR ServiceName = 'api' AND $__timeFilter(Timestamp);",
					),
					panel(
						"Commented",
						"table",
						"SELECT count() AS value FROM logs WHERE OrgId = 'x' AND $__timeFilter(Timestamp) -- scoped",
					),
					panel(
						"Grouped",
						"table",
						"SELECT SpanName, count() AS value FROM traces WHERE OrgId = 'x' AND $__timeFilter(Timestamp) -- scoped\nGROUP BY SpanName",
					),
					panel(
						"Except column",
						"table",
						"SELECT * EXCEPT (Body) FROM logs WHERE OrgId = 'x' AND $__timeFilter(Timestamp)",
					),
					panel(
						"Having",
						"table",
						"SELECT count() AS value FROM logs WHERE OrgId = 'x' AND $__timeFilter(Timestamp) HAVING count() > 0",
					),
					panel(
						"Block comment",
						"table",
						"SELECT count() AS value FROM logs WHERE OrgId = 'x' AND $__timeFilter(Timestamp) /* LIMIT */",
					),
					panel(
						"Nested comment",
						"table",
						"SELECT count() AS value FROM logs WHERE OrgId = 'x' AND $__timeFilter(Timestamp) /* outer /* inner */ LIMIT */",
					),
					panel(
						"Union",
						"table",
						"SELECT count() FROM logs WHERE OrgId = 'x' AND $__timeFilter(Timestamp) UNION ALL SELECT count() FROM traces WHERE OrgId = 'x' AND $__timeFilter(Timestamp)",
					),
					panel(
						"Mean",
						"stat",
						"SELECT toStartOfMinute(Timestamp) AS t, count() AS value FROM logs WHERE OrgId = 'x' AND $__timeFilter(Timestamp) GROUP BY t",
						{ options: { reduceOptions: { calcs: ["mean"] } } },
					),
				],
			})
			// A subquery's rows may carry no OrgId, so any subquery read without $__orgFilter is a placeholder.
			expect(dataSourceRawSql(widgetNamed(converted, "Nested").dataSource)).toBeNull()
			expect(dataSourceRawSql(widgetNamed(converted, "Literal").dataSource)?.sql).toBe(
				"SELECT count() AS value FROM logs WHERE (OrgId = 'x' AND Body LIKE '%limit%' AND $__timeFilter(Timestamp)) AND $__orgFilter",
			)
			expect(dataSourceRawSql(widgetNamed(converted, "Subquery").dataSource)).toBeNull()
			// Each SELECT of a UNION needs its own scope, so the importer leaves it to the author.
			expect(dataSourceRawSql(widgetNamed(converted, "Union").dataSource)).toBeNull()
			expect(dataSourceRawSql(widgetNamed(converted, "Nested comment").dataSource)?.sql).toBe(
				"SELECT count() AS value FROM logs WHERE (OrgId = 'x' AND $__timeFilter(Timestamp) /* outer /* inner */ LIMIT */) AND $__orgFilter",
			)
			expect(dataSourceRawSql(widgetNamed(converted, "Having").dataSource)?.sql).toBe(
				"SELECT count() AS value FROM logs WHERE (OrgId = 'x' AND $__timeFilter(Timestamp)) AND $__orgFilter HAVING count() > 0",
			)
			expect(dataSourceRawSql(widgetNamed(converted, "Block comment").dataSource)?.sql).toBe(
				"SELECT count() AS value FROM logs WHERE (OrgId = 'x' AND $__timeFilter(Timestamp) /* LIMIT */) AND $__orgFilter",
			)
			expect(dataSourceRawSql(widgetNamed(converted, "Except column").dataSource)?.sql).toBe(
				"SELECT * EXCEPT (Body) FROM logs WHERE (OrgId = 'x' AND $__timeFilter(Timestamp)) AND $__orgFilter",
			)
			// The OR is grouped, so the org filter binds every branch; the semicolon no longer ends the statement early.
			expect(dataSourceRawSql(widgetNamed(converted, "Either").dataSource)?.sql).toBe(
				"SELECT count() AS value FROM logs WHERE (OrgId = 'legacy' OR ServiceName = 'api' AND $__timeFilter(Timestamp)) AND $__orgFilter",
			)
			// A trailing line comment would swallow the closing parenthesis; it gets its own line.
			expect(dataSourceRawSql(widgetNamed(converted, "Commented").dataSource)?.sql).toBe(
				"SELECT count() AS value FROM logs WHERE (OrgId = 'x' AND $__timeFilter(Timestamp) -- scoped\n) AND $__orgFilter",
			)
			expect(dataSourceRawSql(widgetNamed(converted, "Grouped").dataSource)?.sql).toBe(
				"SELECT SpanName, count() AS value FROM traces WHERE (OrgId = 'x' AND $__timeFilter(Timestamp) -- scoped\n) AND $__orgFilter GROUP BY SpanName",
			)
			expect(converted.warnings).toEqual(
				expect.arrayContaining([
					expect.stringContaining("reads a subquery; add $__orgFilter inside it"),
				]),
			)
			expect(widgetNamed(converted, "Mean").dataSource).toMatchObject({
				transform: { reduceToValue: { field: "value", aggregate: "avg" } },
			})
		}),
	)

	it.effect("lays out the old `rows` schema by span, with titled rows as sections", () =>
		Effect.gen(function* () {
			const converted = yield* convertGrafanaDashboardToPortable(legacyRowsDashboard)
			expect(
				Arr.map(converted.dashboard.sections ?? [], ({ title, collapsed }) => ({ title, collapsed })),
			).toEqual([{ title: "Details", collapsed: true }])
			expect(widgetNamed(converted, "Up")).toMatchObject({
				visualization: "stat",
				layout: { x: 0, y: 0, w: 4, h: 4 },
			})
			expect(widgetNamed(converted, "Load")).toMatchObject({
				layout: { x: 4, y: 0, w: 8, h: 4 },
				display: { stacked: true, unit: "short" },
			})
			expect(widgetNamed(converted, "Disk IO")).toMatchObject({
				sectionId: converted.dashboard.sections?.[0]?.id,
				layout: { x: 0, y: 0, w: 12, h: 5 },
				display: { chartId: "query-builder-bar" },
			})
			expectValidGrid(converted)
		}),
	)
})

describe("isGrafanaDashboardJson", () => {
	it("recognises a bare board, the API envelope and the old schema, not Perses or Maple JSON", () => {
		expect(isGrafanaDashboardJson(nodeExporterDashboard)).toBe(true)
		expect(isGrafanaDashboardJson({ dashboard: nodeExporterDashboard, meta: {} })).toBe(true)
		expect(isGrafanaDashboardJson(legacyRowsDashboard)).toBe(true)
		expect(isGrafanaDashboardJson({ kind: "Dashboard", spec: { panels: {} } })).toBe(false)
		expect(isGrafanaDashboardJson({ name: "Maple", widgets: [], timeRange: {} })).toBe(false)
		expect(isGrafanaDashboardJson({ panels: [] })).toBe(false)
	})
})

describe("ClickHouse org scoping reads code, not comments or literals", () => {
	const ch = { type: "grafana-clickhouse-datasource", uid: "ch" }
	const importSql = (rawSql: string, variables: ReadonlyArray<unknown> = []) =>
		Effect.map(
			convertGrafanaDashboardToPortable({
				title: "ClickHouse",
				schemaVersion: 39,
				panels: [
					{
						type: "table",
						title: "Panel",
						datasource: ch,
						gridPos: { x: 0, y: 0, w: 6, h: 4 },
						targets: [{ refId: "A", rawSql }],
					},
				],
				templating: { list: variables },
			}),
			(converted) => dataSourceRawSql(converted.dashboard.widgets[0]?.dataSource)?.sql ?? null,
		)

	it.effect("does not take $__orgFilter in a comment or a literal as the scope", () =>
		Effect.gen(function* () {
			expect(
				yield* importSql(
					"SELECT count() AS value FROM logs WHERE $__timeFilter(Timestamp) -- add $__orgFilter",
				),
			).toBeNull()
			expect(
				yield* importSql(
					"SELECT count() AS value FROM logs WHERE Body = '$__orgFilter' AND $__timeFilter(Timestamp)",
				),
			).toBeNull()
			// An OrgId in a comment does not count as the predicate either.
			expect(
				yield* importSql(
					"SELECT count() AS value FROM logs WHERE $__timeFilter(Timestamp) /* OrgId */",
				),
			).toBeNull()

			{
				// needs $__orgFilter in every SELECT of a UNION, not just one
				const scoped = "SELECT count() FROM a WHERE $__timeFilter(ts) AND $__orgFilter"
				expect(
					yield* importSql(`${scoped} UNION ALL SELECT count() FROM b WHERE $__timeFilter(ts)`),
				).toBeNull()
				expect(yield* importSql(`${scoped} UNION ALL ${scoped}`)).toBe(
					`${scoped} UNION ALL ${scoped}`,
				)
			}
			{
				// finds an EXCEPT or INTERSECT however its SELECT is spaced or commented
				const scoped = "SELECT 1 FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)"
				const open = "SELECT 1 FROM logs WHERE $__timeFilter(Timestamp)"
				for (const op of [
					"EXCEPT /*c*/ ",
					"EXCEPT -- c\n",
					"EXCEPT(",
					"EXCEPT ALL(",
					"INTERSECT DISTINCT /* x */ (",
				]) {
					const close = Str.endsWith("(")(op) ? ")" : ""
					expect(yield* importSql(`${scoped} ${op}${open}${close}`), op).toBeNull()
				}
				// Column exclusion is not a set operation.
				expect(
					yield* importSql(
						"SELECT * EXCEPT (Body) FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
					),
				).not.toBeNull()
			}

			// leaves a join scoped only by one OrgId to its author
			expect(
				yield* importSql(
					"SELECT x.* FROM traces t JOIN (SELECT * FROM logs) x ON 1 WHERE t.OrgId = 'a' AND $__timeFilter(t.Timestamp)",
				),
			).toBeNull()
			// ARRAY JOIN unrolls the same rows, so the outer filter still covers them.
			expect(
				yield* importSql(
					"SELECT tag FROM logs ARRAY JOIN Tags AS tag WHERE OrgId = 'a' AND $__timeFilter(Timestamp)",
				),
			).toBe(
				"SELECT tag FROM logs ARRAY JOIN Tags AS tag WHERE (OrgId = 'a' AND $__timeFilter(Timestamp)) AND $__orgFilter",
			)

			// does not read a column named like a clause as that clause
			expect(
				yield* importSql(
					"SELECT format, count() FROM logs WHERE OrgId = 1 AND $__timeFilter(Timestamp)",
				),
			).toBe(
				"SELECT format, count() FROM logs WHERE (OrgId = 1 AND $__timeFilter(Timestamp)) AND $__orgFilter",
			)
			expect(
				yield* importSql(
					"SELECT count() FROM logs WHERE OrgId = 1 AND limit IN (1, 2) AND $__timeFilter(Timestamp) LIMIT 5",
				),
			).toBe(
				"SELECT count() FROM logs WHERE (OrgId = 1 AND limit IN (1, 2) AND $__timeFilter(Timestamp)) AND $__orgFilter LIMIT 5",
			)
			// Two-word clauses and a clause after a comment or a negated sort key stay clauses.
			expect(
				yield* importSql(
					"SELECT SpanName FROM traces WHERE OrgId = 'a' AND $__timeFilter(Timestamp) ORDER BY -Duration LIMIT 5",
				),
			).toBe(
				"SELECT SpanName FROM traces WHERE (OrgId = 'a' AND $__timeFilter(Timestamp)) AND $__orgFilter ORDER BY -Duration LIMIT 5",
			)
			expect(
				yield* importSql(
					"SELECT OrgId, count() FROM traces WHERE OrgId = 'a' AND $__timeFilter(Timestamp) GROUP BY /* k */ OrgId HAVING count() > 1",
				),
			).toBe(
				"SELECT OrgId, count() FROM traces WHERE (OrgId = 'a' AND $__timeFilter(Timestamp)) AND $__orgFilter GROUP BY /* k */ OrgId HAVING count() > 1",
			)

			{
				// rewrites an interval variable to the macro raw SQL expands
				const sql = yield* importSql(
					"SELECT toStartOfInterval(Timestamp, INTERVAL $resolution SECOND) AS t, count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp) GROUP BY t",
					[{ name: "resolution", type: "interval", query: "1m,5m" }],
				)
				expect(sql).toBe(
					"SELECT toStartOfInterval(Timestamp, INTERVAL $__interval_s SECOND) AS t, count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp) GROUP BY t",
				)
			}
		}),
	)
})

/** A board on Amazon Managed Prometheus, with node-exporter-full style variables. */
const ampDashboard = {
	title: "API on AMP",
	schemaVersion: 39,
	templating: {
		list: [
			{
				name: "handler",
				type: "query",
				datasource: { type: "grafana-amazonprometheus-datasource", uid: "amp" },
				query: { query: "label_values(http_request_duration_seconds_bucket, handler)" },
			},
			{
				name: "route",
				type: "query",
				datasource: { type: "grafana-amazonprometheus-datasource", uid: "amp" },
				definition: 'label_values(http_server_requests_total{env="prod", job=~"$job"}, http_route)',
				query: 'label_values(http_server_requests_total{env="prod", job=~"$job"}, http_route)',
				regex: "/api/.*/",
				sort: 3,
			},
			{
				name: "namespace",
				type: "query",
				datasource: { type: "prometheus", uid: "prom" },
				query: "label_values(namespace)",
				sort: 1,
			},
		],
	},
	panels: [
		{
			type: "barchart",
			title: "Requests by route",
			gridPos: { x: 0, y: 0, w: 12, h: 8 },
			datasource: { type: "grafana-amazonprometheus-datasource", uid: "amp" },
			targets: [{ refId: "A", expr: "sum by (http_route) (rate(http_server_requests_total[5m]))" }],
			transformations: [
				{ id: "organize", options: {} },
				{ id: "reduce", disabled: true },
			],
		},
		{
			type: "table",
			title: "Top handlers",
			gridPos: { x: 12, y: 0, w: 12, h: 8 },
			datasource: { type: "victoriametrics-metrics-datasource", uid: "vm" },
			targets: [
				{
					refId: "A",
					expr: "topk(5, sum by (handler) (rate(http_requests_total[1h])))",
					instant: true,
					format: "table",
				},
			],
			fieldConfig: {
				defaults: {},
				overrides: [{ matcher: { id: "byName", options: "Value" }, properties: [] }],
			},
		},
		{
			type: "timeseries",
			title: "Instant line",
			gridPos: { x: 0, y: 8, w: 12, h: 8 },
			datasource: { type: "prometheus", uid: "prom" },
			targets: [{ refId: "A", expr: "up", instant: true, range: false }],
		},
	],
}

describe("PromQL datasources, discovery variables and what does not carry over", () => {
	it.effect("backs label_values with PromQL label discovery, keeping literal filters", () =>
		Effect.gen(function* () {
			const converted = yield* convertGrafanaDashboardToPortable(ampDashboard)
			expect(
				Arr.map(converted.dashboard.variables ?? [], (v) => (v.type === "query" ? v.source : v.type)),
			).toEqual([
				{ kind: "promql", label: "handler", match: "http_request_duration_seconds_bucket" },
				{ kind: "promql", label: "http_route", match: 'http_server_requests_total{env="prod"}' },
				{ kind: "promql", label: "namespace" },
			])
			expect(converted.warnings).toEqual(
				expect.arrayContaining([
					'Variable "route" filters its values with the regex /api/.*/ in Grafana; Maple lists every value.',
					'Variable "route" has a custom sort order in Grafana; Maple lists its values alphabetically.',
				]),
			)
			// Alphabetical sort is Maple's own order, so it is not reported.
			expect(Arr.filter(converted.warnings, (w) => Str.includes('"namespace"')(w))).toEqual([])
		}),
	)

	it.effect("refuses a file it fails on without repeating the exception", () =>
		Effect.gen(function* () {
			const failure = yield* convertGrafanaDashboardToPortable({
				panels: [{ type: "text", title: "Notes" }],
				get title() {
					throw new Error("internal detail")
				},
			}).pipe(Effect.flip)
			assert.strictEqual(failure.message, "Invalid Grafana dashboard")
			assert.deepStrictEqual(failure.details, ["Maple could not convert this file."])
		}),
	)
})

describe("Grafana variables with several values selected", () => {
	it.effect("starts on the first value and says the others were left out", () =>
		Effect.gen(function* () {
			const variable = (name: string, value: ReadonlyArray<string>) => ({
				name,
				type: "custom",
				query: "prod,staging",
				multi: true,
				includeAll: true,
				current: { value },
			})
			const converted = yield* convertGrafanaDashboardToPortable({
				title: "Environments",
				schemaVersion: 39,
				panels: [{ type: "text", title: "About", options: { mode: "markdown", content: "Hi" } }],
				templating: {
					list: [
						variable("env", ["prod", "staging"]),
						variable("one", ["prod"]),
						variable("all", ["$__all"]),
					],
				},
			})
			expect(converted.dashboard.variables?.[0]).toMatchObject({ name: "env", defaultValue: "prod" })
			expect(converted.warnings).toEqual([
				'Variable "env" had 2 values selected in Grafana; Maple picks one at a time, so it starts on "prod".',
			])
		}),
	)
})
