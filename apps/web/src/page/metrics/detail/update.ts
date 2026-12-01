import { pickerStep } from "../../kit/page-time"
import { keyedSlot } from "../../kit/keyed-step"
import { chartEnvHandlers } from "@maple/views/charts/chart-env"
import type { ReadMode, RequestMode } from "@maple/views/data/keyed"
import { Option, Array as Arr, Record as Rec, Schema } from "effect"
import { AsyncData, Command, type Update } from "foldkit"
import * as AddToDashboard from "./add-to-dashboard"
import { behindToastContent } from "../../dashboards/kit/store"
import {
	appliedSuggestion,
	caretMessage,
	completedAttributeValues,
	dismissedSuggestions,
	isWhereOpen,
	movedSuggestion,
	pressedTab,
} from "./update-where"
import { initWhereEditor } from "./where-editor"
import * as Chart from "@maple/views/charts/chart"
import { LoadChartRuntime } from "@maple/views/charts/chart-runtime"
import * as Keyed from "@maple/views/data/keyed"
import { requestKey } from "@maple/views/data/request-key"
import type { TimeWindow } from "../../../data/time-range"
import type { Resources } from "../../../platform/resources"
import { AppRoute, hrefOf } from "../../../route"
import { type MetricSearch, MetricSearchAggregation } from "../../../route/search"
import * as Combobox from "@maple/views/ui/combobox"
import * as CopyButton from "@maple/views/ui/copy-button"
import * as Select from "@maple/views/ui/select"
import { type PageContext, PageOutMessage, type PageReturn } from "../../contract"
import { contextWindowStep, routeWindowStep, snapModeOf } from "../../kit/route-window"
import * as SavedViews from "../../kit/saved-views"
import { metricViewsExplorer } from "../../../native/pages/metrics/saved-views"
import * as TimeRangePicker from "../../kit/time-range-picker"
import type { PresetValue } from "../../kit/time-controls"
import {
	BuildAlertLink,
	CompleteReloadSpin,
	DebounceWhere,
	FetchAttributeKeys,
	FetchAutocomplete,
	FetchBreakdown,
	FetchCatalog,
	FetchCellExemplars,
	FetchDistribution,
	FetchExemplars,
	FetchTimeseries,
	ReadLocation,
	ResolveWindow,
} from "./command"
import {
	appendWhereFilter,
	breakdownGroupBy,
	buildBreakdownDraft,
	buildMetricExplorerDraft,
	type CatalogSummary,
	chartQuery,
	SERVICE_KEY,
	summarizeCatalogRows,
} from "./derive"
import { isHistogramType, pickedCell } from "./exemplars"
import { Message } from "./message"
import { AutocompleteLookup, type Model } from "./model"

type Return = PageReturn<Model, Message>
export type Search = typeof MetricSearch.Type
type Route = { readonly metricName: string; readonly search: Search }

export const DEFAULT_PRESET: PresetValue = "24h"
/** The "no breakdown" item, shown as its label. */
export const GROUP_BY_NONE_LABEL = "Everything (no breakdown)"

const resolveCommand = (model: Model, context: PageContext, mode: RequestMode) =>
	ResolveWindow({
		mode,
		startTime: model.search.startTime,
		endTime: model.search.endTime,
		preset: model.search.timePreset ?? DEFAULT_PRESET,
		timeZone: context.timeZone,
	})

/** The catalog summary once the catalog has rows for this metric (and the URL's type). */
export const summaryOf = (model: Model): CatalogSummary | null =>
	Option.match(AsyncData.getData(model.catalog.data), {
		onNone: () => null,
		onSome: (rows) => summarizeCatalogRows(rows, model.metricName, model.search.type),
	})

export const draftOf = (model: Model, summary: CatalogSummary) =>
	buildMetricExplorerDraft(summary, model.search)

/** The breakdown key: the URL's `bd`, else `service.name`. */
export const breakdownKeyOf = (search: Search): string => search.bd ?? SERVICE_KEY

const LOOKUP_OPERATION = new Map<AutocompleteLookup, string>([
	["tracesFacets", "getTracesFacets"],
	["logsFacets", "getLogsFacets"],
	["spanAttributeKeys", "getSpanAttributeKeys"],
	["resourceAttributeKeys", "getResourceAttributeKeys"],
	["metricAttributeKeys", "getMetricAttributeKeys"],
	["productEventNames", "productEventNames"],
	["productEventAttributeKeys", "getProductEventAttributeKeys"],
])

/** A metric's where editor never offers user or account properties: those reads stay off this page. */
const METRIC_LOOKUPS = Arr.filter(
	AutocompleteLookup.literals,
	(lookup) => lookup !== "productUserPropertyKeys" && lookup !== "productGroupPropertyKeys",
)

/** The autocomplete lookups for the window, fired with the page. */
const requestAutocomplete = (model: Model, context: PageContext, window: TimeWindow, mode: RequestMode) => {
	const steps = Arr.map(METRIC_LOOKUPS, (lookup) => {
		const operation = LOOKUP_OPERATION.get(lookup) ?? lookup
		const input = lookup === "productEventNames" ? { ...window, limit: 200 } : window
		return {
			lookup,
			...keyedSlot(
				Keyed.at(model.autocomplete, lookup),
				requestKey(context.orgId, operation, { data: input }),
				mode,
				(key) => FetchAutocomplete({ key, lookup, window }),
			),
		}
	})
	return {
		autocomplete: {
			...model.autocomplete,
			...Rec.fromEntries(Arr.map(steps, (step) => [step.lookup, step.slot])),
		},
		commands: Arr.flatMap(steps, (step) => step.commands),
	}
}

/** A histogram whose URL asks for the bucket heatmap. */
export const showsDistribution = (model: Model, summary: CatalogSummary): boolean =>
	isHistogramType(summary.metricType) && model.search.display === "distribution"

/** What the content reads once the summary exists: scoped keys, the chart and the breakdown. */
const requestContent = (model: Model, context: PageContext, mode: RequestMode): Return => {
	const summary = summaryOf(model)
	if (summary === null || model.window === null) return { model }
	const { window } = model
	const org = context.orgId
	const draft = draftOf(model, summary)
	const keysInput = { ...window, metricName: summary.metricName, metricType: summary.metricType }
	const chartInput = { ...window, query: chartQuery(draft) }
	const breakdownInput = {
		...window,
		query: buildBreakdownDraft(draft, breakdownGroupBy(breakdownKeyOf(model.search))),
	}
	const attributeKeys = keyedSlot(
		model.attributeKeys,
		requestKey(org, "getMetricAttributeKeys", { data: keysInput }),
		// Reload leaves the scoped keys alone.
		"Load",
		(key) => FetchAttributeKeys({ key, input: keysInput }),
	)
	const timeseries = keyedSlot(
		model.timeseries,
		requestKey(org, "getQueryBuilderTimeseries", { data: { ...window, queries: [chartInput.query] } }),
		mode,
		(key) => FetchTimeseries({ key, input: chartInput }),
	)
	const breakdown = keyedSlot(
		model.breakdown,
		requestKey(org, "getQueryBuilderBreakdown", { data: { ...window, queries: [breakdownInput.query] } }),
		mode,
		(key) => FetchBreakdown({ key, input: breakdownInput }),
	)
	// Exemplars and the distribution ignore the aggregation and grouping: the filters decide them.
	const scopeInput = { ...window, query: { ...draft, groupBy: [], seriesLimit: undefined } }
	const exemplars = keyedSlot(
		model.exemplars,
		requestKey(org, "getMetricExemplars", { data: scopeInput }),
		mode,
		(key) => FetchExemplars({ key, input: scopeInput }),
	)
	const distribution = showsDistribution(model, summary)
		? keyedSlot(
				model.distribution,
				requestKey(org, "getMetricDistribution", { data: scopeInput }),
				mode,
				(key) => FetchDistribution({ key, input: scopeInput }),
			)
		: { slot: model.distribution, commands: [] }
	// Another scope is other cells: the pick and its traces belong to the old one. A refresh of
	// the same scope keeps the key, and the pick.
	const scopeChanged = distribution.slot.key !== model.distribution.key
	return {
		model: {
			...syncControls(model),
			attributeKeys: attributeKeys.slot,
			timeseries: timeseries.slot,
			breakdown: breakdown.slot,
			exemplars: exemplars.slot,
			distribution: distribution.slot,
			...(scopeChanged ? { selectedCell: null, cellExemplars: Keyed.idle() } : undefined),
		},
		commands: [
			...attributeKeys.commands,
			...timeseries.commands,
			...breakdown.commands,
			...exemplars.commands,
			...distribution.commands,
		],
	}
}

/** The picked cell's exemplars, read while a current cell is picked; a pick of a gone cell drops. */
const requestCell = (model: Model, context: PageContext, mode: ReadMode): Return => {
	const summary = summaryOf(model)
	const rows = Option.match(AsyncData.getData(model.distribution.data), {
		onNone: () => [],
		onSome: (distribution) => distribution.rows,
	})
	const cell =
		summary === null || model.window === null || model.selectedCell === null
			? null
			: pickedCell(rows, model.selectedCell)
	if (summary === null || model.window === null || cell === null) {
		return {
			model: AsyncData.isSuccess(model.distribution.data) ? { ...model, selectedCell: null } : model,
		}
	}
	const draft = draftOf(model, summary)
	const input = { ...model.window, query: { ...draft, groupBy: [], seriesLimit: undefined }, cell }
	const slot = keyedSlot(
		model.cellExemplars,
		requestKey(context.orgId, "getMetricExemplars", { data: input }),
		mode,
		(key) => FetchCellExemplars({ key, input }),
	)
	return { model: { ...model, cellExemplars: slot.slot }, commands: slot.commands }
}

/** Every query the page reads for the resolved window. */
const requestAll = (model: Model, context: PageContext, window: TimeWindow, mode: RequestMode): Return => {
	const catalog = keyedSlot(
		model.catalog,
		requestKey(context.orgId, "listMetrics", {
			data: { search: model.metricName, ...window, limit: 1000 },
		}),
		mode,
		(key) => FetchCatalog({ key, metricName: model.metricName, window }),
	)
	// Reload leaves the autocomplete lookups alone.
	const lookups = requestAutocomplete(model, context, window, "Load")
	const content = requestContent(
		{ ...model, window, catalog: catalog.slot, autocomplete: lookups.autocomplete },
		context,
		mode,
	)
	return {
		model: content.model,
		commands: [...catalog.commands, ...lookups.commands, ...(content.commands ?? [])],
	}
}

/** The select and comboboxes show what the URL and the summary say. */
const syncControls = (model: Model): Model => {
	const summary = summaryOf(model)
	const aggregation = summary === null ? model.aggregationSelect.value : draftOf(model, summary).aggregation
	const groupBy =
		model.search.groupBy === undefined || model.search.groupBy === ""
			? GROUP_BY_NONE_LABEL
			: model.search.groupBy
	const breakdownKey = breakdownKeyOf(model.search)
	const syncCombobox = (combobox: Combobox.Model, value: string): Combobox.Model =>
		combobox.isOpen || combobox.selected[0] === value
			? combobox
			: { ...combobox, selected: [value], inputValue: value }
	return {
		...model,
		aggregationSelect: { ...model.aggregationSelect, value: aggregation },
		groupByCombobox: syncCombobox(model.groupByCombobox, groupBy),
		breakdownCombobox: syncCombobox(model.breakdownCombobox, breakdownKey),
	}
}

const metricHref = (model: Model, search: Search) =>
	hrefOf(AppRoute.Metric({ metricName: model.metricName, search }))

/** Query changes replace the history entry. */
const patchSearch = (
	model: Model,
	search: Search,
): Return & { readonly outMessage: NonNullable<Return["outMessage"]> } => ({
	model,
	outMessage: PageOutMessage.RequestedNavigation({ url: metricHref(model, search), isReplace: true }),
})

/** Back to the browse page with the time range only. */
export const backToMetricsHref = (search: Search): string =>
	hrefOf(
		AppRoute.Metrics({
			search: { startTime: search.startTime, endTime: search.endTime, timePreset: search.timePreset },
		}),
	)

/** The dialog's step; a widget that landed opens its dashboard. */
const liftAddToDashboard = (
	model: Model,
	step: Update.ReturnWithOutMessage<
		AddToDashboard.Model,
		AddToDashboard.Message,
		AddToDashboard.OutMessage,
		Resources
	>,
): Return => {
	const lifted: Return = {
		model: { ...model, addToDashboard: step.model },
		commands: Command.mapMessages(step.commands ?? [], (message) =>
			Message.GotAddToDashboardMessage({ message }),
		),
	}
	if (step.outMessage === undefined) return lifted
	const dashboardId = AppRoute.Dashboard.fields.dashboardId.make(step.outMessage.dashboardId)
	return {
		...lifted,
		outMessage: PageOutMessage.RequestedNavigation({
			url: hrefOf(AppRoute.Dashboard({ dashboardId, search: {} })),
			isReplace: false,
			...(step.outMessage.isBehind ? { toast: behindToastContent } : undefined),
		}),
	}
}

export const AGGREGATION_SELECT_ID = "metric-aggregation"

const toSavedViews = (message: SavedViews.Message) => Message.GotSavedViewsMessage({ message })

export const init = (route: Route, context: PageContext): Return => {
	const model: Model = {
		metricName: route.metricName,
		search: route.search,
		window: null,
		windowZone: null,
		nowMs: 0,
		catalog: Keyed.idle(),
		autocomplete: {},
		attributeKeys: Keyed.idle(),
		timeseries: Keyed.idle(),
		breakdown: Keyed.idle(),
		exemplars: Keyed.idle(),
		cellExemplars: Keyed.idle(),
		distribution: Keyed.idle(),
		distributionChart: Chart.init(),
		selectedCell: null,
		whereInput: route.search.where ?? "",
		whereGeneration: 0,
		whereEditor: initWhereEditor(route.search.where ?? ""),
		stepInput: route.search.step ?? "",
		aggregationSelect: Select.init(AGGREGATION_SELECT_ID, { value: "", selectedIndex: null }),
		groupByCombobox: Combobox.init("metric-group-by", "single", {
			selected: [route.search.groupBy ?? GROUP_BY_NONE_LABEL],
		}),
		breakdownCombobox: Combobox.init("metric-breakdown-key", "single", {
			selected: [breakdownKeyOf(route.search)],
		}),
		copyLink: CopyButton.init(),
		copyPromql: CopyButton.init(),
		addToDashboard: AddToDashboard.init(),
		chart: Chart.init(),
		timePicker: TimeRangePicker.init("metric-time-range"),
		savedViews: SavedViews.init("metric-views"),
		chartRuntime: { _tag: "Loading" },
		themeColors: null,
		refreshVersion: 0,
		isReloading: false,
	}
	return {
		model,
		commands: [
			resolveCommand(model, context, "Load"),
			LoadChartRuntime(),
			SavedViews.loadCommand(metricViewsExplorer([model.metricName, model.search]), toSavedViews),
		],
	}
}

/** The query changed in the URL: inputs resync, and a new window re-resolves first. */
const routed = (model: Model, route: Route, context: PageContext): Return => {
	if (metricHref(model, model.search) === metricHref(model, route.search)) return { model }
	const next = syncControls({
		...model,
		search: route.search,
		whereInput: route.search.where ?? "",
		stepInput: route.search.step ?? "",
	})
	const resolve = (): Return => ({
		model: next,
		commands: [resolveCommand(next, context, snapModeOf(model.refreshVersion))],
	})
	return routeWindowStep(model.search, route.search, {
		resolve,
		requestAll: (mode) => (next.window === null ? resolve() : requestContent(next, context, mode)),
	})
}

/** A pin re-requests the same window; a new zone re-resolves it, as "today" moves. */
export const contextChanged = (model: Model, context: PageContext): Return =>
	contextWindowStep(model, context.timeZone, {
		idle: () => ({ model }),
		resolve: (mode) => ({ model, commands: [resolveCommand(model, context, mode)] }),
		requestAll: (window) => requestAll(model, context, window, "Load"),
	})

// Every aggregation the picker can offer is one the URL can carry.
const isSearchAggregation = Schema.is(MetricSearchAggregation)

const liftAggregation = (model: Model, message: Select.Message): Return => {
	const next = Select.update(model.aggregationSelect, message)
	const lifted: Return = {
		model: { ...model, aggregationSelect: next.model },
		commands: Command.mapMessages(next.commands, (inner) =>
			Message.GotAggregationSelectMessage({ message: inner }),
		),
	}
	if (next.outMessage === undefined) return lifted
	const agg = next.outMessage.value
	return isSearchAggregation(agg)
		? { ...lifted, outMessage: patchSearch(lifted.model, { ...model.search, agg }).outMessage }
		: lifted
}

const liftCombobox = (
	model: Model,
	field: "groupByCombobox" | "breakdownCombobox",
	message: Combobox.Message,
	toMessage: (message: Combobox.Message) => Message,
	onValue: (value: string) => Search,
): Return => {
	const next = Combobox.update(model[field], message)
	const lifted: Return = {
		model: { ...model, [field]: next.model },
		commands: Command.mapMessages(next.commands, toMessage),
	}
	return next.outMessage?._tag === "ChangedValue" && next.outMessage.value !== ""
		? { ...lifted, outMessage: patchSearch(lifted.model, onValue(next.outMessage.value)).outMessage }
		: lifted
}

const liftCopyLink = (model: Model, message: CopyButton.Message): Return => {
	const next = CopyButton.update(model.copyLink, message)
	return {
		model: { ...model, copyLink: next.model },
		commands: Command.mapMessages(next.commands, (inner) =>
			Message.GotCopyLinkMessage({ message: inner }),
		),
	}
}

const liftCopyPromql = (model: Model, message: CopyButton.Message): Return => {
	const next = CopyButton.update(model.copyPromql, message)
	return {
		model: { ...model, copyPromql: next.model },
		commands: Command.mapMessages(next.commands, (inner) =>
			Message.GotCopyPromqlMessage({ message: inner }),
		),
	}
}

const liftTimePicker = (model: Model, message: TimeRangePicker.Message): Return => {
	return pickerStep(
		model,
		message,
		(picker) => Message.GotTimePickerMessage({ message: picker }),
		(patch) =>
			PageOutMessage.RequestedNavigation({
				url: metricHref(model, {
					...model.search,
					...patch,
				}),
				isReplace: false,
			}),
	)
}

export const update = (model: Model, message: Message, context: PageContext): Return =>
	Message.match<Return>(message, {
		CompletedResolveWindow: ({ window, nowMs, mode }) =>
			requestAll({ ...model, nowMs, windowZone: context.timeZone }, context, window, mode),
		CompletedFetchCatalog: ({ key, result }) =>
			requestContent({ ...model, catalog: Keyed.accept(model.catalog, key, result) }, context, "Load"),
		CompletedFetchAutocomplete: ({ lookup, key, result }) => {
			const slot = model.autocomplete[lookup]
			return slot === undefined
				? { model }
				: {
						model: {
							...model,
							autocomplete: {
								...model.autocomplete,
								[lookup]: Keyed.accept(slot, key, result),
							},
						},
					}
		},
		CompletedFetchAttributeKeys: ({ key, result }) => ({
			model: { ...model, attributeKeys: Keyed.accept(model.attributeKeys, key, result) },
		}),
		CompletedFetchTimeseries: ({ key, result }) => ({
			model: { ...model, timeseries: Keyed.accept(model.timeseries, key, result) },
		}),
		CompletedFetchBreakdown: ({ key, result }) => ({
			model: { ...model, breakdown: Keyed.accept(model.breakdown, key, result) },
		}),
		CompletedFetchExemplars: ({ key, result }) => ({
			model: { ...model, exemplars: Keyed.accept(model.exemplars, key, result) },
		}),
		// New buckets keep a pick whose cell is still there, and read it again: a reload of the
		// same window keeps the cell's key, so the re-read supersedes any read still in flight.
		CompletedFetchDistribution: ({ key, result }) =>
			requestCell(
				{ ...model, distribution: Keyed.accept(model.distribution, key, result) },
				context,
				"Supersede",
			),
		CompletedFetchCellExemplars: ({ key, result }) => ({
			model: { ...model, cellExemplars: Keyed.accept(model.cellExemplars, key, result) },
		}),
		ChangedChartDisplay: ({ display }) =>
			patchSearch(
				{ ...model, selectedCell: null },
				{ ...model.search, display: display === "distribution" ? "distribution" : undefined },
			),
		ClearedCellSelection: () => ({ model: { ...model, selectedCell: null } }),
		ClickedExemplar: ({ traceId, spanId }) => ({
			model,
			outMessage: PageOutMessage.RequestedNavigation({
				url: hrefOf(AppRoute.Trace({ traceId, search: { spanId } })),
				isReplace: false,
			}),
		}),
		GotDistributionChartMessage: ({ message: inner }) => {
			const next = Chart.update(model.distributionChart, inner)
			// A picked cell narrows the exemplars; picking it again, or empty space, clears it.
			const selectedCell =
				inner._tag === "SelectedChartPoint"
					? Option.match(inner.maybeKey, {
							onNone: () => null,
							onSome: (key) => (key === model.selectedCell ? null : key),
						})
					: model.selectedCell
			const picked = requestCell(
				{ ...model, distributionChart: next.model, selectedCell },
				context,
				"Load",
			)
			return {
				model: picked.model,
				commands: [
					...Command.mapMessages(next.commands ?? [], (chart) =>
						Message.GotDistributionChartMessage({ message: chart }),
					),
					...(picked.commands ?? []),
				],
			}
		},
		ChangedWhereInput: ({ value }) => {
			const whereGeneration = model.whereGeneration + 1
			return {
				model: { ...model, whereInput: value, whereGeneration },
				commands: [DebounceWhere({ generation: whereGeneration })],
			}
		},
		CompletedWhereDebounce: ({ generation }) =>
			generation === model.whereGeneration
				? patchSearch(model, {
						...model.search,
						where: model.whereInput === "" ? undefined : model.whereInput,
					})
				: { model },
		// Where clauses are single-line: Enter off the list never inserts a newline.
		PressedWhereEnter: () => ({ model }),
		GotCaretMessage: ({ message: caret }) => caretMessage(model, caret, context, summaryOf(model)),
		MovedWhereSuggestion: ({ step }) => (isWhereOpen(model) ? movedSuggestion(model, step) : { model }),
		DismissedWhereSuggestions: () => (isWhereOpen(model) ? dismissedSuggestions(model) : { model }),
		AppliedWhereSuggestion: ({ index }) => appliedSuggestion(model, index, context, summaryOf(model)),
		CompletedPlaceWhereCaret: () => ({ model }),
		PressedWhereTab: () =>
			isWhereOpen(model)
				? pressedTab(model, model.whereEditor.activeIndex, context, summaryOf(model))
				: { model },
		PressedWhereEnterOnList: () =>
			isWhereOpen(model)
				? appliedSuggestion(model, model.whereEditor.activeIndex, context, summaryOf(model))
				: { model },
		CompletedFetchAttributeValues: ({ key, result }) => completedAttributeValues(model, key, result),
		ChangedStepInput: ({ value }) => ({ model: { ...model, stepInput: value } }),
		CommittedStepInput: () =>
			model.stepInput === (model.search.step ?? "")
				? { model }
				: patchSearch(model, {
						...model.search,
						step: model.stepInput === "" ? undefined : model.stepInput,
					}),
		ClickedBreakdownValue: ({ groupBy, value }) => {
			const where = appendWhereFilter(model.search.where ?? "", groupBy, value)
			return patchSearch(model, { ...model.search, where: where === "" ? undefined : where })
		},
		ClickedCreateAlert: () => {
			const summary = summaryOf(model)
			return summary === null
				? { model }
				: {
						model,
						commands: [
							BuildAlertLink({ query: draftOf(model, summary), title: model.metricName }),
						],
					}
		},
		BuiltAlertLink: ({ url }) => ({
			model,
			outMessage: PageOutMessage.RequestedNavigation({ url, isReplace: false }),
		}),
		ClickedAddToDashboard: () => liftAddToDashboard(model, AddToDashboard.open(model.addToDashboard)),
		GotAddToDashboardMessage: ({ message: inner }) => {
			const summary = summaryOf(model)
			return liftAddToDashboard(
				model,
				AddToDashboard.update(model.addToDashboard, inner, {
					orgId: context.orgId,
					draft: summary === null ? null : draftOf(model, summary),
					declaredUnit: summary === null ? "" : summary.unit,
					timeRange: AddToDashboard.explorerTimeRangeOf(model.search, DEFAULT_PRESET),
				}),
			)
		},
		ClickedCopyLink: () => ({ model, commands: [ReadLocation()] }),
		ReadLocationHref: ({ href }) => liftCopyLink(model, CopyButton.Message.ClickedCopy({ text: href })),
		...chartEnvHandlers(model),
		ClickedRetryChart: () => requestContent(model, context, "Load"),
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
		ClickedResetTimeRange: () =>
			patchSearch(model, {
				...model.search,
				startTime: undefined,
				endTime: undefined,
				timePreset: DEFAULT_PRESET,
			}),
		GotAggregationSelectMessage: ({ message: inner }) => liftAggregation(model, inner),
		GotGroupByComboboxMessage: ({ message: inner }) =>
			liftCombobox(
				model,
				"groupByCombobox",
				inner,
				(next) => Message.GotGroupByComboboxMessage({ message: next }),
				(value) => ({ ...model.search, groupBy: value === GROUP_BY_NONE_LABEL ? undefined : value }),
			),
		GotBreakdownComboboxMessage: ({ message: inner }) =>
			liftCombobox(
				model,
				"breakdownCombobox",
				inner,
				(next) => Message.GotBreakdownComboboxMessage({ message: next }),
				(value) => ({ ...model.search, bd: value }),
			),
		GotCopyLinkMessage: ({ message: inner }) => liftCopyLink(model, inner),
		GotCopyPromqlMessage: ({ message: inner }) => liftCopyPromql(model, inner),
		GotChartMessage: ({ message: inner }) => {
			const next = Chart.update(model.chart, inner)
			return {
				model: { ...model, chart: next.model },
				commands: Command.mapMessages(next.commands ?? [], (chart) =>
					Message.GotChartMessage({ message: chart }),
				),
			}
		},
		GotTimePickerMessage: ({ message: inner }) => liftTimePicker(model, inner),
		GotSavedViewsMessage: ({ message: inner }) =>
			SavedViews.pageStep(
				model,
				inner,
				metricViewsExplorer([model.metricName, model.search]),
				toSavedViews,
				draftsFromView,
			),
	})

// A picked view replaces the where and step drafts, and a debounce still pending from the
// old where draft must not put it back over the view's filter.
const draftsFromView = (model: Model, search: SavedViews.ViewSearch): Model => ({
	...model,
	whereInput: typeof search["where"] === "string" ? search["where"] : "",
	stepInput: typeof search["step"] === "string" ? search["step"] : "",
	whereGeneration: model.whereGeneration + 1,
})

/** The view the old URL was stays the page's view as the URL moves on. */
const withRememberedView = (model: Model): Model => {
	const savedViews = SavedViews.remembered(
		model.savedViews,
		metricViewsExplorer([model.metricName, model.search]),
	)
	return savedViews === model.savedViews ? model : { ...model, savedViews }
}

export const routeChanged = (model: Model, route: Route, context: PageContext): Return =>
	routed(withRememberedView(model), route, context)
