// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { VariableValues } from "@maple/query-engine"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, Option, Record as Rec, Schema, String as Str } from "effect"
import { defineNativePage } from "../../native/island"
import { ReadVariableOptions } from "../../native/queries/dashboard-view"
import { ReadTemplateTile } from "../../native/queries/dashboard-templates"
import { dashboardViewSpec } from "../../native/pages/dashboards/view"
import { viewIslandFixturePage } from "../../native/pages/dashboards/view/fixtures"
import type { ViewCase } from "../../native/pages/dashboards/view-states"
import { AppRoute } from "../../route"
import { DASHBOARD, DASHBOARD_ID, fixtureRows, OPTIONS } from "../gcp-dashboard-lab/fixture"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/gcp-dashboard`: the Google Cloud template as a board (Effect UI) in the real shell: tabs,
// Project / Region / Workload filters over the fixture series, and the variables dialog. Writes
// land nowhere.

type Widget = (typeof DASHBOARD.widgets)[number]

/** What the lab reads of a planned query-builder request: its first query's id and filter. */
const PlannedQueries = Schema.Struct({
	queries: Schema.Array(Schema.Struct({ id: Schema.String, whereClause: Schema.optional(Schema.String) })),
})
const decodePlanned = Schema.decodeUnknownOption(PlannedQueries)

/** The widget a request plans, by its first query's id. */
const widgetOf = (queryId: string): Option.Option<Widget> =>
	Arr.findFirst(
		DASHBOARD.widgets,
		(widget) => widget.dataSource.kind === "query" && widget.dataSource.queries[0]?.id === queryId,
	)

/** The picked values, read back from the where clause the plan substituted them into. */
const valuesOf = (whereClause: string): VariableValues =>
	Rec.fromEntries(
		Arr.map([...OPTIONS.entries()], ([name, options]) => {
			const picked = Arr.findFirst(options, (option) => Str.includes(`"${option}"`)(whereClause))
			return [
				name,
				Option.match(picked, {
					onNone: () => ({ value: "", isAll: true, options: [...options] }),
					onSome: (value) => ({ value, isAll: false, options: [...options] }),
				}),
			] as const
		}),
	)

const tiles = ReadTemplateTile.toLayer(({ params }) =>
	Effect.succeed({
		data: Option.getOrElse(
			Option.flatMap(
				Option.flatMap(decodePlanned(params), ({ queries }) => Arr.head(queries)),
				({ id, whereClause }) =>
					Option.map(widgetOf(id), (widget) => fixtureRows(widget, valuesOf(whereClause ?? ""))),
			),
			() => [],
		),
	}),
)

const variableOptions = ReadVariableOptions.toLayer(({ variable }) =>
	Effect.succeed(OPTIONS.get(variable.name) ?? []),
)

const CASE: ViewCase = { document: DASHBOARD, grants: Policy.allPermissions }

export const lab = nativeShellLab("Google Cloud dashboard", {
	path: "/lab/gcp-dashboard",
	items: ["board"],
	route: AppRoute.Dashboard({
		dashboardId: AppRoute.Dashboard.fields.dashboardId.make(DASHBOARD_ID),
		search: {},
	}),
	orgId: "org_lab_gcp_dashboard",
	page: () =>
		defineNativePage(
			"DashboardView",
			viewIslandFixturePage(CASE, { tiles, variableOptions, isChartReady: true }),
			{
				...dashboardViewSpec,
				props: (route, envelope) => ({
					...envelope,
					dashboardId: DASHBOARD_ID,
					search: route.search,
					context: { ...envelope.context, requiresSession: true },
				}),
			},
		),
})
