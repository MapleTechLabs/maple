/** The host detail's fixture summary, series and states, shared by baselines, parity, stories and lab. */
import type { HostDetailSummaryResponse } from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, String as Str } from "effect"
import type { InfraHostSearch } from "../../../route/search"

export { NOW, WINDOW } from "../hosts-list/fixture-data"

export type HostSummary = HostDetailSummaryResponse["data"]
export type HostDetailSearch = typeof InfraHostSearch.Type
export type HostMetric = "cpu" | "memory" | "filesystem" | "network" | "load15"
export type SeriesData = Readonly<{
	rows: ReadonlyArray<Readonly<{ bucket: string; attributeValue: string; value: number }>>
	unit: string
	totals?: Readonly<Record<string, number>>
}>

export const HOST_NAME = "api-prod-1.us-east-1.compute.internal"

export const SUMMARY: NonNullable<HostSummary> = {
	hostName: HOST_NAME,
	osType: "linux",
	hostArch: "amd64",
	cloudProvider: "aws",
	cloudRegion: "us-east-1",
	firstSeen: "2026-09-20 08:00:00",
	lastSeen: "2026-10-01 11:59:30",
	cpuPct: 0.91,
	memoryPct: 0.62,
	diskPct: 0.35,
	load15: 3.2,
	cpuCores: 8,
	memoryUsedBytes: Num.multiply(Num.multiply(0.62, 16), 1024 ** 3),
	memoryTotalBytes: Num.multiply(16, 1024 ** 3),
	diskUsedBytes: Num.multiply(Num.multiply(0.35, 200), 1024 ** 3),
	diskTotalBytes: Num.multiply(200, 1024 ** 3),
}

const BUCKET_COUNT = 60

const bucketAt = (index: number): string => `2026-10-01 11:${Str.padStart(2, "0")(String(index))}:00`

/** Deterministic smooth wave with a realistic mid-window traffic burst. */
const wave = (index: number, base: number, amp: number, phase: number, spike = 0): number => {
	const t = Num.divideUnsafe(index, Num.decrement(BUCKET_COUNT))
	const primary = Math.sin(Num.sum(Num.multiply(t, Num.multiply(Math.PI, 4)), phase))
	const harmonic = Math.sin(Num.sum(Num.multiply(t, Num.multiply(Math.PI, 11)), Num.multiply(phase, 1.7)))
	const dist = Num.subtract(t, 0.72)
	const burst = Num.multiply(spike, Math.exp(Num.multiply(-38, Num.multiply(dist, dist))))
	return Num.ReducerMax.combine(
		0,
		Num.sum(
			Num.sum(
				base,
				Num.multiply(amp, Num.sum(Num.multiply(primary, 0.7), Num.multiply(harmonic, 0.3))),
			),
			burst,
		),
	)
}

const hostCpuSeries = (): SeriesData => ({
	unit: "percent",
	rows: Arr.flatMap(Arr.range(0, Num.decrement(BUCKET_COUNT)), (index) => {
		const bucket = bucketAt(index)
		const user = Num.ReducerMin.combine(0.62, wave(index, 0.34, 0.12, 0.2, 0.24))
		const system = Num.ReducerMin.combine(0.22, wave(index, 0.11, 0.04, 1.4, 0.08))
		const iowait = Num.ReducerMin.combine(0.14, wave(index, 0.04, 0.02, 2.5, 0.07))
		const steal = Num.ReducerMin.combine(0.04, wave(index, 0.008, 0.005, 0.8, 0.015))
		// Real OTel hostmetrics sends `idle` alongside active modes; chart normalization drops it.
		const idle = Num.ReducerMax.combine(
			0,
			Num.subtract(1, Num.sum(Num.sum(user, system), Num.sum(iowait, steal))),
		)
		return [
			{ bucket, attributeValue: "idle", value: idle },
			{ bucket, attributeValue: "user", value: user },
			{ bucket, attributeValue: "system", value: system },
			{ bucket, attributeValue: "iowait", value: iowait },
			{ bucket, attributeValue: "steal", value: steal },
		]
	}),
})

const hostMemorySeries = (): SeriesData => ({
	unit: "percent",
	rows: Arr.flatMap(Arr.range(0, Num.decrement(BUCKET_COUNT)), (index) => {
		const bucket = bucketAt(index)
		const used = Num.ReducerMin.combine(0.75, wave(index, 0.56, 0.05, 0.4, 0.09))
		const buffered = Num.ReducerMin.combine(0.08, wave(index, 0.045, 0.01, 1.9))
		const cached = Num.ReducerMin.combine(0.24, wave(index, 0.17, 0.025, 3.1))
		// Linux sends `slab_reclaimable` (already inside `cached`) and `free`; normalization filters both.
		const slabReclaimable = Num.multiply(cached, 0.3)
		const free = Num.ReducerMax.combine(0, Num.subtract(1, Num.sum(Num.sum(used, buffered), cached)))
		return [
			{ bucket, attributeValue: "free", value: free },
			{ bucket, attributeValue: "cached", value: cached },
			{ bucket, attributeValue: "slab_reclaimable", value: slabReclaimable },
			{ bucket, attributeValue: "buffered", value: buffered },
			{ bucket, attributeValue: "used", value: used },
		]
	}),
})

const hostFilesystemSeries = (): SeriesData => ({
	unit: "percent",
	totals: { "/": Num.multiply(200, 1024 ** 3), "/var/lib/docker": Num.multiply(500, 1024 ** 3) },
	rows: Arr.flatMap(Arr.range(0, Num.decrement(BUCKET_COUNT)), (index) => {
		const bucket = bucketAt(index)
		const drift = Num.multiply(Num.divideUnsafe(index, BUCKET_COUNT), 0.03)
		return [
			{ bucket, attributeValue: "/", value: Num.sum(0.34, drift) },
			{ bucket, attributeValue: "/var/lib/docker", value: Num.sum(0.58, Num.multiply(drift, 1.4)) },
		]
	}),
})

const hostNetworkSeries = (): SeriesData => ({
	unit: "bytes_per_second",
	rows: Arr.flatMap(Arr.range(0, Num.decrement(BUCKET_COUNT)), (index) => {
		const bucket = bucketAt(index)
		return [
			{ bucket, attributeValue: "receive", value: wave(index, 14_500_000, 5_500_000, 0.3, 18_000_000) },
			{ bucket, attributeValue: "transmit", value: wave(index, 9_200_000, 3_400_000, 1.1, 11_000_000) },
		]
	}),
})

const hostLoadSeries = (): SeriesData => ({
	unit: "load",
	rows: Arr.map(Arr.range(0, Num.decrement(BUCKET_COUNT)), (index) => ({
		bucket: bucketAt(index),
		attributeValue: "",
		value: wave(index, 2.35, 0.55, 0.5, 1.9),
	})),
})

export const SERIES = {
	cpu: hostCpuSeries(),
	memory: hostMemorySeries(),
	filesystem: hostFilesystemSeries(),
	network: hostNetworkSeries(),
	load15: hostLoadSeries(),
} satisfies Readonly<Record<HostMetric, SeriesData>>

const FAILURE: LoadFailure = toLoadFailure(new Error("The warehouse timed out"))

type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>

export type HostDetailAnswers = Readonly<{
	search?: HostDetailSearch
	/** `undefined` is still loading. */
	summary?: Answer<HostSummary>
	/** Per metric; a metric left out is still loading. */
	series?: Partial<Record<HostMetric, Answer<SeriesData>>>
}>

const ALL_SERIES = {
	cpu: { ok: SERIES.cpu },
	memory: { ok: SERIES.memory },
	filesystem: { ok: SERIES.filesystem },
	network: { ok: SERIES.network },
	load15: { ok: SERIES.load15 },
} satisfies Partial<Record<HostMetric, Answer<SeriesData>>>

const EMPTY = { rows: [], unit: "percent" }
const ALL_EMPTY = {
	cpu: { ok: EMPTY },
	memory: { ok: EMPTY },
	filesystem: { ok: EMPTY },
	network: { ok: EMPTY },
	load15: { ok: EMPTY },
} satisfies Partial<Record<HostMetric, Answer<SeriesData>>>

/** Every state the Foldkit view branched on. */
export const HOST_DETAIL_STATES: ReadonlyArray<readonly [string, HostDetailAnswers]> = [
	["loading", {}],
	["error", { summary: { failed: FAILURE }, series: ALL_SERIES }],
	["no-data", { summary: { ok: null }, series: ALL_EMPTY }],
	[
		"no-data-custom-range",
		{
			summary: { ok: null },
			series: ALL_EMPTY,
			search: { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" },
		},
	],
	["loaded", { summary: { ok: SUMMARY }, series: ALL_SERIES }],
	[
		"series-mixed",
		{
			summary: { ok: SUMMARY },
			series: {
				cpu: { ok: SERIES.cpu },
				memory: { failed: FAILURE },
				filesystem: { ok: EMPTY },
				load15: { ok: SERIES.load15 },
			},
		},
	],
	[
		"no-cloud",
		{
			summary: {
				ok: { ...SUMMARY, cloudProvider: "", cloudRegion: "", osType: "darwin", hostArch: "arm64" },
			},
			series: ALL_SERIES,
		},
	],
]
