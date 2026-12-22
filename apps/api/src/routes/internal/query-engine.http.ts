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

		// Each call rejects a name the contract lacks or another module handles, and the group one left out.
		return handlers
			.handleAll(makeAdHocHandlers({ queryEngine, warehouse, promql }))
			.handleAll(makeTracesErrorsHandlers({ reads, profiles }))
			.handleAll(makeServicesHandlers({ queryEngine, warehouse, reads, cloudflareMap }))
			.handleAll(makeK8sInfraHandlers({ warehouse, runQuery, runQueryFirst }))
			.handleAll(makeCloudIntegrationHandlers({ warehouse, runQuery, runQueryFirst }))
			.handleAll(makeCloudflareHandlers(warehouse, runQuery))
			.handleAll(
				makeAnalyticsCostSecurityHandlers({
					warehouse,
					runQuery,
					runQueryFirst,
					searchConsole,
					cost,
					runtimeReleases,
					runtimeAdvisories,
				}),
			)
	}),
).pipe(Layer.provide(Layer.mergeAll(CostReads.layer, ServiceMapCloudflareReads.layer)))
