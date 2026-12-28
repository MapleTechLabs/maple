/** `/product-analytics`: product events, funnels and paths. One instance per org; the URL arrives as props. */
import { Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { FUNNEL_MAX_STEPS, FUNNEL_POPULATION_FILTER_FIELDS, FunnelBreakdownBy } from "@maple/query-model"
import * as Chart from "@maple/views/charts/chart"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import {
	FilterSectionsModel,
	initFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { Icon } from "@maple/views/kit/Icon"
import { LinkButton } from "@maple/views/kit/Button"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option, Schema, Stream, Struct } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import { shownTimeSearch } from "../../kit/view-tabs"
import { replayFiltersOf, toggleFilterValue } from "../analytics/model/filters"
import { draftFromFunnelStep } from "../dashboards/widget/funnel-filters"
import { PRESET_VALUES, type PresetValue } from "../../kit/time-controls"
import { AppRoute, hrefOf } from "../../route"
import { ProductAnalyticsSearch } from "../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate } from "../../app-requests"
import { reportRails } from "../../chrome"
import { FILTER_RAIL } from "../../outbox"
import { nativePageProps } from "../../context"
import { AnalyticsFilterRail } from "../../kit/AnalyticsFilterRail"
import { DashboardPage, railSheetsOf } from "../../kit/DashboardPage"
import {
	applyAnchorEdit,
	applyStepEdit,
	StepDraft,
	type StepEdit,
	type StepScope,
} from "../../kit/FunnelSteps"
import { LinkTabStrip } from "../../kit/LinkTabStrip"
import { TimeControls } from "../../kit/TimeControls"
import { TimeRangePicker, TimeRangePickerEvents } from "../../kit/TimeRangePicker"
import {
	GetProductAnalyticsBreakdowns,
	GetProductAnalyticsFunnel,
	GetProductAnalyticsFunnelBreakdown,
	GetProductAnalyticsPaths,
	ListProductAnalyticsPages,
	ListProductEventAttributeKeys,
	ListProductEventNames,
	ResolveProductAnalyticsWindow,
} from "../../queries/product-analytics"
import {
	anchorNameOf,
	hasStepFilter,
	pathsOf,
	populationOf,
	type Search,
	type Tab,
	TABS,
	tabOf,
	toAnchor,
	toFunnelStep,
	withParsedFilter,
} from "./definition"
import { EventsTab } from "./EventsTab"
import { FunnelsTab } from "./FunnelsTab"
import {
	CompleteReloadSpin,
	ProductAnalyticsMessage,
	ReadProductAnalyticsFilterSections,
	RefreshProductAnalytics,
	RetryProductAnalytics,
	WaitForTypingPause,
} from "./messages"
import type { H, PageData, ViewState } from "./Parts"
import { PathsTab } from "./PathsTab"
import { EVENTS_LIMIT, readsOf } from "./reads"
import { EventKindFilter } from "./rows"

export const ProductAnalyticsProps = nativePageProps({ search: ProductAnalyticsSearch })
type ProductAnalyticsProps = typeof ProductAnalyticsProps.Type

export const DEFAULT_PRESET: PresetValue = "1w"

const ProductAnalyticsModel = Schema.Struct({
	/** The funnel steps as edited; the URL catches up on a pick, or once typing pauses. */
	steps: Schema.Array(StepDraft),
	/** Each event step shows its property filter line; a funnel that has a filter always does. */
	showsStepFilters: Schema.Boolean,
	anchor: StepDraft,
	/** The steps and anchor this page last wrote to the URL, so its own navigation keeps the draft. */
	committed: Schema.String,
	/** Bumped by each typed edit; only the last one's pause commits. */
	typingVersion: Schema.Number,
	/** The URL this page last asked for: a route change to anything else came from outside. */
	navigatedTo: Schema.NullOr(Schema.String),
	/** The URL the drafts last followed, so a repeated report of it changes nothing. */
	seenHref: Schema.String,
	/** Bumped when the drafts are replaced from outside: the name inputs start again from them. */
	draftsVersion: Schema.Number,
	eventsQuery: Schema.String,
	eventsKind: EventKindFilter,
	failedFavicons: Schema.Array(Schema.String),
	filterSections: FilterSectionsModel,
	chart: Chart.Model,
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
})
type Model = typeof ProductAnalyticsModel.Type

/** The reads once the window resolved; none before. */
const readsFor = (
	props: ProductAnalyticsProps,
	window: AsyncResult.AsyncResult<{ startTime: string; endTime: string }>,
) => (AsyncResult.isSuccess(window) ? readsOf(props.search, window.value, props.context.orgId) : undefined)

const ProductAnalyticsDef = Html.component({
	name: "ProductAnalyticsPage",
	props: ProductAnalyticsProps,
	model: ProductAnalyticsModel,
	message: ProductAnalyticsMessage,
	queries: {
		window: {
			query: ResolveProductAnalyticsWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		breakdowns: {
			query: GetProductAnalyticsBreakdowns,
			args: ({ props, queries }) => readsFor(props, queries.window)?.breakdowns,
		},
		events: {
			query: ListProductEventNames,
			args: ({ props, queries }) => readsFor(props, queries.window)?.events,
		},
		previousEvents: {
			query: ListProductEventNames,
			args: ({ props, queries }) => readsFor(props, queries.window)?.previousEvents,
		},
		funnel: {
			query: GetProductAnalyticsFunnel,
			args: ({ props, queries }) => readsFor(props, queries.window)?.funnel,
		},
		previousFunnel: {
			query: GetProductAnalyticsFunnel,
			args: ({ props, queries }) => readsFor(props, queries.window)?.previousFunnel,
		},
		funnelBreakdown: {
			query: GetProductAnalyticsFunnelBreakdown,
			args: ({ props, queries }) => readsFor(props, queries.window)?.funnelBreakdown,
		},
		attributeKeys: {
			query: ListProductEventAttributeKeys,
			args: ({ props, queries }) => readsFor(props, queries.window)?.attributeKeys,
		},
		userPropertyKeys: {
			query: ListProductEventAttributeKeys,
			args: ({ props, queries }) => readsFor(props, queries.window)?.userPropertyKeys,
		},
		groupPropertyKeys: {
			query: ListProductEventAttributeKeys,
			args: ({ props, queries }) => readsFor(props, queries.window)?.groupPropertyKeys,
		},
		pages: {
			query: ListProductAnalyticsPages,
			args: ({ props, queries }) => readsFor(props, queries.window)?.pages,
		},
		paths: {
			query: GetProductAnalyticsPaths,
			args: ({ props, queries }) => readsFor(props, queries.window)?.paths,
		},
	},
})

type Queries = Parameters<Parameters<typeof ProductAnalyticsDef.view>[0]>[0]["queries"]

/**
 * A read as the Foldkit page's Keyed slot held it: none yet (or asked again after a failure),
 * refreshing over the last answer, failed, or answered.
 */
const asData = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): AsyncData.AsyncData<A, LoadFailure> =>
	AsyncResult.matchWithError(result, {
		onInitial: (initial) => (initial.waiting ? AsyncData.Loading() : AsyncData.Idle()),
		onError: (error, failure) => (failure.waiting ? AsyncData.Loading() : AsyncData.Failure({ error })),
		onDefect: (defect) => AsyncData.Failure({ error: toLoadFailure(defect) }),
		onSuccess: (success) =>
			success.waiting
				? AsyncData.Refreshing({ data: success.value })
				: AsyncData.Success({ data: success.value }),
	})

const dataOf = (queries: Queries): PageData => ({
	breakdowns: asData(queries.breakdowns),
	events: asData(queries.events),
	previousEvents: asData(queries.previousEvents),
	funnel: asData(queries.funnel),
	previousFunnel: asData(queries.previousFunnel),
	funnelBreakdown: asData(queries.funnelBreakdown),
	attributeKeys: asData(queries.attributeKeys),
	userPropertyKeys: asData(queries.userPropertyKeys),
	groupPropertyKeys: asData(queries.groupPropertyKeys),
	pages: asData(queries.pages),
	paths: asData(queries.paths),
})

// --- the drafts: the URL holds the definition that runs, the drafts what is being edited ----------

const searchHref = (search: Search) => hrefOf(AppRoute.ProductAnalytics({ search }))

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** The steps and anchor a search carries, as one comparable string. */
const committedOf = (search: Search): string =>
	encodeJson({ steps: search.steps ?? [], anchor: search.anchor ?? null })

const draftsOf = (search: Search): Pick<Model, "steps" | "anchor" | "committed"> => ({
	steps: Arr.map(search.steps ?? [], draftFromFunnelStep),
	anchor: pathsOf(search).anchor,
	committed: committedOf(search),
})

/** The search with the drafts written in, so a tab or filter change carries what is being typed. */
export const withDrafts = (search: Search, model: Pick<Model, "steps" | "anchor">): Search => {
	const steps = Arr.map(model.steps, toFunnelStep)
	const anchor = toAnchor(model.anchor)
	return {
		...search,
		steps: steps.length === 0 ? undefined : steps,
		anchor: anchorNameOf(anchor) === "" ? undefined : anchor,
	}
}

const navigateCommand = (url: string, isReplace: boolean) => Navigate.make({ url, isReplace })
const pauseCommand = (version: number) => WaitForTypingPause.make({ version })

/** The Model's next fields and the Commands that go with them. */
type Next = Readonly<{
	fields: Partial<Model>
	commands: ReadonlyArray<ReturnType<typeof navigateCommand> | ReturnType<typeof pauseCommand>>
}>

/**
 * Goes to `search`. A new definition (a row's Funnel) replaces the drafts; the drafts' own (a blank
 * Page anchor the URL leaves out) keeps them. Either way a pending typing pause is cancelled.
 */
const navigate = (
	current: Search,
	model: Model,
	search: Search,
	isReplace = false,
	isNewDefinition = false,
): Next => {
	const committed = committedOf(search)
	const keepsDrafts = !isNewDefinition && committed === committedOf(withDrafts(current, model))
	const drafts = keepsDrafts
		? { committed }
		: { ...draftsOf(search), draftsVersion: Num.increment(model.draftsVersion) }
	const url = searchHref(search)
	return {
		fields: { ...model, ...drafts, typingVersion: Num.increment(model.typingVersion), navigatedTo: url },
		commands: [navigateCommand(url, isReplace)],
	}
}

/** The drafts written to the URL (replacing the entry: each edit is not a Back step). */
const commit = (current: Search, model: Model): Next =>
	navigate(current, model, withDrafts(current, model), true)

const applyEdit = (model: Model, scope: StepScope, edit: StepEdit): Model =>
	scope === "funnel"
		? { ...model, steps: Arr.map(applyStepEdit(model.steps, edit, FUNNEL_MAX_STEPS), withParsedFilter) }
		: { ...model, anchor: applyAnchorEdit(model.anchor, edit) }

/** A typed value waits for a pause before it runs; anything picked runs now. */
const edited = (current: Search, model: Model, scope: StepScope, edit: StepEdit, isTyping: boolean): Next => {
	const next = applyEdit(model, scope, edit)
	if (!isTyping) return commit(current, next)
	const typingVersion = Num.increment(next.typingVersion)
	return { fields: { ...next, typingVersion }, commands: [pauseCommand(typingVersion)] }
}

/** A Search changed by the route: the drafts follow a definition this page did not write. */
const routeChanged = (model: Model, search: Search): Next => {
	const href = searchHref(search)
	if (href === model.seenHref) return { fields: {}, commands: [] }
	// A definition this page did not write (Back, a row's Funnel button) replaces the drafts. Any
	// other route change the page did not ask for (Back to another window) restarts a pending typing
	// pause, so a half-typed step lands in the entry now showing, once typing stops.
	const isOwn = href === model.navigatedTo
	const isNewDefinition = committedOf(search) !== model.committed
	const typingVersion = Num.increment(model.typingVersion)
	const drafts: Partial<Model> = isNewDefinition
		? { ...draftsOf(search), typingVersion, draftsVersion: Num.increment(model.draftsVersion) }
		: isOwn
			? {}
			: { typingVersion }
	const withDefinition: Model = { ...model, ...drafts, seenHref: href }
	const next: Model = {
		...withDefinition,
		showsStepFilters: withDefinition.showsStepFilters || hasStepFilter(withDefinition.steps),
	}
	const isAhead =
		!isNewDefinition && !isOwn && committedOf(withDrafts(search, next)) !== committedOf(search)
	return { fields: next, commands: isAhead ? [pauseCommand(typingVersion)] : [] }
}

/** `onClearFilters`: the window, the tab and the definitions stay; the filters go. */
const clearedFilters = (search: Search): Search => Struct.omit(search, FUNNEL_POPULATION_FILTER_FIELDS)

/** The rail speaks every analytics filter; this page keeps the population ones. */
const FilterKey = Schema.Literals(FUNNEL_POPULATION_FILTER_FIELDS)
type FilterKey = typeof FilterKey.Type
const decodeFilterKey = Schema.decodeUnknownOption(FilterKey)

const withFilter = (search: Search, key: FilterKey, value: string | undefined): Search => ({
	...search,
	[key]: value === "" ? undefined : value,
})

const decodeBreakdown = Schema.decodeUnknownOption(FunnelBreakdownBy)

/** Navigates to `patch` of the current search with the drafts written in. */
const go = (
	$: { readonly model: Model; readonly props: ProductAnalyticsProps },
	patch: (search: Search) => Search,
	isReplace = false,
	isNewDefinition = false,
): Next =>
	navigate($.props.search, $.model, patch(withDrafts($.props.search, $.model)), isReplace, isNewDefinition)

// --- the view -------------------------------------------------------------------------------------

const TAB_LABEL = { events: "Events", funnels: "Funnels", paths: "Paths" } satisfies Record<Tab, string>

const Tabs = (h: H, state: ViewState) => {
	const active = tabOf(state.search)
	const eventCount = Option.getOrUndefined(AsyncData.getData(state.data.events))?.length
	const shownCount = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(eventCount), (eventCount) =>
			eventCount > EVENTS_LIMIT ? `${EVENTS_LIMIT}+` : eventCount,
		),
	)
	return LinkTabStrip(
		h,
		"Product analytics views",
		Arr.map(TABS, (tab) => ({
			key: tab,
			href: searchHref({ ...withDrafts(state.search, state), tab: tab === "events" ? undefined : tab }),
			label: TAB_LABEL[tab],
			count: tab === "events" ? shownCount : undefined,
			isCurrent: tab === active,
			isRouteActive: tab === active,
		})),
	)
}

const ReplaysLink = (h: H, search: Search) =>
	LinkButton(
		h,
		{
			variant: "outline",
			size: "sm",
			href: hrefOf(
				AppRoute.Replays({
					search: {
						...shownTimeSearch(search, DEFAULT_PRESET),
						...replayFiltersOf(populationOf(search)),
					},
				}),
			),
		},
		[
			Icon(h, "PlayRotateClockwiseIcon"),
			Typography(h, { className: "hidden sm:inline" }).children("Replays"),
		],
	).attrs({ "aria-label": "View session replays" })

const Rail = (h: H, state: ViewState) =>
	AnalyticsFilterRail(h, {
		id: "product-analytics-filters",
		breakdowns: state.data.breakdowns,
		filters: populationOf(state.search),
		showsFailureElsewhere: false,
		sections: state.filterSections,
		failedFavicons: state.failedFavicons,
		onSections: (message) => ProductAnalyticsMessage.GotFilterSections({ message }),
		onToggle: (key, value) => ProductAnalyticsMessage.ToggledFilter({ key, value }),
		onChange: (key, value) => ProductAnalyticsMessage.ChangedFilter({ key, value }),
		onClear: ProductAnalyticsMessage.ClickedClearFilters(),
		onFaviconFailed: (host) => ProductAnalyticsMessage.FailedFavicon({ host }),
	})

const Body = (h: H, state: ViewState) => {
	switch (tabOf(state.search)) {
		case "events":
			return EventsTab(h, state)
		case "funnels":
			return FunnelsTab(h, state)
		case "paths":
			return PathsTab(h, state)
	}
}

/** The whole page for a state and the resolved window (`null` while it resolves). */
export const PageView = (
	h: H,
	state: ViewState,
	window: Readonly<{ startTime: string; endTime: string }> | null,
	timeZone?: string,
) => {
	const search = state.search
	return DashboardPage(
		h,
		{
			title: "Product analytics",
			description: "What people do in your product, and where they drop off.",
			gap: "lg",
			filters: Rail(h, state),
			rails: state.rails,
			actions: HStack(h, { gap: "2", wrap: true }).children(
				ReplaysLink(h, search),
				TimeControls(h, {
					search,
					defaultPreset: DEFAULT_PRESET,
					window,
					timeZone,
					onReset: ProductAnalyticsMessage.ClickedResetTimeRange(),
					onReload: ProductAnalyticsMessage.ClickedReload(),
					isReloading: state.isReloading,
					trigger: (label) =>
						TimeRangePicker(h, {
							props: {
								id: "product-analytics-time-range",
								label,
								selectedPreset:
									search.timePreset ??
									(search.startTime === undefined ? DEFAULT_PRESET : undefined),
								presets: PRESET_VALUES,
								startTime: search.startTime,
								endTime: search.endTime,
							},
							onEmit: (event) =>
								TimeRangePickerEvents.match(event, {
									PickedRange: ({ patch }) =>
										ProductAnalyticsMessage.PickedTimeRange({ patch }),
									// No widest range here: a pick is never refused.
									RejectedRange: () => undefined,
								}),
						}),
				}),
			),
			tabs: Tabs(h, state),
		},
		[Body(h, state)],
	)
}

export const ProductAnalyticsPageNoDeps = ProductAnalyticsDef.make({
	init: ($) => {
		const search = $.props.search
		return $.set({
			...draftsOf(search),
			// A funnel that arrives with a filter shows its lines, and keeps them while one is retyped.
			showsStepFilters: hasStepFilter(Arr.map(search.steps ?? [], draftFromFunnelStep)),
			typingVersion: 0,
			navigatedTo: null,
			seenHref: searchHref(search),
			draftsVersion: 0,
			eventsQuery: "",
			eventsKind: "all",
			failedFavicons: [],
			filterSections: initFilterSections(),
			chart: Chart.init(),
			refreshVersion: 0,
			isReloading: false,
		}).run(ReadProductAnalyticsFilterSections())
	},
	update: {
		ReadRoute: ($, { search }) => {
			const next = routeChanged($.model, search)
			return $.evolve(next.fields).run(...next.commands)
		},
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshProductAnalytics.make({}))
				.run(CompleteReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) => {
			const next = go($, (search) => ({
				...search,
				startTime: undefined,
				endTime: undefined,
				timePreset: DEFAULT_PRESET,
			}))
			return $.evolve(next.fields).run(...next.commands)
		},
		ClickedRetry: ($, { slot }) => $.run(RetryProductAnalytics.make({ slot })),
		ToggledFilter: ($, { key: raw, value }) =>
			Option.match(decodeFilterKey(raw), {
				onNone: () => $.model,
				onSome: (key) => {
					const next = go($, (search) =>
						withFilter(search, key, toggleFilterValue(search[key], value)),
					)
					return $.evolve(next.fields).run(...next.commands)
				},
			}),
		ChangedFilter: ($, { key: raw, value }) =>
			Option.match(decodeFilterKey(raw), {
				onNone: () => $.model,
				onSome: (key) => {
					const next = go($, (search) => withFilter(search, key, value))
					return $.evolve(next.fields).run(...next.commands)
				},
			}),
		ClickedClearFilters: ($) => {
			const next = go($, clearedFilters)
			return $.evolve(next.fields).run(...next.commands)
		},
		FailedFavicon: ($, { host }) =>
			Arr.contains($.model.failedFavicons, host)
				? $.model
				: $.evolve({ failedFavicons: [...$.model.failedFavicons, host] }),
		ChangedEventsQuery: ($, { value }) => $.evolve({ eventsQuery: value }),
		PickedEventsKind: ($, { kind }) => $.evolve({ eventsKind: kind }),
		ClickedClearEventsFilters: ($) => $.evolve({ eventsQuery: "", eventsKind: "all" }),
		// A row's Funnel and a suggested funnel start over: nothing half-typed carries into them.
		ClickedStartFunnel: ($, { step }) => {
			const next = go($, (search) => ({ ...search, tab: "funnels", steps: [step] }), false, true)
			return $.evolve(next.fields).run(...next.commands)
		},
		ClickedStartPaths: ($, { anchor }) => {
			const next = go($, (search) => ({ ...search, tab: "paths", anchor }))
			return $.evolve(next.fields).run(...next.commands)
		},
		ClickedSuggestedFunnel: ($, { steps }) => {
			const next = go($, (search) => ({ ...search, tab: "funnels", steps }), false, true)
			return $.evolve(next.fields).run(...next.commands)
		},
		ChangedStep: ($, { scope, edit, isTyping }) => {
			const next = edited($.props.search, $.model, scope, edit, isTyping)
			return $.evolve(next.fields).run(...next.commands)
		},
		// `""` clears the breakdown; anything that is not a dimension or `attribute:<key>` is ignored.
		PickedBreakdown: ($, { value }) => {
			if (value === "") {
				const next = go($, (search) => ({ ...search, breakdown: undefined }), true)
				return $.evolve(next.fields).run(...next.commands)
			}
			return Option.match(decodeBreakdown(value), {
				onNone: () => $.model,
				onSome: (breakdown) => {
					const next = go($, (search) => ({ ...search, breakdown }), true)
					return $.evolve(next.fields).run(...next.commands)
				},
			})
		},
		ToggledStepFilters: ($) => {
			if (!$.model.showsStepFilters && !hasStepFilter($.model.steps))
				return $.evolve({ showsStepFilters: true })
			// Turning it off clears the filters, so nothing keeps narrowing a step out of sight.
			const next = commit($.props.search, {
				...$.model,
				showsStepFilters: false,
				steps: Arr.map($.model.steps, (step) =>
					step.kind === "event" ? { kind: "event", eventName: step.eventName } : step,
				),
			})
			return $.evolve(next.fields).run(...next.commands)
		},
		SubmittedStepFilter: ($) => {
			const next = commit($.props.search, $.model)
			return $.evolve(next.fields).run(...next.commands)
		},
		PausedTyping: ($, { version }) => {
			if (version !== $.model.typingVersion) return $.model
			const next = commit($.props.search, $.model)
			return $.evolve(next.fields).run(...next.commands)
		},
		PickedKeyBy: ($, { keyBy }) => {
			const next = go($, (search) => ({ ...search, keyBy }), true)
			return $.evolve(next.fields).run(...next.commands)
		},
		PickedWindow: ($, { seconds }) => {
			const next = go($, (search) => ({ ...search, within: seconds }), true)
			return $.evolve(next.fields).run(...next.commands)
		},
		PickedVariant: ($, { variant }) => {
			const next = go($, (search) => ({ ...search, view: variant }), true)
			return $.evolve(next.fields).run(...next.commands)
		},
		PickedDirection: ($, { direction }) => {
			const next = go($, (search) => ({ ...search, direction }), true)
			return $.evolve(next.fields).run(...next.commands)
		},
		PickedDepth: ($, { depth }) => {
			const next = go($, (search) => ({ ...search, depth }), true)
			return $.evolve(next.fields).run(...next.commands)
		},
		PickedBranches: ($, { branches }) => {
			const next = go($, (search) => ({ ...search, branches }), true)
			return $.evolve(next.fields).run(...next.commands)
		},
		PickedTimeRange: ($, { patch }) => {
			const next = go($, (search) => ({ ...search, ...patch }))
			return $.evolve(next.fields).run(...next.commands)
		},
		GotFilterSections: ($, { message }) => {
			const next = updateFilterSections($.model.filterSections, message)
			return $.evolve({ filterSections: next.model }).run(...next.commands)
		},
		ReadRememberedSections: ($, { remembered }) =>
			$.evolve({ filterSections: withRemembered($.model.filterSections, remembered) }),
		GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => [
		Subscription.make("product-analytics-route", searchHref($.props.search), () =>
			Stream.make(ProductAnalyticsMessage.ReadRoute({ search: $.props.search })),
		),
		reportRails(FILTER_RAIL),
	],
	view: (h, model) => {
		const queries = h.queries
		return PageView(
			h,
			{
				search: h.props.search,
				steps: model.steps,
				anchor: model.anchor,
				showsStepFilters: model.showsStepFilters,
				draftsVersion: model.draftsVersion,
				eventsQuery: model.eventsQuery,
				eventsKind: model.eventsKind,
				failedFavicons: model.failedFavicons,
				filterSections: model.filterSections,
				chart: model.chart,
				isReloading: model.isReloading,
				data: dataOf(queries),
				rails: railSheetsOf(h.props, ProductAnalyticsMessage.ClosedRailSheet()),
			},
			AsyncResult.isSuccess(queries.window) ? queries.window.value : null,
			h.props.context.timeZone,
		)
	},
})

export const ProductAnalyticsPage = ProductAnalyticsPageNoDeps.pipe(
	Component.provide([
		ResolveProductAnalyticsWindow.layer,
		GetProductAnalyticsBreakdowns.layer,
		ListProductEventNames.layer,
		GetProductAnalyticsFunnel.layer,
		GetProductAnalyticsFunnelBreakdown.layer,
		ListProductEventAttributeKeys.layer,
		ListProductAnalyticsPages.layer,
		GetProductAnalyticsPaths.layer,
		RefreshProductAnalytics.layer,
		RetryProductAnalytics.layer,
		...appRequestsLayer,
	]),
)
