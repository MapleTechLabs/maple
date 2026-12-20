import { UiSchema } from "effect/ui"
import { formatRate } from "@maple/ui/lib/format"
import { BrowserHost, Html } from "effect/ui/html"
import { Number as Num, Array as Arr, Effect, Fiber, Layer, Option, Record as Rec, Schema } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import {
	DEFAULT_BENCH_PARAMS,
	DURATION_SECONDS,
	generateBenchGraph,
} from "../../fixtures/service-map-bench-fixture"
import { computeNodePositions, DEFAULT_LAYOUT_CONFIG } from "../../service-map/graph/service-map-utils"
import { buildSourceGraph } from "../../service-map/map/graph"
import { compileTracks, type PathCache } from "../../service-map/map/particle-tracks"
import { animate, TRACKS_ATTRIBUTE } from "../../service-map/map/particles"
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
		h.div.attr("id", "frame").children(
			h.button.attr("id", "pan").on("click", HostMessage.ClickedPan()).children("pan"),
			h.button
				.attr("id", "filter")
				.on("click", toMap(ServiceMap.Message.PickedTrafficThreshold({ value: "100" })))
				.children("filter"),
			h.button
				.attr("id", "resort")
				.on("click", toMap(ServiceMap.Message.ClickedResort()))
				.children("resort"),
			ServiceMapView(recording(h), { model: model.map, onMessage: toMap }),
		),
})

const launched: Array<Fiber.Fiber<unknown, unknown>> = []

afterEach(async () => {
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
	document.getElementById("map-pan-test-style")?.remove()
})

const start = () => {
	const style = document.createElement("style")
	style.id = "map-pan-test-style"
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

describe("service map in the browser", () => {
	test("focusing a connection exposes its own rate and whether it is estimated", async () => {
		start()
		const { edges } = laidOut().graph
		for (const sampled of [false, true]) {
			const edge = Option.getOrThrow(Arr.findFirst(edges, (e) => e.data?.hasSampling === sampled))
			const data = Option.getOrThrow(Option.fromNullishOr(edge.data))
			const rate = sampled ? data.estimatedCallsPerSecond : data.callsPerSecond
			const group = await vi.waitFor(() =>
				Option.getOrThrow(
					Option.fromNullishOr(
						document.querySelector<SVGGElement>(`.react-flow__edge[data-id="${edge.id}"]`),
					),
				),
			)
			group.focus()
			expect(document.activeElement).toBe(group)
			expect(group.getAttribute("aria-label")).toContain(
				`, ${sampled ? "estimated " : ""}${formatRate(rate)} calls per second`,
			)
		}
	})

	test("database connections use card names in tooltips and accessible labels", async () => {
		start()
		await vi.waitFor(() => {
			expect(document.querySelector('.react-flow__edges [title*="→ bench_db_"]')).not.toBeNull()
			expect(document.querySelector('.react-flow__edge[aria-label*=" to bench_db_"]')).not.toBeNull()
		})
		expect(document.querySelector('.react-flow__edges [title*="db:"]')).toBeNull()
		expect(document.querySelector('.react-flow__edge[aria-label*="db:"]')).toBeNull()
	})

	test("packets clear the source dot and the arrow for a full dash cycle", () => {
		const canvas = document.createElement("canvas")
		canvas.style.cssText = "width: 180px; height: 24px"
		canvas.setAttribute(
			TRACKS_ATTRIBUTE,
			'[{"id":"api-db","path":"M10,12 H160","callsPerSecond":60,"sourceColor":"steelblue"}]',
		)
		document.body.append(canvas)
		const ctx = Option.getOrThrow(Option.fromNullishOr(canvas.getContext("2d")))
		vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] })
		const stop = animate(canvas)
		try {
			const dpr = canvas.width / 180
			const hasInk = (x: number, width: number) =>
				ctx
					.getImageData(x * dpr, 11 * dpr, width * dpr, 2 * dpr)
					.data.some((value, i) => i % 4 === 3 && value > 0)
			const interior = () =>
				ctx.getImageData(32 * dpr, 11 * dpr, 96 * dpr, 2 * dpr).data.filter((_, i) => i % 4 === 3)
			vi.advanceTimersToNextFrame()
			const initial = interior()
			// One 18px repeat at 35px/s takes just over half a second.
			for (let frame = 0; frame < 36; frame++) {
				vi.advanceTimersToNextFrame()
				expect(hasInk(9, 8)).toBe(false)
				expect(hasInk(32, 96)).toBe(true)
				expect(hasInk(153, 17)).toBe(false)
				if (frame === 15) expect(interior()).not.toEqual(initial)
			}
		} finally {
			stop()
			vi.useRealTimers()
		}
	})

	test("busier routes get closer packets without restarting the motion or rebuilding the path", () => {
		const cache: PathCache = new Map()
		const link = {
			id: "web-api",
			sourceColor: "steelblue",
			path: "M0,0 H64 Q80,0 80,16 V48 Q80,64 96,64 H160",
			callsPerSecond: 10,
		}
		const first = Option.getOrThrow(Arr.head(compileTracks([link], cache)))
		const refreshed = compileTracks(
			[{ ...link, callsPerSecond: 80, sourceColor: "coral" }],
			cache,
			new Map([[link.id, 0.42]]),
		)
		const next = Option.getOrThrow(Arr.head(refreshed))
		expect(next.line).toBe(first.line)
		expect(next.sourceColor).toBe("coral")
		expect(next.headColor).not.toBe(first.headColor)
		expect(next.phase).toBe(0.42)
		expect(next.spacing).toBeLessThan(first.spacing)
		expect(next.dash[0]).toBe(first.dash[0])
	})

	test("reduced motion keeps comparable throughput bars and directional links", async () => {
		start()
		await vi.waitFor(() => expect(document.querySelector(".react-flow__edge-path")).not.toBeNull())
		const { nodes } = laidOut().graph
		const peak = Arr.reduce(nodes, 0, (max, node) => Num.ReducerMax.combine(max, node.data.throughput))
		expect(peak).toBeGreaterThan(0)
		for (const { id, data } of nodes) {
			const meter = document.querySelector(`[data-testid="rf__node-${id}"] [role="meter"]`)
			expect(meter?.getAttribute("aria-valuemax")).toBe(String(peak))
			expect(meter?.getAttribute("aria-valuenow")).toBe(String(data.throughput))
			const fill = meter?.querySelector<HTMLElement>("div")
			expect(Number.parseFloat(fill?.style.width ?? "")).toBeCloseTo((data.throughput / peak) * 100)
		}
		expect(document.querySelector("canvas[data-tracks]")).toBeNull()
		expect(document.querySelector(".react-flow__edge-path + path")).not.toBeNull()
	})

	test("a pan cannot move the next layout after a filter change", async () => {
		start()
		await vi.waitFor(() =>
			expect(document.querySelectorAll(".react-flow__edge").length).toBeGreaterThan(0),
		)
		await settled(100)
		const pane = Option.getOrThrow(Option.fromNullishOr(document.querySelector(".react-flow__pane")))
		const move = (target: EventTarget, type: string, clientX: number) =>
			target.dispatchEvent(new MouseEvent(type, { view: window, bubbles: true, clientX, clientY: 100 }))
		const before = camera()
		const edges = () => document.querySelectorAll(".react-flow__edge").length
		const count = edges()
		move(pane, "mousedown", 100)
		let handoff = before
		try {
			move(window, "mousemove", 140)
			await vi.waitFor(() => expect(camera()).not.toBe(before))
			document.getElementById("filter")?.click()
			await vi.waitFor(() => expect(edges()).toBeLessThan(count))
			handoff = camera()
			document.getElementById("resort")?.click()
			await vi.waitFor(() => expect(document.querySelector("[data-camera-animation]")).not.toBeNull())
			move(window, "mousemove", 200)
			await settled(100)
			expect(camera()).toBe(handoff)
		} finally {
			move(window, "mouseup", 200)
		}
		// The requested fit still runs once the old pan has ended.
		await vi.waitFor(() => expect(camera()).not.toBe(handoff))
	})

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
