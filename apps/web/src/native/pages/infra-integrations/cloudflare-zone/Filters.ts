// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The zone's filter chips and its "+ Filter" popover (Effect UI), as the Foldkit `cloudflare/zone/view-filters`. */
import type { Html } from "@effect/ui/html"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { type FilterOption, FilterSection } from "@maple/views/kit/filters/FilterSection"
import type { FilterSectionsMessage, FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import {
	FilterSidebarBody,
	FilterSidebarEmpty,
	FilterSidebarError,
	FilterSidebarFrame,
	FilterSidebarHeader,
	FilterSidebarLoading,
} from "@maple/views/kit/filters/FilterSidebar"
import { Popover, PopoverPortal, PopoverWithTrigger } from "@maple/views/kit/Popover"
import { CACHE_STATUS_COLORS, STATUS_CLASS_COLORS } from "@maple/views/lib/cloudflare-constants"
import { Array as Arr, Record as Rec } from "effect"
import type { ZoneFacets } from "../../../../page/infra-integrations/cloudflare/data"
import {
	activeFilterChips,
	type CloudflareFilters,
	hasActiveFilters,
} from "../../../../page/infra-integrations/cloudflare/filters"
import { FilterChipRail } from "../../../kit/FilterChipRail"
import type { FilterKey } from "./def"
import type { Read } from "./Breakdown"

const POPOVER_ID = "cloudflare-zone-filter-popover"

export type FilterInputs<M> = Readonly<{
	filters: CloudflareFilters
	facets: Read<ZoneFacets>
	/** The detail read's failure when the traffic tab already shows it. */
	mainFailure: LoadFailure | null
	isOpen: boolean
	sections: FilterSectionsModel
	isChipsExpanded: boolean
	toSectionsMessage: (message: FilterSectionsMessage) => M
	onOpen: (open: boolean) => M
	onToggle: (key: FilterKey, value: string) => M
	onRemove: (key: FilterKey, value: string) => M
	onClear: M
	onExpand: M
}>

export const FilterChips = <M>(h: Html.H<M>, inputs: FilterInputs<M>) =>
	FilterChipRail(h, {
		chips: activeFilterChips(inputs.filters),
		onRemove: (chip) => inputs.onRemove(chip.key, chip.value),
		onClear: inputs.onClear,
		isExpanded: inputs.isChipsExpanded,
		onExpand: inputs.onExpand,
	})

const colorFrom = (map: Readonly<Record<string, string>>) => (name: string) =>
	Rec.has(map, name) ? map[name] : undefined

type SectionSpec = Readonly<{
	title: string
	key: Exclude<FilterKey, "pathContains">
	options: ReadonlyArray<FilterOption>
	isSearchable?: boolean
	defaultOpen?: boolean
	colorOf?: (name: string) => string | undefined
	getOptionLabel?: (name: string) => string
}>

const sectionsOf = (f: ZoneFacets["data"]): ReadonlyArray<SectionSpec> => [
	{ title: "Path", key: "paths", options: f.paths, isSearchable: true, defaultOpen: true },
	{ title: "Host", key: "hosts", options: f.hosts, isSearchable: true, defaultOpen: true },
	{
		title: "Status class",
		key: "statusClasses",
		options: f.statusClasses,
		colorOf: colorFrom(STATUS_CLASS_COLORS),
	},
	{
		title: "Cache status",
		key: "cacheStatuses",
		options: f.cacheStatuses,
		colorOf: colorFrom(CACHE_STATUS_COLORS),
	},
	{ title: "Country", key: "countries", options: f.countries, isSearchable: true, defaultOpen: false },
	{ title: "Method", key: "methods", options: f.methods, defaultOpen: false },
	{
		title: "Protocol",
		key: "protocols",
		options: f.protocols,
		defaultOpen: false,
		getOptionLabel: (name) => (name === "unknown" ? name : `HTTP/${name}`),
	},
	{ title: "Device", key: "deviceTypes", options: f.deviceTypes, defaultOpen: false },
]

const Loaded = <M>(h: Html.H<M>, inputs: FilterInputs<M>, response: ZoneFacets, isWaiting: boolean) => {
	const f = response.data
	const hasFilters = hasActiveFilters(inputs.filters)
	if (!hasFilters && Arr.every(Rec.values(f), (options) => options.length === 0))
		return FilterSidebarEmpty(h)
	return FilterSidebarFrame(h, { isWaiting }).children(
		FilterSidebarHeader(h, hasFilters ? { onClear: inputs.onClear } : {}),
		FilterSidebarBody(
			h,
			"cloudflare-zone-filters",
			Arr.map(sectionsOf(f), (spec) =>
				FilterSection(h, {
					title: spec.title,
					options: spec.options,
					selected: inputs.filters[spec.key] ?? [],
					isSearchable: spec.isSearchable,
					defaultOpen: spec.defaultOpen,
					sections: inputs.sections,
					toSectionsMessage: inputs.toSectionsMessage,
					onToggle: (name) => inputs.onToggle(spec.key, name),
					colorOf: spec.colorOf,
					getOptionLabel: spec.getOptionLabel,
				}),
			),
		),
	)
}

/** The facets rail: loaded, failed (quiet when the traffic tab shows the same failure) or loading. */
export const FilterSidebar = <M>(h: Html.H<M>, inputs: FilterInputs<M>) => {
	const read = inputs.facets
	if (read.value !== null) return Loaded(h, inputs, read.value, read.isWaiting)
	if (read.failure !== null)
		return FilterSidebarError(h, read.failure, undefined, inputs.mainFailure ?? undefined)
	return FilterSidebarLoading(h, 6)
}

/** Every facet behind one dashed button. */
export const FilterPopover = <M>(h: Html.H<M>, inputs: FilterInputs<M>) =>
	Popover(h, {
		key: POPOVER_ID,
		props: { id: POPOVER_ID, open: inputs.isOpen, align: "start" },
		onEmit: {
			RequestedOpen: () => inputs.onOpen(true),
			RequestedClose: () => inputs.onOpen(false),
		},
		view: (popover) =>
			h.div.class("contents").children(
				...PopoverWithTrigger(
					h,
					popover,
					popover.trigger(
						Button(
							h,
							{
								variant: "outline",
								size: "2xs",
								mono: true,
								className: "h-6 border-dashed",
								slot: "popover-trigger",
							},
							["+ Filter"],
						),
					),
					PopoverPortal(h, popover, { className: "max-h-[70vh] w-72 overflow-y-auto p-0" }).children(
						FilterSidebar(h, inputs),
					),
				),
			),
	})
