import { Number as Num, Array as Arr, Option } from "effect"
import * as CH from "@maple/query-engine/ch"
import * as Integrations from "@maple/query-engine-integrations"
import { defineQuery, windowParams } from "@maple/query-engine/registry"
import { Queries as Core } from "@maple/query-engine/registry"
import type {
	AwsInfraMetricsRequest,
	AwsInfraPresenceRequest,
	AwsInfraSparklinesRequest,
	AwsInfraTimeseriesRequest,
	CloudflareInfraZoneBreakdownRequest,
	HostInfraTimeseriesRequest,
	CloudflareInfraZoneFacetsRequest,
	CloudflareInfraZoneDetailRequest,
	CloudflareInfraWorkerDetailRequest,
	ServicePlanetScaleStatsRequest,
	CloudflareInfraPlatformResourcesRequest,
	CloudflareInfraWorkersRequest,
	CloudflareInfraZoneDnsRequest,
	CloudflareInfraZoneSecurityRequest,
	CloudflareInfraZoneTimeseriesRequest,
	CloudflareInfraZonesRequest,
	ContainerInfraTimeseriesRequest,
	GcpInfraMetricsRequest,
	GcpInfraPresenceRequest,
	GcpCloudSqlInstanceRequest,
	GcpCloudSqlStatementSpansRequest,
	GcpInfraSparklinesRequest,
	GcpInfraTimeseriesRequest,
	GetLogRequest,
	NodeInfraTimeseriesRequest,
	PlanetScaleInfraTimeseriesRequest,
	PodInfraTimeseriesRequest,
	RailwayInfraServicesRequest,
	RailwayInfraServiceTimeseriesRequest,
	ServiceCloudflareStatsRequest,
	SpanDetailRequest,
	SpanLinkedFromRequest,
	VercelInfraBreakdownRequest,
	VercelInfraFunctionTimeseriesRequest,
	VercelInfraProjectDetailRequest,
	VercelInfraProjectsRequest,
	VercelInfraTimeseriesRequest,
	VercelInfraWindowRequest,
	SupabaseInfraProjectsRequest,
	SupabaseInfraProjectTimeseriesRequest,
	SupabaseLogIssuesRequest,
	SupabaseProjectWindowRequest,
	TraceSpanEventsRequest,
	WorkloadInfraTimeseriesRequest,
} from "@maple/domain/http"
import {
	containerMetricSpec,
	hostMetricSpec,
	nodeMetricSpec,
	partitionWindowAround,
	podMetricSpec,
	toCloudflareFilters,
	workloadMetricSpec,
} from "./query-helpers"
import { SPAN_LINKED_FROM_LIMIT } from "@maple/domain/http"
import { traceCacheTtlSeconds } from "@maple/backend-core/warehouse/trace-detail-cache"
import type { OrgId } from "@maple/domain"

// Queries that depend on integrations or backend helpers, so they cannot live in
// the core registry. Entries own query inputs; handlers retain only response
// metadata such as `ignoredFilters`.

const cloudflareInfraZoneCounters = defineQuery({
	id: "cloudflareInfraZoneCounters",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraZonesRequest, orgId: OrgId) => {
		const params = windowParams(payload, orgId)
		// Counters (metrics_sum) + percentiles (metrics_gauge) run
		// concurrently, then merge by ServiceName, like `cloudflareServiceCounters`.
		const filters = toCloudflareFilters(payload)
		return CH.compile(Integrations.cloudflareZoneCountersSQL(filters), params)
	},
})

const cloudflareInfraZoneLatency = defineQuery({
	id: "cloudflareInfraZoneLatency",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraZonesRequest, orgId: OrgId) => {
		const params = windowParams(payload, orgId)
		// Zone-wide by design; the handler reports the filters as `ignoredFilters`.
		return CH.compile(Integrations.cloudflareZoneLatencySQL(), params)
	},
})

const cloudflareInfraZoneFirewallTimeseries = defineQuery({
	id: "cloudflareInfraZoneFirewallTimeseries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraZoneSecurityRequest, orgId: OrgId) => {
		const params = {
			orgId: orgId,
			serviceName: payload.serviceName,
			startTime: payload.startTime,
			endTime: payload.endTime,
		}
		const filters = toCloudflareFilters(payload)
		return CH.compile(Integrations.cloudflareZoneFirewallTimeseriesSQL(filters), {
			...params,
			bucketSeconds: payload.bucketSeconds,
		})
	},
})

const cloudflareInfraZoneFirewallTop = defineQuery({
	id: "cloudflareInfraZoneFirewallTop",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraZoneSecurityRequest, orgId: OrgId) => {
		const params = {
			orgId: orgId,
			serviceName: payload.serviceName,
			startTime: payload.startTime,
			endTime: payload.endTime,
		}
		const filters = toCloudflareFilters(payload)
		return CH.compile(Integrations.cloudflareZoneFirewallTopSQL(filters), params)
	},
})

const cloudflareInfraZoneDnsTimeseries = defineQuery({
	id: "cloudflareInfraZoneDnsTimeseries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraZoneDnsRequest, orgId: OrgId) => {
		const params = {
			orgId: orgId,
			serviceName: payload.serviceName,
			startTime: payload.startTime,
			endTime: payload.endTime,
		}
		const filters = toCloudflareFilters(payload)
		return CH.compile(Integrations.cloudflareZoneDnsTimeseriesSQL(filters), {
			...params,
			bucketSeconds: payload.bucketSeconds,
		})
	},
})

const cloudflareInfraZoneDnsBreakdown = defineQuery({
	id: "cloudflareInfraZoneDnsBreakdown",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraZoneDnsRequest, orgId: OrgId) => {
		const params = {
			orgId: orgId,
			serviceName: payload.serviceName,
			startTime: payload.startTime,
			endTime: payload.endTime,
		}
		const filters = toCloudflareFilters(payload)
		return CH.compile(Integrations.cloudflareZoneDnsBreakdownSQL(filters), params)
	},
})

const cloudflareInfraWorkerCounters = defineQuery({
	id: "cloudflareInfraWorkerCounters",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraWorkersRequest, orgId: OrgId) => {
		const params = windowParams(payload, orgId)
		return CH.compile(Integrations.cloudflareWorkerCountersSQL(), params)
	},
})

const cloudflareInfraWorkerLatency = defineQuery({
	id: "cloudflareInfraWorkerLatency",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraWorkersRequest, orgId: OrgId) => {
		const params = windowParams(payload, orgId)
		return CH.compile(Integrations.cloudflareWorkerLatencySQL(), params)
	},
})

const cloudflareInfraQueueGauges = defineQuery({
	id: "cloudflareInfraQueueGauges",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraPlatformResourcesRequest, orgId: OrgId) => {
		const params = windowParams(payload, orgId)
		return CH.compile(Integrations.cloudflareQueueGaugesSQL(), params)
	},
})

const cloudflareInfraDurableObjects = defineQuery({
	id: "cloudflareInfraDurableObjects",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraPlatformResourcesRequest, orgId: OrgId) => {
		const params = windowParams(payload, orgId)
		return CH.compile(Integrations.cloudflareDurableObjectCountersSQL(), params)
	},
})

const cloudflareServiceCounters = defineQuery({
	id: "cloudflareServiceCounters",
	profile: "aggregation",
	cache: 15,
	compile: (payload: ServiceCloudflareStatsRequest, orgId: OrgId) => {
		const params = windowParams(payload, orgId)
		// Counters (metrics_sum) + percentiles (metrics_gauge) run
		// concurrently, then merge by ServiceName. Routed through the org's
		// configured warehouse exactly like the metric explorer reads these
		// same `cloudflare.*` metrics — no special ingest pin needed.
		return CH.compile(Integrations.cloudflareServiceCountersSQL(), params)
	},
})

const cloudflareServiceLatency = defineQuery({
	id: "cloudflareServiceLatency",
	profile: "aggregation",
	cache: 15,
	compile: (payload: ServiceCloudflareStatsRequest, orgId: OrgId) => {
		const params = windowParams(payload, orgId)
		// Counters (metrics_sum) + percentiles (metrics_gauge) run
		// concurrently, then merge by ServiceName. Routed through the org's
		// configured warehouse exactly like the metric explorer reads these
		// same `cloudflare.*` metrics — no special ingest pin needed.
		return CH.compile(Integrations.cloudflareServiceLatencySQL(), params)
	},
})

const planetscaleInfraTimeseries = defineQuery({
	id: "planetscaleInfraTimeseries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: PlanetScaleInfraTimeseriesRequest, orgId: OrgId) => {
		const base = {
			...windowParams(payload, orgId),
			bucketSeconds: Num.ReducerMax.combine(60, Math.floor(payload.bucketSeconds)),
			database: payload.database,
		}
		return payload.branch === undefined
			? CH.compile(Integrations.planetscaleInfraTimeseriesSQL(), base)
			: CH.compile(Integrations.planetscaleBranchInfraTimeseriesSQL(), {
					...base,
					branch: payload.branch,
				})
	},
})

const railwayInfraServices = defineQuery({
	id: "railwayInfraServices",
	profile: "aggregation",
	cache: 15,
	compile: (payload: RailwayInfraServicesRequest, orgId: OrgId) =>
		CH.compile(Integrations.railwayServicesSQL(), windowParams(payload, orgId)),
})

const railwayInfraServiceTimeseries = defineQuery({
	id: "railwayInfraServiceTimeseries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: RailwayInfraServiceTimeseriesRequest, orgId: OrgId) =>
		CH.compile(Integrations.railwayServiceTimeseriesSQL(), {
			...windowParams(payload, orgId),
			bucketSeconds: Num.ReducerMax.combine(60, Math.floor(payload.bucketSeconds)),
			environmentId: payload.environmentId,
			serviceId: payload.serviceId,
		}),
})

const vercelWindow = (payload: { startTime: string; endTime: string }, orgId: OrgId) => ({
	orgId,
	startTime: payload.startTime,
	endTime: payload.endTime,
})

/** The request filter a payload carries, when it names both the dimension and the value. */
const requestFilter = (payload: {
	readonly filterBy?: Integrations.VercelBreakdownDimension
	readonly filterValue?: string
}): Integrations.VercelRequestFilter | undefined =>
	payload.filterBy === undefined || payload.filterValue === undefined
		? undefined
		: { dimension: payload.filterBy, value: payload.filterValue }

const speedInsightsFilter = (
	payload: VercelInfraWindowRequest,
): Integrations.VercelSpeedInsightsFilter | undefined =>
	payload.filterValue === undefined || (payload.filterBy !== "route" && payload.filterBy !== "device")
		? undefined
		: { dimension: payload.filterBy, value: payload.filterValue }

const webAnalyticsFilter = (
	payload: VercelInfraWindowRequest,
): Integrations.VercelWebAnalyticsFilter | undefined =>
	payload.filterValue === undefined ||
	(payload.filterBy !== "page" && payload.filterBy !== "referrer" && payload.filterBy !== "country")
		? undefined
		: { dimension: payload.filterBy, value: payload.filterValue }

const vercelBucketed = (payload: VercelInfraTimeseriesRequest, orgId: OrgId) => ({
	...vercelWindow(payload, orgId),
	bucketSeconds: Num.ReducerMax.combine(60, Math.floor(payload.bucketSeconds)),
})

const vercelInfraProjectRequests = defineQuery({
	id: "vercelInfraProjectRequests",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraProjectsRequest, orgId: OrgId) =>
		CH.compile(Integrations.vercelProjectRequestsSQL(), vercelWindow(payload, orgId)),
})

const vercelInfraProjectLatency = defineQuery({
	id: "vercelInfraProjectLatency",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraProjectsRequest, orgId: OrgId) =>
		CH.compile(Integrations.vercelProjectLatencySQL(), vercelWindow(payload, orgId)),
})

const vercelInfraRequestTimeseries = defineQuery({
	id: "vercelInfraRequestTimeseries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraTimeseriesRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.vercelRequestTimeseriesSQL({
				projectId: payload.projectId,
				filter: requestFilter(payload),
			}),
			vercelBucketed(payload, orgId),
		),
})

const vercelInfraEdgeLatencyTimeseries = defineQuery({
	id: "vercelInfraEdgeLatencyTimeseries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraTimeseriesRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.vercelEdgeLatencyTimeseriesSQL({ projectId: payload.projectId }),
			vercelBucketed(payload, orgId),
		),
})

const vercelInfraFunctionTimeseries = defineQuery({
	id: "vercelInfraFunctionTimeseries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraTimeseriesRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.vercelFunctionTimeseriesSQL({ projectId: payload.projectId }),
			vercelBucketed(payload, orgId),
		),
})

const vercelInfraBreakdown = defineQuery({
	id: "vercelInfraBreakdown",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraBreakdownRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.vercelProjectBreakdownSQL(
				payload.dimension,
				payload.status ?? "all",
				requestFilter(payload),
			),
			{
				...vercelWindow(payload, orgId),
				projectId: payload.projectId,
			},
		),
})

const vercelInfraTopPaths = defineQuery({
	id: "vercelInfraTopPaths",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraProjectDetailRequest, orgId: OrgId) =>
		CH.compile(Integrations.vercelProjectTopPathsSQL(), {
			...vercelWindow(payload, orgId),
			projectId: payload.projectId,
		}),
})

const vercelInfraErrorLogs = defineQuery({
	id: "vercelInfraErrorLogs",
	profile: "list",
	cache: 15,
	compile: (payload: VercelInfraProjectDetailRequest, orgId: OrgId) =>
		CH.compile(Integrations.vercelProjectErrorLogsSQL(), {
			...vercelWindow(payload, orgId),
			projectId: payload.projectId,
		}),
})

const vercelAiGatewaySummary = defineQuery({
	id: "vercelAiGatewaySummary",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraTimeseriesRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.vercelAiGatewaySummarySQL({ projectId: payload.projectId }),
			vercelWindow(payload, orgId),
		),
})

const vercelAiGatewayByModel = defineQuery({
	id: "vercelAiGatewayByModel",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraTimeseriesRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.vercelAiGatewayByModelSQL({ projectId: payload.projectId }),
			vercelWindow(payload, orgId),
		),
})

const vercelAiGatewayByProject = defineQuery({
	id: "vercelAiGatewayByProject",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraTimeseriesRequest, orgId: OrgId) =>
		CH.compile(Integrations.vercelAiGatewayByProjectSQL(), vercelWindow(payload, orgId)),
})

const vercelAiGatewayTimeseries = defineQuery({
	id: "vercelAiGatewayTimeseries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraTimeseriesRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.vercelAiGatewayTimeseriesSQL({ projectId: payload.projectId }),
			vercelBucketed(payload, orgId),
		),
})

const vercelInfraProjectFunctions = defineQuery({
	id: "vercelInfraProjectFunctions",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraProjectsRequest, orgId: OrgId) =>
		CH.compile(Integrations.vercelProjectFunctionsSQL(), vercelWindow(payload, orgId)),
})

const vercelInfraFunctionRoutes = defineQuery({
	id: "vercelInfraFunctionRoutes",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraProjectDetailRequest, orgId: OrgId) =>
		CH.compile(Integrations.vercelFunctionRoutesSQL(), {
			...vercelWindow(payload, orgId),
			projectId: payload.projectId,
		}),
})

const vercelInfraRouteTimeseries = defineQuery({
	id: "vercelInfraRouteTimeseries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraFunctionTimeseriesRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.vercelFunctionRouteTimeseriesSQL({ route: payload.route, host: payload.host }),
			{
				...vercelBucketed(payload, orgId),
				projectId: payload.projectId,
			},
		),
})

const vercelInfraDependencies = defineQuery({
	id: "vercelInfraDependencies",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraProjectDetailRequest, orgId: OrgId) =>
		CH.compile(Integrations.vercelProjectDependenciesSQL(), {
			...vercelWindow(payload, orgId),
			projectId: payload.projectId,
		}),
})

const vercelSpeedInsightsMetrics = defineQuery({
	id: "vercelSpeedInsightsMetrics",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraWindowRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.vercelSpeedInsightsSQL(
				"metric",
				{ projectId: payload.projectId },
				speedInsightsFilter(payload),
			),
			vercelWindow(payload, orgId),
		),
})

const vercelSpeedInsightsRoutes = defineQuery({
	id: "vercelSpeedInsightsRoutes",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraWindowRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.vercelSpeedInsightsSQL(
				"route",
				{ projectId: payload.projectId },
				speedInsightsFilter(payload),
			),
			vercelWindow(payload, orgId),
		),
})

const vercelSpeedInsightsDevices = defineQuery({
	id: "vercelSpeedInsightsDevices",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraWindowRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.vercelSpeedInsightsSQL(
				"device",
				{ projectId: payload.projectId },
				speedInsightsFilter(payload),
			),
			vercelWindow(payload, orgId),
		),
})

const vercelWebAnalyticsSummary = defineQuery({
	id: "vercelWebAnalyticsSummary",
	profile: "aggregation",
	cache: 15,
	compile: (payload: VercelInfraWindowRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.vercelWebAnalyticsSummarySQL(
				{ projectId: payload.projectId },
				webAnalyticsFilter(payload),
			),
			vercelWindow(payload, orgId),
		),
})

const vercelWebAnalyticsTop = (id: string, dimension: Integrations.VercelWebAnalyticsDimension) =>
	defineQuery({
		id,
		profile: "aggregation",
		cache: 15,
		compile: (payload: VercelInfraWindowRequest, orgId: OrgId) =>
			CH.compile(
				Integrations.vercelWebAnalyticsTopSQL(
					dimension,
					{ projectId: payload.projectId },
					webAnalyticsFilter(payload),
				),
				vercelWindow(payload, orgId),
			),
	})

const vercelWebAnalyticsPages = vercelWebAnalyticsTop("vercelWebAnalyticsPages", "page")
const vercelWebAnalyticsReferrers = vercelWebAnalyticsTop("vercelWebAnalyticsReferrers", "referrer")
const vercelWebAnalyticsCountries = vercelWebAnalyticsTop("vercelWebAnalyticsCountries", "country")
const vercelWebAnalyticsEvents = vercelWebAnalyticsTop("vercelWebAnalyticsEvents", "event")

// /infra/supabase: gauges and counter rates are separate reads (metrics_gauge, metrics_sum),
// merged per project or bucket by the handler.
const supabaseInfraProjectGauges = defineQuery({
	id: "supabaseInfraProjectGauges",
	profile: "aggregation",
	cache: 15,
	compile: (payload: SupabaseInfraProjectsRequest, orgId: OrgId) =>
		CH.compile(Integrations.supabaseProjectGaugesSQL(), windowParams(payload, orgId)),
})

const supabaseInfraProjectCpu = defineQuery({
	id: "supabaseInfraProjectCpu",
	profile: "aggregation",
	cache: 15,
	compile: (payload: SupabaseInfraProjectsRequest, orgId: OrgId) =>
		CH.compile(Integrations.supabaseProjectCpuSQL(), windowParams(payload, orgId)),
})

const supabaseProjectSeriesParams = (payload: SupabaseInfraProjectTimeseriesRequest, orgId: OrgId) => ({
	...windowParams(payload, orgId),
	bucketSeconds: Num.ReducerMax.combine(60, Math.floor(payload.bucketSeconds)),
	projectRef: payload.projectRef,
})

const supabaseInfraProjectGaugeSeries = defineQuery({
	id: "supabaseInfraProjectGaugeSeries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: SupabaseInfraProjectTimeseriesRequest, orgId: OrgId) =>
		CH.compile(Integrations.supabaseProjectGaugeSeriesSQL(), supabaseProjectSeriesParams(payload, orgId)),
})

const supabaseInfraProjectRateSeries = defineQuery({
	id: "supabaseInfraProjectRateSeries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: SupabaseInfraProjectTimeseriesRequest, orgId: OrgId) =>
		CH.compile(Integrations.supabaseProjectRateSeriesSQL(), supabaseProjectSeriesParams(payload, orgId)),
})

// /infra/supabase insights: the polled Supabase logs and the org's client spans to a project.
const supabaseProjectParams = (payload: SupabaseProjectWindowRequest, orgId: OrgId) => ({
	...windowParams(payload, orgId),
	projectRef: payload.projectRef,
})

const supabaseLogsProjectsSummary = defineQuery({
	id: "supabaseLogsProjectsSummary",
	profile: "aggregation",
	cache: 15,
	compile: (payload: SupabaseInfraProjectsRequest, orgId: OrgId) =>
		CH.compile(Integrations.supabaseLogsProjectsSummarySQL(), windowParams(payload, orgId)),
})

const supabaseApiTrafficSeries = defineQuery({
	id: "supabaseApiTrafficSeries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: SupabaseInfraProjectTimeseriesRequest, orgId: OrgId) =>
		CH.compile(Integrations.supabaseApiTrafficSeriesSQL(), supabaseProjectSeriesParams(payload, orgId)),
})

const supabaseApiTrafficTotals = defineQuery({
	id: "supabaseApiTrafficTotals",
	profile: "aggregation",
	cache: 15,
	compile: (payload: SupabaseProjectWindowRequest, orgId: OrgId) =>
		CH.compile(Integrations.supabaseApiTrafficTotalsSQL(), supabaseProjectParams(payload, orgId)),
})

const supabaseApiTopPaths = defineQuery({
	id: "supabaseApiTopPaths",
	profile: "aggregation",
	cache: 15,
	compile: (payload: SupabaseProjectWindowRequest, orgId: OrgId) =>
		CH.compile(Integrations.supabaseApiTopPathsSQL(), supabaseProjectParams(payload, orgId)),
})

const supabaseProjectCallers = defineQuery({
	id: "supabaseProjectCallers",
	profile: "aggregation",
	cache: 15,
	compile: (payload: SupabaseInfraProjectTimeseriesRequest, orgId: OrgId) =>
		CH.compile(Integrations.supabaseProjectCallersSQL(), supabaseProjectParams(payload, orgId)),
})

const supabaseProjectCallerSeries = defineQuery({
	id: "supabaseProjectCallerSeries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: SupabaseInfraProjectTimeseriesRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.supabaseProjectCallerSeriesSQL(),
			supabaseProjectSeriesParams(payload, orgId),
		),
})

// One project, or (no `projectRef`) every project of the org.
const supabaseLogIssues = defineQuery({
	id: "supabaseLogIssues",
	profile: "aggregation",
	cache: 15,
	compile: (payload: SupabaseLogIssuesRequest, orgId: OrgId) =>
		payload.projectRef === undefined
			? CH.compile(
					Integrations.supabaseLogIssuesSQL({ byProject: false }),
					windowParams(payload, orgId),
				)
			: CH.compile(Integrations.supabaseLogIssuesSQL({ byProject: true }), {
					...windowParams(payload, orgId),
					projectRef: payload.projectRef,
				}),
})

// A small read of the hourly catalog that decides which tabs /infra/aws shows.
const awsInfraPresence = defineQuery({
	id: "awsInfraPresence",
	profile: "discovery",
	cache: 60,
	compile: (payload: AwsInfraPresenceRequest, orgId: OrgId) =>
		CH.compile(Integrations.awsInfraPresenceSQL(), windowParams(payload, orgId)),
})

const awsInfraMetrics = defineQuery({
	id: "awsInfraMetrics",
	profile: "aggregation",
	cache: 15,
	compile: (payload: AwsInfraMetricsRequest, orgId: OrgId) =>
		CH.compile(Integrations.awsInfraMetricsSQL(payload.kind, "hourly"), windowParams(payload, orgId)),
})

/** `awsInfraMetrics` on a cluster without `aws_metrics_hourly` (migration 0066). */
const awsInfraMetricsRaw = defineQuery({
	id: "awsInfraMetricsRaw",
	profile: "aggregation",
	cache: 15,
	compile: (payload: AwsInfraMetricsRequest, orgId: OrgId) =>
		CH.compile(Integrations.awsInfraMetricsSQL(payload.kind, "raw"), windowParams(payload, orgId)),
})

const awsInfraSparklines = defineQuery({
	id: "awsInfraSparklines",
	profile: "aggregation",
	cache: 15,
	compile: (payload: AwsInfraSparklinesRequest, orgId: OrgId) => {
		// The stream sends one point per minute.
		const bucketSeconds = Num.ReducerMax.combine(60, payload.bucketSeconds)
		const buckets = Integrations.awsInfraBucketCount(payload.startTime, payload.endTime, bucketSeconds)
		return CH.compile(Integrations.awsInfraSparklinesSQL(payload.kind, buckets), {
			...windowParams(payload, orgId),
			bucketSeconds,
		})
	},
})

const awsInfraTimeseries = defineQuery({
	id: "awsInfraTimeseries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: AwsInfraTimeseriesRequest, orgId: OrgId) =>
		CH.compile(Integrations.awsInfraTimeseriesSQL(payload.kind, payload.keys), {
			...windowParams(payload, orgId),
			bucketSeconds: Num.ReducerMax.combine(60, payload.bucketSeconds),
		}),
})

// A small read of the hourly catalog that decides which tabs /infra/gcp shows.
const gcpInfraPresence = defineQuery({
	id: "gcpInfraPresence",
	profile: "discovery",
	cache: 60,
	compile: (payload: GcpInfraPresenceRequest, orgId: OrgId) =>
		CH.compile(Integrations.gcpInfraPresenceSQL(), windowParams(payload, orgId)),
})

const gcpBucketedParams = (payload: GcpInfraTimeseriesRequest | GcpInfraSparklinesRequest, orgId: OrgId) => ({
	...windowParams(payload, orgId),
	// The poller stores one point per minute.
	bucketSeconds: Num.ReducerMax.combine(60, payload.bucketSeconds),
})

const gcpInfraMetrics = defineQuery({
	id: "gcpInfraMetrics",
	profile: "aggregation",
	cache: 15,
	compile: (payload: GcpInfraMetricsRequest, orgId: OrgId) =>
		CH.compile(Integrations.gcpInfraMetricsSQL(payload.service, "hourly"), windowParams(payload, orgId)),
})

/** `gcpInfraMetrics` on a cluster without `gcp_metrics_hourly` (migration 0090), as the `Raw` definitions below. */
const gcpInfraMetricsRaw = defineQuery({
	id: "gcpInfraMetricsRaw",
	profile: "aggregation",
	cache: 15,
	compile: (payload: GcpInfraMetricsRequest, orgId: OrgId) =>
		CH.compile(Integrations.gcpInfraMetricsSQL(payload.service, "raw"), windowParams(payload, orgId)),
})

const gcpInfraTimeseries = defineQuery({
	id: "gcpInfraTimeseries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: GcpInfraTimeseriesRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.gcpInfraTimeseriesSQL(
				payload.source,
				payload.keys,
				Integrations.gcpMetricsTierFor(payload.bucketSeconds),
			),
			gcpBucketedParams(payload, orgId),
		),
})

const gcpInfraTimeseriesRaw = defineQuery({
	id: "gcpInfraTimeseriesRaw",
	profile: "aggregation",
	cache: 15,
	compile: (payload: GcpInfraTimeseriesRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.gcpInfraTimeseriesSQL(payload.source, payload.keys, "raw"),
			gcpBucketedParams(payload, orgId),
		),
})

const gcpInfraSparklines = defineQuery({
	id: "gcpInfraSparklines",
	profile: "aggregation",
	cache: 15,
	compile: (payload: GcpInfraSparklinesRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.gcpInfraSparklinesSQL(
				payload.service,
				Integrations.gcpMetricsTierFor(payload.bucketSeconds),
			),
			gcpBucketedParams(payload, orgId),
		),
})

const gcpInfraSparklinesRaw = defineQuery({
	id: "gcpInfraSparklinesRaw",
	profile: "aggregation",
	cache: 15,
	compile: (payload: GcpInfraSparklinesRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.gcpInfraSparklinesSQL(payload.service, "raw"),
			gcpBucketedParams(payload, orgId),
		),
})

const gcpCloudSqlTopQueries = defineQuery({
	id: "gcpCloudSqlTopQueries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: GcpCloudSqlInstanceRequest, orgId: OrgId) =>
		CH.compile(Integrations.gcpCloudSqlTopQueriesSQL(payload.keys), windowParams(payload, orgId)),
})

const gcpCloudSqlDatabases = defineQuery({
	id: "gcpCloudSqlDatabases",
	profile: "list",
	cache: 15,
	compile: (payload: GcpCloudSqlInstanceRequest, orgId: OrgId) =>
		CH.compile(Integrations.gcpCloudSqlDatabasesSQL(payload.keys), windowParams(payload, orgId)),
})

const gcpCloudSqlDatabasesRaw = defineQuery({
	id: "gcpCloudSqlDatabasesRaw",
	profile: "list",
	cache: 15,
	compile: (payload: GcpCloudSqlInstanceRequest, orgId: OrgId) =>
		CH.compile(Integrations.gcpCloudSqlDatabasesRawSQL(payload.keys), windowParams(payload, orgId)),
})

const gcpCloudSqlStatementSpans = defineQuery({
	id: "gcpCloudSqlStatementSpans",
	profile: "list",
	cache: 15,
	compile: (payload: GcpCloudSqlStatementSpansRequest, orgId: OrgId) =>
		CH.compile(
			CH.serviceDbQuerySpansQuery({
				dbSystem: "postgresql",
				dbNamespaces: payload.databases,
				queryKeys: payload.queryKeys,
				limit: 5,
			}),
			windowParams(payload, orgId),
		),
})

const zoneDetailParams = (payload: CloudflareInfraZoneDetailRequest, orgId: OrgId) => ({
	orgId,
	serviceName: payload.serviceName,
	startTime: payload.startTime,
	endTime: payload.endTime,
	bucketSeconds: payload.bucketSeconds,
})

const cloudflareInfraZoneDetailStatus = defineQuery({
	id: "cloudflareInfraZoneDetailStatus",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraZoneDetailRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.cloudflareZoneStatusTimeseriesSQL(toCloudflareFilters(payload)),
			zoneDetailParams(payload, orgId),
		),
})

const cloudflareInfraZoneDetailCache = defineQuery({
	id: "cloudflareInfraZoneDetailCache",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraZoneDetailRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.cloudflareZoneCacheTimeseriesSQL(toCloudflareFilters(payload)),
			zoneDetailParams(payload, orgId),
		),
})

/** Latency comes from a gauge family that honors no request filters — hence the no-arg SQL. */
const cloudflareInfraZoneDetailLatency = defineQuery({
	id: "cloudflareInfraZoneDetailLatency",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraZoneDetailRequest, orgId: OrgId) =>
		CH.compile(Integrations.cloudflareZoneLatencyTimeseriesSQL(), zoneDetailParams(payload, orgId)),
})

const workerDetailParams = (payload: CloudflareInfraWorkerDetailRequest, orgId: OrgId) => ({
	orgId,
	serviceName: payload.serviceName,
	startTime: payload.startTime,
	endTime: payload.endTime,
	bucketSeconds: payload.bucketSeconds,
	// Declared by the query either way; only read when `byAccount` adds the condition.
	accountId: payload.accountId ?? "",
})

const workerDetailOpts = (payload: CloudflareInfraWorkerDetailRequest) => ({
	// Rows without the account attribute carry "", which would match nothing: treat it as absent.
	byAccount: (payload.accountId ?? "") !== "",
})

const cloudflareInfraWorkerDetailOutcomes = defineQuery({
	id: "cloudflareInfraWorkerDetailOutcomes",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraWorkerDetailRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.cloudflareWorkerOutcomeTimeseriesSQL(workerDetailOpts(payload)),
			workerDetailParams(payload, orgId),
		),
})

const cloudflareInfraWorkerDetailLatency = defineQuery({
	id: "cloudflareInfraWorkerDetailLatency",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraWorkerDetailRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.cloudflareWorkerLatencyTimeseriesSQL(workerDetailOpts(payload)),
			workerDetailParams(payload, orgId),
		),
})

const cloudflareInfraWorkerDetailDurableObjects = defineQuery({
	id: "cloudflareInfraWorkerDetailDurableObjects",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraWorkerDetailRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.cloudflareWorkerDurableObjectTimeseriesSQL(workerDetailOpts(payload)),
			workerDetailParams(payload, orgId),
		),
})

// Each reads either the database-level or the branch-level rollup depending on
// whether a database was requested. The branch lives inside `compile` so the id,
// profile and row schema stay one decision per sub-query rather than two.

const planetscaleServiceGauges = defineQuery({
	id: "planetscaleServiceGauges",
	profile: "aggregation",
	cache: 15,
	compile: (payload: ServicePlanetScaleStatsRequest, orgId: OrgId) => {
		const params = windowParams(payload, orgId)
		return payload.database !== undefined
			? CH.compile(Integrations.planetscaleBranchGaugesSQL(), { ...params, database: payload.database })
			: CH.compile(Integrations.planetscaleGaugesSQL(), params)
	},
})

const planetscaleServiceConnections = defineQuery({
	id: "planetscaleServiceConnections",
	profile: "aggregation",
	cache: 15,
	compile: (payload: ServicePlanetScaleStatsRequest, orgId: OrgId) => {
		const params = windowParams(payload, orgId)
		return payload.database !== undefined
			? CH.compile(Integrations.planetscaleBranchConnectionsSQL(), {
					...params,
					database: payload.database,
				})
			: CH.compile(Integrations.planetscaleConnectionsSQL(), params)
	},
})

const planetscaleServiceStorage = defineQuery({
	id: "planetscaleServiceStorage",
	profile: "aggregation",
	cache: 15,
	compile: (payload: ServicePlanetScaleStatsRequest, orgId: OrgId) => {
		const params = windowParams(payload, orgId)
		return payload.database !== undefined
			? CH.compile(
					Integrations.planetscaleBranchStorageSQL(),
					{ ...params, database: payload.database },
					{
						rowSchema: Integrations.planetscaleBranchStorageRowSchema,
					},
				)
			: CH.compile(Integrations.planetscaleStorageSQL(), params, {
					rowSchema: Integrations.planetscaleStorageRowSchema,
				})
	},
})

/**
 * Zone facet counts: 8 UNION branches over the wide Attributes Map column.
 * maxThreads caps read-thread concurrency so per-thread decompression buffers
 * stay inside the discovery memory budget — same guard as podFacets.
 */
const cloudflareInfraZoneFacets = defineQuery({
	id: "cloudflareInfraZoneFacets",
	profile: "discovery",
	settings: { maxThreads: 4 },
	cache: 60,
	compile: (payload: CloudflareInfraZoneFacetsRequest, orgId: OrgId) =>
		CH.compileUnion(Integrations.cloudflareZoneFacetsQuery(toCloudflareFilters(payload)), {
			orgId,
			serviceName: payload.serviceName,
			startTime: payload.startTime,
			endTime: payload.endTime,
		}),
})

// Network reads a counter rate, everything else gauge-style averages (filesystem
// a used fraction per mount, same row shape), so they are separate defs rather
// than one def with a branch — the row shapes differ and the handler maps them
// differently. Both keep the id "hostInfraTimeseries",
// which is what their spans already report; renaming would break continuity of
// existing telemetry for no gain.

const hostInfraNetworkTimeseries = defineQuery({
	id: "hostInfraTimeseries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: HostInfraTimeseriesRequest, orgId: OrgId) =>
		CH.compile(CH.hostNetworkTimeseriesQuery(payload), {
			...windowParams(payload, orgId),
			bucketSeconds: payload.bucketSeconds ?? 60,
		}),
})

const hostInfraGaugeTimeseries = defineQuery({
	id: "hostInfraTimeseries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: HostInfraTimeseriesRequest, orgId: OrgId) => {
		const spec = hostMetricSpec(payload.metric)
		const params = {
			...windowParams(payload, orgId),
			bucketSeconds: payload.bucketSeconds ?? 60,
		}
		return spec.family === "filesystem"
			? CH.compile(CH.hostFilesystemTimeseriesQuery(payload), params)
			: CH.compile(
					CH.hostGaugeTimeseriesQuery({
						hostName: payload.hostName,
						metricName: spec.metricName,
						...Option.match(Option.fromUndefinedOr(spec.groupByAttributeKey), {
							onNone: () => undefined,
							onSome: (groupByAttributeKey) => ({ groupByAttributeKey }),
						}),
					}),
					params,
				)
	},
})

// The filesystem strip's per-mount sizes, beside its percents ("62% · 120 GB").
const hostInfraFilesystemTotals = defineQuery({
	id: "hostInfraFilesystemTotals",
	profile: "aggregation",
	cache: 15,
	compile: (payload: HostInfraTimeseriesRequest, orgId: OrgId) =>
		CH.compile(CH.hostFilesystemTotalsQuery(payload), windowParams(payload, orgId)),
})

// Same split as the host defs: sum metrics (network, block IO, memory bytes)
// read metrics_sum, everything else the gauge family. Both keep the id
// "containerInfraTimeseries" for span continuity.

const containerInfraSumTimeseries = defineQuery({
	id: "containerInfraTimeseries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: ContainerInfraTimeseriesRequest, orgId: OrgId) => {
		const spec = containerMetricSpec(payload.metric)
		const baseOpts = {
			containerName: payload.containerName,
			...Option.match(Option.fromUndefinedOr(payload.hostName), {
				onNone: () => undefined,
				onSome: (hostName) => ({ hostName }),
			}),
			metricNames: spec.metricNames,
			...Option.match(Option.fromUndefinedOr(spec.metricLabels), {
				onNone: () => undefined,
				onSome: (metricLabels) => ({ metricLabels }),
			}),
			...Option.match(Option.fromUndefinedOr(spec.groupByAttributeKey), {
				onNone: () => undefined,
				onSome: (groupByAttributeKey) => ({ groupByAttributeKey }),
			}),
		}
		const queryParams = {
			...windowParams(payload, orgId),
			bucketSeconds: payload.bucketSeconds ?? 60,
		}
		return spec.average
			? CH.compile(CH.containerSumTimeseriesQuery({ ...baseOpts, average: true }), queryParams)
			: CH.compile(CH.containerCounterRateTimeseriesQuery(baseOpts), queryParams)
	},
})

const containerInfraGaugeTimeseries = defineQuery({
	id: "containerInfraTimeseries",
	profile: "aggregation",
	cache: 15,
	compile: (payload: ContainerInfraTimeseriesRequest, orgId: OrgId) => {
		const spec = containerMetricSpec(payload.metric)
		return CH.compile(
			CH.containerGaugeTimeseriesQuery({
				containerName: payload.containerName,
				...Option.match(Option.fromUndefinedOr(payload.hostName), {
					onNone: () => undefined,
					onSome: (hostName) => ({ hostName }),
				}),
				metricName: Arr.headNonEmpty(spec.metricNames),
				...Option.match(Option.fromUndefinedOr(spec.divideBy), {
					onNone: () => undefined,
					onSome: (divideBy) => ({ divideBy }),
				}),
			}),
			{
				...windowParams(payload, orgId),
				bucketSeconds: payload.bucketSeconds ?? 60,
			},
		)
	},
})

const zoneBreakdownParams = (payload: CloudflareInfraZoneBreakdownRequest, orgId: OrgId) => ({
	orgId,
	serviceName: payload.serviceName,
	startTime: payload.startTime,
	endTime: payload.endTime,
})

const cloudflareInfraZoneBreakdownTotals = defineQuery({
	id: "cloudflareInfraZoneBreakdownTotals",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraZoneBreakdownRequest, orgId: OrgId) => {
		return CH.compile(
			Integrations.cloudflareZoneBreakdownTotalsSQL(
				payload.dimension,
				toCloudflareFilters(payload),
				payload.limit ?? 100,
			),
			zoneBreakdownParams(payload, orgId),
		)
	},
})

/**
 * Coverage is deliberately UNFILTERED: it answers "what did the poller collect
 * here", which the UI needs in order to say "not collected yet" rather than "no
 * traffic" for a window that predates the dataset. Do not thread filters in.
 */
const cloudflareInfraZoneBreakdownCoverage = defineQuery({
	id: "cloudflareInfraZoneBreakdownCoverage",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraZoneBreakdownRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.cloudflareZoneBreakdownCoverageSQL(payload.dimension),
			zoneBreakdownParams(payload, orgId),
		),
})

const cloudflareInfraZoneBreakdownZoneTotal = defineQuery({
	id: "cloudflareInfraZoneBreakdownZoneTotal",
	profile: "aggregation",
	cache: 15,
	compile: (payload: CloudflareInfraZoneBreakdownRequest, orgId: OrgId) =>
		CH.compile(
			Integrations.cloudflareZoneCountersSQL(toCloudflareFilters(payload)),
			zoneBreakdownParams(payload, orgId),
		),
})

/**
 * The chart runs AFTER the totals rather than beside them: totals are already
 * ranked by requests, so they name the series worth plotting. Without that the
 * grouping is unbounded — a zone taking scanner traffic returns a distinct path
 * per probe, and the response grows to buckets x thousands of keys. One extra
 * round trip over the same warm scan buys a payload that can't blow up.
 *
 * `topKeys` therefore rides in the PAYLOAD rather than being derived inside
 * `compile`: it is the output of a previous query, which a def has no way to
 * see. The caller must also skip this entirely when `topKeys` is empty.
 */
const cloudflareInfraZoneBreakdownTimeseries = defineQuery({
	id: "cloudflareInfraZoneBreakdownTimeseries",
	profile: "aggregation",
	cache: 15,
	compile: (
		payload: CloudflareInfraZoneBreakdownRequest & { readonly topKeys: ReadonlyArray<string> },
		orgId: OrgId,
	) =>
		CH.compile(
			Integrations.cloudflareZoneBreakdownTimeseriesSQL(
				payload.dimension,
				toCloudflareFilters(payload),
				payload.topKeys,
			),
			{ ...zoneBreakdownParams(payload, orgId), bucketSeconds: payload.bucketSeconds },
		),
})

/** One log by its key. `fidelity` reads the columns migration 0085 added to `logs`. */
const compileGetLog = (payload: GetLogRequest, orgId: OrgId, fidelity: boolean) => {
	const { startTime, endTime } = partitionWindowAround(payload.timestamp)
	const key = {
		serviceName: payload.serviceName,
		...Option.match(Option.fromUndefinedOr(payload.traceId), {
			onNone: () => undefined,
			onSome: (traceId) => ({ traceId }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.spanId), {
			onNone: () => undefined,
			onSome: (spanId) => ({ spanId }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.recordIdentity), {
			onNone: () => undefined,
			onSome: (recordIdentity) => ({ recordIdentity }),
		}),
	}
	return CH.compile(CH.getLogByKeyQuery({ ...key, fidelity }), {
		orgId,
		startTime,
		endTime,
		timestamp: payload.timestamp,
	})
}

/** One span's detail. `fidelity` reads the columns migration 0085 added to `traces`. */
const compileSpanDetail = (payload: SpanDetailRequest, orgId: OrgId, fidelity: boolean) => {
	// Without both bounds there is no window to narrow to, and passing a
	// half-open range would widen the scan rather than prune it.
	const narrowByTime = payload.startTime != null && payload.endTime != null
	return CH.compile(
		CH.spanDetailQuery({ traceId: payload.traceId, spanId: payload.spanId, narrowByTime, fidelity }),
		narrowByTime ? { orgId, startTime: payload.startTime, endTime: payload.endTime } : { orgId },
	)
}

export const Queries = {
	...Core,

	/**
	 * Bounded to a ±1h window around the requested log so ClickHouse can prune
	 * partitions instead of reading every retained daily partition for an
	 * exact-timestamp match.
	 */
	getLog: defineQuery({
		id: "getLog",
		// 3: the row carries the observed time, the event name and the dropped attribute count.
		revision: 3,
		profile: "list",
		cache: 15,
		compile: (payload: GetLogRequest, orgId: OrgId) => compileGetLog(payload, orgId, true),
	}),

	/** `getLog` for a warehouse below migration 0085: the name from the attribute, the rest unknown. */
	getLogWithoutFidelity: defineQuery({
		id: "getLogWithoutFidelity",
		profile: "list",
		cache: 15,
		compile: (payload: GetLogRequest, orgId: OrgId) => compileGetLog(payload, orgId, false),
	}),

	/**
	 * A finished trace is immutable and cacheable; one still receiving spans is
	 * not. `traceCacheTtlSeconds` decides from the requested end time against
	 * now, which is why this def takes the dynamic-cache form.
	 */
	spanDetail: defineQuery({
		id: "spanDetail",
		// 3: the row gained the span's flags and dropped counts.
		revision: 3,
		profile: "discovery",
		cache: (payload: SpanDetailRequest, nowMs: number) => traceCacheTtlSeconds(payload.endTime, nowMs),
		compile: (payload: SpanDetailRequest, orgId: OrgId) => compileSpanDetail(payload, orgId, true),
	}),

	/** `spanDetail` for a warehouse below migration 0085: flags and dropped counts read unknown. */
	spanDetailWithoutFidelity: defineQuery({
		id: "spanDetailWithoutFidelity",
		profile: "discovery",
		cache: (payload: SpanDetailRequest, nowMs: number) => traceCacheTtlSeconds(payload.endTime, nowMs),
		compile: (payload: SpanDetailRequest, orgId: OrgId) => compileSpanDetail(payload, orgId, false),
	}),

	/**
	 * The spans whose links name one span, newest first, one past the limit so the answer can say
	 * more exist. A link can land long after the span it names ended, so the cache stays short.
	 */
	spanLinkedFrom: defineQuery({
		id: "spanLinkedFrom",
		profile: "discovery",
		cache: 30,
		compile: (payload: SpanLinkedFromRequest, orgId: OrgId) =>
			CH.compile(
				CH.spanLinkedFromQuery({
					traceId: payload.traceId,
					spanId: payload.spanId,
					limit: Num.increment(SPAN_LINKED_FROM_LIMIT),
				}),
				{ orgId, startTime: payload.startTime, endTime: payload.endTime },
			),
	}),

	/** Event times and names for every span of a trace, for the timeline markers. */
	traceSpanEvents: defineQuery({
		id: "traceSpanEvents",
		profile: "list",
		cache: (payload: TraceSpanEventsRequest, nowMs: number) =>
			traceCacheTtlSeconds(payload.endTime, nowMs),
		compile: (payload: TraceSpanEventsRequest, orgId: OrgId) =>
			CH.compile(CH.spanEventsByTraceQuery(payload), windowParams(payload, orgId)),
	}),

	podInfraTimeseries: defineQuery({
		id: "podInfraTimeseries",
		profile: "aggregation",
		cache: 15,
		compile: (payload: PodInfraTimeseriesRequest, orgId: OrgId) =>
			CH.compile(
				CH.podGaugeTimeseriesQuery({
					podName: payload.podName,
					...Option.match(Option.fromUndefinedOr(payload.namespace), {
						onNone: () => undefined,
						onSome: (namespace) => ({ namespace }),
					}),
					metricName: podMetricSpec(payload.metric).metricName,
				}),
				{
					...windowParams(payload, orgId),
					bucketSeconds: payload.bucketSeconds ?? 60,
				},
			),
	}),

	nodeInfraTimeseries: defineQuery({
		id: "nodeInfraTimeseries",
		profile: "aggregation",
		cache: 15,
		compile: (payload: NodeInfraTimeseriesRequest, orgId: OrgId) =>
			CH.compile(
				CH.nodeGaugeTimeseriesQuery({
					nodeName: payload.nodeName,
					...Option.match(Option.fromUndefinedOr(payload.clusterName), {
						onNone: () => undefined,
						onSome: (clusterName) => ({ clusterName }),
					}),
					...nodeMetricSpec(payload.metric),
				}),
				{
					...windowParams(payload, orgId),
					bucketSeconds: payload.bucketSeconds ?? 60,
				},
			),
	}),

	workloadInfraTimeseries: defineQuery({
		id: "workloadInfraTimeseries",
		profile: "aggregation",
		cache: 15,
		compile: (payload: WorkloadInfraTimeseriesRequest, orgId: OrgId) =>
			CH.compile(
				CH.workloadGaugeTimeseriesQuery({
					kind: payload.kind,
					workloadName: payload.workloadName,
					...Option.match(Option.fromUndefinedOr(payload.namespace), {
						onNone: () => undefined,
						onSome: (namespace) => ({ namespace }),
					}),
					metricName: workloadMetricSpec(payload.metric).metricName,
					...Option.match(Option.fromUndefinedOr(payload.groupByPod), {
						onNone: () => undefined,
						onSome: (groupByPod) => ({ groupByPod }),
					}),
				}),
				{
					...windowParams(payload, orgId),
					bucketSeconds: payload.bucketSeconds ?? 60,
				},
			),
	}),

	cloudflareInfraZoneTimeseries: defineQuery({
		id: "cloudflareInfraZoneTimeseries",
		profile: "aggregation",
		cache: 15,
		compile: (payload: CloudflareInfraZoneTimeseriesRequest, orgId: OrgId) =>
			CH.compile(Integrations.cloudflareZoneTimeseriesSQL(toCloudflareFilters(payload)), {
				...windowParams(payload, orgId),
				bucketSeconds: payload.bucketSeconds,
			}),
	}),

	cloudflareInfraZoneCounters,
	cloudflareInfraZoneLatency,
	cloudflareInfraZoneFirewallTimeseries,
	cloudflareInfraZoneFirewallTop,
	cloudflareInfraZoneDnsTimeseries,
	cloudflareInfraZoneDnsBreakdown,
	cloudflareInfraWorkerCounters,
	cloudflareInfraWorkerLatency,
	cloudflareInfraQueueGauges,
	cloudflareInfraDurableObjects,
	cloudflareServiceCounters,
	cloudflareServiceLatency,
	planetscaleInfraTimeseries,
	railwayInfraServices,
	railwayInfraServiceTimeseries,
	vercelInfraProjectRequests,
	vercelInfraProjectLatency,
	vercelInfraRequestTimeseries,
	vercelInfraEdgeLatencyTimeseries,
	vercelInfraFunctionTimeseries,
	vercelInfraBreakdown,
	vercelInfraTopPaths,
	vercelInfraErrorLogs,
	vercelAiGatewaySummary,
	vercelAiGatewayByModel,
	vercelAiGatewayByProject,
	vercelAiGatewayTimeseries,
	vercelInfraProjectFunctions,
	vercelInfraFunctionRoutes,
	vercelInfraRouteTimeseries,
	vercelInfraDependencies,
	vercelSpeedInsightsMetrics,
	vercelSpeedInsightsRoutes,
	vercelSpeedInsightsDevices,
	vercelWebAnalyticsSummary,
	vercelWebAnalyticsPages,
	vercelWebAnalyticsReferrers,
	vercelWebAnalyticsCountries,
	vercelWebAnalyticsEvents,
	supabaseInfraProjectGauges,
	supabaseInfraProjectCpu,
	supabaseInfraProjectGaugeSeries,
	supabaseInfraProjectRateSeries,
	supabaseLogsProjectsSummary,
	supabaseApiTrafficSeries,
	supabaseApiTrafficTotals,
	supabaseApiTopPaths,
	supabaseProjectCallers,
	supabaseProjectCallerSeries,
	supabaseLogIssues,
	awsInfraPresence,
	awsInfraMetrics,
	awsInfraMetricsRaw,
	awsInfraSparklines,
	awsInfraTimeseries,
	gcpInfraPresence,
	gcpInfraMetrics,
	gcpInfraMetricsRaw,
	gcpInfraTimeseries,
	gcpInfraTimeseriesRaw,
	gcpInfraSparklines,
	gcpInfraSparklinesRaw,
	gcpCloudSqlTopQueries,
	gcpCloudSqlDatabases,
	gcpCloudSqlDatabasesRaw,
	gcpCloudSqlStatementSpans,

	cloudflareInfraZoneDetailStatus,
	cloudflareInfraZoneDetailCache,
	cloudflareInfraZoneDetailLatency,
	cloudflareInfraWorkerDetailOutcomes,
	cloudflareInfraWorkerDetailLatency,
	cloudflareInfraWorkerDetailDurableObjects,
	planetscaleServiceGauges,
	planetscaleServiceConnections,
	planetscaleServiceStorage,
	cloudflareInfraZoneFacets,
	hostInfraNetworkTimeseries,
	hostInfraGaugeTimeseries,
	hostInfraFilesystemTotals,
	containerInfraSumTimeseries,
	containerInfraGaugeTimeseries,
	cloudflareInfraZoneBreakdownTotals,
	cloudflareInfraZoneBreakdownCoverage,
	cloudflareInfraZoneBreakdownZoneTotal,
	cloudflareInfraZoneBreakdownTimeseries,
} as const
