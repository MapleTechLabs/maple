/** The pods list's scopes, facets, sort and paging: pure, shared by the page, its parts and tests. */
import { encodeJson } from "@maple/views/data/request-key"
import { Array as Arr, Option, Record as Rec, Schema, String as Str } from "effect"
import { podKey } from "../../../../page/infra/kubernetes/pod-restarts"
import type { SortDir } from "../../../../page/kit/table-sort"
import type { InfraKubernetesPodsSearch } from "../../../../route/search"
import type { PodRow } from "../../../queries/kubernetes"
import type { PodSortKey as PodSortKeyType } from "../kit/PodTable"

export type Search = typeof InfraKubernetesPodsSearch.Type

export const PAGE_SIZE = 50

export const PodScope = Schema.Literals(["saturated", "elevated", "unbounded", "ended"])
export type PodScope = typeof PodScope.Type

export const PodSortKey = Schema.Literals([
	"saturation",
	"cpuUsage",
	"cpuLimitPct",
	"memoryLimitPct",
	"podName",
	"lastSeen",
])

export const Facet = Schema.Literals([
	"namespaces",
	"podNames",
	"nodeNames",
	"clusters",
	"deployments",
	"statefulsets",
	"daemonsets",
	"jobs",
	"environments",
	"computeTypes",
])
export type Facet = typeof Facet.Type

export const EXCLUDED_OF = {
	namespaces: "excludedNamespaces",
	podNames: "excludedPodNames",
	nodeNames: "excludedNodeNames",
	clusters: "excludedClusters",
	deployments: "excludedDeployments",
	statefulsets: "excludedStatefulsets",
	daemonsets: "excludedDaemonsets",
	jobs: "excludedJobs",
	environments: "excludedEnvironments",
	computeTypes: "excludedComputeTypes",
} as const satisfies Record<Facet, string>

export const FilterParam = Schema.Literals([...Facet.literals, ...Rec.values(EXCLUDED_OF)])
export type FilterParam = typeof FilterParam.Type

export const filtersOf = (search: Search) => ({
	podNames: search.podNames,
	namespaces: search.namespaces,
	nodeNames: search.nodeNames,
	clusters: search.clusters,
	deployments: search.deployments,
	statefulsets: search.statefulsets,
	daemonsets: search.daemonsets,
	jobs: search.jobs,
	environments: search.environments,
	computeTypes: search.computeTypes,
	excludedPodNames: search.excludedPodNames,
	excludedNamespaces: search.excludedNamespaces,
	excludedNodeNames: search.excludedNodeNames,
	excludedClusters: search.excludedClusters,
	excludedDeployments: search.excludedDeployments,
	excludedStatefulsets: search.excludedStatefulsets,
	excludedDaemonsets: search.excludedDaemonsets,
	excludedJobs: search.excludedJobs,
	excludedEnvironments: search.excludedEnvironments,
	excludedComputeTypes: search.excludedComputeTypes,
})

export const hasFilters = (search: Search): boolean =>
	Arr.some(Rec.values(filtersOf(search)), (values) => (values?.length ?? 0) > 0)

export const sortOf = (search: Search) => {
	const sortBy: PodSortKeyType = search.sortBy ?? "saturation"
	const sortDir: SortDir = search.sortDir ?? (sortBy === "podName" ? "asc" : "desc")
	return { sortBy, sortDir }
}

/** What restarts paging: filters, the debounced search, the scope and the sort. */
export const resetKeyOf = (search: Search, debouncedQuery: string) =>
	encodeJson({
		filters: filtersOf(search),
		q: Str.trim(debouncedQuery),
		scope: search.scope,
		...sortOf(search),
	})

export const pageIndexOf = (
	page: Readonly<{ resetKey: string; index: number }>,
	search: Search,
	debouncedQuery: string,
) => (page.resetKey === resetKeyOf(search, debouncedQuery) ? page.index : 0)

/** The search with only its time window. */
export { pickTimeSearch as windowOnly } from "../../../../page/kit/view-tabs"

/** The peeked pod, where it sits in the page and the page's length; a key no row matches is none. */
export type Peek = Readonly<{ pod: PodRow; index: number; count: number }>

export const resolvePeek = (pods: ReadonlyArray<PodRow>, key: string | undefined): Peek | null =>
	Option.getOrNull(
		Option.flatMap(
			key === undefined ? Option.none() : Arr.findFirstIndex(pods, (pod) => podKey(pod) === key),
			(index) => Option.map(Arr.get(pods, index), (pod) => ({ pod, index, count: pods.length })),
		),
	)
