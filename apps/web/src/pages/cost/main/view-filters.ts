/** The Cost page's filter rail (one checkbox section per dimension) and the toolbar above the chart. */
import { cn } from "@maple/ui/lib/utils"
import { ActiveFilterChips } from "@maple/views/kit/filters/ActiveFilterChips"
import { FilterSection } from "@maple/views/kit/filters/FilterSection"
import {
	FilterSidebarBody,
	FilterSidebarError,
	FilterSidebarFrame,
	FilterSidebarHeader,
	FilterSidebarLoading,
} from "@maple/views/kit/filters/FilterSidebar"
import { Icon } from "@maple/views/kit/Icon"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { COST_GROUP_BYS } from "../../../route/search"
import {
	activeFilters,
	type CostFacets,
	type CostGroupBy,
	DIMENSIONS,
	groupByOf,
	keyLabel,
	unsplitDimensions,
} from "../shared/derive"
import { keyDetail, keyMark } from "../shared/marks"
import { FACET_LIMIT, failureOf, valueOf } from "./def"
import { CostMessage as Msg } from "./messages"
import type { CostView, H } from "./view-state"

/** The rail's sections, top to bottom: who bills, then what, then where. */
const RAIL_ORDER = [
	"provider",
	"account",
	"service",
	"cloud_service",
	"resource",
	"service_category",
	"region",
] as const satisfies ReadonlyArray<CostGroupBy>

/** Long lists get a search field. */
const SEARCHABLE = new Set<CostGroupBy>(["service", "cloud_service", "resource", "region", "account"])

/**
 * The sections on show: a dimension no cost splits by is left out, unless the URL filters by it (its
 * chip must have a checkbox to clear).
 */
const railSections = (v: CostView, facets: CostFacets): ReadonlyArray<CostGroupBy> => {
	const unsplit = unsplitDimensions(facets)
	return Arr.filter(
		RAIL_ORDER,
		(dimension) => !Arr.contains(unsplit, dimension) || (v.search[dimension] ?? []).length > 0,
	)
}

const compactFormats = new Map<string, Intl.NumberFormat>()

/** A facet's cost, short enough for the rail: "$2.4K"; a plain compact number without a currency. */
const compactMoney = (currency: string) => {
	const code = /^[A-Za-z]{3}$/u.test(currency) ? currency : ""
	const cached = compactFormats.get(code)
	const format =
		cached ??
		(code === ""
			? new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 })
			: new Intl.NumberFormat("en-US", {
					notation: "compact",
					maximumFractionDigits: 1,
					style: "currency",
					currency: code,
				}))
	compactFormats.set(code, format)
	return (amount: number) => format.format(Math.abs(amount) < 0.005 ? 0 : amount)
}

const Section = (h: H, v: CostView, facets: CostFacets, dimension: CostGroupBy) =>
	FilterSection(h, {
		title: DIMENSIONS[dimension].label,
		options: Arr.map(facets[dimension], (row) => ({ name: row.key, count: row.cost })),
		...(facets[dimension].length >= FACET_LIMIT
			? {
					description: `The ${FACET_LIMIT} costliest values are listed${SEARCHABLE.has(dimension) ? " and searched" : ""}.`,
				}
			: undefined),
		selected: v.search[dimension] ?? [],
		isSearchable: SEARCHABLE.has(dimension),
		sections: v.model.filterSections,
		toSectionsMessage: (message) => Msg.GotFilterSections({ message }),
		onToggle: (value) => Msg.ToggledFacetValue({ dimension, value }),
		onOnly: (value) => Msg.ClickedOnlyFacetValue({ dimension, value }),
		getOptionLabel: (value) => keyLabel(dimension, value, v.sources),
		getOptionDescription: (value) => {
			const detail = keyDetail(dimension, value, v.sources)
			const label = keyLabel(dimension, value, v.sources)
			return detail === null ? label : `${label} · ${detail}`
		},
		renderOptionIcon: (value) => {
			const mark = keyMark(dimension, value, v.sources)
			return mark === null
				? undefined
				: Icon(h, mark.icon, { className: cn("size-3.5 shrink-0", mark.className) })
		},
		formatCount: compactMoney(valueOf(v.totals)?.currency ?? ""),
	})

/** The cost filter rail: one checkbox section per dimension, each value with its logo and cost. */
export const FiltersRail = (h: H, v: CostView) => {
	const facets = valueOf(v.facets)
	const failure = failureOf(v.facets)
	if (facets === null)
		return failure === null
			? FilterSidebarLoading(h, RAIL_ORDER.length)
			: FilterSidebarError(h, failure, Msg.ClickedRetry())
	return FilterSidebarFrame(h, { isWaiting: AsyncResult.isSuccess(v.facets) && v.facets.waiting }).children(
		FilterSidebarHeader(
			h,
			activeFilters(v.search).length > 0 ? { onClear: Msg.ClickedClearFilters() } : {},
		),
		FilterSidebarBody(
			h,
			"cost-filters",
			Arr.map(railSections(v, facets), (dimension) => Section(h, v, facets, dimension)),
		),
	)
}

/** Group by on the left, the filters in effect beside it. */
export const Toolbar = (h: H, v: CostView) => {
	const chips = ActiveFilterChips(h, {
		chips: Arr.map(activeFilters(v.search), (filter) => ({
			id: `${filter.dimension}:${filter.value}`,
			label: DIMENSIONS[filter.dimension].label,
			values: [keyLabel(filter.dimension, filter.value, v.sources)],
			mark: keyMark(filter.dimension, filter.value, v.sources) ?? undefined,
			onRemove: Msg.ClickedRemoveFilter(filter),
		})),
		onClearAll: Msg.ClickedClearFilters(),
		className: "mb-0",
	})
	return HStack(h, { gap: "4", wrap: true, className: "gap-y-2" }).children(
		HStack(h, { gap: "2", className: "min-w-0 max-w-full" }).children(
			Typography(h, { size: "xs", tone: "muted", className: "shrink-0" }).children("Group by"),
			SegmentedSelect(h, {
				ariaLabel: "Group by",
				size: "sm",
				// Six options outgrow a narrow page beside the rail: the group scrolls, not the page.
				className: "min-w-0 overflow-x-auto",
				value: groupByOf(v.search),
				options: Arr.map(COST_GROUP_BYS, (dimension) => ({
					value: dimension,
					label: DIMENSIONS[dimension].label,
				})),
				onChange: (groupBy) => Msg.PickedGroupBy({ groupBy }),
			}),
		),
		chips,
	)
}
