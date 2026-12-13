/** Fixture pods and series shared by the Kubernetes pages' baselines, parity, stories and lab. */
import type { ListPodsResponse } from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, String as Str } from "effect"

export type PodRow = ListPodsResponse["data"][number]
export type PodsPage = Readonly<{ data: ReadonlyArray<PodRow>; totalCount: number }>
export type SeriesData = Readonly<{
	rows: ReadonlyArray<Readonly<{ bucket: string; attributeValue: string; value: number }>>
	unit: string
}>

export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>

export const FAILURE: LoadFailure = toLoadFailure(new Error("The warehouse timed out"))

export const pod = (podName: string, saturation: number, overrides: Partial<PodRow> = {}): PodRow => ({
	podName,
	namespace: "default",
	nodeName: "ip-10-0-1-12.ec2.internal",
	clusterName: "prod",
	environment: "production",
	deploymentName: "api",
	statefulsetName: "",
	daemonsetName: "",
	jobName: "",
	qosClass: "Burstable",
	podUid: `uid-${podName}`,
	computeType: "ec2",
	lastSeen: "2026-10-01 12:00:00",
	cpuUsage: 0.4,
	cpuLimitPct: Num.divideUnsafe(saturation, 2),
	memoryLimitPct: 0.3,
	cpuRequestPct: 0.5,
	memoryRequestPct: 0.4,
	cpuUsagePeak: 0.9,
	cpuLimitPctPeak: saturation,
	memoryLimitPctPeak: 0.45,
	saturation,
	// A 2-core, 1 GiB limit: usage over it is the share beside it.
	cpuLimitCores: 2,
	memoryLimitBytes: 1024 ** 3,
	memoryBytesPeak: Num.multiply(0.45, 1024 ** 3),
	...overrides,
})

export const PODS: ReadonlyArray<PodRow> = [
	pod("api-7f9c8d6b5-xk2lp", 0.95),
	pod("api-7f9c8d6b5-q8w2n", 0.62, { qosClass: "Guaranteed" }),
	pod("redis-0", 0.2, { deploymentName: "", statefulsetName: "redis", namespace: "data" }),
	pod("fluent-bit-x2k9", 0.05, { deploymentName: "", daemonsetName: "fluent-bit", computeType: "fargate" }),
]

export const PODS_PAGE: PodsPage = { data: PODS, totalCount: PODS.length }

/** Six buckets of one series, rising, in `unit`. */
export const seriesOf = (name: string, unit = "percent"): SeriesData => ({
	unit,
	rows: Arr.makeBy(6, (index) => ({
		bucket: `2026-10-01 11:${Str.padStart(2, "0")(String(Num.multiply(index, 10)))}:00`,
		attributeValue: name,
		value: Num.sum(0.4, Num.divideUnsafe(index, 20)),
	})),
})
