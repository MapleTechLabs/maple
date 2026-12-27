/** `/services/$serviceName`: one instance per service; tab, environment and window changes arrive as props. */
import { serviceRuntimeTitle } from "./Footprint"
import { ListDeployments, ReadDeployment } from "../../queries/deployments"
import { Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { LinkedCursorMessage } from "@maple/views/charts/linked-cursor"
import { LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { ServiceDot } from "@maple/views/kit/Values"
import { Number as Num, Array as Arr, Option, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import { zoomSearchPatch } from "../../kit/chart-zoom"
import { LONG_RANGE_PRESET_VALUES } from "../../kit/time-range-picker"
import { AppRoute, hrefOf } from "../../route"
import { appRequestsLayer, Navigate, ShowToast } from "../../app-requests"
import { reportBreadcrumbs } from "../../chrome"
import { DashboardPage } from "../../kit/DashboardPage"
import { DetailTitle } from "../../kit/DetailHeader"
import { EnvironmentSwitcher, environmentEntries, pickedEnvironment } from "../../kit/EnvironmentSwitcher"
import { GetCommitDetail } from "../../kit/CommitCard"
import { UnderlineTabNav } from "../../kit/LinkTabStrip"
import { TimeControls } from "../../kit/TimeControls"
import { rejectedRangeTitle, TimeRangePicker, TimeRangePickerEvents } from "../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import {
	GetDeployOperations,
	GetEndpointPeekSeries,
	GetServiceApiOverview,
	GetServiceDependencies,
	GetServiceDeploys,
	GetServiceDetailOverview,
	GetServiceDetailRefinement,
	GetServiceEndpointDetail,
	GetServiceEndpoints,
	GetServiceEndpointSeries,
	GetServiceOperations,
	GetServiceProfile,
	GetServiceRuntimeMetrics,
	GetServiceRuntimes,
	GetServiceStatusBreakdown,
	GetServiceUsage,
	GetServiceWorkloads,
	GetShippedDeploys,
	ListServiceOpenIssues,
	ListServiceSourceMaps,
	ListServiceUptimeMonitors,
	ResolveServiceDetailWindow,
} from "../../queries/service-detail"
import { asData } from "../overview/derive"
import { apiTab } from "./ApiTab"
import { API_THEME_TOKENS } from "./ApiCharts"
import { deploySideInput, sidesOf } from "./deploy-peek-derive"
import { dependenciesTab } from "./DependenciesTab"
import {
	ALL_ENVIRONMENTS,
	apiBucketSeconds,
	DEFAULT_PRESET,
	environmentsOf,
	SERVICE_TABS,
	serviceTabs,
	tabOf,
} from "./derive"
import { dataEndOf } from "./derive-deploys"
import { nextSort } from "./derive-tables"
import { serviceAlertHref } from "./service-alert"
import { EndpointPeek } from "./EndpointPeek"
import {
	CompleteServiceDetailReloadSpin,
	RefreshServiceDetail,
	RetryServiceDetail,
	ServiceDetailMessage as Msg,
} from "./messages"
import { operationsTab } from "./OperationsTab"
import { overviewTab, THEME_TOKENS } from "./Overview"
import { withoutProfileFilters, withProfileDimension } from "./profile-filters"
import { profilesTab } from "./ProfilesTab"
import {
	apiOverviewInput,
	type Detail,
	type DetailQueries,
	dependenciesInput,
	deployPeekOf,
	detailInput,
	detailOf,
	endpointsInput,
	initialModel,
	isDeployStale,
	issuesQuery,
	operationsInput,
	overviewShas,
	peekOf,
	peekReconcile,
	profileInput,
	samplingActive,
	type Search,
	searchHref,
	seriesSpanNames,
	ServiceDetailModel,
	SNAPSHOT_BATCH,
	serviceSnapshots,
	ServiceDetailProps,
	tableRows,
	tabSearch,
	traceSearch,
	dependencyTracesHref,
	usageInput,
	windowMs,
	windowOf,
	workloadsInput,
} from "./state"

type Props = ServiceDetailProps
type Model = ServiceDetailModel
type H = Html.H<Msg>

/** The reads' args see the other reads' results; this is the slice they derive from. */
type ArgsState = Readonly<{ props: Props; model: Model; queries: Partial<DetailQueries> }>

const INITIAL = AsyncResult.initial()

type Read = "window" | "overview" | "endpoints" | "deploys" | "sourceMaps"

/** `Detail` from a query args callback: only the reads named are looked at (an args reading itself is a cycle). */
const partialDetail = ({ props, model, queries }: ArgsState, reads: ReadonlyArray<Read>): Detail => {
	const read = <K extends Read>(key: K) => (reads.includes(key) ? queries[key] : undefined) ?? INITIAL
	return detailOf(props, model, {
		window: read("window"),
		overview: read("overview"),
		refinement: INITIAL,
		operations: INITIAL,
		endpoints: read("endpoints"),
		apiOverview: INITIAL,
		endpointSeries: INITIAL,
		statusBreakdown: INITIAL,
		issues: INITIAL,
		deploys: read("deploys"),
		usage: INITIAL,
		uptime: INITIAL,
		sourceMaps: read("sourceMaps"),
		workloads: INITIAL,
		runtimes: INITIAL,
		runtimeMetrics: INITIAL,
		dependencies: INITIAL,
		profile: INITIAL,
		deployBefore: INITIAL,
		deployAfter: INITIAL,
		shipped: INITIAL,
		endpointDetails: [],
		peekSeries: INITIAL,
		commits: [],
		chartRuntime: INITIAL,
		themeColors: INITIAL,
	})
}

const PEEK_READS: ReadonlyArray<Read> = ["window", "endpoints"]
const DEPLOY_READS: ReadonlyArray<Read> = ["window", "deploys"]

/** The resolved window and the tab, when the read is the current tab's; `undefined` disables it. */
const onTab = <A>(
	state: ArgsState,
	tabs: ReadonlyArray<ReturnType<typeof tabOf>>,
	args: (window: NonNullable<ReturnType<typeof windowOf>>["window"]) => A,
): A | undefined => {
	const resolved = state.queries.window === undefined ? null : windowOf({ window: state.queries.window })
	return resolved === null || !tabs.includes(tabOf(state.props.search, state.props.context))
		? undefined
		: args(resolved.window)
}

const HEADER_TABS = Arr.map(SERVICE_TABS, (tab) => tab.value)
const OVERVIEW = ["overview"] as const

const ServiceDetailDef = Html.component({
	name: "ServiceDetailPage",
	props: ServiceDetailProps,
	model: ServiceDetailModel,
	message: Msg,
	queries: {
		window: {
			query: ResolveServiceDetailWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		// The header's environment switcher reads the overview on every tab.
		overview: {
			query: GetServiceDetailOverview,
			args: (state) =>
				onTab(state, HEADER_TABS, (window) => ({
					orgId: state.props.context.orgId,
					input: detailInput(state.props.serviceName, state.props.search, window),
				})),
		},
		// The function answers `[]` without a request unless sampling is on over every environment.
		refinement: {
			query: GetServiceDetailRefinement,
			args: (state) =>
				onTab(state, OVERVIEW, (window) => {
					const input = detailInput(state.props.serviceName, state.props.search, window)
					const sampling =
						state.queries.overview !== undefined && samplingActive(asData(state.queries.overview))
					return !sampling || input.environments !== undefined
						? undefined
						: { orgId: state.props.context.orgId, input: { ...input, samplingActive: sampling } }
				}),
		},
		operations: {
			query: GetServiceOperations,
			args: (state) =>
				onTab(state, ["overview", "operations"], (window) => ({
					orgId: state.props.context.orgId,
					input: operationsInput(state.props.serviceName, state.props.search, window),
				})),
		},
		workloads: {
			query: GetServiceWorkloads,
			args: (state) =>
				onTab(state, OVERVIEW, (window) => ({
					orgId: state.props.context.orgId,
					input: workloadsInput(state.props.serviceName, window),
				})),
		},
		runtimes: {
			query: GetServiceRuntimes,
			args: (state) =>
				onTab(state, HEADER_TABS, (window) => ({
					orgId: state.props.context.orgId,
					input: workloadsInput(state.props.serviceName, window),
				})),
		},
		// Not narrowed by the environment filter: runtime metrics carry no environment column to match.
		runtimeMetrics: {
			query: GetServiceRuntimeMetrics,
			args: (state) =>
				onTab(state, OVERVIEW, (window) => ({
					orgId: state.props.context.orgId,
					input: { serviceName: state.props.serviceName, ...window },
				})),
		},
		issues: {
			query: ListServiceOpenIssues,
			args: (state) =>
				onTab(state, OVERVIEW, (window) => ({
					orgId: state.props.context.orgId,
					query: issuesQuery(state.props.serviceName, state.props.search, window),
				})),
		},
		usage: {
			query: GetServiceUsage,
			args: (state) =>
				onTab(state, OVERVIEW, (window) => ({
					orgId: state.props.context.orgId,
					input: usageInput(state.props.serviceName, window),
				})),
		},
		dependencies: {
			query: GetServiceDependencies,
			args: (state) =>
				onTab(state, ["overview", "dependencies"], (window) => ({
					orgId: state.props.context.orgId,
					input: dependenciesInput(state.props.serviceName, state.props.search, window),
				})),
		},
		recorded: {
			query: ListDeployments,
			args: (state) =>
				state.props.context.canReadDeployments && state.props.context.pinnedNamespace === null
					? onTab(state, HEADER_TABS, () => ({ orgId: state.props.context.orgId }))
					: undefined,
		},
		snapshots: {
			queryMany: ReadDeployment,
			args: (state) =>
				onTab(state, HEADER_TABS, (window) => {
					if (
						!state.props.context.canReadDeployments ||
						state.props.context.pinnedNamespace !== null
					)
						return []
					const records = AsyncData.getOrElse(asData(state.queries.recorded), () => [])
					const relevant = serviceSnapshots(state.props, records, window)
					return Arr.map(Arr.take(relevant, state.model.snapshotLimit), (d) => ({
						orgId: state.props.context.orgId,
						id: d.id,
					}))
				}) ?? [],
		},
		deploys: {
			query: GetServiceDeploys,
			args: (state) =>
				onTab(state, OVERVIEW, (window) => ({
					orgId: state.props.context.orgId,
					input: detailInput(state.props.serviceName, state.props.search, window),
				})),
		},
		// Not windowed: a Reload revalidates it, a window change leaves it alone.
		uptime: {
			query: ListServiceUptimeMonitors,
			args: (state) => onTab(state, OVERVIEW, () => ({ orgId: state.props.context.orgId })),
		},
		// Not windowed either: uploads come with deploys, not with the time range.
		sourceMaps: {
			query: ListServiceSourceMaps,
			args: (state) =>
				onTab(state, OVERVIEW, () => ({
					orgId: state.props.context.orgId,
					serviceName: state.props.serviceName,
				})),
		},
		profile: {
			query: GetServiceProfile,
			args: (state) =>
				onTab(state, ["profiles"], (window) => ({
					orgId: state.props.context.orgId,
					input: profileInput(state.props.serviceName, state.props.search, window),
				})),
		},
		endpoints: {
			query: GetServiceEndpoints,
			args: (state) =>
				onTab(state, ["api"], (window) => ({
					orgId: state.props.context.orgId,
					input: endpointsInput(state.props.serviceName, state.props.search, window),
				})),
		},
		apiOverview: {
			query: GetServiceApiOverview,
			args: (state) =>
				onTab(state, ["api"], (window) => ({
					orgId: state.props.context.orgId,
					input: apiOverviewInput(state.props.serviceName, state.props.search, window),
				})),
		},
		statusBreakdown: {
			query: GetServiceStatusBreakdown,
			args: (state) =>
				onTab(state, ["api"], (window) => ({
					orgId: state.props.context.orgId,
					input: detailInput(state.props.serviceName, state.props.search, window),
				})),
		},
		// Row sparklines for the busiest endpoints the table can show.
		endpointSeries: {
			query: GetServiceEndpointSeries,
			args: (state) =>
				onTab(state, ["api"], (window) => {
					const endpoints =
						state.queries.endpoints !== undefined &&
						AsyncResult.isSuccess(state.queries.endpoints)
							? state.queries.endpoints.value
							: []
					const spanNames = seriesSpanNames(endpoints, state.model.sorts.endpoints)
					return spanNames.length === 0
						? undefined
						: {
								orgId: state.props.context.orgId,
								input: {
									...detailInput(state.props.serviceName, state.props.search, window),
									bucketSeconds: apiBucketSeconds(window),
									spanNames,
								},
							}
				}),
		},
		// The endpoint drawer: the peeked row and its neighbours, warmed so a step lands on data.
		endpointDetails: {
			queryMany: GetServiceEndpointDetail,
			args: (state) => {
				const detail = partialDetail(state, PEEK_READS)
				const peek = peekOf(detail)
				const window = detail.window
				return peek === null || window === null
					? []
					: Arr.map([peek.endpoint, ...peek.neighbors], (endpoint) => ({
							orgId: state.props.context.orgId,
							input: {
								serviceName: state.props.serviceName,
								spanName: endpoint.spanName,
								startTime: window.startTime,
								endTime: window.endTime,
								environments: environmentsOf(state.props.search),
							},
						}))
			},
		},
		// The peeked endpoint's buckets when the tab's series read leaves it out.
		peekSeries: {
			query: GetEndpointPeekSeries,
			args: (state) => {
				const detail = partialDetail(state, PEEK_READS)
				const peek = peekOf(detail)
				const window = detail.window
				if (peek === null || window === null) return undefined
				const covered = seriesSpanNames(
					AsyncData.getOrElse(detail.endpoints, () => []),
					detail.sorts.endpoints,
				).includes(peek.endpoint.spanName)
				return covered
					? undefined
					: {
							orgId: state.props.context.orgId,
							input: {
								serviceName: state.props.serviceName,
								spanName: peek.endpoint.spanName,
								startTime: window.startTime,
								endTime: window.endTime,
								environments: environmentsOf(state.props.search),
								bucketSeconds: apiBucketSeconds(window),
							},
						}
			},
		},
		// The deploy drawer's two sides and the commit's other deploys.
		deployBefore: {
			query: GetDeployOperations,
			args: (state) => {
				const detail = partialDetail(state, DEPLOY_READS)
				const check = deployPeekOf(detail)
				return check === null
					? undefined
					: {
							orgId: state.props.context.orgId,
							input: deploySideInput(
								detail.serviceName,
								check,
								sidesOf(check, dataEndOf(detail)).before,
							),
						}
			},
		},
		deployAfter: {
			query: GetDeployOperations,
			args: (state) => {
				const detail = partialDetail(state, DEPLOY_READS)
				const check = deployPeekOf(detail)
				return check === null
					? undefined
					: {
							orgId: state.props.context.orgId,
							input: deploySideInput(
								detail.serviceName,
								check,
								sidesOf(check, dataEndOf(detail)).after,
							),
						}
			},
		},
		shipped: {
			query: GetShippedDeploys,
			args: (state) => {
				const detail = partialDetail(state, DEPLOY_READS)
				const check = deployPeekOf(detail)
				const window = detail.window
				return check === null || window === null
					? undefined
					: {
							orgId: state.props.context.orgId,
							input: {
								commitSha: check.sha,
								startTime: window.startTime,
								endTime: window.endTime,
							},
						}
			},
		},
		// Every sha the Overview resolves: the marker labels, the deploy rows on screen and the release.
		commits: {
			queryMany: GetCommitDetail,
			args: (state) =>
				tabOf(state.props.search, state.props.context) !== "overview"
					? []
					: Arr.map(
							overviewShas(
								partialDetail(state, ["window", "overview", "deploys", "sourceMaps"]),
							),
							(sha) => ({ orgId: state.props.context.orgId, sha }),
						),
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: {
			query: ReadThemeColors,
			args: () => ({ tokens: [...THEME_TOKENS, ...API_THEME_TOKENS] }),
		},
	},
})

const navigateTo = (props: Props, search: Search, isReplace: boolean) =>
	Navigate.make({ url: searchHref(props.serviceName, search), isReplace })

/** At either end of the table a step has nowhere to go. */
const stepTarget = (detail: Detail, step: 1 | -1): string | undefined => {
	const rows = tableRows(detail, detail.expandedEndpointGroups)
	return Option.match(
		Arr.findFirstIndex(rows, (row) => row.spanName === detail.search.endpoint),
		{ onNone: () => undefined, onSome: (index) => rows[Num.sum(index, step)]?.spanName },
	)
}

/** The environment switcher's options: the overview's environments, the active one kept selectable. */
const environmentItems = (detail: Detail) => {
	const loaded = AsyncData.getOrElse(
		AsyncData.map(detail.overview, (data) => data.environments),
		() => [],
	)
	const current = environmentsOf(detail.search)?.[0]
	const options = Arr.sort(
		[...new Set([...loaded, ...(current === undefined ? [] : [current])])],
		(a: string, b: string) => Str.localeCompare(b)(a),
	)
	return environmentEntries(ALL_ENVIRONMENTS, options)
}

const CreateAlert = (h: H, detail: Detail) =>
	LinkButton(
		h,
		{
			variant: "outline",
			size: "sm",
			href: serviceAlertHref(detail.serviceName, detail.search),
		},
		[Icon(h, "BellIcon"), h.span.class("hidden sm:inline").children("Create alert")],
	).attr("aria-label", "Create alert")

const HeaderActions = (h: H, detail: Detail) => {
	const search = detail.search
	const controls = TimeControls(h, {
		search,
		defaultPreset: DEFAULT_PRESET,
		window: detail.window,
		timeZone: detail.context.timeZone,
		onReset: Msg.ClickedResetTimeRange(),
		onReload: Msg.ClickedReload(),
		isReloading: detail.isReloading,
		// The Overview's failure card offers Try again, so Reload steps aside; other tabs have no retry.
		isReloadHidden: detail.tab === "overview" && AsyncData.isFailure(detail.overview),
		trigger: (label) =>
			TimeRangePicker(h, {
				key: "service-time-range",
				props: {
					id: "service-time-range",
					label,
					selectedPreset:
						search.timePreset ?? (search.startTime === undefined ? DEFAULT_PRESET : undefined),
					presets: LONG_RANGE_PRESET_VALUES,
					startTime: search.startTime,
					endTime: search.endTime,
				},
				onEmit: (event) =>
					TimeRangePickerEvents.match(event, {
						PickedRange: ({ patch }) => Msg.PickedTimeRange({ patch }),
						RejectedRange: ({ maxRangeSeconds }) => Msg.RejectedTimeRange({ maxRangeSeconds }),
					}),
			}),
	})
	return EnvironmentSwitcher(h, {
		id: "service-environment",
		value: environmentsOf(search)?.[0] ?? ALL_ENVIRONMENTS,
		entries: environmentItems(detail),
		onPick: (value) => Msg.PickedEnvironment({ value }),
		ariaLabel: "Environment",
		className: "w-full sm:w-auto",
		toView: (parts) =>
			HStack(h, { gap: "2", wrap: true }).children(parts, CreateAlert(h, detail), controls),
	})
}

/** Route links. As TanStack Router did, a link whose search the URL contains is `active`, so Overview always is. */
const Tabs = (h: H, detail: Detail) =>
	UnderlineTabNav(
		h,
		"Service sections",
		Arr.map(serviceTabs(detail.context), (tab) => ({
			key: tab.value,
			href: searchHref(detail.serviceName, tabSearch(detail.search, tab.value)),
			label: tab.label,
			isCurrent: tab.value === detail.tab,
			isLinkActive: tab.value === "overview" || detail.search.tab === tab.value,
			// A tab switch replaces the history entry; the href stays for new tabs.
			onClick: Msg.ClickedTab({ tab: tab.value }),
		})),
	)

const Body = (h: H, detail: Detail) => {
	switch (detail.tab) {
		case "overview":
			return [overviewTab(h, detail)]
		case "profiles":
			return [profilesTab(h, detail)]
		case "operations":
			return [operationsTab(h, detail, detail.themeColors)]
		case "api": {
			const bucketSeconds = detail.window === null ? 60 : apiBucketSeconds(detail.window)
			return [
				apiTab(
					h,
					detail,
					{ bucketSeconds, timeZone: detail.context.timeZone, window: windowMs(detail.window) },
					detail.themeColors,
				),
				EndpointPeek(h, detail),
			]
		}
		case "dependencies":
			return [dependenciesTab(h, detail)]
	}
}

export const ServiceDetailPageNoDeps = ServiceDetailDef.make({
	init: ($) => $.set(initialModel),
	update: {
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshServiceDetail.make({}))
				.run(CompleteServiceDetailReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedRetry: ($, { target }) => $.run(RetryServiceDetail.make({ target })),
		ClickedResetTimeRange: ($) =>
			$.run(
				navigateTo(
					$.props,
					{ ...$.props.search, startTime: undefined, endTime: undefined, timePreset: undefined },
					false,
				),
			),
		// Picking a preset drops the absolute bounds from the URL.
		PickedTimeRange: ($, { patch }) => $.run(navigateTo($.props, { ...$.props.search, ...patch }, false)),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
		PickedEnvironment: ($, { value }) => {
			const environment = pickedEnvironment(value, ALL_ENVIRONMENTS, false)
			return $.run(
				navigateTo(
					$.props,
					{
						...$.props.search,
						environments: Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(environment), (environment) => [environment]),
						),
					},
					false,
				),
			)
		},
		ClickedTab: ($, { tab }) => $.run(navigateTo($.props, tabSearch($.props.search, tab), true)),
		ClickedMoreSnapshots: ($) =>
			$.evolve({ snapshotLimit: Num.sum($.model.snapshotLimit, SNAPSHOT_BATCH) }),
		ClickedToggleDeploys: ($) => $.evolve({ isDeploysExpanded: !$.model.isDeploysExpanded }),
		ClickedSort: ($, { table, key }) =>
			$.evolve({ sorts: { ...$.model.sorts, [table]: nextSort(table, $.model.sorts[table], key) } }),
		ClickedOperation: ($, { spanName }) => {
			const window = windowOf($.queries)?.window ?? null
			return $.run(
				Navigate.make({
					url: hrefOf(
						AppRoute.Traces({
							search: traceSearch($.props.serviceName, $.props.search, window, spanName),
						}),
					),
					isReplace: false,
				}),
			)
		},
		ClickedDependency: ($, { whereClause }) =>
			$.run(
				Navigate.make({
					url: dependencyTracesHref(
						$.props.serviceName,
						$.props.search,
						windowOf($.queries)?.window ?? null,
						whereClause,
					),
					isReplace: false,
				}),
			),
		ClickedToggleEndpointGroup: ($, { kind }) =>
			$.evolve({
				expandedEndpointGroups: $.model.expandedEndpointGroups.includes(kind)
					? Arr.filter($.model.expandedEndpointGroups, (open) => open !== kind)
					: [...$.model.expandedEndpointGroups, kind],
			}),
		OpenedPeekedGroup: ($, { kind }) =>
			$.model.expandedEndpointGroups.includes(kind)
				? $.model
				: $.evolve({ expandedEndpointGroups: [...$.model.expandedEndpointGroups, kind] }),
		ClickedEndpoint: ($, { spanName }) =>
			$.run(
				navigateTo(
					$.props,
					{
						...$.props.search,
						endpoint: $.props.search.endpoint === spanName ? undefined : spanName,
					},
					false,
				),
			),
		ClickedEndpointFilter: ($, { filter }) => $.evolve({ endpointFilter: filter }),
		ChangedEndpointQuery: ($, { value }) => $.evolve({ endpointQuery: value }),
		ClickedClearEndpointFilters: ($) => $.evolve({ endpointFilter: "all", endpointQuery: "" }),
		SteppedEndpoint: ($, { step }) => {
			const target = stepTarget(detailOf($.props, $.model, $.queries), step)
			return target === undefined
				? $.model
				: $.run(navigateTo($.props, { ...$.props.search, endpoint: target }, true))
		},
		ClosedEndpoint: ($) => $.run(navigateTo($.props, { ...$.props.search, endpoint: undefined }, true)),
		ClickedDeploy: ($, { sha, environment }) => {
			const search = $.props.search
			const isOpen = search.deploy === sha && (search.deployEnv ?? environment) === environment
			return $.run(
				navigateTo(
					$.props,
					{
						...search,
						deploy: isOpen ? undefined : sha,
						deployEnv: isOpen || environment === "" ? undefined : environment,
					},
					false,
				),
			)
		},
		ClosedDeploy: ($) =>
			$.run(navigateTo($.props, { ...$.props.search, deploy: undefined, deployEnv: undefined }, true)),
		ClearedStaleDrawer: ($, { param }) =>
			$.run(
				navigateTo(
					$.props,
					param === "endpoint"
						? { ...$.props.search, endpoint: undefined }
						: { ...$.props.search, deploy: undefined, deployEnv: undefined },
					true,
				),
			),
		GotChart: ($, { chartId, message }) =>
			$.evolve({
				charts: {
					...$.model.charts,
					[chartId]: Chart.update($.model.charts[chartId] ?? Chart.init(), message),
				},
			}),
		// A push, so Back returns to the window the drag started in.
		GotLinkedCursor: ($, { message }) =>
			LinkedCursorMessage.match(message, {
				CompletedMountLinkedCursor: () => $.model,
				SelectedChartRange: (range) =>
					$.run(navigateTo($.props, { ...$.props.search, ...zoomSearchPatch(range) }, false)),
			}),
		PickedProfileScope: ($, { scope }) => $.evolve({ profileScope: scope }),
		PickedProfileType: ($, { sampleType, sampleUnit }) =>
			$.run(
				navigateTo(
					$.props,
					{ ...$.props.search, profileType: sampleType, profileUnit: sampleUnit },
					true,
				),
			),
		PickedProfileFilter: ($, { dimension, value }) =>
			$.run(navigateTo($.props, withProfileDimension($.props.search, dimension, value), true)),
		// The URL holds the box's text as typed, less the outer spaces the input trims, so the two
		// never disagree on the filter: a half-typed pair is in the URL and filters nothing until
		// both sides are there.
		ChangedProfileAttribute: ($, { value }) =>
			$.evolve({ profileAttrSent: value }).run(
				navigateTo(
					$.props,
					{ ...$.props.search, profileAttr: value === "" ? undefined : value },
					true,
				),
			),
		// The box's own echo leaves it alone; any other text (Back, a link) re-keys it to show that.
		ReadProfileAttribute: ($, { value }) =>
			value === $.model.profileAttrSent
				? $.model
				: $.evolve({
						profileAttrSent: value,
						profileFilterResets: Num.increment($.model.profileFilterResets),
					}),
		ClickedClearProfileFilters: ($) =>
			$.evolve({
				profileAttrSent: "",
				profileFilterResets: Num.increment($.model.profileFilterResets),
			}).run(navigateTo($.props, withoutProfileFilters($.props.search), true)),
	},
	subscriptions: ($) => {
		const detail = detailOf($.props, $.model, $.queries)
		const reconcile = peekReconcile(detail)
		const isStale = isDeployStale(detail)
		return [
			reportBreadcrumbs([{ label: "Services", href: "/services" }, { label: $.props.serviceName }]),
			// The URL's endpoint opens its collapsed group, or leaves the URL once the rows cannot show it.
			Subscription.make(
				"service-endpoint-reconcile",
				reconcile === null ? "" : reconcile._tag === "Open" ? `open:${reconcile.kind}` : "clear",
				() =>
					reconcile === null
						? Stream.empty
						: Stream.make(
								reconcile._tag === "Open"
									? Msg.OpenedPeekedGroup({ kind: reconcile.kind })
									: Msg.ClearedStaleDrawer({ param: "endpoint" }),
							),
			),
			// A `?deploy=` the window no longer holds leaves the URL, so it cannot reopen on its own later.
			Subscription.make("service-profile-attribute", $.props.search.profileAttr ?? "", (value) =>
				Stream.make(Msg.ReadProfileAttribute({ value })),
			),
			Subscription.make("service-deploy-stale", isStale, (stale) =>
				stale ? Stream.make(Msg.ClearedStaleDrawer({ param: "deploy" })) : Stream.empty,
			),
		]
	},
	view: (h, model) => {
		const detail = detailOf(h.props, model, h.queries)
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					titleContent: DetailTitle(h, {
						kind: ["Service", serviceRuntimeTitle(h, detail)],
						leading: ServiceDot(h, { serviceName: detail.serviceName, size: "lg" }),
						title: [detail.serviceName],
					}),
					actions: HeaderActions(h, detail),
					tabs: Tabs(h, detail),
				},
				Body(h, detail),
			),
		)
	},
})

/** Every read and write the page needs from the app. */
export const serviceDetailLayers = [
	ResolveServiceDetailWindow.layer,
	GetServiceDetailOverview.layer,
	GetServiceDetailRefinement.layer,
	GetServiceOperations.layer,
	GetDeployOperations.layer,
	GetServiceDeploys.layer,
	ListDeployments.layer,
	ReadDeployment.layer,
	GetShippedDeploys.layer,
	GetServiceUsage.layer,
	GetServiceWorkloads.layer,
	GetServiceRuntimes.layer,
	GetServiceRuntimeMetrics.layer,
	GetServiceDependencies.layer,
	GetServiceProfile.layer,
	ListServiceOpenIssues.layer,
	ListServiceUptimeMonitors.layer,
	ListServiceSourceMaps.layer,
	GetServiceEndpoints.layer,
	GetServiceApiOverview.layer,
	GetServiceEndpointSeries.layer,
	GetServiceStatusBreakdown.layer,
	GetServiceEndpointDetail.layer,
	GetEndpointPeekSeries.layer,
	GetCommitDetail.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	RefreshServiceDetail.layer,
	RetryServiceDetail.layer,
	...appRequestsLayer,
] as const

export const ServiceDetailPage = ServiceDetailPageNoDeps.pipe(Component.provide(serviceDetailLayers))
