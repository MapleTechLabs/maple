import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { Effect, Schema, Array as Arr, Option } from "effect"
import {
	MCP_PANEL_TYPES,
	MCP_VISUALIZATIONS,
	RawSqlDisplayType,
	TimeRangeSchema,
	WidgetDisplayConfigSchema,
	WidgetLayoutSchema,
} from "@maple/domain/http"
import {
	DATA_SOURCE_VARIANTS,
	defaultSizeForPanelType,
	findNextWidgetPosition,
	generateWidgetId,
	optionalDataSourceJson,
	optionalJsonText,
	toDashboardRow,
	withDashboardMutationResult,
	type DashboardWidget,
} from "../lib/dashboard-mutations"
import { buildRawSqlDataSource, validateRawSql, withScalarReduction } from "../lib/raw-sql-widget"
import { makeProductEventsFunnelDataSource, makeProductEventsPathsDataSource } from "@maple/widgets/dashboard"
import { resolvePanelType } from "../lib/panel-type"
import { formatRenderIssues, validateWidgetRenderability } from "../lib/validate-widget-renderability"
import {
	collectBlockingBuilderWarnings,
	inspectWidgetsAfterMutation,
	validationDoc,
} from "../lib/inspect-widget"
import { CurrentMcpTenant } from "../tenant"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

const TOOL = "add_dashboard_widget"

const invalid = (message: string, example?: string, parameter?: string) =>
	new McpInvalidInputError({
		message,
		...Option.match(Option.fromUndefinedOr(example), {
			onNone: () => undefined,
			onSome: (example) => ({ example }),
		}),
		...Option.match(Option.fromUndefinedOr(parameter), {
			onNone: () => undefined,
			onSome: (parameter) => ({ parameter }),
		}),
	})

export function registerAddDashboardWidgetTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "Add Dashboard Widget",
		// The panel-type list is the `panel_type` enum, where it is binding; do not repeat it here.
		description:
			"Add one widget to a dashboard. Pick `panel_type`, then one of: `data_source_json` plus `display_json` (query builder); " +
			"`sql` (raw ClickHouse, must reference `$__orgFilter`; read describe_warehouse_tables first for table and column names); " +
			"`display_json.funnel.steps` with panel_type funnel; `display_json.paths` with panel_type paths (the last two derive their data source). " +
			"Read describe_dashboard_schema before authoring: data-source kinds, units (`percent` is a 0-1 fraction, `percent_100` is 0-100, the reverse of Grafana), aggregations, group-by tokens. " +
			"Layout is auto-placed unless layout_json is given. The result carries a validation verdict; suspicious or broken means the chart will not render meaningfully as saved.",
		parameters: Schema.Struct({
			dashboard_id: P.resourceId("dashboard", "Dashboard ID (ids from list_dashboards)"),
			// The enum is the list: a newly `mcpExposed` widget type is advertised and accepted
			// from the same table.
			panel_type: P.optionalOneOf(
				MCP_PANEL_TYPES,
				"The widget kind, not its title (title goes in display_json.title). chartId and the raw-SQL display type are derived from it.",
			),
			visualization: P.optionalOneOf(
				MCP_VISUALIZATIONS,
				"Legacy spelling of panel_type. It folds line/bar/area into `chart` and needs display_json.chartId to tell them apart; prefer panel_type.",
			),
			sql: P.optionalText(
				'Raw ClickHouse SQL with macros; `$__orgFilter` is required. Builds a `kind: "raw_sql"` data source and ignores data_source_json.',
			),
			display_type: P.optionalOneOf(
				RawSqlDisplayType.literals,
				"Raw-SQL rendering when `sql` is set. Derived from panel_type; pass it only to override.",
			),
			granularity_seconds: P.optionalNumber(
				"Bucket size for a raw-SQL timeseries; computed from the dashboard range when omitted.",
			),
			data_source_json: optionalDataSourceJson(
				"The widget's `kind`-discriminated data source as JSON text (describe_dashboard_schema section data_sources). Required for the query-builder path; ignored with `sql`, derived for funnel and paths.",
			),
			display_json: optionalJsonText(
				WidgetDisplayConfigSchema,
				"Display config as JSON text: { title?, unit?, thresholds?, chartId?, columns?, funnel?, paths?, ... } (describe_dashboard_schema section display). Required for the query-builder path; defaults to {} with `sql`.",
			),
			layout_json: optionalJsonText(
				WidgetLayoutSchema,
				"Grid rectangle { x, y, w, h } on the 12-column grid, as JSON text. Omit to auto-place.",
			),
			widget_id: P.optionalText("Stable id for the widget; a UUID when omitted."),
			time_range_json: P.optionalJson(
				TimeRangeSchema,
				'Pin the widget to its own window instead of the dashboard\'s: {"type":"relative","value":"30m"} or {"type":"absolute","startTime":"...","endTime":"..."} (ISO 8601). ' +
					'Only for a tile that means a different window (a 30-minute "active now" stat on a 7-day board); the header labels the override.',
			),
		}),
		hints: { readOnly: false, destructive: false, idempotent: false },
		permission: "dashboards:edit",
		phrases: ["Adding a widget"],
		handler: Effect.fn("McpTool.addDashboardWidget")(function* ({
			dashboard_id,
			panel_type,
			visualization,
			sql,
			display_type,
			granularity_seconds,
			data_source_json,
			display_json,
			layout_json,
			widget_id,
			time_range_json,
		}) {
			const useRawSql = sql !== undefined

			const decodedDisplay: DashboardWidget["display"] = display_json ?? {}

			// A product-event funnel is defined by `display_json.funnel.steps` alone:
			// its data source is derived from that definition, so a caller need not
			// (and should not) hand-assemble the route.
			const funnelSteps = decodedDisplay.funnel?.steps
			const funnelDefinition =
				funnelSteps !== undefined && funnelSteps.length > 0
					? {
							steps: funnelSteps,
							keyBy: decodedDisplay.funnel?.keyBy,
							windowSeconds: decodedDisplay.funnel?.windowSeconds,
							breakdownBy: decodedDisplay.funnel?.breakdownBy,
							filters: decodedDisplay.funnel?.filters,
							variant: decodedDisplay.funnel?.variant,
						}
					: undefined
			// Likewise a paths widget: `display_json.paths` is the whole definition.
			const pathsDefinition = decodedDisplay.paths

			// A markdown note reads nothing, so its data source is always `{ kind: "static" }`.
			const isMarkdown = panel_type === "markdown" || visualization === "markdown"
			if (
				!useRawSql &&
				!isMarkdown &&
				funnelDefinition === undefined &&
				pathsDefinition === undefined &&
				(!data_source_json || !display_json)
			) {
				return yield* invalid(
					"add_dashboard_widget requires either `sql` (raw ClickHouse SQL path), both `data_source_json` and `display_json` (structured-query path), a `display_json.funnel.steps` definition (product-event funnel), or a `display_json.paths` definition (paths). " +
						'A markdown note is `panel_type: "markdown"` with `display_json: {"markdown":{"content":"..."}}` (its data source is `{"kind":"static"}`). ' +
						`data_source_json shapes: ${DATA_SOURCE_VARIANTS}.`,
					'{ "sql": "SELECT count() FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)" }',
				)
			}

			// One decision, one field. `panel_type` is preferred; `visualization`
			// stays accepted so agents and transcripts written against the old
			// surface keep working.
			const panelResolution = resolvePanelType({
				panel_type,
				visualization,
				chartId: decodedDisplay.chartId,
			})
			if (!panelResolution.ok) {
				return yield* invalid(panelResolution.error, panelResolution.example, "panel_type")
			}
			const panel = panelResolution.resolved

			let dataSource: DashboardWidget["dataSource"]
			if (useRawSql) {
				// `list` has no raw-SQL rendering, so `rawSqlDisplayTypeFor` used to
				// fall back to `"line"` and the widget silently became a line chart.
				if (panel.rawSqlDisplayType === undefined) {
					return yield* invalid(
						`\`panel_type: "${panel.panelType}"\` has no raw-SQL rendering, so passing \`sql\` would silently render it as a line chart. For tabular SQL results use \`panel_type: "table"\`; a list is configured via \`display_json.listDataSource\` instead.`,
						'{ "panel_type": "table", "sql": "SELECT ..." }',
					)
				}
				const displayType = display_type ?? panel.rawSqlDisplayType
				dataSource = buildRawSqlDataSource({
					visualization: panel.visualization,
					sql,
					displayType,
					...Option.match(Option.fromUndefinedOr(granularity_seconds), {
						onNone: () => undefined,
						onSome: (granularity_seconds) => ({ granularitySeconds: granularity_seconds }),
					}),
				})
			} else if (funnelDefinition !== undefined && !data_source_json) {
				if (panel.visualization !== "funnel") {
					return yield* invalid(
						`\`display_json.funnel.steps\` defines a product-event funnel, which only \`panel_type: "funnel"\` renders (got \`${panel.panelType}\`).`,
						'{ "panel_type": "funnel", "display_json": "{\\"title\\":\\"Signup funnel\\",\\"funnel\\":{\\"steps\\":[{\\"kind\\":\\"page\\",\\"pagePath\\":\\"/pricing\\"},{\\"kind\\":\\"event\\",\\"eventName\\":\\"signup_completed\\"}]}}" }',
					)
				}
				dataSource = makeProductEventsFunnelDataSource(funnelDefinition)
			} else if (pathsDefinition !== undefined || panel.visualization === "paths") {
				// A paths panel has exactly one source, derived from its definition.
				// A caller-supplied one would feed the chart rows it cannot read.
				if (data_source_json) {
					return yield* invalid(
						'`panel_type: "paths"` derives its data source from `display_json.paths`; do not pass `data_source_json`.',
						'{ "panel_type": "paths", "display_json": "{\\"title\\":\\"After signup\\",\\"paths\\":{\\"anchor\\":{\\"kind\\":\\"event\\",\\"eventName\\":\\"signup_completed\\"}}}" }',
					)
				}
				if (pathsDefinition === undefined) {
					return yield* invalid(
						'`panel_type: "paths"` needs `display_json.paths` with an `anchor` (`{ "kind": "event", "eventName": … }` or `{ "kind": "page", "pagePath": … }`).',
						'{ "panel_type": "paths", "display_json": "{\\"title\\":\\"After signup\\",\\"paths\\":{\\"anchor\\":{\\"kind\\":\\"event\\",\\"eventName\\":\\"signup_completed\\"}}}" }',
					)
				}
				if (panel.visualization !== "paths") {
					return yield* invalid(
						`\`display_json.paths\` defines a paths widget, which only \`panel_type: "paths"\` renders (got \`${panel.panelType}\`).`,
						'{ "panel_type": "paths", "display_json": "{\\"title\\":\\"After signup\\",\\"paths\\":{\\"anchor\\":{\\"kind\\":\\"event\\",\\"eventName\\":\\"signup_completed\\"},\\"depth\\":3}}" }',
					)
				}
				dataSource = makeProductEventsPathsDataSource(pathsDefinition)
			} else if (isMarkdown && data_source_json === undefined) {
				dataSource = { kind: "static" }
			} else {
				if (data_source_json === undefined) {
					return yield* invalid(
						"The structured-query path needs `data_source_json`.",
						'{ "panel_type": "line", "data_source_json": "{\\"kind\\":\\"query\\", …}", "display_json": "{}" }',
						"data_source_json",
					)
				}
				dataSource = data_source_json
				// A scalar tile reads `data[0].value`, so without a reduction it
				// renders `[object Object]`. The raw-SQL path has always injected
				// this; the structured path never did, which made every
				// MCP-authored stat and gauge broken by default.
				dataSource = withScalarReduction(dataSource, panel.meta.isScalar)
			}

			// The canonical `chartId` for the panel type, unless the caller pinned
			// one. This is what makes `panel_type: "bar"` reachable at all on the
			// structured path — previously the only way was a hand-written
			// `display_json.chartId` that no documentation mentioned.
			const display: DashboardWidget["display"] =
				panel.chartId !== undefined && decodedDisplay.chartId === undefined
					? { ...decodedDisplay, chartId: panel.chartId }
					: decodedDisplay

			// Reject clauses the query engine can't honor BEFORE persisting, so a
			// mis-scoped widget (dropped filter / group-by) can never be saved
			// silently. Raw-SQL widgets short-circuit (no query-builder warnings).
			const blockingWarnings = yield* collectBlockingBuilderWarnings(dataSource)
			if (blockingWarnings.length > 0) {
				return yield* invalid(
					`This widget's query has clauses the engine can't honor, which would silently change what the chart shows (the widget was NOT saved):\n- ${Arr.join(blockingWarnings, "\n- ")}\n\nFix and retry. Notes: span/resource attributes work automatically (e.g. \`query.context = "x"\`) but cap at 5 attr filters; logs/metrics accept only a fixed set of filter/groupBy keys; prefix non-allowlisted groupBy keys with \`attr.\`.`,
				)
			}

			const explicitLayout = layout_json
			const timeRange = time_range_json

			const newId = widget_id ?? generateWidgetId()

			const { dashboard, result: renderWarnings } = yield* withDashboardMutationResult(
				dashboard_id,
				TOOL,
				(existingWidgets, existingDashboard) =>
					Effect.gen(function* () {
						const variableNames = Arr.map(existingDashboard.variables ?? [], (v) => v.name)
						if (useRawSql) {
							const sqlError = validateRawSql(sql, { variableNames })
							if (sqlError !== null) {
								return yield* invalid(
									sqlError,
									"SELECT count() FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
								)
							}
						}
						const renderIssues = validateWidgetRenderability({
							widget: { visualization: panel.visualization, dataSource, display },
							panelType: panel.panelType,
							variableNames,
						})
						if (renderIssues.fatal.length > 0) {
							return yield* invalid(
								`This widget cannot render as configured (it was NOT saved):\n${formatRenderIssues({ fatal: renderIssues.fatal, warnings: [] })}`,
							)
						}

						if (Arr.some(existingWidgets, (w) => w.id === newId)) {
							return yield* invalid(
								`Widget id "${newId}" already exists on dashboard ${dashboard_id}. To change that widget use update_dashboard_widget widget_id="${newId}" (title, chart_id or patch_json for a partial edit); to add another, pass a different widget_id or omit it.`,
								undefined,
								"widget_id",
							)
						}

						const layout =
							explicitLayout ??
							(() => {
								// Keyed off the panel type, not the visualization: a gauge
								// carries an `mcpWidth` override that `"chart"` would lose.
								const size = defaultSizeForPanelType(panel.panelType)
								const position = findNextWidgetPosition(existingWidgets, size.w)
								return { ...position, w: size.w, h: size.h }
							})()

						const widget: DashboardWidget = {
							id: newId,
							visualization: panel.visualization,
							dataSource,
							display,
							layout,
							// Absent unless asked for: the key must not exist at all, so the
							// widget reads as "follows the dashboard range".
							...(timeRange ? { timeRange } : undefined),
						}

						return {
							widgets: [...existingWidgets, widget],
							result: renderIssues.warnings,
						}
					}),
			)

			const added = dashboard.widgets.find((w) => w.id === newId)

			const tenant = yield* CurrentMcpTenant
			const validation = yield* inspectWidgetsAfterMutation({
				tenant,
				dashboard,
				widgetIds: [newId],
				validate: true,
			})

			return {
				dashboard: toDashboardRow(dashboard),
				widgetId: newId,
				...(validation.ran ? { validation } : undefined),
				panelType: panel.panelType,
				visualization: panel.visualization,
				...Option.match(Option.fromUndefinedOr(added), {
					onNone: () => undefined,
					onSome: (added) => ({
						layout: {
							x: added.layout.x,
							y: added.layout.y,
							w: added.layout.w,
							h: added.layout.h,
						},
					}),
				}),
				...(timeRange ? { widgetTimeRange: timeRange } : undefined),
				renderWarnings: [...renderWarnings],
			}
		}),
		render: (output) => {
			const validation =
				output.validation === undefined
					? { blocks: [], next: [] }
					: validationDoc(output.validation, { single: true, dashboardId: output.dashboard.id })
			const pinned = output.widgetTimeRange
			return {
				title: "Widget Added",
				blocks: [
					doc.fields([
						["Dashboard", `${output.dashboard.name} (${output.dashboard.id})`],
						["Widget ID", output.widgetId],
						["Panel type", `${output.panelType} (visualization: ${output.visualization})`],
						[
							"Time range",
							Option.getOrUndefined(
								Option.map(
									Option.fromUndefinedOr(pinned),
									(pinned) =>
										`pinned to ${pinned.type === "relative" ? `last ${pinned.value}` : `${pinned.startTime} to ${pinned.endTime}`} (not the dashboard's)`,
								),
							),
						],
						[
							"Layout",
							Option.getOrUndefined(
								Option.map(
									Option.fromUndefinedOr(output.layout),
									(layout) => `x=${layout.x} y=${layout.y} w=${layout.w} h=${layout.h}`,
								),
							),
						],
						["Total widgets", output.dashboard.widgetCount],
					]),
					...(output.renderWarnings.length > 0
						? [doc.heading("Render warnings"), doc.list(output.renderWarnings)]
						: []),
					...validation.blocks,
				],
				next: validation.next,
			}
		},
	})
}
