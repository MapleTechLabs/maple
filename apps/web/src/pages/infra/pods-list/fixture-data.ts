/** The pods list's fixture rows and states, shared by its baselines, parity, stories and lab. */
import * as Num from "effect/Number"
import type { PodDetailSummaryResponse, PodFacetsResponse, PodRestartsResponse } from "@maple/domain/http"
import type { InfraKubernetesPodsSearch } from "../../../route/search"
import {
	type Answer,
	FAILURE,
	PODS,
	PODS_PAGE,
	type PodsPage,
	type SeriesData,
	seriesOf,
} from "../kit/k8s-fixture-data"

export { NOW, WINDOW } from "../hosts-list/fixture-data"

export type PodsSearch = typeof InfraKubernetesPodsSearch.Type
export type PodCounts = Readonly<{
	livePods: number
	endedPods: number
	saturatedPods: number
	elevatedPods: number
	unboundedPods: number
}>
export type PodFacets = PodFacetsResponse["data"]
export type RestartRow = PodRestartsResponse["data"][number]
export type PodSummary = PodDetailSummaryResponse["data"]

export const COUNTS: PodCounts = {
	livePods: 4,
	endedPods: 2,
	saturatedPods: 1,
	elevatedPods: 1,
	unboundedPods: 1,
}

export const FACETS: PodFacets = {
	pods: [{ name: "redis-0", count: 1 }],
	namespaces: [
		{ name: "default", count: 2 },
		{ name: "data", count: 1 },
	],
	nodes: [{ name: "ip-10-0-1-12.ec2.internal", count: 4 }],
	clusters: [{ name: "prod", count: 4 }],
	deployments: [{ name: "api", count: 2 }],
	statefulsets: [{ name: "redis", count: 1 }],
	daemonsets: [{ name: "fluent-bit", count: 1 }],
	jobs: [],
	environments: [{ name: "production", count: 4 }],
	computeTypes: [
		{ name: "ec2", count: 3 },
		{ name: "fargate", count: 1 },
	],
}

export const RESTARTS: ReadonlyArray<RestartRow> = [
	{
		podName: "api-7f9c8d6b5-xk2lp",
		namespace: "default",
		containerName: "api",
		restarts: 3,
		totalRestarts: 7,
		lastTerminatedReason: "OOMKilled",
	},
	{
		podName: "redis-0",
		namespace: "data",
		containerName: "redis",
		restarts: 1,
		totalRestarts: 1,
		lastTerminatedReason: "",
	},
]

/** The first fixture pod, peeked. */
export const PEEK_KEY = "default/api-7f9c8d6b5-xk2lp"

export const PEEK_SUMMARY: NonNullable<PodSummary> = {
	podName: "api-7f9c8d6b5-xk2lp",
	namespace: "default",
	nodeName: "ip-10-0-1-12.ec2.internal",
	clusterName: "prod",
	deploymentName: "api",
	statefulsetName: "",
	daemonsetName: "",
	qosClass: "Burstable",
	podUid: "uid-api",
	computeType: "ec2",
	podStartTime: "2026-10-01 00:00:00",
	sourceId: "src_k8s",
	firstSeen: "2026-10-01 00:00:00",
	lastSeen: "2026-10-01 12:00:00",
	cpuUsage: 0.4,
	cpuLimitPct: 0.95,
	memoryLimitPct: 0.45,
	cpuRequestPct: 1.2,
	memoryRequestPct: 0.6,
	// 0.4 cores is 95% of its limit (shown as share × limit) and 120% of a 1/3-core request;
	// 0.45 of a 1 GiB limit and 0.6 of a 768 MiB request.
	cpuLimitCores: Num.divideUnsafe(0.4, 0.95),
	cpuRequestCores: Num.divideUnsafe(1, 3),
	memoryLimitBytes: 1024 ** 3,
	memoryRequestBytes: Num.multiply(768, 1024 ** 2),
	memoryUsage: Num.multiply(0.45, 1024 ** 3),
}

export const PEEK_SERIES: SeriesData = seriesOf("api-7f9c8d6b5-xk2lp")

export type PodsAnswers = Readonly<{
	search?: PodsSearch
	/** `undefined` is still loading. */
	pods?: Answer<PodsPage>
	restarts?: Answer<ReadonlyArray<RestartRow>>
	summary?: Answer<PodCounts>
	facets?: Answer<PodFacets>
	/** The peeked pod's summary and every one of its series. */
	peekSummary?: Answer<PodSummary>
	peekSeries?: Answer<SeriesData>
	isInstallOpen?: boolean
}>

const EMPTY_FACETS: PodFacets = {
	pods: [],
	namespaces: [],
	nodes: [],
	clusters: [],
	deployments: [],
	statefulsets: [],
	daemonsets: [],
	jobs: [],
	environments: [],
	computeTypes: [],
}

const NONE: PodsPage = { data: [], totalCount: 0 }

const LOADED = {
	pods: { ok: PODS_PAGE },
	restarts: { ok: RESTARTS },
	summary: { ok: COUNTS },
	facets: { ok: FACETS },
} satisfies PodsAnswers

const EMPTY_ORG = {
	pods: { ok: NONE },
	summary: {
		ok: { ...COUNTS, livePods: 0, endedPods: 0, saturatedPods: 0, elevatedPods: 0, unboundedPods: 0 },
	},
	facets: { ok: EMPTY_FACETS },
} satisfies PodsAnswers

/** Every state the Foldkit view branched on. */
export const PODS_STATES: ReadonlyArray<readonly [string, PodsAnswers]> = [
	["loading", {}],
	["error", { pods: { failed: FAILURE }, summary: { failed: FAILURE }, facets: { failed: FAILURE } }],
	["setup-empty", EMPTY_ORG],
	["nothing-running", { ...EMPTY_ORG, summary: { ok: { ...COUNTS, livePods: 0, endedPods: 5 } } }],
	["loaded", LOADED],
	["restarts-loading", { pods: LOADED.pods, summary: LOADED.summary, facets: LOADED.facets }],
	["first-of-many", { ...LOADED, pods: { ok: { data: PODS, totalCount: 120 } } }],
	["scope-ended", { ...LOADED, search: { scope: "ended" } }],
	["scope-empty", { ...LOADED, pods: { ok: NONE }, search: { scope: "saturated" } }],
	["query", { ...LOADED, search: { q: "api" } }],
	["filtered", { ...LOADED, search: { namespaces: ["default"], excludedComputeTypes: ["fargate"] } }],
	["filtered-empty", { ...LOADED, pods: { ok: NONE }, search: { namespaces: ["gone"] } }],
	["sorted", { ...LOADED, search: { sortBy: "podName" } }],
	["summary-failed", { ...LOADED, summary: { failed: FAILURE } }],
	["facets-failed", { ...LOADED, facets: { failed: FAILURE } }],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" } },
	],
	["install-open", { ...EMPTY_ORG, isInstallOpen: true }],
	[
		"peek-open",
		{
			...LOADED,
			search: { peek: PEEK_KEY },
			peekSummary: { ok: PEEK_SUMMARY },
			peekSeries: { ok: PEEK_SERIES },
		},
	],
	["peek-loading", { ...LOADED, search: { peek: PEEK_KEY } }],
	[
		"peek-failed",
		{
			...LOADED,
			search: { peek: PEEK_KEY },
			peekSummary: { failed: FAILURE },
			peekSeries: { failed: FAILURE },
		},
	],
	[
		"peek-no-data",
		{
			...LOADED,
			search: { peek: PEEK_KEY },
			peekSummary: { ok: null },
			peekSeries: { ok: { rows: [], unit: "percent" } },
		},
	],
]
