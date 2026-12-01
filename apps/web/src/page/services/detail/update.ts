import * as HoverCard from "@maple/views/ui/hover-card"
import { initMarkerCard } from "../../kit/service-metrics/marker-card"
import { zoomSearchPatch } from "../../kit/chart-zoom"
import { pickerStep } from "../../kit/page-time"
import { keyed as keyedStep, runSteps, type Step as KitStep } from "../../kit/keyed-step"
import { chartEnvHandlers } from "@maple/views/charts/chart-env"
import type { RequestMode } from "@maple/views/data/keyed"
import * as Policy from "@maple/domain/policy"
import { UPTIME_LIST_LIMIT } from "../../kit/uptime/commands"
import { latestRelease, SERVICE_SOURCE_MAPS_LIMIT } from "../../kit/source-maps"
import { ENDPOINTS_LIMIT } from "./service-endpoints"
import { buildServiceOpenIssuesQuery } from "../../../data/error-issues"
import { parseWarehouseDateTime } from "@maple/query-engine"
import { Option, type Result, Array as Arr, Record as Rec, Order } from "effect"
import { AsyncData, Command } from "foldkit"
import * as Chart from "@maple/views/charts/chart"
import { LoadChartRuntime } from "@maple/views/charts/chart-runtime"
import * as ProfileFlamegraph from "@maple/views/profiles/profile-flamegraph"
import * as CopyButton from "@maple/views/ui/copy-button"
import * as Keyed from "@maple/views/data/keyed"
import { requestKey } from "@maple/views/data/request-key"
import { commitDetailKey, isResolvableSha } from "../../kit/commit-card"
import { resolveWindow, type TimeWindow } from "../../../data/time-range"
import type { Resources } from "../../../platform/resources"
import { AppRoute, hrefOf } from "../../../route"
import * as Select from "@maple/views/ui/select"
import { type PageContext, PageOutMessage, type PageReturn } from "../../contract"
import * as TimeRangePicker from "../../kit/time-range-picker"
import {
	CompleteReloadSpin,
	type DetailInput,
	ResolveClock,
	FetchApiOverview,
	FetchCommit,
	FetchDependencies,
	FetchDeploys,
	FetchEndpointSeries,
	FetchEndpoints,
	FetchStatusBreakdown,
	FetchIssues,
	FetchOperations,
	FetchOverview,
	FetchProfile,
	FetchRefinement,
	FetchUptimeMonitors,
	FetchSourceMaps,
	FetchUsage,
	FetchWorkloads,
	FetchRuntimes,
} from "./command"
import {
	ALL_ENVIRONMENTS,
	DEFAULT_PRESET,
	environmentsOf,
	ISSUES_DETAIL_LIMIT_MS,
	OPERATIONS_LIMIT,
	apiBucketSeconds,
	operationsBucketSeconds,
	previousWindow,
	type ServiceTab,
	singleDeploymentEnv,
	tabOf,
	windowSeconds,
} from "./derive"
import { stepEnvironmentSelect } from "../../kit/environment-switcher"
import { initialSort, nextSort, operationTraceSearch, TRACE_DETAIL_LIMIT_SECONDS } from "./derive-tables"
import { type DeployCheck, dataEndOf, deployChecksOf, isOpenDeploy, railOrder } from "./derive-deploys"
import { matchesFilter } from "./derive-api"
import * as DeployPeek from "./deploy-peek/model"
import * as DeployPeekUpdate from "./deploy-peek/update"
import * as EndpointPeek from "./endpoint-peek/model"
import * as EndpointPeekUpdate from "./endpoint-peek/update"
import { Message, type RetryTarget } from "./message"
import type { Model } from "./model"
import type { Endpoint } from "./model-tabs"
import { groupsOf, visibleEndpoints } from "./view-api"
import { type Commit, type CommitFailure } from "../../kit/service-metrics/points"
import { commitMarkers, markerShas } from "../../kit/service-metrics/markers"

export type Return = PageReturn<Model, Message>

type Step = KitStep<Model, Message>

const NONE: Step = { patch: {}, commands: [] }

/** `sync` runs after every answer, so a failed key is not loaded again until a retry or Reload. */
const keyed = <A, E>(
	slot: Keyed.Keyed<A, E>,
	key: string,
	mode: Keyed.RequestMode,
	write: (next: Keyed.Keyed<A, E>) => Partial<Model>,
	fetch: (key: string) => Command.Command<Message, never, Resources>,
): Step => keyedStep(slot, key, mode, write, fetch, { keepFailure: true })

/** The URL's window, `12h` when it names none; snapped until a Reload. */
export const windowOf = (model: Model, context: PageContext, nowMs: number): TimeWindow =>
	resolveWindow(
		{
			startTime: model.search.startTime,
			endTime: model.search.endTime,
			preset: model.search.timePreset ?? DEFAULT_PRESET,
			snap: model.refreshVersion === 0,
			timeZone: context.timeZone,
		},
		nowMs,
	)

/** `environments` stays `undefined` for every environment; keys and payloads drop it like a missing field. */
export const detailInput = (model: Model, window: TimeWindow): DetailInput => ({
	serviceName: model.serviceName,
	startTime: window.startTime,
	endTime: window.endTime,
	environments: environmentsOf(model.search),
})

type Steps = ReadonlyArray<(model: Model) => Step>

/** The header's environment switcher reads the overview on every tab. */
const overviewStep =
	(context: PageContext, window: TimeWindow, mode: RequestMode) =>
	(model: Model): Step => {
		const input = detailInput(model, window)
		return keyed(
			model.overview,
			requestKey(context.orgId, "getServiceDetailOverview", { data: input }),
			mode,
			(overview) => ({ overview }),
			(key) => FetchOverview({ key, input }),
		)
	}

/** The Overview panel and the Operations tab share the key. */
const operationsStep =
	(context: PageContext, window: TimeWindow, mode: RequestMode) =>
	(model: Model): Step => {
		const input = {
			...detailInput(model, window),
			bucketSeconds: operationsBucketSeconds(window),
			limit: OPERATIONS_LIMIT,
		}
		return keyed(
			model.operations,
			requestKey(context.orgId, "getServiceOperations", { data: input }),
			mode,
			(operations) => ({ operations }),
			(key) => FetchOperations({ key, input }),
		)
	}

/** The dependency strip and the Dependencies tab share the key. */
const dependenciesStep =
	(context: PageContext, window: TimeWindow, mode: RequestMode) =>
	(model: Model): Step => {
		const input = {
			serviceName: model.serviceName,
			startTime: window.startTime,
			endTime: window.endTime,
			deploymentEnv: singleDeploymentEnv(environmentsOf(model.search)),
		}
		return keyed(
			model.dependencies,
			requestKey(context.orgId, "getServiceDependenciesBundle", { data: input }),
			mode,
			(dependencies) => ({ dependencies }),
			(key) => FetchDependencies({ key, input }),
		)
	}

/** The Profiles tab's flame chart and top functions: one environment at most. */
const profileStep =
	(context: PageContext, window: TimeWindow, mode: RequestMode) =>
	(model: Model): Step => {
		const deploymentEnv = singleDeploymentEnv(environmentsOf(model.search))
		const input = {
			serviceName: model.serviceName,
			startTime: window.startTime,
			endTime: window.endTime,
			// The request's optional keys are left out, never `undefined`.
			...(deploymentEnv !== undefined && { deploymentEnv }),
		}
		return keyed(
			model.profile,
			requestKey(context.orgId, "getProfile", { data: input }),
			mode,
			(profile) => ({ profile }),
			(key) => FetchProfile({ key, input }),
		)
	}

/** Sampling verdict from the loaded overview (`samplingActive`), part of the refinement key. */
const samplingActive = (model: Model): boolean =>
	Option.match(AsyncData.getData(model.overview.data), {
		onNone: () => false,
		onSome: (overview) => Arr.some(overview.points, (point) => point.hasSampling),
	})

/** The errors panel's query: one selected environment scopes it to the window, capped at 90 days. */
const issuesQuery = (model: Model, window: TimeWindow) => {
	const environments = environmentsOf(model.search)
	const environment = environments?.length === 1 ? environments[0] : undefined
	const endMs = parseWarehouseDateTime(window.endTime)
	const isLimited = endMs - parseWarehouseDateTime(window.startTime) > ISSUES_DETAIL_LIMIT_MS
	return buildServiceOpenIssuesQuery(model.serviceName, {
		...(environment !== undefined && { environment }),
		startTime: isLimited ? new Date(endMs - ISSUES_DETAIL_LIMIT_MS).toISOString() : window.startTime,
		endTime: window.endTime,
	})
}

/** Every sha the Overview resolves: the marker labels and the deploy rows on screen. */
const overviewShas = (model: Model): ReadonlyArray<string> => {
	const markers = Option.match(AsyncData.getData(model.overview.data), {
		onNone: () => [],
		onSome: (overview) =>
			markerShas(
				commitMarkers(
					overview.releases,
					Arr.map(overview.points, (point) => point.bucket),
					model.commits,
				),
			),
	})
	const rows = Arr.map(
		railOrder(deployChecksOf(model)).slice(0, model.isDeploysExpanded ? DEPLOYS_EXPANDED : DEPLOYS_RAIL),
		(check) => check.sha,
	)
	// The Source maps card links its release's commit, which may predate the window's deploys.
	const release = Option.match(AsyncData.getData(model.sourceMaps.data), {
		onNone: () => undefined,
		onSome: (page) => latestRelease(page.maps)?.version,
	})
	const uploaded = release === undefined || release === null ? [] : [release]
	return [...new Set([...markers, ...Arr.filter([...rows, ...uploaded], isResolvableSha)])]
}

export const DEPLOYS_RAIL = 8
export const DEPLOYS_EXPANDED = 50

/** A commit is cached per sha for the page's life; only missing ones are requested. */
const commitsStep =
	(context: PageContext) =>
	(model: Model): Step => {
		const missing = Arr.filter(overviewShas(model), (sha) => model.commits[sha] === undefined)
		return missing.length === 0
			? NONE
			: {
					patch: {
						commits: {
							...model.commits,
							...Rec.fromEntries(Arr.map(missing, (sha) => [sha, AsyncData.Loading()])),
						},
					},
					commands: Arr.map(missing, (sha) =>
						FetchCommit({ key: commitDetailKey(context.orgId, sha), sha }),
					),
				}
	}

/** Where the service runs: the Overview's footprint card. */
const runsOnSteps = (context: PageContext, window: TimeWindow, mode: RequestMode): Steps => [
	(model) => {
		const input = { services: [model.serviceName], ...window }
		return keyed(
			model.workloads,
			requestKey(context.orgId, "getServiceWorkloads", { data: input }),
			mode,
			(workloads) => ({ workloads }),
			(key) => FetchWorkloads({ key, input }),
		)
	},
	(model) => {
		const input = { services: [model.serviceName], ...window }
		return keyed(
			model.runtimes,
			requestKey(context.orgId, "getServiceRuntimes", { data: input }),
			mode,
			(runtimes) => ({ runtimes }),
			(key) => FetchRuntimes({ key, input }),
		)
	},
]

const overviewTabSteps = (context: PageContext, window: TimeWindow, mode: RequestMode): Steps => [
	operationsStep(context, window, mode),
	...runsOnSteps(context, window, mode),
	(model) => {
		const query = issuesQuery(model, window)
		// "Load": Reload re-requests it only when its key moved (an environment's window).
		return keyed(
			model.issues,
			requestKey(context.orgId, "errorIssues.list", { query }),
			"Load",
			(issues) => ({ issues }),
			(key) => FetchIssues({ key, query }),
		)
	},
	(model) => {
		const input = { service: model.serviceName, ...window, ...previousWindow(window) }
		return keyed(
			model.usage,
			requestKey(context.orgId, "getServiceUsage", { data: input }),
			mode,
			(usage) => ({ usage }),
			(key) => FetchUsage({ key, input }),
		)
	},
	dependenciesStep(context, window, mode),
	(model) => {
		const input = detailInput(model, window)
		return keyed(
			model.deploys,
			requestKey(context.orgId, "getServiceDeploys", { data: input }),
			mode,
			(deploys) => ({ deploys }),
			(key) => FetchDeploys({ key, input }),
		)
	},
	(model) => {
		const input = { ...detailInput(model, window), samplingActive: samplingActive(model) }
		// The function answers `[]` without a request unless sampling is on over every environment.
		return !input.samplingActive || input.environments !== undefined
			? NONE
			: keyed(
					model.refinement,
					requestKey(context.orgId, "getServiceDetailThroughputRefinement", { data: input }),
					// "Load" too: only a moved key re-requests it.
					"Load",
					(refinement) => ({ refinement }),
					(key) => FetchRefinement({ key, input }),
				)
	},
	commitsStep(context),
	// Not windowed: a Reload revalidates it, a window change leaves it alone.
	(model) =>
		keyed(
			model.uptimeMonitors,
			requestKey(context.orgId, "uptimeMonitors.list", { query: { limit: UPTIME_LIST_LIMIT } }),
			mode,
			(uptimeMonitors) => ({ uptimeMonitors }),
			(key) => FetchUptimeMonitors({ key }),
		),
	// Not windowed either: uploads come with deploys, not with the time range.
	(model) =>
		keyed(
			model.sourceMaps,
			requestKey(context.orgId, "sourceMaps.list", {
				query: { service: model.serviceName, limit: SERVICE_SOURCE_MAPS_LIMIT },
			}),
			mode,
			(sourceMaps) => ({ sourceMaps }),
			(key) => FetchSourceMaps({ key, serviceName: model.serviceName }),
		),
]

const tabSteps = (model: Model, context: PageContext, window: TimeWindow, mode: RequestMode): Steps => {
	switch (tabOf(model.search, context)) {
		case "overview":
			return overviewTabSteps(context, window, mode)
		case "profiles":
			return [profileStep(context, window, mode)]
		case "operations":
			return [operationsStep(context, window, mode)]
		case "dependencies":
			return [dependenciesStep(context, window, mode)]
		case "api":
			return apiTabSteps(context, window, mode)
	}
}

/** Row sparklines for the busiest endpoints; the read takes at most 50 names. */
const SPARKLINE_ENDPOINTS = 50

const loadedEndpoints = (model: Model): ReadonlyArray<Endpoint> =>
	AsyncData.getOrElse(model.endpoints.data, () => [])

/** Groups the probes and unrouted paths fold into; their rows stay hidden until opened. */
const isCollapsedKind = (kind: string) => kind === "probes" || kind === "unrouted"

/**
 * The busiest endpoints the table can show, sorted so the key is stable. Read from data that
 * answers the current window (a Refresh keeps it), never from rows retained across a change.
 */
export const seriesSpanNames = (model: Model): ReadonlyArray<string> =>
	model.endpoints.retained === true
		? []
		: Arr.sort(
				Arr.map(
					Arr.sort(
						Arr.flatMap(
							Arr.filter(
								groupsOf(loadedEndpoints(model), model.sorts.endpoints),
								(group) => !isCollapsedKind(group.kind),
							),
							(group: ReturnType<typeof groupsOf>[number]) => group.endpoints,
						),
						Order.flip(
							Order.mapInput(Order.Number, (endpoint: Endpoint) => endpoint.estimatedSpanCount),
						),
					).slice(0, SPARKLINE_ENDPOINTS),
					(endpoint) => endpoint.spanName,
				),
				Order.String,
			)

/** What the API tab reads: the endpoints, the KPI overview, the status rows and the sparklines. */
const apiTabSteps = (context: PageContext, window: TimeWindow, mode: RequestMode): Steps => [
	(model) => {
		const input = { ...detailInput(model, window), limit: ENDPOINTS_LIMIT }
		return keyed(
			model.endpoints,
			requestKey(context.orgId, "getServiceEndpoints", { data: input }),
			mode,
			(endpoints) => ({ endpoints }),
			(key) => FetchEndpoints({ key, input }),
		)
	},
	(model) => {
		const input = {
			...detailInput(model, window),
			...previousWindow(window),
			bucketSeconds: apiBucketSeconds(window),
		}
		return keyed(
			model.apiOverview,
			requestKey(context.orgId, "getServiceApiOverview", { data: input }),
			mode,
			(apiOverview) => ({ apiOverview }),
			(key) => FetchApiOverview({ key, input }),
		)
	},
	(model) => {
		const input = detailInput(model, window)
		return keyed(
			model.statusBreakdown,
			requestKey(context.orgId, "getServiceEndpointStatusBreakdown", { data: input }),
			mode,
			(statusBreakdown) => ({ statusBreakdown }),
			(key) => FetchStatusBreakdown({ key, input }),
		)
	},
	(model) => {
		const spanNames = seriesSpanNames(model)
		if (spanNames.length === 0) return NONE
		const input = { ...detailInput(model, window), bucketSeconds: apiBucketSeconds(window), spanNames }
		return keyed(
			model.endpointSeries,
			requestKey(context.orgId, "getServiceEndpointsTimeseries", { data: input }),
			mode,
			(endpointSeries) => ({ endpointSeries }),
			(key) => FetchEndpointSeries({ key, input }),
		)
	},
]

/** The table's rows in screen order: the filter, the search and the sort applied. */
export const tableRows = (model: Model): ReadonlyArray<Endpoint> =>
	visibleEndpoints(
		groupsOf(
			Arr.filter(loadedEndpoints(model), (endpoint) =>
				matchesFilter(endpoint, model.endpointFilter, model.endpointQuery),
			),
			model.sorts.endpoints,
		),
		model.expandedEndpointGroups,
	)

/** The drawer's endpoint on the API tab, `null` elsewhere or when no row matches. */
export const peekOf = (model: Model): EndpointPeekUpdate.Peek | null =>
	tabOf(model.search) === "api"
		? EndpointPeekUpdate.resolvePeek(tableRows(model), model.search.endpoint)
		: null

const peekScope = (model: Model, context: PageContext): EndpointPeekUpdate.PeekScope => ({
	context,
	window: model.window,
	serviceName: model.serviceName,
	environments: environmentsOf(model.search),
	bucketSeconds: model.window === null ? 60 : apiBucketSeconds(model.window),
	tabSeriesNames: seriesSpanNames(model),
})

const liftPeek = (model: Model, result: EndpointPeekUpdate.Return): Return => {
	const commands = Command.mapMessages(result.commands ?? [], (message) =>
		Message.GotEndpointPeekMessage({ message }),
	)
	const next = { ...model, endpointPeek: result.model }
	if (result.outMessage === undefined) return { model: next, commands }
	const out = result.outMessage
	if (out._tag === "Closed") {
		return {
			model: next,
			commands,
			outMessage: navigate(next, { ...model.search, endpoint: undefined }, true).outMessage,
		}
	}
	// At either end of the table a step has nowhere to go.
	const target = stepTarget(model, out.step)
	return target === undefined
		? { model: next, commands }
		: {
				model: next,
				commands,
				outMessage: navigate(next, { ...model.search, endpoint: target }, true).outMessage,
			}
}

const stepTarget = (model: Model, step: 1 | -1): string | undefined => {
	const rows = tableRows(model)
	return Option.match(
		Arr.findFirstIndex(rows, (row) => row.spanName === model.search.endpoint),
		{ onNone: () => undefined, onSome: (index) => rows[index + step]?.spanName },
	)
}

/**
 * A URL endpoint the settled table cannot show: inside a collapsed group it opens that group,
 * otherwise (gone from the window, hidden by the filter) it leaves the URL, so it cannot reopen
 * on its own later.
 */
const reconcilePeek = (model: Model): Readonly<{ model: Model; clear: boolean }> => {
	const spanName = model.search.endpoint
	if (spanName === undefined || tabOf(model.search) !== "api" || !AsyncData.isSuccess(model.endpoints.data))
		return { model, clear: false }
	if (Arr.some(tableRows(model), (row) => row.spanName === spanName)) return { model, clear: false }
	const group = Option.getOrUndefined(
		Arr.findFirst(
			groupsOf(loadedEndpoints(model), model.sorts.endpoints),
			(candidate) =>
				isCollapsedKind(candidate.kind) &&
				Arr.some(candidate.endpoints, (row) => row.spanName === spanName),
		),
	)
	return group === undefined || model.expandedEndpointGroups.includes(group.kind)
		? { model, clear: true }
		: {
				model: { ...model, expandedEndpointGroups: [...model.expandedEndpointGroups, group.kind] },
				clear: false,
			}
}

/** The drawer follows the URL and the loaded rows; run after every request pass. */
const syncPeek = (result: Return, context: PageContext, mode: RequestMode): Return => {
	const reconciled = reconcilePeek(result.model)
	const peeked = liftPeek(
		reconciled.model,
		EndpointPeekUpdate.sync(
			reconciled.model.endpointPeek,
			peekScope(reconciled.model, context),
			peekOf(reconciled.model),
			mode,
		),
	)
	const commands = [...(result.commands ?? []), ...(peeked.commands ?? [])]
	return reconciled.clear
		? {
				model: peeked.model,
				commands,
				outMessage: navigate(peeked.model, { ...peeked.model.search, endpoint: undefined }, true)
					.outMessage,
			}
		: { ...result, model: peeked.model, commands }
}

/** The open deploy: the newest check of `?deploy=`'s commit, on the Overview only. */
export const deployPeekOf = (model: Model): DeployCheck | null =>
	tabOf(model.search) !== "overview" || model.search.deploy === undefined
		? null
		: Option.getOrNull(Arr.findFirst(deployChecksOf(model), (check) => isOpenDeploy(model.search, check)))

const deployScope = (model: Model, context: PageContext): DeployPeekUpdate.DeployScope => ({
	context,
	serviceName: model.serviceName,
	window: model.window,
	dataEndMs: dataEndOf(model),
})

const liftDeployPeek = (model: Model, result: DeployPeekUpdate.Return): Return => {
	const commands = Command.mapMessages(result.commands ?? [], (message) =>
		Message.GotDeployPeekMessage({ message }),
	)
	const next = { ...model, deployPeek: result.model }
	return result.outMessage?._tag === "Closed"
		? {
				model: next,
				commands,
				outMessage: navigate(next, { ...model.search, deploy: undefined, deployEnv: undefined }, true)
					.outMessage,
			}
		: { model: next, commands }
}

/**
 * The drawer follows the URL once the deploys loaded; a sha the window no longer holds leaves the
 * URL, so it cannot reopen on its own later.
 */
const syncDeployPeek = (result: Return, context: PageContext, mode: RequestMode): Return => {
	const model = result.model
	const check = deployPeekOf(model)
	const isStale =
		check === null &&
		model.search.deploy !== undefined &&
		tabOf(model.search) === "overview" &&
		AsyncData.isSuccess(model.deploys.data)
	const peeked = liftDeployPeek(
		model,
		DeployPeekUpdate.sync(model.deployPeek, deployScope(model, context), check, mode),
	)
	const commands = [...(result.commands ?? []), ...(peeked.commands ?? [])]
	return isStale
		? {
				model: peeked.model,
				commands,
				outMessage: navigate(
					peeked.model,
					{ ...peeked.model.search, deploy: undefined, deployEnv: undefined },
					true,
				).outMessage,
			}
		: {
				...result,
				model: peeked.model,
				commands,
				...(peeked.outMessage !== undefined && {
					outMessage: result.outMessage ?? peeked.outMessage,
				}),
			}
}

/**
 * Every query the current tab reads, keyed by its inputs. Idempotent under `Load`: a slot
 * already holding (or loading) its key sends nothing, so any Message may re-run it.
 */
export const sync = (model: Model, context: PageContext, mode: RequestMode): Return => {
	if (model.nowMs === null) return { model }
	const window = windowOf(model, context, model.nowMs)
	const requested = runSteps({ ...model, window }, [
		overviewStep(context, window, mode),
		...tabSteps(model, context, window, mode),
	])
	return syncDeployPeek(syncPeek(requested, context, mode), context, mode)
}

type Search = Model["search"]

export const searchHref = (serviceName: string, search: Search) =>
	hrefOf(AppRoute.Service({ serviceName, search }))

const navigate = (
	model: Model,
	search: Search,
	isReplace: boolean,
): Return & { readonly outMessage: NonNullable<Return["outMessage"]> } => ({
	model,
	outMessage: PageOutMessage.RequestedNavigation({ url: searchHref(model.serviceName, search), isReplace }),
})

/** Overview leaves the URL, and the history entry is replaced. */
export const tabSearch = (search: Search, tab: ServiceTab): Search => ({
	...search,
	endpoint: undefined,
	deploy: undefined,
	deployEnv: undefined,
	tab: tab === "overview" ? undefined : tab,
})

export const CHART_IDS = ["latency", "throughput", "apdex", "error-rate"] as const

export const init = (
	route: { readonly serviceName: string; readonly search: Search },
	_context: PageContext,
): Return => ({
	model: {
		serviceName: route.serviceName,
		search: route.search,
		nowMs: null,
		window: null,
		overview: Keyed.idle(),
		refinement: Keyed.idle(),
		operations: Keyed.idle(),
		endpoints: Keyed.idle(),
		expandedEndpointGroups: [],
		apiOverview: Keyed.idle(),
		endpointSeries: Keyed.idle(),
		statusBreakdown: Keyed.idle(),
		endpointFilter: "all",
		endpointQuery: "",
		endpointPeek: EndpointPeek.init("service-endpoint-peek"),
		deployPeek: DeployPeek.init("service-deploy-peek"),
		issues: Keyed.idle(),
		deploys: Keyed.idle(),
		usage: Keyed.idle(),
		uptimeMonitors: Keyed.idle(),
		canCreateUptimeMonitors: false,
		sourceMaps: Keyed.idle(),
		workloads: Keyed.idle(),
		runtimes: Keyed.idle(),
		dependencies: Keyed.idle(),
		profile: Keyed.idle(),
		flamegraph: ProfileFlamegraph.init("service-profile"),
		profileSnippetCopy: CopyButton.init(),
		commits: {},
		markerCard: initMarkerCard("service-marker-card"),
		isDeploysExpanded: false,
		sorts: {
			operations: initialSort("operations"),
			endpoints: initialSort("endpoints"),
			dependencies: initialSort("dependencies"),
		},
		environmentSelect: Select.init("service-environment", { value: ALL_ENVIRONMENTS, selectedIndex: 0 }),
		timePicker: TimeRangePicker.init("service-time-range"),
		charts: Rec.fromEntries(Arr.map(CHART_IDS, (id) => [id, Chart.init()])),
		chartRuntime: { _tag: "Loading" },
		themeColors: null,
		refreshVersion: 0,
		isReloading: false,
	},
	commands: [ResolveClock({ mode: "Load" }), LoadChartRuntime()],
})

/** The search changed (tab, environment, window): re-resolve and re-request. */
export const routeChanged = (
	model: Model,
	route: { readonly serviceName: string; readonly search: Search },
	context: PageContext,
): Return => {
	if (searchHref(model.serviceName, model.search) === searchHref(route.serviceName, route.search))
		return { model }
	const next = { ...model, search: route.search }
	return followProfile(
		model,
		isWindowChange(model.search, route.search) ? resolveClock(next) : sync(next, context, "Load"),
	)
}

/** The window re-resolves against now on a window or zone change. */
const isWindowChange = (a: Search, b: Search) =>
	a.startTime !== b.startTime || a.endTime !== b.endTime || a.timePreset !== b.timePreset

const resolveClock = (model: Model): Return => ({
	model,
	commands: [ResolveClock({ mode: model.refreshVersion === 0 ? "Load" : "Refresh" })],
})

/** A zone change moves the window (today, yesterday): read the clock again. A pin change does not. */
export const contextChanged = (model: Model, context: PageContext): Return =>
	model.nowMs === null || isSameWindow(model.window, windowOf(model, context, model.nowMs))
		? sync(model, context, "Load")
		: resolveClock(model)

const isSameWindow = (a: TimeWindow | null, b: TimeWindow) =>
	a !== null && a.startTime === b.startTime && a.endTime === b.endTime

const withPicker = (model: Model, message: TimeRangePicker.Message): Return => {
	// Picking a preset drops the absolute bounds from the URL.
	return pickerStep(
		model,
		message,
		(picker) => Message.GotTimePickerMessage({ message: picker }),
		(patch) =>
			navigate(
				model,
				{
					...model.search,
					...patch,
				},
				false,
			).outMessage,
		{ toastRejected: true },
	)
}

const withEnvironmentSelect = (model: Model, message: Select.Message): Return => {
	const step = stepEnvironmentSelect(model.environmentSelect, message, {
		toMessage: (inner) => Message.GotEnvironmentSelectMessage({ message: inner }),
		allValue: ALL_ENVIRONMENTS,
		keepAllInUrl: false,
	})
	const lifted = { model: { ...model, environmentSelect: step.select }, commands: step.commands }
	return Option.match(step.picked, {
		onNone: () => lifted,
		onSome: (environment) => ({
			...lifted,
			outMessage: navigate(
				model,
				{ ...model.search, environments: environment === undefined ? undefined : [environment] },
				false,
			).outMessage,
		}),
	})
}

const withChart = (model: Model, chartId: string, message: Chart.Message): Return => {
	const chart = model.charts[chartId] ?? Chart.init()
	const next = Chart.update(chart, message)
	return {
		model: { ...model, charts: { ...model.charts, [chartId]: next.model } },
		commands: Command.mapMessages(next.commands ?? [], (inner) =>
			Message.GotChartMessage({ chartId, message: inner }),
		),
	}
}

/** A drill-down's window: the raw URL window, or its last 30 days when it is longer. */
const traceWindow = (model: Model) => {
	const window = model.window
	return window !== null && windowSeconds(window) > TRACE_DETAIL_LIMIT_SECONDS
		? {
				startTime: new Date(
					parseWarehouseDateTime(window.endTime) - TRACE_DETAIL_LIMIT_SECONDS * 1000,
				).toISOString(),
				endTime: window.endTime,
				timePreset: undefined,
			}
		: {
				startTime: model.search.startTime,
				endTime: model.search.endTime,
				timePreset: model.search.timePreset,
			}
}

/** The trace search a click on an operation or endpoint row opens. */
export const traceSearch = (model: Model, spanName: string) =>
	operationTraceSearch({
		serviceName: model.serviceName,
		spanName,
		environments: environmentsOf(model.search),
		...traceWindow(model),
	})

const settleCommit = (model: Model, sha: string, result: Result.Result<Commit, CommitFailure>): Model => ({
	...model,
	commits: {
		...model.commits,
		[sha]: AsyncData.settle<Commit, CommitFailure>(model.commits[sha] ?? AsyncData.Loading(), result),
	},
})

/** Clears the failed read so `sync` asks for it again. */
const retrying = (model: Model, target: RetryTarget): Model => {
	switch (target) {
		case "Overview":
			return { ...model, overview: Keyed.idle() }
		case "Operations":
			return { ...model, operations: Keyed.idle() }
		case "Dependencies":
			return { ...model, dependencies: Keyed.idle() }
		case "Endpoints":
			return { ...model, endpoints: Keyed.idle() }
		case "ApiOverview":
			return { ...model, apiOverview: Keyed.idle() }
		case "StatusBreakdown":
			return { ...model, statusBreakdown: Keyed.idle() }
		case "Profile":
			return { ...model, profile: Keyed.idle() }
		case "Issues":
			return { ...model, issues: Keyed.idle() }
		case "Deploys":
			return { ...model, deploys: Keyed.idle() }
	}
}

/**
 * A profile read for another window, environment or release opens on its whole flame graph: the
 * zoom, the selection and the search were the last profile's. A refresh of the same read keeps them.
 */
const followProfile = (before: Model, step: Return): Return => {
	const was = before.profile.key
	const now = step.model.profile.key
	return was === null || now === null || Keyed.baseKey(was) === Keyed.baseKey(now)
		? step
		: { ...step, model: { ...step.model, flamegraph: ProfileFlamegraph.reset(step.model.flamegraph) } }
}

export const update = (model: Model, message: Message, context: PageContext): Return =>
	followProfile(model, updateMessage(model, message, context))

const updateMessage = (model: Model, message: Message, context: PageContext): Return =>
	Message.match<Return>(message, {
		CompletedResolveClock: ({ nowMs, mode }) => sync({ ...model, nowMs }, context, mode),
		CompletedFetchOverview: ({ key, result }) =>
			sync({ ...model, overview: Keyed.accept(model.overview, key, result) }, context, "Load"),
		CompletedFetchRefinement: ({ key, result }) => ({
			model: { ...model, refinement: Keyed.accept(model.refinement, key, result) },
		}),
		CompletedFetchOperations: ({ key, result }) => ({
			model: { ...model, operations: Keyed.accept(model.operations, key, result) },
		}),
		ClickedDependency: ({ whereClause }) => {
			const window = traceWindow(model)
			return {
				model,
				outMessage: PageOutMessage.RequestedNavigation({
					url: hrefOf(
						AppRoute.Traces({
							search: { services: [model.serviceName], whereClause, ...window },
						}),
					),
					isReplace: false,
				}),
			}
		},
		// The sparkline read keys on the loaded endpoints, and the drawer on the rows: sync both.
		CompletedFetchEndpoints: ({ key, result }) =>
			sync({ ...model, endpoints: Keyed.accept(model.endpoints, key, result) }, context, "Load"),
		CompletedFetchApiOverview: ({ key, result }) => ({
			model: { ...model, apiOverview: Keyed.accept(model.apiOverview, key, result) },
		}),
		CompletedFetchEndpointSeries: ({ key, result }) => ({
			model: { ...model, endpointSeries: Keyed.accept(model.endpointSeries, key, result) },
		}),
		CompletedFetchStatusBreakdown: ({ key, result }) => ({
			model: { ...model, statusBreakdown: Keyed.accept(model.statusBreakdown, key, result) },
		}),
		ClickedEndpoint: ({ spanName }) =>
			navigate(
				model,
				{ ...model.search, endpoint: model.search.endpoint === spanName ? undefined : spanName },
				false,
			),
		ClickedEndpointFilter: ({ filter }) =>
			syncPeek({ model: { ...model, endpointFilter: filter } }, context, "Load"),
		ChangedEndpointQuery: ({ value }) =>
			syncPeek({ model: { ...model, endpointQuery: value } }, context, "Load"),
		ClickedClearEndpointFilters: () =>
			syncPeek({ model: { ...model, endpointFilter: "all", endpointQuery: "" } }, context, "Load"),
		ClickedDeploy: ({ sha, environment }) => {
			const isOpen =
				model.search.deploy === sha && (model.search.deployEnv ?? environment) === environment
			return navigate(
				model,
				{
					...model.search,
					deploy: isOpen ? undefined : sha,
					deployEnv: isOpen || environment === "" ? undefined : environment,
				},
				false,
			)
		},
		GotDeployPeekMessage: ({ message: inner }) =>
			liftDeployPeek(
				model,
				DeployPeekUpdate.update(
					model.deployPeek,
					inner,
					deployScope(model, context),
					deployPeekOf(model),
				),
			),
		GotEndpointPeekMessage: ({ message: inner }) => {
			const lifted = liftPeek(
				model,
				EndpointPeekUpdate.update(
					model.endpointPeek,
					inner,
					peekScope(model, context),
					peekOf(model),
				),
			)
			// The drawer's charts may read the tab's sparkline series; a retry re-reads it when it failed.
			if (inner._tag !== "ClickedRetryDetail" || !AsyncData.isFailure(model.endpointSeries.data))
				return lifted
			const retried = sync({ ...lifted.model, endpointSeries: Keyed.idle() }, context, "Load")
			return { ...retried, commands: [...(lifted.commands ?? []), ...(retried.commands ?? [])] }
		},
		ClickedToggleEndpointGroup: ({ kind }) =>
			syncPeek(
				{
					model: {
						...model,
						expandedEndpointGroups: model.expandedEndpointGroups.includes(kind)
							? Arr.filter(model.expandedEndpointGroups, (open) => open !== kind)
							: [...model.expandedEndpointGroups, kind],
					},
				},
				context,
				"Load",
			),
		CompletedFetchIssues: ({ key, result }) => ({
			model: { ...model, issues: Keyed.accept(model.issues, key, result) },
		}),
		CompletedFetchDeploys: ({ key, result }) =>
			sync({ ...model, deploys: Keyed.accept(model.deploys, key, result) }, context, "Load"),
		CompletedFetchUsage: ({ key, result }) => ({
			model: { ...model, usage: Keyed.accept(model.usage, key, result) },
		}),
		CompletedFetchUptimeMonitors: ({ key, result, grants }) => ({
			model: {
				...model,
				uptimeMonitors: Keyed.accept(model.uptimeMonitors, key, result),
				canCreateUptimeMonitors: Policy.can(grants, "uptime_monitors:manage"),
			},
		}),
		CompletedFetchSourceMaps: ({ key, result }) =>
			sync({ ...model, sourceMaps: Keyed.accept(model.sourceMaps, key, result) }, context, "Load"),
		CompletedFetchRuntimes: ({ key, result }) => ({
			model: { ...model, runtimes: Keyed.accept(model.runtimes, key, result) },
		}),
		CompletedFetchWorkloads: ({ key, result }) => ({
			model: { ...model, workloads: Keyed.accept(model.workloads, key, result) },
		}),
		CompletedFetchDependencies: ({ key, result }) => ({
			model: { ...model, dependencies: Keyed.accept(model.dependencies, key, result) },
		}),
		CompletedFetchProfile: ({ key, result }) => ({
			model: { ...model, profile: Keyed.accept(model.profile, key, result) },
		}),
		GotFlamegraphMessage: ({ message: inner }) => ({
			model: { ...model, flamegraph: ProfileFlamegraph.update(model.flamegraph, inner).model },
		}),
		GotProfileSnippetCopyMessage: ({ message: inner }) => {
			const next = CopyButton.update(model.profileSnippetCopy, inner)
			return {
				model: { ...model, profileSnippetCopy: next.model },
				commands: Command.mapMessages(next.commands ?? [], (copy) =>
					Message.GotProfileSnippetCopyMessage({ message: copy }),
				),
			}
		},
		CompletedFetchCommit: ({ sha, result }) => ({ model: settleCommit(model, sha, result) }),
		CompletedMountLinkedCursor: () => ({ model }),
		// A push, so Back returns to the window the drag started in.
		SelectedChartRange: (range) => navigate(model, { ...model.search, ...zoomSearchPatch(range) }, false),
		...chartEnvHandlers(model),
		ClickedReload: () => {
			const reloaded = { ...model, refreshVersion: model.refreshVersion + 1, isReloading: true }
			return {
				model: reloaded,
				commands: [
					ResolveClock({ mode: "Refresh" }),
					CompleteReloadSpin({ version: reloaded.refreshVersion }),
				],
			}
		},
		CompletedReloadSpin: ({ version }) =>
			version === model.refreshVersion ? { model: { ...model, isReloading: false } } : { model },
		// Retrying the failed overview forgets the slot, so the next sync requests it again.
		ClickedRetry: ({ target }) => sync(retrying(model, target), context, "Load"),
		ClickedResetTimeRange: () =>
			navigate(
				model,
				{ ...model.search, startTime: undefined, endTime: undefined, timePreset: undefined },
				false,
			),
		ClickedTab: ({ tab }) => navigate(model, tabSearch(model.search, tab), true),
		ClickedToggleDeploys: () =>
			sync({ ...model, isDeploysExpanded: !model.isDeploysExpanded }, context, "Load"),
		ClickedSort: ({ table, key }) =>
			syncPeek(
				{
					model: {
						...model,
						sorts: { ...model.sorts, [table]: nextSort(table, model.sorts[table], key) },
					},
				},
				context,
				"Load",
			),
		ClickedOperation: ({ spanName }) => ({
			model,
			outMessage: PageOutMessage.RequestedNavigation({
				url: hrefOf(AppRoute.Traces({ search: traceSearch(model, spanName) })),
				isReplace: false,
			}),
		}),
		GotEnvironmentSelectMessage: ({ message: inner }) => withEnvironmentSelect(model, inner),
		GotTimePickerMessage: ({ message: inner }) => withPicker(model, inner),
		GotChartMessage: ({ chartId, message: inner }) => withChart(model, chartId, inner),
		GotMarkerCardMessage: ({ message: inner }) => {
			const next = HoverCard.update(model.markerCard, inner)
			return {
				model: { ...model, markerCard: next.model },
				commands: Command.mapMessages(next.commands ?? [], (card) =>
					Message.GotMarkerCardMessage({ message: card }),
				),
			}
		},
	})
