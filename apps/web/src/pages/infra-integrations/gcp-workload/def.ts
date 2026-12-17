// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Google Cloud workload page's props, Model, messages and reads. */
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { GCP_INFRA_SERVICE_IDS, type GcpInfraServiceId } from "@maple/domain/gcp-infra"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import * as Chart from "@maple/views/kit/charts/Chart"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { GCP_CLOUD_SQL_INVENTORY_QUERY, gcpResourceQuery } from "../model/gcp/inventory"
import { InfraGcpResourceSearch } from "../../../route/search"
import { nativePageProps } from "../../../context"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ReadGcpFleet, ReadGcpResources } from "../../../queries/gcp-infra"
import {
	ReadGcpOverview,
	ReadGcpStatementSpans,
	ReadGcpTimeseries,
	ReadGcpTopQueries,
	ReadGcpTraceSide,
} from "../../../queries/gcp-workload"
import { type InfraWindow, ResolveInfraWindow } from "../../../queries/infra"
import { FrameFields, reloadSpin, windowArgs } from "../../infra/kit/Frame"
import { valueOf } from "../../infra/kit/results"
import { bucketSecondsOf, keysOf, peekOf, statementsOf } from "./derive"
import { statementSpansInput } from "./peek"

export const DEFAULT_PRESET = "1h"
export const THEME_TOKENS = INFRA_CHART_TOKENS

export const WorkloadProps = nativePageProps({
	service: Schema.String,
	name: Schema.String,
	search: InfraGcpResourceSearch,
})
export type WorkloadProps = typeof WorkloadProps.Type
export type WorkloadSearch = WorkloadProps["search"]

/** The route's service, when it names one Maple reads. */
export const serviceOf = (service: string): GcpInfraServiceId | undefined =>
	Option.getOrUndefined(Arr.findFirst(GCP_INFRA_SERVICE_IDS, (candidate) => candidate === service))

export const WorkloadModel = Schema.Struct({
	charts: Schema.Record(Schema.String, Chart.Model),
	showAllQueries: Schema.Boolean,
	...FrameFields,
})
export type WorkloadModel = typeof WorkloadModel.Type

export const WorkloadMessage = UiSchema.TaggedEnum({
	GotChartMessage: { chartId: Schema.String, message: Chart.Message },
	GotLinkedCursor: { message: LinkedCursorMessage },
	ClickedRetryTimeseries: {},
	ClickedShowAllQueries: {},
	ClickedStatement: { queryHash: Schema.String },
	ClosedQueryPeek: {},
	ClickedRetryStatementSpans: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
})
export type WorkloadMessage = typeof WorkloadMessage.Type

export const CompleteWorkloadReloadSpin = reloadSpin("infra-gcp-workload/CompleteReloadSpin", (version) =>
	WorkloadMessage.CompletedReloadSpin({ version }),
)

type Ctx = Readonly<{
	props: WorkloadProps
	queries: Readonly<{ window: AsyncResult.AsyncResult<InfraWindow, unknown> }>
}>

/** The org, the window, the service and its keys, once the window resolves on a known service. */
const scopeOf = ({ props, queries }: Ctx) => {
	const service = serviceOf(props.service)
	const window = AsyncResult.isSuccess(queries.window) ? queries.window.value.window : undefined
	return service === undefined || window === undefined
		? undefined
		: { orgId: props.context.orgId, service, window, keys: keysOf(service, props.name, props.search) }
}

export const WorkloadDef = Html.component({
	name: "GcpWorkloadPage",
	props: WorkloadProps,
	model: WorkloadModel,
	message: WorkloadMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		timeseries: {
			query: ReadGcpTimeseries,
			args: (ctx) => {
				const scope = scopeOf(ctx)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(scope), (scope) => ({
						orgId: scope.orgId,
						...scope.window,
						bucketSeconds: bucketSecondsOf(scope.window),
						source: scope.service,
						keys: scope.keys,
					})),
				)
			},
		},
		resource: {
			query: ReadGcpResources,
			args: (ctx) => {
				const scope = scopeOf(ctx)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(scope), (scope) => ({
						orgId: scope.orgId,
						...gcpResourceQuery(scope.service, scope.keys),
					})),
				)
			},
		},
		overview: {
			query: ReadGcpOverview,
			args: (ctx) => {
				const scope = scopeOf(ctx)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(scope), (scope) => ({
						orgId: scope.orgId,
						...scope.window,
						namespace: ctx.props.context.pinnedNamespace,
					})),
				)
			},
		},
		/** A GKE container's cluster nodes. */
		nodes: {
			query: ReadGcpTimeseries,
			args: (ctx) => {
				const scope = scopeOf(ctx)
				return scope === undefined || scope.service !== "gke"
					? undefined
					: {
							orgId: scope.orgId,
							...scope.window,
							bucketSeconds: bucketSecondsOf(scope.window),
							source: "gkeNodes" as const,
							keys: scope.keys.slice(2),
						}
			},
		},
		sqlInventory: {
			query: ReadGcpResources,
			args: (ctx) => {
				const scope = scopeOf(ctx)
				return scope === undefined || scope.service !== "cloudSql"
					? undefined
					: { orgId: scope.orgId, ...GCP_CLOUD_SQL_INVENTORY_QUERY }
			},
		},
		topQueries: {
			query: ReadGcpTopQueries,
			args: (ctx) => {
				const scope = scopeOf(ctx)
				return scope === undefined || scope.service !== "cloudSql"
					? undefined
					: { orgId: scope.orgId, ...scope.window, keys: scope.keys }
			},
		},
		traceSide: {
			query: ReadGcpTraceSide,
			args: (ctx) => {
				const scope = scopeOf(ctx)
				return scope === undefined || scope.service !== "cloudSql"
					? undefined
					: { orgId: scope.orgId, ...scope.window, keys: scope.keys }
			},
		},
		fleet: {
			query: ReadGcpFleet,
			args: (ctx) => {
				const scope = scopeOf(ctx)
				return scope === undefined || scope.service !== "cloudSql"
					? undefined
					: { orgId: scope.orgId, ...scope.window }
			},
		},
		/** The peeked statement's slowest spans, once it is resolved and traced. */
		statementSpans: {
			query: ReadGcpStatementSpans,
			args: (ctx) => {
				const scope = scopeOf(ctx)
				const rows = valueOf(ctx.queries.topQueries)
				if (scope === undefined || rows === null) return undefined
				const statements = statementsOf(rows, valueOf(ctx.queries.timeseries) ?? [])
				const peek = peekOf(statements, valueOf(ctx.queries.traceSide), ctx.props.search.peek)
				const input = peek === null ? null : statementSpansInput(peek, scope.window)
				return input === null ? undefined : { orgId: scope.orgId, ...input }
			},
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
	},
})
