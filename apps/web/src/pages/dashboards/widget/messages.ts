/** The widget editor's messages, and the Commands that answer with them. */
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { formatWarehouseDateTime } from "@maple/query-client/datetime"
import { discoverPromql } from "@maple/web-data/warehouse/promql-chart"
import type { WarehouseServices } from "@maple/web-data/warehouse/warehouse-services"
import { DashboardDocument, HEATMAP_SCALE_TYPES } from "@maple/domain/http"
import { Command, Component, UiSchema } from "effect/ui"
import {
	Number as Num,
	Array as Arr,
	Clock,
	Duration,
	Effect,
	Schema,
	String as Str,
	Option,
	Result,
} from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import type { OrgCollections } from "../../../data/collections/org-collections"
import {
	DashboardConflictError,
	type DocumentUpdater,
	errorMessageOf,
	mutateDashboard,
} from "../model/kit/store"
import { QueryChange } from "../../../kit/query-builder/change"
import { ProductEdit } from "./product-edit"
import { mergedWidget, WidgetEdits } from "./merge-edits"
import { LegendPosition, PointsMode } from "./editor-state"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { MetricOptionSchema } from "../../../kit/query-builder/metric-options"
import { LiveWidgetBoard } from "../../../queries/dashboard-widget"

export const FormulaTextField = Schema.Literals(["expression", "legend"])
export type FormulaTextField = typeof FormulaTextField.Type

export const GeneratedIdPurpose = Schema.Literals(["addQuery", "cloneQuery", "addFormula"])
export type GeneratedIdPurpose = typeof GeneratedIdPurpose.Type

export const WidgetEditorMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	/** The board as the live row reads it; `null` when there is no such board. */
	ReceivedBoard: { document: Schema.NullOr(DashboardDocument) },
	MeasuredPreview: { widthPx: Schema.Number },
	/** The metric list answered: the first metric fills any metrics query that has none. */
	ReceivedMetricOptions: { options: Schema.Array(MetricOptionSchema) },
	/** The picked metrics' declared units answered: a unit the editor inferred follows them. */
	ReceivedMetricUnits: { units: Schema.Record(Schema.String, Schema.String) },
	/** The preview's own window (never saved), and the Custom override's window. */
	PickedPreviewRange: { patch: TimeSearchPatch },
	PickedWidgetRange: { patch: TimeSearchPatch },
	ChangedSourceMode: { mode: Schema.String },
	/** A rail select's pick, by its id (unit, comparison, stat aggregate...). */
	PickedSelect: { id: Schema.String, value: Schema.String },
	/** A query panel's change, by query. */
	ChangedQuery: { queryId: Schema.String, change: QueryChange },
	PickedMetric: { queryId: Schema.String, value: Schema.String },
	ChangedMetricSearch: { search: Schema.String },
	ClickedCloneQuery: { queryId: Schema.String },
	ClickedRemoveQuery: { queryId: Schema.String },
	ClickedAddQuery: {},
	ClickedAddFormula: {},
	/** A fresh id for what was asked. */
	GeneratedId: { purpose: GeneratedIdPurpose, source: Schema.String, id: Schema.String },
	ToggledFormulaVisible: { formulaId: Schema.String },
	ChangedFormulaText: { formulaId: Schema.String, field: FormulaTextField, value: Schema.String },
	ClickedRemoveFormula: { formulaId: Schema.String },
	ClickedRunPreview: {},
	FocusedQueryEditor: {},
	ChangedTitle: { value: Schema.String },
	ChangedMarkdown: { value: Schema.String },
	ChangedDescription: { value: Schema.String },
	ChangedTimeRangeMode: { mode: Schema.Literals(["dashboard", "custom"]) },
	ClickedPanelType: { panel: Schema.String },
	ChangedStacked: { isStacked: Schema.Boolean },
	ChangedCurve: { curveType: Schema.Literals(["linear", "monotone"]) },
	ChangedPoints: { pointsMode: PointsMode },
	ChangedLegend: { legendPosition: LegendPosition },
	ToggledSeriesStats: {},
	ToggledExemplars: {},
	ClickedAddThreshold: {},
	ChangedThresholdValue: { index: Schema.Number, value: Schema.String },
	ChangedThresholdColor: { index: Schema.Number, color: Schema.String },
	ClickedRemoveThreshold: { index: Schema.Number },
	ToggledPercentChange: {},
	ChangedUnit: { unit: Schema.String },
	ToggledSparkline: {},
	ChangedGaugeBound: { bound: Schema.Literals(["min", "max"]), value: Schema.String },
	ChangedTableLimit: { value: Schema.String },
	ChangedStatValueField: { value: Schema.String },
	ChangedHeatmapScaleType: { scaleType: Schema.Literals(HEATMAP_SCALE_TYPES) },
	ChangedSql: { value: Schema.String },
	ChangedSqlBucket: { value: Schema.String },
	ClickedSqlToken: { token: Schema.String },
	CompletedInsertSqlToken: { sql: Schema.String, caret: Schema.Number },
	ToggledSqlCollapsed: {},
	ChangedPromql: { value: Schema.String },
	ChangedPromqlLegend: { value: Schema.String },
	ChangedPromqlMinStep: { value: Schema.String },
	/** The debounce after a keystroke ran out: the query is parsed if `seq` is still the latest edit. */
	ElapsedPromqlParseDelay: { seq: Schema.Number },
	/** The caret, read after an edit or a move; `opens` asks for the list (typing, Ctrl+Space). */
	GotPromqlCaret: { caret: Schema.Number, opens: Schema.Boolean },
	PressedPromqlKey: { key: Schema.String },
	ReleasedPromqlKey: { key: Schema.String },
	ClickedPromqlEditor: {},
	BlurredPromqlEditor: {},
	PickedPromqlSuggestion: { index: Schema.Number },
	CompletedFetchPromqlDiscovery: {
		key: Schema.String,
		result: Schema.Result(Schema.Array(Schema.String), LoadFailure),
	},
	/** The preview's request failed (its message) or answered (`null`). */
	ChangedPreviewFailure: { message: Schema.NullOr(Schema.String) },
	/** An edit of the list, funnel or paths panel. */
	ChangedProduct: { edit: ProductEdit },
	FocusedListField: { index: Schema.Number },
	BlurredListField: {},
	ToggledProductPanel: {},
	/** The key typed under the breakdown picker's "Attribute…" mode. */
	ChangedBreakdownAttribute: { value: Schema.String },
	ClickedApply: {},
	/** An engine list's lowered query takes a fresh id on Apply. */
	GeneratedListQueryId: { id: Schema.String },
	CompletedSave: { error: Schema.NullOr(Schema.String) },
	ClickedCancel: {},
	/** A navigation the guard held: ask first. */
	BlockedNavigation: { url: Schema.String },
	/** Stay (the dialog's Cancel, Escape or backdrop). */
	ClosedLeaveDialog: {},
	ClickedDiscard: {},
})
export type WidgetEditorMessage = typeof WidgetEditorMessage.Type
const Msg = WidgetEditorMessage

export const ReadWidgetEditorClock = Command.make("widgetEditor/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs })),
)

/** A fresh UUID for a new or cloned query, or a new formula. */
export class GenerateEditorId extends Command.Service<GenerateEditorId>()("widgetEditor/GenerateId", {
	args: { purpose: GeneratedIdPurpose, source: Schema.String },
	success: WidgetEditorMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			SecureRandom.SecureRandom,
			(random) =>
				({ purpose, source }) =>
					Effect.map(random.uuidV4(), (id) => Msg.GeneratedId({ purpose, source, id })),
		),
	)
}

/** A fresh UUID for an engine list's saved query. */
export class GenerateListQueryId extends Command.Service<GenerateListQueryId>()(
	"widgetEditor/GenerateListQueryId",
	{ args: {}, success: WidgetEditorMessage },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			SecureRandom.SecureRandom,
			(random) => () => Effect.map(random.uuidV4(), (id) => Msg.GeneratedListQueryId({ id })),
		),
	)
}

/** The edited widget over the board as it is now, or why the edits no longer fit it. */
const withEdits =
	(edits: WidgetEdits): DocumentUpdater =>
	(document, nowIso) => {
		const refused = (reason: string) =>
			new DashboardConflictError({
				message: `${reason} Your edits are still here, but not saved.`,
				rawId: document.id,
			})
		const id = edits.opened.id
		return Option.match(
			Arr.findFirst(document.widgets, (widget) => widget.id === id),
			{
				onNone: () => refused("Someone deleted this widget while you were editing it."),
				onSome: (current) =>
					Result.match(mergedWidget(edits, current), {
						onFailure: (field) =>
							refused(`Someone else changed this widget's ${field} while you were editing it.`),
						onSuccess: (merged) => ({
							...document,
							widgets: Arr.map(document.widgets, (widget) =>
								widget.id === id ? merged : widget,
							),
							updatedAt: nowIso,
						}),
					}),
			},
		)
	}

/** The edits land on the stored widget; the board is read again once they do. */
export class SaveDashboardWidget extends Command.Service<SaveDashboardWidget>()(
	"widgetEditor/SaveDashboardWidget",
	{
		args: { orgId: Schema.String, dashboardId: Schema.String, edits: WidgetEdits },
		success: WidgetEditorMessage,
		invalidates: ({ orgId, dashboardId }) => [LiveWidgetBoard.entry({ orgId, dashboardId })],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<OrgCollections>(),
			(context) =>
				({ orgId, dashboardId, edits }) =>
					mutateDashboard(orgId, dashboardId, withEdits(edits)).pipe(
						Effect.provideContext(context),
						Effect.match({
							onFailure: (error) => Msg.CompletedSave({ error: errorMessageOf(error) }),
							onSuccess: () => Msg.CompletedSave({ error: null }),
						}),
					),
		),
	)
}

export const SQL_TEXTAREA_ID = "widget-editor-sql"
export const PROMQL_TEXTAREA_ID = "widget-editor-promql"

/** The macro or variable chip inserted at the caret, replacing any selection. */
export const InsertSqlToken = Command.make(
	"widgetEditor/InsertSqlToken",
	{ args: { id: Schema.String, sql: Schema.String, token: Schema.String } },
	({ id, sql, token }) =>
		Effect.sync(() => {
			const element = document.getElementById(id)
			const textarea = element instanceof HTMLTextAreaElement ? element : null
			const start = textarea?.selectionStart ?? sql.length
			const end = textarea?.selectionEnd ?? start
			return Msg.CompletedInsertSqlToken({
				sql: `${Str.slice(0, start)(sql)}${token}${Str.slice(end)(sql)}`,
				caret: Num.sum(start, token.length),
			})
		}),
)

/** Editing continues after a chip or a pick: the caret lands after the inserted text. */
export const FocusCaret = Command.make(
	"widgetEditor/FocusCaret",
	{ args: { id: Schema.String, caret: Schema.Number } },
	({ id, caret }) =>
		Effect.sync(() => {
			const element = document.getElementById(id)
			if (element instanceof HTMLTextAreaElement) {
				element.focus()
				element.setSelectionRange(caret, caret)
			}
			return Component.noop
		}),
)

/** How long typing must pause before the query is parsed. */
const PARSE_DELAY = Duration.millis(250)

export const DelayPromqlParse = Command.make(
	"widgetEditor/DelayPromqlParse",
	{ args: { seq: Schema.Number } },
	({ seq }) => Effect.as(Effect.sleep(PARSE_DELAY), Msg.ElapsedPromqlParseDelay({ seq })),
)

/** The textarea's caret, read after the browser applied an edit or a move. */
export const ReadPromqlCaret = Command.make(
	"widgetEditor/ReadPromqlCaret",
	{ args: { id: Schema.String, opens: Schema.Boolean } },
	({ id, opens }) =>
		Effect.sync(() => {
			const element = document.getElementById(id)
			const caret = element instanceof HTMLTextAreaElement ? element.selectionStart : 0
			return Msg.GotPromqlCaret({ caret, opens })
		}),
)

/** The window names and values are discovered over. */
const DISCOVERY_WINDOW_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)

/** Label names or one label's values over the last 24 h, for the autocomplete. */
export class FetchPromqlDiscovery extends Command.Service<FetchPromqlDiscovery>()(
	"widgetEditor/FetchPromqlDiscovery",
	{
		args: {
			key: Schema.String,
			label: Schema.optionalKey(Schema.String),
			match: Schema.optionalKey(Schema.String),
			limit: Schema.Number,
		},
		success: WidgetEditorMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<WarehouseServices>(),
			(context) =>
				({ key, label, match, limit }) =>
					Effect.gen(function* () {
						const now = yield* Clock.currentTimeMillis
						return yield* discoverPromql({
							startTime: formatWarehouseDateTime(Num.subtract(now, DISCOVERY_WINDOW_MS)),
							endTime: formatWarehouseDateTime(now),
							...Option.match(Option.fromUndefinedOr(label), {
								onNone: () => undefined,
								onSome: (label) => ({ label }),
							}),
							...Option.match(Option.fromUndefinedOr(match), {
								onNone: () => undefined,
								onSome: (match) => ({ match }),
							}),
							limit,
						})
					}).pipe(
						Effect.mapError(toLoadFailure),
						Effect.result,
						Effect.map((result) => Msg.CompletedFetchPromqlDiscovery({ key, result })),
						Effect.provideContext(context),
					),
		),
	)
}
