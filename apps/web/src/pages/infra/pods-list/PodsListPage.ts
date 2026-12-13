// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/kubernetes/pods`: the pod fleet. One instance per org; search changes (and the peek) arrive as props. */
import { Component, Subscription } from "effect/ui"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import * as Chart from "@maple/views/kit/charts/Chart"
import {
	initFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { editFacet, excludedValue, onlyValue, toggledValue } from "@maple/views/kit/filters/facet-lists"
import { Number as Num, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { podKey } from "../model/kubernetes/pod-restarts"
import { KUBERNETES_DESCRIPTION, kubernetesBreadcrumbs, pickTimeSearch } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { KubernetesViewTabs } from "../../../kit/InfraListParts"
import { rejectedRangeTitle } from "../../../kit/TimeRangePicker"
import { FILTER_RAIL } from "../../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ReadInstallIngestKey, RefreshInfra, ResolveInfraWindow } from "../../../queries/infra"
import {
	ListInfraPods,
	ListPodFacets,
	type PodMetric,
	ReadPodRestarts,
	ReadPodSeries,
	ReadPodsSummary,
	ReadPodSummary,
	RetryInfraPods,
	RetryPodSummary,
} from "../../../queries/kubernetes"
import { FrameControls, initFrame, pickedSearch, resetSearch, windowOf } from "../kit/Frame"
import { InstallModal } from "../kit/InstallModal"
import { failureOf, valueOf } from "../kit/results"
import {
	CompletePodsReloadSpin,
	DebouncePodsSearch,
	DEFAULT_PRESET,
	PodsListDef,
	PodsListMessage as Msg,
	ReadPodsFilterSections,
} from "./def"
import { EXCLUDED_OF, type Facet, pageIndexOf, resetKeyOf, resolvePeek, type Search } from "./derive"
import { PodPeek } from "./PodPeek"
import { FiltersRail } from "./PodsFilters"
import { PodsArea, SummaryBand } from "./view"

/** Stepping and closing replace history: walking fifty rows must not leave fifty entries. */
const navigate = (search: Search, isReplace = false) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraKubernetesPods({ search })), isReplace })

const paramsOf = (facet: Facet) => ({ include: facet, exclude: EXCLUDED_OF[facet] })

export const PodsListPageNoDeps = PodsListDef.make({
	init: ($) =>
		$.set({
			debouncedQuery: $.props.search.q ?? "",
			page: { resetKey: "", index: 0 },
			filterSections: initFilterSections(),
			charts: {},
			isInstallOpen: false,
			...initFrame(),
		}).run(ReadPodsFilterSections()),
	update: {
		ChangedQuery: ($, { value }) =>
			$.run(navigate({ ...$.props.search, q: value === "" ? undefined : value })),
		ReadQuery: ($, { q }) =>
			q === $.model.debouncedQuery ? $.model : $.run(DebouncePodsSearch.make({ query: q })),
		ElapsedSearchDebounce: ($, { query }) =>
			query !== ($.props.search.q ?? "") || query === $.model.debouncedQuery
				? $.model
				: $.evolve({ debouncedQuery: query }),
		ChangedScope: ($, { scope }) => $.run(navigate({ ...$.props.search, scope, peek: undefined })),
		ClickedShowEnded: ($) => $.run(navigate({ ...$.props.search, scope: "ended" })),
		ClickedSort: ($, { key }) => {
			const search = $.props.search
			const sortBy = search.sortBy ?? "saturation"
			const sortDir = search.sortDir ?? (sortBy === "podName" ? "asc" : "desc")
			return $.run(
				navigate(
					key === sortBy
						? { ...search, sortDir: sortDir === "desc" ? "asc" : "desc" }
						: { ...search, sortBy: key, sortDir: key === "podName" ? "asc" : "desc" },
				),
			)
		},
		ToggledFacetOption: ($, { facet, name }) =>
			$.run(navigate(editFacet($.props.search, paramsOf(facet), (lists) => toggledValue(lists, name)))),
		ClickedOnlyFacetOption: ($, { facet, name }) =>
			$.run(navigate(editFacet($.props.search, paramsOf(facet), () => onlyValue(name)))),
		ClickedExcludeFacetOption: ($, { facet, name }) =>
			$.run(
				navigate(editFacet($.props.search, paramsOf(facet), (lists) => excludedValue(lists, name))),
			),
		ClickedClearFilters: ($) => $.run(navigate(pickTimeSearch($.props.search))),
		RemovedFilterChip: ($, { param }) => $.run(navigate({ ...$.props.search, [param]: undefined })),
		ClickedPage: ($, { direction }) =>
			$.evolve({
				page: {
					resetKey: resetKeyOf($.props.search, $.model.debouncedQuery),
					index: Num.ReducerMax.combine(
						0,
						Num.sum(pageIndexOf($.model.page, $.props.search, $.model.debouncedQuery), direction),
					),
				},
			}),
		ClickedRetryPods: ($) => $.run(RetryInfraPods.make({})),
		ClickedPeekRow: ($, { key }) => $.run(navigate({ ...$.props.search, peek: key })),
		StepPeek: ($, { step }) => {
			const pods = valueOf($.queries.pods)?.data ?? []
			const peek = resolvePeek(pods, $.props.search.peek)
			const next = peek === null ? undefined : pods[Num.sum(peek.index, step)]
			return next === undefined
				? $.model
				: $.run(navigate({ ...$.props.search, peek: podKey(next) }, true))
		},
		ClosedPeek: ($) => $.run(navigate({ ...$.props.search, peek: undefined }, true)),
		// Only the summary is refreshed: the charts are not re-read.
		ClickedRetryPeekSummary: ($) => $.run(RetryPodSummary.make({})),
		GotChartMessage: ($, { metric, message }) =>
			$.evolve({
				charts: {
					...$.model.charts,
					[metric]: Chart.update($.model.charts[metric] ?? Chart.init(), message),
				},
			}),
		GotFilterSections: ($, { message }) => {
			const next = updateFilterSections($.model.filterSections, message)
			return $.evolve({ filterSections: next.model }).run(...next.commands)
		},
		ReadRememberedSections: ($, { remembered }) =>
			$.evolve({ filterSections: withRemembered($.model.filterSections, remembered) }),
		// The window re-reads up to now; a custom range cannot move, so its reads refetch too.
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshInfra.make({}))
				.run(CompletePodsReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) => $.run(navigate(resetSearch($.props.search, DEFAULT_PRESET))),
		PickedTimeRange: ($, { patch }) => $.run(navigate(pickedSearch($.props.search, patch))),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
		ClickedOpenInstall: ($) => $.evolve({ isInstallOpen: true }),
		ClosedInstall: ($) => $.evolve({ isInstallOpen: false }),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => [
		Subscription.make("pods-query", $.props.search.q ?? "", (q) => Stream.make(Msg.ReadQuery({ q }))),
		reportBreadcrumbs(kubernetesBreadcrumbs("pods", $.props.search)),
		reportRails(FILTER_RAIL),
	],
	view: (h, model) => {
		const props = h.props
		const search = props.search
		const queries = h.queries
		const window = windowOf(queries.window)
		const pods = queries.pods
		const peek = resolvePeek(valueOf(pods)?.data ?? [], search.peek)
		const peekSeries = {
			cpu_limit: queries.peekCpuLimit,
			memory_limit: queries.peekMemoryLimit,
			cpu_usage: queries.peekCpuUsage,
			cpu_request: queries.peekCpuRequest,
			memory_request: queries.peekMemoryRequest,
		} satisfies Readonly<Record<PodMetric, typeof queries.peekCpuLimit>>
		const isChartReady = AsyncResult.isSuccess(queries.chartRuntime)
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					title: "Kubernetes",
					description: KUBERNETES_DESCRIPTION,
					gap: "lg",
					actions: FrameControls(h, {
						id: "infra-pods-time-range",
						search,
						defaultPreset: DEFAULT_PRESET,
						window,
						isReloading: model.isReloading,
						isFailed: AsyncResult.isFailure(pods),
						onReset: Msg.ClickedResetTimeRange(),
						onReload: Msg.ClickedReload(),
						onPick: (patch) => Msg.PickedTimeRange({ patch }),
						onReject: (maxRangeSeconds) => Msg.RejectedTimeRange({ maxRangeSeconds }),
					}),
					tabs: KubernetesViewTabs(h, "pods", search),
					filters: FiltersRail(
						h,
						{
							search,
							sections: model.filterSections,
							toSectionsMessage: (message) => Msg.GotFilterSections({ message }),
							onToggle: (facet, name) => Msg.ToggledFacetOption({ facet, name }),
							onOnly: (facet, name) => Msg.ClickedOnlyFacetOption({ facet, name }),
							onExclude: (facet, name) => Msg.ClickedExcludeFacetOption({ facet, name }),
							onClear: Msg.ClickedClearFilters(),
						},
						queries.facets,
						failureOf(pods),
					),
					rails: railSheetsOf(props, Msg.ClosedRailSheet()),
				},
				[
					SummaryBand(h, queries.summary, search),
					PodsArea(
						h,
						{
							search,
							pageIndex: pageIndexOf(model.page, search, model.debouncedQuery),
							endedPods: valueOf(queries.summary)?.endedPods ?? 0,
							restarts: queries.restarts,
							referenceTime: window?.window.endTime ?? "",
							nowMs: window?.nowMs ?? 0,
							timeZone: props.context.timeZone,
							modal: InstallModal(h, {
								key: "infra-pods-install",
								props: {
									id: "infra-pods-install",
									orgId: props.context.orgId,
									defaultTab: "kubernetes",
									open: model.isInstallOpen,
								},
								onEmit: { RequestedClose: () => Msg.ClosedInstall() },
							}),
						},
						pods,
					),
				],
			),
			PodPeek(h, {
				peek,
				summary: queries.peekSummary,
				series: (metric) => peekSeries[metric],
				charts: model.charts,
				theme:
					AsyncResult.isSuccess(queries.themeColors) && isChartReady
						? queries.themeColors.value
						: null,
				runtime: isChartReady ? ChartRuntime.Ready() : ChartRuntime.Loading(),
				referenceTime: window?.window.endTime ?? "",
				nowMs: window?.nowMs ?? 0,
				timeZone: props.context.timeZone,
				timeSearch: pickTimeSearch(search),
				locale: window?.locale ?? "en-US",
				onStep: (step) => Msg.StepPeek({ step }),
				onClose: Msg.ClosedPeek(),
				onRetrySummary: Msg.ClickedRetryPeekSummary(),
				onChart: (metric, message) => Msg.GotChartMessage({ metric, message }),
			}),
		)
	},
})

export const PodsListPage = PodsListPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		ListInfraPods.layer,
		ReadPodRestarts.layer,
		ReadPodsSummary.layer,
		ListPodFacets.layer,
		ReadPodSummary.layer,
		ReadPodSeries.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		ReadInstallIngestKey.layer,
		RefreshInfra.layer,
		RetryInfraPods.layer,
		RetryPodSummary.layer,
		...appRequestsLayer,
	]),
)
