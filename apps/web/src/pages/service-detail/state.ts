/**
 * The service page's Model (what the user did), its read inputs, and `Detail`: the props, the Model
 * and the query results as one value the views read, the way the Foldkit page's Model held them.
 */
import { ErrorIssueId } from "@maple/domain/http"
import type { V2Deployment, V2DeploymentDetail, V2UptimeMonitor } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { parseWarehouseDateTime } from "@maple/query-client"
import { presetLabel } from "@maple/ui/lib/time-preset"
import * as Chart from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { FrameScope } from "@maple/views/kit/profiles/ProfileFlamegraph"
import {
	Number as Num,
	DateTime,
	Array as Arr,
	Option,
	Order,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import { buildServiceOpenIssuesQuery } from "../../data/error-issues"
import type { TimeWindow } from "../../data/time-range"
import type { CommitDetail, CommitFailure } from "../../kit/commit-card"
import { isResolvableSha } from "../../kit/commit-card"
import { commitMarkers, markerShas } from "../../kit/service-metrics/markers"
import type { CommitData, DetailPoint } from "../../kit/service-metrics/points"
import { mergeExactThroughput } from "@maple/web-data/warehouse/custom-charts"
import { latestRelease, type ServiceSourceMaps } from "../../kit/source-maps"
import { SortState } from "../../kit/table-sort"
import { shownTimeSearch } from "../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../route"
import { ServiceSearch } from "../../route/search"
import { nativePageProps } from "../../context"
import type { DetailInput, UptimeRead } from "../../queries/service-detail"
import { latestSnapshots } from "../../kit/deployment-resources"
import { asData } from "../overview/derive"
import type {
	ApiBucket,
	ApiOverview,
	DependencyBundle,
	Endpoint,
	EndpointDetail,
	Issue,
	Operation,
	OverviewData,
	RefinementPoint,
	RuntimeMetrics,
	ServiceDeploys,
	ServiceProfile,
	StatusRow,
	Usage,
	Workload,
} from "./data"
import {
	apiBucketSeconds,
	DEFAULT_PRESET,
	environmentsOf,
	ISSUES_DETAIL_LIMIT_MS,
	OPERATIONS_LIMIT,
	operationsBucketSeconds,
	previousWindow,
	type ServiceTab,
	singleDeploymentEnv,
	tabOf,
	windowSeconds,
} from "./derive"
import { matchesFilter, ENDPOINT_FILTERS } from "./derive-api"
import { type DeployCheck, deployChecksOf, isOpenDeploy, railOrder } from "./derive-deploys"
import { initialSort, operationTraceSearch, TRACE_DETAIL_LIMIT_SECONDS } from "./derive-tables"
import type { EndpointGroup } from "./endpoint-grouping"
import { groupsOf, visibleEndpoints } from "./endpoint-rows"
import { ENDPOINTS_LIMIT } from "./service-endpoints"
import type { ServiceRuntime } from "../../kit/service-runtimes"
import { withClause } from "../traces/list-edits"
import { profileAttributesOf, profileInstanceOf, withoutProfileSearch } from "./profile-filters"

export type Search = typeof ServiceSearch.Type

export const ServiceDetailProps = nativePageProps({ serviceName: Schema.String, search: ServiceSearch })
export type ServiceDetailProps = typeof ServiceDetailProps.Type

export const SNAPSHOT_BATCH = 3

export const ServiceDetailModel = Schema.Struct({
	/** Reloads so far (non-zero stops snapping) and the spinner. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	/** The recent deploys panel's "Show all" toggle. */
	isDeploysExpanded: Schema.Boolean,
	snapshotLimit: Schema.Number,
	/** Each tab table's sort. */
	sorts: Schema.Struct({ operations: SortState, endpoints: SortState, dependencies: SortState }),
	/** The API tab's collapsed groups ("unrouted", "probes") the user opened. */
	expandedEndpointGroups: Schema.Array(Schema.String),
	endpointFilter: Schema.Literals(ENDPOINT_FILTERS),
	endpointQuery: Schema.String,
	/** One chart Model per chart on the page, by id. */
	charts: Schema.Record(Schema.String, Chart.Model),
	/** The Profiles tab's frames: all of them, or the service's own code. */
	profileScope: FrameScope,
	/** Times the attribute box was re-keyed: a clear, or the URL changing its text from outside. */
	profileFilterResets: Schema.Number,
	/** The text the attribute box last reported, to tell its own echo from an outside change. */
	profileAttrSent: Schema.String,
})
export type ServiceDetailModel = typeof ServiceDetailModel.Type

export const initialModel: ServiceDetailModel = {
	refreshVersion: 0,
	isReloading: false,
	isDeploysExpanded: false,
	snapshotLimit: SNAPSHOT_BATCH,
	sorts: {
		operations: initialSort("operations"),
		endpoints: initialSort("endpoints"),
		dependencies: initialSort("dependencies"),
	},
	expandedEndpointGroups: [],
	endpointFilter: "all",
	endpointQuery: "",
	charts: {},
	profileScope: "all",
	profileFilterResets: 0,
	profileAttrSent: "",
}

export const DEPLOYS_RAIL = 8
export const DEPLOYS_EXPANDED = 50

// READ INPUTS

type Context = ServiceDetailProps["context"]

/** `environments` stays `undefined` for every environment; keys and payloads drop it like a missing field. */
export const detailInput = (serviceName: string, search: Search, window: TimeWindow): DetailInput => ({
	serviceName,
	startTime: window.startTime,
	endTime: window.endTime,
	environments: environmentsOf(search),
})

export const operationsInput = (serviceName: string, search: Search, window: TimeWindow) => ({
	...detailInput(serviceName, search, window),
	bucketSeconds: operationsBucketSeconds(window),
	limit: OPERATIONS_LIMIT,
})

export const dependenciesInput = (serviceName: string, search: Search, window: TimeWindow) => ({
	serviceName,
	startTime: window.startTime,
	endTime: window.endTime,
	deploymentEnv: singleDeploymentEnv(environmentsOf(search)),
})

/** `make(value)` when the value is set: a read's optional key is left out, never `undefined`. */
const whenSet = <A, B>(value: A | undefined, make: (value: A) => B): B | undefined =>
	Option.fromUndefinedOr(value).pipe(Option.map(make), Option.getOrUndefined)

/**
 * The Profiles tab reads one environment at most, the picked sample type, and the URL's filters;
 * the request's optional keys are left out otherwise.
 */
export const profileInput = (serviceName: string, search: Search, window: TimeWindow) => {
	const deploymentEnv = singleDeploymentEnv(environmentsOf(search))
	const attributes = Option.liftPredicate(profileAttributesOf(search), Arr.isReadonlyArrayNonEmpty)
	return {
		serviceName,
		startTime: window.startTime,
		endTime: window.endTime,
		...Option.match(Option.fromUndefinedOr(deploymentEnv), {
			onNone: () => undefined,
			onSome: (deploymentEnv) => ({ deploymentEnv }),
		}),
		...whenSet(search.profileType, (sampleType) => ({ sampleType })),
		...whenSet(search.profileUnit, (sampleUnit) => ({ sampleUnit })),
		...whenSet(profileInstanceOf(search), (serviceInstanceId) => ({ serviceInstanceId })),
		...Option.getOrUndefined(Option.map(attributes, (pairs) => ({ attributes: pairs }))),
	}
}

/** The errors panel's window: the page's, or its last 90 days when it is longer. */
const issuesWindow = (window: TimeWindow): TimeWindow & { readonly isLimited: boolean } => {
	const endMs = parseWarehouseDateTime(window.endTime)
	const isLimited = Num.subtract(endMs, parseWarehouseDateTime(window.startTime)) > ISSUES_DETAIL_LIMIT_MS
	return {
		startTime: isLimited
			? DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(endMs, ISSUES_DETAIL_LIMIT_MS)))
			: window.startTime,
		endTime: window.endTime,
		isLimited,
	}
}

/** The errors panel's query: one selected environment scopes it to its window. */
export const issuesQuery = (serviceName: string, search: Search, window: TimeWindow) => {
	const environments = environmentsOf(search)
	const environment = environments?.length === 1 ? environments[0] : undefined
	const { startTime, endTime } = issuesWindow(window)
	return buildServiceOpenIssuesQuery(serviceName, {
		...Option.match(Option.fromUndefinedOr(environment), {
			onNone: () => undefined,
			onSome: (environment) => ({ environment }),
		}),
		startTime,
		endTime,
	})
}

export const usageInput = (serviceName: string, window: TimeWindow) => ({
	service: serviceName,
	...window,
	...previousWindow(window),
})

export const workloadsInput = (serviceName: string, window: TimeWindow) => ({
	services: [serviceName],
	...window,
})

export const endpointsInput = (serviceName: string, search: Search, window: TimeWindow) => ({
	...detailInput(serviceName, search, window),
	limit: ENDPOINTS_LIMIT,
})

export const apiOverviewInput = (serviceName: string, search: Search, window: TimeWindow) => ({
	...detailInput(serviceName, search, window),
	...previousWindow(window),
	bucketSeconds: apiBucketSeconds(window),
})

/** Sampling is on in the loaded overview: the refinement then reads the exact volume. */
export const samplingActive = (overview: AsyncData.AsyncData<OverviewData, LoadFailure>): boolean =>
	Option.match(AsyncData.getData(overview), {
		onNone: () => false,
		onSome: (data) => Arr.some(data.points, (point) => point.hasSampling),
	})

/** Row sparklines for the busiest endpoints; the read takes at most 50 names. */
const SPARKLINE_ENDPOINTS = 50

/** Groups the probes and unrouted paths fold into; their rows stay hidden until opened. */
export const isCollapsedKind = (kind: string) => kind === "probes" || kind === "unrouted"

/** The busiest endpoints the table can show, sorted so the key is stable. */
export const seriesSpanNames = (endpoints: ReadonlyArray<Endpoint>, sort: SortState): ReadonlyArray<string> =>
	Arr.sort(
		Arr.map(
			Arr.sort(
				Arr.flatMap(
					Arr.filter(groupsOf(endpoints, sort), (group) => !isCollapsedKind(group.kind)),
					(group: EndpointGroup<Endpoint>) => group.endpoints,
				),
				Order.flip(Order.mapInput(Order.Number, (endpoint: Endpoint) => endpoint.estimatedSpanCount)),
			).slice(0, SPARKLINE_ENDPOINTS),
			(endpoint) => endpoint.spanName,
		),
		Order.String,
	)

// THE VIEW'S STATE

type Data<A> = AsyncData.AsyncData<A, LoadFailure>

/** What every view of the page reads, as the Foldkit page's Model held it. */
export type Detail = Readonly<{
	serviceName: string
	search: Search
	context: Context
	tab: ServiceTab
	nowMs: number | null
	window: TimeWindow | null
	overview: Data<OverviewData>
	refinement: Data<ReadonlyArray<RefinementPoint>>
	operations: Data<ReadonlyArray<Operation>>
	endpoints: Data<ReadonlyArray<Endpoint>>
	apiOverview: Data<ApiOverview>
	endpointSeries: Data<ReadonlyArray<ApiBucket>>
	statusBreakdown: Data<ReadonlyArray<StatusRow>>
	issues: Data<ReadonlyArray<Issue>>
	deploys: Data<ServiceDeploys>
	recorded: Data<ReadonlyArray<V2Deployment>>
	snapshots: ReadonlyArray<Data<V2DeploymentDetail>>
	moreSnapshots: number
	usage: Data<Usage>
	uptimeMonitors: Data<ReadonlyArray<V2UptimeMonitor>>
	canCreateUptimeMonitors: boolean
	sourceMaps: Data<ServiceSourceMaps>
	workloads: Data<ReadonlyArray<Workload>>
	runtimes: Data<ReadonlyArray<ServiceRuntime>>
	runtimeMetrics: Data<RuntimeMetrics>
	dependencies: Data<DependencyBundle>
	profile: Data<ServiceProfile>
	/** The deploy drawer's operations either side of the deploy, and the commit's other deploys. */
	deployBefore: Data<ReadonlyArray<Operation>>
	deployAfter: Data<ReadonlyArray<Operation>>
	shipped: Data<ServiceDeploys>
	/** The endpoint drawer's details by span name (the peeked row and its neighbours, warmed). */
	endpointDetails: Readonly<Record<string, Data<EndpointDetail>>>
	/** The peeked endpoint's buckets when the tab's series read leaves it out. */
	peekSeries: Data<ReadonlyArray<ApiBucket>>
	/** Commits by sha, shared by the deploy rows, the callout and the marker labels. */
	commits: Readonly<Record<string, CommitData>>
	isDeploysExpanded: boolean
	sorts: ServiceDetailModel["sorts"]
	expandedEndpointGroups: ReadonlyArray<string>
	endpointFilter: ServiceDetailModel["endpointFilter"]
	endpointQuery: string
	charts: Readonly<Record<string, Chart.Model>>
	themeColors: ThemeColors | null
	isChartRuntimeReady: boolean
	isReloading: boolean
	profileScope: FrameScope
	profileFilterResets: number
}>

type Result<A, E = LoadFailure> = AsyncResult.AsyncResult<A, E>

/** One commit lookup of the `queryMany` entry, as `h.queries` opens it. */
export type CommitEntry = Readonly<{
	args: { readonly sha: string }
	result: Result<CommitDetail, CommitFailure>
}>

/** One endpoint detail of the `queryMany` entry. */
export type EndpointDetailEntry = Readonly<{
	args: { readonly input: { readonly spanName: string } }
	result: Result<EndpointDetail>
}>

/** The query results `Detail` derives from. */
export type DetailQueries = Readonly<{
	window: Result<Readonly<{ window: TimeWindow; nowMs: number }>, never>
	overview: Result<OverviewData>
	refinement: Result<ReadonlyArray<RefinementPoint>>
	operations: Result<ReadonlyArray<Operation>>
	endpoints: Result<ReadonlyArray<Endpoint>>
	apiOverview: Result<ApiOverview>
	endpointSeries: Result<ReadonlyArray<ApiBucket>>
	statusBreakdown: Result<ReadonlyArray<StatusRow>>
	issues: Result<ReadonlyArray<Issue>>
	deploys: Result<ServiceDeploys>
	recorded?: Result<ReadonlyArray<V2Deployment>>
	snapshots?: ReadonlyArray<{ readonly result: Result<V2DeploymentDetail> }>
	usage: Result<Usage>
	uptime: Result<UptimeRead>
	sourceMaps: Result<ServiceSourceMaps>
	workloads: Result<ReadonlyArray<Workload>>
	runtimes: Result<ReadonlyArray<ServiceRuntime>>
	runtimeMetrics: Result<RuntimeMetrics>
	dependencies: Result<DependencyBundle>
	profile: Result<ServiceProfile>
	deployBefore: Result<ReadonlyArray<Operation>>
	deployAfter: Result<ReadonlyArray<Operation>>
	shipped: Result<ServiceDeploys>
	endpointDetails: ReadonlyArray<EndpointDetailEntry>
	peekSeries: Result<ReadonlyArray<ApiBucket>>
	commits: ReadonlyArray<CommitEntry>
	chartRuntime: Result<unknown>
	themeColors: Result<ThemeColors, never>
}>

/** A commit lookup as the deploy rows read it: loading until it answers, its failure by tag. */
const commitData = (result: Result<CommitDetail, CommitFailure>): CommitData =>
	AsyncResult.matchWithError(result, {
		onInitial: (): CommitData => AsyncData.Loading(),
		onError: (error): CommitData => AsyncData.Failure({ error }),
		onDefect: (): CommitData => AsyncData.Failure({ error: { tag: "" } }),
		onSuccess: ({ value }): CommitData => AsyncData.Success({ data: value }),
	})

export const windowOf = (queries: Pick<DetailQueries, "window">) =>
	AsyncResult.isSuccess(queries.window) ? queries.window.value : null

/** Read only the newest graph per stack/stage, then load matching graphs in small batches. */
export const serviceSnapshots = (
	props: ServiceDetailProps,
	records: readonly V2Deployment[],
	window: TimeWindow,
) =>
	Arr.filter(
		latestSnapshots(records, parseWarehouseDateTime(window.endTime), environmentsOf(props.search)),
		(d) => d.services.includes(props.serviceName),
	)

export const detailOf = (
	props: ServiceDetailProps,
	model: ServiceDetailModel,
	queries: DetailQueries,
): Detail => {
	const resolved = windowOf(queries)
	const uptime = asData(queries.uptime)
	const recorded =
		props.context.canReadDeployments && props.context.pinnedNamespace === null && queries.recorded
			? asData(queries.recorded)
			: AsyncData.Idle()
	const records = AsyncData.getOrElse(recorded, () => [])
	const moreSnapshots =
		resolved && records.length > model.snapshotLimit
			? Num.ReducerMax.combine(
					0,
					Num.subtract(
						serviceSnapshots(props, records, resolved.window).length,
						model.snapshotLimit,
					),
				)
			: 0
	return {
		serviceName: props.serviceName,
		search: props.search,
		context: props.context,
		tab: tabOf(props.search, props.context),
		nowMs: resolved?.nowMs ?? null,
		window: resolved?.window ?? null,
		overview: asData(queries.overview),
		refinement: asData(queries.refinement),
		operations: asData(queries.operations),
		endpoints: asData(queries.endpoints),
		apiOverview: asData(queries.apiOverview),
		endpointSeries: asData(queries.endpointSeries),
		statusBreakdown: asData(queries.statusBreakdown),
		issues: asData(queries.issues),
		deploys: asData(queries.deploys),
		snapshots: Arr.map(queries.snapshots ?? [], (e) => asData(e.result)),
		recorded,
		moreSnapshots,
		usage: asData(queries.usage),
		uptimeMonitors: AsyncData.map(uptime, (read) => read.monitors),
		canCreateUptimeMonitors: Option.match(AsyncData.getData(uptime), {
			onNone: () => false,
			onSome: (read) => Policy.can(read.grants, "uptime_monitors:manage"),
		}),
		sourceMaps: asData(queries.sourceMaps),
		workloads: asData(queries.workloads),
		runtimes: asData(queries.runtimes),
		runtimeMetrics: asData(queries.runtimeMetrics),
		dependencies: asData(queries.dependencies),
		profile: asData(queries.profile),
		deployBefore: asData(queries.deployBefore),
		deployAfter: asData(queries.deployAfter),
		shipped: asData(queries.shipped),
		endpointDetails: Rec.fromEntries(
			Arr.map(queries.endpointDetails, (entry) => [entry.args.input.spanName, asData(entry.result)]),
		),
		peekSeries: asData(queries.peekSeries),
		commits: Rec.fromEntries(
			Arr.map(queries.commits, (entry) => [entry.args.sha, commitData(entry.result)]),
		),
		isDeploysExpanded: model.isDeploysExpanded,
		sorts: model.sorts,
		expandedEndpointGroups: model.expandedEndpointGroups,
		endpointFilter: model.endpointFilter,
		endpointQuery: model.endpointQuery,
		charts: model.charts,
		themeColors: AsyncResult.isSuccess(queries.themeColors) ? queries.themeColors.value : null,
		isChartRuntimeReady: AsyncResult.isSuccess(queries.chartRuntime),
		isReloading: model.isReloading,
		profileScope: model.profileScope,
		profileFilterResets: model.profileFilterResets,
	}
}

/** Every sha the Overview resolves: the marker labels, the deploy rows on screen and the source maps' release. */
export const overviewShas = (
	detail: Pick<Detail, "overview" | "nowMs" | "window" | "deploys" | "sourceMaps" | "isDeploysExpanded">,
): ReadonlyArray<string> => {
	const markers = Option.match(AsyncData.getData(detail.overview), {
		onNone: () => [],
		onSome: (overview) =>
			markerShas(
				commitMarkers(
					overview.releases,
					Arr.map(overview.points, (point) => point.bucket),
					{},
				),
			),
	})
	const rows = Arr.map(
		railOrder(deployChecksOf(detail)).slice(
			0,
			detail.isDeploysExpanded ? DEPLOYS_EXPANDED : DEPLOYS_RAIL,
		),
		(check) => check.sha,
	)
	const release = Option.match(AsyncData.getData(detail.sourceMaps), {
		onNone: () => undefined,
		onSome: (page) => latestRelease(page.maps)?.version,
	})
	const uploaded = release === undefined || release === null ? [] : [release]
	return [...new Set([...markers, ...Arr.filter([...rows, ...uploaded], isResolvableSha)])]
}

// THE TABLE AND THE DRAWERS

/** The table's rows in screen order: the filter, the search and the sort applied. */
export const tableRows = (
	detail: Pick<Detail, "endpoints" | "endpointFilter" | "endpointQuery" | "sorts">,
	expanded: ReadonlyArray<string>,
): ReadonlyArray<Endpoint> =>
	visibleEndpoints(
		groupsOf(
			Arr.filter(
				AsyncData.getOrElse(detail.endpoints, () => []),
				(endpoint) => matchesFilter(endpoint, detail.endpointFilter, detail.endpointQuery),
			),
			detail.sorts.endpoints,
		),
		expanded,
	)

/** The peeked endpoint, where it sits in the table and the rows a step lands on. */
export type Peek = Readonly<{
	endpoint: Endpoint
	index: number
	count: number
	neighbors: ReadonlyArray<Endpoint>
}>

/** The peek over the table's visible rows; a span name no row matches means the drawer is closed. */
export const resolvePeek = (rows: ReadonlyArray<Endpoint>, spanName: string | undefined): Peek | null => {
	if (spanName === undefined) return null
	return Option.getOrNull(
		Option.flatMap(
			Arr.findFirstIndex(rows, (row) => row.spanName === spanName),
			(index) =>
				Option.map(Option.fromUndefinedOr(rows[index]), (endpoint) => ({
					endpoint,
					index,
					count: rows.length,
					neighbors: Arr.filter(
						[rows[Num.decrement(index)], rows[Num.increment(index)]],
						(row) => row !== undefined,
					),
				})),
		),
	)
}

/** The drawer's endpoint on the API tab, `null` elsewhere or when no row matches. */
export const peekOf = (detail: Detail): Peek | null =>
	detail.tab === "api"
		? resolvePeek(tableRows(detail, detail.expandedEndpointGroups), detail.search.endpoint)
		: null

/**
 * What the URL's endpoint needs once the endpoints settled: its collapsed group opened, or (gone from
 * the window, hidden by the filter) to leave the URL so it cannot reopen on its own later.
 */
export const peekReconcile = (
	detail: Detail,
): Readonly<{ _tag: "Open"; kind: string }> | Readonly<{ _tag: "Clear" }> | null => {
	const spanName = detail.search.endpoint
	if (spanName === undefined || detail.tab !== "api" || !AsyncData.isSuccess(detail.endpoints)) return null
	if (Arr.some(tableRows(detail, detail.expandedEndpointGroups), (row) => row.spanName === spanName))
		return null
	const group = Option.getOrUndefined(
		Arr.findFirst(
			groupsOf(detail.endpoints.data, detail.sorts.endpoints),
			(candidate) =>
				isCollapsedKind(candidate.kind) &&
				Arr.some(candidate.endpoints, (row) => row.spanName === spanName),
		),
	)
	return group === undefined || detail.expandedEndpointGroups.includes(group.kind)
		? { _tag: "Clear" }
		: { _tag: "Open", kind: group.kind }
}

/** The open deploy: the newest check of `?deploy=`'s commit, on the Overview only. */
export const deployPeekOf = (detail: Detail): DeployCheck | null =>
	detail.tab !== "overview" || detail.search.deploy === undefined
		? null
		: Option.getOrNull(
				Arr.findFirst(deployChecksOf(detail), (check) => isOpenDeploy(detail.search, check)),
			)

/** A `?deploy=` the loaded deploys no longer hold. */
export const isDeployStale = (detail: Detail): boolean =>
	deployPeekOf(detail) === null &&
	detail.search.deploy !== undefined &&
	detail.tab === "overview" &&
	AsyncData.isSuccess(detail.deploys)

// URLS

export const searchHref = (serviceName: string, search: Search) =>
	hrefOf(AppRoute.Service({ serviceName, search }))

/**
 * Overview leaves the URL, and the drawers close. A click on the Profiles tab while on it
 * keeps its sample type and filters: only leaving the tab drops them.
 */
export const tabSearch = (search: Search, tab: ServiceTab): Search => ({
	...(tab === "profiles" ? search : withoutProfileSearch(search)),
	endpoint: undefined,
	deploy: undefined,
	deployEnv: undefined,
	tab: tab === "overview" ? undefined : tab,
})

/** A drill-down's window: the raw URL window, or its last 30 days when it is longer. */
const traceWindow = (search: Search, window: TimeWindow | null) =>
	window !== null && windowSeconds(window) > TRACE_DETAIL_LIMIT_SECONDS
		? {
				startTime: DateTime.formatIso(
					DateTime.makeUnsafe(
						Num.subtract(
							parseWarehouseDateTime(window.endTime),
							Num.multiply(TRACE_DETAIL_LIMIT_SECONDS, 1000),
						),
					),
				),
				endTime: window.endTime,
				timePreset: undefined,
			}
		: { startTime: search.startTime, endTime: search.endTime, timePreset: search.timePreset }

/** The trace search a click on an operation or endpoint row opens. */
export const traceSearch = (
	serviceName: string,
	search: Search,
	window: TimeWindow | null,
	spanName: string,
) =>
	operationTraceSearch({
		serviceName,
		spanName,
		environments: environmentsOf(search),
		...traceWindow(search, window),
	})

/** A status code's link in the API tab: the service's server spans that answered with it. */
export const statusTracesHref = (
	serviceName: string,
	search: Search,
	window: TimeWindow | null,
	statusCode: string,
) => {
	const { spanNames: _, ...service } = traceSearch(serviceName, search, window, "")
	return hrefOf(
		AppRoute.Traces({
			search: withClause({ ...service, httpStatusCodes: [statusCode] }, 'span.kind = "Server"'),
		}),
	)
}

/** A Dependencies row's /traces search: the service's spans to that target. */
export const dependencyTracesHref = (
	serviceName: string,
	search: Search,
	window: TimeWindow | null,
	whereClause: string,
) =>
	hrefOf(
		AppRoute.Traces({
			search: withClause({ services: [serviceName], ...traceWindow(search, window) }, whereClause),
		}),
	)

/** A Dependencies service row's link: that service's page over the same window and environments. */
export const dependencyServiceHref = (serviceName: string, search: Search) =>
	hrefOf(
		AppRoute.Service({
			serviceName,
			search: {
				environments: search.environments,
				startTime: search.startTime,
				endTime: search.endTime,
				timePreset: search.timePreset,
			},
		}),
	)

/** The error hub on this service, in the environment the open issues panel reads. */
export const serviceIssuesHref = (serviceName: string, search: Search) => {
	const environments = environmentsOf(search)
	const environment = environments?.length === 1 ? environments[0] : undefined
	return hrefOf(
		AppRoute.Errors({
			search: { service: serviceName, env: environment },
		}),
	)
}

const decodeIssueId = Schema.decodeOption(ErrorIssueId)

/** The errors panel's window as a URL: the page's own range unless the panel read less of it. */
const issueTimeSearch = (search: Search, window: TimeWindow | null) => {
	const read = window === null ? null : issuesWindow(window)
	return read?.isLimited === true
		? { startTime: read.startTime, endTime: read.endTime }
		: shownTimeSearch(search, DEFAULT_PRESET)
}

/** One issue's page over the window the panel read, so its hits match the row that links it. */
export const serviceIssueHref = (issueId: string, page: Pick<Detail, "search" | "window">): string =>
	Option.match(decodeIssueId(issueId), {
		// A throw here would blank the whole page over one link.
		onNone: () => `/errors/issues/${encodeURIComponent(issueId)}`,
		onSome: (id) =>
			hrefOf(AppRoute.ErrorIssue({ issueId: id, search: issueTimeSearch(page.search, page.window) })),
	})

/** "ingest · production · last 12 hours": what the drawer's numbers are scoped to. */
export const scopeLabel = (serviceName: string, search: Search): string => {
	const environments = environmentsOf(search)
	const environment = environments === undefined ? "all environments" : Arr.join(environments, ", ")
	const preset = search.timePreset ?? (search.startTime === undefined ? DEFAULT_PRESET : undefined)
	const range = preset === undefined ? "custom range" : Str.toLowerCase(presetLabel(preset))
	return Arr.join([serviceName, environment, range], " · ")
}

/** The resolved window in epoch ms; before the clock is read, an empty one. */
export const windowMs = (window: TimeWindow | null) =>
	window === null
		? { startMs: 0, endMs: 0 }
		: { startMs: parseWarehouseDateTime(window.startTime), endMs: parseWarehouseDateTime(window.endTime) }

/** The overview series with the exact pre-sampling volume merged by bucket (`mergeExactThroughput`). */
export const mergedPoints = (detail: Pick<Detail, "overview" | "refinement">): ReadonlyArray<DetailPoint> => {
	const base = AsyncData.getOrElse(
		AsyncData.map(detail.overview, (data) => data.points),
		() => [],
	)
	const exact = AsyncData.getOrElse(detail.refinement, () => [])
	return mergeExactThroughput(base, new Map(Arr.map(exact, (point) => [point.bucket, point.throughput])))
}
