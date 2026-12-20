import { SERVICE_EDGE_ROW_LIMIT } from "@maple/domain/query-engine"
import { AsyncResult } from "effect/reactivity"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { type SourceGraph, declutterGraph } from "@maple/views/service-map/map/graph"
import { edgeRate } from "@maple/views/service-map/graph/service-map-utils"
import { MapEdgesLayer, MapNodesLayer } from "@maple/views/kit/service-map/MapLayers"
import { Array as Arr, Number as Num, Option, Record as Rec, Schema } from "effect"
import { Html } from "effect/ui/html"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { assert, expect, it } from "vitest"
import { fleetDeployment } from "../../lab/deployments-fixture"
import { MAP_RUNTIMES_BUNDLE } from "../../lab/service-map-runtimes-fixture"
import { MapBundleBox } from "./data"
import { currentWiring, wiringState } from "./DeclaredBindings"
import { FIXTURE_STORED, serviceMapFixtureProps } from "./fixtures"
import { MAP_FACETS_WINDOW, MAP_NOW, MAP_WINDOW } from "./states"
import { NO_INPUTS, scopedRows, sourceGraphOf } from "./derive"
import { deploymentHref } from "../../kit/deployment-links"
import { init, readSource, searchHref, update } from "./update"
import { ServiceMapMessage as Msg } from "./messages"
import { indexWiring, MAX_IDLE_EDGES, sourceForView, withWiring } from "./wiring"

const fleet = fleetDeployment(MAP_NOW)

it("attributes both ends of each wiring comparison to explicitly mapped services", () => {
	const { services } = indexWiring([fleet], MAP_RUNTIMES_BUNDLE)
	expect(services.get("fleet-web")).toEqual({
		deployment: fleet,
		confirmed: 1,
		declaredOnly: 0,
		unverified: 0,
		observedOnly: 1,
	})
	expect(services.get("fleet-gateway")).toEqual({
		deployment: fleet,
		confirmed: 1,
		declaredOnly: 1,
		unverified: 0,
		observedOnly: 0,
	})
	expect(services.get("fleet-api")).toEqual({
		deployment: fleet,
		confirmed: 0,
		declaredOnly: 0,
		unverified: 0,
		observedOnly: 2,
	})
	expect(services.has("example-site")).toBe(false)
	expect(indexWiring([{ ...fleet, snapshot: null }], MAP_RUNTIMES_BUNDLE).services.size).toBe(0)
})

it("keeps the newest recorded snapshot even if a failed deployment only partially applied", () => {
	const partial = { ...fleet, stack: "new-stack", outcome: "failed" as const, release: null }
	const { services } = indexWiring([partial, fleet], MAP_RUNTIMES_BUNDLE)
	expect(services.get("fleet-web")?.deployment).toBe(partial)
})

const wiringFixture = () => {
	const fixture = serviceMapFixtureProps("org_acme", {})
	const props = { ...fixture, context: { ...fixture.context, canReadDeployments: true } }
	const queries = {
		topology: AsyncResult.success({ deployments: [fleet], hasMore: false }),
		bundle: AsyncResult.success(
			new MapBundleBox(MAP_RUNTIMES_BUNDLE, { ...MAP_WINDOW, deploymentEnv: "production" }),
		),
		windows: AsyncResult.success({ window: MAP_WINDOW, facetsWindow: MAP_FACETS_WINDOW, nowMs: MAP_NOW }),
		facets: AsyncResult.success(["production", "staging"]),
	}
	return { fixture, props, queries }
}

it("reuses the card action while panning and drops it when the retained traffic no longer matches", () => {
	const { fixture, props, queries } = wiringFixture()
	expect(wiringState(props, { ...queries, topology: AsyncResult.initial() })).toBe("unavailable")
	expect(
		wiringState(props, {
			...queries,
			topology: AsyncResult.success({ deployments: [], hasMore: false }),
		}),
	).toBeNull()
	const current = currentWiring(props, queries)
	expect(current).not.toBeNull()
	expect(currentWiring(fixture, queries)).toBeNull()
	expect(
		currentWiring({ ...props, context: { ...props.context, pinnedNamespace: "fleet" } }, queries),
	).toBeNull()
	expect(currentWiring(props, queries)?.serviceAction).toBe(current?.serviceAction)
	expect(currentWiring({ ...props, search: { environment: "staging" } }, queries)).toBeNull()
	expect(
		currentWiring(props, {
			...queries,
			windows: AsyncResult.success({
				window: MAP_FACETS_WINDOW,
				facetsWindow: MAP_FACETS_WINDOW,
				nowMs: MAP_NOW,
			}),
		}),
	).toBeNull()
	expect(
		currentWiring(props, {
			...queries,
			topology: AsyncResult.success({ deployments: [], hasMore: false }),
		}),
	).toBeNull()
})

const fleetMap = (bundle = MAP_RUNTIMES_BUNDLE) => {
	const rows = scopedRows(bundle, null)
	assert.isNotNull(rows)
	return sourceGraphOf({ ...NO_INPUTS, bundle }, rows, MAP_WINDOW)
}

it("links traced and declared cards and their binding labels to the deployment", () => {
	const { props, queries } = wiringFixture()
	const wiring = currentWiring(props, queries)
	assert.isNotNull(wiring)
	const graph = declutterGraph(
		withWiring(fleetMap(), wiring),
		{ minTrafficPct: 0, focus: null, collapsedNamespaces: [] },
		new Set(),
	)
	const positions = {
		"fleet-web": { x: 0, y: 0 },
		"fleet-gateway": { x: 480, y: 0 },
		"fleet-search": { x: 960, y: 0 },
	}
	const measured = Rec.map(positions, (_, id) => ({
		id,
		width: 220,
		height: 80,
		handles: [
			{ type: "source", position: "right", x: 220, y: 40, width: 0, height: 0 },
			{ type: "target", position: "left", x: 0, y: 40, width: 0, height: 0 },
		] as const,
	}))
	const Layers = Html.component({ name: "WiringLayers", model: Schema.Struct({}), message: Msg }).make({
		init: () => ({}),
		update: ($) => $.model,
		view: (h) =>
			h.div.children(
				MapNodesLayer(
					h,
					graph,
					positions,
					measured,
					Option.none(),
					"service",
					(message) => Msg.GotMapMessage({ message }),
					null,
					wiring.serviceAction,
				),
				MapEdgesLayer(h, graph, positions, measured, "service"),
			),
	})
	const s = HtmlScene.start(Layers, {})
	for (const label of [
		/^View deployment for fleet-web,/,
		/^View deployment for fleet-search,/,
		/^Confirmed call .*Declared binding GATEWAY /,
		/^Declared only .*Declared binding SEARCH /,
	]) {
		expect(s.get(Locator.attr("aria-label", label)).attrs?.["href"]).toBe(deploymentHref(fleet.id))
	}
	s.expect(Locator.testId("rf__node-fleet-search")).toHaveText(/No spans in this window/)
	s.expect(Locator.attr("stroke-dasharray", "7 5")).toHaveCount(1)
})

it("keeps measured rates and links only the snapshot declaring that direction of the call", () => {
	assert.isDefined(fleet.snapshot)
	assert.isNotNull(fleet.snapshot)
	const newer = { ...fleet, stack: "new-stack", snapshot: { ...fleet.snapshot, edges: [] } }
	const graph = fleetMap()
	const wired = withWiring(graph, indexWiring([newer, fleet], MAP_RUNTIMES_BUNDLE))
	const calls = Arr.map(wired.flowEdges, (edge) => edge.data?.wiring)
	expect(calls).toMatchObject([
		{
			status: "confirmed",
			declaration: {
				binding: "GATEWAY",
				deployment: "fleet/prd · 9b2f0d1",
				href: deploymentHref(fleet.id),
			},
		},
		{ status: "observedOnly" },
		{ status: "observedOnly" },
		undefined,
		{ status: "declaredOnly", declaration: { binding: "SEARCH", href: deploymentHref(fleet.id) } },
	])
	expect(calls[1]?.declaration).toBeUndefined()
	expect(Arr.map(wired.flowEdges, (e) => edgeRate(e.data))).toEqual([
		...Arr.map(graph.flowEdges, (e) => edgeRate(e.data)),
		0,
	])
	expect(wired.rawNodes.at(-1)?.data).toMatchObject({ label: "fleet-search", declaredOnly: true })
	expect(graph.services).not.toContain("fleet-search")
})

it("keeps structural wiring and isolated traced services while filtering quiet traffic", () => {
	// Removing the gateway call leaves the traced gateway with only declared edges.
	const bundle = { ...MAP_RUNTIMES_BUNDLE, edges: Arr.drop(MAP_RUNTIMES_BUNDLE.edges, 1) }
	const graph = withWiring(fleetMap(bundle), indexWiring([fleet], bundle))
	const filtered = declutterGraph(
		graph,
		{ minTrafficPct: 50, focus: null, collapsedNamespaces: [] },
		new Set(),
	)
	const ids = Arr.map(filtered.nodes, (n) => n.id)
	expect(ids).toContain("fleet-gateway")
	expect(ids).toContain("fleet-search")
	expect(ids).not.toContain("fleet-worker")
	expect(Arr.some(filtered.edges, (e) => e.target === "fleet-search")).toBe(true)
})

it("avoids binding links on collapsed namespaces", () => {
	const graph = withWiring(fleetMap(), indexWiring([fleet], MAP_RUNTIMES_BUNDLE))
	const collapsed = declutterGraph(
		graph,
		{ minTrafficPct: 0, focus: null, collapsedNamespaces: ["fleet"] },
		new Set(),
	)
	expect(Arr.findFirst(collapsed.edges, (e) => e.target === "fleet-search")).toMatchObject({
		value: { data: { wiring: { status: "declaredOnly" } } },
	})
	expect(Arr.some(collapsed.edges, (e) => e.data?.wiring?.declaration !== undefined)).toBe(false)
})

it("keeps unmatched bindings unverified when quieter traced pairs may be missing", () => {
	const busiest = MAP_RUNTIMES_BUNDLE.edges[0]
	assert.isDefined(busiest)
	const extra = Arr.makeBy(Num.subtract(SERVICE_EDGE_ROW_LIMIT, MAP_RUNTIMES_BUNDLE.edges.length), (i) => ({
		...busiest,
		targetService: `other-${i}`,
	}))
	const bundle = { ...MAP_RUNTIMES_BUNDLE, edges: [...MAP_RUNTIMES_BUNDLE.edges, ...extra] }
	const atLimit = indexWiring([fleet], bundle)
	expect(atLimit.comparison.idle).toHaveLength(0)
	expect(atLimit.comparison.unverified).toMatchObject([
		{ sourceService: "fleet-gateway", targetService: "fleet-search" },
	])
	expect(atLimit.services.get("fleet-gateway")).toMatchObject({
		confirmed: 1,
		declaredOnly: 0,
		unverified: 1,
	})
	expect(withWiring(fleetMap(bundle), atLimit).services).not.toContain("fleet-search")
	const below = indexWiring([fleet], { ...bundle, edges: Arr.dropRight(bundle.edges, 1) })
	expect(below.comparison.idle).toHaveLength(1)
	expect(below.comparison.unverified).toHaveLength(0)
})

it("closes deployment wiring on environment selection and browser navigation", () => {
	const context = { orgId: "org_acme", search: { environment: "production" } }
	const open = update(init(context.search), Msg.ChangedWiringOpen({ open: true }), context).model
	const search = { environment: "staging" }
	expect(
		update(open, Msg.PickedEnvironment({ value: search.environment }), context).model.isWiringOpen,
	).toBe(false)
	expect(
		update(open, Msg.ReadRoute({ href: searchHref(search) }), { ...context, search }).model.isWiringOpen,
	).toBe(false)
})

it("retains a shared focus across partial graphs until the wiring result settles", () => {
	const search = { focusService: "fleet-search", focusMode: "hide" as const }
	const context = { orgId: "org_acme", search }
	const graph = fleetMap()
	const partial = withWiring(graph, "unavailable")
	const wired = withWiring(graph, indexWiring([fleet], MAP_RUNTIMES_BUNDLE))
	const read = (model: ReturnType<typeof init>, source: SourceGraph) =>
		readSource(model, source, FIXTURE_STORED, context).model
	const first = read(init(search), partial)
	const focused = read(first, wired)
	const retry = read(focused, partial)
	const recovered = read(retry, wired)
	for (const state of [first, focused, retry, recovered]) {
		expect(Option.getOrThrow(state.map).focus).toMatchObject(
			Option.some({ serviceId: "fleet-search", mode: "hide" }),
		)
	}
	expect(Option.getOrThrow(recovered.map).graph.declutter.focusMissing).toBe(false)
	expect(Option.getOrThrow(read(retry, graph).map).focus).toEqual(Option.none())
})

it("saves a pending camera move against its original layout when declarations arrive", () => {
	const graph = fleetMap()
	const wired = withWiring(graph, indexWiring([fleet], MAP_RUNTIMES_BUNDLE))
	const prefs = { minTrafficPct: 0, focus: Option.none() }
	const signature = ServiceMap.init(wired, prefs).model.graph.signature
	const previous = { x: 45, y: 35, zoom: 1.2 }
	const viewport = { x: 12, y: 34, zoom: 0.75 }
	const initial = ServiceMap.init(graph, {
		...prefs,
		snapshots: [{ signature, positions: {}, viewport: previous }],
	}).model
	const canvas = (model: ServiceMap.Model, message: Canvas.Message) =>
		ServiceMap.update(model, ServiceMap.Message.GotCanvasMessage({ message })).model
	const moved = canvas(
		canvas(initial, Canvas.Message.ChangedViewport({ viewport })),
		Canvas.Message.EndedViewportMove({}),
	)
	const switched = ServiceMap.setSource(moved, wired).model
	const saved = ServiceMap.update(
		switched,
		ServiceMap.Message.ElapsedCameraWrite({ version: moved.cameraWrite }),
	).model
	expect(saved.canvas.viewport).toEqual(previous)
	expect(ServiceMap.setSource(saved, graph).model.canvas.viewport).toEqual(viewport)
})

const scope = {
	input: { ...MAP_WINDOW, deploymentEnv: "production" },
	window: MAP_WINDOW,
	environment: "production",
	pinnedNamespace: null,
	view: "2d" as const,
}
const canvasStep = (model: ServiceMap.Model, message: Canvas.Message) =>
	ServiceMap.update(model, ServiceMap.Message.GotCanvasMessage({ message })).model

it.each(["3d", "tiles"] as const)("preserves declaration-only focus across a visit to %s", (view) => {
	const search = { focusService: "fleet-search", focusMode: "hide" as const }
	const context = { orgId: "org_acme", search }
	const wiring = indexWiring([fleet], MAP_RUNTIMES_BUNDLE)
	const wired = sourceForView(fleetMap(), wiring, scope)
	const traced = sourceForView(fleetMap(), wiring, { ...scope, view })
	const initial = readSource(init(search), wired, FIXTURE_STORED, context).model
	const away = readSource(initial, traced, FIXTURE_STORED, { ...context, search: { ...search, view } })
	const map = Option.getOrThrow(away.model.map)
	expect(map.source.services).not.toContain("fleet-search")
	expect(map.focus).toEqual(Option.getOrThrow(initial.map).focus)
	const back = readSource(away.model, wired, FIXTURE_STORED, context)
	expect(Option.getOrThrow(back.model.map).graph.declutter.focusMissing).toBe(false)
	expect(Option.getOrThrow(back.model.map).focus).toMatchObject(Option.some({ serviceId: "fleet-search" }))
})

it("keeps the displayed camera through wiring loss and recovery, but restores it on navigation", () => {
	const wiring = indexWiring([fleet], MAP_RUNTIMES_BUNDLE)
	const wired = sourceForView(fleetMap(), wiring, scope)
	const partial = sourceForView(fleetMap(), "unavailable", scope)
	const prefs = { minTrafficPct: 0, focus: Option.none() }
	const base = ServiceMap.init(partial, prefs).model.graph.signature
	const old = { x: 45, y: 35, zoom: 1.2 }
	const initial = ServiceMap.init(wired, {
		...prefs,
		snapshots: [{ signature: base, positions: {}, viewport: old }],
	}).model
	const revealed = ServiceMap.update(
		initial,
		ServiceMap.Message.ElapsedLayoutGrace({ signature: initial.graph.signature }),
	).model
	const pan = (model: ServiceMap.Model, viewport: typeof old) =>
		canvasStep(
			canvasStep(model, Canvas.Message.ChangedViewport({ viewport })),
			Canvas.Message.EndedViewportMove({}),
		)
	const first = { x: 123, y: 20, zoom: 0.9 }
	const moved = pan(revealed, first)
	const failed = ServiceMap.setSource(moved, partial).model
	expect(failed.canvas.viewport).toEqual(first)
	expect(failed.snapshots).toContainEqual({ signature: base, positions: {}, viewport: first })
	const second = { x: 32, y: 40, zoom: 1.5 }
	const recovered = ServiceMap.setSource(pan(failed, second), wired).model
	expect(recovered.canvas.viewport).toEqual(second)
	expect(recovered.hasSavedCamera).toBe(true)
	for (const change of [
		{ environment: "staging" },
		{ window: MAP_FACETS_WINDOW },
		{ pinnedNamespace: "fleet" },
	]) {
		const other = sourceForView(fleetMap(), "unavailable", { ...scope, ...change })
		expect(ServiceMap.setSource(moved, other).model.canvas.viewport).toEqual(old)
	}
})

it("saves a drag to its starting layout when wiring changes before release", () => {
	const graph = fleetMap()
	const wired = withWiring(graph, indexWiring([fleet], MAP_RUNTIMES_BUNDLE))
	const initial = ServiceMap.init(graph, { minTrafficPct: 0, focus: Option.none() }).model
	const drag = { id: "fleet-web", position: { x: 45, y: 20 }, layout: initial.graph.signature }
	const moved = canvasStep(initial, Canvas.Message.DraggedNode(drag))
	const changed = ServiceMap.setSource(moved, wired).model
	expect(changed.drag).toEqual(Option.none())
	const last = { ...drag, position: { x: 75, y: 20 } }
	const released = canvasStep(
		canvasStep(changed, Canvas.Message.DraggedNode(last)),
		Canvas.Message.EndedNodeDrag(last),
	)
	expect(released.positions[drag.id]).not.toEqual(last.position)
	expect(ServiceMap.setSource(released, graph).model.positions[drag.id]).toEqual(last.position)
})

it("keeps a shared focus when trace or canvas limits leave a declaration off the map", () => {
	const wiring = indexWiring([fleet], MAP_RUNTIMES_BUNDLE)
	const pair = wiring.comparison.idle[0]
	assert.isDefined(pair)
	const busiest = MAP_RUNTIMES_BUNDLE.edges[0]
	assert.isDefined(busiest)
	const limited = indexWiring([fleet], {
		...MAP_RUNTIMES_BUNDLE,
		edges: Arr.makeBy(SERVICE_EDGE_ROW_LIMIT, (i) => ({ ...busiest, targetService: `other-${i}` })),
	})
	const overflow = Arr.makeBy(MAX_IDLE_EDGES, (i) => ({ ...pair, targetService: `quiet-${i}` }))
	const capped = { ...wiring, comparison: { ...wiring.comparison, idle: [...overflow, pair] } }
	const search = { focusService: pair.targetService }
	const context = { orgId: "org_acme", search }
	const wired = sourceForView(fleetMap(), wiring, scope)
	const initial = readSource(init(search), wired, FIXTURE_STORED, context).model
	for (const result of [limited, capped]) {
		const source = sourceForView(fleetMap(), result, scope)
		expect(source.services).not.toContain(pair.targetService)
		const fresh = ServiceMap.init(source, { minTrafficPct: 0, focus: Option.none() }).model
		const fromUrl = ServiceMap.setFocus(fresh, Option.getOrThrow(initial.map).focus).model
		expect(fromUrl.focus).toMatchObject(Option.some({ serviceId: pair.targetService }))
		const next = readSource(initial, source, FIXTURE_STORED, context).model
		expect(Option.getOrThrow(next.map).focus).toMatchObject(
			Option.some({ serviceId: pair.targetService }),
		)
	}
})

it("ignores late pan events after a wiring handoff", () => {
	const wired = sourceForView(fleetMap(), indexWiring([fleet], MAP_RUNTIMES_BUNDLE), scope)
	const initial = ServiceMap.init(wired, { minTrafficPct: 0, focus: Option.none() }).model
	const layout = initial.graph.signature
	const revealed = ServiceMap.update(
		initial,
		ServiceMap.Message.ElapsedLayoutGrace({ signature: layout }),
	).model
	const viewport = { x: 25, y: 30, zoom: 1.2 }
	const moved = canvasStep(revealed, Canvas.Message.ChangedViewport({ viewport, layout }))
	const failed = ServiceMap.setSource(moved, sourceForView(fleetMap(), "unavailable", scope)).model
	const late = canvasStep(
		failed,
		Canvas.Message.ChangedViewport({ viewport: { ...viewport, x: 85 }, layout }),
	)
	const ended = canvasStep(late, Canvas.Message.EndedViewportMove({ layout }))
	expect(ended.canvas.viewport).toEqual(viewport)
	expect(ended.pendingViewport).toBeNull()
	expect(ended.cameraWrite).toBe(failed.cameraWrite)
	// Reopen independently so the incoming layout cannot carry the camera back.
	const reopened = ServiceMap.init(wired, {
		minTrafficPct: 0,
		focus: Option.none(),
		snapshots: ended.snapshots,
	})
	expect(reopened.model.canvas.viewport).toEqual(viewport)
})

it("qualifies unmatched calls when more deployment snapshots exist", () => {
	const { props, queries } = wiringFixture()
	const deployments = [fleet]
	const read = (hasMore: boolean) =>
		currentWiring(props, {
			...queries,
			topology: AsyncResult.success({ deployments, hasMore }),
		})
	const complete = read(false)
	assert.isNotNull(complete)
	expect(withWiring(fleetMap(), complete).flowEdges[1]?.data?.wiring?.status).toBe("observedOnly")
	const wiring = read(true)
	assert.isNotNull(wiring)
	const wired = withWiring(fleetMap(), wiring)
	expect(wired.flowEdges[0]?.data?.wiring?.status).toBe("confirmed")
	expect(wired.flowEdges[1]?.data?.wiring?.status).toBe("unverified")
	expect(wiring.comparison.idle).toHaveLength(1)
})
