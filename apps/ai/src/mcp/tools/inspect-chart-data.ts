import { McpAuthInvalidError, McpInvalidInputError, McpQueryError, type McpToolRegistrar } from "./types"
import { Number as Num, Effect, Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { InspectChartDataOutput } from "@maple/mcp-outputs"
import { dataSourceEndpoint } from "@maple/widgets/dashboard"
import { CurrentMcpTenant } from "../tenant"
import { inspectWidget, type InspectWidgetTimeRange } from "../lib/inspect-widget"
import { truncate } from "../lib/format"
import { resolveDashboardTimeRange } from "../lib/resolve-dashboard-time-range"
import { resolveTimeRange } from "../lib/time"
import { loadDashboard } from "../lib/dashboard-mutations"
import { asJson, stringifyJson, stringifyJsonPretty } from "../lib/json"
import * as P from "../lib/params"
import { doc, type DocBlock } from "../lib/tool-doc"

const TOOL = "inspect_chart_data"

type Output = typeof InspectChartDataOutput.Type
type QueryResult = Output["queries"][number]

const decodeRows = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Array(Schema.Record(Schema.String, Schema.Json))),
)

function formatNumber(value: number | null): string {
	if (value === null) return "null"
	if (!Number.isFinite(value)) return String(value)
	if (Math.abs(value) >= 1000) return value.toFixed(0)
	if (Math.abs(value) >= 1) return value.toFixed(2)
	return value.toFixed(4)
}

function queryBlocks(query: QueryResult): ReadonlyArray<DocBlock> {
	const lines: string[] = [`Status: ${query.status}`]
	if (query.builderWarnings && query.builderWarnings.length > 0) {
		lines.push(`Warnings: ${Arr.join(query.builderWarnings, "; ")}`)
	}
	const heading = doc.heading(`Query ${query.queryName} (${query.queryId})`)
	if (query.status === "error" && query.error) {
		lines.push(`Error: ${query.error}`)
		return [heading, doc.text(Arr.join(lines, "\n"))]
	}
	lines.push(`Rows: ${query.stats.rowCount}, Series: ${query.stats.seriesCount}`)
	if (query.stats.firstBucket && query.stats.lastBucket) {
		lines.push(`Time span: ${query.stats.firstBucket} to ${query.stats.lastBucket}`)
	}
	if (query.reducedValue !== undefined) {
		lines.push(`Reduced value: ${formatNumber(query.reducedValue)}`)
	}
	const blocks: Array<DocBlock> = [heading, doc.text(Arr.join(lines, "\n"))]
	if (query.stats.seriesStats.length > 0) {
		const shown = query.stats.seriesStats.slice(0, 10)
		blocks.push(
			doc.text("Series stats:"),
			doc.list([
				...Arr.map(
					shown,
					(series) =>
						`${series.name}: min=${formatNumber(series.min)} max=${formatNumber(series.max)} avg=${formatNumber(series.avg)} (valid=${series.validCount}, null=${series.nullCount}, zero=${series.zeroCount})`,
				),
				...(query.stats.seriesStats.length > 10
					? [`+${Num.subtract(query.stats.seriesStats.length, 10)} more series`]
					: []),
			]),
		)
	}
	if (query.flags.length > 0) blocks.push(doc.text(`Flags: ${Arr.join(query.flags, ", ")}`))
	return blocks
}

function rawSqlCell(value: Schema.Json | undefined): string {
	if (value === null || value === undefined) return "null"
	if (typeof value === "object") return truncate(stringifyJson(value) ?? "[unserializable value]", 60)
	return truncate(String(value), 60)
}

const inspectChartDataDescription =
	"Run a dashboard widget's query and report what it would render: row counts, per-series statistics, sample points, sanity flags and a verdict (looks_healthy, suspicious, broken). " +
	"The mutation tools already run this on the widgets they touch; call it to re-verify after a fix or to check any existing widget. " +
	"If the verdict is not looks_healthy, fix the widget with update_dashboard_widget and inspect again. " +
	"Supports `query` data sources (timeseries and breakdown) and `raw_sql` (executed, rows returned). " +
	"Dashboard variables (`$environment`, ...) are filled in as the board fills them (default, then All, then first option); pass `variables` to pick values. " +
	"Limits: `formulas[]` are not evaluated, only the base queries; the requested window is checked without the UI's auto-fallback; " +
	"a curated `route` data source (service_overview, errors_summary, ...) is not inspected and the result points you to query_data with the widget's params."

export function registerInspectChartDataTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "Inspect Chart Data",
		description: inspectChartDataDescription,
		parameters: Schema.Struct({
			dashboard_id: P.resourceId("dashboard", "Dashboard ID"),
			widget_id: P.text("Widget ID (get_dashboard lists them)"),
			include_points: P.optionalFlag(
				"Return full series for interactive charts when they fit the 2,000-value preview budget. Larger queries keep their summary samples.",
			),
			start_time: P.optionalWindowBound(
				"Start of an override window (pass with end_time; omit both for the widget's pinned timeRange, else the dashboard's)",
			),
			end_time: P.optionalWindowBound("End of the override window (pass with start_time)"),
			variables: P.optionalJson(
				Schema.Record(Schema.String, Schema.String),
				'Dashboard variable values by name, as the picker would set them, e.g. {"environment":"production"}; "$__all" selects All. Omitted variables take the board\'s own value (default, then All, then first option).',
			),
		}),
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Inspecting chart data"],
		handler: Effect.fn("McpTool.inspectChartData")(function* ({
			dashboard_id,
			widget_id,
			include_points,
			start_time,
			end_time,
			variables,
		}) {
			if ((start_time === undefined) !== (end_time === undefined)) {
				return yield* new McpInvalidInputError({
					message:
						"Pass both start_time and end_time to override the window, or neither to use the widget's.",
					parameter: start_time === undefined ? "start_time" : "end_time",
				})
			}

			const tenant = yield* CurrentMcpTenant
			// The single-board read, so an undecodable board reports its real error, not "not found".
			const dashboard = yield* loadDashboard(dashboard_id, TOOL)

			const widget = dashboard.widgets.find((w) => w.id === widget_id)
			if (!widget) {
				return yield* new McpInvalidInputError({
					message: `Widget not found: ${widget_id} in dashboard ${dashboard_id}. Use get_dashboard to list widget IDs.`,
					parameter: "widget_id",
				})
			}

			let timeRange: InspectWidgetTimeRange
			if (start_time !== undefined && end_time !== undefined) {
				const range = resolveTimeRange(start_time, end_time)
				if (range.requestedHours < 0) {
					return yield* new McpInvalidInputError({
						message: `start_time (${range.st}) is after end_time (${range.et}).`,
						parameter: "start_time",
					})
				}
				timeRange = { startTime: range.st, endTime: range.et, source: "override" }
			} else {
				// A widget pinned to its own window is inspected on that window —
				// otherwise the rows returned here aren't the rows the tile renders.
				const source = widget.timeRange ? ("widget" as const) : ("dashboard" as const)
				const resolved = resolveDashboardTimeRange(widget.timeRange ?? dashboard.timeRange)
				if (resolved) {
					timeRange = { startTime: resolved.startTime, endTime: resolved.endTime, source }
				} else {
					const fallback = resolveTimeRange(undefined, undefined, 6)
					timeRange = { startTime: fallback.st, endTime: fallback.et, source: "fallback" }
				}
			}

			// Variable options come from the board's window (or the override), not a pinned tile's.
			const boardWindow = Option.getOrElse(
				Option.fromNullishOr(
					timeRange.source === "override"
						? timeRange
						: resolveDashboardTimeRange(dashboard.timeRange),
				),
				() => timeRange,
			)

			const declared = Arr.map(dashboard.variables ?? [], (variable) => variable.name)
			const unknown = Arr.filter(Rec.keys(variables ?? {}), (name) => !declared.includes(name))
			if (unknown.length > 0) {
				return yield* new McpInvalidInputError({
					message: `Unknown dashboard variable(s): ${Arr.join(unknown, ", ")}. This dashboard declares ${declared.length === 0 ? "no variables" : Arr.join(declared, ", ")}.`,
					parameter: "variables",
				})
			}

			const outcome = yield* inspectWidget({
				tenant,
				includePoints: include_points === true,
				dashboardName: dashboard.name,
				widget,
				timeRange,
				variables: dashboard.variables,
				variableOverrides: variables,
				variablesTimeRange: boardWindow,
			})

			const used =
				outcome.kind === "supported" || outcome.kind === "raw_sql" ? outcome.variables.used : {}
			const base = {
				dashboardId: dashboard.id,
				dashboardName: dashboard.name,
				timeRange,
				...(Rec.isEmptyRecord(used) ? undefined : { variables: used }),
			}
			const widgetInfo = {
				id: widget.id,
				...Option.match(Option.fromUndefinedOr(widget.display.title), {
					onNone: () => undefined,
					onSome: (title) => ({ title }),
				}),
				visualization: widget.visualization,
				...Option.match(Option.fromUndefinedOr(widget.display.unit), {
					onNone: () => undefined,
					onSome: (unit) => ({ displayUnit: unit }),
				}),
				hasFormulaWarning: false,
				hasUnsupportedTransform: false,
			}

			switch (outcome.kind) {
				case "supported": {
					const { data } = outcome
					const outcomeKind: Output["outcome"] = "inspected"
					return {
						...base,
						outcome: outcomeKind,
						widget: data.widget,
						timeRange: data.timeRange,
						queries: Arr.map(data.queries, ({ spec, ...query }) => {
							const json = spec === undefined ? Option.none() : asJson(spec)
							return Option.isSome(json) ? { ...query, spec: json.value } : query
						}),
						verdict: data.verdict,
						flags: data.flags,
						notes: data.notes,
					}
				}
				case "raw_sql": {
					const { data } = outcome
					const verdict: Output["verdict"] =
						data.status === "error"
							? "broken"
							: data.rowCount === 0
								? "suspicious"
								: "looks_healthy"
					const outcomeKind: Output["outcome"] = "raw_sql"
					return {
						...base,
						outcome: outcomeKind,
						widget: { ...widgetInfo, endpoint: data.endpoint },
						timeRange: data.timeRange,
						queries: [],
						verdict,
						flags: [],
						notes: outcome.variables.notes,
						rawSql: {
							sql: data.sql,
							...Option.match(Option.fromUndefinedOr(data.expandedSql), {
								onNone: () => undefined,
								onSome: (expandedSql) => ({ expandedSql }),
							}),
							status: data.status,
							...Option.match(Option.fromUndefinedOr(data.error), {
								onNone: () => undefined,
								onSome: (error) => ({ error }),
							}),
							rowCount: data.rowCount,
							columns: data.columns,
							rows: Option.getOrElse(decodeRows(stringifyJson(data.rows) ?? ""), () => []),
							truncated: data.truncated,
						},
					}
				}
				case "unsupported": {
					const dataSource = asJson(widget.dataSource)
					// Nothing ran, so there is no verdict to report; `suspicious` is the closest
					// member and `outcome` says why.
					const verdict: Output["verdict"] = "suspicious"
					const outcomeKind: Output["outcome"] = "unsupported"
					return {
						...base,
						outcome: outcomeKind,
						widget: {
							...widgetInfo,
							endpoint: dataSourceEndpoint(widget.dataSource) ?? "(typed data source)",
						},
						queries: [],
						verdict,
						flags: [],
						notes: [],
						...(Option.isSome(dataSource) ? { dataSource: dataSource.value } : undefined),
					}
				}
				case "skipped":
					return yield* outcome.reason === "denied"
						? new McpAuthInvalidError({
								message: outcome.detail,
								reason: "insufficient_permission",
							})
						: new McpInvalidInputError({
								message: outcome.detail,
								parameter: "widget_id",
							})
				case "inspection_error":
					return yield* new McpQueryError({
						message: `Inspection failed unexpectedly: ${outcome.message}`,
						pipeName: TOOL,
					})
			}
		}),
		render: (output) => {
			const title = `Widget inspection: ${output.widget.title ?? output.widget.id}`
			const scope: Array<readonly [string, string | undefined]> = [
				["Dashboard", output.dashboardName],
				["Visualization", output.widget.visualization],
				["Endpoint", output.widget.endpoint],
			]
			const window = `Time range: ${output.timeRange.startTime} to ${output.timeRange.endTime} (source: ${output.timeRange.source})`
			const recheck = doc.next(
				TOOL,
				{
					dashboard_id: output.dashboardId,
					widget_id: output.widget.id,
					// The same selections, so the recheck runs the chart that was just inspected.
					...Option.match(Option.fromUndefinedOr(output.variables), {
						onNone: () => undefined,
						onSome: (variables) => ({ variables: stringifyJson(variables) }),
					}),
					...(output.timeRange.source === "override"
						? { start_time: output.timeRange.startTime, end_time: output.timeRange.endTime }
						: undefined),
				},
				"re-verify after fixing it with update_dashboard_widget",
			)

			if (output.outcome === "unsupported") {
				return {
					title,
					scope,
					blocks: [
						doc.text(
							"This endpoint is not yet supported by inspect_chart_data. Use the `query_data` tool directly to verify, with the params shown below.",
						),
						// The whole data source: this is the diagnostic path for a widget nothing
						// else could read, so showing exactly what is stored beats a subset.
						...(output.dataSource === undefined
							? []
							: [
									doc.text("Widget definition:"),
									doc.code("json", stringifyJsonPretty(output.dataSource) ?? ""),
								]),
					],
				}
			}

			if (output.outcome === "raw_sql" && output.rawSql !== undefined) {
				const raw = output.rawSql
				const notes = output.notes.length > 0 ? [doc.heading("Notes"), doc.list(output.notes)] : []
				if (raw.status === "error") {
					return {
						title,
						scope,
						blocks: [
							doc.text(window),
							doc.heading("Verdict: BROKEN"),
							doc.text(`Error: ${raw.error ?? "unknown error"}`),
							doc.text(
								"Fix the SQL via update_dashboard_widget and re-run inspect_chart_data to verify.",
							),
							...notes,
						],
						next: [recheck],
					}
				}
				return {
					title,
					scope,
					blocks: [
						doc.text(window),
						doc.heading(`Verdict: ${raw.rowCount === 0 ? "SUSPICIOUS (no rows)" : "OK"}`),
						doc.text(`Rows: ${raw.rowCount} | Columns: ${raw.columns.length}`),
						...(raw.rowCount === 0
							? [
									doc.text(
										"Query executed successfully but returned no rows. Check filters and the time range.",
									),
								]
							: [
									doc.table(
										raw.columns,
										Arr.map(raw.rows, (row) =>
											Arr.map(raw.columns, (col) => rawSqlCell(row[col])),
										),
									),
								]),
						...notes,
					],
					...(raw.truncated
						? { truncation: { shown: raw.rows.length, total: raw.rowCount, noun: "rows" } }
						: undefined),
					...(raw.rowCount === 0 ? { next: [recheck] } : undefined),
				}
			}

			return {
				title,
				scope,
				blocks: [
					...(output.widget.displayUnit
						? [doc.text(`Display unit: ${output.widget.displayUnit}`)]
						: []),
					doc.text(window),
					doc.heading(`Verdict: ${Str.toUpperCase(output.verdict)}`),
					doc.text(
						output.flags.length > 0
							? `Flags: ${Arr.join(output.flags, ", ")}`
							: "No issues detected.",
					),
					...Arr.flatMap(output.queries, queryBlocks),
					...(output.notes.length > 0 ? [doc.heading("Notes"), doc.list(output.notes)] : []),
					...(output.verdict !== "looks_healthy"
						? [
								doc.text(
									`Verdict is '${output.verdict}'. Refine the widget via update_dashboard_widget and re-run inspect_chart_data to verify.`,
								),
							]
						: []),
				],
				...(output.verdict !== "looks_healthy" ? { next: [recheck] } : undefined),
			}
		},
	})
}
