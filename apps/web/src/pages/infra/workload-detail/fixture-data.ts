/** The workload detail's fixture summary and states, shared by its baselines, parity, stories and lab. */
import * as Num from "effect/Number"
import type { WorkloadDetailSummaryResponse } from "@maple/domain/http"
import type { InfraKubernetesWorkloadSearch } from "../../../route/search"
import {
	type Answer,
	FAILURE,
	PODS_PAGE,
	type PodsPage,
	type SeriesData,
	seriesOf,
} from "../kit/k8s-fixture-data"

export { NOW, WINDOW } from "../hosts-list/fixture-data"

export type WorkloadSummary = WorkloadDetailSummaryResponse["data"]
export type WorkloadDetailSearch = typeof InfraKubernetesWorkloadSearch.Type
export type WorkloadMetric = "cpu_limit" | "memory_limit" | "cpu_usage"

export const WORKLOAD_NAME = "checkout-api"

export const SUMMARY: NonNullable<WorkloadSummary> = {
	workloadName: WORKLOAD_NAME,
	kind: "deployment",
	namespace: "shop",
	podCount: 4,
	sourceId: "src_k8s",
	firstSeen: "2026-10-01 00:00:00",
	lastSeen: "2026-10-01 12:00:00",
	avgCpuLimitPct: 0.92,
	avgMemoryLimitPct: 0.4,
	avgCpuUsage: 1.234_567,
	cpuLimitCores: Num.divideUnsafe(1.234_567, 0.92),
	memoryLimitBytes: Num.multiply(2, 1024 ** 3),
	avgMemoryUsage: Num.multiply(Num.multiply(0.4, 2), 1024 ** 3),
}

export const SERIES: SeriesData = seriesOf(WORKLOAD_NAME)

export type WorkloadDetailAnswers = Readonly<{
	search?: WorkloadDetailSearch
	kind?: "deployment" | "statefulset" | "daemonset" | "job"
	metric?: WorkloadMetric
	groupByPod?: boolean
	/** `undefined` is still loading. */
	summary?: Answer<WorkloadSummary>
	pods?: Answer<PodsPage>
	series?: Answer<SeriesData>
}>

const LOADED = {
	summary: { ok: SUMMARY },
	pods: { ok: PODS_PAGE },
	series: { ok: SERIES },
	search: { namespace: "shop" },
} satisfies WorkloadDetailAnswers

/** Every state the Foldkit view branched on. */
export const WORKLOAD_DETAIL_STATES: ReadonlyArray<readonly [string, WorkloadDetailAnswers]> = [
	["loading", {}],
	["loaded", LOADED],
	["statefulset", { ...LOADED, kind: "statefulset" }],
	["no-namespace", { ...LOADED, search: {} }],
	["no-cpu-usage", { ...LOADED, summary: { ok: { ...SUMMARY, avgCpuUsage: Number.NaN } } }],
	[
		"no-data",
		{
			...LOADED,
			summary: { ok: null },
			pods: { ok: { data: [], totalCount: 0 } },
			series: { ok: { rows: [], unit: "percent" } },
		},
	],
	["summary-failed", { ...LOADED, summary: { failed: FAILURE } }],
	["pods-failed", { ...LOADED, pods: { failed: FAILURE } }],
	["pods-loading", { summary: LOADED.summary, series: LOADED.series, search: LOADED.search }],
	["series-failed", { ...LOADED, series: { failed: FAILURE } }],
	["aggregate", { ...LOADED, groupByPod: false }],
	["memory-limit", { ...LOADED, metric: "memory_limit" }],
	[
		"custom-range",
		{
			...LOADED,
			search: { namespace: "shop", startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" },
		},
	],
]
