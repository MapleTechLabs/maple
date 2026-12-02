// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The widget editor's messages, and the Commands that answer with them. */
import { DashboardDocument, DashboardWidgetSchema, HEATMAP_SCALE_TYPES } from "@maple/domain/http"
import { Command, UiSchema } from "@effect/ui"
import { Array as Arr, Clock, Effect, Schema } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import type { OrgCollections } from "../../../../data/collections/org-collections"
import { errorMessageOf, mutateDashboard } from "../../../../page/dashboards/kit/store"
import { QueryChange } from "../../../../page/kit/query-builder/change"
import { LegendPosition, PointsMode } from "../../../../page/dashboards/widget/editor-state"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LiveWidgetBoard } from "../../../queries/dashboard-widget"

const MetricOption = Schema.Struct({
	value: Schema.String,
	label: Schema.String,
	isMonotonic: Schema.Boolean,
})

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
	ReceivedMetricOptions: { options: Schema.Array(MetricOption) },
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

/** The edited widget replaces the stored one; the board is read again once it lands. */
export class SaveDashboardWidget extends Command.Service<SaveDashboardWidget>()(
	"widgetEditor/SaveDashboardWidget",
	{
		args: { orgId: Schema.String, dashboardId: Schema.String, widget: DashboardWidgetSchema },
		success: WidgetEditorMessage,
		invalidates: ({ orgId, dashboardId }) => [LiveWidgetBoard.entry({ orgId, dashboardId })],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<OrgCollections>(),
			(context) =>
				({ orgId, dashboardId, widget }) =>
					mutateDashboard(orgId, dashboardId, (document, nowIso) => ({
						...document,
						widgets: Arr.map(document.widgets, (existing) =>
							existing.id === widget.id ? widget : existing,
						),
						updatedAt: nowIso,
					})).pipe(
						Effect.provideContext(context),
						Effect.match({
							onFailure: (error) => Msg.CompletedSave({ error: errorMessageOf(error) }),
							onSuccess: () => Msg.CompletedSave({ error: null }),
						}),
					),
		),
	)
}
