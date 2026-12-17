// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The service page's reads: the window, the Overview (charts, deploys, issues, usage, where it runs,
 * dependencies, uptime, source maps), the tabs (operations, endpoints, profile) and the drawers.
 * Reload invalidates `ServiceDetailTag`; the open issues and the throughput refinement re-read only
 * when their key moves, as the Foldkit page read them.
 */
import { Query } from "effect/ui"
import { V2ErrorIssueListQuery, V2UptimeMonitor } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import {
	getServiceDetailOverview,
	getServiceDetailThroughputRefinement,
} from "@maple/web-data/warehouse/custom-charts"
import { getServiceProfile } from "@maple/web-data/warehouse/profiles"
import { getServiceDeploys } from "@maple/web-data/warehouse/service-deploys"
import {
	getServiceApiOverview,
	getServiceEndpointDetail,
	getServiceEndpointStatusBreakdown,
	getServiceEndpoints,
	getServiceEndpointsTimeseries,
} from "@maple/web-data/warehouse/service-endpoints"
import { getServiceRuntimes, getServiceWorkloads } from "@maple/web-data/warehouse/service-infra"
import { getServiceRuntimePanel } from "@maple/web-data/warehouse/service-runtime-metrics"
import { getServiceDependenciesBundle } from "@maple/web-data/warehouse/service-map"
import { getServiceOperations } from "@maple/web-data/warehouse/service-operations"
import { getServiceUsage } from "@maple/web-data/warehouse/service-usage"
import { Number as Num, Array as Arr, Clock, Effect, Option, Schema, Struct } from "effect"
import { readGrants, SessionTenant } from "../data/session-tenant"
import { resolveWindow } from "../data/time-range"
import { ServiceRuntime } from "../kit/service-runtimes"
import { listServiceSourceMaps, ServiceSourceMaps } from "../kit/source-maps"
import { listMonitors } from "../kit/uptime/commands"
import { MapleApiV2Client } from "../platform/api-clients"
import {
	ApiBucket,
	ApiOverview,
	DependencyBundle,
	Endpoint,
	EndpointDetail,
	Issue,
	Operation,
	OverviewData,
	RefinementPoint,
	RuntimeMetrics,
	ServiceDeploys,
	ServiceProfile,
	StatusRow,
	Usage,
	Workload,
} from "../pages/service-detail/data"
import { warehouseRead } from "./warehouse"

/** Reload's reads: everything but the open issues and the refinement. */
export const ServiceDetailTag = Query.Tag("service-detail")

/** One tag per read a Try again re-asks. */
export const RetryTags = {
	Overview: Query.Tag("service-detail-overview"),
	Operations: Query.Tag("service-detail-operations"),
	Dependencies: Query.Tag("service-detail-dependencies"),
	Endpoints: Query.Tag("service-detail-endpoints"),
	ApiOverview: Query.Tag("service-detail-api-overview"),
	StatusBreakdown: Query.Tag("service-detail-status-breakdown"),
	EndpointSeries: Query.Tag("service-detail-endpoint-series"),
	Profile: Query.Tag("service-detail-profile"),
	Issues: Query.Tag("service-detail-issues"),
	Deploys: Query.Tag("service-detail-deploys"),
	DeployPeek: Query.Tag("service-detail-deploy-peek"),
	EndpointPeek: Query.Tag("service-detail-endpoint-peek"),
} as const

export const DetailWindow = Schema.Struct({
	window: Schema.Struct({ startTime: Schema.String, endTime: Schema.String }),
	nowMs: Schema.Number,
})
export type DetailWindow = typeof DetailWindow.Type

/** Snapped on entry, re-resolved against the clock on each Reload (`refreshVersion`). */
export class ResolveServiceDetailWindow extends Query.Service<ResolveServiceDetailWindow>()(
	"maple/ResolveServiceDetailWindow",
	{
		args: {
			startTime: Schema.optional(Schema.String),
			endTime: Schema.optional(Schema.String),
			preset: Schema.String,
			timeZone: Schema.String,
			refreshVersion: Schema.Number,
		},
		success: DetailWindow,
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

/** The window, the service and the environment filter (`GetCustomChartServiceDetailInput`). */
export const DetailInput = Schema.Struct({
	serviceName: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	environments: Names,
})
export type DetailInput = typeof DetailInput.Type

const withOrg = <F extends Schema.Struct.Fields>(fields: F) => ({ orgId: Schema.String, ...fields })

/** The charts, releases and environments in one request. */
export class GetServiceDetailOverview extends Query.Service<GetServiceDetailOverview>()(
	"maple/GetServiceDetailOverview",
	{
		args: withOrg({ input: DetailInput }),
		success: OverviewData,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ServiceDetailTag, RetryTags.Overview],
	},
) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(
			Effect.map(
				getServiceDetailOverview({ data: { ...input, environments: input.environments } }),
				(response) => ({
					points: response.data,
					releases: response.releases,
					environments: response.environments,
				}),
			),
		),
	)
}

/** Exact pre-sampling volume while sampling is on over every environment. */
export class GetServiceDetailRefinement extends Query.Service<GetServiceDetailRefinement>()(
	"maple/GetServiceDetailRefinement",
	{
		args: withOrg({ input: Schema.Struct({ ...DetailInput.fields, samplingActive: Schema.Boolean }) }),
		success: Schema.Array(RefinementPoint),
		error: LoadFailure,
		staleTime: "30 seconds",
	},
) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(
			Effect.map(
				getServiceDetailThroughputRefinement({
					data: { ...input, environments: input.environments },
				}),
				(response) => response.data,
			),
		),
	)
}

export const OperationsInput = Schema.Struct({
	...DetailInput.fields,
	bucketSeconds: Schema.Number,
	limit: Schema.Number,
})
export type OperationsInput = typeof OperationsInput.Type

/** Shared by the Overview panel and the Operations tab. */
export class GetServiceOperations extends Query.Service<GetServiceOperations>()(
	"maple/GetServiceOperations",
	{
		args: withOrg({ input: OperationsInput }),
		success: Schema.Array(Operation),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ServiceDetailTag, RetryTags.Operations],
	},
) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(Effect.map(getServiceOperations({ data: input }), (response) => response.operations)),
	)
}

/** A deploy's operations either side of it: the deploy drawer's before and after. */
export class GetDeployOperations extends Query.Service<GetDeployOperations>()(
	"maple/GetServiceDeployOperations",
	{
		args: withOrg({ input: OperationsInput }),
		success: Schema.Array(Operation),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ServiceDetailTag, RetryTags.DeployPeek],
	},
) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(Effect.map(getServiceOperations({ data: input }), (response) => response.operations)),
	)
}

export const ShippedInput = Schema.Struct({
	commitSha: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
})

/** The window's deploys, each judged on its first minutes against the minutes before it. */
export class GetServiceDeploys extends Query.Service<GetServiceDeploys>()("maple/GetServiceDeploys", {
	args: withOrg({ input: DetailInput }),
	success: ServiceDeploys,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ServiceDetailTag, RetryTags.Deploys],
}) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(
			Effect.map(
				getServiceDeploys({ data: { ...input, environments: input.environments } }),
				(response) => ({
					...response,
					readUntil: input.endTime,
				}),
			),
		),
	)
}

/** The commit's deploys on every service and environment it reached: the drawer's "Also shipped to". */
export class GetShippedDeploys extends Query.Service<GetShippedDeploys>()("maple/GetServiceDeployShipped", {
	args: withOrg({ input: ShippedInput }),
	success: ServiceDeploys,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ServiceDetailTag, RetryTags.DeployPeek],
}) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(
			Effect.map(getServiceDeploys({ data: input }), (response) => ({
				...response,
				readUntil: input.endTime,
			})),
		),
	)
}

export const UsageInput = Schema.Struct({
	service: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	previousStartTime: Schema.optional(Schema.String),
	previousEndTime: Schema.optional(Schema.String),
})

/** The window's ingest, against the window before it. */
export class GetServiceUsage extends Query.Service<GetServiceUsage>()("maple/GetServiceDetailUsage", {
	args: withOrg({ input: UsageInput }),
	success: Usage,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ServiceDetailTag],
}) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(
			Effect.map(getServiceUsage({ data: input }), (response) => ({
				totals: Arr.reduce(
					response.data,
					{ logs: 0, traces: 0, metrics: 0, dataSize: 0 },
					(acc, row) => ({
						logs: Num.sum(acc.logs, row.totalLogs),
						traces: Num.sum(acc.traces, row.totalTraces),
						metrics: Num.sum(acc.metrics, row.totalMetrics),
						dataSize: Num.sum(acc.dataSize, row.dataSizeBytes),
					}),
				),
				previous: response.previousTotals ?? null,
			})),
		),
	)
}

export const WorkloadsInput = Schema.Struct({
	services: Schema.Array(Schema.String),
	startTime: Schema.String,
	endTime: Schema.String,
})

export class GetServiceWorkloads extends Query.Service<GetServiceWorkloads>()("maple/GetServiceWorkloads", {
	args: withOrg({ input: WorkloadsInput }),
	success: Schema.Array(Workload),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ServiceDetailTag],
}) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(Effect.map(getServiceWorkloads({ data: input }), (response) => response.workloads)),
	)
}

export class GetServiceRuntimes extends Query.Service<GetServiceRuntimes>()("maple/GetServiceRuntimes", {
	args: withOrg({ input: WorkloadsInput }),
	success: Schema.Array(ServiceRuntime),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ServiceDetailTag],
}) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(Effect.map(getServiceRuntimes({ data: input }), (response) => response.runtimes)),
	)
}

export const RuntimeMetricsInput = Schema.Struct({
	serviceName: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
})

/** The Overview's Runtime card: the language runtime and the few runtime series it reports. */
export class GetServiceRuntimeMetrics extends Query.Service<GetServiceRuntimeMetrics>()(
	"maple/GetServiceRuntimeMetrics",
	{
		args: withOrg({ input: RuntimeMetricsInput }),
		success: RuntimeMetrics,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ServiceDetailTag],
	},
) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(getServiceRuntimePanel({ data: input })),
	)
}

export const DependenciesInput = Schema.Struct({
	serviceName: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	deploymentEnv: Schema.optional(Schema.String),
})

/** Shared by the Overview's "Talks to" strip and the Dependencies tab (data only, no service map). */
export class GetServiceDependencies extends Query.Service<GetServiceDependencies>()(
	"maple/GetServiceDependenciesBundle",
	{
		args: withOrg({ input: DependenciesInput }),
		success: DependencyBundle,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ServiceDetailTag, RetryTags.Dependencies],
	},
) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(getServiceDependenciesBundle({ data: input })),
	)
}

export const ProfileInput = Schema.Struct({
	serviceName: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	deploymentEnv: Schema.optionalKey(Schema.String),
	/** The picked sample type; absent opens on cpu, else the heaviest. */
	sampleType: Schema.optionalKey(Schema.String),
	sampleUnit: Schema.optionalKey(Schema.String),
	serviceInstanceId: Schema.optionalKey(Schema.String),
	/** Pod, thread and the typed attribute, as the pairs a row must carry. */
	attributes: Schema.optionalKey(Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.String }))),
})

/** `getServiceProfile`: one sample type's heaviest stacks with the window's types and dimensions; null when the service sent no profiles. */
export class GetServiceProfile extends Query.Service<GetServiceProfile>()("maple/GetServiceProfile", {
	args: withOrg({ input: ProfileInput }),
	success: ServiceProfile,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ServiceDetailTag, RetryTags.Profile],
}) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(
			Effect.map(
				getServiceProfile({
					data: Struct.omit(input, ["sampleType", "sampleUnit"]),
					pick: Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(input.sampleType), (sampleType) => ({
							sampleType,
							sampleUnit: input.sampleUnit,
						})),
					),
				}),
				Option.getOrNull,
			),
		),
	)
}

/** The service's open issues: Reload re-asks them only when their key moved. */
export class ListServiceOpenIssues extends Query.Service<ListServiceOpenIssues>()(
	"maple/ListServiceOpenIssues",
	{
		args: withOrg({ query: V2ErrorIssueListQuery }),
		success: Schema.Array(Issue),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [RetryTags.Issues],
	},
) {
	static readonly layer = this.toLayer(({ query }) =>
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			const response = yield* client.errorIssues.list({ query })
			return Arr.map(response.data, (issue) => ({
				id: issue.id,
				title:
					issue.error_label || issue.exception_type || issue.exception_message || "Unknown error",
				severity: issue.severity,
				occurrenceCount: issue.occurrence_count,
				firstSeenAt: issue.first_seen_at,
				lastSeenAt: issue.last_seen_at,
			}))
		}).pipe(Effect.mapError(toLoadFailure)),
	)
}

/** The org's monitors (the card keeps this service's) and the session's grants with them. */
export const UptimeRead = Schema.Struct({
	monitors: Schema.Array(V2UptimeMonitor),
	grants: Schema.Array(Policy.PermissionName),
})
export type UptimeRead = typeof UptimeRead.Type

export class ListServiceUptimeMonitors extends Query.Service<ListServiceUptimeMonitors>()(
	"maple/ListServiceDetailUptimeMonitors",
	{
		args: { orgId: Schema.String },
		success: UptimeRead,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ServiceDetailTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const tenant = yield* SessionTenant
			return () =>
				Effect.all({ monitors: listMonitors, grants: readGrants }).pipe(
					Effect.provideService(SessionTenant, tenant),
				)
		}),
	)
}

/** The service's newest source maps; the Overview's Source maps card shows when it has any. */
export class ListServiceSourceMaps extends Query.Service<ListServiceSourceMaps>()(
	"maple/ListServiceDetailSourceMaps",
	{
		args: withOrg({ serviceName: Schema.String }),
		success: ServiceSourceMaps,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ServiceDetailTag],
	},
) {
	static readonly layer = this.toLayer(({ serviceName }) => listServiceSourceMaps(serviceName))
}

export const EndpointsInput = Schema.Struct({ ...DetailInput.fields, limit: Schema.Number })

/** The API tab's endpoints, the busiest `ENDPOINTS_LIMIT`. */
export class GetServiceEndpoints extends Query.Service<GetServiceEndpoints>()("maple/GetServiceEndpoints", {
	args: withOrg({ input: EndpointsInput }),
	success: Schema.Array(Endpoint),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ServiceDetailTag, RetryTags.Endpoints],
}) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(Effect.map(getServiceEndpoints({ data: input }), (response) => response.endpoints)),
	)
}

export const ApiOverviewInput = Schema.Struct({
	...DetailInput.fields,
	previousStartTime: Schema.optional(Schema.String),
	previousEndTime: Schema.optional(Schema.String),
	bucketSeconds: Schema.Number,
})

/** The API tab's KPI totals (and the previous window's) and merged buckets. */
export class GetServiceApiOverview extends Query.Service<GetServiceApiOverview>()(
	"maple/GetServiceApiOverview",
	{
		args: withOrg({ input: ApiOverviewInput }),
		success: ApiOverview,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ServiceDetailTag, RetryTags.ApiOverview],
	},
) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(getServiceApiOverview({ data: { ...input, environments: input.environments } })),
	)
}

export const EndpointSeriesInput = Schema.Struct({
	...DetailInput.fields,
	bucketSeconds: Schema.Number,
	spanNames: Schema.Array(Schema.String),
})

/** Per-endpoint buckets: the row sparklines and the drawer's charts. */
export class GetServiceEndpointSeries extends Query.Service<GetServiceEndpointSeries>()(
	"maple/GetServiceEndpointSeries",
	{
		args: withOrg({ input: EndpointSeriesInput }),
		success: Schema.Array(ApiBucket),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ServiceDetailTag, RetryTags.EndpointSeries],
	},
) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(
			Effect.map(
				getServiceEndpointsTimeseries({
					data: { ...input, environments: input.environments, spanNames: [...input.spanNames] },
				}),
				(response) => response.buckets,
			),
		),
	)
}

/** Every (endpoint, status code, error.type) of the window. */
export class GetServiceStatusBreakdown extends Query.Service<GetServiceStatusBreakdown>()(
	"maple/GetServiceEndpointStatusBreakdown",
	{
		args: withOrg({ input: DetailInput }),
		success: Schema.Array(StatusRow),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ServiceDetailTag, RetryTags.StatusBreakdown],
	},
) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(
			Effect.map(
				getServiceEndpointStatusBreakdown({ data: { ...input, environments: input.environments } }),
				(response) => response.rows,
			),
		),
	)
}

export const EndpointDetailInput = Schema.Struct({
	serviceName: Schema.String,
	spanName: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	environments: Names,
})

/** The drawer's distribution, body sizes, clients and slowest requests for one endpoint. */
export class GetServiceEndpointDetail extends Query.Service<GetServiceEndpointDetail>()(
	"maple/GetServiceEndpointDetail",
	{
		args: withOrg({ input: EndpointDetailInput }),
		success: EndpointDetail,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ServiceDetailTag, RetryTags.EndpointPeek],
	},
) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(
			getServiceEndpointDetail({
				data: {
					...input,
					environments: Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(input.environments), (environments) => [
							...environments,
						]),
					),
				},
			}),
		),
	)
}

/** One peeked endpoint's buckets, when the tab's series read leaves it out. */
export class GetEndpointPeekSeries extends Query.Service<GetEndpointPeekSeries>()(
	"maple/GetServiceEndpointPeekSeries",
	{
		args: withOrg({
			input: Schema.Struct({ ...EndpointDetailInput.fields, bucketSeconds: Schema.Number }),
		}),
		success: Schema.Array(ApiBucket),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ServiceDetailTag, RetryTags.EndpointPeek],
	},
) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(
			Effect.map(
				getServiceEndpointsTimeseries({
					data: {
						serviceName: input.serviceName,
						startTime: input.startTime,
						endTime: input.endTime,
						environments: Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(input.environments), (environments) => [
								...environments,
							]),
						),
						bucketSeconds: input.bucketSeconds,
						spanNames: [input.spanName],
					},
				}),
				(response) => response.buckets,
			),
		),
	)
}
