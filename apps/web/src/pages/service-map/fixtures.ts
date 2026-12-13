// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { ReadTopology } from "../../queries/deployments"
import { fleetDeployment } from "../../lab/deployments-fixture"
/** The service map on fixture data, for its tests and lab entries: no API, no writes. */
import { toLoadFailure } from "@maple/views/data/load-failure"
import { computeNodePositions, DEFAULT_LAYOUT_CONFIG } from "@maple/views/service-map/graph/service-map-utils"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import type { Stored } from "@maple/views/service-map/map/state"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { WorldDocument } from "@maple/domain/http"
import { Array as Arr, Effect, Layer, Option, Record as Rec, Result, Stream } from "effect"
import { ServiceMapSearch } from "../../route/search"
import { appRequestsLayer } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import {
	GetPlanetScaleBranchStats,
	GetServiceDbSummary,
	GetServiceMapBundle,
	GetServiceMapCloudflare,
	GetServiceMapFacets,
	GetServiceMapPlanetScale,
	ListCloudflareHyperdrives,
	ListPlanetScaleInventory,
	ReadServiceMapStored,
	ResolveServiceMapWindow,
} from "../../queries/service-map"
import { ReadSessionGrants } from "../../queries/session-grants"
import { ReadSignalPresence } from "../../queries/users"
import { silentRequests } from "../metrics/fixtures"
import { CloudflareStatsBox, DbSummaryBox, MapBundleBox, PlanetScaleStatsBox } from "./data"
import { NO_INPUTS, scopedRows, sourceGraphOf } from "./derive"
import {
	LoadServiceMapWorld,
	RefreshServiceMap,
	RetryServiceMapFacets,
	SaveServiceMapWorld,
	ServiceMapMessage,
} from "./messages"
import { MAP_FACETS_WINDOW, MAP_NOW, MAP_WINDOW, type MapAnswers } from "./states"
import {
	init,
	readSource,
	type ServiceMapModel,
	type Step,
	type StepContext,
	syncTiles,
	withMapStep,
} from "./update"

export const FIXTURE_STORED: Stored = { prefs: { minTrafficPct: 0, collapsedNamespaces: [] }, snapshots: [] }

const failure = toLoadFailure(new Error("The warehouse is unavailable"))

const out = Effect.never

/** A read answered with `value`, failed, or still out. */
const answered = <A, B>(value: A | "failed" | "pending" | undefined, wrap: (value: A) => B) =>
	value === undefined || value === "pending"
		? out
		: value === "failed"
			? Effect.fail(failure)
			: Effect.succeed(wrap(value))

/** The map's reads answered as `answers` says, the chart environment ready, writes dropped. */
const mapData = (answers: MapAnswers) =>
	Layer.mergeAll(
		ResolveServiceMapWindow.toLayer(() =>
			Effect.succeed({ window: MAP_WINDOW, facetsWindow: MAP_FACETS_WINDOW, nowMs: MAP_NOW }),
		),
		GetServiceMapFacets.toLayer(() => answered(answers.facets, (facets) => facets)),
		ReadTopology.toLayer(() => Effect.succeed([fleetDeployment(MAP_NOW)])),
		GetServiceMapBundle.toLayer(({ input }) =>
			answered(answers.bundle, (bundle) => new MapBundleBox(bundle, input)),
		),
		GetServiceMapCloudflare.toLayer(() => Effect.succeed(new CloudflareStatsBox({ services: [] }))),
		GetServiceMapPlanetScale.toLayer(() => Effect.succeed(new PlanetScaleStatsBox({ databases: [] }))),
		ListPlanetScaleInventory.toLayer(() => Effect.succeed([])),
		ListCloudflareHyperdrives.toLayer(() => Effect.succeed([])),
		ReadServiceMapStored.toLayer(() => Effect.succeed(FIXTURE_STORED)),
		GetServiceDbSummary.toLayer(() =>
			answered(answers.dbSummary, (summary) => new DbSummaryBox(summary)),
		),
		GetPlanetScaleBranchStats.toLayer(() => out),
		ReadSignalPresence.toLayer(() =>
			answers.presence === undefined ? out : Effect.succeed(answers.presence),
		),
		ReadSessionGrants.toLayer(() => Effect.succeed(null)),
		LoadChartRuntime.toLayer(() => (answers.isChartReady === true ? Effect.succeed({}) : out)),
		ReadThemeColors.toLayer(() => Stream.make({})),
		RefreshServiceMap.toLayer(() => Effect.void),
		RetryServiceMapFacets.toLayer(() => Effect.void),
		// An empty shared world, so the 3D canvas draws (it waits for the world).
		LoadServiceMapWorld.toLayer(({ orgId }) =>
			Effect.succeed(
				ServiceMapMessage.CompletedLoadWorld({
					orgId,
					result: Result.succeed(new WorldDocument({ schemaVersion: 1, entities: [] })),
				}),
			),
		),
		SaveServiceMapWorld.toLayer(() => out),
	)

/** Every service the page needs, app requests dropped. */
export const serviceMapFixtureLayer = (answers: MapAnswers) =>
	Layer.mergeAll(mapData(answers), silentRequests)

/** The page's reads with the real app requests, for the shell lab's island. */
export const serviceMapIslandLayers = (answers: MapAnswers) =>
	[mapData(answers), ...appRequestsLayer] as const

/** The page's props on `search`, in `orgId` at UTC, on a desktop viewport. */
export const serviceMapFixtureProps = (
	orgId: string,
	search: typeof ServiceMapSearch.Type,
	pinnedNamespace: string | null = null,
) => ({
	search,
	context: { ...fixtureNativeContext({ orgId, timeZone: "UTC" }), pinnedNamespace },
	media: DESKTOP_MEDIA,
})

const toMapStep = (model: ServiceMapModel, message: ServiceMap.Message, context: StepContext): Step =>
	Option.match(model.map, {
		onNone: () => ({ model, commands: [] }),
		onSome: (map) => withMapStep(model, ServiceMap.update(map, message), context),
	})

/** ELK answers with the synchronous layout; the pane has a size and every card is measured. */
const revealed = (model: ServiceMapModel, context: StepContext): ServiceMapModel =>
	Option.match(model.map, {
		onNone: () => model,
		onSome: (map) => {
			const positions = Rec.fromEntries(
				computeNodePositions([...map.graph.nodes], [...map.graph.edges], {
					...DEFAULT_LAYOUT_CONFIG,
				}),
			)
			const laid = toMapStep(
				model,
				ServiceMap.Message.SucceededElkLayout({ signature: map.graph.signature, positions }),
				context,
			).model
			const sized = Option.match(laid.map, {
				onNone: () => laid,
				onSome: (current) => ({
					...laid,
					map: Option.some({
						...current,
						canvas: { ...current.canvas, pane: { width: 1440, height: 800 } },
					}),
				}),
			})
			const nodes = Option.match(sized.map, {
				onNone: () => [],
				onSome: (current) => current.graph.nodes,
			})
			const measured = Canvas.Message.MeasuredNodes({
				nodes: Arr.map(nodes, (node) => ({ id: node.id, width: 220, height: 61, handles: [] })),
			})
			return toMapStep(sized, ServiceMap.Message.GotCanvasMessage({ message: measured }), context).model
		},
	})

/**
 * The page's Model in a fixture state, through its own steps: the map built from the bundle, laid
 * out and measured as the baselines did it, then the selection and the panel tab.
 */
export const serviceMapFixtureModel = (answers: MapAnswers, orgId: string): ServiceMapModel => {
	const search = answers.search ?? {}
	const context: StepContext = { orgId, search }
	const entered = init(search)
	const bundle = typeof answers.bundle === "object" ? answers.bundle : null
	const rows = scopedRows(bundle, answers.pinnedNamespace ?? null)
	if (rows === null) return entered
	const inputs = { ...NO_INPUTS, bundle }
	const built = readSource(entered, sourceGraphOf(inputs, rows, MAP_WINDOW), FIXTURE_STORED, context).model
	const laid = answers.isRevealed === true ? revealed(built, context) : built
	const selected =
		answers.selected === undefined
			? laid
			: toMapStep(laid, ServiceMap.Message.PickedNode({ nodeId: answers.selected }), context).model
	const tabbed =
		answers.isInfrastructureTab === true ? { ...selected, serviceTab: "infrastructure" } : selected
	// The page lays the tile board out after every step.
	return syncTiles({ model: tabbed, commands: [] }).model
}
