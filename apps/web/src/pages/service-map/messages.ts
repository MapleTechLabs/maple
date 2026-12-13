// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/service-map`'s messages, and the Commands that answer with them. */
import { DeploymentsTag } from "../../queries/deployments"
import { Command, Component, UiSchema } from "effect/ui"
import { ApplyWorldOpsRequest, WorldDocument, WorldOp } from "@maple/domain/http"
import * as Chart from "@maple/views/charts/chart"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { SourceGraphSchema } from "@maple/views/service-map/map/graph"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import { saveStoredLayout, saveStoredPrefs, Stored } from "@maple/views/service-map/map/state"
import { Effect, Result, Schema } from "effect"
import { Applied, BatchOutcome, Conflicted, Rejected } from "./model/factory/edits"
import * as Scene3d from "./model/scene3d"
import * as Tiles from "./model/tiles/update"
import { MapleInternalApiClient } from "../../platform/api-clients"
import { TimeSearchPatch } from "../../kit/TimeRangePicker"
import { ServiceMapFacetsTag, ServiceMapTag, storedKeys } from "../../queries/service-map"

export const MapView = Schema.Literals(["2d", "3d", "tiles"])

export const ServiceMapMessage = UiSchema.TaggedEnum({
	/** The URL's search now: its focus reaches the map, a switch to 3D starts the viewport over. */
	ReadRoute: { href: Schema.String },
	/** The reads the graph is built from settled anew (and the stored prefs, the first time). */
	ReadSource: { source: SourceGraphSchema, stored: Stored },
	GotMapMessage: { message: ServiceMap.Message },
	GotScene3dMessage: { message: Scene3d.Message },
	GotTilesMessage: { message: Tiles.Message },
	GotChartMessage: { chart: Schema.Literals(["volume", "latency"]), message: Chart.Message },
	/** The org's world for the 3D viewport; dropped when it answers for another org. */
	CompletedLoadWorld: { orgId: Schema.String, result: Schema.Result(WorldDocument, LoadFailure) },
	CompletedSaveWorld: {
		orgId: Schema.String,
		batch: Schema.Number,
		result: Schema.Result(BatchOutcome, LoadFailure),
	},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedRetryFacets: {},
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	PickedEnvironment: { value: Schema.String },
	ClickedView: { view: MapView },
	/** The service panel's Service / Infrastructure tabs. */
	PickedServiceTab: { value: Schema.String },
	/** An arrow key moved focus in the 3D perspective toggle. */
	CompletedFocusPerspective: {},
})
export type ServiceMapMessage = typeof ServiceMapMessage.Type

/** How long Reload shows its spinner. */
export const CompleteServiceMapReloadSpin = Command.make(
	"service-map/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), ServiceMapMessage.CompletedReloadSpin({ version })),
)

/** The prefs and the per-layout drags and cameras, to localStorage. */
export const SaveServiceMapStored = Command.make(
	"service-map/SaveStored",
	{ args: { orgId: Schema.String, stored: Stored } },
	({ orgId, stored }) =>
		Effect.all([
			saveStoredPrefs(storedKeys(orgId), stored.prefs),
			saveStoredLayout(storedKeys(orgId), stored.snapshots),
		]).pipe(Effect.as(Component.noop)),
)

/** Reload: the facets, bundle, overlays and the selected database's reads, past the cache. */
export class RefreshServiceMap extends Command.Service<RefreshServiceMap>()("service-map/Refresh", {
	invalidates: () => [ServiceMapTag, ServiceMapFacetsTag, DeploymentsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The facets' Try again. */
export class RetryServiceMapFacets extends Command.Service<RetryServiceMapFacets>()(
	"service-map/RetryFacets",
	{
		invalidates: () => [ServiceMapFacetsTag],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The org's shared factory world, for the 3D viewport. */
export class LoadServiceMapWorld extends Command.Service<LoadServiceMapWorld>()("service-map/LoadWorld", {
	args: { orgId: Schema.String },
	success: ServiceMapMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ orgId }) =>
				client.serviceMapWorld.get().pipe(
					Effect.match({
						onSuccess: (world) =>
							ServiceMapMessage.CompletedLoadWorld({ orgId, result: Result.succeed(world) }),
						onFailure: (error) =>
							ServiceMapMessage.CompletedLoadWorld({
								orgId,
								result: Result.fail(toLoadFailure(error)),
							}),
					}),
				)
		}),
	)
}

/**
 * One batch of world edits. A revision conflict is an outcome, not a failure: the viewport adopts
 * the stored rows and keeps the rest of its edits. A batch the server (or the request's own
 * validation) refuses for good is `Rejected`, so it never blocks the saves after it.
 */
export class SaveServiceMapWorld extends Command.Service<SaveServiceMapWorld>()("service-map/SaveWorld", {
	args: { orgId: Schema.String, batch: Schema.Number, ops: Schema.Array(WorldOp) },
	success: ServiceMapMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			const settle = (orgId: string, batch: number, result: Result.Result<BatchOutcome, LoadFailure>) =>
				ServiceMapMessage.CompletedSaveWorld({ orgId, batch, result })
			return ({ orgId, batch, ops }) =>
				Schema.decodeEffect(ApplyWorldOpsRequest)({ ops }).pipe(
					Effect.matchEffect({
						onFailure: (error) =>
							Effect.succeed<BatchOutcome>(Rejected.make({ message: error.message })),
						onSuccess: (payload) =>
							client.serviceMapWorld.apply({ payload }).pipe(
								Effect.map((response): BatchOutcome => Applied.make({ response })),
								Effect.catchTags({
									"@maple/http/service-map-world/WorldConflictError": (conflict) =>
										Effect.succeed<BatchOutcome>(Conflicted.make({ conflict })),
									"@maple/http/service-map-world/WorldInvalidOpsError": (error) =>
										Effect.succeed<BatchOutcome>(
											Rejected.make({ message: error.message }),
										),
								}),
							),
					}),
					Effect.match({
						onSuccess: (outcome) => settle(orgId, batch, Result.succeed(outcome)),
						onFailure: (error) => settle(orgId, batch, Result.fail(toLoadFailure(error))),
					}),
				)
		}),
	)
}
