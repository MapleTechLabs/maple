import { Array as Arr, Option } from "effect"
import { expect, it } from "vitest"
import {
	BENCH_CLOUDFLARE_SERVICES,
	DEFAULT_BENCH_PARAMS,
	DURATION_SECONDS,
	generateBenchGraph,
} from "../../fixtures/service-map-bench-fixture"
import { buildSourceGraph } from "../../service-map/map/graph"
import * as ServiceMap from "../../service-map/map/service-map"
import * as Canvas from "../../service-map/xyflow/canvas"
import { mapCommands } from "./MapCommands"

const bench = generateBenchGraph({ ...DEFAULT_BENCH_PARAMS, services: 4, edges: 4, rps: "low", seed: 1 })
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

it("service map Commands on Effect UI", () => {
	{
		// a new map lays out in the worker and arms the grace period, for its signature
		const entry = ServiceMap.init(source, { minTrafficPct: 0, focus: Option.none() })
		const commands = mapCommands(entry.effects)
		const named = (name: string) => Arr.findFirst(commands, (command) => command.name === name)
		expect
			.soft(Option.map(named("RunElkLayout"), (command) => command.args))
			.toMatchObject(Option.some({ signature: entry.model.graph.signature }))
		expect
			.soft(Option.map(named("WaitLayoutGrace"), (command) => command.args))
			.toEqual(Option.some({ signature: entry.model.graph.signature }))
	}
	{
		// a camera move asks for one debounced write with its version
		const entry = ServiceMap.init(source, { minTrafficPct: 0, focus: Option.none() })
		const moved = ServiceMap.update(
			entry.model,
			ServiceMap.Message.GotCanvasMessage({
				message: Canvas.Message.EndedViewportMove({}),
			}),
		)
		expect
			.soft(Arr.map(mapCommands(moved.effects), (command) => [command.name, command.args]))
			.toEqual([["WaitServiceMapCameraWrite", { version: moved.model.cameraWrite }]])
	}
})

it.each(["ClickedZoomIn", "ClickedZoomOut"] as const)(
	"%s replaces a pending pan save and restores the zoom on reopen",
	(action) => {
		const prefs = { minTrafficPct: 0, focus: Option.none() }
		const initial = ServiceMap.init(source, prefs).model
		const send = (model: ServiceMap.Model, message: Canvas.Message) =>
			ServiceMap.update(model, ServiceMap.Message.GotCanvasMessage({ message }))
		const panned = send(initial, Canvas.Message.ChangedViewport({ viewport: { x: 25, y: 30, zoom: 1 } }))
		const ended = send(panned.model, Canvas.Message.EndedViewportMove({})).model
		const zoomed = send(ended, Canvas.Message[action]())
		const elapsed = (model: ServiceMap.Model, version: number) =>
			ServiceMap.update(model, ServiceMap.Message.ElapsedCameraWrite({ version })).model
		const stale = elapsed(zoomed.model, ended.cameraWrite)
		const saved = elapsed(stale, zoomed.model.cameraWrite)
		const reopened = ServiceMap.init(source, { ...prefs, snapshots: saved.snapshots }).model
		expect(zoomed.model.canvas.viewport.zoom).not.toBe(ended.canvas.viewport.zoom)
		expect(reopened.canvas.viewport).toEqual(zoomed.model.canvas.viewport)
		expect(stale.snapshots).toEqual([])
		expect(zoomed.effects).toContainEqual(
			ServiceMap.MapEffect.WaitCameraWrite({ version: zoomed.model.cameraWrite }),
		)
	},
)
