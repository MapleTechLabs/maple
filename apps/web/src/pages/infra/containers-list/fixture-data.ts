/** The containers list's fixture rows and states, shared by its baselines, parity, story tests and lab. */
import type { ContainerFacetsResponse, ListContainersResponse } from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr } from "effect"
import type { InfraContainersSearch } from "../../../route/search"

export type ContainerRow = ListContainersResponse["data"][number]
export type ContainersPage = Readonly<{ data: ReadonlyArray<ContainerRow>; totalCount: number }>
export type ContainerCounts = Readonly<{
	totalContainers: number
	saturatedContainers: number
	elevatedContainers: number
	staleContainers: number
}>
export type ContainerFacets = ContainerFacetsResponse["data"]
export type ContainersSearch = typeof InfraContainersSearch.Type

export { NOW, WINDOW } from "../hosts-list/fixture-data"

export const container = (
	containerName: string,
	saturation: number,
	overrides: Partial<ContainerRow> = {},
): ContainerRow => ({
	containerName,
	hostName: "build-runner-01",
	containerId: `id-${containerName}`,
	imageName: "redis:7",
	composeProject: "ci-stack",
	composeService: "redis",
	runtime: "docker",
	environment: "ci",
	lastSeen: "2026-10-01 12:00:00",
	cpuPct: Num.divideUnsafe(saturation, 2),
	memoryPct: 0.2,
	cpuPctPeak: saturation,
	memoryPctPeak: 0.3,
	cpuLimitCores: 1,
	// A 512 MiB limit: the peak bytes are the peak share of it.
	memoryLimitBytes: Num.multiply(512, 1024 ** 2),
	memoryBytesPeak: Num.multiply(Num.multiply(overrides.memoryPctPeak ?? 0.3, 512), 1024 ** 2),
	uptimeSeconds: 600,
	saturation,
	...overrides,
})

export const CONTAINERS: ReadonlyArray<ContainerRow> = [
	container("api-gateway-7f9c8d6b5-xk2lp", 0.96, { hostName: "api-prod-1", imageName: "maple/api:1.42" }),
	container("redis-cache", 0.71, { memoryPctPeak: 0.71 }),
	container("worker", 0.18, { composeProject: "", imageName: "", hostName: "worker-1" }),
	container("postgres", 0.4, { lastSeen: "2026-10-01 11:40:00", environment: "prod" }),
]

export const PAGE: ContainersPage = { data: CONTAINERS, totalCount: CONTAINERS.length }

export const COUNTS: ContainerCounts = {
	totalContainers: 4,
	saturatedContainers: 1,
	elevatedContainers: 1,
	staleContainers: 1,
}

const facet = (name: string, count: number) => ({ name, count })

export const FACETS: ContainerFacets = {
	containers: Arr.map(CONTAINERS, (row) => facet(row.containerName, 1)),
	hosts: [facet("build-runner-01", 2), facet("api-prod-1", 1), facet("worker-1", 1)],
	images: [facet("redis:7", 3), facet("maple/api:1.42", 1)],
	composeProjects: [facet("ci-stack", 3)],
	composeServices: [facet("redis", 4)],
	environments: [facet("ci", 3), facet("prod", 1)],
}

export const NO_FACETS: ContainerFacets = {
	containers: [],
	hosts: [],
	images: [],
	composeProjects: [],
	composeServices: [],
	environments: [],
}

const FAILURE: LoadFailure = toLoadFailure(new Error("The warehouse timed out"))

type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>

export type ContainersAnswers = Readonly<{
	search?: ContainersSearch
	/** `undefined` is still loading. */
	containers?: Answer<ContainersPage>
	summary?: Answer<ContainerCounts>
	facets?: Answer<ContainerFacets>
	/** Next pages clicked before the answers land. */
	pageIndex?: number
	isInstallOpen?: boolean
}>

const ALL = { containers: { ok: PAGE }, summary: { ok: COUNTS }, facets: { ok: FACETS } } as const

/** A long fleet: page 2 of 120. */
const SECOND_PAGE: ContainersPage = {
	data: Arr.makeBy(50, (index) => container(`job-${Num.sum(index, 51)}`, 0.5)),
	totalCount: 120,
}

/** Every state the Foldkit view branched on. */
export const CONTAINERS_STATES: ReadonlyArray<readonly [string, ContainersAnswers]> = [
	["loading", {}],
	["error", { containers: { failed: FAILURE }, summary: { ok: COUNTS }, facets: { failed: FAILURE } }],
	[
		"setup-empty",
		{
			containers: { ok: { data: [], totalCount: 0 } },
			summary: { ok: COUNTS },
			facets: { ok: NO_FACETS },
		},
	],
	["loaded", ALL],
	["summary-failed", { ...ALL, summary: { failed: FAILURE } }],
	["facets-failed", { ...ALL, facets: { failed: FAILURE } }],
	["query", { ...ALL, search: { q: "redis" } }],
	[
		"filtered",
		{
			...ALL,
			search: { hostNames: ["build-runner-01"], excludedEnvironments: ["prod"], sortBy: "cpuPct" },
		},
	],
	["filtered-empty", { ...ALL, containers: { ok: { data: [], totalCount: 0 } }, search: { q: "nothing" } }],
	[
		"scope-empty",
		{ ...ALL, containers: { ok: { data: [], totalCount: 0 } }, search: { scope: "saturated" } },
	],
	["paged", { ...ALL, containers: { ok: SECOND_PAGE }, pageIndex: 1 }],
	["first-of-many", { ...ALL, containers: { ok: { ...SECOND_PAGE, totalCount: 120 } } }],
	[
		"custom-range",
		{ ...ALL, search: { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" } },
	],
	[
		"install-open",
		{
			containers: { ok: { data: [], totalCount: 0 } },
			summary: { ok: COUNTS },
			facets: { ok: NO_FACETS },
			isInstallOpen: true,
		},
	],
]
