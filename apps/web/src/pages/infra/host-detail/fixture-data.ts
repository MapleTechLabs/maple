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

const series = (names: ReadonlyArray<string>, unit: string): SeriesData => ({
	unit,
	rows: Arr.flatMap(names, (name, nameIndex) =>
		Arr.makeBy(6, (index) => ({
			bucket: `2026-10-01 11:${Str.padStart(2, "0")(String(Num.multiply(index, 10)))}:00`,
			attributeValue: name,
			value: Num.sum(Num.sum(0.1, Num.divideUnsafe(nameIndex, 10)), Num.divideUnsafe(index, 50)),
		})),
	),
})

export const SERIES = {
	cpu: series(["user", "system", "iowait"], "percent"),
	memory: series(["used", "cached", "free"], "bytes"),
	filesystem: {
		...series(["/", "/var/lib/docker"], "percent"),
		totals: { "/": Num.multiply(200, 1024 ** 3), "/var/lib/docker": Num.multiply(500, 1024 ** 3) },
	},
	network: series(["in", "out"], "bytes_per_second"),
	load15: series(["load15"], "number"),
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

/** Every state the Foldkit view branched on. */
export const HOST_DETAIL_STATES: ReadonlyArray<readonly [string, HostDetailAnswers]> = [
	["loading", {}],
	["error", { summary: { failed: FAILURE }, series: ALL_SERIES }],
	[
		"no-data",
		{
			summary: { ok: null },
			series: {
				cpu: { ok: EMPTY },
				memory: { ok: EMPTY },
				filesystem: { ok: EMPTY },
				network: { ok: EMPTY },
				load15: { ok: EMPTY },
			},
		},
	],
	[
		"no-data-custom-range",
		{
			summary: { ok: null },
			search: { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" },
		},
	],
	["loaded", { summary: { ok: SUMMARY }, series: ALL_SERIES }],
	[
		"series-mixed",
		{
			summary: { ok: SUMMARY },
			series: { cpu: { ok: SERIES.cpu }, memory: { failed: FAILURE }, load15: { ok: SERIES.load15 } },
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
