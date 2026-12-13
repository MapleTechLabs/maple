// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The `/replays` filter rail: facets, session type, the two ranges and the identity inputs. */
import type { Html } from "effect/ui/html"
import type { FilterSectionsMessage, FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import { FilterSection } from "@maple/views/kit/filters/FilterSection"
import {
	FilterSidebarBody,
	FilterSidebarDivider,
	FilterSidebarEmpty,
	FilterSidebarError,
	FilterSidebarFrame,
	FilterSidebarGroupLabel,
	FilterSidebarHeader,
	FilterSidebarLoading,
} from "@maple/views/kit/filters/FilterSidebar"
import { RangeFilterSection } from "@maple/views/kit/filters/RangeFilterSection"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { StatusDot } from "@maple/views/kit/StatusDot"
import type { IconName } from "@maple/views/kit/icon.helpers"
import type { FilterOption } from "@maple/views/kit/filters/filter-section.helpers"
import { percentilePresets, toLogBuckets } from "@maple/views/kit/filters/range-distribution"
import type { RangePreset } from "@maple/views/kit/filters/range-distribution"
import { Number as Num, Array as Arr, Option, Record as Rec, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	asSessionTag,
	SESSION_TAG_DESCRIPTIONS,
	SESSION_TAG_DOTS,
	SESSION_TAG_LABELS,
	SESSION_TAG_ORDER,
} from "./session-tags"
import { browserIconFor, deviceIconFor } from "../../kit/SessionMarks"
import type { ReplaysFacets } from "../../queries/replays-list"
import type { ListResult, ReplaysListQueries } from "./list-derive"
import { ReplaysListMessage as Msg } from "./list-messages"
import { type Facet, hasSidebarFilters, type Range, type Search, selectedTags } from "./list-search"

type H = Html.H<Msg>
type FacetItem = ReplaysFacets["services"][number]

/** What the rail reads from the page's Model. */
export type RailState = Readonly<{
	search: Search
	sections: FilterSectionsModel
	userText: string
	userIdText: string
	durationDraft: Readonly<{ min: string; max: string }>
	activeDraft: Readonly<{ min: string; max: string }>
	histogramHover: Readonly<Record<string, number>>
}>

const toSections = (message: FilterSectionsMessage) => Msg.GotFilterSections({ message })

/** A selected value missing from its own list stays checkable (count 0). */
const withSelected = (
	options: ReadonlyArray<FacetItem>,
	selected: string | undefined,
): ReadonlyArray<FilterOption> =>
	selected !== undefined && selected !== "" && !Arr.some(options, (option) => option.name === selected)
		? [{ name: selected, count: 0 }, ...options]
		: options

const ACTIVE_TIME_PRESETS: ReadonlyArray<RangePreset> = [
	{ key: "idle", label: "Idle", value: "<5s", max: 5 },
	{ key: "active", label: "Active", value: ">30s", min: 30 },
]

const sessionLengthPresets = (p50Ms: number, p95Ms: number): ReadonlyArray<RangePreset> => [
	{ key: "bounced", label: "Bounced", value: "<10s", max: 10 },
	...percentilePresets(Num.divideUnsafe(p50Ms, 1000), Num.divideUnsafe(p95Ms, 1000), "s"),
]

const tagOptions = (facets: ReplaysFacets, selected: ReadonlyArray<string>): ReadonlyArray<FilterOption> => {
	const counted = Arr.filter(
		Arr.map(SESSION_TAG_ORDER, (tag) => ({
			name: tag,
			count: Option.match(
				Arr.findFirst(facets.tags, (item) => item.name === tag),
				{ onNone: () => 0, onSome: (item) => item.count },
			),
		})),
		(option) => option.count > 0,
	)
	return Arr.reduce<string, ReadonlyArray<FilterOption>>(selected, counted, (options, tag) =>
		Arr.some(options, (option) => option.name === tag) ? options : [{ name: tag, count: 0 }, ...options],
	)
}

const tagLabel = (name: string) => {
	const tag = asSessionTag(name)
	return tag === undefined ? name : SESSION_TAG_LABELS[tag]
}

const SingleSection = (
	h: H,
	state: RailState,
	title: string,
	facet: Facet,
	options: ReadonlyArray<FilterOption>,
	extra: Readonly<{ isSearchable?: boolean; getOptionIcon?: (name: string) => IconName }> = {},
) => {
	const value = state.search[facet]
	return FilterSection(h, {
		title,
		options,
		selected: value === undefined || value === "" ? [] : [value],
		isSearchable: extra.isSearchable ?? true,
		getOptionIcon: extra.getOptionIcon,
		sections: state.sections,
		toSectionsMessage: toSections,
		onToggle: (name) => Msg.ToggledFacetOption({ facet, name }),
	})
}

const RangeSection = (
	h: H,
	state: RailState,
	range: Range,
	config: Readonly<{
		title: string
		description?: string
		presets: ReadonlyArray<RangePreset>
		facets?: ReplaysFacets
	}>,
) => {
	const isDuration = range === "duration"
	const prefix = isDuration ? "replays-duration" : "replays-active"
	return RangeFilterSection(h, {
		title: config.title,
		description: config.description,
		unit: "s",
		minValue: isDuration ? state.search.durationMin : state.search.activeMin,
		maxValue: isDuration ? state.search.durationMax : state.search.activeMax,
		draft: isDuration ? state.durationDraft : state.activeDraft,
		presets: config.presets,
		histogram: Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(config.facets), (facets) =>
				toLogBuckets(
					Arr.map(facets.durationBuckets, (item) => ({
						floor: Num.divideUnsafe(Number(item.name), 1000),
						count: item.count,
					})),
					2,
				),
			),
		),
		histogramHover: state.histogramHover[range],
		onHistogram: (event) => Msg.GotHistogramEvent({ range, event }),
		ids: { panel: `${prefix}-panel`, min: `${prefix}-min`, max: `${prefix}-max` },
		sections: state.sections,
		toSectionsMessage: toSections,
		onDraftChange: (min, max) => Msg.ChangedRangeDraft({ range, min, max }),
		onCommitDraft: Msg.CommittedRangeDraft({ range }),
		onApply: (min, max) => Msg.AppliedRange({ range, min, max }),
	})
}

/** Identity is typed, committed on Enter; the × clears the applied filter. */
const TextFilter = (
	h: H,
	config: Readonly<{
		id: string
		key: string
		placeholder: string
		clearLabel: string
		value: string
		onInput: (value: string) => Msg
		onSubmit: Msg
		onClear: Msg
	}>,
) =>
	h.form
		.key(config.key)
		.class("py-1")
		.on("submit", () => config.onSubmit)
		.children(
			SearchInput(h, {
				id: config.id,
				value: config.value,
				placeholder: config.placeholder,
				ariaLabel: Str.replace("…", "")(config.placeholder),
				clearLabel: config.clearLabel,
				onInput: config.onInput,
				onClear: config.onClear,
			}),
		)

const LoadedRail = (h: H, state: RailState, facets: ReplaysFacets, isWaiting: boolean) => {
	const { search } = state
	const hasFilters = hasSidebarFilters(search)
	const tagsSelected = selectedTags(search)
	const tags = tagOptions(facets, tagsSelected)
	const lists = {
		services: withSelected(facets.services, search.service),
		browsers: withSelected(facets.browsers, search.browser),
		countries: withSelected(facets.countries, search.country),
		devices: withSelected(facets.devices, search.deviceType),
		groups: withSelected(facets.groups, search.group),
		pages: withSelected(facets.pages, search.page),
	}
	const hasFacets =
		Arr.some(Rec.values(lists), (list) => list.length > 0) || tags.length > 0 || facets.errorCount > 0
	if (!hasFacets && !hasFilters) return FilterSidebarEmpty(h)
	return FilterSidebarFrame(h, { isWaiting }).children(
		FilterSidebarHeader(h, hasFilters ? { onClear: Msg.ClickedClearSidebarFilters() } : {}),
		FilterSidebarBody(h, "replays-filters", [
			SingleSection(h, state, "Service", "service", lists.services),
			FilterSection(h, {
				title: "Session type",
				options: tags,
				selected: tagsSelected,
				getOptionLabel: tagLabel,
				getOptionDescription: (name) => {
					const tag = asSessionTag(name)
					return Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(tag), (tag) => SESSION_TAG_DESCRIPTIONS[tag]),
					)
				},
				renderOptionIcon: (name) => {
					const tag = asSessionTag(name)
					return Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(tag), (tag) =>
							StatusDot(h, { tone: "custom", size: "lg", className: SESSION_TAG_DOTS[tag] }),
						),
					)
				},
				sections: state.sections,
				toSectionsMessage: toSections,
				onToggle: (name) => Msg.ToggledTag({ tag: name }),
			}),
			RangeSection(h, state, "duration", {
				title: "Session length",
				presets: sessionLengthPresets(facets.durationP50, facets.durationP95),
				facets,
			}),
			RangeSection(h, state, "active", {
				title: "Active time",
				description: "Excludes idle gaps.",
				presets: ACTIVE_TIME_PRESETS,
			}),
			SingleSection(h, state, "Page visited", "page", lists.pages),
			SingleSection(h, state, "Browser", "browser", lists.browsers, { getOptionIcon: browserIconFor }),
			SingleSection(h, state, "Device", "deviceType", lists.devices, {
				isSearchable: false,
				getOptionIcon: deviceIconFor,
			}),
			SingleSection(h, state, "Country", "country", lists.countries),
			lists.groups.length > 0 ? SingleSection(h, state, "Group", "group", lists.groups) : null,
			FilterSidebarDivider(h),
			FilterSidebarGroupLabel(h, "Identity"),
			TextFilter(h, {
				id: "replays-user-search",
				key: `user:${search.user ?? ""}`,
				placeholder: "Name or email…",
				clearLabel: "Clear name or email filter",
				value: state.userText,
				onInput: (value) => Msg.ChangedUserText({ value }),
				onSubmit: Msg.SubmittedUser(),
				onClear: Msg.ClickedClearUser(),
			}),
			TextFilter(h, {
				id: "replays-user-filter",
				key: `userId:${search.userId ?? ""}`,
				placeholder: "User ID…",
				clearLabel: "Clear user ID filter",
				value: state.userIdText,
				onInput: (value) => Msg.ChangedUserIdText({ value }),
				onSubmit: Msg.SubmittedUserId(),
				onClear: Msg.ClickedClearUserId(),
			}),
		]),
	)
}

const failureOf = (list: ListResult) =>
	AsyncResult.isFailure(list) ? Option.getOrUndefined(AsyncResult.error(list)) : undefined

export const FiltersRail = (h: H, state: RailState, queries: ReplaysListQueries) =>
	AsyncResult.matchWithError(queries.facets, {
		onInitial: () => FilterSidebarLoading(h, 5),
		onDefect: () => FilterSidebarLoading(h, 5),
		onError: (failure) => FilterSidebarError(h, failure, Msg.ClickedRetryList(), failureOf(queries.list)),
		onSuccess: ({ value, waiting }) => LoadedRail(h, state, value, waiting),
	})
