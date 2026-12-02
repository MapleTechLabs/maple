/** The containers list's URL reading: filters, sort, the page index and the reads' args. */
import { encodeJson } from "@maple/views/data/request-key"
import { Array as Arr, Record as Rec, Schema, String as Str } from "effect"
import type { SortDir } from "../../../../page/kit/table-sort"
import type { InfraContainersSearch } from "../../../../route/search"

export type Search = typeof InfraContainersSearch.Type

export const PAGE_SIZE = 50

export const ContainerScope = Schema.Literals(["saturated", "elevated", "stale"])
export type ContainerScope = typeof ContainerScope.Type

export const ContainerSortKey = Schema.Literals([
	"saturation",
	"cpuPct",
	"memoryPct",
	"containerName",
	"lastSeen",
])
export type ContainerSortKey = typeof ContainerSortKey.Type

/** A facet by its include param. */
export const Facet = Schema.Literals([
	"containerNames",
	"images",
	"hostNames",
	"composeProjects",
	"composeServices",
	"environments",
])
export type Facet = typeof Facet.Type

export const EXCLUDED_OF = {
	containerNames: "excludedContainerNames",
	images: "excludedImages",
	hostNames: "excludedHostNames",
	composeProjects: "excludedComposeProjects",
	composeServices: "excludedComposeServices",
	environments: "excludedEnvironments",
} as const satisfies Record<Facet, string>

export const FilterParam = Schema.Literals([
	"containerNames",
	"images",
	"hostNames",
	"composeProjects",
	"composeServices",
	"environments",
	"excludedContainerNames",
	"excludedImages",
	"excludedHostNames",
	"excludedComposeProjects",
	"excludedComposeServices",
	"excludedEnvironments",
])
export type FilterParam = typeof FilterParam.Type

/** The container filters the URL carries. */
export const filtersOf = (search: Search) => ({
	containerNames: search.containerNames,
	hostNames: search.hostNames,
	images: search.images,
	composeProjects: search.composeProjects,
	composeServices: search.composeServices,
	environments: search.environments,
	excludedContainerNames: search.excludedContainerNames,
	excludedHostNames: search.excludedHostNames,
	excludedImages: search.excludedImages,
	excludedComposeProjects: search.excludedComposeProjects,
	excludedComposeServices: search.excludedComposeServices,
	excludedEnvironments: search.excludedEnvironments,
})

export const hasFilters = (search: Search): boolean =>
	Arr.some(Rec.values(filtersOf(search)), (values) => (values?.length ?? 0) > 0)

export const sortOf = (search: Search) => {
	const sortBy: ContainerSortKey = search.sortBy ?? "saturation"
	const sortDir: SortDir = search.sortDir ?? (sortBy === "containerName" ? "asc" : "desc")
	return { sortBy, sortDir }
}

/** The page index survives only while this key (filters, search, scope, sort) is unchanged. */
export const resetKeyOf = (search: Search, debouncedQuery: string): string =>
	encodeJson({
		filters: filtersOf(search),
		q: Str.trim(debouncedQuery),
		scope: search.scope,
		...sortOf(search),
	})

export type PageIndex = Readonly<{ resetKey: string; index: number }>

export const pageIndexOf = (page: PageIndex, search: Search, debouncedQuery: string): number =>
	page.resetKey === resetKeyOf(search, debouncedQuery) ? page.index : 0

/** The window only: Clear all filters keeps the range. */
export const windowOnly = (search: Search): Search => ({
	startTime: search.startTime,
	endTime: search.endTime,
	timePreset: search.timePreset,
})
