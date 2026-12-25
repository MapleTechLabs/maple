/** `/` for an engineer: active alerts and the sections this viewer follows. */
import { Component, Mount, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { ChartEnvFields, isChartRuntimeReady, ResolveThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import {
	FAILURE_KEY_SEPARATOR,
	failureKey,
	isSameFailure,
	type LoadFailure,
} from "@maple/views/data/load-failure"
import { presenceOf, type SignalPresences } from "@maple/views/data/signal-presence"
import { RefreshButton } from "@maple/views/kit/RefreshButton"
import { HStack } from "@maple/views/kit/Stack"
import { rowsToAlertIncidentDocuments } from "@maple/web-data/collections/alerts"
import { Number as Num, Array as Arr, Option, Record as Rec, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import { resolveWindow, type TimeWindow } from "../../data/time-range"
import { backoffPollTicks } from "../../data/poll"
import { zoomSearchPatch } from "../../kit/chart-zoom"
import { ENRICHMENT_LOAD_TIMEOUT_MS } from "../../kit/collection-load"
import type { HealthIncident } from "../../kit/service-health"
import { PRESET_VALUES } from "../../kit/time-controls"
import { storageKeyOf } from "../onboarding/model/quick-start-state"
import { AppRoute, hrefOf } from "../../route"
import { HomeSearch } from "../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../app-requests"
import { onIslandEvents } from "../../chrome"
import { nativePageProps } from "../../context"
import { DashboardPage } from "../../kit/DashboardPage"
import { EnvironmentSwitcher, pickedEnvironment } from "../../kit/EnvironmentSwitcher"
import { SignalEmptyState } from "../../kit/SignalEmptyState"
import { TimeControls } from "../../kit/TimeControls"
import { TimeRangePicker, TimeRangePickerEvents } from "../../kit/TimeRangePicker"
import {
	AlertIncidentRows,
	AlertRuleRows,
	AlertRuleStateRows,
	GetHealthSnapshot,
	GetLogVolume,
	GetOverviewFacets,
	GetOverviewSeries,
	GetOverviewUsage,
	GetSetupServices,
	GetThroughputRefinement,
	ListOpenAnomalies,
	type OverviewEntry,
	type OverviewRead,
	ReadOverviewEntry,
	ReadOverviewPresence,
	ReadQuickStart,
	ReadSetupKeys,
	ResolveOverviewClock,
} from "../../queries/overview"
import { FacetsHint as FacetsHintSchema } from "./data"
import type { FacetsHint, OverviewFacets, SetupServiceRow } from "./data"
import {
	ALL_ENVIRONMENTS,
	asData,
	canFetch,
	defaultPreset,
	derivedHint,
	environmentFilter,
	environmentItems,
	type FacetsState,
	facetsReady,
	facetsWindowAt,
	isSameHint,
	likelyState,
	refinementArgs,
	seriesSampling,
	type Search,
	selectedEnvironment,
	timePresetOf,
	usageWindow,
	windowOf,
} from "./derive"
import { HealthList, type HealthInputs, type SliceSearch } from "./Health"
import { StatusLine } from "./Hero"
import {
	CompleteOverviewReloadSpin,
	LoadOverviewChartRuntime,
	OverviewMessage,
	RefreshOverview,
	ResolveSetupPollWindow,
	RetryOverviewReads,
	SaveFacetsHint,
	SaveSetupState,
	SendOverviewTestTrace,
} from "./messages"
import { agentHandoffLayers } from "../onboarding/quick-start/AgentHandoff"
import { CARD_IDS, MetricsGrid, type MetricsHandlers, THEME_TOKENS } from "./Metrics"
import {
	checklistStateOf,
	exploreHref,
	initSetup,
	isMounted,
	isPolling,
	type SetupData,
	setupFailure,
	SetupChecklist,
	SetupModel,
	withStoredState,
} from "./Setup"

import { ReadHome, RecentAgentSessions } from "../../queries/overview-home"
import { ListCostSources, GetCostTimeseries, GetCostTotals } from "../../queries/cost-page"
import { ListCostBudgets } from "../../queries/cost"
import { GithubStatus } from "../../queries/integrations"
import { GetCodeReviewAnalytics, ListCodeReviewReviews, GetPrReviewSettings } from "../../queries/code-review"
import { ReadInfraSource } from "../../queries/infra-overview"
import { ListDeployments } from "../../queries/deployments"
import { ListTopErrors } from "../../queries/analyst-home"
import { GetAnalyticsSummary } from "../../queries/analytics"
import { ExpireUndo, SaveLayout, SaveShown, TrackOverview, trackLayout, trackSuggestion } from "./messages"
import {
	activeSections,
	columnCards,
	columnOf,
	editSections,
	moveSection,
	pinCard,
	withView,
	withOrder,
	type Layout,
	type SectionId,
} from "../../data/overview-layout"

import { ReadInfraSurfaces, RefreshInfraSurfaces } from "../../app-requests"
import {
	HomeModel,
	initHome,
	idleDrag,
	viewerKey,
	homeOf,
	steady,
	wants,
	sourceArgs,
	windowArgs,
	workspaceArgs,
	isSettled,
	isSuggestionSound,
	viewedProps,
	spendArgs,
	reviewsArgs,
} from "./home"
import { Explanation, MoreCards, NotSetUp, OverviewDescription, PageMenu, sections } from "./Customize"
import { Sections, errorTrend } from "./Sections"
import { UsageCards } from "./Usage"
import { QuietPanel, quietOf, reachesLastData, type Quiet } from "./Quiet"
import { toEpochMs } from "@maple/ui/lib/time-format"

export const OverviewProps = nativePageProps({ search: HomeSearch })
export type OverviewProps = typeof OverviewProps.Type

const OverviewModel = Schema.Struct({
	home: HomeModel,
	/** Grows on each return to a parked page: the entry clock and hint are read again. */
	visit: Schema.Number,
	/** The visit `overview_viewed` was sent for, so it goes once per visit. */
	viewedVisit: Schema.NullOr(Schema.Number),
	/** Reloads so far (non-zero stops snapping) and the 600 ms spinner. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	/** The hint this visit stored last; `null` until it stored one (the entry's is the stored one). */
	savedHint: Schema.NullOr(FacetsHintSchema),
	/** One chart Model per card (hover, tooltip), by card id. */
	charts: Schema.Record(Schema.String, Chart.Model),
	...ChartEnvFields,
	/** The setup card, Clerk mode only (`null` self-hosted). */
	setup: Schema.NullOr(SetupModel),
})
type Model = typeof OverviewModel.Type

type QuickStart = NonNullable<SetupModel["state"]>

type Entry = Readonly<{ nowMs: number; isSnapped: boolean; hint: FacetsHint }>

/** The clock the window resolves at: Reload's when it answered (unsnapped), else the entry's. */
const entryOf = (
	entry: AsyncResult.AsyncResult<OverviewEntry>,
	reload: AsyncResult.AsyncResult<number>,
): Entry | null => {
	if (!AsyncResult.isSuccess(entry)) return null
	return AsyncResult.isSuccess(reload)
		? { nowMs: reload.value, isSnapped: false, hint: entry.value.hint }
		: { nowMs: entry.value.nowMs, isSnapped: true, hint: entry.value.hint }
}

const facetNames = (response: {
	readonly data: {
		readonly environments: ReadonlyArray<{ readonly name: string }>
		readonly services: ReadonlyArray<{ readonly name: string }>
	}
}): OverviewFacets => ({
	environments: Arr.map(response.data.environments, (facet) => facet.name),
	services: Arr.map(response.data.services, (facet) => facet.name),
})

/** What every derivation reads: the URL, the clock, the hint and the facets. */
type Resolved = Readonly<{
	entry: Entry
	facetsState: FacetsState
	window: TimeWindow
}>

const searchOf = (props: OverviewProps): Search => props.search

type QueryState = Readonly<{
	props: OverviewProps
	model: Model
	queries: Readonly<{
		entry: AsyncResult.AsyncResult<OverviewEntry>
		reloadClock: AsyncResult.AsyncResult<number>
		facets: AsyncResult.AsyncResult<Parameters<typeof facetNames>[0], LoadFailure>
	}>
}>

const resolve = ({ props, queries }: QueryState): Resolved | null => {
	const entry = entryOf(queries.entry, queries.reloadClock)
	if (entry === null) return null
	const facetsState: FacetsState = {
		search: searchOf(props),
		hint: entry.hint,
		facets: AsyncData.map(asData(queries.facets), facetNames),
	}
	return {
		entry,
		facetsState,
		window: windowOf(facetsState, props.context.timeZone, entry.nowMs, entry.isSnapped),
	}
}

const scopedTo = ({ props }: QueryState, window: TimeWindow, facetsState: FacetsState) => ({
	orgId: props.context.orgId,
	startTime: window.startTime,
	endTime: window.endTime,
	environments: environmentFilter(facetsState),
})

/** The window plus the environment filter, for the gated reads; `undefined` until they may start. */
const scopedArgs = (state: QueryState) => {
	const resolved = resolve(state)
	return resolved === null || !canFetch(resolved.facetsState)
		? undefined
		: scopedTo(state, resolved.window, resolved.facetsState)
}

/** The gated reads' likely args while a first visit waits for its facets; `undefined` otherwise. */
const warmArgs = (state: QueryState) => {
	const resolved = resolve(state)
	const likely = resolved === null ? undefined : likelyState(resolved.facetsState)
	return resolved === null || likely === undefined ? undefined : scopedTo(state, resolved.window, likely)
}

/** The log volume's args: the gated ones plus the pinned namespace. */
const logArgs = ({ props }: QueryState, scoped: ReturnType<typeof scopedArgs>) => {
	const pin = props.context.pinnedNamespace
	return scoped && { ...scoped, namespaces: pin === null ? undefined : [pin] }
}

/** The setup card with its stored quick-start state; `null` self-hosted. */
const setupOf = (model: Model, stored: AsyncResult.AsyncResult<QuickStart>): SetupModel | null =>
	model.setup === null ? null : withStoredState(model.setup, stored)

const isSetupMounted = (
	model: Model,
	queries: Readonly<{ quickStart: AsyncResult.AsyncResult<QuickStart> }>,
) => {
	const setup = setupOf(model, queries.quickStart)
	return setup !== null && isMounted(setup)
}

/** The setup card's last hour: the latest poll's, else the entry's or Reload's. */
const setupWindowOf = (setup: SetupModel, entry: Entry | null, timeZone: string): TimeWindow | null =>
	setup.pollWindow ??
	(entry === null ? null : resolveWindow({ preset: "1h", snap: entry.isSnapped, timeZone }, entry.nowMs))

const infraRead = (id: Parameters<typeof sourceArgs>[0]) => ({
	query: ReadInfraSource,
	args: (s: Parameters<typeof sourceArgs>[1]) => sourceArgs(id, s),
})
const OverviewDef = Html.component({
	name: "OverviewPage",
	props: OverviewProps,
	model: OverviewModel,
	message: OverviewMessage,
	queries: {
		entry: {
			query: ReadOverviewEntry,
			args: ({ props, model }) => ({ orgId: props.context.orgId, visit: model.visit }),
		},
		reloadClock: {
			query: ResolveOverviewClock,
			args: ({ model }) =>
				model.refreshVersion === 0
					? undefined
					: { refreshVersion: model.refreshVersion, visit: model.visit },
		},
		facets: {
			query: GetOverviewFacets,
			args: ({ props, queries }) => {
				if (!AsyncResult.isSuccess(queries.entry)) return undefined
				const window = facetsWindowAt(queries.entry.value.nowMs)
				return { orgId: props.context.orgId, startTime: window.startTime, endTime: window.endTime }
			},
			onChange: () => OverviewMessage.SettledFacets(),
		},
		presence: {
			query: ReadOverviewPresence,
			args: ({ props }) => ({ orgId: props.context.orgId }),
			onChange: () => OverviewMessage.SettledHome(),
		},
		home: {
			query: ReadHome,
			args: ({ props, model }) => {
				const key = viewerKey(props.context)
				return key === null ? undefined : { key, visit: model.visit }
			},
			onChange: () => OverviewMessage.SettledHome(),
		},
		costSources: {
			query: ListCostSources,
			args: (s) => workspaceArgs(s, "cost"),
			onChange: () => OverviewMessage.SettledHome(),
		},
		github: {
			query: GithubStatus,
			args: (s) => workspaceArgs(s, "reviews"),
			onChange: () => OverviewMessage.SettledHome(),
		},
		anomalies: {
			query: ListOpenAnomalies,
			args: (s) => (wants(s, "services") ? { orgId: s.props.context.orgId } : undefined),
		},
		usage: {
			query: GetOverviewUsage,
			args: (state) => {
				if (!wants(state, "telemetry")) return undefined
				const resolved = resolve(state)
				return resolved === null
					? undefined
					: { orgId: state.props.context.orgId, ...usageWindow(resolved.window) }
			},
		},
		snapshot: {
			query: GetHealthSnapshot,
			args: (s) => (wants(s, "services") ? scopedArgs(s) : undefined),
		},
		series: {
			query: GetOverviewSeries,
			args: (s) => (wants(s, "services", "telemetry") ? scopedArgs(s) : undefined),
			// The hint keeps whether it sampled, so the next visit starts the refinement beside it.
			onChange: () => OverviewMessage.SettledFacets(),
		},
		logs: {
			query: GetLogVolume,
			args: (s) => (wants(s, "telemetry") ? logArgs(s, scopedArgs(s)) : undefined),
		},
		// Nothing draws these three: on a first visit they start the likely reads beside the facets, and
		// `snapshot`, `series` and `logs` take the same cache entries over when the facets agree.
		warmSnapshot: {
			query: GetHealthSnapshot,
			args: (s) => (wants(s, "services") ? warmArgs(s) : undefined),
		},
		warmSeries: {
			query: GetOverviewSeries,
			args: (s) => (wants(s, "services", "telemetry") ? warmArgs(s) : undefined),
		},
		warmLogs: {
			query: GetLogVolume,
			args: (s) => (wants(s, "telemetry") ? logArgs(s, warmArgs(s)) : undefined),
		},
		// The exact pre-sampling volume, only while sampling is on over every environment.
		refinement: {
			query: GetThroughputRefinement,
			args: (state) => {
				if (!wants(state, "telemetry")) return undefined
				const resolved = resolve(state)
				return resolved === null
					? undefined
					: refinementArgs(
							scopedArgs(state),
							seriesSampling(state.queries.series),
							resolved.entry.hint,
						)
			},
		},
		incidents: {
			query: AlertIncidentRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: ENRICHMENT_LOAD_TIMEOUT_MS }),
		},
		rules: {
			query: AlertRuleRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: ENRICHMENT_LOAD_TIMEOUT_MS }),
		},
		// Synced beside the rules for the alerts pages; the Overview reads neither field of it.
		ruleStates: { query: AlertRuleStateRows, args: ({ props }) => ({ orgId: props.context.orgId }) },
		totals: { query: GetCostTotals, args: spendArgs },
		spend: {
			query: GetCostTimeseries,
			args: (s) => {
				const args = spendArgs(s)
				return args && { ...args, groupBy: "provider" as const, limit: 3 }
			},
		},
		budgets: {
			query: ListCostBudgets,
			args: (s) =>
				s.props.context.overviewViewer?.budgets && spendArgs(s) && homeOf(s).state.layout.suggestions
					? { orgId: s.props.context.orgId }
					: undefined,
		},
		reviewStats: { query: GetCodeReviewAnalytics, args: reviewsArgs },
		reviews: {
			query: ListCodeReviewReviews,
			args: (s) => {
				const args = reviewsArgs(s)
				return args && { ...args, query: { ...args.query, limit: 3 } }
			},
		},
		reviewSettings: {
			query: GetPrReviewSettings,
			args: (s) =>
				s.props.context.overviewViewer?.reviews &&
				reviewsArgs(s) &&
				homeOf(s).state.layout.suggestions
					? { orgId: s.props.context.orgId }
					: undefined,
		},
		deployments: {
			query: ListDeployments,
			args: (s) => (wants(s, "deployments") ? { orgId: s.props.context.orgId } : undefined),
		},
		errors: { query: ListTopErrors, args: (s) => windowArgs(s, "errors", "24h") },
		web: { query: GetAnalyticsSummary, args: (s) => windowArgs(s, "web", "24h") },
		agents: { query: RecentAgentSessions, args: (s) => windowArgs(s, "agents", "24h") },
		hosts: infraRead("hosts"),
		kubernetes: infraRead("kubernetes"),
		containers: infraRead("containers"),
		aws: infraRead("aws"),
		gcp: infraRead("gcp"),
		cloudflare: infraRead("cloudflare"),
		railway: infraRead("railway"),
		vercel: infraRead("vercel"),
		supabase: infraRead("supabase"),
		planetscale: infraRead("planetscale"),
		quickStart: {
			query: ReadQuickStart,
			args: ({ model }) => (model.setup === null ? undefined : { storageKey: model.setup.storageKey }),
		},
		setupKeys: {
			query: ReadSetupKeys,
			args: ({ props, model, queries }) =>
				isSetupMounted(model, queries) ? { orgId: props.context.orgId } : undefined,
		},
		setupServices: {
			query: GetSetupServices,
			onChange: (result: AsyncResult.AsyncResult<ReadonlyArray<SetupServiceRow>, LoadFailure>) =>
				AsyncResult.isSuccess(result)
					? OverviewMessage.FoundSetupServices({ services: result.value })
					: undefined,
			args: ({ props, model, queries }) => {
				const setup = setupOf(model, queries.quickStart)
				if (setup === null || !isMounted(setup)) return undefined
				const window = setupWindowOf(
					setup,
					entryOf(queries.entry, queries.reloadClock),
					props.context.timeZone,
				)
				return window === null
					? undefined
					: {
							orgId: props.context.orgId,
							...window,
							pinnedNamespace: props.context.pinnedNamespace,
						}
			},
		},
	},
})

export type Queries = Parameters<Parameters<typeof OverviewDef.view>[0]>[0]["queries"]

/** The live incidents as health reads them; `Failure` once the sync failed or stalled. */
const incidentsData = (
	queries: Pick<Queries, "incidents">,
): AsyncData.AsyncData<ReadonlyArray<HealthIncident>, "Unavailable"> => {
	const live = AsyncResult.isSuccess(queries.incidents) ? queries.incidents.value : null
	if (live === null) return AsyncData.Loading()
	if (live._tag === "Unavailable") return AsyncData.Failure({ error: "Unavailable" })
	return AsyncData.Success({
		data: Arr.map(rowsToAlertIncidentDocuments(live.rows), (incident) => ({
			id: incident.id,
			ruleId: incident.ruleId,
			ruleName: incident.ruleName,
			status: incident.status,
			groupKey: incident.groupKey,
			severity: incident.severity,
			signalType: incident.signalType,
		})),
	})
}

/** The enabled alert rules' ids; `Failure` once the sync failed or stalled (no banner). */
const rulesData = (
	queries: Pick<Queries, "rules">,
): AsyncData.AsyncData<ReadonlyArray<string>, "Unavailable"> => {
	const live = AsyncResult.isSuccess(queries.rules) ? queries.rules.value : null
	if (live === null) return AsyncData.Loading()
	if (live._tag === "Unavailable") return AsyncData.Failure({ error: "Unavailable" })
	return AsyncData.Success({
		data: Arr.map(
			Arr.filter(live.rows, (row) => row.enabled),
			(row) => row.id,
		),
	})
}

const setupDataOf = (queries: Queries, setup: SetupModel | null): SetupData => ({
	keys: queries.setupKeys,
	services: servicesData(queries.setupServices, setup?.found ?? null),
	// Presence that cannot say reads as no traces, for the services to correct.
	hasTraces: AsyncResult.isInitial(queries.presence)
		? null
		: presenceOf(asData(queries.presence), "traces").status === "present",
	isPresenceUnknown: presenceOf(asData(queries.presence), "traces").status === "unknown",
})
/** While the setup card waits, what a next visit shows depends on it. */
const isSetupWaiting = ({ model, queries }: Readonly<{ model: Model; queries: Queries }>) => {
	const setup = setupOf(model, queries.quickStart)
	return checklistStateOf(setup, setupDataOf(queries, setup)) === "Waiting"
}

/** A failed poll over services found before keeps them, as a failed refresh keeps its data. */
const servicesData = (
	result: Queries["setupServices"],
	found: ReadonlyArray<SetupServiceRow> | null,
): AsyncData.AsyncData<ReadonlyArray<SetupServiceRow>, LoadFailure> => {
	const data = asData(result)
	return AsyncData.isFailure(data) && found !== null
		? AsyncData.Stale({ error: data.error, data: found })
		: data
}

type HealthReads = Pick<Queries, "snapshot" | "anomalies" | "incidents" | "rules">
const healthInputsOf = (queries: HealthReads): HealthInputs => ({
	snapshot: asData(queries.snapshot),
	anomalies: asData(queries.anomalies),
	incidents: incidentsData(queries),
	rules: rulesData(queries),
})

/** Only the cards drawn from telemetry: an empty window leaves the whole page empty. */
const TELEMETRY_CARDS: ReadonlyArray<string> = ["services", "telemetry"]

/**
 * The window holds no telemetry and nothing else is on the page, so one status card replaces the
 * empty ones. The setup checklist already speaks for a workspace that never sent anything.
 */
const quietPage = (
	home: ReturnType<typeof homeOf>,
	presence: AsyncResult.AsyncResult<SignalPresences, unknown>,
	window: TimeWindow | undefined,
	hasChecklist: boolean,
): Quiet | null => {
	if (!home.ready || !home.isRanked || window === undefined) return null
	if (!Arr.every(home.order, (id) => TELEMETRY_CARDS.includes(id))) return null
	const quiet = quietOf(
		AsyncResult.isSuccess(presence) ? presence.value : null,
		toEpochMs(window.startTime),
	)
	return quiet?._tag === "Never" && hasChecklist ? null : quiet
}

/** Where a move left a card, counted in its own column: a move never leaves it. */
const movedTo = (order: ReadonlyArray<SectionId>, id: SectionId) => {
	const cards = columnCards(order, id)
	return `Moved ${sections[id][0]} to position ${Num.increment(cards.indexOf(id))} of ${cards.length}`
}

const navigateTo = (search: Search) =>
	Navigate.make({ url: hrefOf(AppRoute.Home({ search })), isReplace: false })

/** The page-level reads that failed. The status line names the first; its Try again asks them all. */
const pageFailures = (
	queries: Queries,
	model: Model,
	hasFilters: boolean,
): ReadonlyArray<Readonly<{ failure: LoadFailure; title: string }>> => {
	const facets = hasFilters ? Option.getOrUndefined(AsyncData.getError(asData(queries.facets))) : undefined
	const current = setupOf(model, queries.quickStart)
	const setup = current === null ? undefined : setupFailure(current, setupDataOf(queries, current))
	if (facets !== undefined && setup !== undefined && isSameFailure(facets, setup))
		return [{ failure: facets, title: "Couldn't load the overview" }]
	return [
		...(facets === undefined ? [] : [{ failure: facets, title: "Couldn't load environments" }]),
		...(setup === undefined ? [] : [{ failure: setup, title: "Couldn't check for your app's data" }]),
	]
}

/** The reads that failed, which the page strip's Try again asks again. */
const failedReads = (queries: Queries): ReadonlyArray<OverviewRead> => {
	const reads: ReadonlyArray<readonly [OverviewRead, AsyncResult.AsyncResult<unknown, unknown>]> = [
		["Snapshot", queries.snapshot],
		["Anomalies", queries.anomalies],
		["Usage", queries.usage],
		["Overview", queries.series],
		["LogVolume", queries.logs],
		["Refinement", queries.refinement],
	]
	return Arr.flatMap(reads, ([read, result]) => (AsyncResult.isFailure(result) ? [read] : []))
}

/** Read again on a return to a parked page: the open-anomaly key never changes, and presence may have. */
const REVIVE_READS: ReadonlyArray<OverviewRead> = ["Anomalies", "Presence"]

const initCharts = () => Rec.fromEntries(Arr.map(CARD_IDS, (id) => [id, Chart.init()]))

type H = Html.H<OverviewMessage>

/** The header: the environment select, then the time range controls, in one row. */
const HeaderActions = (
	h: H,
	props: OverviewProps,
	resolved: Resolved | null,
	isReloading: boolean,
	facetsState: FacetsState,
	/** The page menu, kept in the controls' row so it never wraps to a line of its own. */
	menu: ReturnType<typeof PageMenu>,
) => {
	const search = searchOf(props)
	const preset = defaultPreset(facetsState)
	const controls = TimeControls(h, {
		search,
		defaultPreset: preset,
		window: resolved?.window ?? null,
		timeZone: props.context.timeZone,
		onReset: OverviewMessage.ClickedResetTimeRange(),
		onReload: OverviewMessage.ClickedReload(),
		isReloading,
		trigger: (label) =>
			TimeRangePicker(h, {
				props: {
					id: "overview-time-range",
					label,
					selectedPreset:
						search.timePreset ?? (search.startTime === undefined ? preset : undefined),
					presets: PRESET_VALUES,
				},
				onEmit: (event) =>
					TimeRangePickerEvents.match(event, {
						PickedRange: ({ patch }) => OverviewMessage.PickedTimeRange({ patch }),
						RejectedRange: () => OverviewMessage.RejectedTimeRange(),
					}),
			}),
	})
	return EnvironmentSwitcher(h, {
		id: "overview-environment",
		ariaLabel: "Environment",
		value: selectedEnvironment(facetsState),
		entries: environmentItems(facetsState),
		onPick: (value) => OverviewMessage.PickedEnvironment({ value }),
		toView: (parts) => HStack(h, { gap: "2" }).children(...parts, controls, menu),
	})
}

/** A layout change as the model holds it until the stored copy is read again. */
const stored = (home: HomeModel, key: string, layout: Layout, patch: Partial<HomeModel> = {}): HomeModel => ({
	...home,
	...idleDrag,
	removed: null,
	arrived: null,
	returned: null,
	saved: { key, layout },
	...patch,
})

/** The status line, built again only when an alert read or the failure it names changes. */
const PageStatus = (
	h: H,
	incidents: Queries["incidents"],
	rules: Queries["rules"],
	hasSmartAlerts: boolean,
	failure: LoadFailure | undefined,
	title: string,
) =>
	StatusLine(h, {
		incidents: incidentsData({ incidents }),
		rules: rulesData({ rules }),
		hasSmartAlerts,
		failure:
			failure === undefined ? null : { failure, title, onRetry: OverviewMessage.ClickedRetryPage() },
	})

/** The Services card's body, built again only when a read or the slice it draws changes. */
const ServicesBody = (
	h: H,
	sort: string,
	rows: number,
	snapshot: Queries["snapshot"],
	anomalies: Queries["anomalies"],
	incidents: Queries["incidents"],
	rules: Queries["rules"],
	series: Queries["series"],
	signals: Queries["presence"],
	startTime: string | undefined,
	endTime: string | undefined,
	timePreset: string,
	environment: string | undefined,
	nowMs: number,
	timeZone: string,
) => {
	const presence = presenceOf(asData(signals), "traces")
	return HealthList(h, {
		inputs: healthInputsOf({ snapshot, anomalies, incidents, rules }),
		trend: errorTrend(h, series),
		slice: {
			startTime,
			endTime,
			timePreset,
			environments: Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(environment), (name) => [name]),
			),
		},
		nowMs,
		emptyState: SignalEmptyState(h, {
			signal: "traces",
			noun: "services",
			guideDocs: "services",
			presence,
			nowMs,
			timeZone,
			className: "py-8",
		}),
		isNeverReceived: presence.status === "absent",
		sort,
		rows,
		onRetry: OverviewMessage.ClickedReload(),
	})
}

const METRICS_HANDLERS: MetricsHandlers<OverviewMessage> = {
	onRetry: (target) => OverviewMessage.ClickedRetry({ target }),
	onChart: (chartId, message) => OverviewMessage.GotChartMessage({ chartId, message }),
	onLinkedCursor: (message) =>
		LinkedCursorMessage.match(message, {
			CompletedMountLinkedCursor: () => OverviewMessage.CompletedMountLinkedCursor(),
			SelectedChartRange: (range) => OverviewMessage.SelectedChartRange(range),
		}),
}
const NO_COLORS = {}

const NO_HINT: FacetsHint = { environment: null, preset: "24h", seen: false }

export const OperatorOverviewNoDeps = OverviewDef.make({
	init: ($) => {
		const setup = $.props.context.requiresSession
			? initSetup(storageKeyOf(Option.some($.props.context.orgId)))
			: null
		const next = $.set({
			home: initHome,
			visit: 0,
			viewedVisit: null,
			refreshVersion: 0,
			isReloading: false,
			savedHint: null,
			charts: initCharts(),
			chartRuntime: { _tag: "Loading" },
			themeColors: null,
			setup,
		}).run(LoadOverviewChartRuntime())
		return $.props.context.overviewViewer?.telemetry && $.props.media.isMobile
			? next.run(ReadInfraSurfaces.make({}))
			: next
	},
	update: {
		EditedSection: ($, { id, action }) => {
			const { key, state, order, allowed } = homeOf($)
			const next = editSections(order, id, action)
			if (key === null || next === order) return $.model
			const layout = withOrder(state.layout, allowed, next)
			const title = sections[id][0]
			if (action !== "remove")
				return $.evolve({
					home: stored($.model.home, key, layout, {
						arrived: action === "add" ? id : null,
						announcement: action === "add" ? `Added ${title}` : movedTo(next, id),
					}),
				})
					.run(SaveLayout.make({ key, layout }))
					.run(trackLayout({ action, card: id, position: Num.increment(next.indexOf(id)) }))
			const undoVersion = Num.increment($.model.home.undoVersion)
			return $.evolve({
				home: stored($.model.home, key, layout, {
					removed: {
						id,
						index: order.indexOf(id),
						previous: state.layout,
						shown: $.model.home.shown,
					},
					undoVersion,
					announcement: `Removed ${title}`,
				}),
			})
				.run(SaveLayout.make({ key, layout }))
				.run(trackLayout({ action, card: id, position: Num.increment(order.indexOf(id)) }))
				.run(ExpireUndo.make({ version: undoVersion }))
		},
		PickedCardView: ($, { id, view }) => {
			const { key, state } = homeOf($)
			if (key === null) return $.model
			const layout = withView(state.layout, id, view)
			return $.evolve({ home: stored($.model.home, key, layout) })
				.run(SaveLayout.make({ key, layout }))
				.run(trackLayout({ action: "view", card: id, view }))
		},
		UndidRemove: ($) => {
			const { key, state, order, available, allowed } = homeOf($)
			const removed = $.model.home.removed
			if (key === null || removed === null) return $.model
			const previous = removed.previous
			const id = removed.id
			// An automatic layout is ranked again; a card that no longer ranks is pinned where it was.
			const isLost =
				id !== null &&
				!activeSections({ ...state, layout: previous }, available, allowed).includes(id)
			const layout =
				isLost && id !== null
					? withOrder(previous, allowed, pinCard(order, id, removed.index))
					: previous
			return $.evolve({
				home: stored($.model.home, key, layout, {
					arrived: removed.id,
					shown: removed.shown,
					announcement:
						removed.id === null ? "Restored your layout" : `Restored ${sections[removed.id][0]}`,
				}),
			})
				.run(SaveLayout.make({ key, layout }))
				.run(trackLayout({ action: "undo", card: removed.id ?? "layout" }))
		},
		ExpiredUndo: ($, { version }) =>
			version === $.model.home.undoVersion && $.model.home.removed !== null
				? $.evolve({ home: { ...$.model.home, removed: null } })
				: $.model,
		StartedCardDrag: ($, { id }) => $.evolve({ home: { ...$.model.home, dragging: id, drop: null } }),
		DraggedOverCard: ($, { id, after }) => {
			const { dragging, drop } = $.model.home
			// A card from another window carries no drag of this page's.
			if (dragging === null || dragging === id || columnOf(dragging) !== columnOf(id)) return $.model
			const cards = columnCards(homeOf($).order, id)
			const from = cards.indexOf(dragging)
			const to = cards.indexOf(id)
			// On a neighbour only one side moves the card, so all of the neighbour is that side.
			const side = to === Num.increment(from) ? true : to === Num.decrement(from) ? false : after
			if (drop?.id === id && drop.after === side) return $.model
			return $.evolve({ home: { ...$.model.home, drop: { id, after: side } } })
		},
		LeftCard: ($, { id }) =>
			$.model.home.drop?.id === id ? $.evolve({ home: { ...$.model.home, drop: null } }) : $.model,
		DroppedCard: ($, { target }) => {
			const { dragging, drop } = $.model.home
			const { key, state, order, allowed } = homeOf($)
			const next =
				dragging === null
					? order
					: moveSection(order, dragging, target, drop?.id === target && drop.after)
			if (key === null || dragging === null || next === order)
				return $.evolve({ home: { ...$.model.home, ...idleDrag } })
			const layout = withOrder(state.layout, allowed, next)
			return $.evolve({
				home: stored($.model.home, key, layout, {
					announcement: movedTo(next, dragging),
				}),
			})
				.run(SaveLayout.make({ key, layout }))
				.run(
					trackLayout({
						action: "drag",
						card: dragging,
						position: Num.increment(next.indexOf(dragging)),
					}),
				)
		},
		EndedCardDrag: ($) =>
			$.model.home.dragging === null && $.model.home.drop === null
				? $.model
				: $.evolve({ home: { ...$.model.home, ...idleDrag } }),
		RestoredDefaults: ($) => {
			const { key, state, isArranged, isWhole, suggested } = homeOf($)
			// Over the suggested cards a reset would only drop an order kept for when access returns.
			if (key === null || !isArranged) return $.model
			const { dismissed, suggestions } = state.layout
			const layout = { order: null, dismissed, suggestions }
			const undoVersion = Num.increment($.model.home.undoVersion)
			const reset = $.evolve({
				home: stored($.model.home, key, layout, {
					// Asked for, so this one time the ranking on screen is today's, once it is whole.
					shown: isWhole ? suggested : [],
					removed: { id: null, index: 0, previous: state.layout, shown: $.model.home.shown },
					undoVersion,
					announcement: "Back to the suggested layout",
				}),
			})
				.run(SaveLayout.make({ key, layout }))
				.run(trackLayout({ action: "reset", card: "layout" }))
				.run(ExpireUndo.make({ version: undoVersion }))
			// No ranking is kept while the setup card waits, so the one from before the reset has to go.
			return isSetupWaiting($) ? reset.run(SaveShown.make({ key, shown: [] })) : reset
		},
		RestoredSuggestions: ($) => {
			const { key, ready, state } = homeOf($)
			if (key === null || !ready) return $.model
			const layout = { ...state.layout, dismissed: [] }
			return $.evolve({ home: stored($.model.home, key, layout, { snoozed: false }) })
				.run(SaveLayout.make({ key, layout }))
				.run(trackSuggestion({ action: "restored" }))
		},
		ToggledSuggestions: ($) => {
			const { key, ready, state } = homeOf($)
			// The menu shows before the stored layout is read, and a write now would replace it.
			if (key === null || !ready) return $.model
			const layout = { ...state.layout, suggestions: !state.layout.suggestions }
			return $.evolve({ home: stored($.model.home, key, layout, { preview: null }) })
				.run(SaveLayout.make({ key, layout }))
				.run(trackSuggestion({ action: layout.suggestions ? "turned_on" : "turned_off" }))
		},
		ToggledExplanation: ($) =>
			$.evolve({ home: { ...$.model.home, explaining: !$.model.home.explaining } }),
		PreviewedIdea: ($, { idea }) => {
			const next = $.evolve({
				home: {
					...$.model.home,
					preview: idea,
					returned: idea === null ? $.model.home.preview : null,
				},
			})
			return idea === null ? next : next.run(trackSuggestion({ action: "previewed", idea }))
		},
		LostPreview: ($) => $.evolve({ home: { ...$.model.home, preview: null, returned: null } }),
		ChangedBudgetPercent: ($, { percent }) =>
			$.evolve({ home: { ...$.model.home, budgetPercent: percent } }),
		DismissedIdea: ($, { idea }) => {
			const { key, state } = homeOf($)
			if (key === null) return $.model
			const layout = { ...state.layout, dismissed: Arr.dedupe([...state.layout.dismissed, idea]) }
			return $.evolve({
				home: stored($.model.home, key, layout, { snoozed: true, preview: null }),
			})
				.run(SaveLayout.make({ key, layout }))
				.run(trackSuggestion({ action: "dismissed", idea }))
		},
		StoredLayout: ($, { ok }) => {
			const next =
				$.model.home.isUnsaved === !ok ? $ : $.evolve({ home: { ...$.model.home, isUnsaved: !ok } })
			return ok
				? next.model
				: next.run(
						ShowToast.make({
							type: "error",
							title: "Couldn't save overview on this device",
							description: "Your changes only apply to this visit.",
						}),
					)
		},

		CompletedLoadChartRuntime: ($) => $.evolve({ chartRuntime: { _tag: "Ready" } }),
		FailedLoadChartRuntime: ($, { reason }) => $.evolve({ chartRuntime: { _tag: "Failed", reason } }),
		ResolvedThemeColors: ($, { colors }) => $.evolve({ themeColors: colors }),
		CompletedMountLinkedCursor: ($) => $.model,
		SelectedChartRange: ($, range) =>
			$.run(navigateTo({ ...searchOf($.props), ...zoomSearchPatch(range) })),
		GotChartMessage: ($, { chartId, message }) => {
			const chart = $.model.charts[chartId]
			return chart === undefined
				? $.model
				: $.evolve({ charts: { ...$.model.charts, [chartId]: Chart.update(chart, message) } })
		},
		SettledFacets: ($) => {
			const resolved = resolve($)
			if (resolved === null || !facetsReady(resolved.facetsState)) return $.model
			const stored = $.model.savedHint ?? resolved.entry.hint
			const hasSampling = Option.getOrElse(
				seriesSampling($.queries.series),
				() => stored.hasSampling ?? false,
			)
			const hint = derivedHint(resolved.facetsState, hasSampling)
			return isSameHint(hint, stored)
				? $.model
				: $.evolve({ savedHint: hint }).run(
						SaveFacetsHint.make({ orgId: $.props.context.orgId, hint }),
					)
		},
		CompletedSaveFacetsHint: ($) => $.model,
		SettledHome: ($) =>
			$.model.viewedVisit === $.model.visit || !isSettled($)
				? $.model
				: $.evolve({ viewedVisit: $.model.visit }).run(
						TrackOverview.make({
							event: "overview_viewed",
							props: viewedProps(homeOf($), $.props.context),
						}),
					),
		RankedCards: ($) => {
			const { key, order, state, suggested } = homeOf($)
			if (key === null) return $.model
			const isAutomatic = state.layout.order === null
			const next =
				isAutomatic && ($.model.home.shown ?? []).length === 0
					? $.evolve({ home: { ...$.model.home, shown: order } })
					: $
			return isSetupWaiting($) ? next.model : next.run(SaveShown.make({ key, shown: suggested }))
		},
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			const reloaded = $.evolve({
				refreshVersion,
				isReloading: true,
				setup: $.model.setup === null ? null : { ...$.model.setup, state: null, pollWindow: null },
			})
				.run(RefreshOverview.make({}))
				.run(CompleteOverviewReloadSpin.make({ version: refreshVersion }))
			// A phone hides the failure's own Try again while a rule fires, so Reload covers it.
			const asked = AsyncResult.isFailure($.queries.facets)
				? reloaded.run(RetryOverviewReads.make({ reads: [], facets: true }))
				: reloaded
			// The shell owns which infrastructure sources exist; the reads above only cover their detail.
			return $.props.context.infra === null ? asked : asked.run(RefreshInfraSurfaces.make({}))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedRetry: ($, { target }) => $.run(RetryOverviewReads.make({ reads: [target], facets: false })),
		ClickedRetryPage: ($) => {
			const retried = $.run(
				RetryOverviewReads.make({
					reads: failedReads($.queries),
					facets: AsyncResult.isFailure($.queries.facets),
				}),
			)
			// One strip can stand for a setup failure too; its own poll is the setup card's retry.
			const setup = setupOf($.model, $.queries.quickStart)
			return setup !== null && setupFailure(setup, setupDataOf($.queries, setup)) !== undefined
				? retried.run(ResolveSetupPollWindow.make({ timeZone: $.props.context.timeZone }))
				: retried
		},
		ClickedResetTimeRange: ($) =>
			$.run(
				navigateTo({
					...searchOf($.props),
					startTime: undefined,
					endTime: undefined,
					timePreset: undefined,
				}),
			),
		PickedTimeRange: ($, { patch }) => $.run(navigateTo({ ...searchOf($.props), ...patch })),
		RejectedTimeRange: ($) => $.model,
		PickedEnvironment: ($, { value }) =>
			$.run(
				navigateTo({
					...searchOf($.props),
					environment: pickedEnvironment(value, ALL_ENVIRONMENTS, false),
				}),
			),
		Revived: ($) => {
			const isRuntimeFailed = $.model.chartRuntime._tag === "Failed"
			const revived = $.evolve({
				visit: Num.increment($.model.visit),
				// A timer from before the page was parked must not match the next removal's Undo.
				// A return is the next visit, so it opens on the ranking the last one ended with; one a
				// failed probe left a card out of does not replace what was on screen.
				home: {
					...initHome,
					undoVersion: $.model.home.undoVersion,
					shown: isSuggestionSound($) ? homeOf($).suggested : $.model.home.shown,
				},
				refreshVersion: 0,
				isReloading: false,
				charts: initCharts(),
				chartRuntime: isRuntimeFailed ? { _tag: "Loading" } : $.model.chartRuntime,
				setup: $.model.setup === null ? null : { ...$.model.setup, state: null, pollWindow: null },
			})
				// The open-anomaly counts' key never changes, so entry alone would keep the parked counts.
				.run(
					RetryOverviewReads.make({
						reads: Arr.dedupe([...failedReads($.queries), ...REVIVE_READS]),
						facets: AsyncResult.isFailure($.queries.facets),
					}),
				)
			return isRuntimeFailed ? revived.run(LoadOverviewChartRuntime()) : revived
		},
		CompletedSaveSetupState: ($) => $.model,
		ClickedToggleSetup: ($) => {
			const next = changedSetup(setupOf($.model, $.queries.quickStart), (state) => ({
				...state,
				checklistExpanded: !state.checklistExpanded,
			}))
			return next === null ? $.model : $.evolve({ setup: next.setup }).run(next.save)
		},
		ClickedDismissSetup: ($) => {
			const next = changedSetup(setupOf($.model, $.queries.quickStart), (state) => ({
				...state,
				checklistDismissed: true,
			}))
			return next === null
				? $.model
				: $.evolve({ setup: next.setup })
						.run(next.save)
						.run(
							ShowToast.make({
								type: "success",
								title: "Setup checklist hidden. You can reset it from settings later",
								description: "",
							}),
						)
		},
		ClickedDismissCelebration: ($) => {
			const next = changedSetup(setupOf($.model, $.queries.quickStart), (state) => ({
				...state,
				checklistDismissed: true,
			}))
			return next === null ? $.model : $.evolve({ setup: next.setup }).run(next.save)
		},
		ClickedExploreTraces: ($) => {
			const next = changedSetup(setupOf($.model, $.queries.quickStart), (state) => ({
				...state,
				checklistDismissed: true,
			}))
			const explore = Navigate.make({
				url: exploreHref(setupDataOf($.queries, $.model.setup)),
				isReplace: false,
			})
			return next === null
				? $.run(explore)
				: $.evolve({ setup: next.setup }).run(next.save).run(explore)
		},
		ClickedFramework: ($, { framework }) => {
			const next = changedSetup(setupOf($.model, $.queries.quickStart), (state) => ({
				...state,
				selectedFramework: framework,
			}))
			return next === null ? $.model : $.evolve({ setup: next.setup }).run(next.save)
		},
		ClickedRevealPrivateKey: ($) =>
			$.model.setup === null
				? $.model
				: $.evolve({
						setup: { ...$.model.setup, isPrivateKeyVisible: !$.model.setup.isPrivateKeyVisible },
					}),
		PickedSetupTab: ($, { value }) =>
			$.model.setup === null ? $.model : $.evolve({ setup: { ...$.model.setup, setupTab: value } }),
		PickedPackageTab: ($, { value }) =>
			$.model.setup === null ? $.model : $.evolve({ setup: { ...$.model.setup, packageTab: value } }),
		ClickedSendTestTrace: ($, { apiKey }) =>
			$.model.setup === null || $.model.setup.testTrace._tag === "Sending"
				? $.model
				: $.evolve({ setup: { ...$.model.setup, testTrace: { _tag: "Sending" } } }).run(
						SendOverviewTestTrace.make({ apiKey }),
					),
		SucceededSendTestTrace: ($) =>
			$.model.setup === null
				? $.model
				: $.evolve({ setup: { ...$.model.setup, testTrace: { _tag: "Sent" } } }),
		FailedSendTestTrace: ($, { message }) =>
			$.model.setup === null
				? $.model
				: $.evolve({ setup: { ...$.model.setup, testTrace: { _tag: "Failed", message } } }),
		// A tick during a slow read waits for it: a new window would drop its answer.
		TickedSetupPoll: ($) =>
			!isSetupMounted($.model, $.queries) || $.queries.setupServices.waiting
				? $.model
				: $.run(ResolveSetupPollWindow.make({ timeZone: $.props.context.timeZone })),
		FoundSetupServices: ($, { services }) =>
			$.model.setup === null ? $.model : $.evolve({ setup: { ...$.model.setup, found: services } }),
		ResolvedSetupPollWindow: ($, { window }) =>
			$.model.setup === null ? $.model : $.evolve({ setup: { ...$.model.setup, pollWindow: window } }),
	},
	subscriptions: ($) => {
		const setup = setupOf($.model, $.queries.quickStart)
		const polls = setup !== null && isPolling(setup, setupDataOf($.queries, setup))
		return [
			onIslandEvents<OverviewMessage>({ revived: () => OverviewMessage.Revived() }),
			// Infrastructure presence arrives as a prop, so no read's `onChange` says when it is in.
			Subscription.make(
				"ranked-cards",
				// Once the setup card stops waiting, the same ranking counts anew: only then is it kept.
				isSuggestionSound($)
					? `${isSetupWaiting($) ? "waiting" : "settled"}:${Arr.join(homeOf($).suggested, ",")}`
					: "",
				(ranking) => (ranking === "" ? Stream.empty : Stream.succeed(OverviewMessage.RankedCards())),
			),
			// Waits for the first real service: every 15 s for five minutes, then every minute.
			Subscription.make("setup-poll", polls, (isOn) =>
				isOn
					? backoffPollTicks("15 seconds", SETUP_FAST_POLLS, "1 minute").pipe(
							Stream.map(() => OverviewMessage.TickedSetupPoll()),
						)
					: Stream.empty,
			),
		]
	},
	view: (h, model) => {
		const { props, queries } = h
		const resolved = resolve({ props, model, queries })
		const facetsState: FacetsState = resolved?.facetsState ?? {
			search: searchOf(props),
			hint: NO_HINT,
			facets: AsyncData.Loading(),
		}
		const timeZone = props.context.timeZone
		const nowMs = resolved?.entry.nowMs ?? 0
		const environments = environmentFilter(facetsState)
		const slice: SliceSearch = {
			startTime: resolved?.window.startTime,
			endTime: resolved?.window.endTime,
			timePreset: timePresetOf(facetsState),
			environments,
		}
		const home = homeOf({ props, model, queries })
		// Assumed until the cards are known: most orders hold a filtered card, and the controls stay put.
		const hasFilters =
			!home.isRanked || home.order.includes("services") || home.order.includes("telemetry")
		const menu = PageMenu(h, home)
		const failures = pageFailures(queries, model, hasFilters)
		const named = Arr.take(failures, 1)
		const pageFailureKeys = Arr.join(
			// Only the one the status line names is explained there; a card says any other itself.
			Arr.map(named, ({ failure }) => failureKey(failure)),
			FAILURE_KEY_SEPARATOR,
		)
		const isExplained = (failure: LoadFailure) =>
			Arr.some(named, (page) => isSameFailure(page.failure, failure))
		const setup = setupOf(model, queries.quickStart)
		const setupData = setupDataOf(queries, setup)
		const checklistState = checklistStateOf(setup, setupData)
		const isTelemetryOnly = Arr.every(home.order, (id) => TELEMETRY_CARDS.includes(id))
		// The setup card and the quiet panel would push or replace the cards, so those wait on them.
		// Only for the first look: a later poll or reload that fails again must not hide them.
		const isFirstLook = model.refreshVersion === 0 && (setup?.pollWindow ?? null) === null
		const isHeld =
			home.key !== null &&
			(!home.ready ||
				(isFirstLook && checklistState === "Undecided") ||
				(isTelemetryOnly && AsyncResult.isInitial(queries.presence)))
		const isShown = home.key === null || (home.isRanked && !isHeld)
		const checklist = isShown ? SetupChecklist(h, setup, setupData) : null
		const quiet = isHeld ? null : quietPage(home, queries.presence, resolved?.window, checklist !== null)
		const widerHref =
			quiet?._tag === "Stopped" && reachesLastData(quiet.lastSeenMs, nowMs)
				? hrefOf(
						AppRoute.Home({
							search: {
								...searchOf(props),
								startTime: undefined,
								endTime: undefined,
								timePreset: "1mo",
							},
						}),
					)
				: null
		return h.div
			.class("contents")
			.onMount(
				ResolveThemeColors({ tokens: THEME_TOKENS }).pipe(
					Mount.map(({ colors }) => OverviewMessage.ResolvedThemeColors({ colors })),
				),
			)
			.children(
				DashboardPage(
					h,
					{
						title: "Overview",
						gap: "md",
						scrollClassName: "pt-0",
						// An empty window has no sections to explain. The line and the controls stay, so nothing moves.
						description:
							quiet === null
								? OverviewDescription(h, model.home, home, hasFilters)
								: h.span.class("grid *:col-start-1 *:row-start-1").children(
										h.span.children(
											quiet._tag === "Never"
												? "This page fills in once telemetry arrives."
												: "No telemetry in this window.",
										),
										// Unseen, it keeps the lines it took while the page loaded.
										h.span
											.attrs({ class: "invisible", inert: "" })
											.children(OverviewDescription(h, model.home, home, hasFilters)),
									),
						actions: hasFilters
							? HeaderActions(h, props, resolved, model.isReloading, facetsState, menu)
							: HStack(h, { gap: "2" }).children(
									RefreshButton(h, {
										onRefresh: OverviewMessage.ClickedReload(),
										isPending: model.isReloading,
										label: "Reload",
									}),
									menu,
								),
					},
					[
						h.lazy(
							PageStatus,
							steady(queries.incidents),
							steady(queries.rules),
							props.context.hasSmartAlerts === true,
							failures[0]?.failure,
							failures[0]?.title ?? "",
						),
						checklist,
						Explanation(h, model.home, home),
						quiet !== null
							? QuietPanel(h, quiet, { nowMs, timeZone }, widerHref)
							: Sections(
									h,
									home,
									model.home,
									queries,
									props.context,
									nowMs,
									slice,
									spendArgs({ props, model, queries })?.startTime,
									isHeld,
									(sort, rows) =>
										h.lazy(
											ServicesBody,
											sort,
											rows,
											steady(queries.snapshot),
											steady(queries.anomalies),
											steady(queries.incidents),
											steady(queries.rules),
											steady(queries.series),
											steady(queries.presence),
											slice.startTime,
											slice.endTime,
											slice.timePreset,
											environments?.[0],
											nowMs,
											timeZone,
										),
									() =>
										h.div.children(
											UsageCards(h, asData(queries.usage), isExplained),
											MetricsGrid(h, {
												reads: {
													overviewSeries: steady(queries.series),
													logSeries: steady(queries.logs),
													refinement: steady(queries.refinement),
													presence: steady(queries.presence),
												},
												charts: model.charts,
												context: {
													colors: model.themeColors ?? NO_COLORS,
													isChartReady:
														model.themeColors !== null &&
														isChartRuntimeReady(model.chartRuntime),
													timeZone,
													nowMs,
													useRefinement: environments === undefined,
													pageFailureKeys,
												},
												handlers: METRICS_HANDLERS,
											}),
										),
								),
						// Both lists shrink and grow with the probes, so they wait for the last of them.
						isShown && home.ready && home.isProbed && quiet === null
							? MoreCards(h, home, model.home.removed?.id ?? null)
							: null,
						isShown && home.ready && home.isProbed ? NotSetUp(h, home, props.context) : null,
					],
				),
			)
	},
})

/** Five minutes of 15 s polls before the setup card slows to one a minute. */
const SETUP_FAST_POLLS = 20

/** The setup card after `change` to its quick-start state, and the write that stores it; `null` before the state was read. */
const changedSetup = (setup: SetupModel | null, change: (state: QuickStart) => QuickStart) => {
	if (setup === null || setup.state === null) return null
	const state = change(setup.state)
	return { setup: { ...setup, state }, save: SaveSetupState.make({ storageKey: setup.storageKey, state }) }
}

export const OperatorOverview = OperatorOverviewNoDeps.pipe(
	Component.provide([
		ReadHome.layer,
		RecentAgentSessions.layer,
		ListCostSources.layer,
		GetCostTimeseries.layer,
		GetCostTotals.layer,
		ListCostBudgets.layer,
		GithubStatus.layer,
		GetCodeReviewAnalytics.layer,
		ListCodeReviewReviews.layer,
		GetPrReviewSettings.layer,
		ReadInfraSource.layer,
		ListDeployments.layer,
		ListTopErrors.layer,
		GetAnalyticsSummary.layer,
		SaveLayout.layer,
		SaveShown.layer,
		TrackOverview.layer,
		ReadOverviewEntry.layer,
		ResolveOverviewClock.layer,
		GetOverviewFacets.layer,
		ListOpenAnomalies.layer,
		GetOverviewUsage.layer,
		GetHealthSnapshot.layer,
		GetOverviewSeries.layer,
		GetLogVolume.layer,
		GetThroughputRefinement.layer,
		AlertIncidentRows.layer,
		AlertRuleRows.layer,
		AlertRuleStateRows.layer,
		ReadOverviewPresence.layer,
		ReadQuickStart.layer,
		ReadSetupKeys.layer,
		GetSetupServices.layer,
		RefreshOverview.layer,
		RetryOverviewReads.layer,
		SaveSetupState.layer,
		SendOverviewTestTrace.layer,
		...agentHandoffLayers,
		...appRequestsLayer,
	]),
)
