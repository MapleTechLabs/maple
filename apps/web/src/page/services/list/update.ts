import { pickerStep } from "../../kit/page-time"
import { applySteps, keyed, type Step as KitStep } from "../../kit/keyed-step"
import { chartEnvHandlers } from "@maple/views/charts/chart-env"
import { reloadSpin } from "@maple/views/data/timing"
import type { RequestMode } from "@maple/views/data/keyed"
import { Array as Arr, Option, Order } from "effect"
import { AsyncData, Command } from "foldkit"
import { LoadChartRuntime } from "@maple/views/charts/chart-runtime"
import * as Chart from "@maple/views/charts/chart"
import * as Sparkline from "@maple/views/charts/sparkline"
import { emptyOnFailure } from "../../../data/enrichment"
import * as Keyed from "@maple/views/data/keyed"
import { requestKey } from "@maple/views/data/request-key"
import { commitDetailsKey } from "../../kit/commit-card"
import { resolveWindow, type TimeWindow } from "../../../data/time-range"
import { AppRoute, hrefOf } from "../../../route"
import * as FilterSections from "@maple/views/ui/filters/filter-sections"
import { type PageContext, PageOutMessage, type PageReturn, pickCommands } from "../../contract"
import { SignalPresenceData } from "@maple/views/data/signal-presence"
import * as TimeRangePicker from "../../kit/time-range-picker"
import {
	type BaselineInput,
	FetchAnomalies,
	FetchBaseline,
	FetchCommitSummaries,
	FetchFacets,
	FetchOverview,
	FetchSparklines,
	LoadSignalPresence,
	type OverviewInput,
	ResolveWindow,
} from "./command"
import {
	commitsKey,
	displayedServices,
	healthSummary,
	isServiceHealth,
	orderedServices,
	resolveGroupBy,
	type Search,
} from "./derive"
import { listKeyAction, scrollFocusedRowCommand } from "../../kit/list-keys"
import { type Facet, Message } from "./message"
import { editFacet, excludedValue, onlyValue, toggledValue } from "@maple/views/ui/filters/facet-lists"
import type { Model, ServiceRow } from "./model"
import { contextWindowStep } from "../../kit/route-window"
import { anomaliesKey, failedIncidents, IncidentsData, receivedIncidents } from "../../kit/service-health"
import {
	clickedCopySha,
	commitCardMessage,
	completedCommitDetail,
	copiedSha,
	elapsedCommitArm,
	initOverlays,
	rowTooltipMessage,
} from "./update-overlays"

type Return = PageReturn<Model, Message>

/** The list's default window ("12h" lists, `DashboardPage`'s `defaultPreset`). */
export const DEFAULT_PRESET = "12h"
export const CompleteReloadSpin = reloadSpin("CompleteServicesReloadSpin", Message.CompletedReloadSpin)

const resolveCommand = (model: Model, context: PageContext, mode: RequestMode) =>
	ResolveWindow({
		mode,
		startTime: model.search.startTime,
		endTime: model.search.endTime,
		preset: model.search.timePreset ?? DEFAULT_PRESET,
		timeZone: context.timeZone,
	})

/** The pin overrides the URL's namespace filters. */
const withPin = <
	A extends {
		readonly namespaces?: ReadonlyArray<string> | undefined
		readonly excludedNamespaces?: ReadonlyArray<string> | undefined
	},
>(
	input: A,
	pinnedNamespace: string | null,
): A =>
	pinnedNamespace === null
		? input
		: { ...input, namespaces: [pinnedNamespace], excludedNamespaces: undefined }

export const overviewInput = (
	search: Search,
	window: TimeWindow,
	pinnedNamespace: string | null,
): OverviewInput =>
	withPin(
		{
			startTime: window.startTime,
			endTime: window.endTime,
			environments: search.environments,
			namespaces: search.namespaces,
			commitShas: search.commitShas,
			excludedEnvironments: search.excludedEnvironments,
			excludedNamespaces: search.excludedNamespaces,
			excludedCommitShas: search.excludedCommitShas,
		},
		pinnedNamespace,
	)

type Step = KitStep<Model, Message>

const facetsStep = (model: Model, context: PageContext, window: TimeWindow, mode: RequestMode): Step =>
	keyed(
		model.facets,
		requestKey(context.orgId, "getServicesFacets", { data: window }),
		mode,
		(facets) => ({ facets }),
		(key) => FetchFacets({ key, window, refresh: mode === "Refresh" }),
	)

/** Every query the page reads, keyed by its inputs, for the resolved window. */
const requestAll = (model: Model, context: PageContext, window: TimeWindow, mode: RequestMode): Return => {
	const org = context.orgId
	const input = overviewInput(model.search, window, context.pinnedNamespace)
	const baselineInput = withPin<BaselineInput>(
		{ rangeStartTime: window.startTime, environments: model.search.environments },
		context.pinnedNamespace,
	)
	return applySteps<Model, Message>({ ...model, window }, [
		keyed(
			model.overview,
			requestKey(org, "getServiceOverview", { data: input }),
			mode,
			(overview) => ({ overview }),
			(key) => FetchOverview({ key, input, refresh: mode === "Refresh" }),
		),
		keyed(
			model.sparklines,
			requestKey(org, "getCustomChartServiceSparklines", { data: input }),
			mode,
			(sparklines) => ({ sparklines }),
			(key) => FetchSparklines({ key, input, refresh: mode === "Refresh" }),
		),
		facetsStep(model, context, window, mode),
		// Reload refreshes the overview, sparklines and facets only.
		keyed(
			model.baseline,
			requestKey(org, "getServiceHealthBaseline", { data: baselineInput }),
			"Load",
			(baseline) => ({ baseline }),
			(key) => FetchBaseline({ key, input: baselineInput }),
		),
		keyed(
			model.anomalies,
			anomaliesKey(org),
			"Load",
			(anomalies) => ({ anomalies }),
			(key) => FetchAnomalies({ key, refresh: false }),
		),
	])
}

/** Requests that follow the loaded data: the commits of the deploys on screen and of the release facet. */
const followData =
	(context: PageContext) =>
	(result: Return): Return => {
		const { model } = result
		const overview = AsyncData.getData(model.overview.data)
		// Waits out an overview or facets load so one lookup covers the settled rows and facet; a failed
		// facets read goes ahead without them.
		if (
			Option.isNone(overview) ||
			!model.hasPaintedTable ||
			AsyncData.isPending(model.overview.data) ||
			AsyncData.isPending(model.facets.data)
		)
			return result
		const summary = summaryOf(model)
		const services = displayedServices(overview.value, summary, model.search)
		const facetShas = Option.match(AsyncData.getData(model.facets.data), {
			onNone: () => [],
			onSome: (facets) => Arr.map(facets.commitShas, (option) => option.name),
		})
		const chosenShas = Arr.sort(
			[...(model.search.commitShas ?? []), ...(model.search.excludedCommitShas ?? [])],
			Order.String,
		)
		const shas = commitsKey(services, [...chosenShas, ...facetShas])
		const commits =
			shas === ""
				? Option.none()
				: Option.map(
						Keyed.request(model.commitSummaries, commitDetailsKey(context.orgId, shas), "Load"),
						(commitSummaries) => ({
							patch: { commitSummaries },
							command: FetchCommitSummaries({
								key: commitDetailsKey(context.orgId, shas),
								shas,
							}),
						}),
					)
		return {
			model: {
				...model,
				...Option.match(commits, { onNone: () => ({}), onSome: ({ patch }) => patch }),
			},
			commands: [
				...(result.commands ?? []),
				...Option.match(commits, { onNone: () => [], onSome: ({ command }) => [command] }),
			],
			...(result.outMessage !== undefined && { outMessage: result.outMessage }),
		}
	}

/** The health summary, once the overview, incidents and anomalies have all settled (a failed enrichment reads as none). */
export const summaryOf = (model: Model) => {
	const overview = AsyncData.getData(model.overview.data)
	const incidents = AsyncData.getData(emptyOnFailure(model.incidents))
	const anomalies = AsyncData.getData(emptyOnFailure(model.anomalies.data))
	return Option.isSome(overview) && Option.isSome(incidents) && Option.isSome(anomalies)
		? healthSummary(overview.value, incidents.value, anomalies.value, model.nowMs)
		: undefined
}

/** A sparkline's hover: its point while the pointer is on it, cleared when it leaves that sparkline. */
const hoverSparkline = (model: Model, slotId: string, message: Chart.Message): Model =>
	message._tag !== "ChangedChartFocus"
		? model
		: Option.match(Sparkline.hoveredIndex(Chart.update(Chart.init(), message).model), {
				onSome: (index) => ({ ...model, hoveredSparkline: { slotId, index } }),
				onNone: () =>
					model.hoveredSparkline?.slotId === slotId ? { ...model, hoveredSparkline: null } : model,
			})

/** `rowRevision` after a slot settled: a new result is a new prop for every row. */
const bumped = <A, E>(model: Model, before: Keyed.Keyed<A, E>, after: Keyed.Keyed<A, E>): number =>
	before === after ? model.rowRevision : model.rowRevision + 1

/** A row click: the service in its environment, the window carried. */
const serviceHref = (model: Model, serviceName: string, environment: string): string =>
	hrefOf(
		AppRoute.Service({
			serviceName,
			search: {
				startTime: model.search.startTime,
				endTime: model.search.endTime,
				timePreset: model.search.timePreset,
				environments: [environment],
			},
		}),
	)

const openedService = (model: Model, serviceName: string, environment: string): Return => ({
	model,
	outMessage: PageOutMessage.RequestedNavigation({
		url: serviceHref(model, serviceName, environment),
		isReplace: false,
	}),
})

/** The rows the table draws, in its order: what the list keys step over. */
export const focusableServices = (model: Model, context: PageContext): ReadonlyArray<ServiceRow> => {
	const overview = AsyncData.getData(model.overview.data)
	if (Option.isNone(overview)) return []
	const services = displayedServices(overview.value, summaryOf(model), model.search)
	return orderedServices(
		services,
		resolveGroupBy(model.search.groupBy, services, context.pinnedNamespace !== null),
	)
}

export const ScrollFocusedRow = scrollFocusedRowCommand(
	"ScrollServicesFocusedRow",
	Message.CompletedScrollFocusedRow,
)

/** Enter opens the focused row exactly as a click on it does. */
const pressedListKey = (model: Model, key: string, context: PageContext): Return => {
	const rows = focusableServices(model, context)
	const action = listKeyAction(key, model.focusedIndex, rows.length)
	if (action._tag === "Focus")
		return {
			model: { ...model, focusedIndex: action.index },
			commands: action.index === null ? [] : [ScrollFocusedRow()],
		}
	const row = action._tag === "Open" ? rows[action.index] : undefined
	return row === undefined ? { model } : openedService(model, row.serviceName, row.environment)
}

const navigate = (model: Model, search: Search): Return => ({
	model,
	outMessage: PageOutMessage.RequestedNavigation({
		url: hrefOf(AppRoute.Services({ search })),
		isReplace: false,
	}),
})

const EXCLUDED_OF = {
	environments: "excludedEnvironments",
	namespaces: "excludedNamespaces",
	commitShas: "excludedCommitShas",
} as const satisfies Record<Facet, string>

/** A facet's include param and its excluded twin. */
const paramsOf = (facet: Facet) => ({ include: facet, exclude: EXCLUDED_OF[facet] })

const windowOnly = (search: Search): Search => ({
	startTime: search.startTime,
	endTime: search.endTime,
	timePreset: search.timePreset,
})

const loadChartRuntime = () => LoadChartRuntime()

export const init = (route: { readonly search: Search }, context: PageContext): Return => {
	const model: Model = {
		search: route.search,
		window: null,
		windowZone: null,
		nowMs: 0,
		refreshVersion: 0,
		isReloading: false,
		focusedIndex: null,
		hoveredSparkline: null,
		overview: Keyed.idle(),
		sparklines: Keyed.idle(),
		rowRevision: 0,
		facets: Keyed.idle(),
		baseline: Keyed.idle(),
		anomalies: Keyed.idle(),
		incidents: IncidentsData.Loading(),
		hasPaintedTable: false,
		commitSummaries: Keyed.idle(),
		presence: SignalPresenceData.Loading(),
		...initOverlays(),
		filterSections: FilterSections.init(),
		timePicker: TimeRangePicker.init("services-time-range"),
		chartRuntime: { _tag: "Loading" },
		themeColors: null,
	}
	return {
		model,
		commands: [
			LoadSignalPresence({ orgId: context.orgId }),
			resolveCommand(model, context, "Load"),
			Command.mapMessage(FilterSections.ReadRemembered(), (message) =>
				Message.GotFilterSectionsMessage({ message }),
			),
			loadChartRuntime(),
		],
	}
}

/** Back after leaving: the last rows stay on screen while the window re-resolves like entry (snapped). */
export const revive = (model: Model, route: { readonly search: Search }, context: PageContext): Return => {
	// The open-anomalies key never changes, so the window re-resolve alone would keep the parked counts.
	const anomalies = Keyed.request(
		Keyed.forgetFailure(model.anomalies),
		anomaliesKey(context.orgId),
		"Refresh",
	)
	const next = {
		...model,
		...initOverlays(),
		search: route.search,
		refreshVersion: 0,
		isReloading: false,
		focusedIndex: null,
		rowRevision: model.rowRevision + 1,
		overview: Keyed.forgetFailure(model.overview),
		sparklines: Keyed.forgetFailure(model.sparklines),
		facets: Keyed.forgetFailure(model.facets),
		baseline: Keyed.forgetFailure(model.baseline),
		anomalies: Option.getOrElse(anomalies, () => model.anomalies),
		commitSummaries: Keyed.forgetFailure(model.commitSummaries),
		// A runtime that failed before parking is asked for again, as entry does.
		chartRuntime:
			model.chartRuntime._tag === "Failed" ? { _tag: "Loading" as const } : model.chartRuntime,
	}
	return {
		model: next,
		commands: [
			LoadSignalPresence({ orgId: context.orgId }),
			resolveCommand(next, context, "Load"),
			...(Option.isSome(anomalies)
				? [FetchAnomalies({ key: anomaliesKey(context.orgId), refresh: false })]
				: []),
			...(model.chartRuntime._tag === "Failed" ? [loadChartRuntime()] : []),
		],
	}
}

/** Warmed on link intent: the facets, overview and sparklines for the snapped window, which the page reuses. */
export const preload = (route: { readonly search: Search }, context: PageContext, nowMs: number) => {
	const { model } = init(route, context)
	const window = resolveWindow(
		{
			startTime: model.search.startTime,
			endTime: model.search.endTime,
			preset: model.search.timePreset ?? DEFAULT_PRESET,
			snap: true,
			timeZone: context.timeZone,
		},
		nowMs,
	)
	return pickCommands(requestAll(model, context, window, "Load"), [
		FetchOverview.name,
		FetchSparklines.name,
		FetchFacets.name,
	])
}

/** The search changed (a filter, the window, grouping): re-request, re-resolving a new window. */
export const routeChanged = (
	model: Model,
	route: { readonly search: Search },
	context: PageContext,
): Return => {
	if (searchHref(model.search) === searchHref(route.search)) return { model }
	// A new search is a new row set: the focus starts over.
	const next = { ...model, search: route.search, rowRevision: model.rowRevision + 1, focusedIndex: null }
	// Re-resolves only on a window change; filters and grouping keep the window.
	if (!isWindowChange(model.search, route.search) && model.window !== null)
		return followData(context)(requestAll(next, context, model.window, "Load"))
	// After a Reload the mount keeps resolving unsnapped (`refreshVersion > 0`).
	return {
		model: next,
		commands: [resolveCommand(next, context, model.refreshVersion === 0 ? "Load" : "Refresh")],
	}
}

const isWindowChange = (a: Search, b: Search) =>
	a.startTime !== b.startTime || a.endTime !== b.endTime || a.timePreset !== b.timePreset

const searchHref = (search: Search) => hrefOf(AppRoute.Services({ search }))

/** A pin re-requests the same window; a new zone re-resolves it, as "today" moves. */
export const contextChanged = (model: Model, context: PageContext): Return =>
	contextWindowStep(model, context.timeZone, {
		idle: () => ({ model }),
		resolve: (mode) => ({ model, commands: [resolveCommand(model, context, mode)] }),
		requestAll: (window) => followData(context)(requestAll(model, context, window, "Load")),
	})

export const update = (model: Model, message: Message, context: PageContext): Return =>
	Message.match<Return>(message, {
		CompletedResolveWindow: ({ window, nowMs, mode }) =>
			followData(context)(
				requestAll({ ...model, nowMs, windowZone: context.timeZone }, context, window, mode),
			),
		CompletedFetchOverview: ({ key, result }) => {
			const overview = Keyed.accept(model.overview, key, result)
			return followData(context)({
				model: { ...model, overview, rowRevision: bumped(model, model.overview, overview) },
			})
		},
		CompletedFetchSparklines: ({ key, result }) => {
			const sparklines = Keyed.accept(model.sparklines, key, result)
			return {
				model: { ...model, sparklines, rowRevision: bumped(model, model.sparklines, sparklines) },
			}
		},
		CompletedFetchFacets: ({ key, result }) =>
			followData(context)({
				model: { ...model, facets: Keyed.accept(model.facets, key, result) },
			}),
		CompletedFetchBaseline: ({ key, result }) => {
			const baseline = Keyed.accept(model.baseline, key, result)
			return { model: { ...model, baseline, rowRevision: bumped(model, model.baseline, baseline) } }
		},
		CompletedFetchAnomalies: ({ key, result }) =>
			followData(context)({
				model: { ...model, anomalies: Keyed.accept(model.anomalies, key, result) },
			}),
		CompletedFetchCommitSummaries: ({ key, result }) => ({
			model: { ...model, commitSummaries: Keyed.accept(model.commitSummaries, key, result) },
		}),
		PaintedTable: () =>
			model.hasPaintedTable
				? { model }
				: followData(context)({ model: { ...model, hasPaintedTable: true } }),
		CompletedLoadSignalPresence: ({ result }) => ({
			model: { ...model, presence: AsyncData.settle(model.presence, result) },
		}),
		UpdatedIncidents: ({ orgId, incidents }) => {
			const next = receivedIncidents(orgId, context.orgId, incidents)
			return next === undefined
				? { model }
				: followData(context)({ model: { ...model, incidents: next } })
		},
		FailedLoadIncidents: ({ orgId }) => {
			const next = failedIncidents(model.incidents, orgId, context.orgId)
			return next === undefined
				? { model }
				: followData(context)({ model: { ...model, incidents: next } })
		},
		...chartEnvHandlers(model),
		ClickedReload: () => {
			const reloaded = { ...model, refreshVersion: model.refreshVersion + 1, isReloading: true }
			return {
				model: reloaded,
				commands: [
					resolveCommand(reloaded, context, "Refresh"),
					CompleteReloadSpin({ version: reloaded.refreshVersion }),
				],
			}
		},
		CompletedReloadSpin: ({ version }) =>
			version === model.refreshVersion ? { model: { ...model, isReloading: false } } : { model },
		ClickedRetryFacets: () =>
			model.window === null
				? { model }
				: applySteps<Model, Message>(model, [facetsStep(model, context, model.window, "Refresh")]),
		ToggledFacetOption: ({ facet, name }) =>
			navigate(
				model,
				editFacet(model.search, paramsOf(facet), (lists) => toggledValue(lists, name)),
			),
		ClickedOnlyFacetOption: ({ facet, name }) =>
			navigate(
				model,
				editFacet(model.search, paramsOf(facet), () => onlyValue(name)),
			),
		ClickedExcludeFacetOption: ({ facet, name }) =>
			navigate(
				model,
				editFacet(model.search, paramsOf(facet), (lists) => excludedValue(lists, name)),
			),
		// Single-select on a multi-select control: the newly ticked value wins, re-unticking clears.
		ToggledHealthOption: ({ name }) =>
			navigate(model, {
				...model.search,
				health: name !== model.search.health && isServiceHealth(name) ? name : undefined,
			}),
		ClickedClearAllFilters: () => navigate(model, windowOnly(model.search)),
		ClickedClearServiceFilters: () =>
			navigate(model, { ...windowOnly(model.search), groupBy: model.search.groupBy }),
		ClickedGroupBy: ({ groupBy }) =>
			groupBy === model.search.groupBy ? { model } : navigate(model, { ...model.search, groupBy }),
		ClickedServiceRow: ({ serviceName, environment }) => openedService(model, serviceName, environment),
		PressedListKey: ({ key }) => pressedListKey(model, key, context),
		CompletedScrollFocusedRow: () => ({ model }),
		ClickedServiceLink: ({ url }) => ({
			model,
			outMessage: PageOutMessage.RequestedNavigation({ url, isReplace: false }),
		}),
		GotFilterSectionsMessage: ({ message }) => {
			const next = FilterSections.update(model.filterSections, message)
			return {
				model: { ...model, filterSections: next.model },
				commands: Command.mapMessages(next.commands, (inner) =>
					Message.GotFilterSectionsMessage({ message: inner }),
				),
			}
		},
		GotSparklineMessage: ({ slotId, message }) => ({ model: hoverSparkline(model, slotId, message) }),
		GotRowTooltipMessage: ({ tooltip, message }) => rowTooltipMessage(model, tooltip, message),
		GotCommitCardMessage: ({ message }) => commitCardMessage(model, message),
		ElapsedCommitArm: ({ sha, generation }) => elapsedCommitArm(model, context.orgId, sha, generation),
		CompletedFetchCommitDetail: ({ sha, result }) => completedCommitDetail(model, sha, result),
		ClickedCopyCommitSha: ({ sha, serviceName, environment }) =>
			clickedCopySha(model, sha, serviceHref(model, serviceName, environment)),
		CompletedCopyCommitSha: ({ rowUrl, isCopied }) => copiedSha(model, rowUrl, isCopied),
		ClickedResetTimeRange: () =>
			navigate(model, {
				...model.search,
				startTime: undefined,
				endTime: undefined,
				timePreset: DEFAULT_PRESET,
			}),
		ClickedClearNamespacePin: () => ({
			model,
			outMessage: PageOutMessage.RequestedNamespacePin({ maybeNamespace: Option.none() }),
		}),
		RemovedFilterChip: ({ param }) => navigate(model, { ...model.search, [param]: undefined }),
		GotTimePickerMessage: ({ message: inner }) => {
			// Picking a preset drops the absolute bounds from the URL.
			return pickerStep(
				model,
				inner,
				(picker) => Message.GotTimePickerMessage({ message: picker }),
				(patch) =>
					PageOutMessage.RequestedNavigation({
						url: hrefOf(
							AppRoute.Services({
								search: {
									...model.search,
									...patch,
								},
							}),
						),
						isReplace: false,
					}),
				{ toastRejected: true },
			)
		},
	})
