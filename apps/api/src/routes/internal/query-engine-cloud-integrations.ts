import { mergeSupabaseSeries } from "./supabase-infra-series"
import { apiTrafficResponse, mergeSupabaseCallers, mergeSupabaseProjects } from "./supabase-insights-merge"
import {
	AwsInfraMetricsResponse,
	AwsInfraPresenceResponse,
	AwsInfraSparklinesResponse,
	AwsInfraTimeseriesResponse,
	CurrentTenant,
	GcpCloudSqlDatabasesResponse,
	GcpCloudSqlStatementSpansResponse,
	GcpCloudSqlTopQueriesResponse,
	GcpInfraMetricsResponse,
	GcpInfraPresenceResponse,
	GcpInfraSparklinesResponse,
	GcpInfraTimeseriesResponse,
	PlanetScaleInfraTimeseriesResponse,
	RailwayInfraRowsResponse,
	ServicePlanetScaleStatsResponse,
	SupabaseApiPath,
	SupabaseApiTopPathsResponse,
	SupabaseInfraRowsResponse,
	SupabaseLogIssue,
	SupabaseLogIssuesResponse,
	SupabaseProjectCallersResponse,
	VercelAiGatewayResponse,
	VercelInfraBreakdownResponse,
	VercelInfraDependenciesResponse,
	VercelInfraFunctionTimeseriesResponse,
	VercelInfraFunctionsResponse,
	VercelInfraLatencyTimeseriesResponse,
	VercelInfraProjectDetailResponse,
	VercelInfraProjectsResponse,
	VercelInfraRequestTimeseriesResponse,
	VercelSpeedInsightsResponse,
	VercelWebAnalyticsResponse,
	type AwsInfraPresenceRequest,
	type GcpCloudSqlInstanceRequest,
	type GcpInfraPresenceRequest,
	type ServicePlanetScaleStatsRequest,
	type SupabaseInfraProjectTimeseriesRequest,
	type SupabaseInfraProjectsRequest,
	type SupabaseLogIssuesRequest,
	type SupabaseProjectWindowRequest,
	type VercelInfraBreakdownRequest,
	type VercelInfraFunctionTimeseriesRequest,
	type VercelInfraProjectDetailRequest,
	type VercelInfraProjectsRequest,
	type VercelInfraTimeseriesRequest,
	type VercelInfraWindowRequest,
} from "@maple/domain/http"
import { AWS_INFRA_KIND_IDS, AWS_INFRA_KINDS } from "@maple/domain/aws-infra"
import { GCP_INFRA_SERVICE_IDS, gcpInfraMetrics } from "@maple/domain/gcp-infra"
import { DateTime, Effect, Order, Array as Arr } from "effect"
import {
	isMissingAwsMetricsHourly,
	isMissingGcpMetricsHourly,
} from "@maple/backend-core/warehouse/missing-table"
import { Queries } from "@maple/backend-core/queries/registry"
import { makeRollupFallback } from "@maple/backend-core/queries/dashboard-reads"
import type { makeQueryRunners, QueryRunnerDeps } from "@maple/backend-core/queries/query-runner"
import * as Integrations from "@maple/query-engine-integrations"
import { makeServeRows } from "./serve-rows"

const withAwsMetricsHourlyFallback = makeRollupFallback(
	isMissingAwsMetricsHourly,
	"aws_metrics_hourly is absent on this cluster; reading raw AWS metric points. Apply ClickHouse schema to restore the fast path.",
)

const withGcpMetricsHourlyFallback = makeRollupFallback(
	isMissingGcpMetricsHourly,
	"gcp_metrics_hourly is absent on this cluster; reading raw Google Cloud metric points. Apply ClickHouse schema to restore the fast path.",
)

export const makeCloudIntegrationHandlers = ({
	warehouse,
	runQuery,
	runQueryFirst,
}: {
	readonly warehouse: QueryRunnerDeps["warehouse"]
	readonly runQuery: ReturnType<typeof makeQueryRunners>["runQuery"]
	readonly runQueryFirst: ReturnType<typeof makeQueryRunners>["runQueryFirst"]
}) => {
	const serve = makeServeRows(runQuery, runQueryFirst)

	return {
		servicePlanetScaleStats: ({ payload }: { readonly payload: ServicePlanetScaleStatsRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const byBranch = payload.database !== undefined
				// Utilization gauges + the two-level connections rollup run
				// concurrently, then merge by database(+branch). Routed through the
				// org's configured warehouse like the metric explorer reads the same
				// scraped `planetscale_*` metrics.
				yield* warehouse.warmRoute(tenant)
				const [gaugeRows, connectionRows, storageRows] = yield* Effect.all(
					[
						runQuery(Queries.planetscaleServiceGauges, tenant, payload),
						runQuery(Queries.planetscaleServiceConnections, tenant, payload),
						runQuery(Queries.planetscaleServiceStorage, tenant, payload),
					],
					{ concurrency: 3 },
				)
				const keyOf = (row: { database: string; branch?: string }) =>
					byBranch ? `${row.database}\x00${row.branch ?? ""}` : row.database
				const connectionsByKey = new Map(Arr.map(connectionRows, (row) => [keyOf(row), row]))
				const storageByKey = new Map(Arr.map(storageRows, (row) => [keyOf(row), row]))
				const seen = new Set<string>()
				type MergedStatsRow = {
					readonly database: string
					readonly branch?: string
					readonly cpuMaxPercent: number
					readonly memMaxPercent: number
					readonly replicaLagMaxSeconds: number
					readonly connectionsAvg: number
					readonly connectionsMax: number
					readonly storageUsedPercent: number
					/** 0 = the volume gauges never reported; the client must not render 0% used. */
					readonly storageSamples: number
				}
				const storageFor = (key: string) => {
					const storage = storageByKey.get(key)
					return {
						storageUsedPercent: storage?.storageUsedPercent ?? 0,
						storageSamples: storage?.storageSamples ?? 0,
					}
				}
				// The storage rollup is per-database or per-branch depending on the
				// request; only the latter carries a branch to forward.
				const branchOf = (
					row:
						| { readonly database: string }
						| { readonly database: string; readonly branch: string },
				): { readonly branch?: string } => ("branch" in row ? { branch: row.branch } : {})
				const data: Array<MergedStatsRow> = Arr.map(gaugeRows, (row) => {
					const key = keyOf(row)
					seen.add(key)
					const connections = connectionsByKey.get(key)
					return {
						...row,
						connectionsAvg: connections?.connectionsAvg ?? 0,
						connectionsMax: connections?.connectionsMax ?? 0,
						...storageFor(key),
					}
				})
				// Databases with connection samples but no utilization gauges still
				// deserve a row (e.g. filtered scrape sets).
				for (const row of connectionRows) {
					const key = keyOf(row)
					if (seen.has(key)) continue
					seen.add(key)
					data.push({
						...row,
						cpuMaxPercent: 0,
						memMaxPercent: 0,
						replicaLagMaxSeconds: 0,
						...storageFor(key),
					})
				}
				// …and so do volumes reporting with no gauges or connections at all —
				// an idle branch still filling its disk is exactly what to surface.
				for (const row of storageRows) {
					const key = keyOf(row)
					if (seen.has(key)) continue
					seen.add(key)
					data.push({
						database: row.database,
						...branchOf(row),
						cpuMaxPercent: 0,
						memMaxPercent: 0,
						replicaLagMaxSeconds: 0,
						connectionsAvg: 0,
						connectionsMax: 0,
						storageUsedPercent: row.storageUsedPercent,
						storageSamples: row.storageSamples,
					})
				}
				return new ServicePlanetScaleStatsResponse({ data })
			}),
		planetscaleInfraTimeseries: serve.rows(
			Queries.planetscaleInfraTimeseries,
			PlanetScaleInfraTimeseriesResponse,
		),
		railwayInfraServices: serve.rows(Queries.railwayInfraServices, RailwayInfraRowsResponse),
		railwayInfraServiceTimeseries: serve.rows(
			Queries.railwayInfraServiceTimeseries,
			RailwayInfraRowsResponse,
		),
		// Gauges, CPU and the logs summary are three reads; a project with no CPU samples yet
		// reads 0% CPU, one with logs but no metrics reads zero metrics.
		supabaseInfraProjects: ({ payload }: { readonly payload: SupabaseInfraProjectsRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				yield* warehouse.warmRoute(tenant)
				const [gauges, cpu, logs] = yield* Effect.all(
					[
						runQuery(Queries.supabaseInfraProjectGauges, tenant, payload),
						runQuery(Queries.supabaseInfraProjectCpu, tenant, payload),
						runQuery(Queries.supabaseLogsProjectsSummary, tenant, payload),
					],
					{ concurrency: 3 },
				)
				return new SupabaseInfraRowsResponse({
					data: mergeSupabaseProjects(gauges, cpu, logs),
				})
			}),
		// Buckets present in either read; a missing half reads as zeros.
		supabaseInfraProjectTimeseries: ({
			payload,
		}: {
			readonly payload: SupabaseInfraProjectTimeseriesRequest
		}) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				yield* warehouse.warmRoute(tenant)
				const [gauges, rates] = yield* Effect.all(
					[
						runQuery(Queries.supabaseInfraProjectGaugeSeries, tenant, payload),
						runQuery(Queries.supabaseInfraProjectRateSeries, tenant, payload),
					],
					{ concurrency: 2 },
				)
				return new SupabaseInfraRowsResponse({ data: mergeSupabaseSeries(gauges, rates) })
			}),
		supabaseApiTraffic: ({ payload }: { readonly payload: SupabaseInfraProjectTimeseriesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				yield* warehouse.warmRoute(tenant)
				const [series, totals] = yield* Effect.all(
					[
						runQuery(Queries.supabaseApiTrafficSeries, tenant, payload),
						runQuery(Queries.supabaseApiTrafficTotals, tenant, payload),
					],
					{ concurrency: 2 },
				)
				return apiTrafficResponse(series, totals[0])
			}),
		supabaseApiTopPaths: ({ payload }: { readonly payload: SupabaseProjectWindowRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* runQuery(Queries.supabaseApiTopPaths, tenant, payload)
				return new SupabaseApiTopPathsResponse({
					paths: Arr.map(rows, (row) => new SupabaseApiPath(row)),
				})
			}),
		supabaseProjectCallers: ({ payload }: { readonly payload: SupabaseInfraProjectTimeseriesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				yield* warehouse.warmRoute(tenant)
				const [callers, series] = yield* Effect.all(
					[
						runQuery(Queries.supabaseProjectCallers, tenant, payload),
						runQuery(Queries.supabaseProjectCallerSeries, tenant, payload),
					],
					{ concurrency: 2 },
				)
				return new SupabaseProjectCallersResponse({
					callers: mergeSupabaseCallers(callers, series),
				})
			}),
		supabaseLogIssues: ({ payload }: { readonly payload: SupabaseLogIssuesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* runQuery(Queries.supabaseLogIssues, tenant, payload)
				return new SupabaseLogIssuesResponse({
					issues: Arr.map(
						rows,
						(row) =>
							new SupabaseLogIssue({
								...row,
								lastSeen: DateTime.formatIso(row.lastSeen),
							}),
					),
				})
			}),
		awsInfraPresence: ({ payload }: { readonly payload: AwsInfraPresenceRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* runQuery(Queries.awsInfraPresence, tenant, payload)
				const reported = new Set(Arr.map(rows, (row) => row.metric))
				return new AwsInfraPresenceResponse({
					kinds: Arr.filter(AWS_INFRA_KIND_IDS, (kind) =>
						Arr.some(AWS_INFRA_KINDS[kind].metrics, (metric) => reported.has(metric.name)),
					),
				})
			}),
		awsInfraMetrics: serve.fallbackRows(
			withAwsMetricsHourlyFallback,
			Queries.awsInfraMetrics,
			Queries.awsInfraMetricsRaw,
			AwsInfraMetricsResponse,
		),
		awsInfraSparklines: serve.rows(Queries.awsInfraSparklines, AwsInfraSparklinesResponse),
		awsInfraTimeseries: serve.rows(Queries.awsInfraTimeseries, AwsInfraTimeseriesResponse),
		vercelInfraProjects: ({ payload }: { readonly payload: VercelInfraProjectsRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				yield* warehouse.warmRoute(tenant)
				const [requestRows, latencyRows, functionRows] = yield* Effect.all(
					[
						runQuery(Queries.vercelInfraProjectRequests, tenant, payload),
						runQuery(Queries.vercelInfraProjectLatency, tenant, payload),
						runQuery(Queries.vercelInfraProjectFunctions, tenant, payload),
					],
					{ concurrency: 3 },
				)
				const latencyByProject = new Map(Arr.map(latencyRows, (row) => [row.projectId, row]))
				const functionsByProject = new Map(Arr.map(functionRows, (row) => [row.projectId, row]))
				const functionUsage = (projectId: string) => ({
					invocations: functionsByProject.get(projectId)?.invocations ?? 0,
					coldStarts: functionsByProject.get(projectId)?.coldStarts ?? 0,
				})
				const withLogs = new Set(Arr.map(requestRows, (row) => row.projectId))
				const withLatency = new Set(Arr.map(latencyRows, (row) => row.projectId))
				// Projects that only send traces: the logs drain is off, or not delivering.
				const tracesOnly = (row: {
					projectId: string
					serviceName: string
					lastSeen: DateTime.Utc
				}) => ({
					projectId: row.projectId,
					projectName: "",
					// The project's own service, which ingest gives its invocations; the edge's otherwise.
					serviceName: functionsByProject.get(row.projectId)?.serviceName || row.serviceName,
					requests: 0,
					requests4xx: 0,
					requests5xx: 0,
					cacheHits: 0,
					cacheLookups: 0,
					errorLogs: 0,
					lastSeen: DateTime.formatIso(row.lastSeen),
					...functionUsage(row.projectId),
				})
				return new VercelInfraProjectsResponse({
					projects: [
						...Arr.map(requestRows, (row) => {
							const latency = latencyByProject.get(row.projectId)
							return {
								...row,
								lastSeen: DateTime.formatIso(row.lastSeen),
								p50DurationMs: latency?.p50DurationMs ?? null,
								p95DurationMs: latency?.p95DurationMs ?? null,
								...functionUsage(row.projectId),
							}
						}),
						...Arr.map(
							Arr.filter(latencyRows, (row) => !withLogs.has(row.projectId)),
							(row) => ({
								...tracesOnly(row),
								p50DurationMs: row.p50DurationMs,
								p95DurationMs: row.p95DurationMs,
							}),
						),
						...Arr.map(
							Arr.filter(
								functionRows,
								(row) => !withLogs.has(row.projectId) && !withLatency.has(row.projectId),
							),
							(row) => ({
								...tracesOnly(row),
								p50DurationMs: null,
								p95DurationMs: null,
							}),
						),
					],
				})
			}),
		vercelInfraRequestTimeseries: ({ payload }: { readonly payload: VercelInfraTimeseriesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const buckets = yield* runQuery(Queries.vercelInfraRequestTimeseries, tenant, payload)
				return new VercelInfraRequestTimeseriesResponse({ buckets })
			}),
		vercelInfraLatencyTimeseries: ({ payload }: { readonly payload: VercelInfraTimeseriesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				yield* warehouse.warmRoute(tenant)
				const [edge, functions] = yield* Effect.all(
					[
						runQuery(Queries.vercelInfraEdgeLatencyTimeseries, tenant, payload),
						runQuery(Queries.vercelInfraFunctionTimeseries, tenant, payload),
					],
					{ concurrency: 2 },
				)
				const edgeByBucket = new Map(Arr.map(edge, (row) => [row.bucket, row] as const))
				const functionsByBucket = new Map(Arr.map(functions, (row) => [row.bucket, row] as const))
				const buckets = Arr.sort(
					[...new Set([...edgeByBucket.keys(), ...functionsByBucket.keys()])],
					Order.String,
				)
				return new VercelInfraLatencyTimeseriesResponse({
					buckets: Arr.map(buckets, (bucket) => {
						const e = edgeByBucket.get(bucket)
						const f = functionsByBucket.get(bucket)
						const invocations = f?.invocations ?? 0
						return {
							bucket,
							edgeP50Ms: e?.p50DurationMs ?? null,
							edgeP95Ms: e?.p95DurationMs ?? null,
							invocations,
							coldStarts: f?.coldStarts ?? 0,
							invokeP50Ms: invocations > 0 ? (f?.invokeP50Ms ?? null) : null,
							invokeP95Ms: invocations > 0 ? (f?.invokeP95Ms ?? null) : null,
						}
					}),
				})
			}),
		vercelInfraBreakdown: ({ payload }: { readonly payload: VercelInfraBreakdownRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* runQuery(Queries.vercelInfraBreakdown, tenant, payload)
				return new VercelInfraBreakdownResponse({ rows })
			}),
		vercelInfraProjectDetail: ({ payload }: { readonly payload: VercelInfraProjectDetailRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				yield* warehouse.warmRoute(tenant)
				const [paths, errorLogs] = yield* Effect.all(
					[
						runQuery(Queries.vercelInfraTopPaths, tenant, payload),
						runQuery(Queries.vercelInfraErrorLogs, tenant, payload),
					],
					{ concurrency: 2 },
				)
				const patterns = Integrations.clusterVercelErrorLogs(
					Arr.map(errorLogs, (row) => ({
						...row,
						timestamp: DateTime.formatIso(row.timestamp),
					})),
				)
				return new VercelInfraProjectDetailResponse({
					paths,
					errors: Arr.map(patterns, (pattern) => ({
						...pattern,
						search: Integrations.errorPatternSearch(pattern.pattern),
					})),
					errorLogsSampled: errorLogs.length,
					errorLogsCapped: errorLogs.length >= Integrations.VERCEL_ERROR_LOG_SAMPLE,
				})
			}),
		vercelAiGateway: ({ payload }: { readonly payload: VercelInfraTimeseriesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				yield* warehouse.warmRoute(tenant)
				const [summaryRows, models, projects, timeseries] = yield* Effect.all(
					[
						runQuery(Queries.vercelAiGatewaySummary, tenant, payload),
						runQuery(Queries.vercelAiGatewayByModel, tenant, payload),
						payload.projectId === undefined
							? runQuery(Queries.vercelAiGatewayByProject, tenant, payload)
							: Effect.succeed([]),
						runQuery(Queries.vercelAiGatewayTimeseries, tenant, payload),
					],
					{ concurrency: 4 },
				)
				// An aggregate without GROUP BY always returns its one row.
				const summary = summaryRows[0] ?? {
					requests: 0,
					costUsd: 0,
					inputTokens: 0,
					outputTokens: 0,
					errors: 0,
					p50DurationMs: null,
					p95DurationMs: null,
				}
				return new VercelAiGatewayResponse({ summary, models, projects, timeseries })
			}),
		vercelInfraFunctions: ({ payload }: { readonly payload: VercelInfraProjectDetailRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const functions = yield* runQuery(Queries.vercelInfraFunctionRoutes, tenant, payload)
				return new VercelInfraFunctionsResponse({ functions })
			}),
		vercelInfraFunctionTimeseries: ({
			payload,
		}: {
			readonly payload: VercelInfraFunctionTimeseriesRequest
		}) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const buckets = yield* runQuery(Queries.vercelInfraRouteTimeseries, tenant, payload)
				return new VercelInfraFunctionTimeseriesResponse({ buckets })
			}),
		vercelInfraDependencies: ({ payload }: { readonly payload: VercelInfraProjectDetailRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const dependencies = yield* runQuery(Queries.vercelInfraDependencies, tenant, payload)
				return new VercelInfraDependenciesResponse({ dependencies })
			}),
		vercelSpeedInsights: ({ payload }: { readonly payload: VercelInfraWindowRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				yield* warehouse.warmRoute(tenant)
				// Route and device breakdowns only for one project: across projects they mix sites.
				const scoped = payload.projectId !== undefined
				const [metrics, routes, devices] = yield* Effect.all(
					[
						runQuery(Queries.vercelSpeedInsightsMetrics, tenant, payload),
						scoped
							? runQuery(Queries.vercelSpeedInsightsRoutes, tenant, payload)
							: Effect.succeed([]),
						scoped
							? runQuery(Queries.vercelSpeedInsightsDevices, tenant, payload)
							: Effect.succeed([]),
					],
					{ concurrency: 3 },
				)
				return new VercelSpeedInsightsResponse({ metrics, routes, devices })
			}),
		vercelWebAnalytics: ({ payload }: { readonly payload: VercelInfraWindowRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				yield* warehouse.warmRoute(tenant)
				const [summaryRows, pages, referrers, countries, events] = yield* Effect.all(
					[
						runQuery(Queries.vercelWebAnalyticsSummary, tenant, payload),
						runQuery(Queries.vercelWebAnalyticsPages, tenant, payload),
						runQuery(Queries.vercelWebAnalyticsReferrers, tenant, payload),
						runQuery(Queries.vercelWebAnalyticsCountries, tenant, payload),
						runQuery(Queries.vercelWebAnalyticsEvents, tenant, payload),
					],
					{ concurrency: 5 },
				)
				// An aggregate without GROUP BY always returns its one row.
				const summary = summaryRows[0] ?? { pageViews: 0, uniqueDevices: 0, customEvents: 0 }
				return new VercelWebAnalyticsResponse({
					summary,
					pages,
					referrers,
					countries,
					events,
				})
			}),
		gcpInfraPresence: ({ payload }: { readonly payload: GcpInfraPresenceRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* runQuery(Queries.gcpInfraPresence, tenant, payload)
				const reported = new Set(Arr.map(rows, (row) => row.metric))
				return new GcpInfraPresenceResponse({
					services: Arr.filter(GCP_INFRA_SERVICE_IDS, (service) =>
						Arr.some(gcpInfraMetrics(service), (metric) => reported.has(metric.name)),
					),
				})
			}),
		gcpInfraMetrics: serve.fallbackRows(
			withGcpMetricsHourlyFallback,
			Queries.gcpInfraMetrics,
			Queries.gcpInfraMetricsRaw,
			GcpInfraMetricsResponse,
		),
		gcpInfraTimeseries: serve.fallbackRows(
			withGcpMetricsHourlyFallback,
			Queries.gcpInfraTimeseries,
			Queries.gcpInfraTimeseriesRaw,
			GcpInfraTimeseriesResponse,
		),
		gcpInfraSparklines: serve.fallbackRows(
			withGcpMetricsHourlyFallback,
			Queries.gcpInfraSparklines,
			Queries.gcpInfraSparklinesRaw,
			GcpInfraSparklinesResponse,
		),
		gcpCloudSqlTopQueries: serve.rows(Queries.gcpCloudSqlTopQueries, GcpCloudSqlTopQueriesResponse),
		gcpCloudSqlDatabases: ({ payload }: { readonly payload: GcpCloudSqlInstanceRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* withGcpMetricsHourlyFallback(
					(t, p: GcpCloudSqlInstanceRequest) => runQuery(Queries.gcpCloudSqlDatabases, t, p),
					(t, p: GcpCloudSqlInstanceRequest) => runQuery(Queries.gcpCloudSqlDatabasesRaw, t, p),
					tenant,
					payload,
				)
				return new GcpCloudSqlDatabasesResponse({
					databases: Arr.map(rows, (row) => row.database),
				})
			}),
		gcpCloudSqlStatementSpans: serve.rows(
			Queries.gcpCloudSqlStatementSpans,
			GcpCloudSqlStatementSpansResponse,
		),
	}
}
