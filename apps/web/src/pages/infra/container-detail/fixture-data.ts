/** The container detail's fixture summary, series and states, shared by baselines, parity, stories and lab. */
import type { ContainerDetailSummaryResponse } from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, String as Str } from "effect"
import type { InfraContainerSearch } from "../../../route/search"

export { NOW, WINDOW } from "../hosts-list/fixture-data"

export type ContainerSummary = ContainerDetailSummaryResponse["data"]
export type ContainerDetailSearch = typeof InfraContainerSearch.Type
export type ContainerMetric = "cpu" | "memory_percent" | "memory_bytes" | "network" | "disk_io"
export type SeriesData = Readonly<{
	rows: ReadonlyArray<Readonly<{ bucket: string; attributeValue: string; value: number }>>
	unit: string
}>

export const CONTAINER_NAME = "api-gateway-7f9c8d6b5-xk2lp"

export const SUMMARY: NonNullable<ContainerSummary> = {
	containerName: CONTAINER_NAME,
	hostName: "api-prod-1",
	containerId: "3f9a1c2b7d4e",
	imageName: "maple/api:1.42",
	composeProject: "",
	composeService: "",
	runtime: "docker",
	firstSeen: "2026-10-01 00:00:00",
	lastSeen: "2026-10-01 12:00:00",
	cpuPct: 0.93,
	memoryPct: 0.64,
	cpuLimitCores: 2,
	uptimeSeconds: 86_400,
	// The average bytes are the average share of the limit, as live data pairs them.
	memoryBytesAvg: Num.multiply(Num.multiply(Num.multiply(0.64, 1024), 1024), 1024),
	memoryLimitBytes: Num.multiply(Num.multiply(1024, 1024), 1024),
	restartsDelta: 2,
	pidsAvg: 14,
}

export const SERIES: SeriesData = {
	unit: "percent",
	rows: Arr.makeBy(6, (index) => ({
		bucket: `2026-10-01 11:${Str.padStart(2, "0")(String(Num.multiply(index, 10)))}:00`,
		attributeValue: CONTAINER_NAME,
		value: Num.sum(0.4, Num.divideUnsafe(index, 20)),
	})),
}

const FAILURE: LoadFailure = toLoadFailure(new Error("The warehouse timed out"))

type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>

export type ContainerDetailAnswers = Readonly<{
	search?: ContainerDetailSearch
	/** `undefined` is still loading. */
	summary?: Answer<ContainerSummary>
	series?: Answer<SeriesData>
	/** The metric tab picked before the answers land. */
	metric?: ContainerMetric
}>

/** Every state the Foldkit view branched on. */
export const CONTAINER_DETAIL_STATES: ReadonlyArray<readonly [string, ContainerDetailAnswers]> = [
	["loading", {}],
	["error", { summary: { failed: FAILURE }, series: { ok: SERIES } }],
	["no-data", { summary: { ok: null }, series: { ok: { rows: [], unit: "percent" } } }],
	[
		"no-data-custom-range",
		{
			summary: { ok: null },
			series: { ok: { rows: [], unit: "percent" } },
			search: { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" },
		},
	],
	["loaded", { summary: { ok: SUMMARY }, series: { ok: SERIES } }],
	["host-scoped", { summary: { ok: SUMMARY }, series: { ok: SERIES }, search: { host: "api-prod-1" } }],
	[
		"memory-bytes",
		{ summary: { ok: SUMMARY }, series: { ok: { ...SERIES, unit: "bytes" } }, metric: "memory_bytes" },
	],
	["series-failed", { summary: { ok: SUMMARY }, series: { failed: FAILURE } }],
	["series-loading", { summary: { ok: SUMMARY } }],
]
