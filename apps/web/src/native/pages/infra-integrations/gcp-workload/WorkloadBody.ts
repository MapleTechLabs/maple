// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The workload page's body: metrics, the Cloud SQL statements, every chart and a cluster's nodes (Effect UI). */
import type { Html } from "@effect/ui/html"
import type { GcpInfraServiceId } from "@maple/domain/gcp-infra"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import type { TimeWindow } from "../../../../data/time-range"
import { GCP_GKE_NODE_CHARTS, GCP_INFRA_CHARTS } from "../../../../page/infra-integrations/gcp/charts"
import type { BucketPoint } from "../../../../page/infra-integrations/gcp/data"
import { gcpExplorerWhere } from "../../../../page/infra-integrations/gcp/inventory"
import { gcpWorkloadName, gcpWorkloadNoun } from "../../../../page/infra-integrations/gcp/tabs"
import { SectionHeading } from "../../../kit/SectionHeading"
import { type ChartsContext, CorrelationStrips, type TimeSearch, WorkloadCharts } from "./Charts"
import { WorkloadMessage as Msg, type WorkloadMessage } from "./def"
import type { PageData } from "./derive"
import { AppWaitCallout, TopQueries } from "./Sql"
import { LoadingGrid, TraceGapCallout } from "./view"

type H = Html.H<WorkloadMessage>

export type Read<A> = Readonly<{ value: A | null; isWaiting: boolean; failure: LoadFailure | null }>

export type BodyInputs = Readonly<{
	service: GcpInfraServiceId
	window: TimeWindow | null
	data: PageData
	timeseries: Read<ReadonlyArray<BucketPoint>>
	topQueries: Read<unknown>
	showAllQueries: boolean
	peekHash: string | undefined
	timeSearch: TimeSearch
	ctx: ChartsContext<WorkloadMessage>
}>

/** The metrics read failed with nothing to show: the body's Try again is the page's one retry. */
export const isMetricsFailed = (timeseries: Read<unknown>, data: PageData) =>
	timeseries.failure !== null && data.points.length === 0

export const WorkloadBody = (h: H, inputs: BodyInputs, onRetry: WorkloadMessage) => {
	const { service, window, data, timeseries, ctx } = inputs
	if (window === null || (timeseries.value === null && timeseries.failure === null))
		return LoadingGrid(h, service)
	if (timeseries.failure !== null && data.points.length === 0)
		return ErrorState(h, {
			failure: timeseries.failure,
			title: "Couldn't load workload metrics",
			onRetry,
		})
	if (data.points.length === 0)
		return EmptyMessage(h, { dashed: true, className: "py-12" }).children(
			`No metrics arrived for this ${gcpWorkloadNoun(service)} in this window`,
		)
	const isWaiting = timeseries.isWaiting
	const range = { ...window, bucketSeconds: data.bucketSeconds }
	const sql = data.sql
	return h.div
		.attrs({
			class: cn("space-y-6", refreshingClass(isWaiting)),
			"aria-busy": isWaiting ? "true" : undefined,
		})
		.children(
			data.gap === null ||
				data.tracedService === null ||
				(service !== "cloudRun" && service !== "cloudFunctions")
				? null
				: TraceGapCallout(
						h,
						service,
						data.gap,
						data.tracedService,
						data.telemetry.logsService,
						ctx.timeZone,
					),
			sql === undefined || sql.wait === null
				? null
				: AppWaitCallout(
						h,
						sql.wait,
						sql.peak,
						gcpWorkloadName(service, data.keys),
						inputs.timeSearch,
					),
			h.div.class("space-y-6").children(
				CorrelationStrips(h, service, data.points, range, data.instance?.maxConnections ?? null, ctx),
				sql === undefined
					? null
					: TopQueries(h, {
							read: {
								isLoaded: inputs.topQueries.value !== null,
								isWaiting: inputs.topQueries.isWaiting,
								failure: inputs.topQueries.failure,
							},
							rows: data.statements,
							unavailableReason: data.unavailableReason,
							traced: sql.traced,
							showAll: inputs.showAllQueries,
							onStatement: (queryHash) => Msg.ClickedStatement({ queryHash }),
							onShowAll: Msg.ClickedShowAllQueries(),
							peekHash: inputs.peekHash,
						}),
				h.section.class("space-y-3").children(
					SectionHeading(h, { title: "All charts", hint: "each opens in the metrics explorer" }),
					WorkloadCharts(
						h,
						{
							charts: GCP_INFRA_CHARTS[service],
							points: data.points,
							range,
							where: gcpExplorerWhere(service, data.keys),
							timeSearch: inputs.timeSearch,
							idPrefix: "gcp-chart",
						},
						ctx,
					),
				),
			),
		)
}

/** A GKE container's cluster nodes; nothing for any other service or without points. */
export const NodesSection = (
	h: H,
	service: GcpInfraServiceId,
	window: TimeWindow | null,
	data: PageData,
	nodes: Read<ReadonlyArray<BucketPoint>>,
	timeSearch: TimeSearch,
	ctx: ChartsContext<WorkloadMessage>,
) => {
	const points = nodes.value ?? []
	if (service !== "gke" || points.length === 0 || window === null) return null
	const keys = data.keys.slice(2)
	return h.section
		.attrs({
			class: cn("space-y-3", refreshingClass(nodes.isWaiting)),
			"aria-busy": nodes.isWaiting ? "true" : undefined,
		})
		.children(
			SectionHeading(h, {
				title: `Nodes of ${keys[0] ?? ""}`,
				hint: "share of allocatable, averaged over the cluster's nodes",
			}),
			WorkloadCharts(
				h,
				{
					charts: GCP_GKE_NODE_CHARTS,
					points,
					range: { ...window, bucketSeconds: data.bucketSeconds },
					where: gcpExplorerWhere("gkeNodes", keys),
					timeSearch,
					idPrefix: "gcp-nodes",
				},
				ctx,
			),
		)
}
