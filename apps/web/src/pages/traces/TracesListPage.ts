/**
 * `/traces`: the trace list. The filter rail, the header (span name search, saved views, the
 * advanced filter, the time range), the chip bar, the virtualized table and the peek sheet, which
 * runs the trace page (`TraceView`) over the `peek*` params. One instance per org; search changes
 * arrive as props.
 */
import { Command, Component, Subscription, UiSchema, View } from "effect/ui"
import { Html } from "effect/ui/html"
import { MAX_TRACES_LIST_OFFSET } from "@maple/domain/query-engine"
import { getServiceColor } from "@maple/ui/lib/colors"
import { countLabel } from "@maple/ui/lib/format"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { presenceOf, type SignalPresences } from "@maple/views/data/signal-presence"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Dialog } from "@maple/views/kit/Dialog"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { popupId as dialogPopupId } from "@maple/views/kit/dialog.helpers"
import { DialogFooter, DialogPortal } from "@maple/views/kit/DialogView"
import { Kbd } from "@maple/views/kit/Display"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { ActiveFilterChips } from "@maple/views/kit/filters/ActiveFilterChips"
import { FilterSection, SingleCheckboxFilter } from "@maple/views/kit/filters/FilterSection"
import {
	FilterSectionsMessage,
	FilterSectionsModel,
	initFilterSections,
	ReadRememberedFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import {
	FilterSidebarBody,
	FilterSidebarEmpty,
	FilterSidebarError,
	FilterSidebarFrame,
	FilterSidebarHeader,
	FilterSidebarLoading,
} from "@maple/views/kit/filters/FilterSidebar"
import { PinnedNamespaceNotice } from "@maple/views/kit/filters/PinnedNamespaceNotice"
import { RangeFilterSection } from "@maple/views/kit/filters/RangeFilterSection"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { SpanQueriesLayer } from "@maple/views/kit/traces/SpanQueries"
import { logQueriesLayer } from "@maple/views/logs/queries"
import {
	editFacet,
	excludedValue,
	type FacetLists,
	onlyValue,
	toggledValue,
} from "@maple/views/kit/filters/facet-lists"
import { formatValue, parseRange } from "@maple/views/kit/filters/range-format"
import type { RangePreset } from "@maple/views/kit/filters/range-distribution"
import { ToastType } from "@maple/views/kit/toast.helpers"
import { Number as Num, Array as Arr, Effect, Option, Schema, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import { lookupField, names } from "../../kit/autocomplete-lookups"
import { listKeys, listStepOf, steppedFocus } from "../../kit/list-keys"
import { ListToolbar } from "../../kit/ListToolbar"
import { memoHref, readSearch, searchParamsOf } from "../../kit/saved-views/state"
import { canWidenTimeRange, searchPreset, WIDEN_TIME_PRESET } from "../../kit/time-controls"
import { PRESET_VALUES } from "../../kit/time-range-picker"
import { parseWhereClause } from "./model/advanced-filter-sync"
import { AppRoute, hrefOf } from "../../route"
import { TracesSearch } from "../../route/search"
import { isDialogOpen } from "@maple/ui/lib/keyboard"
import { appRequestsLayer, CloseRailSheet, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { reportRails } from "../../chrome"
import { FILTER_RAIL } from "../../outbox"
import { nativePageProps } from "../../context"
import {
	ADVANCED_TEXTAREA_CLASS,
	AdvancedFilterButton,
	AdvancedFilterDialog,
	AppliedWhereClause,
} from "../../kit/AdvancedFilter"
import { DashboardPage, railSheetsOf } from "../../kit/DashboardPage"
import { SavedViewsEvents, savedViewsLayers, SavedViewsNoDeps } from "../../kit/SavedViews"
import { SetupPrompt, setupPromptLayers } from "../../kit/SetupPrompt"
import { SignalEmptyState } from "../../kit/SignalEmptyState"
import { TimeControls } from "../../kit/TimeControls"
import {
	rejectedRangeTitle,
	TimeRangePicker,
	TimeRangePickerEvents,
	TimeSearchPatch,
} from "../../kit/TimeRangePicker"
import { WhereFieldEvents, WhereFieldNoDeps } from "../../kit/WhereField"
import { ReadCorrelationSeries, ResolveCorrelationWindow } from "../../queries/infra-correlation"
import { ReadResourceAttributeKeys } from "../../queries/logs-list"
import {
	fitsTraceIndex,
	ListTraces,
	PAGE_SIZE,
	ReadSpanAttributeKeys,
	ReadTraceRootCounts,
	ReadTracesFacets,
	readsTraceIndex,
	RefreshTraces,
	ResolveTracesWindow,
	traceDataLayers,
	type TraceRootCounts,
	type TraceRow,
	type TracesFacets,
} from "../../queries/traces"
import { ReadSignalPresence } from "../../queries/users"
import { ReadWhereKeyValues } from "../../queries/where-values"
import {
	canSortByDuration,
	excludedOf,
	type Facet,
	hasSidebarFilters,
	isFiltered,
	listsRootless,
	peekSearchFor,
	removeTraceFilterChips,
	type Search,
	SortKey,
	type TraceFilterChip,
	traceFilterChips,
	matchModeOf,
	timeQueryOf,
	traceHrefFrom,
	tracesHref,
	withoutPeek,
} from "./list-derive"
import {
	clearedWhereClause,
	durationDraftOf,
	spanCountDraftOf,
	withClause,
	withDuration,
	withMissingRoot,
	withoutMissingRoot,
	withoutStaleClause,
	withRootOnlyToggled,
	withSpanCount,
	withSpanSearch,
} from "./list-edits"
import { TraceView as TraceViewName } from "./trace-route"
import { SpanSearchBox, SpanSearchBoxEvents } from "./SpanSearchBox"
import { ExclusionsHint, LoadingTable, TracesTable, TracesTableEvents, VirtualRow } from "./traces-table"
import { TraceViewComponent, TraceViewEvents } from "./TraceView"

export const TracesListProps = nativePageProps({ search: TracesSearch })
export type TracesListProps = typeof TracesListProps.Type

export const DEFAULT_PRESET = "12h"
/** Rows kept across pages. */
export const MAX_RETAINED_TRACES = 2_000

const ADVANCED_ID = "traces-advanced-filter"
const ADVANCED_TEXTAREA_ID = "traces-advanced-where"
const PEEK_DIALOG_ID = "traces-peek"

/** True when another dialog (such as a nested log sheet) is open on top of `ownDialogId`. */
export const hasOtherOpenDialog = (ownDialogId: string, openPopupIds: ReadonlyArray<string>): boolean => {
	const ownPopupId = dialogPopupId(ownDialogId)
	return Arr.some(openPopupIds, (id) => id !== ownPopupId)
}

const openDialogPopupIds = (): ReadonlyArray<string> =>
	Arr.map(
		Arr.fromIterable(
			document.querySelectorAll('[role="dialog"][data-open], [role="alertdialog"][data-open]'),
		),
		(dialog) => dialog.id,
	)

/** The open peek sheet is one visit's, not the view's. */
const PEEK_PARAMS = ["peek", "peekRow", "peekT", "peekSpan"]

const DurationDraft = Schema.Struct({ min: Schema.String, max: Schema.String })

export const TracesListModel = Schema.Struct({
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	sections: FilterSectionsModel,
	/** The duration inputs' text while typing, over the applied bounds `durationFor` names. */
	durationDraft: DurationDraft,
	durationFor: Schema.String,
	durationVersion: Schema.Number,
	/** The span count inputs' text while typing, kept as the duration's is. */
	spanCountDraft: DurationDraft,
	spanCountFor: Schema.String,
	spanCountVersion: Schema.Number,
	/** The table's window before its virtualizer reports one (a seed: tests and lab stills). */
	initialWindow: Schema.Array(VirtualRow),
	/** The keyboard-focused row, by index (the list is append-only per query). */
	focusedIndex: Schema.NullOr(Schema.Number),
	isAdvancedOpen: Schema.Boolean,
	advancedDraft: Schema.String,
	/** The peek sheet's tab, local to the sheet, for the trace it was picked on. */
	peekView: Schema.Struct({ traceId: Schema.String, view: TraceViewName }),
})
export type TracesListModel = typeof TracesListModel.Type

const FacetMessage = {
	facet: Schema.Literals([
		"deploymentEnvs",
		"namespaces",
		"services",
		"spanNames",
		"httpMethods",
		"httpStatusCodes",
	]),
	name: Schema.String,
}

export const TracesListMessage = UiSchema.TaggedEnum({
	CompletedReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	ChangedSection: { message: FilterSectionsMessage },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	ClickedClearNamespacePin: {},
	ToggledHasError: {},
	ToggledRootOnly: {},
	ToggledHideNoise: {},
	ToggledFacetOption: FacetMessage,
	ClickedOnlyFacetOption: FacetMessage,
	ClickedExcludeFacetOption: FacetMessage,
	ClickedClearSidebarFilters: {},
	ChangedDurationDraft: { min: Schema.String, max: Schema.String },
	CompletedDurationDebounce: { version: Schema.Number },
	CommittedDurationDraft: {},
	AppliedDurationRange: { min: Schema.UndefinedOr(Schema.Number), max: Schema.UndefinedOr(Schema.Number) },
	ChangedSpanCountDraft: { min: Schema.String, max: Schema.String },
	CompletedSpanCountDebounce: { version: Schema.Number },
	CommittedSpanCountDraft: {},
	AppliedSpanCountRange: { min: Schema.UndefinedOr(Schema.Number), max: Schema.UndefinedOr(Schema.Number) },
	ToggledMissingRoot: {},
	/** The trace index reads a day at most: the window becomes the last 24 hours. */
	ClickedNarrowToDay: {},
	CommittedSpanSearch: { text: Schema.String },
	PastedTraceId: { traceId: Schema.String },
	RemovedFilterChip: { id: Schema.String },
	ClickedClearAllChips: {},
	ClickedClearWhereClause: {},
	ClickedSort: { key: SortKey },
	ClickedShowNoise: {},
	ClickedClearExclusions: {},
	ClickedClearFilters: {},
	ClickedWidenRange: {},
	/** The table's window neared the end of the loaded rows. */
	NearedListEnd: {},
	ClickedRetryNextPage: {},
	ClickedPeekRow: { index: Schema.Number },
	PressedOpenRow: { index: Schema.Number },
	ClickedPeekStep: { step: Schema.Literals([1, -1]) },
	RequestedClosePeek: {},
	PeekSelectedSpan: { spanId: Schema.NullOr(Schema.String) },
	PeekChangedView: { view: TraceViewName },
	PressedListKey: { key: Schema.String },
	OpenedView: { url: Schema.String },
	RequestedViewsToast: { type: ToastType, title: Schema.String, description: Schema.String },
	ClickedAdvancedFilter: {},
	RequestedCloseAdvanced: {},
	ChangedAdvancedDraft: { value: Schema.String },
	SubmittedAdvanced: {},
	ClickedClearAdvanced: {},
	/** The filter rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type TracesListMessage = typeof TracesListMessage.Type

export const CompleteReloadSpin = Command.make(
	"traces/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), TracesListMessage.CompletedReloadSpin({ version })),
)

/** The duration filter's 400 ms pause before typed values commit. */
export const WaitDurationDebounce = Command.make(
	"traces/WaitDurationDebounce",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep("400 millis"), TracesListMessage.CompletedDurationDebounce({ version })),
)

/** The span count filter's 400 ms pause before typed values commit. */
export const WaitSpanCountDebounce = Command.make(
	"traces/WaitSpanCountDebounce",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep("400 millis"), TracesListMessage.CompletedSpanCountDebounce({ version })),
)

const viewHref = memoHref((state) =>
	hrefOf(AppRoute.Traces({ search: readSearch(TracesSearch, state.search, {}) })),
)

const windowArgs = (props: TracesListProps, refreshVersion: number) => ({
	startTime: props.search.startTime,
	endTime: props.search.endTime,
	preset: props.search.timePreset ?? DEFAULT_PRESET,
	timeZone: props.context.timeZone,
	refreshVersion,
})

/**
 * The search without the peek params: only these re-query the list. A duration sort the trace
 * index cannot answer (a pasted URL can hold one beside a span count bound) is not sent.
 */
const listSearchOf = (search: Search): Search => {
	const sent = withoutPeek(search)
	return sent.sortBy === "durationMs" && !canSortByDuration(sent)
		? { ...sent, sortBy: undefined, sortDir: undefined }
		: sent
}

type WindowResult = AsyncResult.AsyncResult<
	Readonly<{ window: Readonly<{ startTime: string; endTime: string }>; nowMs: number }>
>

/** The search reads the trace index and the window is longer than it reads: nothing is asked. */
const isTooWide = (search: Search, window: WindowResult): boolean =>
	AsyncResult.isSuccess(window) && readsTraceIndex(search) && !fitsTraceIndex(window.value.window)

/**
 * The org pin filters on the root span's namespace, which a trace with no stored root lacks. The
 * engine refuses the two together, so nothing is asked until one of them goes.
 */
const isPinConflict = (search: Search, pinnedNamespace: string | null): boolean =>
	pinnedNamespace !== null && listsRootless(search)

const TracesListDef = Html.component({
	name: "TracesListPage",
	props: TracesListProps,
	model: TracesListModel,
	message: TracesListMessage,
	queries: {
		window: {
			query: ResolveTracesWindow,
			args: ({ props, model }) => windowArgs(props, model.refreshVersion),
		},
		facets: {
			query: ReadTracesFacets,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? { orgId: props.context.orgId, window: queries.window.value.window }
					: undefined,
		},
		// Over the window alone, as the facets are. It groups every trace of the window, so an
		// ordinary view does not ask: only a root filter, or facets that found no rooted trace.
		// Left unread where it would be refused too: past a day, the per-span list, a namespace pin.
		rootCounts: {
			query: ReadTraceRootCounts,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window) &&
				fitsTraceIndex(queries.window.value.window) &&
				(props.search.rootOnly ?? true) &&
				props.context.pinnedNamespace === null &&
				(props.search.root !== undefined ||
					(AsyncResult.isSuccess(queries.facets) && queries.facets.value.services.length === 0))
					? { orgId: props.context.orgId, window: queries.window.value.window }
					: undefined,
		},
		list: {
			query: ListTraces,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window) &&
				!isTooWide(props.search, queries.window) &&
				!isPinConflict(props.search, props.context.pinnedNamespace)
					? {
							orgId: props.context.orgId,
							search: listSearchOf(props.search),
							window: queries.window.value.window,
							pinnedNamespace: props.context.pinnedNamespace,
						}
					: undefined,
		},
		presence: { query: ReadSignalPresence, args: ({ props }) => ({ orgId: props.context.orgId }) },
		attributeKeys: {
			query: ReadSpanAttributeKeys,
			args: ({ props, model, queries }) =>
				model.isAdvancedOpen && AsyncResult.isSuccess(queries.window)
					? { orgId: props.context.orgId, window: queries.window.value.window }
					: undefined,
		},
		resourceKeys: {
			query: ReadResourceAttributeKeys,
			args: ({ props, model, queries }) =>
				model.isAdvancedOpen && AsyncResult.isSuccess(queries.window)
					? {
							orgId: props.context.orgId,
							window: queries.window.value.window,
							signal: "traces" as const,
						}
					: undefined,
		},
	},
})

type H = Html.H<TracesListMessage>
type ListResult = AsyncResult.AsyncResult<
	Readonly<{
		items: ReadonlyArray<TraceRow>
		pages: ReadonlyArray<
			Readonly<{ rows: ReadonlyArray<TraceRow>; scannedCount: number; hiddenCount: number }>
		>
		more:
			| Readonly<{ _tag: "End" | "Available" | "Loading" }>
			| Readonly<{ _tag: "Failed"; error: LoadFailure }>
	}>,
	LoadFailure
>

/** What the list reads, by query name. */
export type TracesListQueries = Readonly<{
	window: WindowResult
	facets: AsyncResult.AsyncResult<TracesFacets, LoadFailure>
	rootCounts: AsyncResult.AsyncResult<TraceRootCounts, LoadFailure>
	list: ListResult
	presence: AsyncResult.AsyncResult<SignalPresences, LoadFailure>
	attributeKeys: AsyncResult.AsyncResult<Readonly<Record<string, ReadonlyArray<string>>>, LoadFailure>
	resourceKeys: AsyncResult.AsyncResult<Readonly<Record<string, ReadonlyArray<string>>>, LoadFailure>
}>
type Queries = TracesListQueries

const retained = new WeakMap<ReadonlyArray<TraceRow>, ReadonlyArray<TraceRow>>()

/** The first page then every later one, capped; one array per answer, so the table's props hold. */
const rowsOf = (list: ListResult): ReadonlyArray<TraceRow> => {
	if (!AsyncResult.isSuccess(list)) return []
	const items = list.value.items
	const cached = retained.get(items)
	if (cached !== undefined) return cached
	const rows = Arr.take(items, MAX_RETAINED_TRACES)
	retained.set(items, rows)
	return rows
}

const hiddenCountOf = (list: ListResult): number =>
	AsyncResult.isSuccess(list)
		? Arr.reduce(list.value.pages, 0, (sum, page) => Num.sum(sum, page.hiddenCount))
		: 0

/** The last warehouse page came back full before the noise filter, so more rows may follow. */
const isLastPageFull = (list: ListResult): boolean =>
	AsyncResult.isSuccess(list) &&
	Option.match(Arr.last(list.value.pages), {
		onNone: () => false,
		onSome: (page) => page.scannedCount === PAGE_SIZE,
	})

/** The list hit a limit rather than its end: the rows it keeps, or the deepest offset the API reads. */
const isCappedOf = (list: ListResult): boolean =>
	rowsOf(list).length >= MAX_RETAINED_TRACES ||
	(AsyncResult.isSuccess(list) &&
		Num.multiply(list.value.pages.length, PAGE_SIZE) > MAX_TRACES_LIST_OFFSET &&
		isLastPageFull(list))

const hasNextPageOf = (list: ListResult): boolean =>
	AsyncResult.isSuccess(list) &&
	!isCappedOf(list) &&
	(list.value.more._tag === "Available" || list.value.more._tag === "Loading")

const presenceData = (presence: Queries["presence"]) =>
	AsyncResult.matchWithError(presence, {
		onInitial: () => AsyncData.Loading(),
		onError: (error) => AsyncData.Failure({ error }),
		onDefect: (defect) => AsyncData.Failure({ error: toLoadFailure(defect) }),
		onSuccess: ({ value }) => AsyncData.Success({ data: value }),
	})

const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | undefined =>
	AsyncResult.isFailure(result)
		? Option.getOrElse(AsyncResult.error(result), () => toLoadFailure(result.cause))
		: undefined

/** The row `peekRow` names among the trace's rows, else the trace's first row. */
const peekIndexOf = (search: Search, rows: ReadonlyArray<TraceRow>): number => {
	const peek = search.peek
	if (peek === undefined) return -1
	const exact =
		search.peekRow === undefined
			? Option.none()
			: Arr.findFirstIndex(rows, (row) => row.traceId === peek && row.spanId === search.peekRow)
	return Option.getOrElse(
		Option.orElse(exact, () => Arr.findFirstIndex(rows, (row) => row.traceId === peek)),
		() => -1,
	)
}

const peekPositionOf = (search: Search, rows: ReadonlyArray<TraceRow>) => {
	const index = peekIndexOf(search, rows)
	return index < 0 ? null : { index, count: rows.length }
}

/** The peeked trace's time: its row's start once loaded, else the URL's `peekT`. */
const peekTimeOf = (search: Search, rows: ReadonlyArray<TraceRow>): string | undefined =>
	rows[peekIndexOf(search, rows)]?.startTime ?? search.peekT

// --- the rail ------------------------------------------------------------------------------------

const toSections = (message: FilterSectionsMessage) => TracesListMessage.ChangedSection({ message })

const FacetFilter = (
	h: H,
	model: TracesListModel,
	search: Search,
	title: string,
	facet: Facet,
	options: TracesFacets[Facet],
	extra: Readonly<{
		isSearchable?: boolean
		colorOf?: (name: string) => string
		showCounts?: boolean
	}> = {},
) =>
	FilterSection(h, {
		title,
		options,
		// A typed `contains` search is text, not one of the listed names: the box shows it.
		selected:
			facet === "spanNames" && search.spanNameMatchMode === "contains" ? [] : (search[facet] ?? []),
		excluded: search[excludedOf(facet)] ?? [],
		isSearchable: extra.isSearchable ?? false,
		colorOf: extra.colorOf,
		showCounts: extra.showCounts,
		sections: model.sections,
		toSectionsMessage: toSections,
		onToggle: (name) => TracesListMessage.ToggledFacetOption({ facet, name }),
		onOnly: (name) => TracesListMessage.ClickedOnlyFacetOption({ facet, name }),
		onExclude: (name) => TracesListMessage.ClickedExcludeFacetOption({ facet, name }),
	})

/** p50 and p95 presets from the facet stats, then "> 1s". */
const durationPresets = (stats: TracesFacets["durationStats"]): ReadonlyArray<RangePreset> => {
	const p50 = Num.round(stats.p50DurationMs, 0)
	const p95 = Num.round(stats.p95DurationMs, 0)
	return [
		...(stats.p50DurationMs > 0
			? [{ key: "p50", label: "> p50", value: formatValue(p50, "ms"), min: p50 }]
			: []),
		...(stats.p95DurationMs > 0
			? [{ key: "p95", label: "> p95", value: formatValue(p95, "ms"), min: p95 }]
			: []),
		{ key: "1s", label: "> 1s", min: 1000 },
	]
}

const durationKey = (search: Search) => `${search.minDurationMs ?? ""}:${search.maxDurationMs ?? ""}`

/** The inputs show the draft while the applied bounds are the ones it was typed over. */
const durationDraftShown = (model: TracesListModel, search: Search) =>
	model.durationFor === durationKey(search) ? model.durationDraft : durationDraftOf(search)

const spanCountKey = (search: Search) => `${search.minSpanCount ?? ""}:${search.maxSpanCount ?? ""}`

const spanCountDraftShown = (model: TracesListModel, search: Search) =>
	model.spanCountFor === spanCountKey(search) ? model.spanCountDraft : spanCountDraftOf(search)

const SPAN_COUNT_PRESETS: ReadonlyArray<RangePreset> = [
	{ key: "100", label: "> 100", min: 100 },
	{ key: "1k", label: "> 1k", min: 1000 },
]

const SpanCountFilter = (h: H, model: TracesListModel, search: Search) =>
	RangeFilterSection(h, {
		title: "Spans",
		description: "Traces by how many spans they hold. Reads at most 24 hours at a time.",
		unit: "count",
		minValue: search.minSpanCount,
		maxValue: search.maxSpanCount,
		draft: spanCountDraftShown(model, search),
		presets: SPAN_COUNT_PRESETS,
		ids: { panel: "traces-spans-panel", min: "traces-spans-min", max: "traces-spans-max" },
		sections: model.sections,
		toSectionsMessage: toSections,
		onDraftChange: (min, max) => TracesListMessage.ChangedSpanCountDraft({ min, max }),
		onCommitDraft: TracesListMessage.CommittedSpanCountDraft(),
		onApply: (min, max) => TracesListMessage.AppliedSpanCountRange({ min, max }),
	})

const LoadedRail = (
	h: H,
	model: TracesListModel,
	search: Search,
	facets: TracesFacets,
	rootCounts: Option.Option<TraceRootCounts>,
	pinnedNamespace: string | null,
	isWaiting: boolean,
) => {
	const hasFilters = hasSidebarFilters(search)
	const isRootOnly = search.rootOnly ?? true
	const isRootless = listsRootless(search)
	// A namespace pin filters on the root span, which these traces do not have.
	const offersMissingRoot = isRootOnly && (pinnedNamespace === null || isRootless)
	const missingCount = Option.match(rootCounts, { onNone: () => 0, onSome: (counts) => counts.missing })
	// The facets read stored roots: a window that holds only rootless traces has none of them.
	const hasNothing = !hasFilters && facets.services.length === 0
	if (hasNothing && !(offersMissingRoot && missingCount > 0)) return FilterSidebarEmpty(h)
	const serviceFilter = FacetFilter(h, model, search, "Service", "services", facets.services, {
		isSearchable: true,
		colorOf: getServiceColor,
		// The facets count traces with a stored root: beside rootless traces they would be wrong.
		showCounts: !isRootless,
	})
	const missingRootFilter = offersMissingRoot
		? SingleCheckboxFilter(h, {
				title: "Missing root span",
				isChecked: search.root === "missing",
				onToggle: TracesListMessage.ToggledMissingRoot(),
				count: Option.getOrUndefined(Option.map(rootCounts, (counts) => counts.missing)),
			})
		: null
	const rootOnlyFilter = SingleCheckboxFilter(h, {
		title: "Root traces only",
		isChecked: isRootOnly,
		onToggle: TracesListMessage.ToggledRootOnly(),
	})
	const header = FilterSidebarHeader(
		h,
		hasFilters ? { onClear: TracesListMessage.ClickedClearSidebarFilters() } : {},
	)
	// Nothing else to offer yet: the one filter that reaches the traces this window does hold.
	if (hasNothing)
		return FilterSidebarFrame(h, { isWaiting }).children(
			header,
			...FilterSidebarBody(h, "traces-filters", [missingRootFilter]),
		)
	// A trace with no stored root has no root span to filter on: only what the index knows stays.
	if (isRootless)
		return FilterSidebarFrame(h, { isWaiting }).children(
			header,
			...FilterSidebarBody(h, "traces-filters", [
				missingRootFilter,
				rootOnlyFilter,
				serviceFilter,
				SpanCountFilter(h, model, search),
			]),
		)
	return FilterSidebarFrame(h, { isWaiting }).children(
		header,
		...FilterSidebarBody(h, "traces-filters", [
			SingleCheckboxFilter(h, {
				title: "Has error",
				isChecked: search.hasError ?? false,
				onToggle: TracesListMessage.ToggledHasError(),
				count: facets.errorCount,
			}),
			missingRootFilter,
			rootOnlyFilter,
			isRootOnly
				? SingleCheckboxFilter(h, {
						title: "Hide single-span noise",
						isChecked: search.hideNoise ?? true,
						onToggle: TracesListMessage.ToggledHideNoise(),
					})
				: null,
			FacetFilter(h, model, search, "Environment", "deploymentEnvs", facets.deploymentEnvs),
			pinnedNamespace !== null
				? PinnedNamespaceNotice(h, pinnedNamespace, TracesListMessage.ClickedClearNamespacePin())
				: FacetFilter(h, model, search, "Namespace", "namespaces", facets.namespaces, {
						isSearchable: true,
					}),
			serviceFilter,
			FacetFilter(h, model, search, "Root span", "spanNames", facets.spanNames, { isSearchable: true }),
			RangeFilterSection(h, {
				title: "Duration",
				unit: "ms",
				minValue: search.minDurationMs,
				maxValue: search.maxDurationMs,
				draft: durationDraftShown(model, search),
				presets: durationPresets(facets.durationStats),
				ids: {
					panel: "traces-duration-panel",
					min: "traces-duration-min",
					max: "traces-duration-max",
				},
				sections: model.sections,
				toSectionsMessage: toSections,
				onDraftChange: (min, max) => TracesListMessage.ChangedDurationDraft({ min, max }),
				onCommitDraft: TracesListMessage.CommittedDurationDraft(),
				onApply: (min, max) => TracesListMessage.AppliedDurationRange({ min, max }),
			}),
			isRootOnly ? SpanCountFilter(h, model, search) : null,
			FacetFilter(h, model, search, "HTTP method", "httpMethods", facets.httpMethods),
			FacetFilter(h, model, search, "Status code", "httpStatusCodes", facets.httpStatusCodes),
		]),
	)
}

const Rail = (h: H, model: TracesListModel, props: TracesListProps, queries: Queries) => {
	const failed = (failure: LoadFailure) =>
		FilterSidebarError(h, failure, undefined, failureOf(queries.list))
	return AsyncResult.matchWithError(queries.facets, {
		onInitial: () => FilterSidebarLoading(h, 5),
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onError: failed,
		onSuccess: ({ value, waiting }) =>
			LoadedRail(
				h,
				model,
				props.search,
				value,
				// No count while it loads, or where the read was refused: the checkbox still works.
				AsyncResult.isSuccess(queries.rootCounts)
					? Option.some(queries.rootCounts.value)
					: Option.none(),
				props.context.pinnedNamespace,
				waiting,
			),
	})
}

// --- the header ----------------------------------------------------------------------------------

/** The span name search keeps its own typing: a keystroke re-renders the box, not the page. */
const SpanSearchInput = (h: H, search: Search) =>
	SpanSearchBox(h, {
		key: "traces-span-search",
		props: { search: withoutPeek(search) },
		onEmit: (event) =>
			SpanSearchBoxEvents.match(event, {
				CommittedText: ({ text }) => TracesListMessage.CommittedSpanSearch({ text }),
				PastedTraceId: ({ traceId }) => TracesListMessage.PastedTraceId({ traceId }),
			}),
	})

const HeaderActions = (h: H, model: TracesListModel, props: TracesListProps, queries: Queries) => {
	const { search } = props
	const whereClause = Str.trim(search.whereClause ?? "")
	const window = AsyncResult.isSuccess(queries.window) ? queries.window.value.window : null
	return HStack(h, { gap: "2", wrap: true }).children(
		SavedViewsNoDeps(h, {
			key: "traces-saved-views",
			props: {
				id: "traces-views",
				surface: "traces",
				current: { search: searchParamsOf(search, PEEK_PARAMS) },
				hrefOf: viewHref,
			},
			onEmit: (event) =>
				SavedViewsEvents.match(event, {
					OpenedView: ({ url }) => TracesListMessage.OpenedView({ url }),
					RequestedToast: (toast) => TracesListMessage.RequestedViewsToast(toast),
				}),
		}),
		AdvancedFilterButton(h, {
			isActive: whereClause !== "",
			onClick: TracesListMessage.ClickedAdvancedFilter(),
		}),
		TimeControls(h, {
			search,
			defaultPreset: DEFAULT_PRESET,
			window,
			timeZone: props.context.timeZone,
			onReset: TracesListMessage.ClickedResetTimeRange(),
			onReload: TracesListMessage.ClickedReload(),
			isReloading: model.isReloading,
			trigger: (label) =>
				TimeRangePicker(h, {
					key: "traces-time-range",
					props: {
						id: "traces-time-range",
						label,
						selectedPreset: searchPreset(search, DEFAULT_PRESET),
						presets: PRESET_VALUES,
						startTime: search.startTime,
						endTime: search.endTime,
					},
					onEmit: (event) =>
						TimeRangePickerEvents.match(event, {
							PickedRange: ({ patch }) => TracesListMessage.PickedTimeRange({ patch }),
							RejectedRange: ({ maxRangeSeconds }) =>
								TracesListMessage.RejectedTimeRange({ maxRangeSeconds }),
						}),
				}),
		}),
	)
}

/** The chip bar: URL namespace chips hide while the org pin is on. */
const ChipBar = (h: H, search: Search, pinnedNamespace: string | null) =>
	ActiveFilterChips(h, {
		chips: Arr.map(
			Arr.filter(
				traceFilterChips(search),
				(chip) =>
					pinnedNamespace === null ||
					(chip.id !== "namespaces" && chip.id !== "excludedNamespaces"),
			),
			(chip) => ({
				id: chip.id,
				label: chip.label,
				values: chip.values,
				isNegated: chip.negated,
				operator: chip.operator,
				onRemove: TracesListMessage.RemovedFilterChip({ id: chip.id }),
			}),
		),
		onClearAll: TracesListMessage.ClickedClearAllChips(),
	})

// --- the table -----------------------------------------------------------------------------------

const EmptyTable = (h: H, props: TracesListProps, queries: Queries) => {
	const { search } = props
	const excluded = Arr.flatMap(
		Arr.filter(traceFilterChips(search), (chip: TraceFilterChip) => chip.negated),
		(chip: TraceFilterChip): ReadonlyArray<string> => chip.values,
	)
	return VStack(h, { gap: "4", grow: true, className: "min-h-0" }).children(
		h.div.class("rounded-md border").children(
			SignalEmptyState(h, {
				signal: "traces",
				presence: presenceOf(presenceData(queries.presence), "traces"),
				nowMs: AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0,
				timeZone: props.context.timeZone,
				isFiltered: isFiltered(search),
				onClearFilters: TracesListMessage.ClickedClearFilters(),
				onWidenRange: canWidenTimeRange(search, DEFAULT_PRESET)
					? TracesListMessage.ClickedWidenRange()
					: undefined,
				detail: ExclusionsHint(h, excluded, TracesListMessage.ClickedClearExclusions()),
				prompt: SetupPrompt(h, { key: "setup-prompt", props: { orgId: props.context.orgId } }),
			}),
		),
	)
}

/** In place of the table when every trace read so far is single-span noise the page hides. */
const NoiseOnly = (h: H, list: ListResult) => {
	const hidden = hiddenCountOf(list)
	const more = AsyncResult.isSuccess(list) && hasNextPageOf(list) ? list.value.more._tag : "End"
	const isFailed = AsyncResult.isSuccess(list) && list.value.more._tag === "Failed"
	return VStack(h, { gap: "4", grow: true, className: "min-h-0" }).children(
		h.div
			.class("rounded-md border")
			.children(
				Empty(h).children(
					EmptyHeader(h).children(
						EmptyTitle(h).children("Only single-span noise so far"),
						EmptyDescription(h).children(
							`${countLabel(hidden, "trace")} hidden: a single span each, with no incoming request.`,
							isFailed
								? " Couldn't load the older ones."
								: more !== "End" && " There may be others further back.",
						),
					),
					EmptyContent(h).children(
						EmptyActions(h).children(
							Button(h, { size: "sm" }, ["Show noise"]).on(
								"click",
								TracesListMessage.ClickedShowNoise(),
							),
							(more !== "End" || isFailed) &&
								Button(h, { variant: "outline", size: "sm", isLoading: more === "Loading" }, [
									isFailed ? "Try again" : "Look further back",
								]).on("click", TracesListMessage.ClickedRetryNextPage()),
						),
					),
				),
			),
	)
}

const fromTable = (event: TracesTableEvents): TracesListMessage =>
	TracesTableEvents.match(event, {
		ClickedSort: ({ key }) => TracesListMessage.ClickedSort({ key }),
		PickedRow: ({ index }) => TracesListMessage.ClickedPeekRow({ index }),
		OpenedRow: ({ index }) => TracesListMessage.PressedOpenRow({ index }),
		ClickedRetryNextPage: () => TracesListMessage.ClickedRetryNextPage(),
		ClickedShowNoise: () => TracesListMessage.ClickedShowNoise(),
		NearedEnd: () => TracesListMessage.NearedListEnd(),
	})

/**
 * The time the shown traces are judged at ("5m ago"): the one their answer was read at. A kept
 * answer (a reload or a new range still loading) keeps its own; the new answer brings the new time.
 */
const answeredAt = new WeakMap<object, number>()
const shownNowOf = (queries: Queries): number => {
	const now = AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0
	const list = queries.list
	if (!AsyncResult.isSuccess(list)) return now
	// The rows, not the list: a kept list is a new value while its next page reads as loading.
	const known = answeredAt.get(list.value.items)
	if (known !== undefined) return known
	// Remember a time only once the window has one: an unresolved window must not pin rows to 0.
	if (list.waiting || !AsyncResult.isSuccess(queries.window)) return now
	answeredAt.set(list.value.items, now)
	return now
}

/** In place of the table when the search reads the trace index over more than it covers. */
const TooWideNotice = (h: H) =>
	VStack(h, { gap: "4", grow: true, className: "min-h-0" }).children(
		h.div
			.class("rounded-md border")
			.children(
				Empty(h).children(
					EmptyHeader(h).children(
						EmptyTitle(h).children("Narrow the time range to one day"),
						EmptyDescription(h).children(
							"Sorting or filtering by span count, and listing traces with no root span, read at most 24 hours at a time.",
						),
					),
					EmptyContent(h).children(
						Button(h, { size: "sm" }, ["Show the last 24 hours"]).on(
							"click",
							TracesListMessage.ClickedNarrowToDay(),
						),
					),
				),
			),
	)

/** In place of the table when the list of traces with no root meets the org's namespace pin. */
const PinConflictNotice = (h: H, namespace: string) =>
	VStack(h, { gap: "4", grow: true, className: "min-h-0" }).children(
		h.div
			.class("rounded-md border")
			.children(
				Empty(h).children(
					EmptyHeader(h).children(
						EmptyTitle(h).children("This list can't be narrowed to a pinned namespace"),
						EmptyDescription(h).children(
							`A trace with no root span has no root to read a namespace from, so the pin on "${namespace}" can't apply here. Clear the pin to list these traces.`,
						),
					),
					EmptyContent(h).children(
						Button(h, { size: "sm" }, ["Clear namespace pin"]).on(
							"click",
							TracesListMessage.ClickedClearNamespacePin(),
						),
					),
				),
			),
	)

const TableArea = (h: H, model: TracesListModel, props: TracesListProps, queries: Queries) => {
	const pinnedNamespace = props.context.pinnedNamespace
	if (pinnedNamespace !== null && isPinConflict(props.search, pinnedNamespace))
		return PinConflictNotice(h, pinnedNamespace)
	return isTooWide(props.search, queries.window)
		? TooWideNotice(h)
		: LoadedTableArea(h, model, props, queries)
}

const LoadedTableArea = (h: H, model: TracesListModel, props: TracesListProps, queries: Queries) => {
	const failed = (failure: LoadFailure) =>
		ErrorState(h, {
			failure,
			title: "Couldn't load traces",
			onRetry: TracesListMessage.ClickedReload(),
		})
	return AsyncResult.matchWithError(queries.list, {
		// A workspace that never sent traces gets its setup state without waiting on the list.
		onInitial: () =>
			presenceOf(presenceData(queries.presence), "traces").status === "absent" &&
			!isFiltered(props.search)
				? EmptyTable(h, props, queries)
				: LoadingTable(h),
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onError: failed,
		onSuccess: ({ waiting }) => {
			const rows = rowsOf(queries.list)
			const list = queries.list
			if (rows.length === 0)
				return hiddenCountOf(list) > 0 ? NoiseOnly(h, list) : EmptyTable(h, props, queries)
			const isMobile = props.media.isMobile
			return TracesTable(h, {
				key: "traces-table",
				props: {
					rows,
					search: props.search,
					timeZone: props.context.timeZone,
					nowMs: shownNowOf(queries),
					focusedIndex: model.focusedIndex,
					activeIndex: isMobile ? null : (peekPositionOf(props.search, rows)?.index ?? null),
					isMobile,
					isWaiting: waiting,
					isFetchingMore: AsyncResult.isSuccess(list) && list.value.more._tag === "Loading",
					isNextFailed: AsyncResult.isSuccess(list) && list.value.more._tag === "Failed",
					isCapped: isCappedOf(list),
					hasMore: hasNextPageOf(list),
					hiddenCount: hiddenCountOf(list),
					initialWindow: model.initialWindow,
				},
				onEmit: fromTable,
			})
		},
	})
}

// --- the peek sheet ------------------------------------------------------------------------------

const StepButton = (
	h: H,
	label: string,
	icon: "ArrowUpIcon" | "ArrowDownIcon",
	isEnabled: boolean,
	step: 1 | -1,
) =>
	IconButton(h, { variant: "outline", label, isDisabled: !isEnabled }, [Icon(h, icon)]).on(
		"click",
		TracesListMessage.ClickedPeekStep({ step }),
	)

const PeekFooter = (h: H, search: Search, rows: ReadonlyArray<TraceRow>) => {
	const position = peekPositionOf(search, rows)
	const peek = search.peek ?? ""
	return DialogFooter(h, "sheet", "flex-row items-center justify-between gap-3 border-t").children(
		HStack(h, { gap: "1.5" }).children(
			StepButton(h, "Previous trace", "ArrowUpIcon", position !== null && position.index > 0, -1),
			StepButton(
				h,
				"Next trace",
				"ArrowDownIcon",
				position !== null && position.index < Num.decrement(position.count),
				1,
			),
			position !== null &&
				Typography(h, { size: "2xs", tone: "muted", numeric: true, className: "ml-1" }).children(
					String(Num.increment(position.index)),
					" of ",
					String(position.count),
				),
		),
		LinkButton(
			h,
			{ size: "sm", href: traceHrefFrom(search, peek, peekTimeOf(search, rows), search.peekSpan) },
			[
				"Open trace",
				Kbd(h, "ml-1 hidden bg-primary-foreground/15 text-current sm:inline-flex").children("↵"),
			],
		),
	)
}

const PeekSheet = (h: H, model: TracesListModel, props: TracesListProps, rows: ReadonlyArray<TraceRow>) => {
	const { search } = props
	const peek = search.peek
	const t = peekTimeOf(search, rows)
	return Dialog(h, {
		key: `${PEEK_DIALOG_ID}-sheet`,
		props: {
			id: PEEK_DIALOG_ID,
			kind: "sheet",
			open: peek !== undefined,
			hasTrigger: false,
			isPopupFocused: true,
		},
		onEmit: {
			RequestedClose: () => TracesListMessage.RequestedClosePeek(),
			RequestedOpen: () => undefined,
		},
		view: (dialog) =>
			DialogPortal(h, dialog, { className: "p-0", size: "full", side: "right" })?.children(
				peek === undefined
					? null
					: [
							// A new trace or time starts the trace over; a new span re-selects in place.
							TraceViewComponent(h, {
								key: `peek-${peek}-${t ?? ""}`,
								props: {
									traceId: peek,
									t,
									spanId: search.peekSpan,
									view: model.peekView.traceId === peek ? model.peekView.view : "timeline",
									isPeek: true,
									dialogId: PEEK_DIALOG_ID,
									listQuery: timeQueryOf(search),
									orgId: props.context.orgId,
									pinnedNamespace: props.context.pinnedNamespace,
									timeZone: props.context.timeZone,
									isMobile: false,
								},
								onEmit: (event) =>
									TraceViewEvents.match(event, {
										SelectedSpan: ({ spanId }) =>
											TracesListMessage.PeekSelectedSpan({ spanId }),
										ChangedView: ({ view }) =>
											TracesListMessage.PeekChangedView({ view }),
									}),
							}),
							PeekFooter(h, search, rows),
						],
			) ?? View.text(""),
	})
}

// --- the advanced filter -------------------------------------------------------------------------

const keysOf = (result: Queries["attributeKeys"]) => [
	...lookupField(AsyncResult.isSuccess(result) ? result.value : undefined, "keys"),
]

const AdvancedDialog = (h: H, model: TracesListModel, queries: Queries) => {
	const facets = AsyncResult.isSuccess(queries.facets) ? queries.facets.value : undefined
	const window = AsyncResult.isSuccess(queries.window) ? queries.window.value.window : null
	return AdvancedFilterDialog(h, {
		id: ADVANCED_ID,
		open: model.isAdvancedOpen,
		onClose: TracesListMessage.RequestedCloseAdvanced(),
		description: [
			"Write SQL-like queries to filter traces. Use ",
			Kbd(h).children("Ctrl+Space"),
			" for autocomplete. Press ",
			Kbd(h).children("Cmd+Enter"),
			" to apply.",
		],
		onSubmit: TracesListMessage.SubmittedAdvanced(),
		onClear: TracesListMessage.ClickedClearAdvanced(),
		editor: WhereFieldNoDeps(h, {
			key: ADVANCED_TEXTAREA_ID,
			props: {
				id: ADVANCED_TEXTAREA_ID,
				value: model.advancedDraft,
				ariaLabel: "Advanced traces where clause",
				placeholder: 'service.name = "checkout" AND attr.http.route != "/health"',
				rows: 8,
				className: "w-full",
				textareaClassName: ADVANCED_TEXTAREA_CLASS,
				dataSource: "traces",
				scope: "trace_search",
				values: {
					services: names(facets?.services),
					spanNames: names(facets?.spanNames),
					environments: names(facets?.deploymentEnvs),
					httpMethods: names(facets?.httpMethods),
					httpStatusCodes: names(facets?.httpStatusCodes),
					attributeKeys: keysOf(queries.attributeKeys),
					attributeValues: [],
					resourceAttributeKeys: keysOf(queries.resourceKeys),
					resourceAttributeValues: [],
				},
				lookups: {
					attr: window === null ? null : { _tag: "Span", ...window },
					resource: window === null ? null : { _tag: "Resource", ...window },
				},
				isPortaled: true,
			},
			onEmit: (event) =>
				WhereFieldEvents.match(event, {
					RequestedExpression: ({ expression }) =>
						TracesListMessage.ChangedAdvancedDraft({ value: expression }),
					PressedEnterWithoutList: () => TracesListMessage.SubmittedAdvanced(),
				}),
		}),
		warnings: parseWhereClause(model.advancedDraft).warnings,
	})
}

// --- the page ------------------------------------------------------------------------------------

/** The page for a Model, its props and its reads: the component's view. */
export const TracesListView = (h: H, model: TracesListModel, props: TracesListProps, queries: Queries) => {
	const { search } = props
	const whereClause = Str.trim(search.whereClause ?? "")
	const pinnedNamespace = props.context.pinnedNamespace
	return DashboardPage(
		h,
		{
			title: "Traces",
			description: "Requests across your services, one row per trace.",
			width: "full",
			filters: Rail(h, model, props, queries),
			actions: HeaderActions(h, model, props, queries),
			// The sticky area pads the page edge, so the toolbar adds no gap under itself.
			sticky: ListToolbar(h, { className: "pb-0", leading: SpanSearchInput(h, search) }),
			rails: railSheetsOf(props, TracesListMessage.ClosedRailSheet()),
		},
		[
			whereClause !== "" &&
				AppliedWhereClause(h, { whereClause, onClear: TracesListMessage.ClickedClearWhereClause() }),
			ChipBar(h, search, pinnedNamespace),
			TableArea(h, model, props, queries),
			// A phone opens the trace page, so `?peek=` shows no sheet.
			props.media.isMobile ? null : PeekSheet(h, model, props, rowsOf(queries.list)),
			AdvancedDialog(h, model, queries),
		],
	)
}

export const initialTracesListModel = (search: Search): TracesListModel => ({
	refreshVersion: 0,
	isReloading: false,
	sections: initFilterSections(),
	durationDraft: durationDraftOf(search),
	durationFor: durationKey(search),
	durationVersion: 0,
	spanCountDraft: spanCountDraftOf(search),
	spanCountFor: spanCountKey(search),
	spanCountVersion: 0,
	initialWindow: [],
	focusedIndex: null,
	isAdvancedOpen: false,
	advancedDraft: "",
	peekView: { traceId: "", view: "timeline" },
})

const navigate = (search: Search, isReplace = false) => Navigate.make({ url: tracesHref(search), isReplace })

/** A filter edited outside the advanced filter. */
const edited = (search: Search, isReplace = false) => navigate(withoutStaleClause(search), isReplace)

/** Picking values in the rail replaces a `contains` match on that facet: the names match exactly. */
const facetEdit = (search: Search, facet: Facet, edit: (lists: FacetLists) => FacetLists): Search => {
	const lists = { include: facet, exclude: excludedOf(facet) }
	const mode = matchModeOf(facet)
	return mode !== undefined && search[mode] === "contains"
		? editFacet({ ...search, [facet]: undefined, [mode]: undefined }, lists, edit)
		: editFacet(search, lists, edit)
}

/** The table neared the end: the next page, unless one is reading or failed (it waits for its retry). */
const canLoadMore = (list: ListResult): boolean =>
	AsyncResult.isSuccess(list) &&
	!list.waiting &&
	list.value.more._tag === "Available" &&
	hasNextPageOf(list)

export const TracesListPageNoDeps = TracesListDef.make({
	init: ($) =>
		$.set(initialTracesListModel($.props.search)).run(
			ReadRememberedFilterSections.make({}).pipe(
				Command.map((remembered) =>
					TracesListMessage.CompletedReadRememberedSections({ remembered }),
				),
			),
		),
	update: {
		CompletedReadRememberedSections: ($, { remembered }) =>
			$.evolve({ sections: (sections) => withRemembered(sections, remembered) }),
		ChangedSection: ($, { message }) => {
			const next = updateFilterSections($.model.sections, message)
			return $.evolve({ sections: next.model }).run(...next.commands)
		},
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshTraces.make({}))
				.run(CompleteReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) =>
			$.run(
				navigate({
					...$.props.search,
					startTime: undefined,
					endTime: undefined,
					timePreset: DEFAULT_PRESET,
				}),
			),
		PickedTimeRange: ($, { patch }) => $.run(navigate({ ...$.props.search, ...patch })),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
		ClickedClearNamespacePin: ($) => $.run(PinNamespace.make({ maybeNamespace: Option.none() })),
		ToggledHasError: ($) =>
			$.run(
				edited({
					...$.props.search,
					hasError: $.props.search.hasError === true ? undefined : true,
				}),
			),
		ToggledRootOnly: ($) => $.run(edited(withRootOnlyToggled($.props.search))),
		ToggledHideNoise: ($) =>
			$.run(
				navigate({
					...$.props.search,
					hideNoise: ($.props.search.hideNoise ?? true) ? false : undefined,
				}),
			),
		ToggledFacetOption: ($, { facet, name }) =>
			$.run(edited(facetEdit($.props.search, facet, (lists) => toggledValue(lists, name)))),
		ClickedOnlyFacetOption: ($, { facet, name }) =>
			$.run(edited(facetEdit($.props.search, facet, () => onlyValue(name)))),
		ClickedExcludeFacetOption: ($, { facet, name }) =>
			$.run(
				edited(
					editFacet($.props.search, { include: facet, exclude: excludedOf(facet) }, (lists) =>
						excludedValue(lists, name),
					),
				),
			),
		// Keeps what is not a filter: the time range and the sort.
		ClickedClearSidebarFilters: ($) => {
			const { startTime, endTime, timePreset, sortBy, sortDir } = $.props.search
			return $.run(navigate({ startTime, endTime, timePreset, sortBy, sortDir }))
		},
		ChangedDurationDraft: ($, { min, max }) => {
			const durationVersion = Num.increment($.model.durationVersion)
			return $.evolve({
				durationDraft: { min, max },
				durationFor: durationKey($.props.search),
				durationVersion,
			}).run(WaitDurationDebounce.make({ version: durationVersion }))
		},
		CompletedDurationDebounce: ($, { version }) => {
			if (version !== $.model.durationVersion || $.model.durationFor !== durationKey($.props.search))
				return $.model
			const next = withDuration(
				$.props.search,
				parseRange($.model.durationDraft.min, "ms"),
				parseRange($.model.durationDraft.max, "ms"),
			)
			return $.evolve({ durationFor: durationKey(next) }).run(edited(next, true))
		},
		CommittedDurationDraft: ($) => {
			const shown = durationDraftShown($.model, $.props.search)
			const next = withDuration(
				$.props.search,
				parseRange(shown.min, "ms"),
				parseRange(shown.max, "ms"),
			)
			return $.evolve({
				durationDraft: shown,
				durationFor: durationKey(next),
				durationVersion: Num.increment($.model.durationVersion),
			}).run(edited(next, true))
		},
		AppliedDurationRange: ($, { min, max }) => {
			const next = withDuration($.props.search, min, max)
			return $.evolve({
				durationDraft: durationDraftOf(next),
				durationFor: durationKey(next),
				durationVersion: Num.increment($.model.durationVersion),
			}).run(edited(next, true))
		},
		ChangedSpanCountDraft: ($, { min, max }) => {
			const spanCountVersion = Num.increment($.model.spanCountVersion)
			return $.evolve({
				spanCountDraft: { min, max },
				spanCountFor: spanCountKey($.props.search),
				spanCountVersion,
			}).run(WaitSpanCountDebounce.make({ version: spanCountVersion }))
		},
		CompletedSpanCountDebounce: ($, { version }) => {
			if (version !== $.model.spanCountVersion || $.model.spanCountFor !== spanCountKey($.props.search))
				return $.model
			const next = withSpanCount(
				$.props.search,
				parseRange($.model.spanCountDraft.min, "count"),
				parseRange($.model.spanCountDraft.max, "count"),
			)
			return $.evolve({ spanCountFor: spanCountKey(next) }).run(edited(next, true))
		},
		CommittedSpanCountDraft: ($) => {
			const shown = spanCountDraftShown($.model, $.props.search)
			const next = withSpanCount(
				$.props.search,
				parseRange(shown.min, "count"),
				parseRange(shown.max, "count"),
			)
			return $.evolve({
				spanCountDraft: shown,
				spanCountFor: spanCountKey(next),
				spanCountVersion: Num.increment($.model.spanCountVersion),
			}).run(edited(next, true))
		},
		AppliedSpanCountRange: ($, { min, max }) => {
			const next = withSpanCount($.props.search, min, max)
			return $.evolve({
				spanCountDraft: spanCountDraftOf(next),
				spanCountFor: spanCountKey(next),
				spanCountVersion: Num.increment($.model.spanCountVersion),
			}).run(edited(next, true))
		},
		ToggledMissingRoot: ($) =>
			$.run(
				navigate(
					$.props.search.root === "missing"
						? withoutMissingRoot($.props.search)
						: withMissingRoot($.props.search),
				),
			),
		ClickedNarrowToDay: ($) =>
			$.run(
				navigate({ ...$.props.search, startTime: undefined, endTime: undefined, timePreset: "24h" }),
			),
		CommittedSpanSearch: ($, { text }) => {
			const next = withSpanSearch($.props.search, text)
			return next === $.props.search ? $.model : $.run(edited(next, true))
		},
		PastedTraceId: ($, { traceId }) =>
			$.run(
				Navigate.make({
					url: traceHrefFrom($.props.search, traceId, undefined, undefined),
					isReplace: false,
				}),
			),
		RemovedFilterChip: ($, { id }) =>
			$.run(
				edited(
					removeTraceFilterChips(
						$.props.search,
						Arr.filter(traceFilterChips($.props.search), (chip) => chip.id === id),
					),
				),
			),
		ClickedClearAllChips: ($) =>
			$.run(edited(removeTraceFilterChips($.props.search, traceFilterChips($.props.search)))),
		ClickedClearWhereClause: ($) => $.run(navigate(clearedWhereClause($.props.search))),
		// Same column toggles direction; a new column starts at desc.
		ClickedSort: ($, { key }) => {
			// The header offers no duration sort over an index search: the engine would refuse it.
			if (key === "durationMs" && !canSortByDuration($.props.search)) return $.model
			const sortBy = $.props.search.sortBy ?? "timestamp"
			const sortDir = $.props.search.sortDir ?? "desc"
			return $.run(
				navigate({
					...$.props.search,
					sortBy: key,
					sortDir: key === sortBy && sortDir === "desc" ? "asc" : "desc",
				}),
			)
		},
		ClickedShowNoise: ($) => $.run(navigate({ ...$.props.search, hideNoise: false })),
		ClickedClearExclusions: ($) =>
			$.run(
				edited(
					removeTraceFilterChips(
						$.props.search,
						Arr.filter(traceFilterChips($.props.search), (chip) => chip.negated),
					),
				),
			),
		ClickedClearFilters: ($) =>
			$.run(
				navigate({
					...removeTraceFilterChips($.props.search, traceFilterChips($.props.search)),
					whereClause: undefined,
					hasError: undefined,
					minDurationMs: undefined,
					maxDurationMs: undefined,
					minSpanCount: undefined,
					maxSpanCount: undefined,
					root: undefined,
				}),
			),
		ClickedWidenRange: ($) =>
			$.run(
				navigate({
					...$.props.search,
					startTime: undefined,
					endTime: undefined,
					timePreset: WIDEN_TIME_PRESET,
				}),
			),
		NearedListEnd: ($) => (canLoadMore($.queries.list) ? $.loadMore("list") : $.model),
		ClickedRetryNextPage: ($) => $.loadMore("list"),
		ClickedPeekRow: ($, { index }) => {
			const row = rowsOf($.queries.list)[index]
			return row === undefined
				? $.model
				: $.evolve({ focusedIndex: index }).run(navigate(peekSearchFor($.props.search, row)))
		},
		// Below `md`: the row's trace page, keeping the list's search.
		PressedOpenRow: ($, { index }) => {
			const row = rowsOf($.queries.list)[index]
			return row === undefined
				? $.model
				: $.run(
						Navigate.make({
							url: traceHrefFrom(
								$.props.search,
								row.traceId,
								row.startTime,
								row.isRootSpan ? undefined : row.spanId,
							),
							isReplace: false,
						}),
					)
		},
		// ↑/↓ walk the loaded list from the peeked row, replacing history as closing does.
		ClickedPeekStep: ($, { step }) => {
			const rows = rowsOf($.queries.list)
			const position = peekPositionOf($.props.search, rows)
			const next = position === null ? undefined : rows[Num.sum(position.index, step)]
			return next === undefined ? $.model : $.run(navigate(peekSearchFor($.props.search, next), true))
		},
		// Escape, the backdrop or the close button: the peek params leave the URL, replacing history.
		RequestedClosePeek: ($) =>
			$.props.search.peek === undefined ? $.model : $.run(navigate(withoutPeek($.props.search), true)),
		PeekSelectedSpan: ($, { spanId }) =>
			$.run(navigate({ ...$.props.search, peekSpan: spanId ?? undefined }, true)),
		PeekChangedView: ($, { view }) =>
			$.evolve({ peekView: { traceId: $.props.search.peek ?? "", view } }),
		PressedListKey: ($, { key }) => {
			const isMobile = $.props.media.isMobile
			const step = listStepOf(key)
			const rows = rowsOf($.queries.list)
			if ($.props.search.peek !== undefined && !isMobile) {
				if (step !== null) {
					const position = peekPositionOf($.props.search, rows)
					const next = position === null ? undefined : rows[Num.sum(position.index, step)]
					return next === undefined
						? $.model
						: $.run(navigate(peekSearchFor($.props.search, next), true))
				}
				return key === "Enter"
					? $.props.search.peek === undefined
						? $.model
						: $.run(
								Navigate.make({
									url: traceHrefFrom(
										$.props.search,
										$.props.search.peek,
										peekTimeOf($.props.search, rows),
										$.props.search.peekSpan,
									),
									isReplace: false,
								}),
							)
					: $.model
			}
			if (step !== null && rows.length > 0)
				return $.evolve({ focusedIndex: steppedFocus($.model.focusedIndex, step, rows.length) })
			if (key === "Enter" && $.model.focusedIndex !== null) {
				const row = rows[$.model.focusedIndex]
				if (row === undefined) return $.model
				return isMobile
					? $.run(
							Navigate.make({
								url: traceHrefFrom(
									$.props.search,
									row.traceId,
									row.startTime,
									row.isRootSpan ? undefined : row.spanId,
								),
								isReplace: false,
							}),
						)
					: $.run(navigate(peekSearchFor($.props.search, row)))
			}
			if (key === "Escape") return $.evolve({ focusedIndex: null })
			if ((key === "f" || key === "F") && !$.model.isAdvancedOpen)
				return $.evolve({ isAdvancedOpen: true, advancedDraft: $.props.search.whereClause ?? "" })
			return $.model
		},
		OpenedView: ($, { url }) => $.run(Navigate.make({ url, isReplace: false })),
		// The app's toast has no default or loading tone: those read as information.
		RequestedViewsToast: ($, { type, title, description }) =>
			$.run(
				ShowToast.make({
					type: type === "default" || type === "loading" ? "info" : type,
					title,
					description,
				}),
			),
		ClickedAdvancedFilter: ($) =>
			$.model.isAdvancedOpen
				? $.model
				: $.evolve({ isAdvancedOpen: true, advancedDraft: $.props.search.whereClause ?? "" }),
		RequestedCloseAdvanced: ($) => $.evolve({ isAdvancedOpen: false }),
		ChangedAdvancedDraft: ($, { value }) => $.evolve({ advancedDraft: value }),
		SubmittedAdvanced: ($) =>
			$.evolve({ isAdvancedOpen: false }).run(
				navigate(withClause($.props.search, $.model.advancedDraft)),
			),
		ClickedClearAdvanced: ($) =>
			$.evolve({ isAdvancedOpen: false, advancedDraft: "" }).run(
				navigate(withClause($.props.search, "")),
			),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => {
		const isPeeking = $.props.search.peek !== undefined
		return [
			// The list's keys (↑/↓/J/K, Enter, Escape, F); the peek's sheet keeps its own Escape.
			Subscription.make(
				"traces-list-keys",
				$.model.isAdvancedOpen ? "off" : isPeeking ? "peek" : "list",
				(mode) =>
					mode === "off"
						? Stream.empty
						: listKeys({
								extraKeys: ["f", "F"],
								isBlocked: (key) =>
									mode === "peek"
										? key === "Escape" ||
											hasOtherOpenDialog(PEEK_DIALOG_ID, openDialogPopupIds())
										: isDialogOpen(),
								toMessage: (key) => TracesListMessage.PressedListKey({ key }),
							}),
			),
			reportRails(FILTER_RAIL),
		]
	},
	view: (h, model) => TracesListView(h, model, h.props, h.queries),
})

/** The page drawn at a given Model (a dialog open): tests and lab stills. */
export const tracesListProbe = (model: TracesListModel) =>
	TracesListDef.make({
		init: () => model,
		update: ($) => $.model,
		view: (h, current) => TracesListView(h, current, h.props, h.queries),
	})

/** The page's own reads and its children's, each replaceable by a fixture. */
export const tracesListDataLayers = [
	ResolveTracesWindow.layer,
	ReadTracesFacets.layer,
	ReadTraceRootCounts.layer,
	ListTraces.layer,
	ReadSignalPresence.layer,
	ReadSpanAttributeKeys.layer,
	ReadResourceAttributeKeys.layer,
	RefreshTraces.layer,
	ReadWhereKeyValues.layer,
	ResolveCorrelationWindow.layer,
	ReadCorrelationSeries.layer,
	SpanQueriesLayer,
	logQueriesLayer,
	...traceDataLayers,
	...savedViewsLayers,
] as const

export const TracesListPage = TracesListPageNoDeps.pipe(
	Component.provide([...tracesListDataLayers, ...setupPromptLayers, ...appRequestsLayer]),
)
