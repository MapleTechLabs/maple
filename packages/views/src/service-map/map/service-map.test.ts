import { computeNodePositions, DEFAULT_LAYOUT_CONFIG } from "../graph/service-map-utils"
import {
	BENCH_CLOUDFLARE_SERVICES,
	DEFAULT_BENCH_PARAMS,
	DURATION_SECONDS,
	generateBenchGraph,
} from "../../fixtures/service-map-bench-fixture"
import { Option, Array as Arr, Record as Rec } from "effect"
import { describe, expect, test } from "vitest"
import * as Canvas from "../xyflow/canvas"
import { buildSourceGraph } from "./graph"
import * as ServiceMap from "./service-map"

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
const initial = ServiceMap.init(source, { minTrafficPct: 0, focus: Option.none() })
const signature = initial.model.graph.signature
const elkPositions = Rec.fromEntries(
	computeNodePositions([...initial.model.graph.nodes], [...initial.model.graph.edges], {
		...DEFAULT_LAYOUT_CONFIG,
	}),
)

const update = ServiceMap.update
/** ELK answered and the pane has a size; the canvas Mount has not measured the cards yet. */
const revealed: ServiceMap.Model = (() => {
	const model = update(
		initial.model,
		ServiceMap.Message.SucceededElkLayout({ signature, positions: elkPositions }),
	).model
	return { ...model, canvas: { ...model.canvas, pane: { width: 1440, height: 800 } } }
})()

const select = (model: ServiceMap.Model, nodeId: string) =>
	update(model, ServiceMap.Message.ClickedNode({ nodeId }))

const canvas = (message: Canvas.Message) => ServiceMap.Message.GotCanvasMessage({ message })

describe("service map selection", () => {
	test("a click selects a node, clicking it again or the pane clears it, another click moves it", () => {
		const selected = select(revealed, "svc-002").model
		expect(selected.selectedId).toEqual(Option.some("svc-002"))
		expect(select(selected, "svc-002").model.selectedId).toEqual(Option.none())
		expect(select(selected, "svc-004").model.selectedId).toEqual(Option.some("svc-004"))
		expect(update(selected, ServiceMap.Message.ClickedPane()).model.selectedId).toEqual(Option.none())
	})

	test("with the traffic filter off, a selection neither re-keys the layout nor re-runs ELK", () => {
		const next = select(revealed, "svc-002")
		expect(next.model.graph.signature).toBe(revealed.graph.signature)
		expect(next.effects ?? []).toHaveLength(0)
	})
})

describe("service map layout", () => {
	test("the map stays unrevealed until a layout for the current graph lands", () => {
		expect(initial.model.revealed).toBe(false)
		const stale = update(
			initial.model,
			ServiceMap.Message.SucceededElkLayout({ signature: "stale", positions: elkPositions }),
		)
		expect(stale.model.revealed).toBe(false)
	})

	test("the grace period reveals the synchronous layout, and ELK's answer replaces it", () => {
		const fallback = update(initial.model, ServiceMap.Message.ElapsedLayoutGrace({ signature })).model
		expect(fallback.layout.status).toBe("fallback")
		expect(fallback.revealed).toBe(true)
		const ready = update(
			fallback,
			ServiceMap.Message.SucceededElkLayout({ signature, positions: elkPositions }),
		).model
		expect(ready.layout.status).toBe("ready")
		const late = update(ready, ServiceMap.Message.ElapsedLayoutGrace({ signature })).model
		expect(late.layout).toBe(ready.layout)
	})

	test("a new signature keeps its bridge on screen for a painted frame before ELK's answer lands", () => {
		const start = ServiceMap.init(groupedSource, { minTrafficPct: 0, focus: Option.none() }).model
		const shown = update(
			start,
			ServiceMap.Message.SucceededElkLayout({
				signature: start.graph.signature,
				positions: Rec.fromEntries(
					computeNodePositions([...start.graph.nodes], [...start.graph.edges], {
						...DEFAULT_LAYOUT_CONFIG,
					}),
				),
			}),
		).model
		const collapsed = update(
			shown,
			ServiceMap.Message.ClickedCollapseNamespace({ namespace: "payments" }),
		).model
		expect(Option.map(collapsed.bridge, (bridge) => bridge.signature)).toEqual(
			Option.some(collapsed.graph.signature),
		)
		const elk = { signature: collapsed.graph.signature, positions: { "nsagg:payments": { x: 1, y: 2 } } }
		const held = update(collapsed, ServiceMap.Message.SucceededElkLayout(elk)).model
		expect(held.layout.status).toBe("pending")
		const painted = update(held, ServiceMap.Message.PaintedBridge({ signature: elk.signature })).model
		expect(painted.layout.status).toBe("ready")
		expect(painted.positions["nsagg:payments"]).toEqual({ x: 1, y: 2 })
	})
})

describe("service map drags and camera", () => {
	test("a finished drag moves the node and is saved under the live signature", () => {
		const dragging = update(
			revealed,
			canvas(Canvas.Message.DraggedNode({ id: "svc-002", position: { x: 5, y: 6 } })),
		).model
		expect(dragging.positions["svc-002"]).toEqual({ x: 5, y: 6 })
		expect(dragging.snapshots).toHaveLength(0)
		const dropped = update(
			dragging,
			canvas(Canvas.Message.EndedNodeDrag({ id: "svc-002", position: { x: 7, y: 8 } })),
		).model
		expect(dropped.positions["svc-002"]).toEqual({ x: 7, y: 8 })
		expect(dropped.snapshots[0]?.signature).toBe(signature)
		expect(dropped.snapshots[0]?.positions["svc-002"]).toEqual({ x: 7, y: 8 })
	})

	test("Re-sort drops the saved arrangement and snaps back to the layout", () => {
		const dropped = update(
			revealed,
			canvas(Canvas.Message.EndedNodeDrag({ id: "svc-002", position: { x: 7, y: 8 } })),
		).model
		const resorted = update(dropped, ServiceMap.Message.ClickedResort()).model
		expect(resorted.snapshots).toHaveLength(0)
		expect(resorted.positions["svc-002"]).toEqual(elkPositions["svc-002"])
	})

	test("the last camera of a burst is written, earlier timers are dropped", () => {
		const first = update(revealed, canvas(Canvas.Message.EndedViewportMove()))
		const second = update(first.model, canvas(Canvas.Message.EndedViewportMove()))
		expect(second.model.cameraWrite).toBe(2)
		const stale = update(second.model, ServiceMap.Message.ElapsedCameraWrite({ version: 1 })).model
		expect(stale.snapshots).toHaveLength(0)
		const written = update(second.model, ServiceMap.Message.ElapsedCameraWrite({ version: 2 })).model
		expect(written.snapshots[0]?.viewport).toEqual(revealed.canvas.viewport)
	})

	test("a signature with a saved camera restores it instead of fitting", () => {
		const saved = { x: 11, y: 12, zoom: 0.5 }
		const next = ServiceMap.init(source, {
			minTrafficPct: 0,
			focus: Option.none(),
			snapshots: [{ signature, positions: {}, viewport: saved }],
		}).model
		expect(next.canvas.viewport).toEqual(saved)
		const shown = update(
			next,
			ServiceMap.Message.SucceededElkLayout({ signature, positions: elkPositions }),
		)
		expect(shown.model.canvas.pendingFit).toEqual(Option.none())
	})
})

const grouped = generateBenchGraph({
	...DEFAULT_BENCH_PARAMS,
	services: 8,
	edges: 12,
	rps: "med",
	seed: 3,
	groups: 2,
})
const groupedSource = buildSourceGraph({
	edges: grouped.edges,
	dbEdges: grouped.dbEdges,
	serviceOverviews: grouped.overviews,
	durationSeconds: DURATION_SECONDS,
	serviceWorkloads: grouped.workloads,
	platforms: grouped.platforms,
	runtimes: grouped.runtimes,
	cloudflareServices: [...BENCH_CLOUDFLARE_SERVICES],
})

describe("service map declutter controls", () => {
	test("collapsing a namespace re-keys the layout; clicking its aggregate expands it again", () => {
		const start = ServiceMap.init(groupedSource, { minTrafficPct: 0, focus: Option.none() }).model
		const collapsed = update(
			start,
			ServiceMap.Message.ClickedCollapseNamespace({ namespace: "payments" }),
		)
		expect(collapsed.model.collapsedNamespaces).toEqual(["payments"])
		expect(collapsed.model.graph.signature).not.toBe(start.graph.signature)
		expect(Arr.map(collapsed.effects ?? [], (effect) => effect._tag)).toContain("RunElkLayout")
		const expanded = update(collapsed.model, ServiceMap.Message.ClickedNode({ nodeId: "nsagg:payments" }))
		expect(expanded.model.collapsedNamespaces).toEqual([])
		expect(expanded.model.graph.signature).toBe(start.graph.signature)
	})

	test("picking a focus service focuses it; depth, hide-rest and clear follow", () => {
		const focused = update(
			revealed,
			ServiceMap.Message.PickedFocusService({ serviceId: "svc-002" }),
		).model
		expect(focused.focus).toEqual(Option.some({ serviceId: "svc-002", hops: 1, mode: "dim" }))
		expect(focused.graph.declutter.dimmedNodeIds.size).toBeGreaterThan(0)
		const deeper = update(focused, ServiceMap.Message.PickedFocusDepth({ value: "2" })).model
		expect(Option.map(deeper.focus, (focus) => focus.hops)).toEqual(Option.some(2))
		const hidden = update(deeper, ServiceMap.Message.ClickedToggleHideRest()).model
		expect(Option.map(hidden.focus, (focus) => focus.mode)).toEqual(Option.some("hide"))
		const cleared = update(hidden, ServiceMap.Message.ClickedClearFocus()).model
		expect(cleared.focus).toEqual(Option.none())
	})

	test("the colour and traffic picks drive the colour mode and the threshold", () => {
		const health = update(revealed, ServiceMap.Message.PickedColorMode({ value: "health" })).model
		expect(health.colorMode).toBe("health")
		expect(update(revealed, ServiceMap.Message.PickedColorMode({ value: "nope" })).model.colorMode).toBe(
			revealed.colorMode,
		)
		const filtered = update(revealed, ServiceMap.Message.PickedTrafficThreshold({ value: "5" })).model
		expect(filtered.minTrafficPct).toBe(5)
		expect(update(filtered, ServiceMap.Message.ClickedShowAllTraffic()).model.minTrafficPct).toBe(0)
	})

	test("the legend's more popover opens and closes through its owner", () => {
		const open = update(revealed, ServiceMap.Message.ChangedLegendOpen({ isOpen: true })).model
		expect(open.isLegendOpen).toBe(true)
		expect(update(open, ServiceMap.Message.ChangedLegendOpen({ isOpen: false })).model.isLegendOpen).toBe(
			false,
		)
	})

	test("the URL focus applies once; the same focus again changes nothing", () => {
		const focus = Option.some({ serviceId: "svc-002", hops: 1 as const, mode: "dim" as const })
		const once = ServiceMap.setFocus(revealed, focus).model
		expect(ServiceMap.setFocus(once, focus).model).toBe(once)
		expect(ServiceMap.setFocus(once, Option.none()).model.focus).toEqual(Option.none())
	})
})
