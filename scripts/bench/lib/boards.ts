/**
 * Generated dashboards for the dashboard scenario, served on the `dashboards` Electric shape. Rows
 * of stats, pairs of charts and a wide table, as real boards are shaped (the grid bench's layout),
 * but every tile reads the warehouse through the query builder, so tiles fetch and draw data.
 */
import { DashboardDocument } from "@maple/domain/http"
import { Schema } from "effect"

const query = (id: string, groupBy: ReadonlyArray<string>, dataSource: "traces" | "logs" = "traces") => ({
	id,
	name: "A",
	enabled: true,
	dataSource,
	aggregation: "count",
	whereClause: "",
	addOns: { groupBy: groupBy.length > 0, having: false, orderBy: false, limit: false, legend: false },
	groupBy,
})

const stat = (id: string) => ({
	visualization: "stat",
	dataSource: {
		kind: "query",
		resultShape: "timeseries",
		queries: [query(`${id}-q`, [])],
		transform: { reduceToValue: { field: "A", aggregate: "sum" } },
	},
	display: { title: `Requests ${id}`, unit: "number" },
})

const chart = (id: string, index: number) => ({
	visualization: "chart",
	dataSource: {
		kind: "query",
		resultShape: "timeseries",
		queries: [query(`${id}-q`, ["service.name"], index % 2 === 0 ? "traces" : "logs")],
	},
	display: {
		title: `Throughput by service ${id}`,
		chartId: index % 2 === 0 ? "query-builder-area" : "query-builder-line",
		stacked: index % 2 === 0,
		unit: "number",
		chartPresentation: { legend: "visible", showPoints: false },
	},
})

const table = (id: string, rows: number) => ({
	visualization: "list",
	dataSource: {
		kind: "query",
		resultShape: "list",
		queries: [{ ...query(`${id}-q`, []), whereClause: "root_only = true" }],
		limit: rows,
	},
	display: {
		title: `Recent traces ${id}`,
		listDataSource: "traces",
		listWhereClause: "",
		listLimit: rows,
		listRootOnly: true,
		columns: [
			{ field: "serviceName", header: "Service" },
			{ field: "spanName", header: "Span" },
			{ field: "durationMs", header: "Duration", unit: "duration_ms", align: "right" },
			{ field: "statusCode", header: "Status" },
		],
	},
})

export interface BoardSpec {
	readonly id: string
	readonly tiles: number
	/** Rows each table tile asks for. */
	readonly tableRows: number
}

/** A dashboard as it is stored (the `dashboards` row's `payload_json`). */
export type BoardDocument = typeof DashboardDocument.Encoded

/** A board of `tiles` widgets: bands of 4 stats (h 2), 2 charts (h 6), 1 table (h 5). */
export const boardDocument = (spec: BoardSpec): BoardDocument => {
	const widgets: Array<Record<string, unknown>> = []
	let y = 0
	let band = 0
	while (widgets.length < spec.tiles) {
		const kind = band % 3
		const columns = kind === 0 ? [0, 3, 6, 9] : kind === 1 ? [0, 6] : [0]
		const w = kind === 0 ? 3 : kind === 1 ? 6 : 12
		const h = kind === 0 ? 2 : kind === 1 ? 6 : 5
		for (const x of columns) {
			if (widgets.length >= spec.tiles) break
			const id = `w${widgets.length}`
			const body =
				kind === 0 ? stat(id) : kind === 1 ? chart(id, widgets.length) : table(id, spec.tableRows)
			widgets.push({ id, ...body, layout: { x, y, w, h } })
		}
		y += h
		band++
	}
	const document = {
		id: spec.id,
		name: `Bench board ${spec.tiles}`,
		timeRange: { type: "relative", value: "6h" },
		widgets,
		createdAt: "2026-11-01T00:00:00.000Z",
		updatedAt: "2026-11-01T00:00:00.000Z",
		schemaVersion: 3,
	}
	// Decoded and encoded again: fails here, not in the page, when the document drifts from the schema.
	return Schema.encodeSync(DashboardDocument)(Schema.decodeUnknownSync(DashboardDocument)(document))
}
