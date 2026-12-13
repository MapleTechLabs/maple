/** The hosts list's fixture rows and states, shared by its baselines, parity, story tests and lab. */
import * as Num from "effect/Number"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import type { InfraHostsSearch } from "../../../route/search"

export type HostRow = Readonly<{
	hostName: string
	osType: string
	hostArch: string
	cloudProvider: string
	lastSeen: string
	cpuPct: number
	memoryPct: number
	diskPct: number
	load15: number
	cpuCores?: number
	memoryUsedBytes?: number
	memoryTotalBytes?: number
	diskUsedBytes?: number
	diskTotalBytes?: number
}>

export type HostsSearch = typeof InfraHostsSearch.Type

export const WINDOW = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" }
export const NOW = Date.UTC(2026, 9, 1, 12)
export const INGEST_KEY = "maple_sk_0123456789abcdef"

const GIB = 1024 ** 3

/** A 4-core, 16 GiB host with a 100 GiB disk; the figures follow each row's own percents. */
export const host = (hostName: string, cpuPct: number, overrides: Partial<HostRow> = {}): HostRow => {
	const row = {
		hostName,
		osType: "linux",
		hostArch: "amd64",
		cloudProvider: "aws",
		lastSeen: "2026-10-01 12:00:00",
		cpuPct,
		memoryPct: 0.2,
		diskPct: 0.3,
		load15: 0.5,
		cpuCores: 4,
		...overrides,
	}
	return {
		...row,
		memoryUsedBytes: Num.multiply(Num.multiply(row.memoryPct, 16), GIB),
		memoryTotalBytes: Num.multiply(16, GIB),
		diskUsedBytes: Num.multiply(Num.multiply(row.diskPct, 100), GIB),
		diskTotalBytes: Num.multiply(100, GIB),
		...overrides,
	}
}

export const HOSTS: ReadonlyArray<HostRow> = [
	host("api-prod-1.us-east-1.compute.internal", 0.95, { load15: 3.2 }),
	host("api-prod-2.us-east-1.compute.internal", 0.72, { memoryPct: 0.65 }),
	// No figures: an older collector that sends no core count or byte metrics.
	host("worker-1", 0.12, {
		osType: "darwin",
		hostArch: "arm64",
		cloudProvider: "",
		cpuCores: 0,
		memoryUsedBytes: 0,
		memoryTotalBytes: 0,
		diskUsedBytes: 0,
		diskTotalBytes: 0,
	}),
	host("db-replica", 0.4, { lastSeen: "2026-10-01 11:40:00", diskPct: 0.91 }),
]

const FAILURE: LoadFailure = toLoadFailure(new Error("The warehouse timed out"))

export type HostsAnswers = Readonly<{
	search?: HostsSearch
	/** `undefined` is still loading. */
	hosts?: Readonly<{ ok: ReadonlyArray<HostRow> }> | Readonly<{ failed: LoadFailure }>
	isInstallOpen?: boolean
}>

/** Every state the Foldkit view branched on. */
export const HOSTS_STATES: ReadonlyArray<readonly [string, HostsAnswers]> = [
	["loading", {}],
	["error", { hosts: { failed: FAILURE } }],
	["setup-empty", { hosts: { ok: [] } }],
	["loaded", { hosts: { ok: HOSTS } }],
	["scope-saturated", { hosts: { ok: HOSTS }, search: { scope: "saturated" } }],
	["query", { hosts: { ok: HOSTS }, search: { q: "api" } }],
	["filtered-empty", { hosts: { ok: HOSTS }, search: { q: "nothing-matches" } }],
	[
		"custom-range",
		{ hosts: { ok: HOSTS }, search: { startTime: WINDOW.startTime, endTime: WINDOW.endTime } },
	],
	["install-open", { hosts: { ok: HOSTS }, isInstallOpen: true }],
]
