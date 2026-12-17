/** The workloads list's fixture rows and states, shared by its baselines, parity, stories and lab. */
import * as Num from "effect/Number"
import type { ListWorkloadsResponse, WorkloadFacetsResponse } from "@maple/domain/http"
import type { InfraSurfaceLiteral } from "@maple/domain/http"
import { PENDING_INTEGRATIONS } from "../../../data/infra-surfaces"
import type { InfraKubernetesWorkloadsSearch } from "../../../route/search"
import { type Answer, FAILURE } from "../kit/k8s-fixture-data"

export { NOW, WINDOW } from "../hosts-list/fixture-data"

export type WorkloadRow = ListWorkloadsResponse["data"][number]
export type WorkloadFacets = WorkloadFacetsResponse["data"]
export type WorkloadsSearch = typeof InfraKubernetesWorkloadsSearch.Type

/** The sidebar's presence probe as a fixture: pending, a reporting cluster, or none. */
export type Presence = "pending" | "reporting" | "none"

const PRESENCE = {
	pending: null,
	reporting: ["k8sPods"],
	none: [],
} satisfies Readonly<Record<Presence, ReadonlyArray<InfraSurfaceLiteral> | null>>

export const infraSurfacesOf = (presence: Presence) => ({
	presence: PRESENCE[presence],
	isPresenceFailed: false,
	isConfirmed: true,
	integrations: PENDING_INTEGRATIONS,
})

export const workload = (
	workloadName: string,
	peak: number,
	overrides: Partial<WorkloadRow> = {},
): WorkloadRow => ({
	workloadName,
	namespace: "default",
	clusterName: "prod",
	environment: "production",
	podCount: 3,
	lastSeen: "2026-10-01 12:00:00",
	desiredReplicas: 3,
	readyReplicas: 3,
	failedPods: 0,
	restarts: 0,
	lastTerminatedReason: "",
	peakCpuLimitPct: peak,
	peakMemoryLimitPct: 0.3,
	cpuUsage: 1.2,
	cpuLimitCores: 2,
	memoryLimitBytes: Num.multiply(4, 1024 ** 3),
	...overrides,
})

export const WORKLOADS: ReadonlyArray<WorkloadRow> = [
	workload("checkout-api", 0.95, { restarts: 4, lastTerminatedReason: "OOMKilled", readyReplicas: 2 }),
	workload("payments", 0.7, { namespace: "shop" }),
	workload("search", 0.2, { desiredReplicas: null, readyReplicas: null }),
	workload("legacy-cron", 0.1, { lastSeen: "2026-10-01 09:00:00" }),
]

export const FACETS: WorkloadFacets = {
	workloads: [{ name: "checkout-api", count: 1 }],
	namespaces: [
		{ name: "default", count: 3 },
		{ name: "shop", count: 1 },
	],
	clusters: [{ name: "prod", count: 4 }],
	environments: [{ name: "production", count: 4 }],
	computeTypes: [{ name: "ec2", count: 4 }],
}

const EMPTY_FACETS: WorkloadFacets = {
	workloads: [],
	namespaces: [],
	clusters: [],
	environments: [],
	computeTypes: [],
}

export type WorkloadsAnswers = Readonly<{
	search?: WorkloadsSearch
	presence?: Presence
	/** `undefined` is still loading. */
	workloads?: Answer<ReadonlyArray<WorkloadRow>>
	facets?: Answer<WorkloadFacets>
	isInstallOpen?: boolean
}>

const LOADED = { workloads: { ok: WORKLOADS }, facets: { ok: FACETS } } satisfies WorkloadsAnswers
const NONE = { workloads: { ok: [] }, facets: { ok: EMPTY_FACETS } } satisfies WorkloadsAnswers

/** Every state the Foldkit view branched on. */
export const WORKLOADS_STATES: ReadonlyArray<readonly [string, WorkloadsAnswers]> = [
	["loading", {}],
	["error", { workloads: { failed: FAILURE }, facets: { failed: FAILURE } }],
	["loaded", LOADED],
	["statefulsets", { ...LOADED, search: { kind: "statefulset" } }],
	["jobs", { ...LOADED, search: { kind: "job" } }],
	["scope-saturated", { ...LOADED, search: { scope: "saturated" } }],
	[
		"scope-empty",
		{ ...LOADED, workloads: { ok: [WORKLOADS[2] ?? workload("x", 0)] }, search: { scope: "stale" } },
	],
	["query", { ...LOADED, search: { q: "pay" } }],
	["filtered-empty", { ...LOADED, search: { q: "nothing-matches" } }],
	["filtered", { ...LOADED, search: { namespaces: ["default"] } }],
	["filtered-none", { ...NONE, search: { namespaces: ["gone"] } }],
	["facets-failed", { workloads: LOADED.workloads, facets: { failed: FAILURE } }],
	["setup-empty", NONE],
	["probe-pending", { ...NONE, presence: "pending" }],
	["kind-empty", { ...NONE, presence: "reporting", search: { kind: "daemonset" } }],
	["no-cluster", { ...NONE, presence: "none" }],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" } },
	],
	["install-open", { ...NONE, isInstallOpen: true }],
]
