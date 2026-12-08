// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Google Cloud infra pages' reads: the fleet, its sparklines and the resource inventory. The
 * connection is `GcpStatus` (`integrations.ts`). Reload invalidates `GcpInfraTag`; the list's polls
 * invalidate the status, the fleet or the inventory alone.
 */
import { GCP_INFRA_SERVICE_IDS } from "@maple/domain/gcp-infra"
import { Command, Query } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { getGcpInfraFleet, getGcpInfraSparklines } from "@maple/web-data/warehouse/gcp-infra"
import { Effect, Schema } from "effect"
import { FleetRead, Resources, SparkRead } from "../pages/infra-integrations/model/gcp/data"
import { MapleInternalApiClient } from "../platform/api-clients"
import { IntegrationStatusTag } from "./integrations"
import { warehouseRead } from "./warehouse"

/** Every Google Cloud metric read; Reload invalidates it. */
export const GcpInfraTag = Query.Tag("infra/gcp")
export const GcpFleetTag = Query.Tag("infra/gcp/fleet")
export const GcpResourcesTag = Query.Tag("infra/gcp/resources")

/** Reload: every Google Cloud read refetches (the window re-resolves on its own). */
export class RefreshGcpInfra extends Command.Service<RefreshGcpInfra>()("infra/gcp/Refresh", {
	invalidates: () => [GcpInfraTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The status poll and its Try again: the connection reads again, past its shared cache. */
export class RefreshGcpStatus extends Command.Service<RefreshGcpStatus>()("infra/gcp/RefreshStatus", {
	invalidates: () => [IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The waiting poll and the fleet's Try again. */
export class RefreshGcpFleet extends Command.Service<RefreshGcpFleet>()("infra/gcp/RefreshFleet", {
	invalidates: () => [GcpFleetTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The empty inventory's poll and its Try again. */
export class RefreshGcpResources extends Command.Service<RefreshGcpResources>()(
	"infra/gcp/RefreshResources",
	{ invalidates: () => [GcpResourcesTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const WindowArgs = { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String }

const READ = { error: LoadFailure, staleTime: "30 seconds" } as const

/** Presence, then every reporting service's metrics. */
export class ReadGcpFleet extends Query.Service<ReadGcpFleet>()("maple/ReadGcpFleet", {
	...READ,
	tags: [GcpInfraTag, GcpFleetTag],
	args: WindowArgs,
	success: Schema.Array(FleetRead),
}) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(
				getGcpInfraFleet({ data: { startTime, endTime } }),
				(response): ReadonlyArray<FleetRead> => response.services,
			),
		),
	)
}

export class ReadGcpSparks extends Query.Service<ReadGcpSparks>()("maple/ReadGcpSparks", {
	...READ,
	tags: [GcpInfraTag],
	args: {
		...WindowArgs,
		bucketSeconds: Schema.Number,
		services: Schema.Array(Schema.Literals(GCP_INFRA_SERVICE_IDS)),
	},
	success: Schema.Array(SparkRead),
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, bucketSeconds, services }) =>
		warehouseRead(
			Effect.map(
				getGcpInfraSparklines({
					data: { startTime, endTime, bucketSeconds, services: [...services] },
				}),
				(response): ReadonlyArray<SparkRead> => response.services,
			),
		),
	)
}

/** The inventory endpoint's filters; each is optional. */
type ResourcesFilter = { assetType?: string; projectId?: string; name?: string }

/** The inventory, filtered by type, project or name; an empty filter is no filter. */
export class ReadGcpResources extends Query.Service<ReadGcpResources>()("maple/ReadGcpResources", {
	...READ,
	tags: [GcpInfraTag, GcpResourcesTag],
	args: {
		orgId: Schema.String,
		assetType: Schema.optional(Schema.String),
		projectId: Schema.optional(Schema.String),
		name: Schema.optional(Schema.String),
	},
	success: Resources,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ assetType, projectId, name }) => {
				// An absent filter stays out of the query string.
				const query: ResourcesFilter = {}
				if (assetType !== undefined) query.assetType = assetType
				if (projectId !== undefined) query.projectId = projectId
				if (name !== undefined) query.name = name
				return Effect.mapError(client.integrations.gcpResources({ query }), toLoadFailure)
			}
		}),
	)
}
