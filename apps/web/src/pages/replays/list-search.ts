// The `/replays` list's search: the filter inputs its reads send, and the edits its controls make.
import type { SessionTag } from "@maple/domain/query-engine"
import { formatCompact } from "@maple/views/kit/filters/range-format"
import { Number as Num, Array as Arr, String as Str, Option } from "effect"
import type { TimeWindow } from "../../data/time-range"
import type { ReplaysSearch } from "../../route/search"
import { isQualityTier, nextTagSelection, sessionTagsFromSearch } from "./session-tags"

export type Search = typeof ReplaysSearch.Type

/** The single-value sidebar facets, by their URL param. */
export type Facet = "service" | "browser" | "country" | "deviceType" | "group" | "page"
export type Range = "duration" | "active"

export const DEFAULT_PRESET = "24h"
export const PAGE_SIZE = 50
/** The rows the list keeps; paging stops there. */
export const MAX_RETAINED_REPLAYS = 500

export const selectedTags = (search: Search): ReadonlyArray<SessionTag> =>
	sessionTagsFromSearch(search.tags) ?? []

/** The window and the URL filters, seconds mapped to ms. */
export const filterInputs = (search: Search, window: TimeWindow) => ({
	startTime: window.startTime,
	endTime: window.endTime,
	serviceName: search.service,
	browser: search.browser,
	country: search.country,
	deviceType: search.deviceType,
	userId: search.userId,
	userSearch: search.user,
	groupName: search.group,
	groupId: search.groupId,
	visitorId: search.visitorId,
	hasErrors: search.hasErrors,
	search: search.q,
	pagePath: search.page,
	tags: sessionTagsFromSearch(search.tags),
	durationMinMs: Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(search.durationMin), (durationMin) =>
			Num.multiply(durationMin, 1000),
		),
	),
	durationMaxMs: Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(search.durationMax), (durationMax) =>
			Num.multiply(durationMax, 1000),
		),
	),
	activeTimeMinMs: Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(search.activeMin), (activeMin) => Num.multiply(activeMin, 1000)),
	),
	activeTimeMaxMs: Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(search.activeMax), (activeMax) => Num.multiply(activeMax, 1000)),
	),
})

const withTags = (search: Search, tags: ReadonlyArray<string>): Search => ({
	...search,
	tags: tags.length > 0 ? tags : undefined,
})

/** The last toggled option wins, unchecking the only one clears it. */
export const toggledFacet = (search: Search, facet: Facet, name: string): Search => ({
	...search,
	[facet]: search[facet] === name ? undefined : name,
})

/** A newly ticked tier replaces the previous tier. */
export const toggledTag = (search: Search, tag: string): Search => {
	const selected = selectedTags(search)
	const values = Arr.some(selected, (other) => other === tag)
		? Arr.filter(selected, (other) => other !== tag)
		: [...selected, tag]
	return withTags(search, nextTagSelection(selected, values))
}

/** The toolbar's "engaged" chip. */
export const toggledEngaged = (search: Search): Search => {
	const selected = selectedTags(search)
	return withTags(
		search,
		selected.includes("engaged")
			? Arr.filter(selected, (tag) => tag !== "engaged")
			: nextTagSelection(selected, [...selected, "engaged"]),
	)
}

/** A row's tag pill adds its tag. */
export const addedRowTag = (search: Search, tag: string): Search => {
	const selected = selectedTags(search)
	return { ...search, tags: nextTagSelection(selected, [...selected, tag]) }
}

export const withRange = (
	search: Search,
	range: Range,
	min: number | undefined,
	max: number | undefined,
): Search => {
	const [low, high] = min !== undefined && max !== undefined && min > max ? [max, min] : [min, max]
	return range === "duration"
		? { ...search, durationMin: low, durationMax: high }
		: { ...search, activeMin: low, activeMax: high }
}

/** Clearing filters keeps the time range (the list's empty state). */
export const clearedFilters = (search: Search): Search => ({
	startTime: search.startTime,
	endTime: search.endTime,
	timePreset: search.timePreset,
})

/** The sidebar's Clear also keeps the URL search. */
export const clearedSidebar = (search: Search): Search => ({ ...clearedFilters(search), q: search.q })

export const textValue = (text: string): string | undefined => {
	const trimmed = Str.trim(text)
	return trimmed === "" ? undefined : trimmed
}

/** The list header's `hasActiveFilters`: any filter or search narrows the list. */
export const hasActiveFilters = (search: Search): boolean =>
	Arr.some(
		[
			search.service,
			search.browser,
			search.country,
			search.deviceType,
			search.userId,
			search.user,
			search.group,
			search.groupId,
			search.visitorId,
			search.hasErrors,
			search.q,
			search.page,
			search.tags !== undefined && search.tags.length > 0 ? search.tags : undefined,
			search.durationMin,
			search.durationMax,
			search.activeMin,
			search.activeMax,
		],
		(value) => value !== undefined && value !== "" && value !== false,
	)

/** The sidebar's own `hasActiveFilters` (no `q`, no visitor). */
export const hasSidebarFilters = (search: Search): boolean =>
	Boolean(search.service) ||
	Boolean(search.browser) ||
	Boolean(search.country) ||
	Boolean(search.deviceType) ||
	Boolean(search.userId) ||
	Boolean(search.user) ||
	Boolean(search.group) ||
	Boolean(search.page) ||
	(search.tags?.length ?? 0) > 0 ||
	search.hasErrors === true ||
	search.durationMin !== undefined ||
	search.durationMax !== undefined ||
	search.activeMin !== undefined ||
	search.activeMax !== undefined

/** A tier filter already decided what to show; folding its rows would hide the answer. */
export const collapsesLowSignal = (search: Search): boolean => !Arr.some(selectedTags(search), isQualityTier)

export const draftOf = (min: number | undefined, max: number | undefined) => ({
	min: formatCompact(min, "s"),
	max: formatCompact(max, "s"),
})
