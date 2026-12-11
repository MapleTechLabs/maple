// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The editor's update: seeding from the board, Apply, and leaving with or without the edits. */
import { Array as Arr } from "effect"
import { toPanelType } from "../model/kit/chart-registry"
import type { EditorState } from "./editor-state"
import { LeavePage, Navigate, ShowToast } from "../../../app-requests"
import {
	backHref,
	canApply,
	editedSourceOf,
	editedWidget,
	isBlockingNavigation,
	isSqlSource,
	seededFrom,
} from "./data"
import { widgetOf, WidgetEditorDef, type WidgetEditorModel } from "./def"
import { GenerateListQueryId, SaveDashboardWidget } from "./messages"
import { editUpdate } from "./update-edits"
import { sourceUpdate } from "./update-source"
import { metricUnitsOf } from "../../../kit/query-builder/metric-options"
import { withDeclaredUnits, withDefaultMetric } from "./metric-default"

type Impl = Parameters<typeof WidgetEditorDef.make>[0]
type Update = Extract<Impl["update"], { readonly ReadClock: unknown }>
export type $ = Parameters<Update["ReadClock"]>[0]

/** An engine list saves its lowered query under a fresh id. */
const isEngineList = (model: WidgetEditorModel, state: EditorState): boolean =>
	!isSqlSource(model) &&
	toPanelType(state.visualization, state.chartId) === "list" &&
	state.listDataSource !== "logs"

const withListQueryId = (state: EditorState, id: string | null): EditorState =>
	id === null
		? state
		: {
				...state,
				queries: Arr.map(state.queries, (query, index) => (index === 0 ? { ...query, id } : query)),
			}

const savedSql = (model: WidgetEditorModel): WidgetEditorModel["rawSql"] =>
	model.rawSql === null ? null : { ...model.rawSql, initial: model.rawSql.draft }

const savedPromql = (model: WidgetEditorModel): WidgetEditorModel["promql"] =>
	model.promql === null ? null : { ...model.promql, initial: model.promql.draft }

/** Apply: the edited widget replaces the stored one (a list first takes a fresh query id). */
export const apply = ($: $, listQueryId: string | null) => {
	const model = $.model
	const widget = widgetOf($.props, $.queries)
	if (model.isSaving || widget === null || model.state === null || !canApply(model)) return model
	if (listQueryId === null && isEngineList(model, model.state)) return $.run(GenerateListQueryId.make({}))
	return $.evolve({ isSaving: true }).run(
		SaveDashboardWidget.make({
			orgId: $.props.context.orgId,
			dashboardId: $.props.dashboardId,
			widget: editedWidget(
				widget,
				withListQueryId(model.state, listQueryId),
				editedSourceOf(model, "draft"),
				model.metricUnits,
			),
		}),
	)
}

/** Leaving with unsaved edits asks first; Discard then goes where the user was going. */
const leave = ($: $, url: string) =>
	isBlockingNavigation($.model)
		? $.evolve({ isLeaveOpen: true, pendingLeaveUrl: url })
		: $.run(Navigate.make({ url, isReplace: false }))

export const shellUpdate = {
	ReadClock: ($: $, { nowMs }: { readonly nowMs: number }) => $.evolve({ nowMs }),
	ReceivedBoard: ($: $, { document }: { readonly document: Parameters<typeof seededFrom>[1] | null }) => {
		const widget = widgetOf($.props, $.queries)
		return document === null || widget === null ? $.model : $.set(seededFrom($.model, document, widget))
	},
	MeasuredPreview: ($: $, { widthPx }: { readonly widthPx: number }) =>
		widthPx === $.model.previewWidth ? $.model : $.evolve({ previewWidth: widthPx }),
	ClickedApply: ($: $) => apply($, null),
	GeneratedListQueryId: ($: $, { id }: { readonly id: string }) => apply($, id),
	// What was saved is no longer an unsaved change, so the way back is not held.
	CompletedSave: ($: $, { error }: { readonly error: string | null }) =>
		error === null
			? $.evolve({
					isSaving: false,
					initial: $.model.state,
					initialSourceMode: $.model.sourceMode,
					rawSql: savedSql($.model),
					promql: savedPromql($.model),
				}).run(Navigate.make({ url: backHref($.props), isReplace: false }))
			: $.evolve({ isSaving: false }).run(
					ShowToast.make({
						type: "error",
						title: error,
						description: "",
						timeoutMs: null,
						action: null,
					}),
				),
	ClickedCancel: ($: $) => leave($, backHref($.props)),
	BlockedNavigation: ($: $, { url }: { readonly url: string }) =>
		$.evolve({ isLeaveOpen: true, pendingLeaveUrl: url }),
	ClosedLeaveDialog: ($: $) => $.evolve({ isLeaveOpen: false, pendingLeaveUrl: null }),
	ClickedDiscard: ($: $) =>
		$.evolve({
			isLeaveOpen: false,
			initial: $.model.state,
			sourceMode: $.model.initialSourceMode,
			rawSql: savedSql($.model),
			promql: savedPromql($.model),
		}).run(LeavePage.make({ url: $.model.pendingLeaveUrl ?? backHref($.props), isReplace: false })),
}

const unitsAfter = ($: $, units: Readonly<Record<string, string>>) => ({
	before: $.model.metricUnits,
	after: { ...$.model.metricUnits, ...units },
})

/** The unit the stored widget names; a widget that has not arrived is treated as naming none yet. */
const storedUnitOf = ($: $): string | undefined => widgetOf($.props, $.queries)?.display.unit

export const update: Impl["update"] = {
	...shellUpdate,
	...editUpdate,
	...sourceUpdate,
	// The picker's page can name a picked metric's unit before or after the metric's own read does.
	ReceivedMetricOptions: ($, { options }) => {
		const known = unitsAfter($, metricUnitsOf(options))
		const stored = storedUnitOf($)
		const model = withDeclaredUnits({ ...$.model, metricUnits: known.after }, stored, known)
		return $.set({
			...model,
			state: model.state === null ? null : withDefaultMetric(model.state, options, known.after, stored),
		})
	},
	ReceivedMetricUnits: ($, { units }) => {
		const known = unitsAfter($, units)
		return $.set(withDeclaredUnits({ ...$.model, metricUnits: known.after }, storedUnitOf($), known))
	},
}
