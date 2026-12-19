import { describe, expect, it } from "vitest"
import type { EdgeBase, NodeBase } from "@xyflow/system"
import type { ServiceNodeData, ServiceEdgeData } from "@maple/views/service-map/graph/service-map-utils"
import { liveTopology } from "./live-topology"

const node = (id: string, data: Partial<ServiceNodeData> = {}): NodeBase<ServiceNodeData> => ({
	id,
	position: { x: 0, y: 0 },
	data: {
		label: id,
		kind: "service",
		throughput: 120,
		tracedThroughput: 12,
		hasSampling: true,
		samplingWeight: 10,
		errorRate: 0.03,
		avgLatencyMs: 18,
		selected: false,
		...data,
	},
})
const edge = (
	source: string,
	target: string,
	data: Partial<ServiceEdgeData> = {},
): EdgeBase<ServiceEdgeData> => ({
	id: `${source}->${target}`,
	source,
	target,
	data: {
		callCount: 120,
		callsPerSecond: 2,
		estimatedCallsPerSecond: 20,
		errorCount: 1,
		errorRate: 0.01,
		avgDurationMs: 12,
		maxDurationMs: 240,
		hasSampling: true,
		...data,
	},
})
const empty = new Set<string>()
describe("live 3D topology", () => {
	it("handles collapsed namespaces, queue systems, and missing edge endpoints", () => {
		const topology = liveTopology(
			[
				node("ns", { kind: "namespaceAggregate", label: "workers", nsMemberCount: 8 }),
				node("queue", { kind: "database", dbSystem: "kafka" }),
			],
			[edge("ns", "queue"), edge("absent", "queue")],
			empty,
			empty,
		)
		expect(topology.nodes[0]?.label).toBe("workers (8)")
		expect(topology.nodes[1]?.kind).toBe("queue")
		expect(topology.edges).toHaveLength(1)
		expect(liveTopology([], [], empty, empty)).toEqual({ nodes: [], edges: [] })
	})
})
