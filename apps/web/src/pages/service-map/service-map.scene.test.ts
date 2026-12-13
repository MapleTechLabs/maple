// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// `/service-map` drawn: Reload keeps the laid-out map on screen and reuses its nodes and edges
// while the new answer is read.
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { computeNodePositions, DEFAULT_LAYOUT_CONFIG } from "@maple/views/service-map/graph/service-map-utils"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { AttachFlowCanvas } from "@maple/views/kit/flow/FlowCanvas"
import { TrackResizeDrag } from "@maple/views/kit/Resizable"
import { Array as Arr, Effect, Option, Record as Rec, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { fleetDeployment } from "../../lab/deployments-fixture"
import { MAP_RUNTIMES_BUNDLE } from "../../lab/service-map-runtimes-fixture"
import { CloudflareStatsBox, MapBundleBox, PlanetScaleStatsBox } from "./data"
import { NO_INPUTS, scopedRows, sourceGraphOf } from "./derive"
import { FIXTURE_STORED, serviceMapFixtureProps } from "./fixtures"
import { CompleteServiceMapReloadSpin, RefreshServiceMap, ServiceMapMessage as Msg } from "./messages"
import { ServiceMapPageNoDeps } from "./ServiceMapPage"
import { MAP_FACETS_WINDOW, MAP_NOW, MAP_WINDOW } from "./states"
import { init } from "./update"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOWS = { window: MAP_WINDOW, facetsWindow: MAP_FACETS_WINDOW, nowMs: MAP_NOW }

const step = (model: ServiceMap.Model, message: ServiceMap.Message) => ServiceMap.update(model, message).model

/** The map built from the fixture bundle, laid out, sized and with every card measured. */
const revealedMap = (): ServiceMap.Model => {
	const rows = Option.getOrThrow(Option.fromNullishOr(scopedRows(MAP_RUNTIMES_BUNDLE, null)))
	const source = sourceGraphOf({ ...NO_INPUTS, bundle: MAP_RUNTIMES_BUNDLE }, rows, MAP_WINDOW)
	const initial = ServiceMap.init(source, { minTrafficPct: 0, focus: Option.none() }).model
	const positions = Rec.fromEntries(
		computeNodePositions([...initial.graph.nodes], [...initial.graph.edges], {
			...DEFAULT_LAYOUT_CONFIG,
		}),
	)
	const laid = step(
		initial,
		ServiceMap.Message.SucceededElkLayout({ signature: initial.graph.signature, positions }),
	)
	const sized = { ...laid, canvas: { ...laid.canvas, pane: { width: 1440, height: 800 } } }
	return step(
		sized,
		ServiceMap.Message.GotCanvasMessage({
			message: Canvas.Message.MeasuredNodes({
				nodes: Arr.map(sized.graph.nodes, (node) => ({
					id: node.id,
					width: 220,
					height: 61,
					handles: [],
				})),
			}),
		}),
	)
}

describe("service map reload", () => {
	it("offers a retry when deployment wiring fails and clears the notice on an empty result", () =>
		expect(
			run(
				Effect.gen(function* () {
					const base = serviceMapFixtureProps("org_acme", {})
					const s = yield* HtmlScene.make(ServiceMapPageNoDeps, {
						...base,
						context: { ...base.context, canReadDeployments: true },
					})
					s.loaded("windows", WINDOWS).loaded("facets", ["production"])
					s.keepPending("bundle")
						.keepPending("cloudflare")
						.keepPending("planetscaleStats")
						.keepPending("planetscaleInventory")
						.keepPending("hyperdrives")
						.keepPending("stored")
						.keepPending("presence")
						.keepPending("chartRuntime")
						.keepPending("themeColors")
					s.loadFailed("topology", toLoadFailure("offline"))
					s.expect(Locator.text("Couldn't load deployment wiring.")).toExist()
					s.click(HtmlLocator.role("button", { name: "Try again" }))
					s.expectExact(CompleteServiceMapReloadSpin, RefreshServiceMap)
					s.resolve(RefreshServiceMap, Component.noop)
					s.resolve(CompleteServiceMapReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					s.loaded("windows", WINDOWS).loaded("facets", ["production"]).loaded("topology", [])
					s.expect(Locator.text("Couldn't load deployment wiring.")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("Reload keeps the drawn map and reuses its nodes and edges while the new answer is read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const base = serviceMapFixtureProps("org_acme", {})
					const s = yield* HtmlScene.make(ServiceMapPageNoDeps, {
						...base,
						context: { ...base.context, canReadDeployments: true },
					})
					const bundle = new MapBundleBox(MAP_RUNTIMES_BUNDLE, {
						...MAP_WINDOW,
						deploymentEnv: "production",
					})
					const topology = [fleetDeployment(MAP_NOW)]
					s.given({ ...init({}), map: Option.some(revealedMap()) })
					s.loaded("windows", WINDOWS)
						.loaded("facets", ["production", "staging"])
						.loaded("bundle", bundle)
						.loaded("topology", topology)
						.loaded("cloudflare", new CloudflareStatsBox({ services: [] }))
						.loaded("planetscaleStats", new PlanetScaleStatsBox({ databases: [] }))
						.loaded("planetscaleInventory", [])
						.loaded("hyperdrives", [])
						.loaded("stored", FIXTURE_STORED)
						.keepPending("presence")
						.keepPending("chartRuntime")
						.keepPending("themeColors")
					// The canvas's gestures and the split's handle, as the page attaches them.
					s.expectMount(TrackResizeDrag({ orientation: "horizontal" })).expectMount(
						AttachFlowCanvas({
							minZoom: 0.05,
							maxZoom: 2,
							gestures: {
								panOnScroll: false,
								zoomOnScroll: true,
								zoomOnDoubleClick: true,
								preventScrolling: true,
								translateExtent: null,
							},
						}),
					)
					const nodes = s.all(Locator.attr("data-nodeid")).length
					assert.isAbove(nodes, 0)

					const wiring = "Deployment wiring · 1 confirmed · 1 declared only · 2 observed only"
					s.expect(Locator.text(wiring)).toExist()
					s.click(HtmlLocator.role("button", { name: "Reload" }))
					s.expectExact(CompleteServiceMapReloadSpin, RefreshServiceMap)
					s.resolve(RefreshServiceMap, Component.noop)
					s.loaded("windows", WINDOWS).keepPending("facets")
					s.loaded("topology", topology, { waiting: true })
					s.expect(Locator.text(wiring + " · Refreshing…")).toExist()
					s.loaded("bundle", bundle, { waiting: true }).loaded("topology", topology)
					s.expect(Locator.text(wiring + " · Refreshing…")).toExist()
					s.loaded("bundle", bundle)
					s.expect(Locator.text(wiring)).toExist()
					// The map stays drawn, and a repeat render reuses every node and edge.
					assert.strictEqual(s.all(Locator.attr("data-nodeid")).length, nodes)
					s.expectLazyReused()
					s.resolve(CompleteServiceMapReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					s.props((props) => ({ ...props, search: { environment: "staging" } }))
					s.loaded("topology", topology).loaded("bundle", bundle, { waiting: true })
					s.expect(Locator.text(wiring + " · Refreshing…")).toBeAbsent()
					s.expect(Locator.text(wiring)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
