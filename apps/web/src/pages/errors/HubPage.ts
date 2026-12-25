/** `/errors`: the issues list. One instance per org; search changes arrive as props. */
import {
	type ErrorIssueId,
	IssueKind,
	IssueSeverity,
	WORKFLOW_STATE_ORDER,
	type WorkflowState,
} from "@maple/domain/http"
import type { V2ErrorIssue } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { countLabel, pluralize } from "@maple/ui/lib/format"
import { Command, Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { presenceOf, type SignalPresences } from "@maple/views/data/signal-presence"
import { ActiveFilterChips } from "@maple/views/kit/filters/ActiveFilterChips"
import {
	FilterSectionsModel,
	initFilterSections,
	ReadRememberedFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { RefreshButton } from "@maple/views/kit/RefreshButton"
import { Number as Num, Array as Arr, Option, Record as Rec, Schema, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import { agentPromptFromIssue } from "../../kit/agent-debug-prompt"
import type { ErrorSignal } from "./model/kit/error-signal"
import { SEVERITY_ORDER } from "../../kit/issue-severity"
import { listStepOf, steppedFocus } from "../../kit/list-keys"
import { AppRoute, hrefOf } from "../../route"
import { ErrorsSearch } from "../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../app-requests"
import { reportRails } from "../../chrome"
import { FILTER_RAIL } from "../../outbox"
import { nativePageProps } from "../../context"
import { DashboardPage, railSheetsOf } from "../../kit/DashboardPage"
import {
	ErrorsWindow,
	GetErrorsSpark,
	GetErrorsSummary,
	GetErrorsVolume,
	ListBusiestErrorIssues,
	ListErrorEnvironments,
	ListErrorInvestigations,
	ListErrorIssuesPage,
	ListErrorServiceCounts,
	ResolveErrorsWindow,
} from "../../queries/errors"
import type { FingerprintArgs, SparkArgs } from "../../queries/errors"
import { type DestinationName, ReadAlertDestinations } from "../../queries/error-issue"
import { ReadSessionGrants } from "../../queries/session-grants"
import { ReadSignalPresence } from "../../queries/users"
import { sparkFingerprintHashes } from "./model/kit/error-signal"
import {
	bucketSecondsOf,
	type BusiestIssues,
	busiestArgsOf,
	ERRORS_WINDOW,
	errorFilterChips,
	hasErrorFilters,
	INVESTIGATIONS_LIMIT,
	isSectioned,
	issuesOf,
	type IssuePage,
	listKeyOf,
	listQueryOf,
	type Search,
	signalsOf,
	sortOf,
	sparkWindowOf,
	warehouseFiltersOf,
} from "./hub-data"
import {
	CompleteErrorsReloadSpin,
	CopyRowText,
	DebounceErrorsSearch,
	EvaluateHubEscalation,
	HubMessage,
	OpenInNewTab,
	PickerKind,
	RefreshErrorIssues,
	RetryErrorsPage,
	RunHubWrite,
} from "./hub-messages"
import { destinationNamesOf } from "../error-issue/issue-writes"
import { listKeys, MountFilterRail } from "./hub-mounts"
import {
	DEFAULT_HUB_SORT,
	DEFAULT_HUB_VIEW,
	DEFAULT_SEVERITY_FILTER,
	HUB_SORTS,
	HUB_VIEWS,
	hubViewOf,
	SEVERITY_FILTERS,
} from "./hub-params"
import { issueHref, rowActionsOf, rowTargetsOf } from "./hub-rows"
import {
	FilterRail,
	HubEmpty,
	HubSummary,
	ListBody,
	type ListState,
	type PagingState,
	railFailureOf,
	type RailState,
	type SummaryState,
	Toolbar,
} from "./hub-view"
import { type HubWrite, outcomeToast, type WriteOutcome } from "./hub-writes"

export const ErrorsHubProps = nativePageProps({ search: ErrorsSearch })
type ErrorsHubProps = typeof ErrorsHubProps.Type

const searchHref = (search: Search) => hrefOf(AppRoute.Errors({ search }))
/** The search the toolbar search would send for its draft (trimmed, empty leaves the URL). */
const draftQuery = (draft: string): string | undefined => Str.trim(draft) || undefined

export const HubModel = Schema.Struct({
	/** The URL's search as last read: a new one starts the list over. */
	routeHref: Schema.String,
	/** The search box's input and its debounce generation. */
	searchDraft: Schema.String,
	searchGeneration: Schema.Number,
	/** The filter rail has mounted: until then its counts and environments are not requested. */
	isFilterRailMounted: Schema.Boolean,
	/** Later pages asked for by "Load more", by cursor; page one has none. */
	cursors: Schema.Array(Schema.String),
	selectedIds: Schema.Array(Schema.String),
	/** The last row toggled without shift: a shift-toggle extends from here. */
	selectionAnchor: Schema.NullOr(Schema.String),
	focusedId: Schema.NullOr(Schema.String),
	/** Rows with a write in flight; a write on them sends no expected state. */
	writingIds: Schema.Array(Schema.String),
	/** The one quick-pick open across the list. */
	picker: Schema.NullOr(Schema.Struct({ issueId: Schema.String, kind: PickerKind })),
	/** A severity change that notifies someone, waiting on the confirmation. */
	pendingSeverity: Schema.NullOr(
		Schema.Struct({
			severity: IssueSeverity,
			ids: Schema.Array(Schema.String),
			isBulk: Schema.Boolean,
			destinationIds: Schema.Array(Schema.String),
		}),
	),
	filterSections: FilterSectionsModel,
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
})
export type HubModel = typeof HubModel.Type

const resultOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): Option.Option<A> =>
	AsyncResult.isSuccess(result) ? Option.some(result.value) : Option.none()

const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | undefined =>
	AsyncResult.matchWithError(result, {
		onInitial: () => undefined,
		onError: (failure) => failure,
		onDefect: (defect) => toLoadFailure(defect),
		onSuccess: () => undefined,
	})

const windowOf = (result: AsyncResult.AsyncResult<ErrorsWindow, unknown>): ErrorsWindow | null =>
	AsyncResult.isSuccess(result) ? result.value : null

type BusiestRead = AsyncResult.AsyncResult<BusiestIssues, LoadFailure>

/** The impact sort's busiest issues for this list; rows kept from another list are not its own. */
const busiestOf = (search: Search, busiest: BusiestRead): BusiestIssues | null =>
	sortOf(search) === "volume" &&
	AsyncResult.isSuccess(busiest) &&
	busiest.value.listKey === listKeyOf(search)
		? busiest.value
		: null

/** Still ranking. A failed ranking is not waited for: the list falls back to last activity. */
const isRanking = (search: Search, busiest: BusiestRead): boolean =>
	sortOf(search) === "volume" &&
	busiestOf(search, busiest) === null &&
	(!AsyncResult.isFailure(busiest) || busiest.waiting)

export const HubDef = Html.component({
	name: "ErrorsHubPage",
	props: ErrorsHubProps,
	model: HubModel,
	message: HubMessage,
	queries: {
		window: {
			query: ResolveErrorsWindow,
			args: ({ props, model }) => ({
				preset: ERRORS_WINDOW,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		presence: { query: ReadSignalPresence, args: ({ props }) => ({ orgId: props.context.orgId }) },
		summary: {
			query: GetErrorsSummary,
			args: ({ props, queries }) => {
				const resolved = windowOf(queries.window)
				return resolved === null
					? undefined
					: warehouseFiltersOf(props.context.orgId, props.search, resolved.window)
			},
		},
		serviceCounts: {
			query: ListErrorServiceCounts,
			args: ({ props, model }) =>
				model.isFilterRailMounted ? { orgId: props.context.orgId } : undefined,
		},
		environments: {
			query: ListErrorEnvironments,
			args: ({ props, model, queries }) => {
				const resolved = windowOf(queries.window)
				return !model.isFilterRailMounted || resolved === null
					? undefined
					: {
							orgId: props.context.orgId,
							startTime: resolved.window.startTime,
							endTime: resolved.window.endTime,
						}
			},
		},
		investigations: {
			query: ListErrorInvestigations,
			args: ({ props }) => ({ orgId: props.context.orgId, limit: INVESTIGATIONS_LIMIT }),
		},
		/** The impact sort's head, over the pages below; every other sort asks nothing. */
		busiest: {
			query: ListBusiestErrorIssues,
			args: ({ props, queries }) => {
				const resolved = windowOf(queries.window)
				return resolved === null || sortOf(props.search) !== "volume"
					? undefined
					: busiestArgsOf(props.context.orgId, props.search, resolved.window)
			},
		},
		/** The names the severity confirmation lists. */
		destinations: {
			query: ReadAlertDestinations,
			args: ({ props, model }) =>
				model.pendingSeverity === null ? undefined : { orgId: props.context.orgId },
		},
		/** Page one, then each "Load more" cursor; a new list query starts at page one again. */
		pages: {
			queryMany: ListErrorIssuesPage,
			args: ({ props, model }) => {
				const { orgId } = props.context
				const query = listQueryOf(props.search)
				return [
					{ orgId, query },
					...Arr.map(model.cursors, (cursor) => ({ orgId, query: { ...query, cursor } })),
				]
			},
		},
		volume: {
			query: GetErrorsVolume,
			args: ({ props, queries }) => fingerprintArgs(props, queries),
		},
		spark: {
			query: GetErrorsSpark,
			args: ({ props, queries }): SparkArgs | undefined => {
				const args = fingerprintArgs(props, queries)
				const resolved = windowOf(queries.window)
				return args === undefined || resolved === null
					? undefined
					: { ...args, bucketSeconds: bucketSecondsOf(resolved.window) }
			},
		},
	},
})

type Queries = Parameters<Parameters<typeof HubDef.view>[0]>[0]["queries"]

/** The page reads the query args read, typed apart from the component so the args do not loop. */
type PagesRead = ReadonlyArray<Readonly<{ result: AsyncResult.AsyncResult<IssuePage, LoadFailure> }>>
type ArgsReads = Readonly<{
	pages: PagesRead
	busiest: BusiestRead
	window: AsyncResult.AsyncResult<ErrorsWindow, unknown>
}>

/** The loaded pages, in order, while each has answered. */
const loadedPages = (queries: Readonly<{ pages: PagesRead }>): ReadonlyArray<IssuePage> =>
	Arr.flatMap(queries.pages, (entry) => (AsyncResult.isSuccess(entry.result) ? [entry.result.value] : []))

/** Every issue read so far: the busiest first where the sort asks for them, then the pages. */
const issuePagesOf = (
	search: Search,
	queries: Readonly<{ pages: PagesRead; busiest: BusiestRead }>,
): ReadonlyArray<ReadonlyArray<V2ErrorIssue>> => {
	const busiest = busiestOf(search, queries.busiest)
	return [
		...(busiest === null ? [] : [busiest.issues]),
		...Arr.map(loadedPages(queries), (page) => page.data),
	]
}

/** Volume and trend for the rows on screen, by fingerprint; nothing to ask while there are none. */
function fingerprintArgs(props: ErrorsHubProps, queries: ArgsReads): FingerprintArgs | undefined {
	const resolved = windowOf(queries.window)
	// One read for the whole list, not one for page one and another once the busiest arrive.
	if (resolved === null || isRanking(props.search, queries.busiest)) return undefined
	const fingerprintHashes = sparkFingerprintHashes(
		issuesOf(issuePagesOf(props.search, queries), props.search),
	)
	return fingerprintHashes.length === 0
		? undefined
		: {
				...warehouseFiltersOf(props.context.orgId, props.search, resolved.window),
				fingerprintHashes,
			}
}

/** The viewer's grants: every permission without a session, else the session's once it answers. */
const grantsOf = (requiresSession: boolean, grants: Queries["grants"]): ReadonlyArray<Policy.Permission> =>
	!requiresSession ? Policy.allPermissions : AsyncResult.isSuccess(grants) ? (grants.value ?? []) : []

const canTriageOf = (props: ErrorsHubProps, queries: Pick<Queries, "grants">) =>
	Policy.can(grantsOf(props.context.requiresSession, queries.grants), "error_issues:triage")

type SignalInputs = Readonly<{
	pages: ReadonlyArray<ReadonlyArray<V2ErrorIssue>>
	ranking: BusiestIssues["ranking"]
	sinceMs: number | null
	volume: Parameters<typeof signalsOf>[1]["volume"]
	spark: Parameters<typeof signalsOf>[1]["spark"]
	investigations: Parameters<typeof signalsOf>[1]["investigations"]
	search: Search
}>

const NO_ROWS: ReadonlyArray<never> = []

/** Where the impact list's "new" part starts, the window's start; `null` for a list in one part. */
const sectionsSinceOf = (search: Search, window: Queries["window"]): number | null => {
	const resolved = windowOf(window)
	return resolved === null || !isSectioned(search) ? null : sparkWindowOf(resolved.window).startMs
}

const sameInputs = (a: SignalInputs, b: SignalInputs) =>
	a.search === b.search &&
	a.ranking === b.ranking &&
	a.sinceMs === b.sinceMs &&
	a.volume === b.volume &&
	a.spark === b.spark &&
	a.investigations === b.investigations &&
	a.pages.length === b.pages.length &&
	Arr.every(a.pages, (page, index) => page === b.pages[index])

// The view, the keys and the menus each ask for the signals; a render over the same answers reuses them.
let lastSignals: Readonly<{ inputs: SignalInputs; signals: ReadonlyArray<ErrorSignal> }> | null = null

/** Issues joined with volume, trend and investigations, sorted. */
const signalsFrom = (props: ErrorsHubProps, queries: Queries): ReadonlyArray<ErrorSignal> => {
	const inputs: SignalInputs = {
		pages: issuePagesOf(props.search, queries),
		ranking: busiestOf(props.search, queries.busiest)?.ranking ?? NO_ROWS,
		sinceMs: sectionsSinceOf(props.search, queries.window),
		volume: Option.getOrElse(resultOf(queries.volume), () => NO_ROWS),
		spark: Option.getOrElse(resultOf(queries.spark), () => NO_ROWS),
		investigations: Option.getOrElse(resultOf(queries.investigations), () => NO_ROWS),
		search: props.search,
	}
	if (lastSignals !== null && sameInputs(lastSignals.inputs, inputs)) return lastSignals.signals
	const signals = signalsOf(issuesOf(inputs.pages, inputs.search), inputs, inputs.search, inputs)
	lastSignals = { inputs, signals }
	return signals
}

type ListStatus =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Ready" }>

const LIST_FAILURE = toLoadFailure("The errors list couldn't be loaded.")

const listStatusOf = (search: Search, queries: Pick<Queries, "busiest" | "pages">): ListStatus => {
	const first = queries.pages[0]
	if (first === undefined) return { _tag: "Loading" }
	if (AsyncResult.isFailure(first.result))
		return { _tag: "Failed", failure: failureOf(first.result) ?? LIST_FAILURE }
	return AsyncResult.isSuccess(first.result) && !isRanking(search, queries.busiest)
		? { _tag: "Ready" }
		: { _tag: "Loading" }
}

/** Where the list stands relative to the pages it has not shown yet. */
const pagingOf = (queries: Pick<Queries, "pages">): PagingState => {
	const entries = queries.pages
	const last = entries[Num.decrement(entries.length)]
	if (last === undefined) return { _tag: "End" }
	const isLater = entries.length > 1
	if (isLater && AsyncResult.isFailure(last.result)) return { _tag: "Failed" }
	if (isLater && !AsyncResult.isSuccess(last.result)) return { _tag: "Loading" }
	return AsyncResult.isSuccess(last.result) &&
		last.result.value.hasMore &&
		last.result.value.nextCursor !== null
		? { _tag: "More", cursor: last.result.value.nextCursor }
		: { _tag: "End" }
}

/** No count until there is one to state; a paged list says "50+" rather than a total. */
const countReadout = (status: ListStatus, paging: PagingState, shown: number): ReadonlyArray<string> | null =>
	status._tag !== "Ready"
		? null
		: paging._tag !== "End"
			? [`${shown}+ issues`]
			: [String(shown), " ", pluralize(shown, "issue")]

const summaryStateOf = (summary: Queries["summary"]): SummaryState =>
	AsyncResult.isSuccess(summary)
		? summary.value === null
			? { _tag: "Hidden" }
			: { _tag: "Loaded", summary: summary.value, isRefreshing: summary.waiting }
		: AsyncResult.isFailure(summary)
			? { _tag: "Hidden" }
			: { _tag: "Loading" }

/** The service counts are what the sidebar is mostly made of: it waits for them. */
const railStateOf = (queries: Queries, listFailure: LoadFailure | undefined): RailState => {
	const counts = queries.serviceCounts
	if (!AsyncResult.isSuccess(counts) && !AsyncResult.isFailure(counts)) return { _tag: "Loading" }
	const failure = railFailureOf(failureOf(counts), listFailure)
	if (failure !== undefined) return { _tag: "Failed", failure, listFailure }
	return {
		_tag: "Ready",
		counts: AsyncResult.isSuccess(counts) ? counts.value : null,
		environments: Option.getOrElse(resultOf(queries.environments), () => []),
	}
}

/** Presence as the empty state reads it: loading until the read settles, unknown if it failed. */
const presenceState = (presence: Queries["presence"]) =>
	presenceOf(
		AsyncResult.matchWithError(presence, {
			onInitial: (): AsyncData.AsyncData<SignalPresences, LoadFailure> => AsyncData.Loading(),
			onError: (error) => AsyncData.Failure({ error }),
			onDefect: (defect) => AsyncData.Failure({ error: toLoadFailure(defect) }),
			onSuccess: ({ value }) => AsyncData.Success({ data: value }),
		}),
		"traces",
	)

type Modelled = Readonly<{ model: HubModel; props: ErrorsHubProps; queries: Queries }>

const orderedIds = ($: Modelled): ReadonlyArray<ErrorIssueId> =>
	Arr.map(signalsFrom($.props, $.queries), (signal) => signal.id)

/** A toggle, or with Shift a range from the anchor (which stays put). */
const toggledSelection = ($: Modelled, id: string, isShift: boolean): Partial<HubModel> => {
	const { model } = $
	const ids = orderedIds($)
	if (!Arr.some(ids, (candidate) => candidate === id)) return {}
	if (isShift && model.selectionAnchor !== null) {
		const ends = Option.all([
			Arr.findFirstIndex(ids, (candidate) => candidate === model.selectionAnchor),
			Arr.findFirstIndex(ids, (candidate) => candidate === id),
		])
		if (Option.isSome(ends)) {
			const [from, to] = ends.value
			const range = Arr.take(
				Arr.drop(ids, Num.ReducerMin.combine(from, to)),
				Num.increment(Math.abs(Num.subtract(to, from))),
			)
			return { selectedIds: Arr.dedupe([...model.selectedIds, ...range]) }
		}
	}
	return {
		selectedIds: model.selectedIds.includes(id)
			? Arr.filter(model.selectedIds, (selected) => selected !== id)
			: [...model.selectedIds, id],
		selectionAnchor: id,
	}
}

const CLEARED_SELECTION = { selectedIds: [], selectionAnchor: null } satisfies Partial<HubModel>

/**
 * The workflow state each written row shows now: what a transition expects to move from. A row
 * with a write still out shows a state that write may change, so it sends no expectation.
 */
const shownStates = ($: Modelled, ids: ReadonlyArray<string>): Readonly<Record<string, WorkflowState>> =>
	Rec.fromEntries(
		Arr.flatMap(
			signalsFrom($.props, $.queries),
			(signal): ReadonlyArray<readonly [string, WorkflowState]> =>
				ids.includes(signal.id) && !$.model.writingIds.includes(signal.id)
					? [[signal.id, signal.issue.workflowState]]
					: [],
		),
	)

/** Drops one in-flight entry per written id (a row can have two writes out). */
const settledWriting = (writing: ReadonlyArray<string>, ids: ReadonlyArray<string>) =>
	Arr.reduce(ids, writing, (left, id) => {
		const at = left.indexOf(id)
		return at === -1 ? left : [...left.slice(0, at), ...left.slice(Num.increment(at))]
	})

const asIssueIds = (
	ids: ReadonlyArray<string>,
	signals: ReadonlyArray<ErrorSignal>,
): ReadonlyArray<ErrorIssueId> =>
	Arr.flatMap(ids, (id) =>
		Option.match(
			Arr.findFirst(signals, (signal) => signal.id === id),
			{ onNone: () => [], onSome: (signal) => [signal.id] },
		),
	)

const severityWrite = (value: string): HubWrite => ({
	_tag: "SetSeverity",
	severity: Option.getOrNull(Arr.findFirst(SEVERITY_ORDER, (severity) => severity === value)),
})

const transitionWrite = (value: string): HubWrite | null =>
	Option.match(
		Arr.findFirst(WORKFLOW_STATE_ORDER, (state) => state === value),
		{ onNone: () => null, onSome: (toState) => ({ _tag: "Transition", toState }) },
	)

const isIssueKind = Schema.is(IssueKind)

const asView = (value: string) => Arr.findFirst(HUB_VIEWS, (view) => view === value)
const asSort = (value: string) => Arr.findFirst(HUB_SORTS, (sort) => sort === value)
const asSeverity = (value: string) => Arr.findFirst(SEVERITY_FILTERS, (severity) => severity === value)

export const CLEARED_ERROR_FILTERS = {
	service: undefined,
	env: undefined,
	kind: undefined,
	regressed: undefined,
} satisfies Partial<Search>

/** Regressed issues are open ones: with that filter a stored Closed list shows Open, and stays there without it. */
const leftClosed = (search: Search): Partial<Search> | undefined =>
	hubViewOf(search.view) === "closed" ? { view: undefined } : undefined

const withoutRegressed = (search: Search): Partial<Search> => ({
	regressed: undefined,
	...(search.regressed === true ? leftClosed(search) : undefined),
})

const toggledRegressed = (search: Search): Partial<Search> =>
	search.regressed === true ? withoutRegressed(search) : { regressed: true, ...leftClosed(search) }

/** The Model on entry, before any search is typed or row touched. */
export const entryModel = (search: Search): HubModel => ({
	routeHref: searchHref(search),
	searchDraft: search.q ?? "",
	searchGeneration: 0,
	isFilterRailMounted: false,
	cursors: [],
	selectedIds: [],
	selectionAnchor: null,
	focusedId: null,
	writingIds: [],
	picker: null,
	pendingSeverity: null,
	filterSections: initFilterSections(),
	refreshVersion: 0,
	isReloading: false,
})

const readRemembered = () =>
	ReadRememberedFilterSections.make({}).pipe(
		Command.map((remembered) => HubMessage.ReadRememberedSections({ remembered })),
	)

type HubImpl = Parameters<typeof HubDef.make>[0]

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const hubPageImpl: HubImpl = {
	init: ($) => $.set(entryModel($.props.search)).run(readRemembered()),
	update: {
		ReadRoute: ($, { href, q }) => {
			if (href === $.model.routeHref) return $.model
			// The search box resyncs only for a change it did not send itself.
			const searchDraft =
				draftQuery($.model.searchDraft) === (q === "" ? undefined : q) ? $.model.searchDraft : q
			// The list starts over: its pages, selection and focus go with the old query.
			return $.evolve({
				routeHref: href,
				searchDraft,
				cursors: [],
				...CLEARED_SELECTION,
				focusedId: null,
				picker: null,
			})
		},
		MountedFilterRail: ($) =>
			$.model.isFilterRailMounted ? $.model : $.evolve({ isFilterRailMounted: true }),
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true }).run(
				CompleteErrorsReloadSpin.make({ version: refreshVersion }),
				// The list's own reads name no window, so a later one alone would not ask for them again.
				RefreshErrorIssues.make({}),
			)
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedRetry: ($) => {
			const first = $.queries.pages[0]
			return first === undefined ? $.model : $.run(RetryErrorsPage.make(first.args))
		},
		ClickedLoadMore: ($, { cursor }) =>
			$.model.cursors.includes(cursor) ? $.model : $.evolve({ cursors: [...$.model.cursors, cursor] }),
		ClickedRetryPage: ($) => {
			const last = $.queries.pages[Num.decrement($.queries.pages.length)]
			return last === undefined ? $.model : $.run(RetryErrorsPage.make(last.args))
		},
		ToggledFilterOption: ($, { param, name }) => {
			const search = $.props.search
			const patch: Partial<Search> =
				param === "regressed"
					? toggledRegressed(search)
					: param === "kind"
						? { kind: name === search.kind || !isIssueKind(name) ? undefined : name }
						: param === "service"
							? { service: name === search.service ? undefined : name }
							: { env: name === search.env ? undefined : name }
			return $.run(navigate(search, patch))
		},
		ClickedClearFilters: ($) =>
			$.run(
				navigate($.props.search, { ...CLEARED_ERROR_FILTERS, ...withoutRegressed($.props.search) }),
			),
		RemovedFilterChip: ($, { param }) =>
			$.run(
				navigate(
					$.props.search,
					param === "regressed" ? withoutRegressed($.props.search) : { [param]: undefined },
				),
			),
		ChangedSearchDraft: ($, { value }) => {
			const searchGeneration = Num.increment($.model.searchGeneration)
			return $.evolve({ searchDraft: value, searchGeneration }).run(
				DebounceErrorsSearch.make({ generation: searchGeneration }),
			)
		},
		ElapsedSearchDebounce: ($, { generation }) =>
			generation === $.model.searchGeneration && draftQuery($.model.searchDraft) !== $.props.search.q
				? $.run(navigate($.props.search, { q: draftQuery($.model.searchDraft) }))
				: $.model,
		// The toolbar's controls: the default value of each leaves the URL.
		SelectedView: ($, { value }) =>
			Option.match(asView(value), {
				onNone: () => $.model,
				onSome: (view) =>
					$.run(
						navigate($.props.search, {
							view: view === DEFAULT_HUB_VIEW ? undefined : view,
							// A regressed issue is open again, so the Closed list holds none.
							...(view === "closed" ? { regressed: undefined } : undefined),
						}),
					),
			}),
		PickedSort: ($, { value }) =>
			Option.match(asSort(value), {
				onNone: () => $.model,
				onSome: (sort) =>
					$.run(navigate($.props.search, { sort: sort === DEFAULT_HUB_SORT ? undefined : sort })),
			}),
		PickedSeverity: ($, { value }) =>
			Option.match(asSeverity(value), {
				onNone: () => $.model,
				onSome: (severity) =>
					$.run(
						navigate($.props.search, {
							severity: severity === DEFAULT_SEVERITY_FILTER ? undefined : severity,
						}),
					),
			}),
		ClickedViewAll: ($) => $.run(navigate($.props.search, { view: "all" })),
		ClickedClearSearch: ($) => $.run(navigate($.props.search, { q: undefined })),
		ClickedShowAllSeverities: ($) => $.run(navigate($.props.search, { severity: undefined })),
		ToggledRow: ($, { id }) => $.evolve(toggledSelection($, id, false)),
		ClickedRowSelect: ($, { id, isShift }) => $.evolve(toggledSelection($, id, isShift)),
		ToggledAllRows: ($) => {
			const ids = orderedIds($)
			const isAll = ids.length > 0 && Arr.every(ids, (id) => $.model.selectedIds.includes(id))
			return isAll
				? $.evolve(CLEARED_SELECTION)
				: $.evolve({
						selectedIds: Arr.dedupe([...$.model.selectedIds, ...ids]),
						selectionAnchor: null,
					})
		},
		PressedListKey: ($, { key, isShift }) => apply($, pressedListKey($, key, isShift)),
		ClickedInvestigation: ($, { id }) =>
			$.run(
				Navigate.make({ url: hrefOf(AppRoute.Investigation({ id, search: {} })), isReplace: false }),
			),
		ClickedPickerTrigger: ($, { id, kind }) => $.evolve(openedPicker($.model, id, kind)),
		ClosedPicker: ($) => $.evolve({ picker: null }),
		// A pick writes that row when it changed; the picker closes either way.
		PickedPickerValue: ($, { value }) => {
			const picker = $.model.picker
			if (picker === null) return $.model
			const closed = $.evolve({ picker: null })
			const found = Arr.findFirst(
				signalsFrom($.props, $.queries),
				(signal) => signal.id === picker.issueId,
			)
			if (Option.isNone(found)) return closed
			const signal = found.value
			const write: HubWrite | null =
				picker.kind === "severity"
					? value === (signal.severity ?? "none")
						? null
						: severityWrite(value)
					: value === signal.issue.workflowState
						? null
						: transitionWrite(value)
			return write === null ? closed : apply($, pickedWrite($, [signal.id], write, false))
		},
		GotRowMenuEvent: ($, { id, event }) => {
			const found = Arr.findFirst(signalsFrom($.props, $.queries), (signal) => signal.id === id)
			if (Option.isNone(found)) return $.model
			const issue = found.value.issue
			const canTriage = canTriageOf($.props, $.queries)
			if (event._tag === "SelectedSubItem") {
				if (!canTriage) return $.model
				// The first row is the current state, disabled; moves follow it.
				const toState = rowTargetsOf(issue)[Num.decrement(event.index)]
				return toState === undefined
					? $.model
					: apply($, startWrite($, $.model, [issue.id], { _tag: "Transition", toState }, false))
			}
			const href = issueHref(issue.id)
			switch (rowActionsOf(issue, canTriage)[event.index]) {
				case "severity":
					return $.evolve(openedPicker($.model, id, "severity"))
				case "select":
					return $.evolve(toggledSelection($, id, false))
				case "claim":
					return apply($, startWrite($, $.model, [issue.id], { _tag: "Claim" }, false))
				case "release":
					return apply($, startWrite($, $.model, [issue.id], { _tag: "Release" }, false))
				case "open":
					return $.run(OpenInNewTab.make({ path: href }))
				case "copy-link":
					return $.run(CopyRowText.make({ label: "Link", text: href, isPath: true }))
				case "copy-id":
					return $.run(CopyRowText.make({ label: "Issue ID", text: issue.id, isPath: false }))
				case "copy-prompt":
					return $.run(
						CopyRowText.make({
							label: "Agent prompt",
							text: agentPromptFromIssue(issue),
							isPath: false,
						}),
					)
				default:
					return $.model
			}
		},
		// The bulk bar acts on the selection and clears it at once.
		ClickedBulkClaim: ($) => apply($, bulkWrite($, { _tag: "Claim" })),
		ClickedClearSelection: ($) => $.evolve(CLEARED_SELECTION),
		PickedBulkSeverity: ($, { value }) =>
			apply($, pickedWrite($, selectedInOrder($), severityWrite(value), true)),
		EvaluatedEscalation: ($, { severity, ids, isBulk, preview }) => {
			if (preview === null)
				return $.run(
					ShowToast.make({
						type: "error",
						title: "Couldn't check who gets notified, so the severity was not changed. Try again.",
						description: "",
					}),
				)
			const { outcome, destinationIds } = preview
			return outcome === "route"
				? $.evolve({ pendingSeverity: { severity, ids, isBulk, destinationIds } })
				: apply($, severityWritten($, { severity, ids, isBulk }))
		},
		// Closing the dialog drops the change and keeps the selection.
		ClosedSeverityConfirm: ($) => $.evolve({ pendingSeverity: null }),
		ClickedConfirmSeverity: ($) =>
			$.model.pendingSeverity === null
				? $.model
				: apply($, severityWritten($, $.model.pendingSeverity)),
		PickedBulkState: ($, { value }) => {
			const write = transitionWrite(value)
			return write === null ? $.model : apply($, bulkWrite($, write))
		},
		PickedBulkMergeTarget: ($, { value }) => {
			const ids = selectedInOrder($)
			if (!ids.includes(value)) return $.model
			const target = Arr.findFirst(signalsFrom($.props, $.queries), (signal) => signal.id === value)
			return Option.match(target, {
				onNone: () => $.model,
				onSome: (signal) =>
					apply(
						$,
						startWrite(
							$,
							{ ...$.model, ...CLEARED_SELECTION },
							Arr.filter(ids, (id) => id !== value),
							{ _tag: "Merge", targetId: signal.id },
							true,
						),
					),
			})
		},
		CompletedHubWrite: ($, { ids, write, isBulk, outcome }) =>
			apply($, completedWrite($.model, ids, write, isBulk, outcome)),
		CompletedCopy: ($, { label, isOk }) =>
			$.run(
				ShowToast.make(
					isOk
						? {
								type: "success",
								title:
									label === "Agent prompt"
										? "Agent prompt copied. Paste it into your MCP agent"
										: `${label} copied`,
								description: "",
							}
						: {
								type: "error",
								title: `Couldn't copy ${Str.toLowerCase(label)}`,
								description: "",
							},
				),
			),
		CompletedOpenInNewTab: ($) => $.model,
		ReadRememberedSections: ($, { remembered }) =>
			$.evolve({ filterSections: withRemembered($.model.filterSections, remembered) }),
		GotFilterSectionsMessage: ($, { message }) => {
			const next = updateFilterSections($.model.filterSections, message)
			return $.evolve({ filterSections: next.model }).run(...next.commands)
		},
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => [
		reportRails(FILTER_RAIL),
		Subscription.make("errors-route", searchHref($.props.search), (href) =>
			Stream.make(HubMessage.ReadRoute({ href, q: $.props.search.q ?? "" })),
		),
		Subscription.make(
			"errors-list-keys",
			listStatusOf($.props.search, $.queries)._tag === "Ready",
			(hasRows) => (hasRows ? listKeys : Stream.empty),
		),
	],
	view: (h, model) => {
		const props = h.props
		const { search, context } = props
		const queries = h.queries
		const status = listStatusOf(search, queries)
		const signals = signalsFrom(props, queries)
		const paging = pagingOf(queries)
		const resolved = windowOf(queries.window)
		const nowMs = resolved?.nowMs ?? 0
		const canTriage = canTriageOf(props, queries)
		const sparkWindow = sparkWindowOf(resolved?.window ?? null)
		const isSelecting = model.selectedIds.length > 0
		const listState: ListState =
			status._tag === "Ready"
				? {
						_tag: "Ready",
						signals,
						selectedIds: model.selectedIds,
						paging,
						canTriage,
						sinceMs: sectionsSinceOf(search, queries.window),
						rowState: (signal) => ({
							isSelected: model.selectedIds.includes(signal.id),
							isSelecting,
							isFocused: model.focusedId === signal.id,
							timeZone: context.timeZone,
							nowMs,
							sparkWindow,
							isCounted: AsyncResult.isSuccess(queries.volume),
							picker:
								model.picker !== null && model.picker.issueId === signal.id
									? model.picker.kind
									: null,
							canTriage,
						}),
						empty: () =>
							HubEmpty(h, {
								search,
								presence: presenceState(queries.presence),
								isNarrowedBySidebar: hasErrorFilters(search),
								nowMs,
								timeZone: context.timeZone,
							}),
					}
				: status
		const listFailure = status._tag === "Failed" ? status.failure : undefined
		return DashboardPage(
			h,
			{
				title: "Errors",
				description: HubSummary(h, summaryStateOf(queries.summary)),
				filters: h.div
					.class("contents")
					.onMount(MountFilterRail())
					.children(
						FilterRail(h, {
							state: railStateOf(queries, listFailure),
							search,
							hasFilters: hasErrorFilters(search),
							sections: model.filterSections,
						}),
					),
				rails: railSheetsOf(h.props, HubMessage.ClosedRailSheet()),
				// Only the toolbar row is pinned.
				sticky: Toolbar(h, {
					search,
					draft: model.searchDraft,
					count: countReadout(status, paging, signals.length),
					className: "pb-0",
				}),
				actions: RefreshButton(h, {
					onRefresh: HubMessage.ClickedReload(),
					isPending: model.isReloading,
					label: "Reload",
					// The failure card's Try again is the one retry while the list is failed.
					isHidden: status._tag === "Failed",
				}),
			},
			[
				ActiveFilterChips(h, {
					chips: Arr.map(errorFilterChips(search), (chip) => ({
						id: chip.param,
						label: chip.label,
						values: chip.values,
						onRemove: HubMessage.RemovedFilterChip({ param: chip.param }),
					})),
					onClearAll: HubMessage.ClickedClearFilters(),
				}),
				h.div.children(...ListBody(h, listState)),
				SeverityConfirm(
					h,
					model.pendingSeverity,
					Option.getOrElse(AsyncResult.value(h.queries.destinations), () => []),
				),
			],
		)
	},
}

/** Navigates within `/errors`, as a new history entry. */
const navigate = (search: Search, patch: Partial<Search>) =>
	Navigate.make({ url: searchHref({ ...search, ...patch }), isReplace: false })

const selectedInOrder = ($: Modelled): ReadonlyArray<string> =>
	Arr.filter(orderedIds($), (id) => $.model.selectedIds.includes(id))

/** One picker across the list, on this row; a second press of its trigger closes it. */
const openedPicker = (model: HubModel, id: string, kind: PickerKind): Partial<HubModel> =>
	model.picker !== null && model.picker.issueId === id && model.picker.kind === kind
		? { picker: null }
		: { picker: { issueId: id, kind } }

type HubCommand =
	| ReturnType<typeof RunHubWrite.make>
	| ReturnType<typeof EvaluateHubEscalation.make>
	| ReturnType<typeof ShowToast.make>
	| ReturnType<typeof Navigate.make>
	| ReturnType<typeof RefreshErrorIssues.make>

/** What a step leaves: the next Model and the Commands to run; a handler applies it with `$.set`. */
type Outcome = Readonly<{ model: HubModel; commands: ReadonlyArray<HubCommand> }>

const only = (model: HubModel): Outcome => ({ model, commands: [] })

/** Applies an `Outcome` to an update's `$`. */
const apply = <R, L>($: Component.Step<HubModel, HubMessage, never, R, L>, outcome: Outcome) =>
	$.set(outcome.model).run(...outcome.commands)

/** Starts a write; there is no per-row guard, so the newest pick is sent too. */
const startWrite = (
	$: Modelled,
	model: HubModel,
	ids: ReadonlyArray<string>,
	write: HubWrite,
	isBulk: boolean,
): Outcome => {
	const issueIds = asIssueIds(ids, signalsFrom($.props, $.queries))
	if (issueIds.length === 0) return only(model)
	const expectedStates = shownStates({ model, props: $.props, queries: $.queries }, issueIds)
	return {
		model: { ...model, writingIds: [...model.writingIds, ...issueIds] },
		commands: [RunHubWrite.make({ ids: issueIds, write, isBulk, expectedStates })],
	}
}

const bulkWrite = ($: Modelled, write: HubWrite): Outcome =>
	startWrite($, { ...$.model, ...CLEARED_SELECTION }, selectedInOrder($), write, true)

type PickedSeverity = Pick<NonNullable<HubModel["pendingSeverity"]>, "severity" | "ids" | "isBulk">

const severityWritten = ($: Modelled, { severity, ids, isBulk }: PickedSeverity): Outcome =>
	startWrite(
		$,
		{ ...$.model, pendingSeverity: null, ...(isBulk ? CLEARED_SELECTION : undefined) },
		ids,
		{ _tag: "SetSeverity", severity },
		isBulk,
	)

/** A pick's write. A severity level asks who it notifies first, as the issue's page does. */
const pickedWrite = ($: Modelled, ids: ReadonlyArray<string>, write: HubWrite, isBulk: boolean): Outcome => {
	const model = { ...$.model, picker: null }
	return write._tag === "SetSeverity" && write.severity !== null && ids.length > 0
		? {
				model,
				commands: [EvaluateHubEscalation.make({ severity: write.severity, ids, isBulk })],
			}
		: startWrite($, isBulk ? { ...model, ...CLEARED_SELECTION } : model, ids, write, isBulk)
}

/** The destinations by name, or counted while any name is unknown: not read yet, or deleted. */
const notifiedLabel = (destinations: ReadonlyArray<DestinationName>, ids: ReadonlyArray<string>): string =>
	Arr.every(ids, (id) => Arr.some(destinations, (destination) => destination.id === id))
		? Arr.join(destinationNamesOf(destinations, ids), ", ")
		: countLabel(ids.length, "alert destination")

/** Who the pending change notifies, and for how many issues. */
const SeverityConfirm = (
	h: Html.H<HubMessage>,
	pending: HubModel["pendingSeverity"],
	destinations: ReadonlyArray<DestinationName>,
) => {
	const count = pending?.ids.length ?? 0
	const names = notifiedLabel(destinations, pending?.destinationIds ?? [])
	return ConfirmDialog(h, {
		id: "errors-severity-confirm",
		open: pending !== null,
		onClose: HubMessage.ClosedSeverityConfirm(),
		tone: "default",
		hasIcon: false,
		title:
			count > 1
				? `Change severity of ${count} issues to ${pending?.severity ?? ""}?`
				: `Change severity to ${pending?.severity ?? ""}?`,
		description: [count > 1 ? `This notifies ${names} about each issue.` : `This notifies ${names}.`],
		confirmLabel: "Change severity and notify",
		onConfirm: HubMessage.ClickedConfirmSeverity(),
	})
}

const completedWrite = (
	model: HubModel,
	ids: ReadonlyArray<string>,
	write: HubWrite,
	isBulk: boolean,
	outcome: WriteOutcome,
): Outcome => {
	const settled = { ...model, writingIds: settledWriting(model.writingIds, ids) }
	const toast = ShowToast.make(outcomeToast(write, outcome, isBulk))
	// A conflict means the rows are stale, so they are read again even when nothing was written.
	const isStale = outcome.firstFailure?.type === "conflict_error"
	return {
		model: settled,
		commands: outcome.succeeded === 0 && !isStale ? [toast] : [toast, RefreshErrorIssues.make({})],
	}
}

/** `x` selects for the bulk bar and `s`/`p` open the pickers: triage, so nothing for an analyst. */
const TRIAGE_KEYS = new Set(["x", "X", "s", "S", "p", "P"])

/** `j`/`k`/arrows move the focus, Enter opens, `x` selects, Escape clears; `s`/`p` open its pickers. */
const pressedListKey = ($: Modelled, key: string, isShift: boolean): Outcome => {
	const { model } = $
	if (TRIAGE_KEYS.has(key) && !canTriageOf($.props, $.queries)) return only(model)
	const ids = orderedIds($)
	const current =
		model.focusedId === null
			? -1
			: Option.getOrElse(
					Arr.findFirstIndex(ids, (id) => id === model.focusedId),
					() => -1,
				)
	switch (key) {
		case "j":
		case "J":
		case "ArrowDown":
		case "k":
		case "K":
		case "ArrowUp": {
			if (ids.length === 0) return only(model)
			const next = steppedFocus(current, listStepOf(key) ?? 1, ids.length)
			return only({ ...model, focusedId: ids[next ?? -1] ?? model.focusedId })
		}
		case "Enter": {
			const focused = ids[current]
			return focused === undefined
				? only(model)
				: {
						model,
						commands: [
							Navigate.make({
								url: issueHref(focused),
								isReplace: false,
							}),
						],
					}
		}
		case "x":
		case "X":
			return model.focusedId === null
				? only(model)
				: only({ ...model, ...toggledSelection($, model.focusedId, isShift) })
		case "Escape":
			return only(
				model.selectedIds.length > 0
					? { ...model, ...CLEARED_SELECTION }
					: { ...model, focusedId: null },
			)
		case "s":
		case "S":
			return model.focusedId === null
				? only(model)
				: only({ ...model, ...openedPicker(model, model.focusedId, "state") })
		case "p":
		case "P":
			return model.focusedId === null
				? only(model)
				: only({ ...model, ...openedPicker(model, model.focusedId, "severity") })
		default:
			return only(model)
	}
}

export const ErrorsHubPageNoDeps = HubDef.make(hubPageImpl)

export const errorsHubLayers = [
	ResolveErrorsWindow.layer,
	ReadSessionGrants.layer,
	ReadSignalPresence.layer,
	GetErrorsSummary.layer,
	ListErrorServiceCounts.layer,
	ListErrorEnvironments.layer,
	ListErrorInvestigations.layer,
	ListBusiestErrorIssues.layer,
	ListErrorIssuesPage.layer,
	GetErrorsVolume.layer,
	GetErrorsSpark.layer,
	RunHubWrite.layer,
	EvaluateHubEscalation.layer,
	ReadAlertDestinations.layer,
	RefreshErrorIssues.layer,
	RetryErrorsPage.layer,
] as const

export const ErrorsHubPage = ErrorsHubPageNoDeps.pipe(
	Component.provide([...errorsHubLayers, ...appRequestsLayer]),
)
