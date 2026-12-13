import { abs } from "@maple/math"
import { Array as Arr, Option, Record as Rec } from "effect"
import { describe, expect, test } from "vitest"
import { DEFAULT_LAYOUT_CONFIG, getServiceMapNodeColor, nsAggregateId } from "../graph/service-map-utils"
import { layoutServiceMapWithElk } from "../graph/service-map-elk"
import type { MeasuredNode } from "../xyflow/geometry"
import { edgeGeometry, routingColumns, verticalLanes } from "./edge"
import { buildSourceGraph, declutterGraph } from "./graph"
import { drawableEdges, particleTracks } from "./layers"
import { fitViewport } from "../xyflow/viewport"
import { MAP_FIT } from "./service-map"
import { allocateParticleBudget } from "./particle-tracks"

const fixture = (durationSeconds = 60, minTrafficPct = 0, collapseCallers = false) => {
	const edges = Arr.map(["worker", "web"], (sourceService, index) => {
		const callCount = durationSeconds * (index === 0 ? 1 : 5)
		const samplingWeight = index === 0 ? 10 : 1
		return {
			sourceService,
			targetService: "api",
			callCount,
			estimatedCallCount: callCount * samplingWeight,
			errorCount: 0,
			errorRate: 0,
			avgDurationMs: 1,
			maxDurationMs: 1,
			hasSampling: samplingWeight > 1,
			samplingWeight,
		}
	})
	const serviceOverviews = Arr.map(["worker", "web", "api"], (serviceName) => ({
		serviceName,
		serviceNamespace: collapseCallers && serviceName === "api" ? "" : "fleet",
		throughput: 10,
		tracedThroughput: 10,
		hasSampling: false,
		samplingWeight: 1,
		errorRate: 0,
		p50LatencyMs: 1,
	}))
	return declutterGraph(
		buildSourceGraph({ edges, serviceOverviews, durationSeconds }),
		{ minTrafficPct, focus: null, collapsedNamespaces: collapseCallers ? ["fleet"] : [] },
		new Set(),
	)
}

const card = (id: string): MeasuredNode => ({
	id,
	width: 224,
	height: 108,
	handles: [
		{ type: "source", position: "right", x: 224, y: 54, width: 0, height: 0 },
		{ type: "target", position: "left", x: 0, y: 54, width: 0, height: 0 },
	],
})
const measured = { worker: card("worker"), web: card("web"), api: card("api") }
const positions = { worker: { x: 40, y: 64 }, web: { x: 40, y: 216 }, api: { x: 380, y: 140 } }

describe("service map traffic", () => {
	test("collapsed connections keep their routing ID but display the namespace name", () => {
		const id = nsAggregateId("fleet")
		const links = drawableEdges(
			fixture(60, 0, true),
			{ [id]: positions.worker, api: positions.api },
			{ [id]: card(id), api: measured.api },
		)
		expect(links).toHaveLength(1)
		expect(links[0]).toMatchObject({ edge: { source: id }, sourceLabel: "fleet", targetLabel: "api" })
	})

	test("the standard map fit reserves 36 pixels on each side without a readable zoom override", () => {
		const node = {
			id: "api",
			position: { x: 0, y: 0 },
			measured: { ...card("api"), width: 928, height: 300 },
		}
		expect(fitViewport([node], { width: 1000, height: 600 }, MAP_FIT)).toEqual({ x: 36, y: 150, zoom: 1 })
	})

	test("markers and packets follow the source card when the color mode changes", () => {
		const graph = fixture()
		const paths = Arr.map(drawableEdges(graph, positions, measured), (link) => link.path)
		for (const mode of ["service", "health", "platform"] as const) {
			const links = drawableEdges(graph, positions, measured, mode)
			const tracks = particleTracks(graph, positions, measured, mode)
			expect(Arr.map(links, (link) => link.path)).toEqual(paths)
			for (const link of links) {
				const source = Option.getOrThrow(
					Arr.findFirst(graph.nodes, (node) => node.id === link.edge.source),
				)
				expect(link.sourceColor).toBe(getServiceMapNodeColor(source.data, mode))
				expect(tracks).toContain(`"sourceColor":"${link.sourceColor}"`)
			}
		}
	})

	test("namespace layout gives both callers room for a rate and separate arrowheads", async () => {
		const graph = fixture()
		const layout = await layoutServiceMapWithElk(
			[...graph.nodes],
			[...graph.edges],
			DEFAULT_LAYOUT_CONFIG,
		)
		const links = drawableEdges(graph, Rec.fromEntries(layout.positions), measured)
		expect(links).toHaveLength(2)
		expect(Arr.every(links, (link) => link.label !== undefined)).toBe(true)
		expect(new Set(Arr.map(links, (link) => link.target.y)).size).toBe(2)
	})

	test("sampled rates drive labels, animation and filtering independently of the time window", () => {
		const graph = fixture()
		const links = drawableEdges(graph, positions, measured)
		const worker = Option.getOrThrow(Arr.findFirst(links, (link) => link.edge.source === "worker"))
		const web = Option.getOrThrow(Arr.findFirst(links, (link) => link.edge.source === "web"))
		expect(worker.rate).toBe(10)
		expect(worker.relativeRate).toBe(1)
		expect(web.relativeRate).toBe(0.5)
		expect(web.rate).toBe(5)
		expect(worker.target.y).toBeLessThan(web.target.y)
		expect(particleTracks(graph, positions, measured)).toContain('"callsPerSecond":10')
		expect(particleTracks(fixture(3600), positions, measured)).toBe(
			particleTracks(graph, positions, measured),
		)
		expect(Arr.map(fixture(60, 75).edges, (edge) => edge.source)).toEqual(["worker"])
	})

	test("dragging cards together moves rates to opposite sides or hides them if neither side fits", () => {
		const graph = fixture()
		const close = drawableEdges(graph, { ...positions, api: { x: 282, y: 140 } }, measured)
		expect(Arr.some(close, (link) => link.label !== undefined)).toBe(false)
		const crossed = drawableEdges(graph, { ...positions, web: positions.worker }, measured)
		const [a, b] = Arr.map(crossed, (link) => Option.getOrThrow(Option.fromNullishOr(link.label)))
		expect(a && b && (abs(a.x - b.x) >= 60 || abs(a.y - b.y) >= 20)).toBe(true)
	})

	test("horizontal connections stay straight and elbow corners fit the available rise", () => {
		expect(edgeGeometry({ x: 0, y: 0 }, { x: 156, y: 0 }, []).path).toBe("M0,0 H156")
		expect(edgeGeometry({ x: 0, y: 0 }, { x: 156, y: 58 }, []).path).toBe(
			"M0,0 H62 Q78,0 78,16 V42 Q78,58 94,58 H156",
		)
		expect(edgeGeometry({ x: 0, y: 8 }, { x: 156, y: 0 }, []).path).toBe(
			"M0,8 H74 Q78,8 78,4 V4 Q78,0 82,0 H156",
		)
	})

	test("busier links have smaller gaps at the same path length", () => {
		const specs = Arr.map([12.3, 27.3, 51.8], (callsPerSecond) => ({
			id: String(callsPerSecond),
			length: 156,
			callsPerSecond,
		}))
		const counts = allocateParticleBudget(specs)
		expect([...counts.values()]).toEqual([3, 5, 9])
	})

	test("overlapping vertical runs take separate lanes while disjoint runs stay centered", () => {
		const lane = verticalLanes()
		const run = (y: number, end: number) =>
			edgeGeometry({ x: 0, y }, { x: 156, y: end }, [], lane).bends[0]?.middle
		expect(run(0, 80)).toBe(78)
		expect(run(100, 30)).not.toBe(78)
		expect(run(100, 150)).toBe(78)
	})

	test("a reverse route keeps a label in free space but hides it over a card", () => {
		const graph = fixture()
		const reversed = { worker: { x: 540, y: 0 }, api: { x: 0, y: 240 }, web: { x: 540, y: 460 } }
		const workerLink = (layout: typeof reversed) =>
			Option.getOrThrow(
				Arr.findFirst(
					drawableEdges(graph, layout, measured),
					(link) => link.edge.source === "worker",
				),
			)
		const label = Option.getOrThrow(Option.fromNullishOr(workerLink(reversed).label))
		expect(label.x).toBeGreaterThan(224)
		expect(label.x).toBeLessThan(540)
		expect(workerLink({ ...reversed, web: { x: label.x - 112, y: 120 } }).label).toBeUndefined()
	})

	test("a detour clears a dragged sibling sharing the source or target column", () => {
		const cards = [
			{ x: 0, y: 0 },
			{ x: 234, y: -59 },
			{ x: 600, y: 59 },
			{ x: 1000, y: 0 },
		]
		for (const reverse of [false, true]) {
			const columns = routingColumns(
				Arr.map(cards, ({ x, y }) => ({ x: reverse ? 1000 - x : x, y, width: 224, height: 108 })),
			)
			const { bends } = edgeGeometry({ x: 224, y: 54 }, { x: 990, y: 54 }, columns)
			const sibling = reverse ? { left: 766, right: 990 } : { left: 234, right: 458 }
			const overSibling = Arr.filter(bends, (b) => b.from.x < sibling.right && b.to.x > sibling.left)
			expect(overSibling.length).toBeGreaterThan(0)
			expect(Arr.every(overSibling, (b) => b.from.y === 54 && b.to.y === 54)).toBe(true)
			expect(Arr.some(bends, (b) => b.from.y === 45 && b.to.y === 45)).toBe(true)
		}
	})

	test("a group spanning both ports still lets the route reach the target height", () => {
		const columns = routingColumns([{ x: 200, y: 210, width: 224, height: 108 }])
		const { bends } = edgeGeometry({ x: 224, y: 54 }, { x: 380, y: 120 }, columns)
		expect(bends.at(-1)?.to).toEqual({ x: 380, y: 120 })
	})

	test("a forward link passes through the open lane in an intermediate column", () => {
		const columns = routingColumns([
			{ x: 180, y: 0, width: 224, height: 108 },
			{ x: 180, y: 150, width: 224, height: 108 },
		])
		const path = edgeGeometry({ x: 0, y: 90 }, { x: 560, y: 90 }, columns)
		const lane = path.bends[1]
		expect(lane?.from.x).toBeLessThan(180)
		expect(lane?.to.x).toBeGreaterThan(404)
		expect(lane?.from.y).toBeGreaterThan(108)
		expect(lane?.from.y).toBeLessThan(150)
		expect(lane?.from.y).toBe(lane?.to.y)
	})

	test("short links never fill with pulses even at high rates, and the global cap still applies", () => {
		const specs = Arr.map([20, 108, 900], (length) => ({
			id: String(length),
			callsPerSecond: 10000,
			length,
		}))
		const counts = allocateParticleBudget(specs)
		expect(counts.get("20")).toBe(0)
		expect(counts.get("108")).toBe(6)
		expect(counts.get("900")).toBeGreaterThan(1)
		expect(Arr.reduce([...allocateParticleBudget(specs, 4).values()], 0, (a, b) => a + b)).toBe(4)
	})
})
