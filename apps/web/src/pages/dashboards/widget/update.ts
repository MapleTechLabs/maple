/** The editor's update: seeding from the board, Apply, and leaving with or without the edits. */
import { toPanelType } from "../model/kit/chart-registry"
import type { EditorState } from "./editor-state"
import { LeavePage, Navigate, ShowToast } from "../../../app-requests"
import {
	backHref,
	canApply,
	isBlockingNavigation,
	isDirty,
	isSqlSource,
	seededFrom,
	widgetEditsOf,
	withSubmittedSaved,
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

const savedSql = (model: WidgetEditorModel): WidgetEditorModel["rawSql"] =>
	model.rawSql === null ? null : { ...model.rawSql, initial: model.rawSql.draft }

const savedPromql = (model: WidgetEditorModel): WidgetEditorModel["promql"] =>
	model.promql === null ? null : { ...model.promql, initial: model.promql.draft }

/** Apply: the edits land on the stored widget (a list first takes a fresh query id). */
export const apply = ($: $, listQueryId: string | null) => {
	const model = $.model
	if (model.isSaving || model.state === null || !canApply(model)) return model
	if (listQueryId === null && isEngineList(model, model.state)) return $.run(GenerateListQueryId.make({}))
	const edits = widgetEditsOf(model, listQueryId)
	if (edits === null) return model
	return $.evolve({
		isSaving: true,
		submitted: {
			widget: edits.edited,
			state: model.state,
			sourceMode: model.sourceMode,
			rawSql: model.rawSql?.draft ?? null,
			promql: model.promql?.draft ?? null,
		},
	}).run(
		SaveDashboardWidget.make({
			orgId: $.props.context.orgId,
			dashboardId: $.props.dashboardId,
			edits,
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
	// Edits made while the save was out are not in it: the editor stays open on them.
	CompletedSave: ($: $, { error }: { readonly error: string | null }) => {
		if (error !== null)
			return $.evolve({ isSaving: false, submitted: null }).run(
				ShowToast.make({
					type: "error",
					title: error,
					description: "",
					timeoutMs: null,
					action: null,
				}),
			)
		const saved = { ...withSubmittedSaved($.model), isSaving: false, submitted: null }
		return $.set(saved).run(
			isDirty(saved)
				? ShowToast.make({
						type: "success",
						title: "Widget saved",
						description: "Your changes since then aren't saved yet.",
					})
				: Navigate.make({ url: backHref($.props), isReplace: false }),
		)
	},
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

const unitsWith = ($: $, units: Readonly<Record<string, string>>) => ({ ...$.model.metricUnits, ...units })

/** The unit the opened widget names; a widget that has not arrived is treated as naming none yet. */
const storedUnitOf = ($: $): string | undefined => $.model.opened?.display.unit

export const update: Impl["update"] = {
	...shellUpdate,
	...editUpdate,
	...sourceUpdate,
	// The picker's page can name a picked metric's unit before or after the metric's own read does.
	ReceivedMetricOptions: ($, { options }) => {
		const units = unitsWith($, metricUnitsOf(options))
		const stored = storedUnitOf($)
		const model = withDeclaredUnits({ ...$.model, metricUnits: units }, stored, units)
		return $.set({
			...model,
			state:
				model.state === null
					? null
					: withDefaultMetric(model.state, options, units, stored, model.unitOrigin),
		})
	},
	ReceivedMetricUnits: ($, { units }) => {
		const known = unitsWith($, units)
		return $.set(withDeclaredUnits({ ...$.model, metricUnits: known }, storedUnitOf($), known))
	},
}
