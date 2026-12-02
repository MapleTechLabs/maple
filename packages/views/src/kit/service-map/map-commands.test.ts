import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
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

describe("service map Commands on Effect UI", () => {
	it("a new map lays out in the worker and arms the grace period, for its signature", () => {
		const entry = ServiceMap.init(source, { minTrafficPct: 0, focus: Option.none() })
		const commands = mapCommands(entry.commands)
		const named = (name: string) => Arr.findFirst(commands, (command) => command.name === name)
		expect(Option.map(named("RunElkLayout"), (command) => command.args)).toMatchObject(
			Option.some({ signature: entry.model.graph.signature }),
		)
		expect(Option.map(named("WaitLayoutGrace"), (command) => command.args)).toEqual(
			Option.some({ signature: entry.model.graph.signature }),
		)
	})

	it("a camera move asks for one debounced write with its version", () => {
		const entry = ServiceMap.init(source, { minTrafficPct: 0, focus: Option.none() })
		const moved = ServiceMap.update(
			entry.model,
			ServiceMap.Message.GotCanvasMessage({
				message: Canvas.Message.EndedViewportMove(),
			}),
		)
		expect(Arr.map(mapCommands(moved.commands), (command) => [command.name, command.args])).toEqual([
			["WaitServiceMapCameraWrite", { version: moved.model.cameraWrite }],
		])
	})
})
