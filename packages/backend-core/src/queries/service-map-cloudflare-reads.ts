import { Array as Arr, Context, Effect, Layer } from "effect"
import * as PG from "@maple-dev/effect-orm/postgres"
import { OAuthConnections } from "@maple/db/tables"
import type { ServiceCloudflareStatsRequest, TenantContext } from "@maple/domain/http"
import type { OrgId } from "@maple/primitives"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { Database, type DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { Queries } from "@maple/backend-core/queries/registry"
import { makeQueryRunners, type QueryRunnerDeps } from "@maple/backend-core/queries/query-runner"

export interface ServiceMapCloudflareReadsDeps extends QueryRunnerDeps {
	readonly database: DatabaseApi
}

export interface CloudflareServiceStats {
	readonly serviceName: string
	readonly requests: number
	readonly errorCount: number
	readonly latencyP99Ms: number
	readonly cpuP99Ms: number
}

export const makeServiceMapCloudflareReads = (deps: ServiceMapCloudflareReadsDeps) => {
	const { runQuery } = makeQueryRunners(deps)

	/**
	 * Only the Cloudflare analytics poller writes `cloudflare.worker.*`, and it polls OAuth grants
	 * alone. A revoked grant still counts: its older points may sit in the window.
	 * A failed lookup answers true so the overlay degrades to the warehouse read, not to nothing.
	 */
	const hasCloudflareConnection = (orgId: OrgId) =>
		deps.database
			.execute((db) =>
				db.run(
					PG.from(OAuthConnections)
						.select("id")
						.where(($) => [$.orgId.eq(orgId), $.provider.eq("cloudflare")])
						.limit(1),
				),
			)
			.pipe(
				Effect.map((rows) => rows.length > 0),
				Effect.tapError((error) => Effect.logWarning("cloudflare connection lookup failed", error)),
				Effect.orElseSucceed(() => true),
			)

	/** Per-Worker stats for the service map, or none without a Cloudflare connection. */
	const serviceCloudflareStats = Effect.fn("ServiceMapCloudflareReads.serviceCloudflareStats")(function* (
		tenant: TenantContext,
		payload: ServiceCloudflareStatsRequest,
	) {
		const connected = yield* hasCloudflareConnection(tenant.orgId)
		yield* Effect.annotateCurrentSpan({ "maple.cloudflare.connected": connected })
		if (!connected) return Arr.empty<CloudflareServiceStats>()
		yield* deps.warehouse.warmRoute(tenant)
		const [counterRows, latencyRows] = yield* Effect.all(
			[
				runQuery(Queries.cloudflareServiceCounters, tenant, payload),
				runQuery(Queries.cloudflareServiceLatency, tenant, payload),
			],
			{ concurrency: 2 },
		)
		const latencyByService = new Map(Arr.map(latencyRows, (row) => [row.serviceName, row]))
		return Arr.map(counterRows, (row): CloudflareServiceStats => {
			const latency = latencyByService.get(row.serviceName)
			return {
				serviceName: row.serviceName,
				requests: row.requests,
				errorCount: row.errorCount,
				latencyP99Ms: latency?.latencyP99Ms ?? 0,
				cpuP99Ms: latency?.cpuP99Ms ?? 0,
			}
		})
	})

	return { serviceCloudflareStats }
}

export class ServiceMapCloudflareReads extends Context.Service<ServiceMapCloudflareReads>()(
	"@maple/backend/queries/ServiceMapCloudflareReads",
	{
		make: Effect.gen(function* () {
			return makeServiceMapCloudflareReads({
				warehouse: yield* WarehouseQueryService,
				queryEngine: yield* QueryEngineService,
				database: yield* Database,
			})
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
