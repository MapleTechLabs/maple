import { encodeJson, requestKey } from "@maple/views/data/request-key"
import { initWhereFields } from "../../kit/where-field"
import { pickDashboardControlParams, variableValuesFromSearch } from "../../../route/dashboard-controls"
import {
	computeBucketSecondsForWidthRange,
	formatBucketSecondsShort,
	resolveTimeRangeWindow,
} from "@maple/query-engine"
import * as Policy from "@maple/domain/policy"
import { Option, Schema, Struct, Array as Arr } from "effect"
import { Command } from "foldkit"
import * as Chart from "@maple/views/charts/chart"
import { LoadChartRuntime } from "@maple/views/charts/chart-runtime"
import * as Keyed from "@maple/views/data/keyed"
import { AUTOCOMPLETE_LOOKUPS } from "../../kit/autocomplete-lookups"
import { AppRoute, hrefOf } from "../../../route"
import type { DashboardWidgetSearch } from "../../../route/search"
import * as Dialog from "@maple/views/ui/dialog"
import * as Tabs from "@maple/views/ui/tabs"
import * as Tooltip from "@maple/views/ui/tooltip"
import { type PageContext, PageOutMessage, type PageReturn } from "../../contract"
import * as QueryPanel from "../../kit/query-builder/panel"
import * as TimeRangePicker from "../../kit/time-range-picker"
import { DEFAULT_WIDGET_WIDTH_PX, maxDataPointsForWidth, toPanelType } from "../kit/chart-registry"
import { planWidget } from "../kit/widget-data"
import {
	FetchAutocomplete,
	FetchVariableOptions,
	FetchWidget,
	FetchWidgetSession,
	ReadClock,
} from "./command"
import { planOptionRequests, planVariablesOf } from "../kit/variables"
import type { EditorState } from "../../../native/pages/dashboards/widget/editor-state"
import {
	buildDisplay,
	buildSqlDisplay,
	builderDataSourceOf,
	toInitialState,
	trackStoredSource,
	validationErrorOf,
	type Widget,
} from "../../../native/pages/dashboards/widget/lowering"
import { initRawSql, isRunnableSql, type RawSqlDraft, rawSqlDataSourceOf } from "../../../native/pages/dashboards/widget/raw-sql"
import { initPromql, isRunnablePromql, type PromqlDraft, promqlDataSourceOf } from "../../../native/pages/dashboards/widget/promql"
import { askMetricOptions } from "./metric-options"
import { eventNamesKeyOf, requestSuggestions } from "./product-step"
import { dataSourcePromql, dataSourceRawSql } from "@maple/widgets/dashboard"
import { Message } from "./message"
import type { Model } from "./model"
import { codeUnitAt } from "@maple/strings"

/** `JSON.stringify` equality: an absent value reads as `null`, never as a thrown encode. */
const encodeJsonOption = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))
const jsonKeyOf = (value: unknown): string | null => Option.getOrNull(encodeJsonOption(value))

export type Return = PageReturn<Model, Message>
type Search = typeof DashboardWidgetSearch.Type
type Route = Readonly<{ dashboardId: string; widgetId: string; search: Search }>

export const SOURCE_MODES = ["builder", "rawSql", "promql"]

export const init = (route: Route, context: PageContext): Return => ({
	model: {
		dashboardId: route.dashboardId,
		widgetId: route.widgetId,
		search: route.search,
		grants: [],
		status: "Loading",
		document: null,
		state: null,
		initial: null,
		staged: null,
		sourceMode: "builder",
		initialSourceMode: "builder",
		rawSql: null,
		promql: null,
		timeRange: null,
		nowMs: null,
		previewWidth: null,
		gate: null,
		sparkGate: null,
		sparklineChart: Chart.init(),
		requests: {},
		variableOptions: {},
		chart: Chart.init(),
		tableSort: { key: null, dir: "desc" },
		themeColors: null,
		chartRuntime: { _tag: "Loading" },
		timePicker: TimeRangePicker.init("widget-editor-time-range"),
		rangePicker: TimeRangePicker.init("widget-editor-widget-time-range"),
		sourceTabs: Tabs.init({ idBase: 0, values: SOURCE_MODES, selected: "builder" }),
		selects: {},
		queryPanels: QueryPanel.init("widget-editor"),
		metricSearch: "",
		metricOptions: null,
		metricRequested: null,
		metricKeys: {},
		metricKeysRequested: [],
		isAutocompleteActive: false,
		autocomplete: {},
		suggestions: {},
		stepCombos: {},
		whereFields: initWhereFields(),
		listFieldFocus: null,
		isProductPanelCollapsed: false,
		breakdownAttribute: { isActive: false, key: "" },
		sqlChipTooltip: Tooltip.init("widget-sql-chip-tooltip"),
		isSaving: false,
		leaveDialog: Dialog.init("widget-editor-leave-dialog", "alert-dialog"),
		pendingLeaveUrl: null,
	},
	commands: [ReadClock(), LoadChartRuntime(), FetchWidgetSession({ orgId: context.orgId })],
})

export const routeChanged = (model: Model, route: Route): Return => ({
	model: { ...model, search: route.search },
})

export const widgetOf = (model: Model): Widget | null =>
	Option.getOrNull(Arr.findFirst(model.document?.widgets ?? [], (widget) => widget.id === model.widgetId))

/** The dashboard in edit mode, with the controls the editor carried. */
export const backHref = (model: Model): string =>
	hrefOf(
		AppRoute.Dashboard({
			dashboardId: AppRoute.Dashboard.fields.dashboardId.make(model.dashboardId),
			search: { ...pickDashboardControlParams(model.search), mode: "edit" },
		}),
	)

/** The fields that shape the preview's request: they wait for Run preview. Every other field is live. */
const stagedFieldsOf = (staged: EditorState) => ({
	queries: staged.queries,
	keepsStoredSource: staged.keepsStoredSource,
	formulas: staged.formulas,
	comparisonMode: staged.comparisonMode,
	includePercentChange: staged.includePercentChange,
	statAggregate: staged.statAggregate,
	statValueField: staged.statValueField,
	tableLimit: staged.tableLimit,
	listDataSource: staged.listDataSource,
	listWhereClause: staged.listWhereClause,
	listLimit: staged.listLimit,
	listColumns: staged.listColumns,
	listRootOnly: staged.listRootOnly,
	paths: staged.paths,
})

/** The staged query fields under the live display, so presentation edits apply without Run preview. */
export const previewWidgetOf = (model: Model): Widget | null => {
	const widget = widgetOf(model)
	if (widget === null || model.state === null || model.staged === null) return null
	const state = model.state
	const preview: EditorState = {
		...state,
		...stagedFieldsOf(model.staged),
		// The funnel's view and step labels are presentation; its steps stay staged.
		funnel: {
			...model.staged.funnel,
			variant: state.funnel.variant,
			showStepPercent: state.funnel.showStepPercent,
		},
		queries: listPreviewQueries(model.staged.queries, state, model.staged, widget),
		// The live flag, like Apply: a type switch releases it, an edit undone restores it.
		// A fixed query always previews its stored route.
		keepsStoredSource: state.queryFixed || state.keepsStoredSource,
	}
	const source = editedSourceOf(model, "staged")
	return {
		...Struct.omit(widget, ["timeRange"]),
		...(state.timeRange != null && { timeRange: state.timeRange }),
		visualization: state.visualization,
		dataSource:
			source === null
				? builderDataSourceOf(widget, preview)
				: sourceDataSourceOf(widget, source, state),
		display: source === null ? buildDisplay(widget, preview) : buildSqlDisplay(widget, state),
	}
}

/** FNV-1a over a string: a short, pure revision tag. */
const revisionOf = (text: string): string =>
	Arr.reduce(
		Array.from(text),
		2166136261,
		(hash, char) => Math.imul(hash ^ codeUnitAt(char, 0), 16777619) >>> 0,
	).toString(36)

/**
 * The list builds its engine query from a fresh `createQueryDraft(0)` each time the preview
 * recomputes (any edit, or the stored widget changing), so each recompute is a new request.
 */
const listPreviewQueries = (
	queries: EditorState["queries"],
	state: EditorState,
	staged: EditorState,
	widget: Widget,
): EditorState["queries"] => {
	const [first, ...rest] = queries
	if (state.visualization !== "list" || first === undefined) return queries
	return [{ ...first, id: `${first.id}:${revisionOf(encodeJson([state, staged, widget]))}` }, ...rest]
}

/** The preview's requests, and the metric list while a query reads metrics. */
export const planPreview = (model: Model, context: PageContext): Return => {
	const metrics = askMetricOptions(model)
	const planned = planWidgetPreview(metrics.model, context)
	const suggested = requestSuggestions(planned.model, context)
	return {
		model: suggested.model,
		commands: [...metrics.commands, ...(planned.commands ?? []), ...(suggested.commands ?? [])],
	}
}

const planWidgetPreview = (model: Model, context: PageContext): Return => {
	const widget = previewWidgetOf(model)
	if (widget === null || model.timeRange === null || model.nowMs === null) return { model }
	const window = resolveTimeRangeWindow(model.timeRange, {
		snap: true,
		timeZone: context.timeZone,
		nowMs: model.nowMs,
	})
	// The board's current selections, carried in the editor's search; an unset one previews at its default.
	const definitions = model.document?.variables ?? []
	const options = planOptionRequests(context.orgId, definitions, model.variableOptions, window, "Load")
	const values = variableValuesFromSearch(model.search)
	const variables = planVariablesOf(context.orgId, definitions, values, options.slots, window)
	const optionCommands = Arr.map(options.requests, (request) => FetchVariableOptions(request))
	const planned = planWidgetGates(
		{ ...model, variableOptions: options.slots },
		context,
		widget,
		window,
		variables,
	)
	return { model: planned.model, commands: [...optionCommands, ...planned.commands] }
}

const planWidgetGates = (
	model: Model,
	context: PageContext,
	widget: Widget,
	window: ReturnType<typeof resolveTimeRangeWindow>,
	variables: ReturnType<typeof planVariablesOf>,
): Planned => {
	const panel = toPanelType(widget.visualization, widget.display.chartId)
	const gate = planWidget({
		orgId: context.orgId,
		dataSource: widget.dataSource,
		window,
		...(widget.timeRange === undefined ? undefined : { widgetTimeRange: widget.timeRange }),
		maxDataPoints: maxDataPointsForWidth(model.previewWidth ?? DEFAULT_WIDGET_WIDTH_PX, panel),
		variables,
	})
	const asked = ask({ model: { ...model, gate }, commands: [] }, gate)
	// The trend is asked for beside the stat; it does not read the stat's value.
	const sparkline = widget.display.sparkline
	const sparkGate =
		panel === "stat" && sparkline?.enabled === true && sparkline.dataSource !== undefined
			? planWidget({
					orgId: context.orgId,
					dataSource: sparkline.dataSource,
					window,
					...(widget.timeRange === undefined ? undefined : { widgetTimeRange: widget.timeRange }),
					variables,
				})
			: null
	const withSpark = { ...asked, model: { ...asked.model, sparkGate } }
	return sparkGate === null ? withSpark : ask(withSpark, sparkGate)
}

type Planned = Readonly<{ model: Model; commands: ReadonlyArray<ReturnType<typeof FetchWidget>> }>

/** A gate's request asked for unless its key is already held. */
const ask = (planned: Planned, gate: Model["gate"]): Planned => {
	if (gate === null || gate._tag !== "Request") return planned
	const { key, endpoint, params } = gate.request
	return Option.match(Keyed.request(Keyed.at(planned.model.requests, key), key, "Load"), {
		onNone: () => planned,
		onSome: (slot) => ({
			model: { ...planned.model, requests: { ...planned.model.requests, [key]: slot } },
			commands: [...planned.commands, FetchWidget({ key, endpoint, params })],
		}),
	})
}

/** Apply's gate: a valid query set, or SQL the warehouse check accepts. */
export const canApply = (model: Model): boolean => {
	if (model.state === null) return false
	if (isPromqlSource(model) && model.promql !== null) return isRunnablePromql(model.promql)
	const rawSql = isSqlSource(model) ? model.rawSql : null
	return rawSql === null ? validationErrorOf(model.state) === null : isRunnableSql(rawSql)
}

/**
 * The permission Apply needs that the viewer may lack: `dashboards:edit`, and `query:sql` once the
 * Raw SQL differs from what the widget was opened with (the API refuses new SQL without it).
 */
export const applyPermission = (model: Model): Policy.Permission =>
	isSqlSource(model) &&
	model.rawSql !== null &&
	model.rawSql.draft.sql !== model.rawSql.initial.sql &&
	Policy.can(model.grants, "dashboards:edit")
		? "query:sql"
		: "dashboards:edit"

/** Run preview: the editing state is staged, unless the query set is invalid. */
export const runPreview = (model: Model, context: PageContext): Return =>
	model.state === null || validationErrorOf(model.state) !== null
		? { model }
		: planPreview({ ...model, staged: model.state }, context)

/** The stored widget arrived: the editor state is seeded once, the preview planned. */
export const receiveDocument = (
	model: Model,
	context: PageContext,
	message: Message & { _tag: "UpdatedDashboard" },
): Return =>
	Option.match(message.maybeDocument, {
		onNone: () => ({ model: { ...model, status: "Missing", document: null } }),
		onSome: (document) => {
			const found = Arr.findFirst(document.widgets, (candidate) => candidate.id === model.widgetId)
			if (Option.isNone(found)) return { model: { ...model, status: "Missing", document } }
			const widget = found.value
			const seeded = model.state ?? toInitialState(widget)
			// The first read picks the source the widget was saved with.
			const opened =
				model.rawSql === null
					? openedSource(model, widget)
					: {
							sourceMode: model.sourceMode,
							initialSourceMode: model.initialSourceMode,
							sourceTabs: model.sourceTabs,
						}
			return planPreview(
				{
					...model,
					...opened,
					status: "Ready",
					document,
					timeRange: model.timeRange ?? document.timeRange,
					state: seeded,
					initial: model.initial ?? seeded,
					staged: model.staged ?? seeded,
					rawSql: model.rawSql ?? initRawSql(widget),
					promql: model.promql ?? initPromql(widget),
				},
				context,
			)
		},
	})

/** Lists, notes and paths have no SQL rendering. */
export const showsSourceToggle = (state: EditorState): boolean => {
	const panel = toPanelType(state.visualization, state.chartId)
	return panel !== "list" && panel !== "markdown" && panel !== "paths"
}

/** The Raw SQL tab is picked and the panel type has a SQL rendering. */
export const isSqlSource = (model: Model): boolean =>
	model.sourceMode === "rawSql" && model.state !== null && showsSourceToggle(model.state)

/** The PromQL tab is picked and the panel type has a rows rendering. */
export const isPromqlSource = (model: Model): boolean =>
	model.sourceMode === "promql" && model.state !== null && showsSourceToggle(model.state)

const openedSource = (
	model: Model,
	widget: Widget,
): Pick<Model, "sourceMode" | "initialSourceMode" | "sourceTabs"> => {
	const mode =
		dataSourcePromql(widget.dataSource) !== null
			? "promql"
			: dataSourceRawSql(widget.dataSource) === null
				? "builder"
				: "rawSql"
	return {
		sourceMode: mode,
		initialSourceMode: mode,
		sourceTabs: Tabs.init({ idBase: model.sourceTabs.idBase, values: SOURCE_MODES, selected: mode }),
	}
}

/** An edit to the editing state; a presentation edit re-plans the preview. */
export const editState = (
	model: Model,
	context: PageContext,
	edit: (state: EditorState) => EditorState,
): Return =>
	model.state === null
		? { model }
		: planPreview({ ...model, state: trackStoredSource(model.initial, edit(model.state)) }, context)

/** The source tab moved, or the state (or, in Raw SQL, the SQL) differs from what was opened. */
export const isDirty = (model: Model): boolean =>
	model.sourceMode !== model.initialSourceMode ||
	encodeJson(model.state) !== encodeJson(model.initial) ||
	(model.sourceMode === "rawSql" && jsonKeyOf(model.rawSql?.draft) !== jsonKeyOf(model.rawSql?.initial)) ||
	(model.sourceMode === "promql" && jsonKeyOf(model.promql?.draft) !== jsonKeyOf(model.promql?.initial))

export const navigate = (model: Model, url: string): Return => ({
	model,
	outMessage: PageOutMessage.RequestedNavigation({ url, isReplace: false }),
})

export const isBlockingNavigation = (model: Model): boolean => !model.isSaving && isDirty(model)

/** Leaving with unsaved edits asks first; Discard then goes where the user was going. */
export const leave = (model: Model, url: string): Return => {
	if (!isBlockingNavigation(model)) return navigate(model, url)
	return askToLeave(model, url)
}

/** The confirmation over a held navigation (a link, Back, or Cancel). */
export const askToLeave = (model: Model, url: string): Return => {
	const next = Dialog.open(model.leaveDialog)
	return {
		model: { ...model, leaveDialog: next.model, pendingLeaveUrl: url },
		commands: Command.mapMessages(next.commands ?? [], (message) =>
			Message.GotLeaveDialogMessage({ message }),
		),
	}
}

/** A Raw SQL or PromQL draft the editor writes instead of the builder's query set. */
export type EditedSource =
	| Readonly<{ kind: "rawSql"; draft: RawSqlDraft }>
	| Readonly<{ kind: "promql"; draft: PromqlDraft }>

const sourceDataSourceOf = (widget: Widget, source: EditedSource, state: EditorState): Widget["dataSource"] =>
	source.kind === "rawSql"
		? rawSqlDataSourceOf(widget, source.draft, state)
		: promqlDataSourceOf(widget, source.draft, state)

/** The picked tab's draft (or its staged copy), or null on the query builder. */
export const editedSourceOf = (model: Model, copy: "draft" | "staged"): EditedSource | null => {
	if (isPromqlSource(model) && model.promql !== null) return { kind: "promql", draft: model.promql[copy] }
	if (isSqlSource(model) && model.rawSql !== null) return { kind: "rawSql", draft: model.rawSql[copy] }
	return null
}

/** The widget Apply writes; with a `source`, the Raw SQL or PromQL source built for the picked type. */
export const editedWidget = (widget: Widget, state: EditorState, source: EditedSource | null): Widget => {
	const edited: Widget = {
		...widget,
		visualization: state.visualization,
		dataSource:
			source === null ? builderDataSourceOf(widget, state) : sourceDataSourceOf(widget, source, state),
		display: source === null ? buildDisplay(widget, state) : buildSqlDisplay(widget, state),
	}
	if (state.timeRange !== null) return { ...edited, timeRange: state.timeRange }
	// No override: the key goes, so the widget follows the dashboard again.
	const { timeRange: _dropped, ...followsDashboard } = edited
	return followsDashboard
}

/** The interval placeholder's "Auto (2m)": the bucket the preview resolves to right now. */
export const autoIntervalLabel = (model: Model, timeZone: string): string => {
	const range = model.state?.timeRange ?? model.timeRange
	if (range === null || model.nowMs === null || model.state === null) return "Auto"
	const window = resolveTimeRangeWindow(range, { snap: true, timeZone, nowMs: model.nowMs })
	if (window === null) return "Auto"
	const panel = toPanelType(model.state.visualization, model.state.chartId)
	const seconds = computeBucketSecondsForWidthRange(window.startTime, window.endTime, {
		maxDataPoints: maxDataPointsForWidth(model.previewWidth ?? DEFAULT_WIDGET_WIDTH_PX, panel),
	})
	return `Auto (${formatBucketSecondsShort(seconds)})`
}

/** The provider's window: the board's range, snapped, once the editor took focus. */
export const autocompleteWindowOf = (model: Model, context: PageContext) => {
	if (!model.isAutocompleteActive || model.timeRange === null || model.nowMs === null) return null
	const window = resolveTimeRangeWindow(model.timeRange, {
		snap: true,
		timeZone: context.timeZone,
		nowMs: model.nowMs,
	})
	return window === null ? null : { startTime: window.startTime, endTime: window.endTime }
}

/** The provider's lookups over the board's window, once active; a held key is not asked again. */
export const requestAutocomplete = (model: Model, context: PageContext): Return => {
	const range = autocompleteWindowOf(model, context)
	if (range === null) return { model }
	return Arr.reduce<(typeof AUTOCOMPLETE_LOOKUPS)[number], Return>(
		AUTOCOMPLETE_LOOKUPS,
		{ model, commands: [] },
		(step, lookup) => {
			// The suggestions already asked for these names over this window: read them once.
			if (
				lookup === "productEventNames" &&
				step.model.suggestions.eventNames?.key === eventNamesKeyOf(context.orgId, range)
			)
				return step
			const key = requestKey(context.orgId, `autocomplete.${lookup}`, range)
			return Option.match(Keyed.request(Keyed.at(step.model.autocomplete, lookup), key, "Load"), {
				onNone: () => step,
				onSome: (slot) => ({
					model: { ...step.model, autocomplete: { ...step.model.autocomplete, [lookup]: slot } },
					commands: [...(step.commands ?? []), FetchAutocomplete({ key, lookup, window: range })],
				}),
			})
		},
	)
}
