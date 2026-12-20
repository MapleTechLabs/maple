/** The node detail's fixture summary and states, shared by its baselines, parity, stories and lab. */
import * as Num from "effect/Number"
import type { NodeDetailSummaryResponse } from "@maple/domain/http"
import type { InfraKubernetesNodeSearch } from "../../../route/search"
import {
	type Answer,
	FAILURE,
	PODS_PAGE,
	type PodsPage,
	type SeriesData,
	seriesOf,
} from "../kit/k8s-fixture-data"

export { NOW, WINDOW } from "../hosts-list/fixture-data"

export type NodeSummary = NodeDetailSummaryResponse["data"]
export type NodeDetailSearch = typeof InfraKubernetesNodeSearch.Type
export type NodeMetric = "cpu_usage" | "cpu_utilization" | "memory_usage" | "memory_utilization" | "uptime"

export const NODE_NAME = "ip-10-0-1-12.ec2.internal"

export const SUMMARY: NonNullable<NodeSummary> = {
	nodeName: NODE_NAME,
	clusterName: "prod",
	nodeUid: "4b1f0c2e-9d1a-4c55-8f0e-1d2b3c4d5e6f",
	kubeletVersion: "v1.31.0-eks",
	containerRuntime: "containerd://1.7.11",
	sourceId: "src_k8s",
	firstSeen: "2026-09-20 00:00:00",
	lastSeen: "2026-10-01 12:00:00",
	cpuUsage: 3.4,
	cpuAllocatable: 4,
	cpuUtilization: 0.85,
	memoryUsage: 4e9,
	memoryAllocatable: 16e9,
	memoryUtilization: 0.25,
	uptime: Num.multiply(86_400, 11),
}

export const SERIES: SeriesData = seriesOf(NODE_NAME, "cores")

export type NodeDetailAnswers = Readonly<{
	search?: NodeDetailSearch
	metric?: NodeMetric
	/** `undefined` is still loading. */
	summary?: Answer<NodeSummary>
	pods?: Answer<PodsPage>
	series?: Answer<SeriesData>
}>

const LOADED = {
	summary: { ok: SUMMARY },
	pods: { ok: PODS_PAGE },
	series: { ok: SERIES },
} satisfies NodeDetailAnswers

/** Every state the Foldkit view branched on. */
export const NODE_DETAIL_STATES: ReadonlyArray<readonly [string, NodeDetailAnswers]> = [
	["loading", {}],
	["loaded", LOADED],
	[
		"no-data",
		{
			summary: { ok: null },
			pods: { ok: { data: [], totalCount: 0 } },
			series: { ok: { rows: [], unit: "cores" } },
		},
	],
	["summary-failed", { ...LOADED, summary: { failed: FAILURE } }],
	[
		"bare-summary",
		{
			...LOADED,
			summary: { ok: { ...SUMMARY, clusterName: "", kubeletVersion: "", containerRuntime: "" } },
		},
	],
	["pods-failed", { ...LOADED, pods: { failed: FAILURE } }],
	["pods-loading", { summary: LOADED.summary, series: LOADED.series }],
	["series-failed", { ...LOADED, series: { failed: FAILURE } }],
	["memory-usage", { ...LOADED, series: { ok: seriesOf(NODE_NAME, "bytes") }, metric: "memory_usage" }],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" } },
	],
]
