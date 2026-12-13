/** The Kubernetes nodes list's fixture rows and states, shared by its baselines, parity, stories and lab. */
import * as Num from "effect/Number"
import type { ListNodesResponse, NodeFacetsResponse } from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import type { InfraKubernetesNodesSearch } from "../../../route/search"

export type NodeRow = ListNodesResponse["data"][number]
export type NodeFacets = NodeFacetsResponse["data"]
export type NodesSearch = typeof InfraKubernetesNodesSearch.Type

export { NOW, WINDOW } from "../hosts-list/fixture-data"

export const node = (
	nodeName: string,
	cpuUtilization: number,
	overrides: Partial<NodeRow> = {},
): NodeRow => ({
	nodeName,
	nodeUid: `uid-${nodeName}`,
	clusterName: "prod",
	environment: "production",
	kubeletVersion: "v1.31.0",
	lastSeen: "2026-10-01 12:00:00",
	cpuUsage: Num.multiply(cpuUtilization, 4),
	cpuAllocatable: 4,
	cpuUtilization,
	memoryUsage: 2e9,
	memoryAllocatable: 8e9,
	memoryUtilization: 0.25,
	uptime: 86_400,
	...overrides,
})

const BUSIEST = node("ip-10-0-1-12.ec2.internal", 0.92, { memoryUtilization: 0.81, memoryUsage: 6.5e9 })

export const NODES: ReadonlyArray<NodeRow> = [
	BUSIEST,
	node("ip-10-0-1-40.ec2.internal", 0.35, { uptime: 3_600 }),
	node("ip-10-0-2-7.ec2.internal", 0.1, { lastSeen: "2026-10-01 11:59:00", kubeletVersion: "" }),
	node("ip-10-0-3-99.ec2.internal", 0.05, { lastSeen: "2026-10-01 09:00:00", clusterName: "staging" }),
]

export const FACETS: NodeFacets = {
	nodes: [
		{ name: "ip-10-0-1-12.ec2.internal", count: 1 },
		{ name: "ip-10-0-1-40.ec2.internal", count: 1 },
	],
	clusters: [
		{ name: "prod", count: 3 },
		{ name: "staging", count: 1 },
	],
	environments: [{ name: "production", count: 4 }],
}

const EMPTY_FACETS: NodeFacets = { nodes: [], clusters: [], environments: [] }

export const FAILURE: LoadFailure = toLoadFailure(new Error("The warehouse timed out"))

type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>

export type NodesAnswers = Readonly<{
	search?: NodesSearch
	/** `undefined` is still loading. */
	nodes?: Answer<ReadonlyArray<NodeRow>>
	facets?: Answer<NodeFacets>
	isInstallOpen?: boolean
}>

const LOADED = { nodes: { ok: NODES }, facets: { ok: FACETS } } satisfies NodesAnswers

/** Every state the Foldkit view branched on. */
export const NODES_STATES: ReadonlyArray<readonly [string, NodesAnswers]> = [
	["loading", {}],
	["error", { nodes: { failed: FAILURE }, facets: { failed: FAILURE } }],
	["setup-empty", { nodes: { ok: [] }, facets: { ok: EMPTY_FACETS } }],
	["loaded", LOADED],
	["status-ended", { ...LOADED, search: { status: "ended" } }],
	["query", { ...LOADED, search: { q: "ip-10-0-1" } }],
	["filtered-empty", { ...LOADED, search: { q: "nothing-matches" } }],
	["status-empty", { ...LOADED, nodes: { ok: [BUSIEST] }, search: { status: "idle" } }],
	["filtered", { ...LOADED, search: { clusters: ["prod"] } }],
	["filtered-none", { nodes: { ok: [] }, facets: { ok: FACETS }, search: { clusters: ["gone"] } }],
	["facets-loading", { nodes: { ok: NODES } }],
	["facets-failed", { nodes: { ok: NODES }, facets: { failed: FAILURE } }],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" } },
	],
	["install-open", { nodes: { ok: [] }, facets: { ok: EMPTY_FACETS }, isInstallOpen: true }],
]
