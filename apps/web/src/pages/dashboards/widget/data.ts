/** What the editor reads from its Model and the stored widget: dirtiness, Apply's gate, the preview widget. */
import { type DashboardDocument, IsoDateTimeString, type TimeRange } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { codeUnitAt } from "@maple/strings"
import { encodeJson } from "@maple/views/data/request-key"
import { dataSourcePromql, dataSourceRawSql } from "@maple/widgets/dashboard"
import {
	computeBucketSecondsForWidthRange,
	formatBucketSecondsShort,
	resolveTimeRangeWindow,
} from "@maple/query-client"
import * as AsyncData from "@maple/views/data/async-data"
import { Array as Arr, Option, Record as Rec, Result, Schema, String as Str, Struct } from "effect"
import { DEFAULT_WIDGET_WIDTH_PX, maxDataPointsForWidth, toPanelType } from "../model/kit/chart-registry"
import { type OptionsSlots, planOptionRequests, planVariablesOf } from "../model/kit/variables"
import { planWidget, type WidgetFailure, type WidgetGate } from "../model/kit/widget-data"
import { variableValuesFromSearch } from "../../../route/dashboard-controls"
import type { MetricUnits } from "./drafts"
import type { EditorState } from "./editor-state"
import {
	buildDisplay,
	buildSqlDisplay,
	builderDataSourceOf,
	isProductEventsFunnel,
	toInitialState,
	validationErrorOf,
	type Widget,
} from "./lowering"
import type { WidgetEdits } from "./merge-edits"
import { initPromql, isRunnablePromql, type PromqlDraft, promqlDataSourceOf } from "./promql"
import { initRawSql, isRunnableSql, type RawSqlDraft, rawSqlDataSourceOf } from "./raw-sql"
import { pickDashboardControlParams } from "../../../route/dashboard-controls"
import { AppRoute, hrefOf } from "../../../route"
import type { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import type { SourceMode, WidgetEditorModel, WidgetEditorProps } from "./def"

type Model = WidgetEditorModel

/** `JSON.stringify` equality: an absent value reads as `null`, never as a thrown encode. */
const encodeJsonOption = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))
const jsonKeyOf = (value: unknown): string | null => Option.getOrNull(encodeJsonOption(value))

/** The source the widget was saved with. */
export const openedSourceOf = (widget: Widget): SourceMode =>
	dataSourcePromql(widget.dataSource) !== null
		? "promql"
		: dataSourceRawSql(widget.dataSource) === null
			? "builder"
			: "rawSql"

/** The first answer seeds the editor once; later answers keep the edits (and the board keeps updating). */
export const seededFrom = (model: Model, document: DashboardDocument, widget: Widget): Model => {
	if (model.state !== null) return { ...model, variables: document.variables ?? [] }
	const seeded = toInitialState(widget)
	const mode = openedSourceOf(widget)
	return {
		...model,
		opened: widget,
		state: seeded,
		initial: seeded,
		staged: seeded,
		sourceMode: mode,
		initialSourceMode: mode,
		rawSql: initRawSql(widget),
		promql: initPromql(widget),
		timeRange: model.timeRange ?? document.timeRange,
		variables: document.variables ?? [],
	}
}

/** Lists, notes and paths have no SQL rendering. */
export const showsSourceToggle = (state: EditorState): boolean => {
	const panel = toPanelType(state.visualization, state.chartId)
	return panel !== "list" && panel !== "markdown" && panel !== "paths"
}

export const isSqlSource = (model: Model): boolean =>
	model.sourceMode === "rawSql" && model.state !== null && showsSourceToggle(model.state)

export const isPromqlSource = (model: Model): boolean =>
	model.sourceMode === "promql" && model.state !== null && showsSourceToggle(model.state)

/** The source tab moved, or the state (or, in Raw SQL or PromQL, the draft) differs from what was opened. */
export const isDirty = (model: Model): boolean =>
	model.sourceMode !== model.initialSourceMode ||
	encodeJson(model.state) !== encodeJson(model.initial) ||
	(model.sourceMode === "rawSql" && jsonKeyOf(model.rawSql?.draft) !== jsonKeyOf(model.rawSql?.initial)) ||
	(model.sourceMode === "promql" && jsonKeyOf(model.promql?.draft) !== jsonKeyOf(model.promql?.initial))

/** What was saved is no longer an unsaved change; edits made since are. */
export const withSubmittedSaved = (model: Model): Model => {
	const submitted = model.submitted
	if (submitted === null) return model
	const { widget, state, sourceMode, rawSql, promql } = submitted
	return {
		...model,
		opened: widget,
		initial: state,
		initialSourceMode: sourceMode,
		rawSql:
			model.rawSql === null || rawSql === null ? model.rawSql : { ...model.rawSql, initial: rawSql },
		promql:
			model.promql === null || promql === null ? model.promql : { ...model.promql, initial: promql },
	}
}

/** Unsaved edits hold a navigation; while a save is out, only the ones it does not carry. */
export const isBlockingNavigation = (model: Model): boolean =>
	isDirty(model.isSaving ? withSubmittedSaved(model) : model)

/** Apply's gate: a valid query set, or SQL (or PromQL) that will run. */
export const canApply = (model: Model): boolean => {
	if (model.state === null) return false
	if (isPromqlSource(model) && model.promql !== null) return isRunnablePromql(model.promql)
	const rawSql = isSqlSource(model) ? model.rawSql : null
	return rawSql === null ? validationErrorOf(model.state) === null : isRunnableSql(rawSql)
}

/** `dashboards:edit`, and `query:sql` once the Raw SQL differs from what the widget was opened with. */
export const applyPermission = (model: Model, grants: ReadonlyArray<Policy.Permission>): Policy.Permission =>
	isSqlSource(model) &&
	model.rawSql !== null &&
	model.rawSql.draft.sql !== model.rawSql.initial.sql &&
	Policy.can(grants, "dashboards:edit")
		? "query:sql"
		: "dashboards:edit"

/** The dashboard with the controls the editor carried, in edit mode or as it reads. */
const dashboardHrefOf = (props: WidgetEditorProps, mode?: "edit"): string =>
	hrefOf(
		AppRoute.Dashboard({
			dashboardId: props.dashboardId,
			search: { ...pickDashboardControlParams(props.search), mode },
		}),
	)

export const backHref = (props: WidgetEditorProps): string => dashboardHrefOf(props, "edit")

export const boardHref = (props: WidgetEditorProps): string => dashboardHrefOf(props)

/** A Raw SQL or PromQL draft the editor writes instead of the builder's query set. */
export type EditedSource =
	| Readonly<{ kind: "rawSql"; draft: RawSqlDraft }>
	| Readonly<{ kind: "promql"; draft: PromqlDraft }>

const sourceDataSourceOf = (widget: Widget, source: EditedSource, state: EditorState): Widget["dataSource"] =>
	source.kind === "rawSql"
		? rawSqlDataSourceOf(widget, source.draft, state)
		: promqlDataSourceOf(widget, source.draft, state)

/** The picked tab's draft (or its staged or opened copy), or null on the query builder. */
export const editedSourceOf = (model: Model, copy: "draft" | "staged" | "initial"): EditedSource | null => {
	if (isPromqlSource(model) && model.promql !== null) return { kind: "promql", draft: model.promql[copy] }
	if (isSqlSource(model) && model.rawSql !== null) return { kind: "rawSql", draft: model.rawSql[copy] }
	return null
}

/** The widget Apply writes; with a `source`, the Raw SQL or PromQL source built for the picked type. */
export const editedWidget = (
	widget: Widget,
	state: EditorState,
	source: EditedSource | null,
	units: MetricUnits = {},
): Widget => {
	const edited: Widget = {
		...widget,
		visualization: state.visualization,
		dataSource:
			source === null ? builderDataSourceOf(widget, state) : sourceDataSourceOf(widget, source, state),
		display: source === null ? buildDisplay(widget, state, units) : buildSqlDisplay(widget, state),
	}
	if (state.timeRange !== null) return { ...edited, timeRange: state.timeRange }
	// No override: the key goes, so the widget follows the dashboard again.
	const { timeRange: _dropped, ...followsDashboard } = edited
	return followsDashboard
}

/** An engine list saves its lowered query under a fresh id. */
const withListQueryId = (state: EditorState, id: string | null): EditorState =>
	id === null
		? state
		: {
				...state,
				queries: Arr.map(state.queries, (query, index) => (index === 0 ? { ...query, id } : query)),
			}

/** Apply's write: the edited widget beside the one opened, or `null` before the editor is seeded. */
export const widgetEditsOf = (model: Model, listQueryId: string | null): WidgetEdits | null => {
	const { opened, state, initial, metricUnits } = model
	if (opened === null || state === null || initial === null) return null
	const asOpened = { ...model, state: initial, sourceMode: model.initialSourceMode }
	return {
		opened,
		untouched: editedWidget(
			opened,
			withListQueryId(initial, listQueryId),
			editedSourceOf(asOpened, "initial"),
			metricUnits,
		),
		edited: editedWidget(
			opened,
			withListQueryId(state, listQueryId),
			editedSourceOf(model, "draft"),
			metricUnits,
		),
		isTitleDerived: Str.trim(state.title) === "",
	}
}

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

/** FNV-1a over a string: a short, pure revision tag. */
const revisionOf = (text: string): string =>
	Arr.reduce(
		Array.from(text),
		2166136261,
		(hash, char) => Math.imul(hash ^ codeUnitAt(char, 0), 16777619) >>> 0,
	).toString(36)

/** The list builds its engine query fresh on each recompute, so each recompute is a new request. */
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

/** The staged query fields under the live display, so presentation edits apply without Run preview. */
export const previewWidgetOf = (model: Model, widget: Widget | null): Widget | null => {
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
		// A type switch releases the stored route, an edit undone restores it; a fixed query keeps it.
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
		display:
			source === null
				? buildDisplay(widget, preview, model.metricUnits)
				: buildSqlDisplay(widget, state),
	}
}

const decodeIso = Schema.decodeUnknownOption(IsoDateTimeString)

/** A picker's pick as a board time range: a preset, or an absolute window; `null` when it reads neither. */
export const timeRangeOfPatch = (patch: TimeSearchPatch): TimeRange | null => {
	if (patch.timePreset !== undefined) return { type: "relative", value: patch.timePreset }
	const bounds = Option.all({ startTime: decodeIso(patch.startTime), endTime: decodeIso(patch.endTime) })
	return Option.match(bounds, {
		onNone: () => null,
		onSome: ({ startTime, endTime }): TimeRange => ({ type: "absolute", startTime, endTime }),
	})
}

/** The metrics each query reads (one each), for the picker's keys. */
export const pickedMetricsOf = (state: EditorState | null) =>
	Arr.flatMap(state?.queries ?? [], (query) =>
		query.dataSource === "metrics" && query.metricName !== ""
			? [{ metricName: query.metricName, metricType: query.metricType }]
			: [],
	)

export const readsMetrics = (state: EditorState | null): boolean =>
	Arr.some(state?.queries ?? [], (query) => query.dataSource === "metrics")

/** The preview's window: the editor's range, snapped, once the clock is read. */
export const previewWindowOf = (model: Model, timeZone: string) =>
	model.timeRange === null || model.nowMs === null
		? null
		: resolveTimeRangeWindow(model.timeRange, { snap: true, timeZone, nowMs: model.nowMs })

/** The funnel's step editor or the paths panel is on screen. */
export const showsProductPanel = (state: EditorState | null): boolean =>
	state !== null &&
	(isProductEventsFunnel(state) || toPanelType(state.visualization, state.chartId) === "paths")

/** The suggestions' window: the widget's own range, else the preview's, while a product panel shows. */
export const suggestionWindowOf = (model: Model, timeZone: string) => {
	const range = model.state?.timeRange ?? model.timeRange
	if (!showsProductPanel(model.state) || range === null || model.nowMs === null) return null
	const window = resolveTimeRangeWindow(range, { snap: true, timeZone, nowMs: model.nowMs })
	return window === null ? null : { startTime: window.startTime, endTime: window.endTime }
}

/** The where editor's lookups' window: the preview's, once the editor took focus. */
export const autocompleteWindowOf = (model: Model, timeZone: string) => {
	if (!model.isAutocompleteActive) return null
	const window = previewWindowOf(model, timeZone)
	return window === null ? null : { startTime: window.startTime, endTime: window.endTime }
}

/** Every query variable's option list the preview needs over its window. */
export const variableRequestsOf = (props: WidgetEditorProps, model: Model) =>
	planOptionRequests(
		props.context.orgId,
		model.variables,
		{},
		previewWindowOf(model, props.context.timeZone),
		"Load",
	).requests

type VariableAnswers = Readonly<
	Record<string, Readonly<{ key: string; result: Result.Result<ReadonlyArray<string>, WidgetFailure> }>>
>

/** The answered option lists as the slots the shared variable planning reads; unanswered ones load. */
const optionSlotsOf = (
	props: WidgetEditorProps,
	model: Model,
	answers: VariableAnswers | null,
): OptionsSlots =>
	Rec.fromEntries(
		Arr.map(variableRequestsOf(props, model), (request) => {
			const answer = answers?.[request.name]
			return [
				request.name,
				answer === undefined || answer.key !== request.key
					? { key: request.key, data: AsyncData.Loading() }
					: {
							key: request.key,
							data: Result.match(answer.result, {
								onSuccess: (data) => AsyncData.Success({ data }),
								onFailure: (error) => AsyncData.Failure({ error }),
							}),
						},
			] as const
		}),
	)

/** What the preview asks for: the widget's request and a stat's trend, over the preview's window. */
export const previewGatesOf = (
	props: WidgetEditorProps,
	model: Model,
	widget: Widget | null,
	answers: VariableAnswers | null,
): Readonly<{ gate: WidgetGate | null; sparkGate: WidgetGate | null }> => {
	const window = previewWindowOf(model, props.context.timeZone)
	if (widget === null || window === null) return { gate: null, sparkGate: null }
	const variables = planVariablesOf(
		props.context.orgId,
		model.variables,
		variableValuesFromSearch(props.search),
		optionSlotsOf(props, model, answers),
		window,
	)
	const panel = toPanelType(widget.visualization, widget.display.chartId)
	const range = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(widget.timeRange), (timeRange) => ({ widgetTimeRange: timeRange })),
	)
	const gate = planWidget({
		orgId: props.context.orgId,
		dataSource: widget.dataSource,
		window,
		...range,
		maxDataPoints: maxDataPointsForWidth(model.previewWidth ?? DEFAULT_WIDGET_WIDTH_PX, panel),
		variables,
	})
	// The trend is asked for beside the stat; it does not read the stat's value.
	const sparkline = widget.display.sparkline
	const sparkGate =
		panel === "stat" && sparkline?.enabled === true && sparkline.dataSource !== undefined
			? planWidget({
					orgId: props.context.orgId,
					dataSource: sparkline.dataSource,
					window,
					...range,
					variables,
				})
			: null
	return { gate, sparkGate }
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
