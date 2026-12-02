import { DashboardDocument, TimeRangeSchema } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Schema } from "effect"
import { LookupNames } from "../../kit/autocomplete-lookups"
import { WhereFields } from "../../kit/where-field"
import * as Chart from "@maple/views/charts/chart"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { ThemeColors } from "@maple/views/charts/theme-colors"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { DashboardWidgetSearch } from "../../../route/search"
import * as Combobox from "@maple/views/ui/combobox"
import * as Dialog from "@maple/views/ui/dialog"
import * as Select from "@maple/views/ui/select"
import * as Tabs from "@maple/views/ui/tabs"
import * as Tooltip from "@maple/views/ui/tooltip"
import * as QueryPanel from "../../kit/query-builder/panel"
import * as TimeRangePicker from "../../kit/time-range-picker"
import { TableSort } from "../kit/tiles"
import { WidgetFailure, WidgetGate } from "../kit/widget-data"
import { EditorState } from "../../../native/pages/dashboards/widget/editor-state"
import { RawSqlState } from "../../../native/pages/dashboards/widget/raw-sql"
import { PromqlState } from "../../../native/pages/dashboards/widget/promql"
import { MetricKeysSchema } from "../../kit/query-builder/metrics-body"
import { MetricPageSchema } from "../../kit/query-builder/metric-options"
import { Suggestion } from "../../../native/pages/dashboards/widget/suggestions"

export const Status = Schema.Literals(["Loading", "Ready", "Missing"])
export type Status = typeof Status.Type

export const SourceMode = Schema.Literals(["builder", "rawSql", "promql"])
export type SourceMode = typeof SourceMode.Type

export const Model = Schema.Struct({
	dashboardId: Schema.String,
	widgetId: Schema.String,
	search: DashboardWidgetSearch,
	/** The viewer's permissions; empty until the session answers. */
	grants: Schema.Array(Policy.PermissionName),
	status: Status,
	document: Schema.NullOr(DashboardDocument),
	/** The editing state, seeded once from the stored widget. */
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
	gate: Schema.NullOr(WidgetGate),
	/** A stat preview's trend series, planned once the stat has its value. */
	sparkGate: Schema.NullOr(WidgetGate),
	sparklineChart: Chart.Model,
	requests: Schema.Record(Schema.String, KeyedSchema(Schema.Unknown, WidgetFailure)),
	/** Each query variable's option list at its default, by name. */
	variableOptions: Schema.Record(Schema.String, KeyedSchema(Schema.Array(Schema.String), WidgetFailure)),
	chart: Chart.Model,
	tableSort: TableSort,
	themeColors: Schema.NullOr(ThemeColors),
	chartRuntime: ChartRuntime,
	timePicker: TimeRangePicker.Model,
	/** The picker under Custom: the widget's own window. */
	rangePicker: TimeRangePicker.Model,
	sourceTabs: Tabs.Model,
	/** The rail's selects, by id: unit and comparison. */
	selects: Schema.Record(Schema.String, Select.Model),
	/** The query panels' selects, group-by chips and collapsed set. */
	queryPanels: QueryPanel.Model,
	/** The metric picker's search, read once a query reads metrics. */
	metricSearch: Schema.String,
	metricOptions: Schema.NullOr(Schema.Struct({ search: Schema.String, ...MetricPageSchema.fields })),
	metricRequested: Schema.NullOr(Schema.String),
	/** Each picked metric's attribute keys (`name::type`), the "by" choices. */
	metricKeys: Schema.Record(Schema.String, MetricKeysSchema),
	metricKeysRequested: Schema.Array(Schema.String),
	/** The lookups start once the query editor takes focus. */
	isAutocompleteActive: Schema.Boolean,
	autocomplete: Schema.Record(Schema.String, KeyedSchema(LookupNames, LoadFailure)),
	/** Event names, page paths and facets, by lookup. */
	suggestions: Schema.Record(Schema.String, KeyedSchema(Schema.Array(Suggestion), LoadFailure)),
	/** The step inputs' comboboxes, by id. */
	stepCombos: Schema.Record(Schema.String, Combobox.Model),
	/** The list, population and step filters' carets, lists and key values. */
	whereFields: WhereFields,
	/** The list column whose field input shows its suggestions. */
	listFieldFocus: Schema.NullOr(Schema.Number),
	/** The funnel or paths panel's own collapse toggle. */
	isProductPanelCollapsed: Schema.Boolean,
	breakdownAttribute: Schema.Struct({ isActive: Schema.Boolean, key: Schema.String }),
	/** The Raw SQL chips' description tooltip (one model, a trigger per chip). */
	sqlChipTooltip: Tooltip.Model,
	isSaving: Schema.Boolean,
	/** The unsaved-changes confirmation. */
	leaveDialog: Dialog.Model,
	/** Where the held navigation was going: Discard goes there (Cancel's is the dashboard). */
	pendingLeaveUrl: Schema.NullOr(Schema.String),
})
export type Model = typeof Model.Type
