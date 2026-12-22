import { Context, Effect, Layer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import type { TenantContext } from "@maple/domain/http"
import {
	makeWarehouseExecutor,
	warehouseHttpClient,
	type ResolvedWarehouseConfig,
	type WarehouseDriverError,
	type WarehouseQueryServiceApi,
	type WarehouseSqlClient,
} from "@maple/query-engine/execution"
import { WarehouseExecutor } from "@maple/query-engine/observability"
import { WarehouseConfig } from "@maple/backend-platform/WarehouseConfig"
import { OrgClickHouseRuntimeConfig } from "@maple/backend-core/org/OrgClickHouseRuntimeConfig"
import { TinybirdOrgTokenService } from "@maple/backend-core/warehouse/TinybirdOrgTokenService"
import { RetentionService } from "@maple/backend-core/retention/RetentionService"
import { createClickHouseSqlClient } from "./clickhouse-client"
import { createTinybirdSqlClient } from "./tinybird-client"
import { makeResolveRoute } from "./route-resolution"

export type { WarehouseQueryServiceApi, SqlQueryOptions } from "@maple/query-engine/execution"

// Driver selection follows `BackendDialect[kind].driver`: the `tinybird` kind is
// the only one on the Events/SQL API; every ClickHouse-protocol kind (gateway,
// BYO/vanilla CH, chdb) uses the ClickHouse HTTP client.
const createClient = (
	config: ResolvedWarehouseConfig,
): Effect.Effect<WarehouseSqlClient, WarehouseDriverError, HttpClient.HttpClient> =>
	config.kind === "tinybird" ? createTinybirdSqlClient(config) : createClickHouseSqlClient(config)

/** Builds the SQL client for a resolved route. Tests and evals provide a fake driver here. */
export class WarehouseSqlClientFactory extends Context.Reference<typeof createClient>(
	"@maple/backend/services/warehouse/WarehouseSqlClientFactory",
	{ defaultValue: () => createClient },
) {}

export class WarehouseQueryService extends Context.Service<WarehouseQueryService, WarehouseQueryServiceApi>()(
	"@maple/backend/lib/WarehouseQueryService",
	{
		make: Effect.gen(function* () {
			// Captured once: every driver the executor builds runs on this client.
			// `executeSql` is the database span; the drivers' round-trips add none.
			const baseHttp = yield* HttpClient.HttpClient
			const http = warehouseHttpClient(baseHttp)
			const env = yield* WarehouseConfig
			const orgClickHouseSettings = yield* OrgClickHouseRuntimeConfig
			const orgTokens = yield* TinybirdOrgTokenService
			const retention = yield* RetentionService
			const sqlClientFactory = yield* WarehouseSqlClientFactory

			return makeWarehouseExecutor({
				createClient: (config) =>
					sqlClientFactory(config).pipe(Effect.provideService(HttpClient.HttpClient, http)),
				resolveRoute: makeResolveRoute({ env, orgClickHouseSettings, orgTokens, retention }),
				// Only a dropped BYO config warrants retrying with fresh credentials.
				invalidateRoute: (tenant) => orgClickHouseSettings.invalidateRuntimeConfig(tenant.orgId),
			})
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(
			Layer.mergeAll(
				OrgClickHouseRuntimeConfig.layer,
				TinybirdOrgTokenService.layerWithoutDependencies,
			),
		),
		// One instance under both: the route warms the horizon cache the token reads.
		Layer.provide(RetentionService.layer),
	)
}

/**
 * Provides the package-level `WarehouseExecutor` for a tenant from the
 * request's existing `WarehouseQueryService`. The executor is a pure facade,
 * so installing the service directly avoids constructing a request-local
 * Layer (and the extra scope that comes with it).
 */
export const provideWarehouseExecutorFromTenant = (tenant: TenantContext) =>
	Effect.provideServiceEffect(
		WarehouseExecutor,
		Effect.map(WarehouseQueryService, (warehouse) => warehouse.asExecutor(tenant)),
	)
