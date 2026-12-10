// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The pods list's filter rail and its applied filter chips (Effect UI), as `page/infra/kubernetes/pods/view-filters`. */
import type { Html } from "effect/ui/html"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ActiveFilterChips } from "@maple/views/kit/filters/ActiveFilterChips"
import { FilterSection } from "@maple/views/kit/filters/FilterSection"
import type { FilterSectionsMessage, FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import {
	FilterSidebarBody,
	FilterSidebarEmpty,
	FilterSidebarError,
	FilterSidebarFrame,
	FilterSidebarHeader,
	FilterSidebarLoading,
} from "@maple/views/kit/filters/FilterSidebar"
import { facetChips } from "@maple/views/kit/filters/facet-lists"
import { Array as Arr, Record as Rec } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { PodFacets } from "../../../queries/kubernetes"
import { failureOf, valueOf } from "../kit/results"
import { EXCLUDED_OF, type Facet, type FilterParam, hasFilters, type Search } from "./derive"

const SECTIONS: ReadonlyArray<
	Readonly<{
		title: string
		facet: Facet
		options: keyof PodFacets
		isSearchable: boolean
		defaultOpen: boolean
	}>
> = [
	{ title: "Pod", facet: "podNames", options: "pods", isSearchable: true, defaultOpen: true },
	{
		title: "Namespace",
		facet: "namespaces",
		options: "namespaces",
		isSearchable: false,
		defaultOpen: true,
	},
	{ title: "Cluster", facet: "clusters", options: "clusters", isSearchable: false, defaultOpen: false },
	{ title: "Node", facet: "nodeNames", options: "nodes", isSearchable: true, defaultOpen: false },
	{
		title: "Deployment",
		facet: "deployments",
		options: "deployments",
		isSearchable: true,
		defaultOpen: false,
	},
	{
		title: "StatefulSet",
		facet: "statefulsets",
		options: "statefulsets",
		isSearchable: true,
		defaultOpen: false,
	},
	{
		title: "DaemonSet",
		facet: "daemonsets",
		options: "daemonsets",
		isSearchable: true,
		defaultOpen: false,
	},
	{ title: "Job", facet: "jobs", options: "jobs", isSearchable: true, defaultOpen: false },
	{
		title: "Environment",
		facet: "environments",
		options: "environments",
		isSearchable: false,
		defaultOpen: false,
	},
	{
		title: "Compute type",
		facet: "computeTypes",
		options: "computeTypes",
		isSearchable: false,
		defaultOpen: false,
	},
]

export type FiltersRailInputs<M> = Readonly<{
	search: Search
	sections: FilterSectionsModel
	toSectionsMessage: (message: FilterSectionsMessage) => M
	onToggle: (facet: Facet, name: string) => M
	onOnly: (facet: Facet, name: string) => M
	onExclude: (facet: Facet, name: string) => M
	onClear: M
}>

const LoadedRail = <M>(h: Html.H<M>, inputs: FiltersRailInputs<M>, facets: PodFacets, isWaiting: boolean) => {
	const isFiltered = hasFilters(inputs.search)
	if (!isFiltered && Arr.every(Rec.values(facets), (options) => options.length === 0))
		return FilterSidebarEmpty(h)
	return FilterSidebarFrame(h, { isWaiting }).children(
		FilterSidebarHeader(h, isFiltered ? { onClear: inputs.onClear } : {}),
		FilterSidebarBody(
			h,
			"pods-filters",
			Arr.map(SECTIONS, (section) =>
				FilterSection(h, {
					title: section.title,
					options: facets[section.options],
					selected: inputs.search[section.facet] ?? [],
					excluded: inputs.search[EXCLUDED_OF[section.facet]] ?? [],
					isSearchable: section.isSearchable,
					defaultOpen: section.defaultOpen,
					sections: inputs.sections,
					toSectionsMessage: inputs.toSectionsMessage,
					onToggle: (name) => inputs.onToggle(section.facet, name),
					onOnly: (name) => inputs.onOnly(section.facet, name),
					onExclude: (name) => inputs.onExclude(section.facet, name),
				}),
			),
		),
	)
}

/** The rail over the facets read; a failure quiets itself when the table shows the same one. */
export const FiltersRail = <M>(
	h: Html.H<M>,
	inputs: FiltersRailInputs<M>,
	facets: AsyncResult.AsyncResult<PodFacets, LoadFailure>,
	mainFailure: LoadFailure | null,
) => {
	const loaded = valueOf(facets)
	const failure = failureOf(facets)
	return loaded !== null
		? LoadedRail(h, inputs, loaded, AsyncResult.isSuccess(facets) && facets.waiting)
		: failure !== null
			? FilterSidebarError(h, failure, undefined, mainFailure ?? undefined)
			: FilterSidebarLoading(h, 6)
}

const FACETS: ReadonlyArray<Readonly<{ label: string; include: FilterParam; exclude: FilterParam }>> = [
	{ label: "Pod", include: "podNames", exclude: "excludedPodNames" },
	{ label: "Namespace", include: "namespaces", exclude: "excludedNamespaces" },
	{ label: "Node", include: "nodeNames", exclude: "excludedNodeNames" },
	{ label: "Cluster", include: "clusters", exclude: "excludedClusters" },
	{ label: "Deployment", include: "deployments", exclude: "excludedDeployments" },
	{ label: "StatefulSet", include: "statefulsets", exclude: "excludedStatefulsets" },
	{ label: "DaemonSet", include: "daemonsets", exclude: "excludedDaemonsets" },
	{ label: "Job", include: "jobs", exclude: "excludedJobs" },
	{ label: "Environment", include: "environments", exclude: "excludedEnvironments" },
	{ label: "Compute type", include: "computeTypes", exclude: "excludedComputeTypes" },
]

/** The applied filters over the table, each removable. */
export const FilterChips = <M>(h: Html.H<M>, search: Search, onRemove: (param: FilterParam) => M) =>
	ActiveFilterChips(h, {
		className: "mb-0",
		chips: Arr.map(
			facetChips(FACETS, (param) => search[param]),
			(chip) => ({
				id: chip.param,
				label: chip.label,
				values: chip.values,
				isNegated: chip.isNegated,
				onRemove: onRemove(chip.param),
			}),
		),
	})
