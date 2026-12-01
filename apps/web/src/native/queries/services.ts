// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The services list's reads: the window, the overview rows, their sparklines, the facets (shared with
 * the Overview and the shell), the latency baseline, the open anomaly counts and the deploy commits.
 * Reload invalidates `ServicesTag` (overview, sparklines, facets), as the Foldkit page refreshed those.
 */
import { Query } from "@effect/ui"
import { isMapleService } from "@maple/domain/uptime"
import { V2AnomalyServiceCount } from "@maple/domain/http/v2"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import {
	getCustomChartServiceSparklines,
	serviceSparklineBucketSeconds,
} from "@maple/web-data/warehouse/custom-charts"
import {
	getServiceHealthBaseline,
	getServiceOverview,
	type GetServiceOverviewInput,
} from "@maple/web-data/warehouse/services"
import { Array as Arr, Clock, Effect, Record as Rec, Schema } from "effect"
import { IdleTtl } from "../../data/idle-ttl"
import { ServicesFacetsResponse } from "../../data/services-facets-probe"
import { resolveWindow } from "../../data/time-range"
import { firstLine, readCommitDetails } from "../../page/kit/commit-card"
import { perSecondRates } from "../pages/services/list-derive"
import { CommitSummaries, LatencyBaseline, ServiceRow, Sparklines } from "../pages/services/list-data"
import { cachedRead } from "./define"
import { openAnomaliesRead, overviewFacetsRead } from "./overview"
import { warehouseRead } from "./warehouse"

/** Reload's reads: the overview, sparklines and facets. */
export const ServicesTag = Query.Tag("services")
/** The open anomaly counts, which a return to the parked page asks again. */
export const ServicesAnomaliesTag = Query.Tag("services-anomalies")
/** The facets alone, which the rail's Try again asks again. */
export const ServicesFacetsTag = Query.Tag("services-facets")

export const ServicesWindow = Schema.Struct({
	window: Schema.Struct({ startTime: Schema.String, endTime: Schema.String }),
	nowMs: Schema.Number,
})
export type ServicesWindow = typeof ServicesWindow.Type

/** Snapped on entry, re-resolved against the real clock on each Reload (`refreshVersion`). */
export class ResolveServicesWindow extends Query.Service<ResolveServicesWindow>()(
	"maple/ResolveServicesWindow",
	{
		args: {
			startTime: Schema.optional(Schema.String),
			endTime: Schema.optional(Schema.String),
			preset: Schema.String,
			timeZone: Schema.String,
			refreshVersion: Schema.Number,
			/** Grows on each return to the parked page, which re-resolves the window as entry does. */
			visit: Schema.Number,
		},
		success: ServicesWindow,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({
			window: resolveWindow(
				{ startTime, endTime, preset, snap: refreshVersion === 0, timeZone },
				nowMs,
			),
			nowMs,
		})),
	)
}

const Names = Schema.optional(Schema.Array(Schema.String))

/** The overview, sparklines and baseline input: the window plus the URL filters, pin applied. */
export const OverviewInput = Schema.Struct({
	startTime: Schema.String,
	endTime: Schema.String,
	environments: Names,
	namespaces: Names,
	commitShas: Names,
	excludedEnvironments: Names,
	excludedNamespaces: Names,
	excludedCommitShas: Names,
})
export type OverviewInput = typeof OverviewInput.Type

export const OverviewArgs = Schema.Struct({ orgId: Schema.String, input: OverviewInput })
export type OverviewArgs = typeof OverviewArgs.Type

const toWarehouseInput = (input: OverviewInput): GetServiceOverviewInput => ({
	startTime: input.startTime,
	endTime: input.endTime,
	environments: input.environments,
	namespaces: input.namespaces,
	commitShas: input.commitShas,
	excludedEnvironments: input.excludedEnvironments,
	excludedNamespaces: input.excludedNamespaces,
	excludedCommitShas: input.excludedCommitShas,
})

/** The overview rows; Maple's own services (uptime checks) stay off the list. */
export const servicesOverviewRead = cachedRead({
	operation: "getServiceOverview",
	idleTtlMs: IdleTtl.serviceOverview,
	schema: Schema.Array(ServiceRow),
	orgId: (args: OverviewArgs) => args.orgId,
	input: (args: OverviewArgs) => ({ data: args.input }),
	load: (args: OverviewArgs) =>
		warehouseRead(
			Effect.map(getServiceOverview({ data: toWarehouseInput(args.input) }), (response) =>
				Arr.filter(response.data, (row) => !isMapleService(row)),
			),
		),
})

export class GetServicesOverview extends Query.Service<GetServicesOverview>()("maple/GetServicesOverview", {
	args: OverviewArgs,
	success: Schema.Array(ServiceRow),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ServicesTag],
}) {
	static readonly layer = this.toLayer(servicesOverviewRead.fetcher)
}

/** Each service's throughput per second and error rate per bucket. */
export const servicesSparklinesRead = cachedRead({
	operation: "getCustomChartServiceSparklines",
	idleTtlMs: IdleTtl.serviceSparklines,
	schema: Sparklines,
	orgId: (args: OverviewArgs) => args.orgId,
	input: (args: OverviewArgs) => ({ data: args.input }),
	load: ({ input }: OverviewArgs) =>
		warehouseRead(
			Effect.map(getCustomChartServiceSparklines({ data: toWarehouseInput(input) }), (response) =>
				Rec.fromEntries(
					Arr.map(Rec.toEntries(response.data), ([service, points]) => [
						service,
						{
							buckets: Arr.map(points, (point) => point.bucket),
							// Per second, like the row's throughput, so a hovered point reads in the same unit.
							throughput: perSecondRates(points, {
								startMs: toEpochMs(input.startTime),
								endMs: toEpochMs(input.endTime),
								bucketSeconds: serviceSparklineBucketSeconds(input.startTime, input.endTime),
							}),
							errorRate: Arr.map(points, (point) => point.errorRate),
						},
					]),
				),
			),
		),
})

export class GetServicesSparklines extends Query.Service<GetServicesSparklines>()(
	"maple/GetServicesSparklines",
	{
		args: OverviewArgs,
		success: Sparklines,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ServicesTag],
	},
) {
	static readonly layer = this.toLayer(servicesSparklinesRead.fetcher)
}

/** The facets, under the key the Overview and the shell's namespace list read. */
export class GetServicesFacets extends Query.Service<GetServicesFacets>()("maple/GetServicesFacets", {
	args: { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String },
	success: ServicesFacetsResponse,
	error: LoadFailure,
	staleTime: "5 minutes",
	tags: [ServicesTag, ServicesFacetsTag],
}) {
	static readonly layer = this.toLayer(overviewFacetsRead.fetcher)
}

export const BaselineArgs = Schema.Struct({
	orgId: Schema.String,
	rangeStartTime: Schema.String,
	environments: Names,
	namespaces: Names,
})
export type BaselineArgs = typeof BaselineArgs.Type

/** The trailing week's p95 per service; Reload leaves it. */
export class GetLatencyBaseline extends Query.Service<GetLatencyBaseline>()(
	"maple/GetServicesLatencyBaseline",
	{
		args: BaselineArgs,
		success: Schema.Array(LatencyBaseline),
		error: LoadFailure,
		staleTime: "5 minutes",
	},
) {
	static readonly layer = this.toLayer(({ rangeStartTime, environments, namespaces }) =>
		warehouseRead(
			Effect.map(
				getServiceHealthBaseline({ data: { rangeStartTime, environments, namespaces } }),
				(response) => response.data,
			),
		),
	)
}

/** The open anomaly counts, under the key the Overview reads them by; Reload leaves them. */
export class ListServicesAnomalies extends Query.Service<ListServicesAnomalies>()(
	"maple/ListServicesAnomalies",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(V2AnomalyServiceCount),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ServicesAnomaliesTag],
	},
) {
	static readonly layer = this.toLayer(openAnomaliesRead.fetcher)
}

/** Every deploy and release sha on screen in one lookup (`commitsKey`), first lines by sha. */
export class GetCommitSummaries extends Query.Service<GetCommitSummaries>()(
	"maple/GetServicesCommitSummaries",
	{
		args: { orgId: Schema.String, key: Schema.String, shas: Schema.String },
		success: CommitSummaries,
		error: LoadFailure,
		staleTime: "5 minutes",
	},
) {
	static readonly layer = this.toLayer(({ key, shas }) =>
		readCommitDetails(key, shas).pipe(
			Effect.mapBoth({
				onFailure: toLoadFailure,
				onSuccess: (response) =>
					Rec.fromEntries(
						Arr.map(response.commits, (commit) => [
							commit.sha,
							{
								provider: commit.provider,
								subject: firstLine(commit.message),
								committedAt: commit.committedAt,
							},
						]),
					),
			}),
		),
	)
}
