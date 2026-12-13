import type { MapInput } from "../../queries/service-map"
import type {
	getPlanetScaleBranchStats,
	getServiceDbQuerySummary,
	getServiceMapBundle,
	getServiceMapCloudflare,
	getServiceMapPlanetScale,
} from "@maple/web-data/warehouse/service-map"
import { type Effect, Schema } from "effect"

// The service map's reads, as the warehouse answers them. They feed `buildFlowElements` unchanged,
// so they stay the web-data shapes rather than re-declared Schemas.

export type MapBundle = Effect.Success<ReturnType<typeof getServiceMapBundle>>
export type CloudflareStats = Effect.Success<ReturnType<typeof getServiceMapCloudflare>>
export type PlanetScaleStats = Effect.Success<ReturnType<typeof getServiceMapPlanetScale>>
export type DbSummary = Effect.Success<ReturnType<typeof getServiceDbQuerySummary>>
export type BranchStats = Effect.Success<ReturnType<typeof getPlanetScaleBranchStats>>

// Boxed for the queries' `success` Schemas, as the Foldkit Model boxed them: opaque values.

export class MapBundleBox {
	// The canvas retains its previous bundle while a different window or environment loads.
	constructor(
		readonly value: MapBundle,
		readonly input: MapInput,
	) {}
}
export class CloudflareStatsBox {
	constructor(readonly value: CloudflareStats) {}
}
export class PlanetScaleStatsBox {
	constructor(readonly value: PlanetScaleStats) {}
}
export class DbSummaryBox {
	constructor(readonly value: DbSummary) {}
}
export class BranchStatsBox {
	constructor(readonly value: BranchStats) {}
}

/** `planetscaleIntegration.databases`, as the map keys it (lowercased name → identity). */
export const PlanetScaleDatabase = Schema.Struct({
	name: Schema.String,
	kind: Schema.String,
	branchCount: Schema.Number,
	branches: Schema.Array(
		Schema.Struct({ name: Schema.String, production: Schema.Boolean, ready: Schema.Boolean }),
	),
})
export type PlanetScaleDatabase = typeof PlanetScaleDatabase.Type

/** `integrations.cloudflareHyperdrives`, as `HyperdriveConfigInput`. */
export const HyperdriveConfig = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	originHost: Schema.NullOr(Schema.String),
	originPort: Schema.NullOr(Schema.Number),
	originScheme: Schema.String,
	originDatabase: Schema.String,
	originUser: Schema.NullOr(Schema.String),
})
export type HyperdriveConfig = typeof HyperdriveConfig.Type
