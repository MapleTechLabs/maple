// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { BrowserHost, Html } from "@effect/ui/html"
import { Array as Arr, Effect, Fiber, Layer, Option, Record as Rec, Schema } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import {
	DEFAULT_BENCH_PARAMS,
	DURATION_SECONDS,
	generateBenchGraph,
} from "../../fixtures/service-map-bench-fixture"
import { computeNodePositions, DEFAULT_LAYOUT_CONFIG } from "../../service-map/graph/service-map-utils"
import { buildSourceGraph } from "../../service-map/map/graph"
import * as ServiceMap from "../../service-map/map/service-map"
import * as Canvas from "../../service-map/xyflow/canvas"
import { ServiceMapView } from "./ServiceMapView"

// A pan step in Chromium on the real browser host: the camera moves and every layer the map draws
// through `h.lazy` (nodes, edges, minimap) is called with the same arguments as before, so the step
// rebuilds the camera only, not the map's thousands of elements. The map starts with reduced motion,
// so the particle layer is not drawn here.

const CSS = `#frame { height: 600px; width: 1000px; display: flex; flex-direction: column; }`

const bench = generateBenchGraph({ ...DEFAULT_BENCH_PARAMS, services: 12, edges: 18, rps: "med", seed: 7 })

/** ELK answered and the pane has a size; the mount measures the cards. */
const laidOut = (): ServiceMap.Model => {
	const source = buildSourceGraph({
		edges: bench.edges,
		dbEdges: bench.dbEdges,
		serviceOverviews: bench.overviews,
		durationSeconds: DURATION_SECONDS,
	})
	const initial = ServiceMap.init(source, { minTrafficPct: 0, focus: Option.none() }).model
	const positions = Rec.fromEntries(
		computeNodePositions([...initial.graph.nodes], [...initial.graph.edges], {
			...DEFAULT_LAYOUT_CONFIG,
		}),
	)
	return ServiceMap.update(
		initial,
		ServiceMap.Message.SucceededElkLayout({ signature: initial.graph.signature, positions }),
	).model
}

const HostMessage = UiSchema.TaggedEnum({
	GotMapMessage: { message: ServiceMap.Message },
	ClickedPan: {},
})

const toMap = (message: ServiceMap.Message) => HostMessage.GotMapMessage({ message })

/** The last render's `h.lazy` arguments, by the layer key each call passes first. */
const lazyCalls = new Map<unknown, ReadonlyArray<unknown>>()

/** The host's helper with its `h.lazy` recording each call on its way to the real one. */
const recording = <M>(h: Html.H<M>): Html.H<M> => {
	const lazy = h.lazy.bind(h)
	return Object.defineProperty(h, "lazy", {
		configurable: true,
		value: (...args: Parameters<typeof lazy>) => {
			lazyCalls.set(args[1], args.slice(1))
			return lazy(...args)
		},
	})
}

const Host = Html.component({
	name: "ServiceMapPanHost",
	model: Schema.Struct({ map: ServiceMap.Model }),
	message: HostMessage,
}).make({
	init: () => ({ map: laidOut() }),
	update: {
		GotMapMessage: ($, { message }) => $.evolve({ map: ServiceMap.update($.model.map, message).model }),
		ClickedPan: ($) => {
			const { x, y, zoom } = $.model.map.canvas.viewport
			const message = Canvas.Message.ChangedViewport({ viewport: { x: x - 40, y: y - 20, zoom } })
			return $.evolve({
				map: ServiceMap.update($.model.map, ServiceMap.Message.GotCanvasMessage({ message })).model,
			})
		},
	},
	view: (h, model) =>
		h.div
			.attr("id", "frame")
			.children(
				h.button.attr("id", "pan").on("click", HostMessage.ClickedPan()).children("pan"),
				ServiceMapView(recording(h), { model: model.map, onMessage: toMap }),
			),
})

const launched: Array<Fiber.Fiber<unknown, unknown>> = []

afterEach(async () => {
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
	document.head.querySelectorAll("style").forEach((style) => style.remove())
})

const start = () => {
	const style = document.createElement("style")
	style.textContent = CSS
	document.head.append(style)
	const root = document.createElement("div")
	document.body.append(root)
	launched.push(Effect.runFork(Layer.launch(BrowserHost.mount(Host, {}, root, { head: false }))))
}

const camera = () => document.querySelector<HTMLElement>(".xyflow__viewport")?.style.transform ?? ""

/** Resolves once the document has had no mutation for `quietMs`. */
const settled = (quietMs: number) =>
	new Promise<void>((resolve) => {
		const observer = new MutationObserver(() => {
			clearTimeout(timer.id)
			timer.id = setTimeout(done, quietMs)
		})
		const done = () => {
			observer.disconnect()
			resolve()
		}
		const timer = { id: setTimeout(done, quietMs) }
		observer.observe(document.body, {
			subtree: true,
			attributes: true,
			childList: true,
			characterData: true,
		})
	})

describe("service map pan in the browser", () => {
	test("a pan step moves the camera and reuses the node, edge and minimap layers", async () => {
		start()
		await vi.waitFor(() =>
			expect(document.querySelectorAll('.react-flow__node[style*="visible"]').length).toBe(
				laidOut().graph.nodes.length,
			),
		)
		await vi.waitFor(() =>
			expect(document.querySelectorAll(".react-flow__edge").length).toBeGreaterThan(0),
		)
		await settled(300)
		const before = camera()
		const layers = new Map(lazyCalls)
		document.getElementById("pan")?.click()
		await vi.waitFor(() => expect(camera()).not.toBe(before))
		await settled(100)
		expect([...layers.keys()]).toEqual(expect.arrayContaining(["edges", "nodes", "minimap"]))
		Arr.forEach([...lazyCalls], ([key, args]) => {
			const previous = layers.get(key) ?? []
			expect(args.length).toBe(previous.length)
			Arr.forEach(args, (arg, index) => expect(arg).toBe(previous[index]))
		})
	})
})
