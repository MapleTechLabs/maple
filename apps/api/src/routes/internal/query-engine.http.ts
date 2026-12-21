import { HttpApiBuilder } from "effect/http-api"
import { MapleInternalApi } from "@maple/domain/http"
import { Effect, Layer } from "effect"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { PromqlQueryService } from "@maple/backend-core/promql/PromqlQueryService"
import { makeDashboardReads } from "@maple/backend-core/queries/dashboard-reads"
import { makeSearchConsoleReads } from "@maple/backend-integrations/google-search-console/search-console-reads"
import { CostReads } from "@maple/backend-cost/cost-reads"
import { makeProfileReads } from "@maple/backend-core/queries/profile-reads"
import { ServiceMapCloudflareReads } from "@maple/backend-core/queries/service-map-cloudflare-reads"
import { RuntimeAdvisoryCatalog } from "@maple/backend-security/security/RuntimeAdvisoryCatalog"
import { RuntimeReleaseCatalog } from "@maple/backend-security/security/RuntimeReleaseCatalog"
import { makeAdHocHandlers } from "./query-engine-ad-hoc"
import { makeAnalyticsCostSecurityHandlers } from "./query-engine-analytics-cost-security"
import { makeCloudIntegrationHandlers } from "./query-engine-cloud-integrations"
import { makeCloudflareHandlers } from "./query-engine-cloudflare"
import { makeK8sInfraHandlers } from "./query-engine-k8s-infra"
import { makeServicesHandlers } from "./query-engine-services"
import { makeTracesErrorsHandlers } from "./query-engine-traces-errors"

export const HttpQueryEngineLive = HttpApiBuilder.group(MapleInternalApi, "queryEngine", (handlers) =>
	Effect.gen(function* () {
		const queryEngine = yield* QueryEngineService
		const warehouse = yield* WarehouseQueryService
		const promql = yield* PromqlQueryService
		const runtimeReleases = yield* RuntimeReleaseCatalog
		const runtimeAdvisories = yield* RuntimeAdvisoryCatalog
		const reads = makeDashboardReads({ warehouse, queryEngine })
		const { runQuery, runQueryFirst } = reads
		const searchConsole = makeSearchConsoleReads({ warehouse, queryEngine })
		const cost = yield* CostReads
		const profiles = makeProfileReads({ warehouse, queryEngine })
		const cloudflareMap = yield* ServiceMapCloudflareReads

		const adHoc = makeAdHocHandlers({ queryEngine, warehouse, promql })
		const tracesErrors = makeTracesErrorsHandlers({ reads, profiles })
		const services = makeServicesHandlers({ queryEngine, warehouse, reads, cloudflareMap })
		const k8sInfra = makeK8sInfraHandlers({ warehouse, runQuery, runQueryFirst })
		const cloudIntegrations = makeCloudIntegrationHandlers({ warehouse, runQuery, runQueryFirst })
		const cloudflare = makeCloudflareHandlers(warehouse, runQuery)
		const analyticsCostSecurity = makeAnalyticsCostSecurityHandlers({
			warehouse,
			runQuery,
			runQueryFirst,
			searchConsole,
			cost,
			runtimeReleases,
			runtimeAdvisories,
		})

		return handlers
			.handle("executeBatch", adHoc.executeBatch)
			.handle("spanHierarchy", tracesErrors.spanHierarchy)
			.handle("spanDetail", tracesErrors.spanDetail)
			.handle("spanLinkedFrom", tracesErrors.spanLinkedFrom)
			.handle("traceSpanEvents", tracesErrors.traceSpanEvents)
			.handle("errorsByType", tracesErrors.errorsByType)
			.handle("errorsSpark", tracesErrors.errorsSpark)
			.handle("errorsSummary", tracesErrors.errorsSummary)
			.handle("errorDetailTraces", tracesErrors.errorDetailTraces)
			.handle("errorRateByService", tracesErrors.errorRateByService)
			.handle("serviceOverview", services.serviceOverview)
			.handle("serviceHealthSnapshot", services.serviceHealthSnapshot)
			.handle("serviceHealthBaseline", services.serviceHealthBaseline)
			.handle("serviceApdex", services.serviceApdex)
			.handle("serviceCloudflareStats", services.serviceCloudflareStats)
			.handle("servicePlanetScaleStats", cloudIntegrations.servicePlanetScaleStats)
			.handle("planetscaleInfraTimeseries", cloudIntegrations.planetscaleInfraTimeseries)
			.handle("railwayInfraServices", cloudIntegrations.railwayInfraServices)
			.handle("railwayInfraServiceTimeseries", cloudIntegrations.railwayInfraServiceTimeseries)
			.handle("supabaseInfraProjects", cloudIntegrations.supabaseInfraProjects)
			.handle("supabaseInfraProjectTimeseries", cloudIntegrations.supabaseInfraProjectTimeseries)
			.handle("supabaseApiTraffic", cloudIntegrations.supabaseApiTraffic)
			.handle("supabaseApiTopPaths", cloudIntegrations.supabaseApiTopPaths)
			.handle("supabaseProjectCallers", cloudIntegrations.supabaseProjectCallers)
			.handle("supabaseLogIssues", cloudIntegrations.supabaseLogIssues)
			.handle("awsInfraPresence", cloudIntegrations.awsInfraPresence)
			.handle("awsInfraMetrics", cloudIntegrations.awsInfraMetrics)
			.handle("awsInfraSparklines", cloudIntegrations.awsInfraSparklines)
			.handle("awsInfraTimeseries", cloudIntegrations.awsInfraTimeseries)
			.handle("vercelInfraProjects", cloudIntegrations.vercelInfraProjects)
			.handle("vercelInfraRequestTimeseries", cloudIntegrations.vercelInfraRequestTimeseries)
			.handle("vercelInfraLatencyTimeseries", cloudIntegrations.vercelInfraLatencyTimeseries)
			.handle("vercelInfraBreakdown", cloudIntegrations.vercelInfraBreakdown)
			.handle("vercelInfraProjectDetail", cloudIntegrations.vercelInfraProjectDetail)
			.handle("vercelAiGateway", cloudIntegrations.vercelAiGateway)
			.handle("vercelInfraFunctions", cloudIntegrations.vercelInfraFunctions)
			.handle("vercelInfraFunctionTimeseries", cloudIntegrations.vercelInfraFunctionTimeseries)
			.handle("vercelInfraDependencies", cloudIntegrations.vercelInfraDependencies)
			.handle("vercelSpeedInsights", cloudIntegrations.vercelSpeedInsights)
			.handle("vercelWebAnalytics", cloudIntegrations.vercelWebAnalytics)
			.handle("gcpInfraPresence", cloudIntegrations.gcpInfraPresence)
			.handle("gcpInfraMetrics", cloudIntegrations.gcpInfraMetrics)
			.handle("gcpInfraTimeseries", cloudIntegrations.gcpInfraTimeseries)
			.handle("gcpInfraSparklines", cloudIntegrations.gcpInfraSparklines)
			.handle("gcpCloudSqlTopQueries", cloudIntegrations.gcpCloudSqlTopQueries)
			.handle("gcpCloudSqlDatabases", cloudIntegrations.gcpCloudSqlDatabases)
			.handle("gcpCloudSqlStatementSpans", cloudIntegrations.gcpCloudSqlStatementSpans)
			.handle("cloudflareInfraZones", cloudflare.cloudflareInfraZones)
			.handle("cloudflareInfraZoneTimeseries", cloudflare.cloudflareInfraZoneTimeseries)
			.handle("cloudflareInfraZoneDetail", cloudflare.cloudflareInfraZoneDetail)
			.handle("cloudflareInfraWorkerDetail", cloudflare.cloudflareInfraWorkerDetail)
			.handle("cloudflareInfraZoneSecurity", cloudflare.cloudflareInfraZoneSecurity)
			.handle("cloudflareInfraZoneDns", cloudflare.cloudflareInfraZoneDns)
			.handle("cloudflareInfraZoneBreakdown", cloudflare.cloudflareInfraZoneBreakdown)
			.handle("cloudflareInfraZoneFacets", cloudflare.cloudflareInfraZoneFacets)
			.handle("cloudflareInfraPlatformResources", cloudflare.cloudflareInfraPlatformResources)
			.handle("cloudflareInfraWorkers", cloudflare.cloudflareInfraWorkers)
			.handle("serviceDetailOverview", services.serviceDetailOverview)
			.handle("deploymentTraffic", services.deploymentTraffic)
			.handle("serviceDeploys", services.serviceDeploys)
			.handle("releasesList", services.releasesList)
			.handle("uptimePhaseTimings", services.uptimePhaseTimings)
			.handle("uptimeChecks", services.uptimeChecks)
			.handle("serviceDependenciesBundle", services.serviceDependenciesBundle)
			.handle("serviceMapBundle", services.serviceMapBundle)
			.handle("serviceDbQuerySummary", services.serviceDbQuerySummary)
			.handle("serviceWorkloads", services.serviceWorkloads)
			.handle("serviceRuntimes", services.serviceRuntimes)
			.handle("serviceProcessRuntimes", services.serviceProcessRuntimes)
			.handle("profileSampleTypes", tracesErrors.profileSampleTypes)
			.handle("profileDimensions", tracesErrors.profileDimensions)
			.handle("profileStacks", tracesErrors.profileStacks)
			.handle("serviceUsage", services.serviceUsage)
			.handle("serviceOperations", services.serviceOperations)
			.handle("serviceEndpoints", services.serviceEndpoints)
			.handle("serviceApiOverview", services.serviceApiOverview)
			.handle("serviceEndpointsTimeseries", services.serviceEndpointsTimeseries)
			.handle("serviceEndpointStatusBreakdown", services.serviceEndpointStatusBreakdown)
			.handle("serviceEndpointDetail", services.serviceEndpointDetail)
			.handle("listLogs", tracesErrors.listLogs)
			.handle("getLog", tracesErrors.getLog)
			.handle("listMetrics", tracesErrors.listMetrics)
			.handle("metricsSummary", tracesErrors.metricsSummary)
			.handle("metricDistribution", tracesErrors.metricDistribution)
			.handle("metricExemplars", tracesErrors.metricExemplars)
			.handle("infraPresence", k8sInfra.infraPresence)
			.handle("listHosts", k8sInfra.listHosts)
			.handle("hostDetailSummary", k8sInfra.hostDetailSummary)
			.handle("hostInfraTimeseries", k8sInfra.hostInfraTimeseries)
			.handle("listPods", k8sInfra.listPods)
			.handle("podsSummary", k8sInfra.podsSummary)
			.handle("podDetailSummary", k8sInfra.podDetailSummary)
			.handle("podRestarts", k8sInfra.podRestarts)
			.handle("podInfraTimeseries", k8sInfra.podInfraTimeseries)
			.handle("listContainers", k8sInfra.listContainers)
			.handle("containersSummary", k8sInfra.containersSummary)
			.handle("containerDetailSummary", k8sInfra.containerDetailSummary)
			.handle("containerInfraTimeseries", k8sInfra.containerInfraTimeseries)
			.handle("containerFacets", k8sInfra.containerFacets)
			.handle("listNodes", k8sInfra.listNodes)
			.handle("nodeDetailSummary", k8sInfra.nodeDetailSummary)
			.handle("nodeInfraTimeseries", k8sInfra.nodeInfraTimeseries)
			.handle("listWorkloads", k8sInfra.listWorkloads)
			.handle("workloadDetailSummary", k8sInfra.workloadDetailSummary)
			.handle("workloadInfraTimeseries", k8sInfra.workloadInfraTimeseries)
			.handle("podFacets", k8sInfra.podFacets)
			.handle("nodeFacets", k8sInfra.nodeFacets)
			.handle("workloadFacets", k8sInfra.workloadFacets)
			.handle("webAnalyticsSummary", analyticsCostSecurity.webAnalyticsSummary)
			.handle("webAnalyticsLive", analyticsCostSecurity.webAnalyticsLive)
			.handle("webAnalyticsTimeseries", analyticsCostSecurity.webAnalyticsTimeseries)
			.handle("webAnalyticsPageviews", analyticsCostSecurity.webAnalyticsPageviews)
			.handle("webAnalyticsPages", analyticsCostSecurity.webAnalyticsPages)
			.handle("webAnalyticsEvents", analyticsCostSecurity.webAnalyticsEvents)
			.handle("webAnalyticsBreakdowns", analyticsCostSecurity.webAnalyticsBreakdowns)
			.handle("webAnalyticsAiReferrals", analyticsCostSecurity.webAnalyticsAiReferrals)
			.handle("webAnalyticsAiCrawlers", analyticsCostSecurity.webAnalyticsAiCrawlers)
			.handle("searchConsoleOverview", analyticsCostSecurity.searchConsoleOverview)
			.handle("searchConsoleTimeseries", analyticsCostSecurity.searchConsoleTimeseries)
			.handle("searchConsoleTopQueries", analyticsCostSecurity.searchConsoleTopQueries)
			.handle("searchConsoleTopPages", analyticsCostSecurity.searchConsoleTopPages)
			.handle("searchConsoleLandingPages", analyticsCostSecurity.searchConsoleLandingPages)
			.handle("costTotals", analyticsCostSecurity.costTotals)
			.handle("costTimeseries", analyticsCostSecurity.costTimeseries)
			.handle("costBreakdown", analyticsCostSecurity.costBreakdown)
			.handle("costSources", analyticsCostSecurity.costSources)
			.handle("securityExposure", analyticsCostSecurity.securityExposure)
			.handle("securityRuntimes", analyticsCostSecurity.securityRuntimes)
			.handle("productEventsFunnel", analyticsCostSecurity.productEventsFunnel)
			.handle("productEventsFunnelBreakdown", analyticsCostSecurity.productEventsFunnelBreakdown)
			.handle("productEventsFunnelTiming", analyticsCostSecurity.productEventsFunnelTiming)
			.handle("productEventsFunnelLeavers", analyticsCostSecurity.productEventsFunnelLeavers)
			.handle("productEventsPaths", analyticsCostSecurity.productEventsPaths)
			.handle("productEventNames", analyticsCostSecurity.productEventNames)
			.handle("productEventsForTrace", analyticsCostSecurity.productEventsForTrace)
			.handle("productEventTraceSamples", analyticsCostSecurity.productEventTraceSamples)
			.handle("executePromql", adHoc.executePromql)
			.handle("discoverPromql", adHoc.discoverPromql)
			.handle("executeRawSql", adHoc.executeRawSql)
	}),
).pipe(Layer.provide(Layer.mergeAll(CostReads.layer, ServiceMapCloudflareReads.layer)))
