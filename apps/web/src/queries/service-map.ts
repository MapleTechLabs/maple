// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The service map's reads: its window and the facets window, the environment facets, the bundle,
 * the Cloudflare and PlanetScale overlays, the two integration inventories, the selected database's
 * summary and branches, and the stored prefs. Reload invalidates `ServiceMapTag`, as the Foldkit page
 * refreshed those reads; the inventories are not page-refreshable.
 */
import { Query } from "effect/ui"
import { formatWarehouseDateTime, snapRangeForCache } from "@maple/query-client"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { readStored, Stored, type StoredKeys } from "@maple/views/service-map/map/state"
import {
	getPlanetScaleBranchStats,
	getServiceDbQuerySummary,
	getServiceMapBundle,
	getServiceMapCloudflare,
	getServiceMapPlanetScale,
} from "@maple/web-data/warehouse/service-map"
import { Number as Num, Array as Arr, Clock, Effect, Schema } from "effect"
import { loadServicesFacets } from "./overview"
import { resolveWindow, TimeWindow } from "../data/time-range"
import { MapleApiV2Client, MapleInternalApiClient } from "../platform/api-clients"
import {
	BranchStatsBox,
	CloudflareStatsBox,
	DbSummaryBox,
	HyperdriveConfig,
	MapBundleBox,
	PlanetScaleDatabase,
	PlanetScaleStatsBox,
} from "../pages/service-map/data"
import { warehouseRead } from "./warehouse"

/** Reload's reads: the facets, the bundle, the overlays and the selected database's. */
export const ServiceMapTag = Query.Tag("service-map")
/** The facets alone, which their Try again asks again. */
export const ServiceMapFacetsTag = Query.Tag("service-map-facets")

const FACETS_RANGE_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)

export const MapWindows = Schema.Struct({
	window: TimeWindow,
	facetsWindow: TimeWindow,
	nowMs: Schema.Number,
})
export type MapWindows = typeof MapWindows.Type

/**
 * The map's window (snapped on entry, against the real clock after a Reload) and the environment
 * dropdown's fixed 24 h facets window, snapped to the cache grid, at one clock read.
 */
export class ResolveServiceMapWindow extends Query.Service<ResolveServiceMapWindow>()(
	"maple/ResolveServiceMapWindow",
	{
		args: {
			startTime: Schema.optional(Schema.String),
			endTime: Schema.optional(Schema.String),
			preset: Schema.String,
			timeZone: Schema.String,
			refreshVersion: Schema.Number,
		},
		success: MapWindows,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({
			window: resolveWindow(
				{ startTime, endTime, preset, snap: refreshVersion === 0, timeZone },
				nowMs,
			),
			facetsWindow: snapRangeForCache({
				startTime: formatWarehouseDateTime(Num.subtract(nowMs, FACETS_RANGE_MS)),
				endTime: formatWarehouseDateTime(nowMs),
			}),
			nowMs,
		})),
	)
}

/** The environment names over the 24 h facets window; read again once the page reloaded. */
export class GetServiceMapFacets extends Query.Service<GetServiceMapFacets>()("maple/GetServiceMapFacets", {
	args: { orgId: Schema.String, window: TimeWindow, refresh: Schema.Boolean },
	success: Schema.Array(Schema.String),
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [ServiceMapFacetsTag],
}) {
	static readonly layer = this.toLayer(({ orgId, window, refresh }) =>
		loadServicesFacets(orgId, window, refresh).pipe(
			Effect.mapBoth({
				onSuccess: ({ data }) => Arr.map(data.environments, (environment) => environment.name),
				onFailure: toLoadFailure,
			}),
		),
	)
}

/** `GetServiceMapInput`: the window, scoped to one environment unless "All environments". */
export const MapInput = Schema.Struct({
	startTime: Schema.String,
	endTime: Schema.String,
	deploymentEnv: Schema.optional(Schema.String),
})
export type MapInput = typeof MapInput.Type

const READ = { error: LoadFailure, staleTime: "30 seconds", tags: [ServiceMapTag] } as const

export class GetServiceMapBundle extends Query.Service<GetServiceMapBundle>()("maple/GetServiceMapBundle", {
	...READ,
	args: { orgId: Schema.String, input: MapInput },
	success: Schema.instanceOf(MapBundleBox),
}) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(
			Effect.map(getServiceMapBundle({ data: input }), (bundle) => new MapBundleBox(bundle, input)),
		),
	)
}

/** Cloudflare and PlanetScale metrics carry no environment: one env-less window for both. */
export class GetServiceMapCloudflare extends Query.Service<GetServiceMapCloudflare>()(
	"maple/GetServiceMapCloudflare",
	{
		...READ,
		args: { orgId: Schema.String, window: TimeWindow },
		success: Schema.instanceOf(CloudflareStatsBox),
	},
) {
	static readonly layer = this.toLayer(({ window }) =>
		warehouseRead(
			Effect.map(getServiceMapCloudflare({ data: window }), (stats) => new CloudflareStatsBox(stats)),
		),
	)
}

export class GetServiceMapPlanetScale extends Query.Service<GetServiceMapPlanetScale>()(
	"maple/GetServiceMapPlanetScale",
	{
		...READ,
		args: { orgId: Schema.String, window: TimeWindow },
		success: Schema.instanceOf(PlanetScaleStatsBox),
	},
) {
	static readonly layer = this.toLayer(({ window }) =>
		warehouseRead(
			Effect.map(getServiceMapPlanetScale({ data: window }), (stats) => new PlanetScaleStatsBox(stats)),
		),
	)
}

const INVENTORY = { error: LoadFailure, staleTime: "5 minutes" } as const

/** `planetscaleIntegration.databases`, keyed by name for the map's PlanetScale overlay. */
export class ListPlanetScaleInventory extends Query.Service<ListPlanetScaleInventory>()(
	"maple/ServiceMapPlanetScaleInventory",
	{ ...INVENTORY, args: { orgId: Schema.String }, success: Schema.Array(PlanetScaleDatabase) },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return () =>
				Effect.mapBoth(client.planetscaleIntegration.databases(), {
					onFailure: toLoadFailure,
					onSuccess: (response) =>
						Arr.map(response.databases, (db) => ({
							name: db.name,
							kind: db.kind,
							branchCount: db.branches.length,
							branches: Arr.map(db.branches, (branch) => ({
								name: branch.name,
								production: branch.production,
								ready: branch.ready,
							})),
						})),
				})
		}),
	)
}

/** `integrations.cloudflareHyperdrives`, as `HyperdriveConfigInput`. */
export class ListCloudflareHyperdrives extends Query.Service<ListCloudflareHyperdrives>()(
	"maple/ServiceMapCloudflareHyperdrives",
	{ ...INVENTORY, args: { orgId: Schema.String }, success: Schema.Array(HyperdriveConfig) },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return () =>
				Effect.mapBoth(client.integrations.cloudflareHyperdrives(), {
					onFailure: toLoadFailure,
					onSuccess: (response) =>
						Arr.map(response.configs, (config) => ({
							id: config.id,
							name: config.name,
							originHost: config.originHost,
							originPort: config.originPort,
							originScheme: config.originScheme,
							originDatabase: config.originDatabase,
							originUser: config.originUser,
						})),
				})
		}),
	)
}

/** `getServiceDbQuerySummary`'s input as the database panel builds it. */
export const DbSummaryInput = Schema.Struct({
	dbSystem: Schema.String,
	dbNamespace: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	deploymentEnv: Schema.optional(Schema.String),
	bucketSeconds: Schema.Number,
	topN: Schema.Number,
})
export type DbSummaryInput = typeof DbSummaryInput.Type

export class GetServiceDbSummary extends Query.Service<GetServiceDbSummary>()("maple/GetServiceDbSummary", {
	...READ,
	args: { orgId: Schema.String, input: DbSummaryInput },
	success: Schema.instanceOf(DbSummaryBox),
}) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(
			Effect.map(getServiceDbQuerySummary({ data: input }), (summary) => new DbSummaryBox(summary)),
		),
	)
}

export const BranchStatsInput = Schema.Struct({
	database: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
})
export type BranchStatsInput = typeof BranchStatsInput.Type

export class GetPlanetScaleBranchStats extends Query.Service<GetPlanetScaleBranchStats>()(
	"maple/ServiceMapPlanetScaleBranchStats",
	{
		...READ,
		args: { orgId: Schema.String, input: BranchStatsInput },
		success: Schema.instanceOf(BranchStatsBox),
	},
) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(
			Effect.map(getPlanetScaleBranchStats({ data: input }), (stats) => new BranchStatsBox(stats)),
		),
	)
}

export const storedKeys = (orgId: string): StoredKeys => ({
	layout: `maple.service-map.layout.${orgId}`,
	prefs: `maple.service-map.view-prefs.${orgId}`,
})

/** The map's stored prefs and per-layout drags and cameras (localStorage), read once per org. */
export class ReadServiceMapStored extends Query.Service<ReadServiceMapStored>()(
	"maple/ReadServiceMapStored",
	{
		args: { orgId: Schema.String },
		success: Stored,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(({ orgId }) => Effect.sync(() => readStored(storedKeys(orgId))))
}
