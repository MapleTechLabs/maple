import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { Array as Arr, Clock, DateTime, Effect, Option, Schema, String as Str } from "effect"
import { CurrentMcpTenant } from "../tenant"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import {
	DashboardId,
	PortableDashboardDocument,
	withDocumentFields,
	withPortableContent,
} from "@maple/domain/http"
import { IsoDateTimeString } from "@maple/domain"
import { validateDashboardTimeRange } from "../lib/resolve-dashboard-time-range"
import { MAX_QUERY_RANGE_SECONDS, formatRangeSeconds } from "@maple/query-engine"
import { collectDocumentRenderWarnings } from "../lib/validate-widget-renderability"
import {
	dashboardNotFound,
	toMcpDashboardError,
	optionalJsonText,
	requireRawSqlPermission,
	toDashboardRow,
} from "../lib/dashboard-mutations"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

const TOOL = "update_dashboard"

const decodeIsoDateTimeString = Schema.decodeUnknownSync(IsoDateTimeString)
const decodeDashboardId = Schema.decodeUnknownEffect(DashboardId)

export function registerUpdateDashboardTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "Update Dashboard",
		description:
			"Change a dashboard's name, description or time_range. For widgets use add_dashboard_widget, update_dashboard_widget, remove_dashboard_widget, reorder_dashboard_widgets, or replace_dashboard_widgets for a validated rewrite of the whole list. `dashboard_json` replaces everything unvalidated; use it only to restore a saved document.",
		parameters: Schema.Struct({
			dashboard_id: P.resourceId("dashboard", "Dashboard ID (ids from list_dashboards)"),
			name: P.optionalText("New dashboard name"),
			description: P.optionalText("New dashboard description"),
			time_range: P.optionalText(
				`Relative shorthand: 15m, 6h, 24h, 7d, 2w, 3mo or "today". Up to ${formatRangeSeconds(MAX_QUERY_RANGE_SECONDS)}.`,
			),
			dashboard_json: optionalJsonText(
				PortableDashboardDocument,
				"The whole dashboard as JSON text, in the shape get_dashboard returns; replaces every widget. Prefer replace_dashboard_widgets.",
			),
		}),
		// `dashboard_json` overwrites every widget: the same call cannot be undone.
		hints: { readOnly: false, destructive: true, idempotent: true },
		permission: "dashboards:edit",
		phrases: ["Updating a dashboard"],
		handler: Effect.fn("McpTool.updateDashboard")(function* ({
			dashboard_id,
			name,
			description,
			time_range,
			dashboard_json: portable,
		}) {
			if (time_range) {
				const timeRangeError = validateDashboardTimeRange(time_range)
				if (timeRangeError) {
					return yield* new McpInvalidInputError({
						message: timeRangeError,
						parameter: "time_range",
					})
				}
			}

			const tenant = yield* CurrentMcpTenant
			const persistence = yield* DashboardPersistenceService

			const dashboardIdBranded = yield* decodeDashboardId(dashboard_id).pipe(
				Effect.mapError(() => dashboardNotFound(dashboard_id)),
			)

			const nowMillis = yield* Clock.currentTimeMillis
			const now = decodeIsoDateTimeString(DateTime.formatIso(DateTime.makeUnsafe(nowMillis)))

			const { document: dashboard } = yield* persistence
				.mutate(tenant.orgId, tenant.userId, dashboardIdBranded, (existing) =>
					requireRawSqlPermission(
						tenant.permissions,
						existing.widgets,
						portable?.widgets ?? existing.widgets,
					).pipe(
						// Both branches carry the stored document forward through the shared
						// helpers, so sections, variables and refresh survive every edit.
						Effect.map(() =>
							portable
								? withPortableContent(existing, portable, now)
								: withDocumentFields(
										existing,
										{
											...Option.match(Option.fromUndefinedOr(name), {
												onNone: () => undefined,
												onSome: (name) => ({ name }),
											}),
											...Option.match(Option.fromUndefinedOr(description), {
												onNone: () => undefined,
												onSome: (description) => ({ description }),
											}),
											...(time_range
												? { timeRange: { type: "relative", value: time_range } }
												: undefined),
										},
										now,
									),
						),
					),
				)
				.pipe(Effect.mapError(toMcpDashboardError(TOOL)))

			return {
				dashboard: toDashboardRow(dashboard),
				replaced: portable !== undefined,
				// Advisory only. This tool is the full-replacement / restore escape hatch, so a
				// legacy board carrying an ungrouped pie or a `"GB"` unit must still round-trip.
				renderWarnings: collectDocumentRenderWarnings(dashboard.widgets, {
					variableNames: Arr.map(dashboard.variables ?? [], (v) => v.name),
				}),
			}
		}),
		render: (output) => ({
			title: "Dashboard Updated",
			blocks: [
				doc.fields([
					["ID", output.dashboard.id],
					["Name", output.dashboard.name],
					["Description", output.dashboard.description],
					["Widgets", output.dashboard.widgetCount],
					["Updated", Str.slice(0, 19)(output.dashboard.updatedAt)],
				]),
				...(output.renderWarnings.length > 0
					? [doc.heading("Render warnings (saved anyway)"), doc.list(output.renderWarnings)]
					: []),
			],
		}),
	})
}
