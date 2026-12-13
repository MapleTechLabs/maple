/** The Railway service page's fixture rows and states, shared by its baselines, parity, story tests and lab. */
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr } from "effect"
import type { TracedService } from "../model/kit/traced"
import type { RailwayServiceRow, RailwayServiceTimeseriesRow } from "../model/railway/model"
import type { InfraRailwayServiceSearch } from "../../../route/search"

export type ServiceSearch = typeof InfraRailwayServiceSearch.Type

export const SERVICE_ID = "svc_api"
export const NOW = Date.UTC(2026, 9, 1, 12)

type Answer<A> = { readonly ok: A } | { readonly failed: LoadFailure }

export type ServiceAnswers = Readonly<{
	search?: ServiceSearch
	services?: Answer<ReadonlyArray<RailwayServiceRow>>
	series?: Answer<ReadonlyArray<RailwayServiceTimeseriesRow>>
	traced?: Answer<ReadonlyArray<TracedService>>
	/** The chart library and theme colours answered; unset, the charts draw their skeleton. */
	chartEnv?: boolean
}>

export const SERVICE: RailwayServiceRow = {
	environmentId: "env_prod",
	serviceId: SERVICE_ID,
	serviceName: "api",
	projectName: "acme-shop",
	environmentName: "production",
	cpuAvg: 1.5,
	cpuMax: 3,
	cpuLimit: 8,
	memoryAvg: 1e9,
	memoryMax: 2e9,
	memoryLimit: 16e9,
	replicas: 2,
	lastSeen: "2026-10-01 11:58:00",
}

const OTHER: RailwayServiceRow = { ...SERVICE, serviceId: "svc_web", serviceName: "web" }

/** Half-hour buckets across the default 6h window. */
const BUCKETS = [
	"2026-10-01 06:00:00",
	"2026-10-01 06:30:00",
	"2026-10-01 07:00:00",
	"2026-10-01 07:30:00",
	"2026-10-01 08:00:00",
	"2026-10-01 08:30:00",
	"2026-10-01 09:00:00",
	"2026-10-01 09:30:00",
	"2026-10-01 10:00:00",
	"2026-10-01 10:30:00",
	"2026-10-01 11:00:00",
	"2026-10-01 11:30:00",
]

export const SERIES: ReadonlyArray<RailwayServiceTimeseriesRow> = Arr.makeBy(12, (index) => ({
	bucket: BUCKETS[index] ?? "",
	cpuAvg: Num.sum(1, Num.multiply(Num.remainder(index, 4), 0.25)),
	cpuMax: Num.sum(2, Num.multiply(Num.remainder(index, 3), 0.5)),
	cpuLimit: 8,
	memoryAvg: Num.sum(9e8, Num.multiply(index, 1e7)),
	memoryMax: Num.sum(1.6e9, Num.multiply(index, 2e7)),
	memoryLimit: 16e9,
	networkRx: Num.sum(2e6, Num.multiply(index, 1e5)),
	networkTx: Num.sum(1e6, Num.multiply(index, 5e4)),
	diskVolume: 4e9,
	diskEphemeral: Num.sum(2e8, Num.multiply(index, 1e6)),
	replicas: 2,
}))

export const traced = (...names: ReadonlyArray<string>): ReadonlyArray<TracedService> =>
	Arr.map(names, (serviceName) => ({ serviceName, errorRate: 0, throughput: 1, p95LatencyMs: 5 }))

const failure = (message: string) => toLoadFailure(new Error(message))
const ok = <A>(value: A) => ({ ok: value })

const SEARCH = { environmentId: "env_prod" }

const LOADED: ServiceAnswers = {
	search: SEARCH,
	services: ok([SERVICE, OTHER]),
	series: ok(SERIES),
	traced: ok(traced("web", "api")),
	chartEnv: true,
}

export const SERVICE_STATES: ReadonlyArray<readonly [string, ServiceAnswers]> = [
	["loading", { search: SEARCH }],
	["loaded", LOADED],
	["charts-loading", { ...LOADED, chartEnv: false }],
	["untraced", { ...LOADED, traced: ok(traced("web")) }],
	[
		"traced-loading",
		{ search: SEARCH, services: ok([SERVICE, OTHER]), series: ok(SERIES), chartEnv: true },
	],
	["no-row", { ...LOADED, services: ok([OTHER]) }],
	["no-limits", { ...LOADED, services: ok([{ ...SERVICE, cpuLimit: 0, memoryLimit: 0 }]) }],
	["unnamed", { ...LOADED, services: ok([{ ...SERVICE, serviceName: "" }]) }],
	["series-failed", { ...LOADED, series: { failed: failure("warehouse timeout") } }],
	["series-empty", { ...LOADED, series: ok([]) }],
	[
		"custom-range",
		{
			...LOADED,
			search: { ...SEARCH, startTime: "2026-09-30 00:00:00", endTime: "2026-09-30 12:00:00" },
		},
	],
]
