/** The widget editor's props, Model, queries and what the view and update read from them. */
import {
	DashboardId,
	DashboardVariableSchema,
	DashboardWidgetSchema,
	TimeRangeSchema,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Html } from "effect/ui/html"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { WIDGET_CHART_TOKENS } from "../kit/chart-tokens"
import { EditorState } from "./editor-state"
import type { Widget } from "./lowering"
import { PromqlDraft, PromqlState } from "./promql"
import { RawSqlDraft, RawSqlState } from "./raw-sql"
import { DashboardWidgetSearch } from "../../../route/search"
import { nativePageProps } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	LiveWidgetBoard,
	ReadWidgetMetricKeys,
	ReadWidgetMetricUnits,
	ReadWidgetSuggestions,
	ReadWidgetVariableOptions,
} from "../../../queries/dashboard-widget"
import { ListMetricOptions, ReadAutocompleteLookups } from "../../../queries/rule-editor"
import {
	autocompleteWindowOf,
	pickedMetricsOf,
	suggestionWindowOf,
	readsMetrics,
	variableRequestsOf,
} from "./data"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { WidgetEditorMessage } from "./messages"

export const WidgetEditorProps = nativePageProps({
	dashboardId: DashboardId,
	widgetId: Schema.String,
	search: DashboardWidgetSearch,
})
export type WidgetEditorProps = typeof WidgetEditorProps.Type

export const SourceMode = Schema.Literals(["builder", "rawSql", "promql"])
export type SourceMode = typeof SourceMode.Type

/** Who set the editing state's unit last: the widget as it opened, an edit's inference, or the rail's select. */
export const UnitOrigin = Schema.Literals(["opened", "inferred", "picked"])
export type UnitOrigin = typeof UnitOrigin.Type

/** The drafts as Apply sent them: what `isDirty` compares against once they are saved. */
export const Submitted = Schema.Struct({
	widget: DashboardWidgetSchema,
	state: EditorState,
	sourceMode: SourceMode,
	rawSql: Schema.NullOr(RawSqlDraft),
	promql: Schema.NullOr(PromqlDraft),
})
export type Submitted = typeof Submitted.Type

export const WidgetEditorModel = Schema.Struct({
	/** The stored widget the edits are made on; `null` until the board answers. */
	opened: Schema.NullOr(DashboardWidgetSchema),
	/** The editing state, seeded once from the stored widget; `null` until the board answers. */
	state: Schema.NullOr(EditorState),
	/** What `isDirty` compares against. */
	initial: Schema.NullOr(EditorState),
	/** The queries the preview runs, staged by Run preview. */
	staged: Schema.NullOr(EditorState),
	sourceMode: SourceMode,
	/** The source the widget was opened in: switching tabs is an unsaved change. */
	initialSourceMode: SourceMode,
	rawSql: Schema.NullOr(RawSqlState),
	promql: Schema.NullOr(PromqlState),
	/** The preview's window: the board's range on open, then the editor's own picker (never saved). */
	timeRange: Schema.NullOr(TimeRangeSchema),
	nowMs: Schema.NullOr(Schema.Number),
	/** The preview pane's quantized width; `null` until measured. */
	previewWidth: Schema.NullOr(Schema.Number),
	/** The board's variables, as last read: the preview reads each at the editor's selection. */
	variables: Schema.Array(DashboardVariableSchema),
	/** What the metric picker searched for. */
	metricSearch: Schema.String,
	/** Each metric's declared OTel unit by `name::type`, from the picker's pages and the picked metrics' own read. */
	metricUnits: Schema.Record(Schema.String, Schema.String),
	/** Decides whether a unit that answers late may replace the one shown. */
	unitOrigin: UnitOrigin,
	/** The where editor's lookups start once the query editor takes focus. */
	isAutocompleteActive: Schema.Boolean,
	/** The list column whose field input shows its suggestions. */
	listFieldFocus: Schema.NullOr(Schema.Number),
	/** The funnel or paths panel's own collapse toggle. */
	isProductPanelCollapsed: Schema.Boolean,
	/** The breakdown picker's "Attribute…" mode and the key typed under it. */
	breakdownAttribute: Schema.Struct({ isActive: Schema.Boolean, key: Schema.String }),
	/** The preview's failure when the server refused the PromQL itself, shown under the query. */
	previewParseError: Schema.NullOr(Schema.String),
	isSaving: Schema.Boolean,
	/** The edits the save in flight carries; later ones are still unsaved when it lands. */
	submitted: Schema.NullOr(Submitted),
	/** The unsaved-changes confirmation, and where the held navigation was going. */
	isLeaveOpen: Schema.Boolean,
	pendingLeaveUrl: Schema.NullOr(Schema.String),
})
export type WidgetEditorModel = typeof WidgetEditorModel.Type

export const ENTRY_MODEL: WidgetEditorModel = {
	opened: null,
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
	variables: [],
	metricSearch: "",
	metricUnits: {},
	unitOrigin: "opened",
	isAutocompleteActive: false,
	listFieldFocus: null,
	isProductPanelCollapsed: false,
	breakdownAttribute: { isActive: false, key: "" },
	previewParseError: null,
	isSaving: false,
	submitted: null,
	isLeaveOpen: false,
	pendingLeaveUrl: null,
}

type Args = { readonly props: WidgetEditorProps; readonly model: WidgetEditorModel }

export const WidgetEditorDef = Html.component({
	name: "DashboardWidgetEditor",
	props: WidgetEditorProps,
	model: WidgetEditorModel,
	message: WidgetEditorMessage,
	queries: {
		board: {
			query: LiveWidgetBoard,
			args: ({ props }: Args) => ({ orgId: props.context.orgId, dashboardId: props.dashboardId }),
			onChange: (result) =>
				AsyncResult.isSuccess(result)
					? WidgetEditorMessage.ReceivedBoard({ document: result.value })
					: undefined,
		},
		// The metric list, while a query reads metrics; its first answer fills any query with none.
		metricOptions: {
			query: ListMetricOptions,
			args: ({ props, model }: Args) =>
				readsMetrics(model.state)
					? { orgId: props.context.orgId, search: model.metricSearch }
					: undefined,
			onChange: (result) =>
				AsyncResult.isSuccess(result)
					? WidgetEditorMessage.ReceivedMetricOptions({ options: result.value.options })
					: undefined,
		},
		metricKeys: {
			query: ReadWidgetMetricKeys,
			args: ({ props, model }: Args) => {
				const metrics = pickedMetricsOf(model.state)
				return metrics.length === 0 ? undefined : { orgId: props.context.orgId, metrics }
			},
		},
		// A saved widget's metric may not be on the picker's page: its unit is read by name.
		metricUnits: {
			query: ReadWidgetMetricUnits,
			args: ({ props, model }: Args) => {
				const metrics = pickedMetricsOf(model.state)
				return metrics.length === 0 ? undefined : { orgId: props.context.orgId, metrics }
			},
			onChange: (result) =>
				AsyncResult.isSuccess(result)
					? WidgetEditorMessage.ReceivedMetricUnits({ units: result.value })
					: undefined,
		},
		autocomplete: {
			query: ReadAutocompleteLookups,
			args: ({ props, model }: Args) => {
				const window = autocompleteWindowOf(model, props.context.timeZone)
				return window === null ? undefined : { orgId: props.context.orgId, window }
			},
		},
		// The funnel and paths panels' names, once one is on screen.
		suggestions: {
			query: ReadWidgetSuggestions,
			args: ({ props, model }: Args) => {
				const window = suggestionWindowOf(model, props.context.timeZone)
				return window === null ? undefined : { orgId: props.context.orgId, window }
			},
		},
		variableOptions: {
			query: ReadWidgetVariableOptions,
			args: ({ props, model }: Args) => {
				const requests = variableRequestsOf(props, model)
				return requests.length === 0 ? undefined : { requests }
			},
		},
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: WIDGET_CHART_TOKENS }) },
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }: Args) =>
				props.context.requiresSession ? { orgId: props.context.orgId } : undefined,
		},
	},
})

export type Queries = Parameters<Parameters<typeof WidgetEditorDef.view>[0]>[0]["queries"]

/** The viewer's permissions; empty until the session answers (self-hosted holds every one). */
export const grantsOf = (props: WidgetEditorProps, queries: Queries): ReadonlyArray<Policy.Permission> =>
	!props.context.requiresSession
		? Policy.allPermissions
		: AsyncResult.isSuccess(queries.grants)
			? (queries.grants.value ?? [])
			: []

export type Status = "Loading" | "Ready" | "Missing"

/** The board as last read, or `null` until it answers or when it is gone. */
export const boardOf = (queries: Queries) =>
	AsyncResult.isSuccess(queries.board) ? queries.board.value : null

/** The stored widget the editor opened. */
export const widgetOf = (props: WidgetEditorProps, queries: Queries): Widget | null =>
	Option.getOrNull(Arr.findFirst(boardOf(queries)?.widgets ?? [], (widget) => widget.id === props.widgetId))

/** Loading until the editor is seeded; Missing without a board or widget. An open widget someone deletes stays open. */
export const statusOf = (props: WidgetEditorProps, model: WidgetEditorModel, queries: Queries): Status =>
	!AsyncResult.isSuccess(queries.board)
		? "Loading"
		: boardOf(queries) === null
			? "Missing"
			: model.state !== null
				? "Ready"
				: widgetOf(props, queries) === null
					? "Missing"
					: "Loading"
