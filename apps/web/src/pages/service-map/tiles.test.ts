// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The tile landscape through the page, as the Foldkit `tiles` scene tests drove it: the board laid
// out for the live map, picks, a joining service, the namespace pin, and a name plate's click.
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { TrackResizeDrag } from "@maple/views/kit/Resizable"
import { Array as Arr, Effect, Option, Order, Record as Rec, type Scope } from "effect"
import { describe, expect, it, test } from "vitest"
import * as Tiles from "./model/tiles/update"
import { CloudflareStatsBox, MapBundleBox, PlanetScaleStatsBox } from "./data"
import { NO_INPUTS, scopedRows, sourceGraphOf } from "./derive"
import { FIXTURE_STORED, serviceMapFixtureProps } from "./fixtures"
import { ServiceMapMessage as Msg } from "./messages"
import { ORG, run as runModel, selectedOf } from "./scene3d-fixtures"
import { MountTilesScene, WatchSceneTheme, WatchTilesClock } from "./SceneMounts"
import { ServiceMapPageNoDeps } from "./ServiceMapPage"
import { type Bundle, MAP_FACETS_WINDOW, MAP_NOW, MAP_WINDOW } from "./states"
import { init, type ServiceMapModel } from "./update"

const CLOCK = { hour: 10.5, day: 80, isSouthern: false }
const TILES = { view: "tiles" } as const

const overview = (serviceName: string): Bundle["overview"][number] => ({
	serviceName,
	serviceNamespace: "",
	environment: "production",
	commits: [],
	p50LatencyMs: 10,
	p95LatencyMs: 20,
	p99LatencyMs: 30,
	errorRate: 0,
	throughput: 1,
	tracedThroughput: 1,
	hasSampling: false,
	samplingWeight: 1,
	spanCount: 100,
})

const edge = (sourceService: string, targetService: string): Bundle["edges"][number] => ({
	sourceService,
	targetService,
	callCount: 120,
	estimatedCallCount: 120,
	errorCount: 0,
	errorRate: 0,
	avgDurationMs: 12,
	maxDurationMs: 40,
	hasSampling: false,
	samplingWeight: 1,
})

const bundle = (services: ReadonlyArray<string>, edges: Bundle["edges"]): Bundle => ({
	edges,
	dbEdges: [],
	dbEdgesTimedOut: false,
	overview: Arr.map(services, overview),
	platforms: [],
	workloads: [],
	runtimes: [],
})

const TWO = bundle(["checkout", "payments"], [edge("checkout", "payments")])

/** The graph's reads settled on `value`, as the source Subscription reports them. */
const readSource = (value: Bundle, pinnedNamespace: string | null = null) => {
	const rows = Option.getOrThrow(Option.fromNullishOr(scopedRows(value, pinnedNamespace)))
	return Msg.ReadSource({
		source: sourceGraphOf({ ...NO_INPUTS, bundle: value }, rows, MAP_WINDOW),
		stored: FIXTURE_STORED,
	})
}

/** `/service-map?view=tiles` with a two-service map. */
const loaded = (): ServiceMapModel => runModel(init(TILES), [readSource(TWO)], TILES)

const tiles = (message: Tiles.Message) => Msg.GotTilesMessage({ message })
const cellIds = (model: ServiceMapModel) => Arr.sort(Rec.keys(model.tiles.cells), Order.String)

describe("service map tiles", () => {
	test("the board is laid out for the live map as soon as the map is in", () => {
		expect(cellIds(loaded())).toEqual(["checkout", "payments"])
	})

	test("a picked tile becomes the map's selection, and a miss clears it", () => {
		const picked = runModel(loaded(), [tiles(Tiles.Message.PickedNode({ nodeId: "payments" }))], TILES)
		expect(selectedOf(picked)).toEqual(Option.some("payments"))
		const cleared = runModel(picked, [tiles(Tiles.Message.PickedNode({ nodeId: null }))], TILES)
		expect(selectedOf(cleared)).toEqual(Option.none())
	})

	test("a service that joins the map gets a tile on the refresh, the rest keep theirs", () => {
		const before = loaded()
		const after = runModel(
			before,
			[
				readSource(
					bundle(
						["checkout", "payments", "ledger"],
						[edge("checkout", "payments"), edge("payments", "ledger")],
					),
				),
			],
			TILES,
		)
		expect(after.tiles.cells["checkout"]).toEqual(before.tiles.cells["checkout"])
		expect(after.tiles.cells["payments"]).toEqual(before.tiles.cells["payments"])
		expect(after.tiles.cells["ledger"]).toBeDefined()
	})

	test("pinning a namespace lays the board out for the services left on the map", () => {
		const pinned = runModel(loaded(), [readSource(TWO, "billing")], TILES)
		const onMap = Option.match(pinned.map, {
			onNone: () => [],
			onSome: (map) => Arr.map(map.graph.nodes, (node) => node.id),
		})
		expect(onMap).not.toContain("checkout")
		expect(cellIds(pinned)).toEqual(Arr.sort(onMap, Order.String))
	})
})

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

describe("service map tiles drawn", () => {
	it("the landscape replaces the canvas, and a name plate opens the service panel", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ServiceMapPageNoDeps, serviceMapFixtureProps(ORG, TILES))
					s.given(loaded())
					s.loaded("windows", {
						window: MAP_WINDOW,
						facetsWindow: MAP_FACETS_WINDOW,
						nowMs: MAP_NOW,
					})
						.loaded("facets", ["production"])
						.loaded(
							"bundle",
							new MapBundleBox(TWO, { ...MAP_WINDOW, deploymentEnv: "production" }),
						)
						.loaded("cloudflare", new CloudflareStatsBox({ services: [] }))
						.loaded("planetscaleStats", new PlanetScaleStatsBox({ databases: [] }))
						.loaded("planetscaleInventory", [])
						.loaded("hyperdrives", [])
						.loaded("stored", FIXTURE_STORED)
						.loaded("presence", { traces: { status: "present", lastSeenMs: MAP_NOW } })
						.loaded("chartRuntime", {})
						.loaded("themeColors", {})
					s.expectMount(TrackResizeDrag({ orientation: "horizontal" }))
					s.mounted(WatchTilesClock, Tiles.Message.TickedClock({ clock: CLOCK }))
					s.mounted(WatchSceneTheme, { _tag: "ResolvedTheme", isDark: false })
					s.mounted(MountTilesScene, Tiles.Message.HoveredCell({ cell: null }))
					const plate = HtmlLocator.role("button", { name: "payments" })
					s.expect(HtmlLocator.role("region", { name: "Service map landscape" })).toExist()
					s.expect(plate).toHaveAttribute("aria-pressed", "false")
					s.click(plate)
					s.expect(plate).toHaveAttribute("aria-pressed", "true")
				}),
			),
		).resolves.toBeUndefined())
})
