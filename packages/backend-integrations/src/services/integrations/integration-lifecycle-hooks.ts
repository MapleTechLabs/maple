import type { MapleDb } from "@maple/db/client"
import type { AwsConnectionId, GcpConnectorId, OrgId } from "@maple/primitives"
import { Context, Effect, Layer } from "effect"

type DbRunError = Effect.Error<ReturnType<MapleDb["run"]>>

/**
 * Downward lifecycle hooks invoked inside integration connection transactions when a vendor
 * connection is updated, re-authorized, or removed. Implemented by `services/cost` so
 * integrations never depend upward on cost management.
 */
export interface IntegrationCostLifecycleApi {
	readonly reconcileAwsCostSources: (
		db: MapleDb,
		now: number,
		orgId?: OrgId,
	) => Effect.Effect<unknown, DbRunError>
	readonly removeVercelCostSources: (db: MapleDb, orgId: OrgId) => Effect.Effect<number, DbRunError>
	readonly releaseVercelCostSources: (
		db: MapleDb,
		orgId: OrgId,
		now: number,
	) => Effect.Effect<unknown, DbRunError>
	readonly removePlanetScaleCostSources: (db: MapleDb, orgId: OrgId) => Effect.Effect<number, DbRunError>
	readonly removePlanetScaleCostSourcesOfOthers: (
		db: MapleDb,
		orgId: OrgId,
		organization: string,
	) => Effect.Effect<unknown, DbRunError>
	readonly releasePlanetScaleCostSources: (
		db: MapleDb,
		orgId: OrgId,
		now: number,
	) => Effect.Effect<unknown, DbRunError>
}

export class IntegrationCostLifecycle extends Context.Service<
	IntegrationCostLifecycle,
	IntegrationCostLifecycleApi
>()("@maple/backend/services/integrations/IntegrationCostLifecycle") {
	static readonly noop = Layer.succeed(this, {
		reconcileAwsCostSources: () => Effect.void,
		removeVercelCostSources: () => Effect.succeed(0),
		releaseVercelCostSources: () => Effect.void,
		removePlanetScaleCostSources: () => Effect.succeed(0),
		removePlanetScaleCostSourcesOfOthers: () => Effect.void,
		releasePlanetScaleCostSources: () => Effect.void,
	})
}

/**
 * Downward lifecycle hooks invoked inside AWS/GCP connection transactions when cloud security is
 * turned off. Implemented by `services/cloud-security` so integrations stay below security.
 */
export interface IntegrationSecurityLifecycleApi {
	readonly clearAwsSecurity: (
		db: MapleDb,
		orgId: OrgId,
		connectionId: AwsConnectionId,
		keepAudit: boolean,
	) => Effect.Effect<unknown, DbRunError>
	readonly clearGcpSecurity: (
		db: MapleDb,
		orgId: OrgId,
		connectorId: GcpConnectorId,
	) => Effect.Effect<unknown, DbRunError>
}

export class IntegrationSecurityLifecycle extends Context.Service<
	IntegrationSecurityLifecycle,
	IntegrationSecurityLifecycleApi
>()("@maple/backend/services/integrations/IntegrationSecurityLifecycle") {
	static readonly noop = Layer.succeed(this, {
		clearAwsSecurity: () => Effect.void,
		clearGcpSecurity: () => Effect.void,
	})
}
