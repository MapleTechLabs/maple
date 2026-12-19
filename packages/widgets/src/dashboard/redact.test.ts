import { assert, describe, expect, it } from "vitest"
import { redactForShare } from "./redact"

const SECRET_SQL = "SELECT customer_revenue FROM internal_billing WHERE tier = 'enterprise'"
const SECRET_CLAUSE = "service.name = 'unreleased-project'"
const SECRET_SPARKLINE_CLAUSE = "service.name = 'stealth-launch'"

const document = {
	id: "dash-1",
	name: "Ops",
	description: "public enough",
	timeRange: { type: "relative" as const, value: "12h" },
	tags: ["internal-only"],
	createdBy: "user_alice",
	updatedBy: "user_bob",
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-02T00:00:00.000Z",
	widgets: [
		{
			id: "w-sql",
			visualization: "table",
			display: { title: "Revenue" },
			layout: { x: 0, y: 0, w: 6, h: 4 },
			dataSource: { kind: "raw_sql", sql: SECRET_SQL, transform: { limit: 10 } },
		},
		{
			id: "w-query",
			visualization: "line",
			display: { title: "Latency" },
			layout: { x: 6, y: 0, w: 6, h: 4 },
			sectionId: "sec-1",
			tabId: "tab-1",
			dataSource: {
				kind: "query",
				resultShape: "timeseries",
				queries: [
					{
						id: "q1",
						name: "A",
						aggregation: "count",
						dataSource: "traces",
						whereClause: SECRET_CLAUSE,
					},
				],
			},
		},
		{
			id: "w-route",
			visualization: "list",
			display: { title: "Traces" },
			layout: { x: 0, y: 4, w: 12, h: 4 },
			dataSource: { kind: "route", endpoint: "list_traces", params: { service: "unreleased-project" } },
		},
		{
			id: "w-stat",
			visualization: "stat",
			display: {
				title: "Requests",
				sparkline: {
					enabled: true,
					color: "primary",
					dataSource: {
						kind: "query",
						resultShape: "timeseries",
						queries: [
							{
								id: "s1",
								name: "A",
								aggregation: "count",
								dataSource: "traces",
								whereClause: SECRET_SPARKLINE_CLAUSE,
							},
						],
					},
				},
			},
			layout: { x: 0, y: 8, w: 3, h: 2 },
			dataSource: { kind: "route", endpoint: "service_overview", params: {} },
		},
	],
	sections: [{ id: "sec-1", title: "Latency" }],
	variables: [{ name: "service", type: "textbox" as const }],
	refreshIntervalSeconds: 60,
}

describe("redactForShare", () => {
	it("publishes no stored query text, in any field, at any depth", () => {
		{
			const redacted = redactForShare(document)
			const serialized = JSON.stringify(redacted)

			// Asserted as a property over the whole encoded payload rather than
			// field-by-field: a field-by-field check passes the day someone adds a new
			// one and forgets it here, which is precisely the failure this guards.
			expect.soft(serialized).not.toContain(SECRET_SQL)
			expect.soft(serialized).not.toContain(SECRET_CLAUSE)
			// `display.sparkline` embeds a whole data source; it is redacted like the
			// widget's own, not passed through with the rest of the display config.
			expect.soft(serialized).not.toContain(SECRET_SPARKLINE_CLAUSE)
			expect.soft(serialized).not.toContain("list_traces")
			expect.soft(serialized).not.toContain("unreleased-project")
			expect.soft(serialized).not.toContain("user_alice")
			expect.soft(serialized).not.toContain("user_bob")
			expect.soft(serialized).not.toContain("internal-only")
		}
		{
			// keeps what a renderer genuinely needs
			const redacted = redactForShare(document)

			expect.soft(redacted?.name).toBe("Ops")
			expect.soft(redacted?.widgets).toHaveLength(4)
			// Result shape survives because a timeseries and a breakdown draw
			// differently; it describes the response, not the query.
			expect.soft(redacted?.widgets[1]).toMatchObject({
				id: "w-query",
				visualization: "line",
				dataSource: { kind: "query", resultShape: "timeseries" },
			})
			// Transform survives: it is applied client-side to rows the server already
			// returned, so withholding it would change the chart, not the disclosure.
			expect.soft(redacted?.widgets[0]?.dataSource.transform).toEqual({ limit: 10 })
			expect.soft(redacted?.refreshIntervalSeconds).toBe(60)
			// The sparkline keeps its presentation and a classified data source, so
			// the stat still knows it has a trend line to draw.
			expect.soft(redacted?.widgets[3]?.display).toEqual({
				title: "Requests",
				sparkline: {
					enabled: true,
					dataSource: { kind: "query", resultShape: "timeseries" },
				},
			})
		}
		{
			// publishes the display config by allowlist: presentation only
			const SECRET_LIST_CLAUSE = "service.name = 'quiet-pilot'"
			const SECRET_EVENT = "upgraded_to_enterprise"
			const display = {
				title: "Checkout",
				unit: "ms",
				yAxis: { label: "Latency", logScale: true },
				thresholds: [{ value: 500, color: "red" }],
				columns: [{ field: "duration", header: "Duration" }],
				markdown: { content: "Notes" },
				listDataSource: "traces",
				listWhereClause: SECRET_LIST_CLAUSE,
				listLimit: 50,
				funnel: {
					showStepPercent: true,
					variant: "dropoff",
					steps: [{ kind: "event", eventName: SECRET_EVENT }],
					keyBy: "person",
					filters: { country: ["NZ"] },
				},
				paths: {
					anchor: { kind: "event", eventName: SECRET_EVENT },
					direction: "after",
					exclude: ["internal_ping"],
				},
				futureField: "not yet reviewed",
			}
			const [, secondWidget] = document.widgets
			assert.isDefined(secondWidget)
			const redacted = redactForShare({
				...document,
				widgets: [{ ...secondWidget, display }],
			})

			expect(redacted?.widgets[0]?.display).toEqual({
				title: "Checkout",
				unit: "ms",
				yAxis: { label: "Latency", logScale: true },
				thresholds: [{ value: 500, color: "red" }],
				columns: [{ field: "duration", header: "Duration" }],
				markdown: { content: "Notes" },
				funnel: { showStepPercent: true, variant: "dropoff" },
				paths: { direction: "after" },
			})
			const serialized = JSON.stringify(redacted)
			expect(serialized).not.toContain(SECRET_LIST_CLAUSE)
			expect(serialized).not.toContain(SECRET_EVENT)
		}

		// A share renders through the same canvas the authed dashboard does, so these
		// three fields decide where every tile lands. Dropping one no longer shows up
		// as a missing field — it shows up as a board that silently reflows into a
		// flat grid, which is why the contract is asserted in the package that owns it.
		{
			// keeps the placement a share needs to lay itself out
			const redacted = redactForShare(document)

			expect.soft(redacted?.widgets[0]?.layout).toEqual({ x: 0, y: 0, w: 6, h: 4 })
			expect.soft(redacted?.widgets[1]).toMatchObject({ sectionId: "sec-1", tabId: "tab-1" })
			expect.soft(redacted?.sections).toEqual([{ id: "sec-1", title: "Latency" }])
		}
		{
			// narrows a single-chart share to exactly one widget
			const redacted = redactForShare(document, "w-query")

			expect.soft(redacted?.widgets).toHaveLength(1)
			expect.soft(redacted?.widgets[0]?.id).toBe("w-query")
			// A chart link must not enumerate the rest of the board, nor the names of
			// sections and tabs its viewer cannot open.
			expect.soft(JSON.stringify(redacted)).not.toContain("w-sql")
			expect.soft(JSON.stringify(redacted)).not.toContain("w-route")
			expect.soft(redacted?.sections).toBeUndefined()
			expect.soft(redacted?.widgets[0]?.sectionId).toBeUndefined()
			expect.soft(redacted?.widgets[0]?.tabId).toBeUndefined()
		}

		// A single tile auto-refreshes on the cadence of the board it came from —
		// otherwise a chart link goes stale on a wall while the board it was cut from
		// keeps updating.
		// keeps the auto-refresh cadence on a single-chart share
		expect.soft(redactForShare(document, "w-query")?.refreshIntervalSeconds).toBe(60)
	})

	it("narrows a single-chart share's variables to the ones that chart uses", () => {
		{
			// The board's variable list is the board's. A chart link that shipped it
			// whole would publish names, labels, option values and attribute keys
			// belonging to tiles the viewer cannot see.
			const withVariables = {
				...document,
				widgets: [
					{
						id: "w-scoped",
						visualization: "line" as const,
						display: {},
						layout: { x: 0, y: 0, w: 6, h: 4 },
						dataSource: {
							kind: "query",
							resultShape: "timeseries",
							queries: [{ id: "q1", whereClause: "service.name = '$service'" }],
						},
					},
				],
				variables: [
					{ name: "service", type: "textbox" as const },
					{ name: "tier", type: "custom" as const, options: [{ value: "enterprise-only" }] },
				],
			}

			const redacted = redactForShare(withVariables, "w-scoped")

			expect.soft(redacted?.variables).toEqual([{ name: "service", type: "textbox" }])
			expect.soft(JSON.stringify(redacted)).not.toContain("enterprise-only")
		}
		{
			// keeps every variable on a whole-board share
			const redacted = redactForShare(document)
			expect.soft(redacted?.variables).toEqual([{ name: "service", type: "textbox" }])
		}

		// reports an absent widget as no share rather than an empty board
		expect.soft(redactForShare(document, "w-missing")).toBeNull()

		{
			// classifies a legacy v2 data source rather than silently calling it static
			// A v2 document stores `{ endpoint, params }` with no `kind`. Falling
			// through to "static" would render a live tile as an inert one.
			const legacy = redactForShare({
				...document,
				widgets: [
					{
						id: "w-legacy",
						visualization: "stat",
						display: {},
						layout: { x: 0, y: 0, w: 3, h: 4 },
						dataSource: { endpoint: "errors_summary", params: { rootOnly: true } },
					},
				],
			})

			expect.soft(legacy?.widgets[0]?.dataSource.kind).toBe("route")
			expect.soft(JSON.stringify(legacy)).not.toContain("errors_summary")
		}
	})
})
