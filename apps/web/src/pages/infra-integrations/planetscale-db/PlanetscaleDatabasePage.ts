// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/planetscale/$dbName`: one database's branches; a new database is a new instance. */
import { Command, Component, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import * as Chart from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import {
	FilterSectionsMessage,
	FilterSectionsModel,
	initFilterSections,
	ReadRememberedFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { Icon } from "@maple/views/kit/Icon"
import { RemovableChip } from "@maple/views/kit/RemovableChip"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { HStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { absenceReason } from "../model/planetscale/branch-selection"
import type {
	BranchStat,
	DatabaseList,
	EventEntry,
	PlanetscaleStatus as Status,
	QueryInsights,
	TimeseriesRow,
} from "../model/planetscale/data"
import { activeFilterChips, applyBranchFilters, toggleFilterValue } from "../model/planetscale/filters"
import { derivePlanetScaleSetup, metricsCollectionFailing } from "../model/planetscale/setup-steps"
import { PROVIDERS } from "../../../kit/providers"
import { nextSort, type Sort, sortStateOf } from "../../../kit/table-sort"
import { AppRoute, hrefOf } from "../../../route"
import { InfraPlanetscaleDatabaseSearch } from "../../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportRails, reportSource } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { HeroChip, PageHeroParts } from "../../../kit/InfraDetailParts"
import { SectionHeading } from "../../../kit/SectionHeading"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { FILTER_RAIL } from "../../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ResolveInfraWindow } from "../../../queries/infra"
import { PlanetscaleDatabases, PlanetscaleStatus } from "../../../queries/integrations"
import {
	ListPlanetscaleBranchStats,
	ListPlanetscaleEvents,
	ReadPlanetscaleQueryInsights,
	ReadPlanetscaleTimeseries,
	RefreshPlanetscaleDatabase,
	RetryPlanetscaleBranchStats,
	RetryPlanetscaleTimeseries,
} from "../../../queries/planetscale"
import {
	FrameControls,
	FrameFields,
	initFrame,
	pickedSearch,
	reloadSpin,
	resetSearch,
	windowArgs,
	windowOf,
} from "../../infra/kit/Frame"
import { valueOf } from "../../infra/kit/results"
import {
	BRANCH_ABSENCE_COPY,
	MetricsNotice,
	PlanetscaleConnectCta,
	RevokedNotice,
	SetupState,
} from "../planetscale-kit/Notices"
import { BreakdownLoading, BreakdownPanel } from "./Breakdown"
import { BranchScope, CHART_TOKENS, ChartsSection } from "./Charts"
import { UsageSection } from "./Usage"
import {
	candidatesOf,
	type DatabaseState,
	databaseOf,
	eventsInputOf,
	eventsToChartMarkers,
	filtersOf,
	insightsInputOf,
	neverCollectedOf,
	resolutionOf,
	selectedBranchOf,
	timeseriesInputOf,
} from "./derive"
import { BreakdownSortKey, FilterKey, Measure } from "./model"
import { ActivitySection, TopQueries } from "./Sections"
import { PlanetscaleSidebar } from "./Sidebar"

export const DEFAULT_PRESET = "12h"

export const PlanetscaleDatabaseProps = nativePageProps({
	dbName: Schema.String,
	search: InfraPlanetscaleDatabaseSearch,
})
export type PlanetscaleDatabaseProps = typeof PlanetscaleDatabaseProps.Type
type Search = PlanetscaleDatabaseProps["search"]

export const PlanetscaleDatabaseMessage = UiSchema.TaggedEnum({
	ClickedRetryTimeseries: {},
	ClickedRetryBranchStats: {},
	ClickedMeasure: { measure: Measure },
	ClickedBreakdownSort: { key: BreakdownSortKey },
	ToggledBranch: { branch: Schema.String },
	SelectedBranch: { branch: Schema.optional(Schema.String) },
	ToggledFilterOption: { key: FilterKey, name: Schema.String },
	RemovedFilterChip: { key: FilterKey, value: Schema.String },
	ClickedClearFilters: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	GotChartMessage: { chartId: Schema.String, message: Chart.Message },
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	ClosedRailSheet: {},
})
export type Msg = typeof PlanetscaleDatabaseMessage.Type
const Msg = PlanetscaleDatabaseMessage

export const CompletePlanetscaleDatabaseReloadSpin = reloadSpin(
	"planetscale-db/CompleteReloadSpin",
	(version) => Msg.CompletedReloadSpin({ version }),
)

type Queries = Readonly<{
	status: AsyncResult.AsyncResult<Status, LoadFailure>
	databases: AsyncResult.AsyncResult<DatabaseList, LoadFailure>
	branchStats: AsyncResult.AsyncResult<ReadonlyArray<BranchStat>, LoadFailure>
}>

/** What the page has read, for the branch resolution and the scoped reads' inputs. */
export const stateOf = (props: PlanetscaleDatabaseProps, queries: Queries): DatabaseState => ({
	dbName: props.dbName,
	search: props.search,
	status: valueOf(queries.status),
	databases: valueOf(queries.databases),
	branchStats: valueOf(queries.branchStats),
})

const PlanetscaleDatabaseDef = Html.component({
	name: "PlanetscaleDatabasePage",
	props: PlanetscaleDatabaseProps,
	model: Schema.Struct({
		measure: Measure,
		breakdownSort: sortStateOf(BreakdownSortKey),
		charts: Schema.Record(Schema.String, Chart.Model),
		filterSections: FilterSectionsModel,
		...FrameFields,
	}),
	message: PlanetscaleDatabaseMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		status: { query: PlanetscaleStatus, args: ({ props }) => ({ orgId: props.context.orgId }) },
		databases: { query: PlanetscaleDatabases, args: ({ props }) => ({ orgId: props.context.orgId }) },
		branchStats: {
			query: ListPlanetscaleBranchStats,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? { orgId: props.context.orgId, ...queries.window.value.window, database: props.dbName }
					: undefined,
		},
		// The scoped reads re-key whenever the resolved branch moves.
		timeseries: {
			query: ReadPlanetscaleTimeseries,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? {
							orgId: props.context.orgId,
							input: timeseriesInputOf(stateOf(props, queries), queries.window.value.window),
						}
					: undefined,
		},
		events: {
			query: ListPlanetscaleEvents,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? {
							orgId: props.context.orgId,
							input: eventsInputOf(stateOf(props, queries), queries.window.value.window),
						}
					: undefined,
		},
		insights: {
			query: ReadPlanetscaleQueryInsights,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? {
							orgId: props.context.orgId,
							input: insightsInputOf(stateOf(props, queries), queries.window.value.window),
						}
					: undefined,
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: CHART_TOKENS }) },
	},
})

type H = Html.H<Msg>

const INIT_CHART = Chart.init()
type Clock = Readonly<{ nowMs: number; timeZone: string }>

const navigate = (dbName: string, search: Search) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraPlanetscaleDatabase({ dbName, search })), isReplace: false })

/** An emptied filter leaves the URL; the legacy `?branch=` is never written back. */
const filterSearch = (search: Search, key: FilterKey, values: ReadonlyArray<string> | undefined): Search => ({
	...search,
	branch: undefined,
	[key]: values,
})

const UnknownBranchNotice = (h: H, name: string, fallback: string | null) =>
	Empty(h, "py-10").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "PlanetScaleIcon", { size: 16 })),
			EmptyTitle(h).children("No branch named ", Typography(h, { mono: true }).children(name)),
			EmptyDescription(h).children(
				"It may have been deleted, or the inventory hasn't refreshed since it was created.",
			),
		),
		fallback !== null &&
			EmptyContent(h).children(
				Button(h, { size: "sm", variant: "outline" }, ["Show ", fallback]).on(
					"click",
					Msg.SelectedBranch({}),
				),
			),
	)

const BranchStatsError = (h: H, failure: LoadFailure) =>
	ErrorState(h, { failure, title: "Couldn't load branch stats", onRetry: Msg.ClickedRetryBranchStats() })

const FilterChipRail = (h: H, state: DatabaseState) => {
	const chips = activeFilterChips(filtersOf(state))
	return chips.length === 0
		? []
		: [
				HStack(h, { gap: "1.5", wrap: true })
					.attr("aria-label", "Active filters")
					.children(
						...Arr.map(chips.slice(0, 6), (chip) =>
							RemovableChip(h, {
								label: chip.label,
								onRemove: Msg.RemovedFilterChip({ key: chip.key, value: chip.value }),
							}).key(`${chip.key}:${chip.value}`),
						),
						TextLinkButton(h, { tone: "muted", isMono: true, size: "3xs", className: "ml-1" })
							.on("click", Msg.ClickedClearFilters())
							.children("Clear all"),
					),
			]
}

/** The branch picker beside the time controls, once any branch is known. */
const BranchSelect = (h: H, state: DatabaseState, timeControls: View.Content<Msg>) => {
	const candidates = candidatesOf(state)
	if (candidates.length === 0) return HStack(h, { gap: "2", wrap: true }).children(timeControls)
	const entries = Arr.map(candidates, (candidate): SelectEntry => ({
		_tag: "Item",
		item: { value: candidate.name, label: candidate.name },
	}))
	return Select(h, {
		props: { id: "planetscale-branch-select", value: selectedBranchOf(state)?.name ?? "", entries },
		onEmit: { ChangedValue: ({ value }) => Msg.SelectedBranch({ branch: value }) },
		view: (select) =>
			HStack(h, { gap: "2", wrap: true }).children(
				...SelectView(h, select, {
					entries,
					ariaLabel: "Branch",
					size: "sm",
					className: "w-44 font-mono text-xs",
					renderItem: (option) => [
						option.label,
						Option.exists(
							Arr.findFirst(candidates, (candidate) => candidate.name === option.value),
							(candidate) => candidate.production,
						) && " · production",
					],
				}),
				timeControls,
			),
	})
}

type SectionsInputs = Readonly<{
	state: DatabaseState
	queries: Queries &
		Readonly<{
			timeseries: AsyncResult.AsyncResult<ReadonlyArray<TimeseriesRow>, LoadFailure>
			events: AsyncResult.AsyncResult<ReadonlyArray<EventEntry>, LoadFailure>
			insights: AsyncResult.AsyncResult<QueryInsights, LoadFailure>
		}>
	model: Readonly<{
		measure: Measure
		breakdownSort: Sort<BreakdownSortKey>
		charts: Readonly<Record<string, Chart.Model>>
	}>
	theme: ThemeColors | null
	clock: Clock
}>

const DataSections = (h: H, inputs: SectionsInputs) => {
	const { state, queries, model, clock } = inputs
	const filters = filtersOf(state)
	const selected = filters.branches ?? []
	const candidates = applyBranchFilters(candidatesOf(state), filters)
	const selectedBranch = selectedBranchOf(state)
	const selectedCandidate = Option.getOrNull(
		Arr.findFirst(candidates, (candidate) => candidate.name === selectedBranch?.name),
	)
	const reason = selectedCandidate === null ? null : absenceReason(selectedCandidate)
	const events = AsyncResult.isSuccess(queries.events) ? queries.events.value : []
	const breakdown = (isWaiting: boolean) =>
		BreakdownPanel(h, {
			candidates,
			selectedBranches: selected,
			measure: model.measure,
			sort: model.breakdownSort,
			isWaiting,
			emptyMessage: "No branches match these filters",
			onMeasure: (measure) => Msg.ClickedMeasure({ measure }),
			onSort: (key) => Msg.ClickedBreakdownSort({ key }),
			onToggleBranch: (branch) => Msg.ToggledBranch({ branch }),
		})
	return h.div.class("space-y-6").children(
		!neverCollectedOf(state) &&
			h.section.class("space-y-3").children(
				ChartsSection(h, {
					timeseries: queries.timeseries,
					theme: inputs.theme,
					charts: model.charts,
					initChart: INIT_CHART,
					onChart: (chartId, message) => Msg.GotChartMessage({ chartId, message }),
					onRetry: Msg.ClickedRetryTimeseries(),
					timeZone: clock.timeZone,
					markers: eventsToChartMarkers(events),
					emptyMessage: reason !== null ? BRANCH_ABSENCE_COPY[reason] : undefined,
					selected,
				}),
			),
		!neverCollectedOf(state) &&
			h.section.class("space-y-3").children(
				SectionHeading(h, { title: "Usage and workload" }),
				UsageSection(h, {
					timeseries: queries.timeseries,
					theme: inputs.theme,
					charts: model.charts,
					initChart: INIT_CHART,
					onChart: (chartId, message) => Msg.GotChartMessage({ chartId, message }),
					timeZone: clock.timeZone,
				}),
			),
		ActivitySection(h, queries.events, clock, (branch) => Msg.SelectedBranch({ branch })),
		h.section.class("space-y-2").children(
			AsyncResult.matchWithError(queries.branchStats, {
				onInitial: (): View.Content<Msg> => BreakdownLoading(h),
				onError: (failure): View.Content<Msg> => BranchStatsError(h, failure),
				onDefect: (defect): View.Content<Msg> => BranchStatsError(h, toLoadFailure(defect)),
				onSuccess: ({ waiting }): View.Content<Msg> => breakdown(waiting),
			}),
		),
		h.section.class("space-y-2").children(
			HStack(h, { gap: "3", align: "baseline", justify: "between", wrap: true }).children(
				HStack(h, { gap: "2", align: "baseline", wrap: true }).children(
					SectionHeading(h, { title: "Top queries" }),
					BranchScope(h, {
						selected,
						resolved: selectedBranch?.name ?? null,
						surface: "insights",
						idPrefix: "ps-insights",
					}),
				),
				Typography(h, { size: "2xs", tone: "muted" }).children("PlanetScale Query Insights"),
			),
			TopQueries(h, queries.insights, state.dbName, clock),
		),
	)
}

export const PlanetscaleDatabasePageNoDeps = PlanetscaleDatabaseDef.make({
	init: ($) =>
		$.set({
			measure: "connections",
			breakdownSort: { key: "value", dir: "desc" },
			charts: {},
			filterSections: initFilterSections(),
			...initFrame(),
		}).run(
			ReadRememberedFilterSections.make({}).pipe(
				Command.map((remembered) => Msg.ReadRememberedSections({ remembered })),
			),
		),
	update: {
		ClickedRetryTimeseries: ($) => $.run(RetryPlanetscaleTimeseries.make({})),
		ClickedRetryBranchStats: ($) => $.run(RetryPlanetscaleBranchStats.make({})),
		ClickedMeasure: ($, { measure }) => $.evolve({ measure }),
		ClickedBreakdownSort: ($, { key }) =>
			$.evolve({ breakdownSort: nextSort($.model.breakdownSort, key, { stringKeys: ["branch"] }) }),
		ToggledBranch: ($, { branch }) => {
			const filters = filtersOf(stateOf($.props, $.queries))
			return $.run(
				navigate(
					$.props.dbName,
					filterSearch($.props.search, "branches", toggleFilterValue(filters.branches, branch)),
				),
			)
		},
		SelectedBranch: ($, { branch }) =>
			$.run(
				navigate($.props.dbName, {
					...$.props.search,
					branch: undefined,
					branches: branch === undefined ? undefined : [branch],
				}),
			),
		ToggledFilterOption: ($, { key, name }) => {
			const filters = filtersOf(stateOf($.props, $.queries))
			return $.run(
				navigate(
					$.props.dbName,
					key === "branchContains"
						? filterSearch($.props.search, key, undefined)
						: filterSearch($.props.search, key, toggleFilterValue(filters[key], name)),
				),
			)
		},
		RemovedFilterChip: ($, { key, value }) => {
			const filters = filtersOf(stateOf($.props, $.queries))
			return $.run(
				navigate(
					$.props.dbName,
					key === "branchContains"
						? filterSearch($.props.search, key, undefined)
						: filterSearch($.props.search, key, toggleFilterValue(filters[key], value)),
				),
			)
		},
		ClickedClearFilters: ($) =>
			$.run(
				navigate($.props.dbName, {
					...$.props.search,
					branch: undefined,
					branches: undefined,
					branchStates: undefined,
					branchRoles: undefined,
					branchContains: undefined,
				}),
			),
		// The window re-reads up to now; a custom range cannot move, so its reads refetch too.
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshPlanetscaleDatabase.make({}))
				.run(CompletePlanetscaleDatabaseReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) =>
			$.run(navigate($.props.dbName, resetSearch($.props.search, DEFAULT_PRESET))),
		PickedTimeRange: ($, { patch }) =>
			$.run(navigate($.props.dbName, pickedSearch($.props.search, patch))),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
		GotChartMessage: ($, { chartId, message }) =>
			$.evolve({
				charts: {
					...$.model.charts,
					[chartId]: Chart.update($.model.charts[chartId] ?? INIT_CHART, message),
				},
			}),
		GotFilterSections: ($, { message }) => {
			const next = updateFilterSections($.model.filterSections, message)
			return $.evolve({ filterSections: next.model }).run(...next.commands)
		},
		ReadRememberedSections: ($, { remembered }) =>
			$.evolve({ filterSections: withRemembered($.model.filterSections, remembered) }),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => [
		reportBreadcrumbs([
			{ label: "Infrastructure", href: "/infra" },
			{ label: PROVIDERS.planetscale.name, href: PROVIDERS.planetscale.infraHref },
			{ label: $.props.dbName },
		]),
		reportSource({ _tag: "Platform", platform: "planetscale" }),
		reportRails(FILTER_RAIL),
	],
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		const frame = windowOf(queries.window)
		const clock = { nowMs: frame?.nowMs ?? 0, timeZone: props.context.timeZone }
		const state = stateOf(props, queries)
		const status = state.status
		const database = databaseOf(state)
		const resolution = resolutionOf(state)
		const never = neverCollectedOf(state)
		const theme =
			AsyncResult.isSuccess(queries.themeColors) && AsyncResult.isSuccess(queries.chartRuntime)
				? queries.themeColors.value
				: null
		const timeControls = FrameControls(h, {
			id: "planetscale-db-time-range",
			search: props.search,
			defaultPreset: DEFAULT_PRESET,
			window: frame,
			isReloading: model.isReloading,
			isFailed: false,
			onReset: Msg.ClickedResetTimeRange(),
			onReload: Msg.ClickedReload(),
			onPick: (patch) => Msg.PickedTimeRange({ patch }),
			onReject: (maxRangeSeconds) => Msg.RejectedTimeRange({ maxRangeSeconds }),
		})
		const body: ReadonlyArray<View.Content<Msg> | false> =
			status !== null && !status.connected
				? [PlanetscaleConnectCta(h)]
				: [
						status !== null && status.revoked_at !== null && RevokedNotice(h),
						status !== null &&
							status.revoked_at === null &&
							!never &&
							metricsCollectionFailing(status, clock.nowMs) &&
							MetricsNotice(h, status),
						never &&
							status !== null &&
							SetupState(h, derivePlanetScaleSetup(status, clock.nowMs).checks),
						resolution.kind === "unknown" &&
							UnknownBranchNotice(h, resolution.name, resolution.fallback?.name ?? null),
						DataSections(h, { state, queries, model, theme, clock }),
					]
		const hero = PageHeroParts(h, {
			kind: "Database",
			title: props.dbName,
			description: "Branch-level health, live from PlanetScale.",
			meta:
				database === null
					? undefined
					: [
							HeroChip(h, database.kind === "postgresql" ? "Postgres" : "MySQL / Vitess"),
							...(database.region ? [HeroChip(h, database.region)] : []),
							...(database.plan ? [HeroChip(h, database.plan)] : []),
							HeroChip(h, countLabel(database.branches.length, "branch", "branches")),
							...FilterChipRail(h, state),
						],
		})
		const branchSelect = BranchSelect(h, state, timeControls)
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					gap: "md",
					filters: PlanetscaleSidebar(h, {
						candidates: candidatesOf(state),
						filters: filtersOf(state),
						isLoading: AsyncResult.isInitial(queries.databases),
						sections: model.filterSections,
						toSectionsMessage: (message) => Msg.GotFilterSections({ message }),
						onToggle: (key, name) => Msg.ToggledFilterOption({ key, name }),
						onClear: Msg.ClickedClearFilters(),
					}),
					rails: railSheetsOf(props, Msg.ClosedRailSheet()),
					titleContent: hero.title,
					// The "Alert on this" menu is not ported on Foldkit either: its trigger alone.
					actions:
						database === null
							? branchSelect
							: HStack(h, { gap: "2", wrap: true }).children(
									Button(h, { variant: "outline", size: "sm" }, [
										Icon(h, "BellIcon", { size: 14 }),
										"Alert on this",
									]).attrs({ "aria-haspopup": "menu", "aria-expanded": "false" }),
									branchSelect,
								),
				},
				[hero.body, ...body],
			),
		)
	},
})

export const PlanetscaleDatabasePage = PlanetscaleDatabasePageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		PlanetscaleStatus.layer,
		PlanetscaleDatabases.layer,
		ListPlanetscaleBranchStats.layer,
		ReadPlanetscaleTimeseries.layer,
		ListPlanetscaleEvents.layer,
		ReadPlanetscaleQueryInsights.layer,
		RetryPlanetscaleTimeseries.layer,
		RetryPlanetscaleBranchStats.layer,
		RefreshPlanetscaleDatabase.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		...appRequestsLayer,
	]),
)
