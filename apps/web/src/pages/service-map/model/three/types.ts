import type { ServicePlatform } from "@maple/web-data/warehouse/service-map"

export type Vec3 = readonly [number, number, number]

export type Node3DKind = "edge" | "service" | "database" | "queue" | "external"

export interface Node3D {
	id: string
	label: string
	kind: Node3DKind
	/** OTel `service.namespace`; drives the vertical column a node sits in. */
	namespace: string
	platform: ServicePlatform
	/** OTel `process.runtime.name`, shared with the 2D map. */
	runtime?: string | undefined
	/** Requests per second handled by the node. */
	throughput: number
	errorRate: number
	hasSampling?: boolean | undefined
	dimmed?: boolean | undefined
	p95LatencyMs?: number | undefined
	/** `db.system` / messaging system, for database and queue nodes. */
	system?: string | undefined
}

export interface Edge3D {
	source: string
	target: string
	callsPerSecond: number
	errorRate: number
	hasSampling?: boolean | undefined
	dimmed?: boolean | undefined
	avgLatencyMs: number
	maxLatencyMs?: number | undefined
	relation?: "hyperdrive-origin" | undefined
	p95LatencyMs?: number | undefined
}

export interface Topology3D {
	nodes: ReadonlyArray<Node3D>
	edges: ReadonlyArray<Edge3D>
}
