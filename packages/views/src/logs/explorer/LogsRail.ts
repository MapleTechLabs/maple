/**
 * The logs explorer's filter rail (Effect UI), as `./view-rail`: the search box (text or a trace
 * id, debounced), then severity, environment, namespace, service and event facets. The URL's query
 * is the parent's: every pick is a `ChangedQuery` it writes back. The facets read while the rail is
 * drawn.
 */
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { getServiceColor } from "@maple/ui/lib/colors"
import { SEVERITY_COLORS } from "@maple/ui/lib/severity"
import { Number as Num, Array as Arr, Effect, Option, Order, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { isSameFailure, LoadFailure, toLoadFailure } from "../../data/load-failure"
import { SEARCH_DEBOUNCE } from "../../data/timing.helpers"
import { Badge, Kbd } from "../../kit/Display"
import { ErrorState } from "../../kit/ErrorState"
import {
	FilterSection,
	type FilterOption,
	type FilterThreshold,
	SingleCheckboxFilter,
} from "../../kit/filters/FilterSection"
import {
	FilterSectionsMessage,
	FilterSectionsModel,
	initFilterSections,
	ReadRememberedFilterSections,
	updateFilterSections,
	withRemembered,
} from "../../kit/filters/FilterSections"
import {
	FilterSidebarBody,
	FilterSidebarEmpty,
	FilterSidebarFrame,
	FilterSidebarGroupLabel,
	FilterSidebarHeader,
	FilterSidebarLoading,
} from "../../kit/filters/FilterSidebar"
import { PinnedNamespaceNotice } from "../../kit/filters/PinnedNamespaceNotice"
import { HighlightedText } from "../../kit/logs/Highlight"
import { Icon } from "../../kit/Icon"
import { IconButton } from "../../kit/IconButton"
import { Popover, PopoverPortal, PopoverWithTrigger } from "../../kit/Popover"
import { SearchInput } from "../../kit/SearchInput"
import { Typography } from "../../kit/Typography"
import { editFacet, excludedValue, onlyValue, toggledValue } from "../../kit/filters/facet-lists"
import type { LogFacets } from "../log-source"
import { ReadLogFacets } from "../queries"
import { ExplorerInput, facetsArgs } from "./input"
import {
	attributeQueryFilters,
	editedQuery,
	EXCLUDED_OF,
	Facet,
	hasActiveFilters,
	LogsQuery,
	paramsOf,
	withoutFilters,
	withoutMatchMode,
	withSeverityFloor,
} from "./query"
import { parseLogSearch } from "./search-query"
import {
	isLevelBelowFloor,
	offeredSeverityFloor,
	severityFloorLabel,
	severityRank,
	validSeverityFloor,
} from "./severity-floor"
import { SEARCH_HELP_NOTE_CLASS } from "../classes"

export const LogsRailProps = Schema.Struct({
	...ExplorerInput.fields,
	/** The main panel's failure: a facets failure it already explains is only noted here. */
	mainFailure: Schema.NullOr(LoadFailure),
})
export type LogsRailProps = typeof LogsRailProps.Type

export const LogsRailModel = Schema.Struct({
	/** The search box's text, ahead of its debounce, typed over the applied search `draftFor`. */
	draft: Schema.String,
	draftFor: Schema.NullOr(Schema.String),
	searchGeneration: Schema.Number,
	sections: FilterSectionsModel,
	isSearchHelpOpen: Schema.Boolean,
})
export type LogsRailModel = typeof LogsRailModel.Type

export const LogsRailMessage = UiSchema.TaggedEnum({
	CompletedReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	ChangedSearchText: { text: Schema.String },
	CompletedWaitSearchDebounce: { generation: Schema.Number },
	ToggledFacetOption: { facet: Facet, name: Schema.String },
	ClickedOnlyFacetOption: { facet: Facet, name: Schema.String },
	ClickedExcludeFacetOption: { facet: Facet, name: Schema.String },
	ToggledEventName: { name: Schema.String },
	/** The events view: only records that carry an event name. */
	ToggledEventsOnly: {},
	/** A severity row's Min action: the floor it names, or none when it was the one pressed. */
	ClickedSeverityFloor: { floor: Schema.Number },
	ClickedClearAllFilters: {},
	ClickedClearNamespacePin: {},
	ClickedRetryFacets: {},
	ChangedSection: { message: FilterSectionsMessage },
	RequestedOpenSearchHelp: {},
	RequestedCloseSearchHelp: {},
})
export type LogsRailMessage = typeof LogsRailMessage.Type

export const LogsRailEvents = UiSchema.TaggedEnum({
	/** A filter or the search changed: the parent writes `query` into its URL. */
	ChangedQuery: { query: LogsQuery },
	/** The pinned-namespace notice: the parent lifts the app-wide pin. */
	RequestedClearNamespacePin: {},
})
export type LogsRailEvents = typeof LogsRailEvents.Type

export const WaitSearchDebounce = Command.make(
	"WaitLogsSearchDebounce",
	{ args: { generation: Schema.Number } },
	({ generation }) =>
		Effect.as(Effect.sleep(SEARCH_DEBOUNCE), LogsRailMessage.CompletedWaitSearchDebounce({ generation })),
)

/** The facets refetch: a failed rail's Try again. */
export class RetryLogFacets extends Command.Service<RetryLogFacets>()("logs/RetryLogFacets", {
	args: { args: ReadLogFacets.args },
	invalidates: ({ args }) => [ReadLogFacets.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The box shows the draft only while the applied search is the one it was typed over. */
export const searchTextOf = (model: LogsRailModel, query: LogsQuery): string =>
	model.draftFor === (query.search ?? "") ? model.draft : (query.search ?? "")

/** A sidebar pick is an exact value: a clause's substring mode on that list goes with it. */
const editedFacet = (
	query: LogsQuery,
	facet: Facet,
	edit: Parameters<typeof editFacet>[2],
	isExact: boolean,
): LogsQuery => {
	const next = editFacet(query, paramsOf(facet), edit)
	return isExact ? withoutMatchMode(next, facet) : next
}

const changed = (query: LogsQuery, next: LogsQuery) =>
	LogsRailEvents.ChangedQuery({ query: editedQuery(query, next) })

type H = Html.H<LogsRailMessage>

const LOOKUP_MODES = new Map([
	["text", { label: "Text", tone: "live" as const }],
	["trace", { label: "Trace", tone: "done" as const }],
	["header", { label: "Header", tone: "throughput" as const }],
])

/** In recognizer order: the box tries the id shapes first, then falls back to text. */
const LOOKUPS = [
	{
		mode: "trace",
		example: "4b1f2c3d4e5f60718293a4b5c6d7e8f9",
		does: "Scopes the page to that trace.",
		note: "32 hex",
	},
	{
		mode: "header",
		example: "00-4b1f2c3d…-00f067aa0ba902b7-01",
		does: "Same, from a pasted traceparent.",
		note: "W3C",
	},
	{
		mode: "text",
		example: "conn reset",
		does: "Any part of a message, case-insensitive.",
		note: "anything else",
	},
] as const

const TEXT_EXAMPLE = "redis: Conn reset by peer after 3 retries"

const LookupRow = (h: H, lookup: (typeof LOOKUPS)[number]) => {
	const mode = LOOKUP_MODES.get(lookup.mode) ?? { label: lookup.mode, tone: undefined }
	return h.div.class("grid grid-cols-[3.75rem_1fr] gap-x-2 gap-y-0.5").children(
		h.dt.class("mt-px h-fit").children(
			Badge(h, {
				variant: "tag",
				softTone: mode.tone,
				className: "block text-center",
			}).children(mode.label),
		),
		h.dd.class("min-w-0 truncate font-mono text-2xs text-foreground").children(lookup.example),
		h.dd
			.class("col-start-2 text-2xs text-muted-foreground leading-relaxed")
			.children(lookup.does, " ", Typography(h, { tone: "subtle" }).children("(", lookup.note, ")")),
	)
}

const SearchHelpContent = (h: H) => [
	Typography(h, { size: "xs", tone: "foreground", weight: "medium", as: "p" }).children(
		"What you can search",
	),
	h.p
		.class(SEARCH_HELP_NOTE_CLASS)
		.children("One box. It reads the shape of what you type and picks the lookup."),
	h.dl.class("mt-3 space-y-2.5").children(Arr.map(LOOKUPS, (lookup) => LookupRow(h, lookup))),
	h.div
		.class(
			"mt-3 break-words rounded-md border bg-surface-sunken px-2 py-1.5 font-mono text-2xs text-foreground leading-relaxed",
		)
		.children(HighlightedText(h, TEXT_EXAMPLE, "conn reset")),
	h.p
		.class("mt-2.5 text-2xs text-muted-foreground leading-relaxed")
		.children(
			"A trace scope becomes a chip you can remove. Wrap an id in",
			" ",
			Typography(h, { tone: "foreground", mono: true }).children('"quotes"'),
			" to search it as text instead.",
		),
]

const SearchHelp = (h: H, isOpen: boolean) =>
	Popover(h, {
		key: "logs-search-help",
		props: { id: "logs-search-help", open: isOpen, align: "start", side: "right", hoverDelayMs: 200 },
		onEmit: (event) =>
			event._tag === "RequestedOpen"
				? LogsRailMessage.RequestedOpenSearchHelp()
				: LogsRailMessage.RequestedCloseSearchHelp(),
		view: (popover) =>
			h.div.class("contents").children(
				...PopoverWithTrigger(
					h,
					popover,
					popover.trigger(
						IconButton(
							h,
							{
								variant: "ghost-muted",
								label: "What you can search for",
								size: "icon-2xs",
								hasTooltip: false,
							},
							[Icon(h, "CircleInfoIcon", { size: 12 })],
						),
					),
					PopoverPortal(h, popover, { className: "w-80" }).children(SearchHelpContent(h)),
				),
			),
	})

/** One box for text and trace ids (`parseLogSearch`), `/` focuses it. */
const LogSearchInput = (h: H, value: string, isHelpOpen: boolean) =>
	h.div.class("pb-3").children(
		FilterSidebarGroupLabel(h, "Search", [SearchHelp(h, isHelpOpen)]),
		SearchInput(h, {
			id: "logs-search-input",
			size: "sm",
			placeholder: "Text or trace ID…",
			value,
			onInput: (text) => LogsRailMessage.ChangedSearchText({ text }),
			onClear: LogsRailMessage.ChangedSearchText({ text: "" }),
			trailing: value === "" ? [Kbd(h).children("/")] : [],
			shortcutFocus: "search",
		}),
	)

const FacetSection = (
	h: H,
	model: LogsRailModel,
	query: LogsQuery,
	title: string,
	facet: Facet,
	options: ReadonlyArray<FilterOption>,
	extra: Readonly<{
		isSearchable?: boolean
		colorOf?: (name: string) => string | undefined
		description?: string
		threshold?: FilterThreshold<LogsRailMessage>
	}> = {},
) =>
	FilterSection(h, {
		title,
		options,
		selected: query[facet] ?? [],
		excluded: query[EXCLUDED_OF[facet]] ?? [],
		sections: model.sections,
		toSectionsMessage: (message) => LogsRailMessage.ChangedSection({ message }),
		onToggle: (name) => LogsRailMessage.ToggledFacetOption({ facet, name }),
		onOnly: (name) => LogsRailMessage.ClickedOnlyFacetOption({ facet, name }),
		onExclude: (name) => LogsRailMessage.ClickedExcludeFacetOption({ facet, name }),
		...extra,
	})

const FLOOR_HELP =
	"Min on a level keeps it and everything above, compared on the severity number. A log that carries only a severity text has no number and is left out."

const mostSevereFirst = Order.flip(
	Order.mapInput(Order.Number, (option: FilterOption) => severityRank(option.name)),
)

/** The levels most severe first, with a row for the floor's level when no log in the window has it. */
const severityRows = (
	severities: ReadonlyArray<FilterOption>,
	floor: Option.Option<number>,
): ReadonlyArray<FilterOption> => {
	const isRowOf = (name: string, set: number) => Option.contains(offeredSeverityFloor(name), set)
	const missing = Option.filter(
		floor,
		(set) =>
			isRowOf(severityFloorLabel(set), set) &&
			!Arr.some(severities, (option) => isRowOf(option.name, set)),
	)
	return Arr.sort(
		[
			...severities,
			...Arr.map(Arr.fromOption(missing), (set) => ({ name: severityFloorLabel(set), count: 0 })),
		],
		mostSevereFirst,
	)
}

/** The floor in the severity rows: Min on a row sets it, the row then reads "WARN and above". */
const floorThreshold = (floor: Option.Option<number>): FilterThreshold<LogsRailMessage> => ({
	text: "Min",
	suffix: "and above",
	actionOf: (name) =>
		Option.getOrUndefined(
			Option.map(offeredSeverityFloor(name), (rowFloor) => ({
				label: `${name} and above`,
				onPick: LogsRailMessage.ClickedSeverityFloor({ floor: rowFloor }),
			})),
		),
	isThreshold: (name) =>
		Option.exists(offeredSeverityFloor(name), (rowFloor) => Option.contains(floor, rowFloor)),
	isBelow: (name) => Option.exists(floor, (set) => isLevelBelowFloor(name, set)),
	collapsedLabel: Option.getOrUndefined(Option.map(floor, (set) => `${severityFloorLabel(set)}+`)),
})

/** Exact levels by checkbox, and a floor ("WARN and above") from a row's Min action. */
const SeveritySection = (
	h: H,
	model: LogsRailModel,
	query: LogsQuery,
	severities: ReadonlyArray<FilterOption>,
) => {
	const floor = validSeverityFloor(query.minSeverity)
	return FacetSection(h, model, query, "Severity", "severities", severityRows(severities, floor), {
		colorOf: (name) => SEVERITY_COLORS[name],
		description: FLOOR_HELP,
		threshold: floorThreshold(floor),
	})
}

const EVENTS_HELP =
	"OTel events: log records that carry an event name. Names come from an hourly rollup, most used first."
const EVENT_COUNTS_HELP = `${EVENTS_HELP} Counts cover the whole hours the window touches.`

/**
 * The events view and the event names of the window. Nothing for an org that sends no events
 * and filters on none.
 */
const EventsSection = (
	h: H,
	model: LogsRailModel,
	props: LogsRailProps,
	eventNames: ReadonlyArray<FilterOption>,
) => {
	const { query } = props
	const selected = query.eventNames ?? []
	const isEventsOnly = query.eventsOnly === true
	if (eventNames.length === 0 && selected.length === 0 && !isEventsOnly) return []
	// The rollup knows no namespace and no other attribute: under either, its counts would mislead.
	const filters = attributeQueryFilters(query)
	const isNarrowed =
		props.pinnedNamespace !== null ||
		filters.attributeFilters !== undefined ||
		filters.resourceAttributeFilters !== undefined
	return [
		FilterSection(h, {
			title: "Event",
			options: eventNames,
			selected,
			isSearchable: true,
			showCounts: !isNarrowed,
			description: isNarrowed ? EVENTS_HELP : EVENT_COUNTS_HELP,
			sections: model.sections,
			toSectionsMessage: (message) => LogsRailMessage.ChangedSection({ message }),
			onToggle: (name) => LogsRailMessage.ToggledEventName({ name }),
		}),
		SingleCheckboxFilter(h, {
			title: "Events only",
			isChecked: isEventsOnly,
			onToggle: LogsRailMessage.ToggledEventsOnly(),
		}),
	]
}

/**
 * The facets failed: the search stays, so the page keeps its shape and a query can still be typed.
 * The main panel explains a shared failure, so the rail only notes it.
 */
const FailedRail = (h: H, model: LogsRailModel, props: LogsRailProps, failure: LoadFailure) => {
	const isEchoed = props.mainFailure !== null && isSameFailure(props.mainFailure, failure)
	return FilterSidebarFrame(h, {}).children(
		FilterSidebarHeader(h),
		...FilterSidebarBody(h, "logs-filters", [
			LogSearchInput(h, searchTextOf(model, props.query), model.isSearchHelpOpen),
			isEchoed
				? ErrorState(h, {
						failure,
						onRetry: LogsRailMessage.ClickedRetryFacets(),
						variant: "quiet",
						title: "Filters unavailable",
						hidesRetryButton: true,
					})
				: ErrorState(h, {
						failure,
						onRetry: LogsRailMessage.ClickedRetryFacets(),
						variant: "inline",
						title: "Couldn't load filters",
					}),
		]),
	)
}

const LoadedRail = (
	h: H,
	model: LogsRailModel,
	props: LogsRailProps,
	facets: LogFacets,
	isWaiting: boolean,
) => {
	const { query, pinnedNamespace } = props
	const isFiltered = hasActiveFilters(query)
	const hasFacets =
		facets.services.length > 0 ||
		facets.severities.length > 0 ||
		facets.deploymentEnvs.length > 0 ||
		facets.namespaces.length > 0 ||
		facets.eventNames.length > 0
	if (!hasFacets && !isFiltered) return FilterSidebarEmpty(h)
	return FilterSidebarFrame(h, { isWaiting }).children(
		FilterSidebarHeader(h, isFiltered ? { onClear: LogsRailMessage.ClickedClearAllFilters() } : {}),
		...FilterSidebarBody(h, "logs-filters", [
			LogSearchInput(h, searchTextOf(model, query), model.isSearchHelpOpen),
			SeveritySection(h, model, query, facets.severities),
			FacetSection(h, model, query, "Environment", "deploymentEnvs", facets.deploymentEnvs),
			pinnedNamespace !== null
				? PinnedNamespaceNotice(h, pinnedNamespace, LogsRailMessage.ClickedClearNamespacePin())
				: FacetSection(h, model, query, "Namespace", "namespaces", facets.namespaces, {
						isSearchable: true,
					}),
			FacetSection(h, model, query, "Service", "services", facets.services, {
				isSearchable: true,
				// Only the facet's services have a colour: a selected unknown one has no swatch.
				colorOf: (name) =>
					Arr.some(facets.services, (option) => option.name === name)
						? getServiceColor(name)
						: undefined,
			}),
			...EventsSection(h, model, props, facets.eventNames),
		]),
	)
}

export type LogsRailQueries = Readonly<{ facets: AsyncResult.AsyncResult<LogFacets, LoadFailure> }>

/** The rail for a Model, props and its facets: the component's view. */
export const LogsRailBody = (h: H, model: LogsRailModel, props: LogsRailProps, queries: LogsRailQueries) =>
	h.div.class("contents").children(
		AsyncResult.matchWithError(queries.facets, {
			onInitial: () => FilterSidebarLoading(h, 3),
			onError: (failure) => FailedRail(h, model, props, failure),
			onDefect: (defect) => FailedRail(h, model, props, toLoadFailure(defect)),
			onSuccess: ({ value, waiting }) => LoadedRail(h, model, props, value, waiting),
		}),
	)

export const initialRailModel = (query: LogsQuery): LogsRailModel => ({
	draft: query.search ?? "",
	draftFor: query.search ?? "",
	searchGeneration: 0,
	sections: initFilterSections(),
	isSearchHelpOpen: false,
})

export const LogsRail = Html.component({
	name: "LogsRail",
	props: LogsRailProps,
	model: LogsRailModel,
	message: LogsRailMessage,
	events: LogsRailEvents,
	queries: { facets: { query: ReadLogFacets, args: ({ props }) => facetsArgs(props) } },
}).make({
	init: ($) =>
		$.set(initialRailModel($.props.query)).run(
			ReadRememberedFilterSections.make({}).pipe(
				Command.map((remembered) => LogsRailMessage.CompletedReadRememberedSections({ remembered })),
			),
		),
	update: {
		CompletedReadRememberedSections: ($, { remembered }) =>
			$.evolve({ sections: (sections) => withRemembered(sections, remembered) }),
		ChangedSearchText: ($, { text }) => {
			const searchGeneration = Num.increment($.model.searchGeneration)
			return $.evolve({ draft: text, draftFor: $.props.query.search ?? "", searchGeneration }).run(
				WaitSearchDebounce.make({ generation: searchGeneration }),
			)
		},
		CompletedWaitSearchDebounce: ($, { generation }) => {
			const { query } = $.props
			if (generation !== $.model.searchGeneration || $.model.draftFor !== (query.search ?? ""))
				return $.model
			// A pasted trace id (or traceparent) becomes the trace scope; anything else searches bodies.
			const parsed = parseLogSearch($.model.draft)
			return parsed?.kind === "trace"
				? $.evolve({ draft: "", draftFor: null }).emit(
						changed(query, { ...query, search: undefined, traceId: parsed.traceId }),
					)
				: $.evolve({ draftFor: parsed?.text ?? "" }).emit(
						changed(query, { ...query, search: parsed?.text }),
					)
		},
		ToggledFacetOption: ($, { facet, name }) =>
			$.emit(
				changed(
					$.props.query,
					editedFacet($.props.query, facet, (lists) => toggledValue(lists, name), true),
				),
			),
		ClickedOnlyFacetOption: ($, { facet, name }) =>
			$.emit(
				changed(
					$.props.query,
					editedFacet($.props.query, facet, () => onlyValue(name), true),
				),
			),
		ClickedExcludeFacetOption: ($, { facet, name }) =>
			$.emit(
				changed(
					$.props.query,
					editedFacet($.props.query, facet, (lists) => excludedValue(lists, name), false),
				),
			),
		ToggledEventName: ($, { name }) => {
			const { query } = $.props
			const picked = query.eventNames ?? []
			const next = picked.includes(name)
				? Arr.filter(picked, (value) => value !== name)
				: [...picked, name]
			return $.emit(changed(query, { ...query, eventNames: next.length > 0 ? next : undefined }))
		},
		ToggledEventsOnly: ($) =>
			$.emit(
				changed($.props.query, {
					...$.props.query,
					eventsOnly: $.props.query.eventsOnly === true ? undefined : true,
				}),
			),
		ClickedSeverityFloor: ($, { floor }) =>
			$.emit(changed($.props.query, withSeverityFloor($.props.query, floor))),
		ClickedClearAllFilters: ($) =>
			$.evolve({ draft: "", draftFor: "" }).emit(changed($.props.query, withoutFilters($.props.query))),
		ClickedClearNamespacePin: ($) => $.emit(LogsRailEvents.RequestedClearNamespacePin()),
		ClickedRetryFacets: ($) => {
			const args = facetsArgs($.props)
			return args === undefined ? $.model : $.run(RetryLogFacets.make({ args }))
		},
		ChangedSection: ($, { message }) => {
			const next = updateFilterSections($.model.sections, message)
			return $.evolve({ sections: next.model }).run(...next.commands)
		},
		RequestedOpenSearchHelp: ($) => $.evolve({ isSearchHelpOpen: true }),
		RequestedCloseSearchHelp: ($) => $.evolve({ isSearchHelpOpen: false }),
	},
	view: (h, model) => LogsRailBody(h, model, h.props, h.queries),
})
