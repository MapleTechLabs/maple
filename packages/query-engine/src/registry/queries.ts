import type {
	ServiceOperationsRequest,
	ListPodsRequest,
	NodeFacetsRequest,
	PodFacetsRequest,
	WorkloadFacetsRequest,
	ServiceDbQuerySummaryRequest,
	ServicePlatformsRequest,
	ServiceDbEdgesRequest,
	ServiceDependenciesRequest,
	ServiceWorkloadsRequest,
	ServiceRuntimesRequest,
	ProfileSampleTypesRequest,
	ProfileStacksRequest,
	ServiceUsageRequest,
	ErrorDetailTracesRequest,
	ErrorRateByServiceRequest,
	ErrorsByTypeRequest,
	ErrorsSummaryRequest,
	ErrorsSparkRequest,
	ContainerDetailSummaryRequest,
	ContainerFacetsRequest,
	ContainersSummaryRequest,
	HostDetailSummaryRequest,
	ListContainersRequest,
	InfraPresenceRequest,
	ListHostsRequest,
	ListLogsRequest,
	ListMetricsRequest,
	MetricDistributionRequest,
	MetricExemplarsRequest,
	ListNodesRequest,
	ListWorkloadsRequest,
	MetricsSummaryRequest,
	NodeDetailSummaryRequest,
	PodDetailSummaryRequest,
	PodRestartsRequest,
	PodsSummaryRequest,
	ServiceApdexRequest,
	ServiceDbEdgesForServiceRequest,
	ServiceDependenciesForServiceRequest,
	ServiceHealthBaselineRequest,
	ServiceHealthSnapshotRequest,
	ServiceOverviewRequest,
	ReleasesListRequest,
	ServiceDeploysRequest,
	DeploymentTrafficRequest,
	UptimeChecksRequest,
	UptimePhaseTimingsRequest,
	WorkloadDetailSummaryRequest,
	WebAnalyticsSummaryRequest,
	WebAnalyticsLiveRequest,
	WebAnalyticsTimeseriesRequest,
	WebAnalyticsPageviewsRequest,
	WebAnalyticsPagesRequest,
	WebAnalyticsEventsRequest,
	WebAnalyticsBreakdownsRequest,
	WebAnalyticsAiReferralsRequest,
	WebAnalyticsAiCrawlersRequest,
	SecurityExposureRequest,
	SecurityRuntimesRequest,
	ServiceProcessRuntimesRequest,
} from "@maple/domain/http/query-engine"
import { Number as Num, DateTime, Match, Option } from "effect"
import { SESSION_LIVE_WINDOW_SECONDS } from "@maple/domain/query-engine"
import { MAX_TIMESERIES_POINTS } from "@maple/query-client"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "../datetime"
import {
	attributeIndexMode,
	logBodySearchMode,
	logEnvironmentSource,
	logEventNameSource,
} from "../capabilities"
import * as CH from "../ch"
import { LOGS_BODY_SEARCH_SETTINGS } from "../profiles"
import { makeTimeRangeCachePolicy, timeRangeCache } from "../runtime/cache-policy"
import { defineQuery, windowParams } from "./query-definition"

export { logsCount, logsTimeseries } from "./logs"
export {
	productEventsFunnel,
	productEventsFunnelBreakdown,
	productEventsFunnelTiming,
	productEventsFunnelLeavers,
	productEventsPaths,
	productEventNames,
	productEventsForTrace,
	productEventTraceSamples,
	productEventsTimeseries,
	productEventsBreakdown,
	productEventsList,
} from "./product-events"
import type { OrgId } from "@maple/domain"

/**
 * Declarative compile, execution, and cache policy. Handlers retain response
 * shaping.
 *
 * `cache: timeRangeCache` derives TTL and cache-key snap window from the
 * query's own time range — see `makeTimeRangeCachePolicy`. It replaced a flat
 * 15s, which snapped the key as fast as the entry expired and therefore hit
 * zero times in 73 production reads. Slow-changing discovery dimensions keep
 * their explicit 60s/3600s TTLs. `cache: undefined` means an outer
 * `cachedDirect` owns the operation.
 */

export const errorsByType = defineQuery({
	id: "errorsByType",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ErrorsByTypeRequest, orgId: OrgId) =>
		CH.compile(CH.errorsByTypeQuery(payload), windowParams(payload, orgId)),
})

export const errorsSpark = defineQuery({
	id: "errorsSpark",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ErrorsSparkRequest, orgId: OrgId) =>
		CH.compile(CH.errorsSparkQuery(payload), {
			orgId,
			startTime: payload.startTime,
			endTime: payload.endTime,
			// Optional buckets default to one hour.
			bucketSeconds: payload.bucketSeconds ?? 3600,
		}),
})

export const errorsSummary = defineQuery({
	id: "errorsSummary",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ErrorsSummaryRequest, orgId: OrgId) =>
		CH.compile(CH.errorsSummaryQuery(payload), windowParams(payload, orgId)),
})

export const errorRateByService = defineQuery({
	id: "errorRateByService",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ErrorRateByServiceRequest, orgId: OrgId) =>
		CH.compile(CH.errorRateByServiceQuery(), windowParams(payload, orgId)),
})

export const serviceOverview = defineQuery({
	id: "serviceOverview",
	profile: "aggregation",
	// v2 prevented cached rows without firstSeen from being served. v3 is the
	// (service, environment) collapse: the response schema is a permissive
	// `Schema.Record(String, Unknown)`, so a stale v2 row deserializes cleanly and
	// renders a services list with no commits and no latency. The bump is the only
	// thing standing between a deploy and that.
	cache: makeTimeRangeCachePolicy({ version: 3 }),
	compile: (payload: ServiceOverviewRequest, orgId: OrgId) =>
		CH.compile(CH.serviceOverviewQuery(payload), windowParams(payload, orgId)),
})

export const errorDetailTraces = defineQuery({
	id: "errorDetailTraces",
	profile: "list",
	cache: timeRangeCache,
	compile: (payload: ErrorDetailTracesRequest, orgId: OrgId) =>
		CH.compile(CH.errorDetailTracesQuery(payload), windowParams(payload, orgId)),
})

export const serviceHealthSnapshot = defineQuery({
	id: "serviceHealthSnapshot",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ServiceHealthSnapshotRequest, orgId: OrgId) =>
		CH.compile(CH.serviceHealthSnapshotQuery(payload), windowParams(payload, orgId)),
})

export const serviceHealthBaseline = defineQuery({
	id: "serviceHealthBaseline",
	profile: "aggregation",
	cache: 3600,
	compile: (payload: ServiceHealthBaselineRequest, orgId: OrgId) =>
		CH.compile(CH.serviceHealthBaselineQuery(payload), windowParams(payload, orgId)),
})

export const serviceApdex = defineQuery({
	id: "serviceApdex",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ServiceApdexRequest, orgId: OrgId) => {
		const bucketSeconds = payload.bucketSeconds ?? 60
		return CH.compile(
			CH.serviceApdexTimeseriesQuery({
				serviceName: payload.serviceName,
				apdexThresholdMs: payload.apdexThresholdMs,
				bucketSeconds,
			}),
			{
				...windowParams(payload, orgId),
				bucketSeconds,
			},
		)
	},
})

export const serviceDependenciesForService = defineQuery({
	id: "serviceDependenciesForService",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ServiceDependenciesForServiceRequest, orgId: OrgId) =>
		CH.compile(CH.serviceDependenciesForServiceQuery(payload), windowParams(payload, orgId)),
})

// The minute-tier/raw pairs share ids and cache keys: both return the exact window.
// `Raw` reads the partial hours from `traces`, for a cluster without migration 0049.
const serviceDbEdgesForServiceDef = (minuteTier: boolean) => ({
	id: "serviceDbEdgesForService" as const,
	profile: "aggregation" as const,
	cache: timeRangeCache,
	compile: (payload: ServiceDbEdgesForServiceRequest, orgId: OrgId) =>
		CH.compile(
			CH.serviceDbEdgesForServiceQuery({
				serviceName: payload.serviceName,
				deploymentEnv: payload.deploymentEnv,
				minuteTier,
			}),
			windowParams(payload, orgId),
		),
})

export const serviceDbEdgesForService = defineQuery(serviceDbEdgesForServiceDef(true))
export const serviceDbEdgesForServiceRaw = defineQuery(serviceDbEdgesForServiceDef(false))

/** Capability-aware so dashboard search uses the same bloom/tokenbf plan as the CLI. */
export const listLogs = defineQuery({
	id: "listLogs",
	// 2: rows carry the scope name and version; a page cached before that would show none.
	revision: 2,
	profile: "list",
	// TS resolves this before inferring Payload from the three-argument compile.
	settings: (payload: ListLogsRequest) => (payload.search ? LOGS_BODY_SEARCH_SETTINGS : undefined),
	cache: timeRangeCache,
	capabilityAware: true,
	compile: (payload: ListLogsRequest, orgId: OrgId, capabilities) =>
		CH.compile(
			CH.logsListQuery({
				attributeIndexMode: attributeIndexMode(capabilities, "logs"),
				environmentSource: logEnvironmentSource(capabilities),
				bodySearchMode: logBodySearchMode(capabilities),
				// The column only where the probe saw it; a cluster below migration 0085 reads the attribute.
				eventNameSource: logEventNameSource(capabilities),
				eventNames: payload.eventNames,
				serviceName: payload.service,
				severity: payload.severity,
				serviceNames: payload.services,
				severities: payload.severities,
				excludedServiceNames: payload.excludedServices,
				excludedSeverities: payload.excludedSeverities,
				excludedEnvironments: payload.excludedDeploymentEnvs,
				excludedNamespaces: payload.excludedNamespaces,
				attributeFilters: payload.attributeFilters,
				resourceAttributeFilters: payload.resourceAttributeFilters,
				minSeverity: payload.minSeverity,
				traceId: payload.traceId,
				spanId: payload.spanId,
				cursor: payload.cursorIdentity === undefined ? payload.cursor : undefined,
				cursorIdentity: payload.cursorIdentity,
				search: payload.search,
				// The array spelling wins when present; the scalar stays for the dashboard
				// read-model plans, which select exactly one.
				environments:
					payload.deploymentEnvs !== undefined && payload.deploymentEnvs.length > 0
						? payload.deploymentEnvs
						: payload.deploymentEnv
							? [payload.deploymentEnv]
							: undefined,
				namespaces:
					payload.namespaces !== undefined && payload.namespaces.length > 0
						? payload.namespaces
						: payload.namespace
							? [payload.namespace]
							: undefined,
				matchModes: Match.value([
					payload.deploymentEnvMatchMode,
					payload.namespaceMatchMode,
				] as const).pipe(
					Match.when([undefined, undefined], () => undefined),
					Match.orElse(([deploymentEnv, serviceNamespace]) => ({
						deploymentEnv,
						serviceNamespace,
					})),
				),
				limit: payload.limit,
				order: payload.order,
			}),
			windowParams(payload, orgId),
		),
})

export const listMetrics = defineQuery({
	id: "listMetrics",
	profile: "discovery",
	cache: 60,
	compile: (payload: ListMetricsRequest, orgId: OrgId) =>
		CH.compile(
			CH.listMetricsQuery({
				serviceName: payload.service,
				metricType: payload.metricType,
				search: payload.search,
				exactName: payload.exactName,
				limit: payload.limit,
				offset: payload.offset,
			}),
			windowParams(payload, orgId),
		),
})

/**
 * `listMetrics` with each row's temporality mask. A catalog without the `Temporalities` column
 * (no migration 0084) fails naming it, and the caller reads `listMetrics` then.
 */
export const listMetricsWithTemporality = defineQuery({
	id: "listMetricsWithTemporality",
	profile: "discovery",
	cache: 60,
	compile: (payload: ListMetricsRequest, orgId: OrgId) =>
		CH.compile(
			CH.listMetricsWithTemporalityQuery({
				serviceName: payload.service,
				metricType: payload.metricType,
				search: payload.search,
				exactName: payload.exactName,
				limit: payload.limit,
				offset: payload.offset,
			}),
			windowParams(payload, orgId),
		),
})

export const metricsSummary = defineQuery({
	id: "metricsSummary",
	profile: "discovery",
	cache: 60,
	compile: (payload: MetricsSummaryRequest, orgId: OrgId) =>
		CH.compile(CH.metricsSummaryQuery({ serviceName: payload.service }), windowParams(payload, orgId)),
})

/** The chart's filters as a distribution or exemplar read takes them (no grouping). */
const metricFilterOpts = (filters: MetricDistributionRequest["filters"]): CH.MetricsFilterOpts => ({
	metricType: filters.metricType,
	metricNames: filters.metricNames,
	serviceName: filters.serviceName,
	environments: filters.environments,
	attributeFilters: filters.attributeFilters,
	resourceAttributeFilters: filters.resourceAttributeFilters,
})

const metricWindowParams = (payload: MetricDistributionRequest | MetricExemplarsRequest, orgId: OrgId) => ({
	...windowParams(payload, orgId),
	metricName: payload.filters.metricName,
	bucketSeconds: payload.bucketSeconds,
})

export const metricDistribution = defineQuery({
	id: "metricDistribution",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: MetricDistributionRequest, orgId: OrgId) =>
		CH.compile(
			CH.histogramDistributionQuery(metricFilterOpts(payload.filters)),
			metricWindowParams(payload, orgId),
		),
})

const effectiveExemplarsBucketSeconds = (payload: MetricExemplarsRequest): number => {
	const requested = Num.ReducerMax.combine(1, Math.floor(payload.bucketSeconds))
	if (payload.cell !== undefined) return requested
	const startMs = parseWarehouseDateTime(payload.startTime)
	const endMs = parseWarehouseDateTime(payload.endTime)
	if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) return requested
	const bucketMs = Num.multiply(requested, 1000)
	const alignedBuckets = Num.increment(
		Num.subtract(
			Math.floor(Num.divideUnsafe(endMs, bucketMs)),
			Math.floor(Num.divideUnsafe(startMs, bucketMs)),
		),
	)
	if (alignedBuckets <= MAX_TIMESERIES_POINTS) return requested
	// Coarsen sampling buckets upward to an integer multiple of `requested` so every requested
	// bucket stays inside a single sample partition and `coverBuckets` stays inside `coverLimit`.
	const spanSeconds = Math.ceil(Num.divideUnsafe(Num.subtract(endMs, startMs), 1000))
	const minSampleSeconds = Num.ReducerMax.combine(
		requested,
		Math.ceil(
			Num.divideUnsafe(spanSeconds, Num.ReducerMax.combine(1, Num.decrement(MAX_TIMESERIES_POINTS))),
		),
	)
	return Num.multiply(Math.ceil(Num.divideUnsafe(minSampleSeconds, requested)), requested)
}

export const metricExemplars = defineQuery({
	id: "metricExemplars",
	profile: "list",
	cache: timeRangeCache,
	compile: (payload: MetricExemplarsRequest, orgId: OrgId) => {
		const requestedBucketSeconds = Num.ReducerMax.combine(1, Math.floor(payload.bucketSeconds))
		const effectiveBucketSeconds = effectiveExemplarsBucketSeconds(payload)
		return CH.compile(
			CH.metricExemplarsQuery({
				...metricFilterOpts(payload.filters),
				perBucket: payload.perBucket,
				limit: payload.limit,
				// The chart's read places one dot per bucket; a cell's read lists its highest values.
				coverBuckets: payload.cell === undefined,
				// Keep the requested bucket identity in returned rows while partitioning by a coarser
				// sampling bucket when the window would otherwise exceed MAX_TIMESERIES_POINTS buckets.
				...(effectiveBucketSeconds > requestedBucketSeconds
					? { sampleBucketSeconds: effectiveBucketSeconds }
					: undefined),
				...Option.match(Option.fromUndefinedOr(payload.cell), {
					onNone: () => undefined,
					onSome: (cell) => ({
						cell: { lowerBound: cell.lowerBound, upperBound: cell.upperBound },
					}),
				}),
			}),
			{
				...metricWindowParams(payload, orgId),
				bucketSeconds: requestedBucketSeconds,
				...Option.match(Option.fromUndefinedOr(payload.cell), {
					onNone: () => undefined,
					onSome: (cell) => ({ cellBucket: cell.bucket }),
				}),
			},
		)
	},
})

/**
 * Sidebar gate: which Infrastructure surfaces this org reports. Runs on every
 * page load, so it is cached generously — a surface appearing or disappearing
 * is not something the nav has to notice within the minute, and the probe's
 * whole value is that it costs less than the pages it hides.
 */
export const infraPresence = defineQuery({
	id: "infraPresence",
	profile: "discovery",
	cache: 300,
	compile: (payload: InfraPresenceRequest, orgId: OrgId) =>
		CH.compileUnion(CH.infraPresenceQuery(), windowParams(payload, orgId)),
})

/**
 * An infra rollup read and its raw twin (`<id>Raw`), for a cluster without `infra_metrics_hourly`
 * (migration 0078).
 */
const infraTiered = <Payload extends { readonly startTime: string; readonly endTime: string }, Row>(
	id: string,
	profile: "list" | "aggregation",
	compile: (
		payload: Payload,
		tier: CH.InfraTier,
		params: ReturnType<typeof windowParams>,
	) => ReturnType<typeof CH.compile<Row>>,
) => ({
	hourly: defineQuery({
		id,
		profile,
		cache: timeRangeCache,
		compile: (payload: Payload, orgId: OrgId) => compile(payload, "hourly", windowParams(payload, orgId)),
	}),
	raw: defineQuery({
		id: `${id}Raw`,
		profile,
		cache: timeRangeCache,
		compile: (payload: Payload, orgId: OrgId) => compile(payload, "raw", windowParams(payload, orgId)),
	}),
})

const listHostsTiers = infraTiered("listHosts", "list", (payload: ListHostsRequest, tier, params) =>
	CH.compile(CH.listHostsQuery({ ...payload, tier }), params),
)
export const listHosts = listHostsTiers.hourly
export const listHostsRaw = listHostsTiers.raw

const hostDetailSummaryTiers = infraTiered(
	"hostDetailSummary",
	"aggregation",
	(payload: HostDetailSummaryRequest, tier, params) =>
		CH.compile(CH.hostDetailSummaryQuery({ ...payload, tier }), params),
)
export const hostDetailSummary = hostDetailSummaryTiers.hourly
export const hostDetailSummaryRaw = hostDetailSummaryTiers.raw

const podsSummaryTiers = infraTiered(
	"podsSummary",
	"aggregation",
	(payload: PodsSummaryRequest, tier, params) =>
		CH.compile(CH.listPodsSummaryQuery({ ...payload, tier }), params),
)
export const podsSummary = podsSummaryTiers.hourly
export const podsSummaryRaw = podsSummaryTiers.raw

const podDetailSummaryTiers = infraTiered(
	"podDetailSummary",
	"aggregation",
	(payload: PodDetailSummaryRequest, tier, params) =>
		CH.compile(CH.podDetailSummaryQuery({ ...payload, tier }), params),
)
export const podDetailSummary = podDetailSummaryTiers.hourly
export const podDetailSummaryRaw = podDetailSummaryTiers.raw

const listWorkloadsTiers = infraTiered(
	"listWorkloads",
	"list",
	(payload: ListWorkloadsRequest, tier, params) =>
		CH.compile(CH.listWorkloadsQuery({ ...payload, tier }), params),
)
export const listWorkloads = listWorkloadsTiers.hourly
export const listWorkloadsRaw = listWorkloadsTiers.raw

const workloadDetailSummaryTiers = infraTiered(
	"workloadDetailSummary",
	"aggregation",
	(payload: WorkloadDetailSummaryRequest, tier, params) =>
		CH.compile(CH.workloadDetailSummaryQuery({ ...payload, tier }), params),
)
export const workloadDetailSummary = workloadDetailSummaryTiers.hourly
export const workloadDetailSummaryRaw = workloadDetailSummaryTiers.raw

export const podRestarts = defineQuery({
	id: "podRestarts",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: PodRestartsRequest, orgId: OrgId) =>
		CH.compile(CH.podRestartsQuery(payload), windowParams(payload, orgId)),
})

export const listNodes = defineQuery({
	id: "listNodes",
	// 2: rows carry clusterName and group by (nodeName, clusterName).
	revision: 2,
	profile: "list",
	cache: timeRangeCache,
	compile: (payload: ListNodesRequest, orgId: OrgId) =>
		CH.compile(CH.listNodesQuery(payload), windowParams(payload, orgId)),
})

export const nodeDetailSummary = defineQuery({
	id: "nodeDetailSummary",
	// 2: rows carry clusterName and group by (nodeName, clusterName).
	revision: 2,
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: NodeDetailSummaryRequest, orgId: OrgId) =>
		CH.compile(CH.nodeDetailSummaryQuery(payload), windowParams(payload, orgId)),
})

// Releases across the org, one row per (service, environment, commit).
export const releasesList = defineQuery({
	id: "releasesList",
	profile: "list",
	cache: timeRangeCache,
	compile: (payload: ReleasesListRequest, orgId: OrgId) =>
		CH.compile(
			CH.releasesListQuery({
				environments: payload.environments,
				namespaces: payload.namespaces,
				serviceNames: payload.services,
				excludedEnvironments: payload.excludedEnvironments,
			}),
			windowParams(payload, orgId),
			{ rowSchema: CH.releasesListRowSchema },
		),
})

// One uptime monitor's per-bucket phase averages, for the monitor page's breakdown chart.
export const uptimePhaseTimings = defineQuery({
	id: "uptimePhaseTimings",
	profile: "list",
	cache: timeRangeCache,
	compile: (payload: UptimePhaseTimingsRequest, orgId: OrgId) =>
		CH.compile(
			CH.uptimePhaseTimingsQuery(),
			{
				orgId,
				monitorId: payload.monitorId,
				startTime: payload.startTime,
				endTime: payload.endTime,
				bucketSeconds: payload.bucketSeconds,
			},
			{ rowSchema: CH.uptimePhaseTimingsRowSchema },
		),
})

// One uptime monitor's checks with their phases, for the monitor page's per-check chart.
export const uptimeChecks = defineQuery({
	id: "uptimeChecks",
	profile: "list",
	cache: timeRangeCache,
	compile: (payload: UptimeChecksRequest, orgId: OrgId) =>
		CH.compile(
			CH.uptimeChecksQuery(payload),
			{ orgId, monitorId: payload.monitorId, startTime: payload.startTime, endTime: payload.endTime },
			{ rowSchema: CH.uptimeChecksRowSchema },
		),
})

/**
 * How far before the window the deploy read starts. A version first seen in it was already running;
 * a deploy just inside the window still has its minutes before. A service quiet for this whole lead
 * (a cron, say) has its next version taken for a deploy all the same.
 */
const SERVICE_DEPLOYS_LEAD_SECONDS = Num.multiply(2, CH.DEPLOY_VERIFY_WINDOW_SECONDS)

export const commitServices = defineQuery({
	id: "commitServices",
	profile: "list",
	cache: timeRangeCache,
	compile: (payload: ServiceDeploysRequest & { readonly commitSha: string }, orgId: OrgId) =>
		CH.compile(CH.commitServicesQuery(payload.commitSha), windowParams(payload, orgId), {
			rowSchema: CH.commitServicesRowSchema,
		}),
})

export const deploymentTraffic = defineQuery({
	id: "deploymentTraffic",
	profile: "aggregation",
	cache: (payload, now) => ({ ...timeRangeCache(payload, now), snapWindowSeconds: 0 }),
	compile: (payload: DeploymentTrafficRequest, orgId: OrgId) =>
		CH.compile(CH.deploymentTrafficQuery(payload), windowParams(payload, orgId), {
			rowSchema: CH.deploymentTrafficRowSchema,
		}),
})

export const serviceDeploys = defineQuery({
	id: "serviceDeploys",
	profile: "list",
	cache: timeRangeCache,
	/** `serviceNames` bounds a commit's read to the services it reached (`commitServices`). */
	compile: (payload: ServiceDeploysRequest & { readonly serviceNames?: readonly string[] }, orgId: OrgId) =>
		CH.compile(
			CH.releaseVerificationQuery({
				serviceName: payload.serviceName,
				environments: payload.environments,
				commitSha: payload.commitSha,
				serviceNames: payload.serviceNames,
			}),
			{
				...windowParams(
					{
						startTime: formatWarehouseDateTime(
							Num.subtract(
								parseWarehouseDateTime(payload.startTime),
								Num.multiply(SERVICE_DEPLOYS_LEAD_SECONDS, 1000),
							),
						),
						endTime: payload.endTime,
					},
					orgId,
				),
				deploysFrom: payload.startTime,
			},
			{ rowSchema: CH.releaseVerificationRowSchema },
		),
})

// Bundle subqueries keep distinct ids and minimal payloads to preserve standalone cache keys.
export const serviceReleases = defineQuery({
	id: "serviceReleases",
	profile: "list",
	cache: timeRangeCache,
	compile: (
		payload: {
			readonly serviceName: string
			readonly startTime: string
			readonly endTime: string
			readonly releasesBucketSeconds?: number | undefined
		},
		orgId: OrgId,
	) => {
		const bucketSeconds = payload.releasesBucketSeconds ?? 300
		return CH.compile(
			CH.serviceReleasesTimelineQuery({ serviceName: payload.serviceName, bucketSeconds }),
			{
				...windowParams(payload, orgId),
				bucketSeconds,
			},
		)
	},
})

export const serviceEnvironments = defineQuery({
	id: "serviceEnvironments",
	profile: "discovery",
	cache: timeRangeCache,
	compile: (
		payload: { readonly serviceName: string; readonly startTime: string; readonly endTime: string },
		orgId: OrgId,
	) =>
		CH.compile(
			CH.serviceEnvironmentsQuery({ serviceName: payload.serviceName }),
			windowParams(payload, orgId),
		),
})

export const serviceExternalEdges = defineQuery({
	id: "serviceExternalEdges",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (
		payload: {
			readonly serviceName: string
			readonly deploymentEnv?: string | undefined
			readonly startTime: string
			readonly endTime: string
		},
		orgId: OrgId,
	) =>
		CH.serviceExternalEdgesSQL(
			{ deploymentEnv: payload.deploymentEnv, serviceName: payload.serviceName },
			windowParams(payload, orgId),
		),
})

export const serviceUsage = defineQuery({
	id: "serviceUsage",
	profile: "aggregation",
	// Usage totals tolerate a minute of staleness.
	cache: 60,
	compile: (payload: ServiceUsageRequest, orgId: OrgId) => {
		const prevStart = payload.previousStartTime
		const prevEnd = payload.previousEndTime
		return prevStart != null && prevEnd != null
			? CH.compile(CH.serviceUsageWithPreviousQuery({ serviceName: payload.service }), {
					...windowParams(payload, orgId),
					previousStartTime: prevStart,
					previousEndTime: prevEnd,
				})
			: CH.compile(CH.serviceUsageQuery({ serviceName: payload.service }), windowParams(payload, orgId))
	},
})

export const serviceDependencies = defineQuery({
	id: "serviceDependencies",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ServiceDependenciesRequest, orgId: OrgId) =>
		CH.serviceDependenciesSQL({ deploymentEnv: payload.deploymentEnv }, windowParams(payload, orgId)),
})

const serviceDbEdgesDef = (minuteTier: boolean) => ({
	id: "serviceDbEdges" as const,
	profile: "aggregation" as const,
	cache: timeRangeCache,
	compile: (payload: ServiceDbEdgesRequest, orgId: OrgId) =>
		CH.serviceDbEdgesSQL(
			{ deploymentEnv: payload.deploymentEnv, minuteTier },
			windowParams(payload, orgId),
		),
})

export const serviceDbEdges = defineQuery(serviceDbEdgesDef(true))
export const serviceDbEdgesRaw = defineQuery(serviceDbEdgesDef(false))

export const serviceWorkloads = defineQuery({
	id: "serviceWorkloads",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ServiceWorkloadsRequest, orgId: OrgId) =>
		CH.serviceWorkloadsSQL({ services: payload.services }, windowParams(payload, orgId)),
})

export const serviceRuntimes = defineQuery({
	id: "serviceRuntimes",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ServiceRuntimesRequest, orgId: OrgId) =>
		CH.serviceRuntimesSQL({ services: payload.services }, windowParams(payload, orgId)),
})

export const serviceProcessRuntimes = defineQuery({
	id: "serviceProcessRuntimes",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ServiceProcessRuntimesRequest, orgId: OrgId) =>
		CH.compile(CH.serviceProcessRuntimesQuery(), {
			...windowParams(payload, orgId),
			serviceName: payload.serviceName,
		}),
})

/** A profile read's scope as the queries bind it: a service's window or the spans of one trace. */
const profileScope = (payload: ProfileSampleTypesRequest): CH.ProfileScopeOpts => ({
	service: payload.serviceName !== undefined,
	environment: payload.deploymentEnv !== undefined,
	trace: payload.traceId !== undefined,
	...Option.match(Option.fromUndefinedOr(payload.spanIds), {
		onNone: () => undefined,
		onSome: (spanIds) => ({ spanIds }),
	}),
	serviceVersion: payload.serviceVersion !== undefined,
	instance: payload.serviceInstanceId !== undefined,
	...Option.match(Option.fromUndefinedOr(payload.attributes), {
		onNone: () => undefined,
		onSome: (attributes) => ({ attributes }),
	}),
})

const profileParams = (payload: ProfileSampleTypesRequest, orgId: OrgId) => ({
	...windowParams(payload, orgId),
	...Option.match(Option.fromUndefinedOr(payload.serviceName), {
		onNone: () => undefined,
		onSome: (serviceName) => ({ serviceName }),
	}),
	...Option.match(Option.fromUndefinedOr(payload.deploymentEnv), {
		onNone: () => undefined,
		onSome: (deploymentEnv) => ({ environment: deploymentEnv }),
	}),
	...Option.match(Option.fromUndefinedOr(payload.traceId), {
		onNone: () => undefined,
		onSome: (traceId) => ({ traceId }),
	}),
	...Option.match(Option.fromUndefinedOr(payload.serviceVersion), {
		onNone: () => undefined,
		onSome: (serviceVersion) => ({ serviceVersion }),
	}),
	...Option.match(Option.fromUndefinedOr(payload.serviceInstanceId), {
		onNone: () => undefined,
		onSome: (serviceInstanceId) => ({ serviceInstanceId }),
	}),
})

/** The sample types a service or a trace's spans sent, a row per unit, heaviest first. */
export const profileSampleTypes = defineQuery({
	id: "profileSampleTypes",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ProfileSampleTypesRequest, orgId: OrgId) =>
		CH.compile(CH.profileSampleTypesQuery(profileScope(payload)), profileParams(payload, orgId)),
})

/**
 * The heaviest stacks of one sample type in one unit, at most `limit` (`CH.PROFILE_STACKS_CAP` by
 * default). Producers can report a type in different units, and those values do not add up.
 */
export const profileStacks = defineQuery({
	id: "profileStacks",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ProfileStacksRequest & { readonly limit?: number }, orgId: OrgId) =>
		CH.compile(
			CH.profileStacksQuery({
				...profileScope(payload),
				unit: true,
				function: payload.functionName !== undefined,
				...Option.match(Option.fromUndefinedOr(payload.limit), {
					onNone: () => undefined,
					onSome: (limit) => ({ limit }),
				}),
			}),
			{
				...profileParams(payload, orgId),
				sampleType: payload.sampleType,
				sampleUnit: payload.sampleUnit,
				...Option.match(Option.fromUndefinedOr(payload.functionName), {
					onNone: () => undefined,
					onSome: (functionName) => ({ functionName }),
				}),
			},
		),
})

/** The processes, pods and threads a scope's samples came from: what its filters offer. */
export const profileDimensions = defineQuery({
	id: "profileDimensions",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ProfileSampleTypesRequest, orgId: OrgId) =>
		CH.compile(CH.profileDimensionsQuery(profileScope(payload)), profileParams(payload, orgId)),
})

export const servicePlatforms = defineQuery({
	id: "servicePlatforms",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ServicePlatformsRequest, orgId: OrgId) =>
		CH.servicePlatformsSQL({ deploymentEnv: payload.deploymentEnv }, windowParams(payload, orgId)),
})

/** `servicePlatforms` for a cluster without migration 0074: platforms without identity inputs. */
export const servicePlatformsWithoutIdentity = defineQuery({
	id: "servicePlatformsWithoutIdentity",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ServicePlatformsRequest, orgId: OrgId) =>
		CH.servicePlatformsSQL(
			{ deploymentEnv: payload.deploymentEnv, identity: false },
			windowParams(payload, orgId),
		),
})

const dbQueryParams = (payload: ServiceDbQuerySummaryRequest, orgId: OrgId) => ({
	orgId,
	dbSystem: payload.dbSystem,
	dbNamespace: payload.dbNamespace,
	startTime: payload.startTime,
	endTime: payload.endTime,
	sourceService: payload.sourceService,
	deploymentEnv: payload.deploymentEnv,
	bucketSeconds: payload.bucketSeconds,
	topN: payload.topN,
})

export const serviceDbQuerySummary = defineQuery({
	id: "serviceDbQuerySummary",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ServiceDbQuerySummaryRequest, orgId: OrgId) =>
		CH.serviceDbQuerySummarySQL(dbQueryParams(payload, orgId)),
})

export const serviceDbQueryTimeseries = defineQuery({
	id: "serviceDbQueryTimeseries",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ServiceDbQuerySummaryRequest, orgId: OrgId) =>
		CH.serviceDbQueryTimeseriesSQL(dbQueryParams(payload, orgId)),
})

export const serviceDbTopQueries = defineQuery({
	id: "serviceDbTopQueries",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ServiceDbQuerySummaryRequest, orgId: OrgId) =>
		CH.serviceDbTopQueriesSQL(dbQueryParams(payload, orgId)),
})

const webAnalyticsFilters = (
	payload: {
		readonly host?: string | undefined
		readonly pagePath?: string | undefined
		readonly referrerHost?: string | undefined
		readonly country?: string | undefined
		readonly deviceType?: string | undefined
		readonly browserName?: string | undefined
		readonly osName?: string | undefined
		readonly language?: string | undefined
		readonly utmSource?: string | undefined
		readonly utmMedium?: string | undefined
		readonly utmCampaign?: string | undefined
		readonly visitorType?: "new" | "returning" | undefined
		readonly traffic?: "all" | "humans" | "bots" | undefined
		readonly eventName?: string | undefined
	},
	useProductEvents: boolean,
): CH.WebAnalyticsFilters => ({
	host: payload.host,
	pagePath: payload.pagePath,
	referrerHost: payload.referrerHost,
	country: payload.country,
	deviceType: payload.deviceType,
	browserName: payload.browserName,
	osName: payload.osName,
	language: payload.language,
	utmSource: payload.utmSource,
	utmMedium: payload.utmMedium,
	utmCampaign: payload.utmCampaign,
	visitorType: payload.visitorType,
	traffic: payload.traffic,
	eventName: payload.eventName,
	useProductEvents,
})

// Rollup/raw pairs share ids and cache keys because parity tests require identical results.

const webAnalyticsSummaryDef = (useProductEvents: boolean) => ({
	id: "webAnalyticsSummary" as const,
	profile: "aggregation" as const,
	cache: timeRangeCache,
	compile: (payload: WebAnalyticsSummaryRequest, orgId: OrgId) =>
		CH.compile(
			CH.webAnalyticsSummaryQuery(webAnalyticsFilters(payload, useProductEvents)),
			windowParams(payload, orgId),
		),
})

export const webAnalyticsSummary = defineQuery(webAnalyticsSummaryDef(true))
export const webAnalyticsSummaryRaw = defineQuery(webAnalyticsSummaryDef(false))

/**
 * How far back the live counter's `StartTime` floor reaches.
 *
 * The floor only prunes partitions — recency is decided by `LastActivityAt`
 * inside the query — so it has to sit behind the longest session that could
 * still be active. A day is far past any real browser session and still scans a
 * single org's sessions for one day.
 */
const LIVE_LOOKBACK_SECONDS = 86_400

/**
 * The window ends at *now*, resolved here rather than sent by the client.
 *
 * That is what makes the counter live: the payload carries only filters, so its
 * cache key holds still while every poll re-resolves the window. Freshness is
 * the 15s TTL instead of the key churning on each request — the opposite of the
 * time-range queries, whose key must move with the range being asked about.
 */
const webAnalyticsLiveDef = (useProductEvents: boolean) => ({
	id: "webAnalyticsLive" as const,
	profile: "aggregation" as const,
	cache: 15,
	compile: (payload: WebAnalyticsLiveRequest, orgId: OrgId) => {
		const now = DateTime.nowUnsafe().epochMilliseconds
		return CH.compile(
			CH.webAnalyticsLiveQuery({
				...webAnalyticsFilters(payload, useProductEvents),
				windowSeconds: SESSION_LIVE_WINDOW_SECONDS,
			}),
			{
				orgId,
				startTime: formatWarehouseDateTime(
					Num.subtract(now, Num.multiply(LIVE_LOOKBACK_SECONDS, 1000)),
				),
				endTime: formatWarehouseDateTime(now),
			},
		)
	},
})

export const webAnalyticsLive = defineQuery(webAnalyticsLiveDef(true))
export const webAnalyticsLiveRaw = defineQuery(webAnalyticsLiveDef(false))

const webAnalyticsTimeseriesDef = (useProductEvents: boolean) => ({
	id: "webAnalyticsTimeseries" as const,
	profile: "aggregation" as const,
	cache: timeRangeCache,
	compile: (payload: WebAnalyticsTimeseriesRequest, orgId: OrgId) =>
		CH.compile(
			CH.webAnalyticsTimeseriesQuery({
				...webAnalyticsFilters(payload, useProductEvents),
				bucketSeconds: payload.bucketSeconds,
			}),
			windowParams(payload, orgId),
		),
})

export const webAnalyticsTimeseries = defineQuery(webAnalyticsTimeseriesDef(true))
export const webAnalyticsTimeseriesRaw = defineQuery(webAnalyticsTimeseriesDef(false))

const webAnalyticsPageviewsDef = (useProductEvents: boolean) => ({
	id: "webAnalyticsPageviews" as const,
	profile: "aggregation" as const,
	cache: timeRangeCache,
	compile: (payload: WebAnalyticsPageviewsRequest, orgId: OrgId) =>
		CH.compile(
			CH.webAnalyticsPageviewsTimeseriesQuery({
				...webAnalyticsFilters(payload, useProductEvents),
				bucketSeconds: payload.bucketSeconds,
			}),
			windowParams(payload, orgId),
		),
})

export const webAnalyticsPageviews = defineQuery(webAnalyticsPageviewsDef(true))
export const webAnalyticsPageviewsRaw = defineQuery(webAnalyticsPageviewsDef(false))

const webAnalyticsPagesDef = (useProductEvents: boolean) => ({
	id: "webAnalyticsPages" as const,
	profile: "aggregation" as const,
	cache: timeRangeCache,
	compile: (payload: WebAnalyticsPagesRequest, orgId: OrgId) =>
		CH.compile(
			CH.webAnalyticsPagesQuery({
				...webAnalyticsFilters(payload, useProductEvents),
				limit: payload.limit,
			}),
			windowParams(payload, orgId),
		),
})

export const webAnalyticsPages = defineQuery(webAnalyticsPagesDef(true))
export const webAnalyticsPagesRaw = defineQuery(webAnalyticsPagesDef(false))

const webAnalyticsEventsDef = (useProductEvents: boolean) => ({
	id: "webAnalyticsEvents" as const,
	profile: "aggregation" as const,
	cache: timeRangeCache,
	compile: (payload: WebAnalyticsEventsRequest, orgId: OrgId) =>
		CH.compile(
			CH.webAnalyticsEventsQuery({
				...webAnalyticsFilters(payload, useProductEvents),
				limit: payload.limit,
			}),
			windowParams(payload, orgId),
		),
})

export const webAnalyticsEvents = defineQuery(webAnalyticsEventsDef(true))
export const webAnalyticsEventsRaw = defineQuery(webAnalyticsEventsDef(false))

const webAnalyticsBreakdownsDef = (useProductEvents: boolean) => ({
	id: "webAnalyticsBreakdowns" as const,
	profile: "aggregation" as const,
	// Bound memory across the per-facet fan-out.
	settings: { maxThreads: 4 },
	cache: timeRangeCache,
	compile: (payload: WebAnalyticsBreakdownsRequest, orgId: OrgId) =>
		CH.compile(
			CH.webAnalyticsBreakdownsQuery({
				...webAnalyticsFilters(payload, useProductEvents),
				limitPerDimension: payload.limitPerDimension,
			}),
			windowParams(payload, orgId),
		),
})

export const webAnalyticsBreakdowns = defineQuery(webAnalyticsBreakdownsDef(true))
export const webAnalyticsBreakdownsRaw = defineQuery(webAnalyticsBreakdownsDef(false))

const webAnalyticsAiReferralsDef = (useProductEvents: boolean) => ({
	id: "webAnalyticsAiReferrals" as const,
	profile: "aggregation" as const,
	cache: timeRangeCache,
	compile: (payload: WebAnalyticsAiReferralsRequest, orgId: OrgId) =>
		CH.compile(
			CH.webAnalyticsAiReferralsQuery({
				...webAnalyticsFilters(payload, useProductEvents),
				bucketSeconds: payload.bucketSeconds,
			}),
			windowParams(payload, orgId),
		),
})

export const webAnalyticsAiReferrals = defineQuery(webAnalyticsAiReferralsDef(true))
export const webAnalyticsAiReferralsRaw = defineQuery(webAnalyticsAiReferralsDef(false))

// The three crawler reads share one request; each is a small scan of `ai_crawler_requests`.
const aiCrawlerWindow = (payload: WebAnalyticsAiCrawlersRequest, orgId: OrgId) => windowParams(payload, orgId)

export const webAnalyticsAiCrawlers = defineQuery({
	id: "webAnalyticsAiCrawlers",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: WebAnalyticsAiCrawlersRequest, orgId: OrgId) =>
		CH.compile(CH.webAnalyticsAiCrawlersQuery(payload), aiCrawlerWindow(payload, orgId)),
})

export const webAnalyticsAiCrawlerFormats = defineQuery({
	id: "webAnalyticsAiCrawlerFormats",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: WebAnalyticsAiCrawlersRequest, orgId: OrgId) =>
		CH.compile(CH.webAnalyticsAiCrawlerFormatsQuery(payload), aiCrawlerWindow(payload, orgId)),
})

export const webAnalyticsAiCrawledPages = defineQuery({
	id: "webAnalyticsAiCrawledPages",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: WebAnalyticsAiCrawlersRequest, orgId: OrgId) =>
		CH.compile(
			CH.webAnalyticsAiCrawledPagesQuery({
				host: payload.host,
				pagePath: payload.pagePath,
				limit: payload.pagesLimit,
			}),
			aiCrawlerWindow(payload, orgId),
		),
})

// Security Center telemetry. The four exposure reads share one request; each is a small scan of
// `scanner_requests`.
const securityWindow = (payload: SecurityExposureRequest | SecurityRuntimesRequest, orgId: OrgId) =>
	windowParams(payload, orgId)

export const scannerSignatures = defineQuery({
	id: "scannerSignatures",
	profile: "aggregation",
	// v2: rows carry `inPath`.
	cache: makeTimeRangeCachePolicy({ version: 2 }),
	compile: (payload: SecurityExposureRequest, orgId: OrgId) =>
		CH.compile(CH.scannerSignaturesQuery(), securityWindow(payload, orgId)),
})

export const scannerExposed = defineQuery({
	id: "scannerExposed",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: SecurityExposureRequest, orgId: OrgId) =>
		CH.compile(CH.scannerExposedQuery(), securityWindow(payload, orgId)),
})

export const scannerSources = defineQuery({
	id: "scannerSources",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: SecurityExposureRequest, orgId: OrgId) =>
		CH.compile(CH.scannerSourcesQuery(), securityWindow(payload, orgId)),
})

/**
 * The requested bucket, widened so the window never needs more buckets than the query returns. Buckets
 * sit on the epoch grid, so a window can straddle one more than its length divided by the bucket.
 */
export const scannerTimelineBucketSeconds = (payload: SecurityExposureRequest): number => {
	const requested = payload.bucketSeconds ?? 3600
	const windowMs = Num.subtract(
		parseWarehouseDateTime(payload.endTime),
		parseWarehouseDateTime(payload.startTime),
	)
	return Num.ReducerMax.combine(
		requested,
		Math.ceil(
			Num.divideUnsafe(
				Num.divideUnsafe(windowMs, 1000),
				Num.decrement(CH.SCANNER_TIMELINE_MAX_BUCKETS),
			),
		),
	)
}

export const scannerTimeline = defineQuery({
	id: "scannerTimeline",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: SecurityExposureRequest, orgId: OrgId) =>
		CH.compile(
			CH.scannerTimelineQuery({ bucketSeconds: scannerTimelineBucketSeconds(payload) }),
			securityWindow(payload, orgId),
		),
})

export const runtimeVersions = defineQuery({
	id: "runtimeVersions",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: SecurityRuntimesRequest, orgId: OrgId) =>
		CH.compile(CH.runtimeVersionsQuery(), securityWindow(payload, orgId)),
})

export const podFacets = defineQuery({
	id: "podFacets",
	profile: "discovery",
	// Bound Map-column decompression memory across the UNION fan-out.
	settings: { maxThreads: 4 },
	cache: 60,
	compile: (payload: PodFacetsRequest, orgId: OrgId) =>
		CH.compileUnion(CH.podFacetsQuery(payload), windowParams(payload, orgId)),
})

export const nodeFacets = defineQuery({
	id: "nodeFacets",
	// 2: node facet counts are distinct (cluster, node) tuples.
	revision: 2,
	profile: "discovery",
	// Bound Map-column decompression memory across the UNION fan-out.
	settings: { maxThreads: 4 },
	cache: 60,
	compile: (payload: NodeFacetsRequest, orgId: OrgId) =>
		CH.compileUnion(CH.nodeFacetsQuery(payload), windowParams(payload, orgId)),
})

export const workloadFacets = defineQuery({
	id: "workloadFacets",
	profile: "discovery",
	// Bound Map-column decompression memory across the UNION fan-out.
	settings: { maxThreads: 4 },
	cache: 60,
	compile: (payload: WorkloadFacetsRequest, orgId: OrgId) =>
		CH.compileUnion(CH.workloadFacetsQuery(payload), windowParams(payload, orgId)),
})

// Keep page and denominator filters identical.
const listPodsFilters = (payload: ListPodsRequest) => ({
	search: payload.search,
	podNames: payload.podNames,
	namespaces: payload.namespaces,
	nodeNames: payload.nodeNames,
	clusters: payload.clusters,
	deployments: payload.deployments,
	statefulsets: payload.statefulsets,
	daemonsets: payload.daemonsets,
	jobs: payload.jobs,
	environments: payload.environments,
	computeTypes: payload.computeTypes,
	excludedPodNames: payload.excludedPodNames,
	excludedNamespaces: payload.excludedNamespaces,
	excludedNodeNames: payload.excludedNodeNames,
	excludedClusters: payload.excludedClusters,
	excludedDeployments: payload.excludedDeployments,
	excludedStatefulsets: payload.excludedStatefulsets,
	excludedDaemonsets: payload.excludedDaemonsets,
	excludedJobs: payload.excludedJobs,
	excludedEnvironments: payload.excludedEnvironments,
	excludedComputeTypes: payload.excludedComputeTypes,
	workloadKind: payload.workloadKind,
	workloadName: payload.workloadName,
	// Lifecycle rides with the filters, not the scope: the denominator has to
	// count the same slice of the fleet the page is showing.
	lifecycle: payload.lifecycle,
})

const listPodsTiers = infraTiered("listPods", "list", (payload: ListPodsRequest, tier, params) =>
	CH.compile(
		CH.listPodsQuery({
			...listPodsFilters(payload),
			scope: payload.scope,
			sortBy: payload.sortBy,
			sortDir: payload.sortDir,
			limit: payload.limit,
			offset: payload.offset,
			tier,
		}),
		params,
	),
)
export const listPods = listPodsTiers.hourly
export const listPodsRaw = listPodsTiers.raw

const listPodsCountTiers = infraTiered(
	"listPodsCount",
	"aggregation",
	(payload: ListPodsRequest, tier, params) =>
		CH.compile(CH.listPodsSummaryQuery({ ...listPodsFilters(payload), tier }), params),
)
export const listPodsCount = listPodsCountTiers.hourly
export const listPodsCountRaw = listPodsCountTiers.raw

// Containers (Docker) — keep page and denominator filters identical.
const listContainersFilters = (payload: ListContainersRequest | ContainerFacetsRequest) => ({
	search: payload.search,
	containerNames: payload.containerNames,
	hostNames: payload.hostNames,
	images: payload.images,
	composeProjects: payload.composeProjects,
	composeServices: payload.composeServices,
	environments: payload.environments,
	excludedContainerNames: payload.excludedContainerNames,
	excludedHostNames: payload.excludedHostNames,
	excludedImages: payload.excludedImages,
	excludedComposeProjects: payload.excludedComposeProjects,
	excludedComposeServices: payload.excludedComposeServices,
	excludedEnvironments: payload.excludedEnvironments,
})

export const listContainers = defineQuery({
	id: "listContainers",
	profile: "list",
	cache: timeRangeCache,
	compile: (payload: ListContainersRequest, orgId: OrgId) =>
		CH.compile(
			CH.listContainersQuery({
				...listContainersFilters(payload),
				scope: payload.scope,
				sortBy: payload.sortBy,
				sortDir: payload.sortDir,
				limit: payload.limit,
				offset: payload.offset,
			}),
			windowParams(payload, orgId),
		),
})

export const listContainersCount = defineQuery({
	id: "listContainersCount",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ListContainersRequest, orgId: OrgId) =>
		CH.compile(
			CH.listContainersSummaryQuery(listContainersFilters(payload)),
			windowParams(payload, orgId),
		),
})

export const containersSummary = defineQuery({
	id: "containersSummary",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ContainersSummaryRequest, orgId: OrgId) =>
		CH.compile(CH.listContainersSummaryQuery(payload), windowParams(payload, orgId)),
})

export const containerDetailSummary = defineQuery({
	id: "containerDetailSummary",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ContainerDetailSummaryRequest, orgId: OrgId) =>
		CH.compile(CH.containerDetailSummaryQuery(payload), windowParams(payload, orgId)),
})

export const containerCountersSummary = defineQuery({
	id: "containerCountersSummary",
	profile: "aggregation",
	cache: timeRangeCache,
	compile: (payload: ContainerDetailSummaryRequest, orgId: OrgId) =>
		CH.compile(CH.containerCountersSummaryQuery(payload), windowParams(payload, orgId)),
})

export const containerFacets = defineQuery({
	id: "containerFacets",
	profile: "discovery",
	// Bound Map-column decompression memory across the UNION fan-out.
	settings: { maxThreads: 4 },
	cache: 60,
	compile: (payload: ContainerFacetsRequest, orgId: OrgId) =>
		CH.compileUnion(
			CH.containerFacetsQuery(listContainersFilters(payload)),
			windowParams(payload, orgId),
		),
})

// Probes resolve a time bound so hierarchy reads avoid ~30 daily partitions.
// An outer cache owns the full sequence, so these definitions remain uncached.
export const spanHierarchyProbeRecent = defineQuery({
	id: "spanHierarchyProbeRecent",
	profile: "discovery",
	cache: undefined,
	// With `endTime`, the probe sees only the index rows between the two bounds.
	compile: (
		payload: {
			readonly traceId: string
			readonly startTime: string
			readonly endTime?: string | undefined
		},
		orgId: OrgId,
	) =>
		payload.endTime === undefined
			? CH.compile(CH.recentTraceTimeProbeQuery({ traceId: payload.traceId }), {
					orgId,
					startTime: payload.startTime,
				})
			: CH.compile(CH.recentTraceTimeProbeQuery({ traceId: payload.traceId, endBounded: true }), {
					orgId,
					startTime: payload.startTime,
					endTime: payload.endTime,
				}),
})

export const spanHierarchyProbe = defineQuery({
	id: "spanHierarchyProbe",
	profile: "discovery",
	cache: undefined,
	compile: (payload: { readonly traceId: string }, orgId: OrgId) =>
		CH.compile(CH.traceTimeProbeQuery({ traceId: payload.traceId }), {
			orgId,
		}),
})

export const spanHierarchy = defineQuery({
	id: "spanHierarchy",
	profile: "list",
	cache: undefined,
	compile: (
		payload: {
			readonly traceId: string
			readonly spanId?: string | undefined
			readonly startTime?: string | undefined
			readonly endTime?: string | undefined
		},
		orgId: OrgId,
	) => {
		const narrowByTime = payload.startTime != null && payload.endTime != null
		return CH.compile(
			CH.spanHierarchyQuery({
				traceId: payload.traceId,
				spanId: payload.spanId,
				narrowByTime,
			}),
			narrowByTime ? { orgId, startTime: payload.startTime, endTime: payload.endTime } : { orgId },
		)
	},
})

/** The stored span count of a trace whose hierarchy read hit the cap, over the same window. */
export const spanHierarchyCount = defineQuery({
	id: "spanHierarchyCount",
	profile: "list",
	cache: undefined,
	compile: (
		payload: {
			readonly traceId: string
			readonly startTime?: string | undefined
			readonly endTime?: string | undefined
		},
		orgId: OrgId,
	) => {
		const narrowByTime = payload.startTime != null && payload.endTime != null
		return CH.compile(
			CH.traceSpanCountQuery({ traceId: payload.traceId, narrowByTime }),
			narrowByTime ? { orgId, startTime: payload.startTime, endTime: payload.endTime } : { orgId },
		)
	},
})

// Rollup/raw pairs share ids and an outer cache; handlers fall back per org when migration 0008 is absent.

const serviceOperationsSummaryOptions = (payload: ServiceOperationsRequest) => ({
	serviceName: payload.serviceName,
	environments: payload.environments,
	limit: payload.limit,
})

export const serviceOperationsSummary = defineQuery({
	id: "serviceOperations",
	profile: "aggregation",
	cache: undefined,
	compile: (payload: ServiceOperationsRequest, orgId: OrgId) =>
		CH.compile(
			CH.serviceOperationsSummaryQuery(serviceOperationsSummaryOptions(payload)),
			windowParams(payload, orgId),
			{ rowSchema: CH.serviceOperationsSummaryRowSchema },
		),
})

/**
 * Raw fallback measured p50 12.8s with frequent 30s failures. Fail at 10s so
 * clusters missing migration 0008 receive a fast, actionable error.
 */
const SERVICE_OPERATIONS_RAW_SETTINGS = { maxExecutionTime: 10 }

export const serviceOperationsSummaryRaw = defineQuery({
	id: "serviceOperations",
	profile: "aggregation",
	settings: SERVICE_OPERATIONS_RAW_SETTINGS,
	cache: undefined,
	compile: (payload: ServiceOperationsRequest, orgId: OrgId) =>
		CH.compile(
			CH.serviceOperationsSummaryRawQuery(serviceOperationsSummaryOptions(payload)),
			windowParams(payload, orgId),
			{ rowSchema: CH.serviceOperationsSummaryRowSchema },
		),
})

/**
 * The API tab. Same splice, same rollup tables, same cost — the only difference
 * is the HTTP-endpoint predicate, so the raw fallback and its 10s ceiling apply
 * identically. Its own id keeps the cache entries separate from the unfiltered
 * Operations tab reading the same window.
 */
export const serviceEndpointsSummary = defineQuery({
	id: "serviceEndpoints",
	profile: "aggregation",
	cache: undefined,
	compile: (payload: ServiceOperationsRequest, orgId: OrgId) =>
		CH.compile(
			CH.serviceEndpointsSummaryQuery(serviceOperationsSummaryOptions(payload)),
			windowParams(payload, orgId),
			{ rowSchema: CH.serviceEndpointsSummaryRowSchema },
		),
})

export const serviceEndpointsSummaryRaw = defineQuery({
	id: "serviceEndpoints",
	profile: "aggregation",
	settings: SERVICE_OPERATIONS_RAW_SETTINGS,
	cache: undefined,
	compile: (payload: ServiceOperationsRequest, orgId: OrgId) =>
		CH.compile(
			CH.serviceEndpointsSummaryRawQuery(serviceOperationsSummaryOptions(payload)),
			windowParams(payload, orgId),
			{ rowSchema: CH.serviceEndpointsSummaryRowSchema },
		),
})

// Derived after the summary; callers align buckets to the minute-grain rollup.
type ServiceOperationsTimeseriesInput = ServiceOperationsRequest & {
	readonly spanNames: ReadonlyArray<string>
	readonly bucketSeconds: number
}

const serviceOperationsTimeseriesOptions = (payload: ServiceOperationsTimeseriesInput) => ({
	serviceName: payload.serviceName,
	environments: payload.environments,
	spanNames: payload.spanNames,
	bucketSeconds: payload.bucketSeconds,
})

export const serviceOperationsTimeseries = defineQuery({
	id: "serviceOperationsTimeseries",
	profile: "aggregation",
	cache: undefined,
	compile: (payload: ServiceOperationsTimeseriesInput, orgId: OrgId) =>
		CH.compile(CH.serviceOperationsTimeseriesQuery(serviceOperationsTimeseriesOptions(payload)), {
			...windowParams(payload, orgId),
			bucketSeconds: payload.bucketSeconds,
		}),
})

export const serviceOperationsTimeseriesRaw = defineQuery({
	id: "serviceOperationsTimeseries",
	profile: "aggregation",
	settings: SERVICE_OPERATIONS_RAW_SETTINGS,
	cache: undefined,
	compile: (payload: ServiceOperationsTimeseriesInput, orgId: OrgId) =>
		CH.compile(CH.serviceOperationsTimeseriesRawQuery(serviceOperationsTimeseriesOptions(payload)), {
			...windowParams(payload, orgId),
			bucketSeconds: payload.bucketSeconds,
		}),
})

// Service API tab. Totals and timeseries share the operations splice and its raw
// fallback; the endpoint detail reads only service_endpoint_details_hourly.

interface ServiceApiWindowInput {
	readonly serviceName: string
	readonly startTime: string
	readonly endTime: string
	readonly environments?: ReadonlyArray<string> | undefined
}

type ServiceApiTimeseriesInput = ServiceApiWindowInput & {
	readonly bucketSeconds: number
	readonly spanNames?: ReadonlyArray<string> | undefined
}

const serviceApiScope = (payload: ServiceApiWindowInput, tiers: CH.ServiceApiTiers) => ({
	serviceName: payload.serviceName,
	environments: payload.environments,
	tiers,
})

const serviceApiTotalsFor = (tiers: CH.ServiceApiTiers) =>
	defineQuery({
		id: "serviceApiTotals",
		profile: "aggregation",
		settings: tiers === "raw" ? SERVICE_OPERATIONS_RAW_SETTINGS : undefined,
		cache: undefined,
		compile: (payload: ServiceApiWindowInput, orgId: OrgId) =>
			CH.compile(
				CH.serviceApiTotalsQuery(serviceApiScope(payload, tiers)),
				windowParams(payload, orgId),
				{
					rowSchema: CH.serviceApiTotalsRowSchema,
				},
			),
	})

export const serviceApiTotals = serviceApiTotalsFor("spliced")
export const serviceApiTotalsRaw = serviceApiTotalsFor("raw")

const serviceApiTimeseriesFor = (tiers: CH.ServiceApiTiers) =>
	defineQuery({
		id: "serviceApiTimeseries",
		profile: "aggregation",
		settings: tiers === "raw" ? SERVICE_OPERATIONS_RAW_SETTINGS : undefined,
		cache: undefined,
		compile: (payload: ServiceApiTimeseriesInput, orgId: OrgId) =>
			CH.compile(
				CH.serviceApiTimeseriesQuery({
					...serviceApiScope(payload, tiers),
					bucketSeconds: payload.bucketSeconds,
					spanNames: payload.spanNames,
				}),
				{ ...windowParams(payload, orgId), bucketSeconds: payload.bucketSeconds },
				{ rowSchema: CH.serviceApiTimeseriesRowSchema },
			),
	})

export const serviceApiTimeseries = serviceApiTimeseriesFor("spliced")
export const serviceApiTimeseriesRaw = serviceApiTimeseriesFor("raw")

export const serviceEndpointStatusBreakdown = defineQuery({
	id: "serviceEndpointStatusBreakdown",
	profile: "aggregation",
	cache: undefined,
	compile: (payload: ServiceApiWindowInput & { readonly spanName?: string | undefined }, orgId: OrgId) =>
		CH.compile(
			CH.serviceEndpointStatusBreakdownQuery({
				serviceName: payload.serviceName,
				environments: payload.environments,
				spanName: payload.spanName,
			}),
			windowParams(payload, orgId),
			{ rowSchema: CH.serviceEndpointStatusBreakdownRowSchema },
		),
})

type ServiceEndpointDetailInput = ServiceApiWindowInput & { readonly spanName: string }

const endpointDetailOpts = (payload: ServiceEndpointDetailInput) => ({
	serviceName: payload.serviceName,
	environments: payload.environments,
	spanName: payload.spanName,
})

export const serviceEndpointDistribution = defineQuery({
	id: "serviceEndpointDistribution",
	profile: "aggregation",
	cache: undefined,
	compile: (payload: ServiceEndpointDetailInput, orgId: OrgId) =>
		CH.compile(
			CH.serviceEndpointDistributionQuery(endpointDetailOpts(payload)),
			windowParams(payload, orgId),
			{ rowSchema: CH.serviceEndpointDistributionRowSchema },
		),
})

export const serviceEndpointSlowest = defineQuery({
	id: "serviceEndpointSlowest",
	profile: "aggregation",
	cache: undefined,
	compile: (payload: ServiceEndpointDetailInput, orgId: OrgId) =>
		CH.compile(
			CH.serviceEndpointSlowestQuery(endpointDetailOpts(payload)),
			windowParams(payload, orgId),
			{ rowSchema: CH.serviceEndpointSlowestRowSchema },
		),
})
export * from "./search-console"
export * from "./cost"
export * from "./day-window"
