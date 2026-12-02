import { Array as Arr, Option, Record as Rec } from "effect"
import { describe, expect, it } from "vitest"
import {
	BENCH_CLOUDFLARE_SERVICES,
	DEFAULT_BENCH_PARAMS,
	DURATION_SECONDS,
	generateBenchGraph,
} from "../../fixtures/service-map-bench-fixture"
import { effectUiHtml, foldkitHtml, parityDifference } from "../../parity/render"
import { computeNodePositions, DEFAULT_LAYOUT_CONFIG } from "../../service-map/graph/service-map-utils"
import { buildSourceGraph } from "../../service-map/map/graph"
import { serviceMapLoading } from "../../service-map/map/loading"
import * as ServiceMap from "../../service-map/map/service-map"
import { view } from "../../service-map/map/view"
import * as Canvas from "../../service-map/xyflow/canvas"
import { servicePanel } from "../../service-map/panel/service-panel"
import * as Tabs from "../../ui/tabs"
import { ServiceMapLoading } from "./MapLoading"
import { ServicePanel } from "./ServicePanel"
import { ServiceMapView } from "./ServiceMapView"

const bench = generateBenchGraph({ ...DEFAULT_BENCH_PARAMS, services: 8, edges: 12, rps: "med", seed: 3 })
const source = buildSourceGraph({
	edges: bench.edges,
	dbEdges: bench.dbEdges,
	serviceOverviews: bench.overviews,
	durationSeconds: DURATION_SECONDS,
	serviceWorkloads: bench.workloads,
	platforms: bench.platforms,
	runtimes: bench.runtimes,
	cloudflareServices: [...BENCH_CLOUDFLARE_SERVICES],
})

const step = (model: ServiceMap.Model, message: ServiceMap.Message) => ServiceMap.update(model, message).model

/** ELK answered, the pane has a size and every card is measured with both handles. */
const revealedOf = (model: ServiceMap.Model): ServiceMap.Model => {
	const positions = Rec.fromEntries(
		computeNodePositions([...model.graph.nodes], [...model.graph.edges], { ...DEFAULT_LAYOUT_CONFIG }),
	)
	const laid = step(
		model,
		ServiceMap.Message.SucceededElkLayout({ signature: model.graph.signature, positions }),
	)
	const sized = { ...laid, canvas: { ...laid.canvas, pane: { width: 1440, height: 800 } } }
	const handle = (type: "source" | "target", x: number) => ({
		type,
		position: type === "source" ? ("right" as const) : ("left" as const),
		x,
		y: 29.5,
		width: 2,
		height: 2,
	})
	return step(
		sized,
		ServiceMap.Message.GotCanvasMessage({
			message: Canvas.Message.MeasuredNodes({
				nodes: Arr.map(sized.graph.nodes, (node) => ({
					id: node.id,
					width: 220,
					height: 61,
					handles: [handle("target", -1), handle("source", 219)],
				})),
			}),
		}),
	)
}

const initial = ServiceMap.init(source, { minTrafficPct: 0, focus: Option.none() }).model
const revealed = revealedOf(initial)
const firstService = Option.getOrThrow(Arr.head(source.services))

const MAP_STATES: ReadonlyArray<readonly [string, ServiceMap.Model]> = [
	["laying out", initial],
	["revealed", { ...revealed, reducedMotion: false }],
	["reduced motion", revealed],
	["selected", step(revealed, ServiceMap.Message.ClickedNode({ nodeId: firstService }))],
	["focused", step(revealed, ServiceMap.Message.PickedFocusService({ serviceId: firstService }))],
	[
		"focused, hide rest",
		step(
			step(revealed, ServiceMap.Message.PickedFocusService({ serviceId: firstService })),
			ServiceMap.Message.ClickedToggleHideRest(),
		),
	],
	["traffic threshold", step(revealed, ServiceMap.Message.PickedTrafficThreshold({ value: "5" }))],
	["health colours", step(revealed, ServiceMap.Message.PickedColorMode({ value: "health" }))],
	["platform colours", step(revealed, ServiceMap.Message.PickedColorMode({ value: "platform" }))],
	["legend open", step(revealed, ServiceMap.Message.ChangedLegendOpen({ isOpen: true }))],
]

describe("service map kit parity", () => {
	it("draws the loading skeleton as the Foldkit one", async () => {
		expect(
			await parityDifference(
				(h) => serviceMapLoading(h),
				(h) => ServiceMapLoading(h),
			),
		).toBeNull()
	})

	it.each(MAP_STATES)("draws the map %s as the Foldkit one", async (_, model) => {
		expect(
			await parityDifference(
				(h) =>
					view(h, model, (message) => message, {
						detailPanel: (id) => h.div([h.Class("detail")], [id]),
						emptyState: h.p([], ["empty"]),
					}),
				(h) =>
					ServiceMapView(h, {
						model,
						onMessage: (message) => message,
						detailPanel: (id) => h.div.class("detail").children(id),
						emptyState: h.p("empty"),
					}),
			),
		).toBeNull()
	})

	it("draws the revealed map's cards, edges, toolbar and legend", async () => {
		const html = await effectUiHtml((h) =>
			ServiceMapView(h, {
				model: { ...revealed, reducedMotion: false },
				onMessage: (message) => message,
			}),
		)
		expect(html).toContain(`rf__node-${firstService}`)
		expect(html).toContain("rf__edge-")
		expect(html).toContain("Focus a service")
		expect(html).toContain("Scroll to zoom")
		expect(html).toContain("data-tracks")
	})

	it("draws a scene in place of the canvas as the Foldkit one", async () => {
		expect(
			await parityDifference(
				(h) =>
					view(h, initial, (message) => message, {
						renderScene: () => h.div([h.Class("scene")], []),
					}),
				(h) =>
					ServiceMapView(h, {
						model: initial,
						onMessage: (message) => message,
						renderScene: () => h.div.class("scene"),
					}),
			),
		).toBeNull()
	})

	const foldkitPanelHtml = (selected: "service" | "infrastructure" | null) => {
		const map = step(revealed, ServiceMap.Message.ClickedNode({ nodeId: firstService }))
		return foldkitHtml((h) =>
			servicePanel(h, {
				serviceId: firstService,
				map,
				overviews: bench.overviews,
				edges: bench.edges,
				dbEdges: bench.dbEdges,
				platform: undefined,
				durationSeconds: DURATION_SECONDS,
				serviceHref: (service: string) => `/services/${service}`,
				tracesHref: `/traces?services=${firstService}`,
				toMapMessage: (message: ServiceMap.Message) => message,
				...(selected !== null && {
					infrastructure: {
						tabs: Tabs.init({ idBase: 60, values: ["service", "infrastructure"], selected }),
						toTabsMessage: () => ServiceMap.Message.ClickedPane(),
						count: 2,
						content: () => [h.p([], ["infra"])],
					},
				}),
			}),
		)
	}

	const panelOf = (selected: "service" | "infrastructure" | null) => {
		const map = step(revealed, ServiceMap.Message.ClickedNode({ nodeId: firstService }))
		const common = {
			serviceId: firstService,
			map,
			overviews: bench.overviews,
			edges: bench.edges,
			dbEdges: bench.dbEdges,
			platform: undefined,
			durationSeconds: DURATION_SECONDS,
			serviceHref: (service: string) => `/services/${service}`,
			tracesHref: `/traces?services=${firstService}`,
			toMapMessage: (message: ServiceMap.Message) => message,
		}
		return parityDifference(
			(h) =>
				servicePanel(h, {
					...common,
					...(selected !== null && {
						infrastructure: {
							tabs: Tabs.init({ idBase: 60, values: ["service", "infrastructure"], selected }),
							toTabsMessage: () => ServiceMap.Message.ClickedPane(),
							count: 2,
							content: () => [h.p([], ["infra"])],
						},
					}),
				}),
			(h) =>
				ServicePanel(h, {
					...common,
					...(selected !== null && {
						infrastructure: {
							selected,
							onSelect: () => ServiceMap.Message.ClickedPane(),
							count: 2,
							content: () => [h.p("infra")],
						},
					}),
				}),
		)
	}

	it.each([null, "service", "infrastructure"] as const)(
		"draws the service panel (Infrastructure tab: %s) as the Foldkit one",
		async (selected) => {
			expect(await panelOf(selected)).toBeNull()
		},
	)

	// The Foldkit panel's HTML, kept as the baseline once its last user (Maple Local) moved off it.
	it.each([null, "service", "infrastructure"] as const)("freezes the Foldkit service panel (%s)", async (selected) => {
		await expect(await foldkitPanelHtml(selected)).toMatchFileSnapshot(`__parity__/service-panel-${selected ?? "none"}.html`)
	})
})
