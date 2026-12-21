// BOUNDARY: This module owns unparsed external values and narrows them before domain use.
import {
	CommitSha,
	CurrentTenant,
	DeploymentTrafficResponse,
	QueryEngineValidationError,
	ReleasesListResponse,
	ServiceApiOverviewResponse,
	ServiceApdexResponse,
	ServiceCloudflareStatsResponse,
	ServiceDbQuerySummaryResponse,
	ServiceDependenciesBundleResponse,
	ServiceDeploysResponse,
	ServiceDetailOverviewResponse,
	ServiceEndpointDetailResponse,
	ServiceEndpointStatusBreakdownResponse,
	ServiceEndpointsResponse,
	ServiceEndpointsTimeseriesResponse,
	ServiceHealthBaselineResponse,
	ServiceHealthSnapshotResponse,
	ServiceMapBundleResponse,
	ServiceOperationsResponse,
	ServiceOverviewResponse,
	ServiceProcessRuntimesResponse,
	ServiceRuntimesResponse,
	ServiceUsageResponse,
	ServiceWorkloadsResponse,
	UptimeChecksResponse,
	UptimePhaseTimingsResponse,
	type DeploymentTrafficRequest,
	type ReleaseRow,
	type ReleasesListRequest,
	type ServiceApiOverviewRequest,
	type ServiceDbQuerySummaryRequest,
	type ServiceDependenciesBundleRequest,
	type ServiceDeploysRequest,
	type ServiceDetailOverviewRequest,
	type ServiceEndpointDetailRequest,
	type ServiceEndpointStatusBreakdownRequest,
	type ServiceEndpointsRequest,
	type ServiceEndpointsTimeseriesRequest,
	type ServiceHealthSnapshotRequest,
	type ServiceMapBundleRequest,
	type ServiceProcessRuntimesRequest,
	type ServiceRuntimesRequest,
	type ServiceWorkloadsRequest,
	type TenantContext,
	type UptimeChecksRequest,
	type UptimePhaseTimingsRequest,
} from "@maple/domain/http"
import { Number as Num, type Context, DateTime, Duration, Effect, Option, Schema, Array as Arr } from "effect"
import {
	isMissingServiceEndpointDetails,
	isMissingServiceIdentityColumns,
	isMissingServiceMapDbEdgesMinutely,
} from "@maple/backend-core/warehouse/missing-table"
import type { QueryEngineDirectError } from "@maple/query-engine/runtime"
import { alignServiceApiBucketSeconds, CH, parseWarehouseDateTime } from "@maple/query-engine"
import { Queries } from "@maple/backend-core/queries/registry"
import { isMapleService } from "@maple/domain/uptime"
import {
	type makeDashboardReads,
	makeRollupFallback,
	mapExecError,
	withinBudget,
	withServiceApiFallback,
} from "@maple/backend-core/queries/dashboard-reads"
import type { QueryRunnerDeps } from "@maple/backend-core/queries/query-runner"
import type { ServiceMapCloudflareReads } from "@maple/backend-core/queries/service-map-cloudflare-reads"
import { decodeServiceName, decodeTraceId } from "../warehouse-ids"
import { makeServeRows, serveData } from "./serve-rows"

const withServiceIdentityFallback = makeRollupFallback(
	isMissingServiceIdentityColumns,
	"service_platforms_hourly predates its service-identity columns on this cluster; the map shows platforms without identities. Apply ClickHouse schema to restore them.",
)

const withDbEdgesMinutelyFallback = makeRollupFallback(
	isMissingServiceMapDbEdgesMinutely,
	"service_map_db_edges_minutely is absent on this cluster; reading raw traces for the partial hours. Apply ClickHouse schema to restore the fast path.",
)

/**
 * The map's database edges are a decoration on the service graph, so they get a budget
 * under the request's own 30s: past it the map renders without them instead of 504ing.
 */
const DB_EDGES_BUDGET = Duration.seconds(12)

/** Endpoint detail has no raw fallback: without migration 0048 the panel is empty. */
const orEmptyWithoutEndpointDetails = <A, E, R>(effect: Effect.Effect<A, E, R>, empty: A) =>
	effect.pipe(
		Effect.catchIf(isMissingServiceEndpointDetails, () =>
			Effect.as(Effect.annotateCurrentSpan("query.rollup.missing", true), empty),
		),
	)

const emptyServiceApiTotals: CH.ServiceApiTotalsOutput = {
	spanCount: 0,
	estimatedSpanCount: 0,
	httpClassifiedSpanCount: 0,
	httpStatusCount: 0,
	http4xxCount: 0,
	http5xxCount: 0,
	requestBodyBytes: 0,
	requestBodyCount: 0,
	p50DurationMs: 0,
	p95DurationMs: 0,
	p99DurationMs: 0,
}

const toServiceApiBucket = (row: CH.ServiceApiTimeseriesOutput) => ({
	bucket: DateTime.formatIso(row.bucket),
	spanName: row.spanName,
	estimatedSpanCount: row.estimatedSpanCount,
	httpStatusCount: row.httpStatusCount,
	http4xxCount: row.http4xxCount,
	httpClassifiedSpanCount: row.httpClassifiedSpanCount,
	http5xxCount: row.http5xxCount,
	requestBodyBytes: row.requestBodyBytes,
	p50DurationMs: row.p50DurationMs,
	p95DurationMs: row.p95DurationMs,
	p99DurationMs: row.p99DurationMs,
})

const decodeCommitSha = Schema.decodeUnknownSync(CommitSha)

const toServicePlatformRow = (row: CH.ServicePlatformsOutput) => {
	const k8sCluster = row.k8sCluster
	const k8sPodName = row.k8sPodName
	const k8sDeploymentName = row.k8sDeploymentName
	const cloudPlatform = row.cloudPlatform
	const cloudProvider = row.cloudProvider
	const faasName = row.faasName
	const mapleSdkType = row.mapleSdkType
	const processRuntimeName = row.processRuntimeName
	// cluster.name alone does not prove the service runs in Kubernetes.
	const isKubernetes = k8sPodName !== "" || k8sDeploymentName !== ""
	// Host infrastructure takes precedence over SDK self-report. Google Cloud's
	// detector sets `faas.name` on Cloud Run and Cloud Functions, so it is checked
	// before the Lambda rule.
	const platform: "kubernetes" | "cloudflare" | "gcp" | "vercel" | "lambda" | "web" | "unknown" =
		cloudPlatform === "cloudflare.workers" || cloudProvider === "cloudflare"
			? "cloudflare"
			: cloudProvider === "gcp"
				? "gcp"
				: cloudProvider === "vercel"
					? "vercel"
					: faasName !== "" || cloudPlatform === "aws_lambda"
						? "lambda"
						: isKubernetes
							? "kubernetes"
							: mapleSdkType === "client"
								? "web"
								: "unknown"
	const platformRow = {
		serviceName: decodeServiceName(row.serviceName),
		platform,
		k8sCluster,
		cloudPlatform,
		cloudProvider,
		faasName,
		mapleSdkType,
		processRuntimeName,
	}
	const identity = CH.servicePlatformIdentity(row)
	return identity === undefined ? platformRow : { ...platformRow, identity }
}

const toReleaseRow = (row: CH.ReleasesListOutput): ReleaseRow => {
	const spanCount = row.spanCount
	const satisfied = row.apdexSatisfiedCount
	const tolerating = row.apdexToleratingCount
	return {
		serviceName: decodeServiceName(row.serviceName),
		environment: row.environment,
		commitSha: decodeCommitSha(row.commitSha),
		firstSeen: DateTime.formatIso(row.firstSeen),
		spanCount,
		errorCount: row.errorCount,
		p50LatencyMs: row.p50LatencyMs,
		p95LatencyMs: row.p95LatencyMs,
		p99LatencyMs: row.p99LatencyMs,
		apdexScore:
			spanCount > 0
				? Num.divideUnsafe(
						Num.round(
							Num.multiply(
								Num.divideUnsafe(
									Num.sum(satisfied, Num.multiply(tolerating, 0.5)),
									spanCount,
								),
								10_000,
							),
							0,
						),
						10_000,
					)
				: 0,
	}
}

const toDeployVerificationRow = (row: CH.ReleaseVerificationOutput) => ({
	serviceName: decodeServiceName(row.serviceName),
	environment: row.environment,
	commitSha: decodeCommitSha(row.commitSha),
	firstSeen: DateTime.formatIso(row.firstSeen),
	afterSpans: row.afterSpans,
	afterErrors: row.afterErrors,
	afterP95Ms: row.afterP95Ms,
	beforeSpans: row.beforeSpans,
	beforeErrors: row.beforeErrors,
	beforeP95Ms: row.beforeP95Ms,
})

const toServiceWorkloadRow = (row: CH.ServiceWorkloadsOutput) => ({
	serviceName: decodeServiceName(row.serviceName),
	workloadKind: row.workloadKind,
	workloadName: row.workloadName,
	namespace: row.namespace,
	clusterName: row.clusterName,
	podCount: row.podCount,
	avgCpuLimitUtilization: row.avgCpuLimitUtilization == null ? null : row.avgCpuLimitUtilization,
	avgMemoryLimitUtilization: row.avgMemoryLimitUtilization == null ? null : row.avgMemoryLimitUtilization,
})

const toServiceRuntimeRows = (
	rows: ReadonlyArray<CH.ServiceRuntimesOutput>,
	requested: ReadonlyArray<string>,
) =>
	Arr.map(CH.serviceRuntimeResources(rows, requested), (row) => ({
		...row,
		serviceName: decodeServiceName(row.serviceName),
	}))

const dbEdgesWithinBudget = <A, P, E extends QueryEngineDirectError, R>(
	rollup: (tenant: TenantContext, payload: P) => Effect.Effect<ReadonlyArray<A>, E, R>,
	raw: (tenant: TenantContext, payload: P) => Effect.Effect<ReadonlyArray<A>, E, R>,
	tenant: TenantContext,
	payload: P,
) =>
	withinBudget(withDbEdgesMinutelyFallback(rollup, raw, tenant, payload), DB_EDGES_BUDGET, [], {
		orgId: tenant.orgId,
		layer: "serviceDbEdges",
	})

export const makeServicesHandlers = ({
	queryEngine,
	warehouse,
	reads,
	cloudflareMap,
}: {
	readonly queryEngine: QueryRunnerDeps["queryEngine"]
	readonly warehouse: QueryRunnerDeps["warehouse"]
	readonly reads: ReturnType<typeof makeDashboardReads>
	readonly cloudflareMap: Context.Service.Shape<typeof ServiceMapCloudflareReads>
}) => {
	const { runQuery, runQueryFirst } = reads
	const serve = makeServeRows(runQuery, runQueryFirst)

	return {
		serviceOverview: serve.rows(Queries.serviceOverview, ServiceOverviewResponse),
		serviceHealthSnapshot: ({ payload }: { readonly payload: ServiceHealthSnapshotRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* reads.serviceHealthSnapshot(tenant, payload)
				return new ServiceHealthSnapshotResponse({
					data: Arr.map(rows, (row) => ({
						serviceName: decodeServiceName(row.serviceName),
						environment: row.environment || "unknown",
						requestCount: row.requestCount,
						errorCount: row.errorCount,
						p95LatencyMs: row.p95LatencyMs,
					})),
				})
			}),
		serviceHealthBaseline: serveData(reads.serviceHealthBaseline, ServiceHealthBaselineResponse),
		serviceApdex: serve.rows(Queries.serviceApdex, ServiceApdexResponse),
		serviceCloudflareStats: serveData(
			cloudflareMap.serviceCloudflareStats,
			ServiceCloudflareStatsResponse,
		),
		serviceDetailOverview: ({ payload }: { readonly payload: ServiceDetailOverviewRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				// One Worker invocation for the whole Overview tab: per-org config
				// resolves once (the first sub-query warms the in-isolate memo) and
				// the three queries run concurrently, replacing three separate
				// browser->Worker round-trips. The primary chart keeps its own
				// execute-path cache; releases is uncached (mirrors the standalone
				// handler); environments is edge-cached on a service-scoped key.
				yield* warehouse.warmRoute(tenant)
				const [timeseries, releaseRows, environmentRows] = yield* Effect.all(
					[
						queryEngine.execute(tenant, payload.timeseries),
						runQuery(Queries.serviceReleases, tenant, payload),
						runQuery(Queries.serviceEnvironments, tenant, {
							serviceName: payload.serviceName,
							startTime: payload.startTime,
							endTime: payload.endTime,
						}),
					],
					{ concurrency: 3 },
				)
				return new ServiceDetailOverviewResponse({
					timeseries,
					releases: Arr.map(releaseRows, (row) => ({
						bucket: DateTime.formatIso(row.bucket),
						commitSha: decodeCommitSha(row.commitSha),
						count: row.count,
						errorCount: row.errorCount,
					})),
					environments: Arr.filter(
						Arr.map(environmentRows, (row) => row.environment),
						(env) => env !== "",
					),
				})
			}),
		deploymentTraffic: ({ payload }: { readonly payload: DeploymentTrafficRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const length = Num.subtract(
					parseWarehouseDateTime(payload.endTime),
					parseWarehouseDateTime(payload.startTime),
				)
				if (!(length > 0 && length <= Num.multiply(15, 60_000)))
					return yield* new QueryEngineValidationError({
						message: "Deployment traffic needs a positive window of at most 15 minutes.",
						details: [],
					})
				const rows = yield* runQuery(Queries.deploymentTraffic, tenant, payload)
				return new DeploymentTrafficResponse({ rows })
			}),
		serviceDeploys: ({ payload }: { readonly payload: ServiceDeploysRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				// A commit alone would read every service's minutes: bound it to the ones it reached.
				const commitSha = payload.commitSha
				const reached =
					payload.serviceName !== undefined || commitSha === undefined
						? undefined
						: yield* runQuery(Queries.commitServices, tenant, { ...payload, commitSha })
				const serviceNames = Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(reached), (rows) =>
						Arr.map(rows, (row) => row.serviceName),
					),
				)
				const rows =
					serviceNames !== undefined && serviceNames.length === 0
						? []
						: yield* runQuery(Queries.serviceDeploys, tenant, {
								...payload,
								...Option.match(Option.fromUndefinedOr(serviceNames), {
									onNone: () => undefined,
									onSome: (serviceNames) => ({ serviceNames }),
								}),
							})
				return new ServiceDeploysResponse({
					deploys: Arr.map(rows, toDeployVerificationRow),
					verifyWindowSeconds: CH.DEPLOY_VERIFY_WINDOW_SECONDS,
				})
			}),
		releasesList: ({ payload }: { readonly payload: ReleasesListRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* runQuery(Queries.releasesList, tenant, payload)
				return new ReleasesListResponse({
					releases: Arr.map(rows, toReleaseRow),
					truncated: rows.length >= CH.RELEASES_LIST_CAP,
				})
			}),
		uptimePhaseTimings: ({ payload }: { readonly payload: UptimePhaseTimingsRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* runQuery(Queries.uptimePhaseTimings, tenant, payload)
				return new UptimePhaseTimingsResponse({
					points: Arr.map(
						Arr.filter(rows, (row) => row.timedChecks > 0),
						(row) => ({ ...row, bucket: DateTime.formatIso(row.bucket) }),
					),
				})
			}),
		uptimeChecks: ({ payload }: { readonly payload: UptimeChecksRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* runQuery(Queries.uptimeChecks, tenant, payload)
				return new UptimeChecksResponse({
					checks: Arr.map(rows, (row) => ({
						at: DateTime.formatIso(row.at),
						traceId: decodeTraceId(row.traceId),
						durationMs: row.durationMs,
						ok: row.status !== "Error",
						statusCode: row.httpStatus > 0 ? row.httpStatus : null,
						error: row.status === "Error" && row.error !== "" ? row.error : null,
						phases:
							row.timed === 1
								? {
										dnsMs: row.dnsMs,
										connectMs: row.connectMs,
										tlsMs: row.tlsMs,
										ttfbMs: row.ttfbMs,
										transferMs: row.transferMs,
									}
								: null,
					})),
				})
			}),
		serviceDependenciesBundle: ({ payload }: { readonly payload: ServiceDependenciesBundleRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				// Dependencies tab in one Worker invocation: the three service-map
				// edge queries run concurrently and share a single config
				// resolution, replacing three independent round-trips.
				yield* warehouse.warmRoute(tenant)
				const [dependencyRows, dbEdgeRows, externalEdgeRows] = yield* Effect.all(
					[
						runQuery(Queries.serviceDependenciesForService, tenant, payload),
						// One service's edges stay cheap, so no budget: the tab has no way to say they were dropped.
						withDbEdgesMinutelyFallback(
							(t, pl: typeof payload) => runQuery(Queries.serviceDbEdgesForService, t, pl),
							(t, pl: typeof payload) => runQuery(Queries.serviceDbEdgesForServiceRaw, t, pl),
							tenant,
							payload,
						),
						runQuery(Queries.serviceExternalEdges, tenant, payload),
					],
					{ concurrency: 3 },
				)
				return new ServiceDependenciesBundleResponse({
					dependencies: Arr.map(dependencyRows, (row) => ({ ...row })),
					dbEdges: Arr.map(dbEdgeRows, (row) => ({ ...row })),
					externalEdges: Arr.map(externalEdgeRows, (row) => ({ ...row })),
				})
			}),
		serviceMapBundle: ({ payload }: { readonly payload: ServiceMapBundleRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				// Resolve warehouse routing once before the fan-out.
				yield* warehouse.warmRoute(tenant)
				const [dependencyRows, allOverviewRows, dbEdges, platformRows] = yield* Effect.all(
					[
						runQuery(Queries.serviceDependencies, tenant, payload),
						runQuery(Queries.serviceOverview, tenant, payload),
						dbEdgesWithinBudget(
							(t, pl: typeof payload) => runQuery(Queries.serviceDbEdges, t, pl),
							(t, pl: typeof payload) => runQuery(Queries.serviceDbEdgesRaw, t, pl),
							tenant,
							payload,
						),
						withServiceIdentityFallback(
							(t, pl: typeof payload) => runQuery(Queries.servicePlatforms, t, pl),
							(t, pl: typeof payload) =>
								runQuery(Queries.servicePlatformsWithoutIdentity, t, pl),
							tenant,
							payload,
						),
					],
					{ concurrency: 4 },
				)
				// The edges already drop Maple's own callers; overview rows would still draw them as nodes.
				const overviewRows = Arr.filter(allOverviewRows, (row) => !isMapleService(row))

				const services = new Set<string>()
				for (const row of dependencyRows) {
					services.add(row.sourceService)
					services.add(row.targetService)
				}
				for (const row of overviewRows) services.add(row.serviceName)
				services.delete("")

				const serviceNames = Arr.map(Array.from(services).sort(), (name) => decodeServiceName(name))
				const range = { startTime: payload.startTime, endTime: payload.endTime }
				const [workloadRows, runtimeRows] =
					serviceNames.length === 0
						? [[], []]
						: yield* Effect.all(
								[
									runQuery(Queries.serviceWorkloads, tenant, {
										...range,
										services: serviceNames,
									}),
									// The map draws without platform labels rather than fail on them.
									runQuery(Queries.serviceRuntimes, tenant, {
										...range,
										services: serviceNames,
									}).pipe(
										Effect.tapCause((cause) =>
											Effect.logWarning("service map runtimes failed", cause),
										),
										Effect.orElseSucceed(
											(): ReadonlyArray<CH.ServiceRuntimesOutput> => [],
										),
									),
								],
								{ concurrency: 2 },
							)

				return new ServiceMapBundleResponse({
					dependencies: Arr.map(dependencyRows, (row) => ({ ...row })),
					dbEdges: Arr.map(dbEdges.value, (row) => ({ ...row })),
					dbEdgesTimedOut: dbEdges.timedOut,
					overview: Arr.map(overviewRows, (row) => ({ ...row })),
					platforms: Arr.map(platformRows, toServicePlatformRow),
					workloads: Arr.map(workloadRows, toServiceWorkloadRow),
					runtimes: toServiceRuntimeRows(runtimeRows, serviceNames),
				})
			}),
		serviceDbQuerySummary: ({ payload }: { readonly payload: ServiceDbQuerySummaryRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context

				yield* warehouse.warmRoute(tenant)
				const [summary, timeseriesRows, topQueryRows] = yield* Effect.all(
					[
						runQueryFirst(Queries.serviceDbQuerySummary, tenant, payload),
						runQuery(Queries.serviceDbQueryTimeseries, tenant, payload),
						runQuery(Queries.serviceDbTopQueries, tenant, payload),
					],
					{ concurrency: 3 },
				)

				const toNumber = (value: unknown) => Number(value ?? 0)
				return new ServiceDbQuerySummaryResponse({
					summary:
						summary && toNumber(summary.queryCount) > 0
							? {
									queryCount: toNumber(summary.queryCount),
									estimatedQueryCount: toNumber(summary.estimatedQueryCount),
									errorCount: toNumber(summary.errorCount),
									estimatedErrorCount: toNumber(summary.estimatedErrorCount),
									errorRate: toNumber(summary.errorRate),
									avgDurationMs: toNumber(summary.avgDurationMs),
									p50DurationMs: toNumber(summary.p50DurationMs),
									p95DurationMs: toNumber(summary.p95DurationMs),
									activeServiceCount: toNumber(summary.activeServiceCount),
								}
							: null,
					timeseries: Arr.map(timeseriesRows, (row) => ({
						bucket: DateTime.formatIso(row.bucket),
						queryCount: toNumber(row.queryCount),
						estimatedQueryCount: toNumber(row.estimatedQueryCount),
						errorCount: toNumber(row.errorCount),
						errorRate: toNumber(row.errorRate),
						avgDurationMs: toNumber(row.avgDurationMs),
						p50DurationMs: toNumber(row.p50DurationMs),
						p95DurationMs: toNumber(row.p95DurationMs),
					})),
					topQueries: Arr.map(topQueryRows, (row) => ({
						queryKey: row.queryKey,
						queryLabel: row.queryLabel,
						sampleStatement: row.sampleStatement,
						sampleService: row.sampleService,
						serviceCount: toNumber(row.serviceCount),
						queryCount: toNumber(row.queryCount),
						estimatedQueryCount: toNumber(row.estimatedQueryCount),
						errorCount: toNumber(row.errorCount),
						errorRate: toNumber(row.errorRate),
						avgDurationMs: toNumber(row.avgDurationMs),
						p50DurationMs: toNumber(row.p50DurationMs),
						p95DurationMs: toNumber(row.p95DurationMs),
						lastSeen: DateTime.formatIso(row.lastSeen),
					})),
				})
			}),
		serviceWorkloads: ({ payload }: { readonly payload: ServiceWorkloadsRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				if (payload.services.length === 0) {
					return new ServiceWorkloadsResponse({ data: [] })
				}
				const rows = yield* runQuery(Queries.serviceWorkloads, tenant, payload)
				return new ServiceWorkloadsResponse({ data: Arr.map(rows, toServiceWorkloadRow) })
			}),
		serviceRuntimes: ({ payload }: { readonly payload: ServiceRuntimesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				if (payload.services.length === 0) {
					return new ServiceRuntimesResponse({ data: [] })
				}
				const rows = yield* runQuery(Queries.serviceRuntimes, tenant, payload)
				return new ServiceRuntimesResponse({
					data: toServiceRuntimeRows(rows, payload.services),
				})
			}),
		serviceProcessRuntimes: ({ payload }: { readonly payload: ServiceProcessRuntimesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* runQuery(Queries.serviceProcessRuntimes, tenant, payload)
				return new ServiceProcessRuntimesResponse({ data: rows })
			}),
		serviceUsage: serve.rows(Queries.serviceUsage, ServiceUsageResponse),
		serviceOperations: serveData(reads.serviceOperations, ServiceOperationsResponse),
		serviceEndpoints: ({ payload }: { readonly payload: ServiceEndpointsRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* reads.serviceEndpoints(tenant, payload)
				// The split is display-only, so it happens after the cache read
				// rather than being baked into the cached payload.
				const data = Arr.map(rows, (row) => ({
					...row,
					...CH.splitEndpointName(row.spanName),
				}))
				return new ServiceEndpointsResponse({ data })
			}),
		serviceApiOverview: ({ payload }: { readonly payload: ServiceApiOverviewRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const bucketSeconds = alignServiceApiBucketSeconds(payload.bucketSeconds)
				const window = (startTime: string, endTime: string) => ({
					serviceName: payload.serviceName,
					environments: payload.environments,
					startTime,
					endTime,
				})
				const totals = (startTime: string, endTime: string) =>
					mapExecError(
						withServiceApiFallback(
							(t, pl) => runQuery(Queries.serviceApiTotals, t, pl),
							(t, pl) => runQuery(Queries.serviceApiTotalsRaw, t, pl),
							tenant,
							window(startTime, endTime),
						),
						"serviceApiTotals query failed",
					).pipe(Effect.map((rows) => rows[0] ?? emptyServiceApiTotals))
				const { previousStartTime, previousEndTime } = payload
				const overview = Effect.all(
					{
						totals: totals(payload.startTime, payload.endTime),
						previous:
							previousStartTime !== undefined && previousEndTime !== undefined
								? totals(previousStartTime, previousEndTime)
								: Effect.succeed(null),
						buckets: mapExecError(
							withServiceApiFallback(
								(t, pl) => runQuery(Queries.serviceApiTimeseries, t, pl),
								(t, pl) => runQuery(Queries.serviceApiTimeseriesRaw, t, pl),
								tenant,
								{ ...window(payload.startTime, payload.endTime), bucketSeconds },
							),
							"serviceApiTimeseries query failed",
						).pipe(Effect.map((rows) => Arr.map(rows, toServiceApiBucket))),
					},
					{ concurrency: "unbounded" },
				)
				const data = yield* queryEngine.cachedDirect(
					tenant,
					"serviceApiOverview",
					payload,
					overview,
					30,
				)
				return new ServiceApiOverviewResponse(data)
			}),
		serviceEndpointsTimeseries: ({ payload }: { readonly payload: ServiceEndpointsTimeseriesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const input = {
					serviceName: payload.serviceName,
					environments: payload.environments,
					startTime: payload.startTime,
					endTime: payload.endTime,
					bucketSeconds: alignServiceApiBucketSeconds(payload.bucketSeconds),
					spanNames: payload.spanNames,
				}
				const buckets = yield* queryEngine.cachedDirect(
					tenant,
					"serviceEndpointsTimeseries",
					payload,
					mapExecError(
						withServiceApiFallback(
							(t, pl) => runQuery(Queries.serviceApiTimeseries, t, pl),
							(t, pl) => runQuery(Queries.serviceApiTimeseriesRaw, t, pl),
							tenant,
							input,
						),
						"serviceEndpointsTimeseries query failed",
					).pipe(Effect.map((rows) => Arr.map(rows, toServiceApiBucket))),
					30,
				)
				return new ServiceEndpointsTimeseriesResponse({ buckets })
			}),
		serviceEndpointStatusBreakdown: ({
			payload,
		}: {
			readonly payload: ServiceEndpointStatusBreakdownRequest
		}) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* queryEngine.cachedDirect(
					tenant,
					"serviceEndpointStatusBreakdown",
					payload,
					orEmptyWithoutEndpointDetails(
						mapExecError(
							runQuery(Queries.serviceEndpointStatusBreakdown, tenant, payload),
							"serviceEndpointStatusBreakdown query failed",
						).pipe(Effect.map((result) => Arr.map(result, (row) => ({ ...row })))),
						[],
					),
					30,
				)
				return new ServiceEndpointStatusBreakdownResponse({ rows })
			}),
		serviceEndpointDetail: ({ payload }: { readonly payload: ServiceEndpointDetailRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const detail = Effect.all(
					{
						distribution: mapExecError(
							runQuery(Queries.serviceEndpointDistribution, tenant, payload),
							"serviceEndpointDistribution query failed",
						),
						slowest: mapExecError(
							runQuery(Queries.serviceEndpointSlowest, tenant, payload),
							"serviceEndpointSlowest query failed",
						),
					},
					{ concurrency: "unbounded" },
				).pipe(
					Effect.map(({ distribution: [row], slowest }) => ({
						latencyQuantileLevels: [...CH.ENDPOINT_LATENCY_QUANTILE_LEVELS],
						latencyQuantilesMs: [...(row?.latencyQuantilesMs ?? [])],
						body:
							row !== undefined && row.bodyCount > 0
								? {
										p50Bytes: row.bodyP50Bytes,
										p95Bytes: row.bodyP95Bytes,
										maxBytes: row.bodyMaxBytes,
										count: row.bodyCount,
									}
								: null,
						userAgents: Arr.map(row?.userAgents ?? [], (value, index) => ({
							value,
							count: row?.userAgentCounts[index] ?? null,
						})),
						slowest: Arr.map(slowest, (request) => ({
							traceId: request.traceId,
							timestamp: DateTime.formatIso(request.timestamp),
							durationMs: request.durationMs,
							httpStatusCode: request.httpStatusCode,
							// The rollup writes -1 for a request without a body size.
							bodyBytes: request.bodyBytes < 0 ? null : request.bodyBytes,
						})),
					})),
				)
				const data = yield* queryEngine.cachedDirect(
					tenant,
					"serviceEndpointDetail",
					payload,
					orEmptyWithoutEndpointDetails(detail, {
						latencyQuantileLevels: [...CH.ENDPOINT_LATENCY_QUANTILE_LEVELS],
						latencyQuantilesMs: [],
						body: null,
						userAgents: [],
						slowest: [],
					}),
					30,
				)
				return new ServiceEndpointDetailResponse(data)
			}),
	}
}
