// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The containers list's filter rail and its applied filter chips (Effect UI). */
import type { Html } from "@effect/ui/html"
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
import { facetChips } from "@maple/views/ui/filters/facet-lists"
import { Array as Arr, Record as Rec } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { ContainerFacets } from "../../../queries/infra"
import { failureOf, valueOf } from "../kit/results"
import { EXCLUDED_OF, type Facet, type FilterParam, hasFilters, type Search } from "./derive"

const SECTIONS: ReadonlyArray<
	Readonly<{
		title: string
		facet: Facet
		options: keyof ContainerFacets
		isSearchable: boolean
		defaultOpen: boolean
	}>
> = [
	{
		title: "Container",
		facet: "containerNames",
		options: "containers",
		isSearchable: true,
		defaultOpen: true,
	},
	{ title: "Image", facet: "images", options: "images", isSearchable: true, defaultOpen: false },
	{ title: "Host", facet: "hostNames", options: "hosts", isSearchable: true, defaultOpen: false },
	{
		title: "Compose project",
		facet: "composeProjects",
		options: "composeProjects",
		isSearchable: false,
		defaultOpen: false,
	},
	{
		title: "Compose service",
		facet: "composeServices",
		options: "composeServices",
		isSearchable: false,
		defaultOpen: false,
	},
	{
		title: "Environment",
		facet: "environments",
		options: "environments",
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

const LoadedRail = <M>(
	h: Html.H<M>,
	inputs: FiltersRailInputs<M>,
	facets: ContainerFacets,
	isWaiting: boolean,
) => {
	const isFiltered = hasFilters(inputs.search)
	if (!isFiltered && Arr.every(Rec.values(facets), (options) => options.length === 0))
		return FilterSidebarEmpty(h)
	return FilterSidebarFrame(h, { isWaiting }).children(
		FilterSidebarHeader(h, isFiltered ? { onClear: inputs.onClear } : {}),
		FilterSidebarBody(
			h,
			"containers-filters",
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
	facets: AsyncResult.AsyncResult<ContainerFacets, LoadFailure>,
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
	{ label: "Container", include: "containerNames", exclude: "excludedContainerNames" },
	{ label: "Image", include: "images", exclude: "excludedImages" },
	{ label: "Host", include: "hostNames", exclude: "excludedHostNames" },
	{ label: "Compose project", include: "composeProjects", exclude: "excludedComposeProjects" },
	{ label: "Compose service", include: "composeServices", exclude: "excludedComposeServices" },
	{ label: "Environment", include: "environments", exclude: "excludedEnvironments" },
]

/** The applied filters above the band, each removable. */
export const FilterChips = <M>(h: Html.H<M>, search: Search, onRemove: (param: FilterParam) => M) =>
	ActiveFilterChips(h, {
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
