// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Google Cloud list's props, Model, messages and reads. */
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as Chart from "@maple/views/kit/charts/Chart"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { GcpStatus as GcpStatusRead } from "../../../../page/infra-integrations/gcp/data"
import { GCP_CLOUD_SQL_INVENTORY_QUERY } from "../../../../page/infra-integrations/gcp/inventory"
import { gcpSparklineServices } from "../../../../page/infra-integrations/gcp/list-model"
import { InfraGcpSearch } from "../../../../route/search"
import { nativePageProps } from "../../../context"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ReadGcpFleet, ReadGcpResources, ReadGcpSparks } from "../../../queries/gcp-infra"
import { type InfraWindow, ResolveInfraWindow } from "../../../queries/infra"
import { GcpStatus } from "../../../queries/integrations"
import { FrameFields, reloadSpin, windowArgs } from "../../infra/kit/Frame"
import { valueOf } from "../../infra/kit/results"
import { isMetricsOff, listScopeOf, pageStateOf, resourcesQueryOf, sparksWindow } from "./derive"

export const DEFAULT_PRESET = "1h"
export const THEME_TOKENS = ["--chart-2", "--severity-error", "--muted-foreground"]

export const GcpListProps = nativePageProps({ search: InfraGcpSearch })
export type GcpListProps = typeof GcpListProps.Type
export type GcpSearch = GcpListProps["search"]

export const GcpListModel = Schema.Struct({
	/** The live clock's last tick; connector states that expire on a timer age with it. */
	tickedMs: Schema.NullOr(Schema.Number),
	...FrameFields,
})
export type GcpListModel = typeof GcpListModel.Type

export const GcpListMessage = UiSchema.TaggedEnum({
	TickedLiveClock: { nowMs: Schema.Number },
	TickedStatusRefresh: {},
	TickedFleetRefresh: {},
	TickedResourcesRefresh: {},
	ClickedRetryStatus: {},
	ClickedRetryFleet: {},
	ClickedRetryResources: {},
	ClickedScope: { scope: Schema.optional(Schema.String) },
	ChangedSearch: { value: Schema.String },
	ClickedClearSearch: {},
	ClickedClearRegion: {},
	SelectedProject: { project: Schema.optional(Schema.String) },
	ClickedManageConnections: {},
	SelectedResourceType: { value: Schema.String },
	SelectedResourceProject: { value: Schema.String },
	GotSparklineMessage: { chartId: Schema.String, message: Chart.Message },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
})
export type GcpListMessage = typeof GcpListMessage.Type

export type H = Html.H<GcpListMessage>

export const CompleteGcpReloadSpin = reloadSpin("infra-gcp/CompleteReloadSpin", (version) =>
	GcpListMessage.CompletedReloadSpin({ version }),
)

const rangeOf = (window: AsyncResult.AsyncResult<InfraWindow, unknown>) =>
	AsyncResult.isSuccess(window) ? window.value : undefined

/** What the fleet's reads hang on: the window, and a status that collects. */
const collectingOf = (
	window: AsyncResult.AsyncResult<InfraWindow, unknown>,
	status: GcpStatusRead | null,
	tickedMs: number | null,
) => {
	const resolved = rangeOf(window)
	if (resolved === undefined || status === null) return undefined
	const state = pageStateOf(status, tickedMs ?? resolved.nowMs)
	return state._tag === "Infra" ? { window: resolved.window, connectors: state.connectors } : undefined
}

export const GcpListDef = Html.component({
	name: "GcpListPage",
	props: GcpListProps,
	model: GcpListModel,
	message: GcpListMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		status: { query: GcpStatus, args: ({ props }) => ({ orgId: props.context.orgId }) },
		fleet: {
			query: ReadGcpFleet,
			args: ({ props, model, queries }) => {
				const collecting = collectingOf(queries.window, valueOf(queries.status), model.tickedMs)
				return collecting === undefined
					? undefined
					: { orgId: props.context.orgId, ...collecting.window }
			},
		},
		// The view is settled only once the fleet lands: no sparklines for a view it may leave.
		sparks: {
			query: ReadGcpSparks,
			args: ({ props, model, queries }) => {
				const collecting = collectingOf(queries.window, valueOf(queries.status), model.tickedMs)
				const fleet = valueOf(queries.fleet)
				if (collecting === undefined || fleet === null || isMetricsOff(collecting.connectors, fleet))
					return undefined
				const { view } = listScopeOf(props.search, fleet, collecting.connectors.length > 0)
				const services = gcpSparklineServices(view)
				return services.length === 0
					? undefined
					: { orgId: props.context.orgId, ...sparksWindow(collecting.window), services }
			},
		},
		cloudSqlInventory: {
			query: ReadGcpResources,
			args: ({ props, model, queries }) => {
				const collecting = collectingOf(queries.window, valueOf(queries.status), model.tickedMs)
				const fleet = valueOf(queries.fleet)
				if (collecting === undefined || fleet === null || isMetricsOff(collecting.connectors, fleet))
					return undefined
				const { view } = listScopeOf(props.search, fleet, collecting.connectors.length > 0)
				return view === "cloudSql"
					? { orgId: props.context.orgId, ...GCP_CLOUD_SQL_INVENTORY_QUERY }
					: undefined
			},
		},
		resources: {
			query: ReadGcpResources,
			args: ({ props, model, queries }) => {
				const collecting = collectingOf(queries.window, valueOf(queries.status), model.tickedMs)
				const fleet = valueOf(queries.fleet)
				if (collecting === undefined || fleet === null || isMetricsOff(collecting.connectors, fleet))
					return undefined
				const { view } = listScopeOf(props.search, fleet, collecting.connectors.length > 0)
				return view === "resources"
					? { orgId: props.context.orgId, ...resourcesQueryOf(props.search) }
					: undefined
			},
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
	},
})
