/** The view's toolbar, title, widget-menu and write-result steps. */
import { DashboardRefreshIntervalSeconds, type DashboardDocument, type TimeRange } from "@maple/domain/http"
import { IsoDateTimeString } from "@maple/domain"
import { Number as Num, DateTime, Array as Arr, Option, Result, Schema, String as Str } from "effect"
import { behindToastContent } from "../model/kit/store"
import { moveTargetOf } from "./lib/move-target"
import { createAlertSearch } from "./lib/widget-actions"
import { valuesOf } from "./update-variables"
import { AppRoute, hrefOf } from "../../../route"
import { pickDashboardControlParams, timeRangeParams } from "../../../route/dashboard-controls"
import type { DashboardSearch } from "../../../route/search"
import { Navigate, ShowToast } from "../../../app-requests"
import type { NativeToast } from "../../../outbox"
import { documentOf, shownDocumentOf, type ViewDef, type ViewModel, writeGateOf } from "./def"
import { isSameTimeRange, viewerTimeRangeOf } from "./plan"
import * as Chart from "@maple/views/charts/chart"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import {
	AddBoardWidget,
	AutoLayoutBoard,
	CloneBoardWidget,
	DismissBoardImportReport,
	RemoveBoardWidget,
	SaveBoardRefreshInterval,
	SaveBoardTimeRange,
} from "./writes"
import { type HeldEdit, type UnsavedEdit, writeOfEdit } from "./unsaved-edit"
import { EditBoardSections, ExportBoard } from "./writes-more"
import { openEmbed, openShare } from "./update-share"
import { openHistory } from "./update-history"
import { ReadViewClock } from "./messages"
import type { TimeSearchPatch } from "../../../kit/TimeRangePicker"

type Variable = NonNullable<DashboardDocument["variables"]>[number]

type Impl = Parameters<typeof ViewDef.make>[0]
type Update = Extract<Impl["update"], { readonly ReadClock: unknown }>
type $ = Parameters<Update["ReadClock"]>[0]
type Search = typeof DashboardSearch.Type

const boardHref = ($: $, search: Search) =>
	hrefOf(
		AppRoute.Dashboard({
			dashboardId: AppRoute.Dashboard.fields.dashboardId.make($.props.dashboardId),
			search,
		}),
	)

const navigate = (url: string, isReplace = false) => Navigate.make({ url, isReplace })

const gateOf = ($: $) => writeGateOf($.props, $.model, $.queries)
const targetOf = ($: $) => ({ orgId: $.props.context.orgId, dashboardId: $.props.dashboardId })

/** The dialog closes on Save, so the edit is held until its write lands or a newer one of its kind. */
const saveEdit = (
	$: $,
	edit: UnsavedEdit,
	closed: Partial<Pick<ViewModel, "titleDraft" | "isTagEditorOpen" | "isVariablesOpen">>,
) => {
	const held: HeldEdit = { generation: $.model.nextEditGeneration, edit, isFailed: false }
	return $.evolve({
		...closed,
		unsavedEdits: [...Arr.filter($.model.unsavedEdits, (other) => other.edit._tag !== edit._tag), held],
		nextEditGeneration: Num.increment(held.generation),
	}).run(writeOfEdit(targetOf($), held))
}

/** Entering edit mode: the viewer controls survive, except a viewer's range (edit works on the board's). */
export const editModeHref = ($: $): string => {
	const { range: _range, from: _from, to: _to, ...kept } = pickDashboardControlParams($.props.search)
	return boardHref($, { ...kept, mode: "edit" })
}

const errorToast = (title: string, description = "") => ShowToast.make({ type: "error", title, description })

const decodeIso = Schema.decodeUnknownOption(IsoDateTimeString)

/** The picker's patch as a board range: a preset is relative, a custom window absolute. */
const timeRangeOfPatch = (patch: TimeSearchPatch): TimeRange | undefined => {
	if (patch.timePreset !== undefined) return { type: "relative", value: patch.timePreset }
	return Option.match(
		Option.all({ startTime: decodeIso(patch.startTime), endTime: decodeIso(patch.endTime) }),
		{
			onNone: () => undefined,
			onSome: ({ startTime, endTime }): TimeRange => ({ type: "absolute", startTime, endTime }),
		},
	)
}

/** Only an edit session saves a pick as the board's range; a viewer's pick stays in their URL. */
const pickTimeRange = ($: $, timeRange: TimeRange) => {
	const gate = gateOf($)
	const document = documentOf($.model, $.queries)
	const save =
		gate.isEditing && !isSameTimeRange(document?.timeRange ?? null, timeRange)
			? [SaveBoardTimeRange.make({ ...targetOf($), timeRange })]
			: []
	// Auto-refresh pauses while editing, so the clock can be as old as the session.
	if (gate.isEditing) return $.evolve({ clockRead: "Navigation" }).run(...save, ReadViewClock.make({}))
	if (isSameTimeRange(viewerTimeRangeOf($.props, false), timeRange)) return $.run(...save)
	const controls = { ...pickDashboardControlParams($.props.search), ...timeRangeParams(timeRange) }
	const search = $.props.search.mode === "edit" ? { ...controls, mode: "edit" as const } : controls
	// A new range plans on a fresh clock, as Foldkit read it on every range change.
	return $.evolve({ clockRead: "Navigation" }).run(
		...save,
		navigate(boardHref($, search), true),
		ReadViewClock.make({}),
	)
}

const decodeInterval = Schema.decodeUnknownOption(DashboardRefreshIntervalSeconds)

/** The cadence rides in `?refresh=` for this viewer; an edit session also saves it as the default. */
const pickRefresh = ($: $, refreshIntervalSeconds: DashboardRefreshIntervalSeconds) => {
	const controls = pickDashboardControlParams($.props.search)
	const search =
		$.props.search.mode === "edit"
			? { ...controls, mode: "edit" as const, refresh: refreshIntervalSeconds }
			: { ...controls, refresh: refreshIntervalSeconds }
	const save = gateOf($).isEditing
		? [SaveBoardRefreshInterval.make({ ...targetOf($), refreshIntervalSeconds })]
		: []
	return $.run(...save, navigate(boardHref($, search), true))
}

/** The variables manager opens on the saved variables, a fresh session per opening. */
export const openVariables = ($: $) =>
	documentOf($.model, $.queries) === null
		? $.model
		: $.evolve({ isVariablesOpen: true, variablesOpening: Num.increment($.model.variablesOpening) })

/** "More dashboard actions": layout and groups here; dialogs and history open in their own steps. */
const moreAction = ($: $, value: string) => {
	const isEditing = gateOf($).isEditing
	switch (value) {
		case "add-group":
			return isEditing
				? $.run(EditBoardSections.make({ ...targetOf($), edit: { _tag: "AddSection" } }))
				: $.model
		case "auto-layout":
			return isEditing ? $.run(AutoLayoutBoard.make(targetOf($))) : $.model
		case "tags":
			return isEditing && documentOf($.model, $.queries) !== null
				? $.evolve({
						isTagEditorOpen: true,
						tagEditorOpening: Num.increment($.model.tagEditorOpening),
					})
				: $.model
		case "variables":
			return isEditing ? openVariables($) : $.model
		case "history":
			return openHistory($)
		case "share":
			return openShare($)
		case "export":
			// A preview still loading has no snapshot yet; exporting now would export the live board.
			if ($.model.previewedVersionId !== null && shownDocumentOf($.model, $.queries) === null)
				return $.model
			return $.run(
				ExportBoard.make({
					...targetOf($),
					snapshot:
						$.model.previewedVersionId === null ? null : shownDocumentOf($.model, $.queries),
				}),
			)
		default:
			return $.model
	}
}

/** A widget menu pick: configure, clone, create alert, delete, or move to a group. */
const widgetAction = ($: $, widgetId: string, value: string) => {
	const isEditing = gateOf($).isEditing
	const target = { ...targetOf($), widgetId }
	const move = moveTargetOf(value)
	if (move !== undefined)
		return isEditing
			? $.run(
					EditBoardSections.make({
						...targetOf($),
						edit: { _tag: "MoveWidget", widgetId, target: move.target },
					}),
				)
			: $.model
	const widget = Arr.findFirst(documentOf($.model, $.queries)?.widgets ?? [], (w) => w.id === widgetId)
	switch (value) {
		case "expand":
			return $.evolve({ expandedWidgetId: widgetId })
		case "edit":
			return $.run(
				navigate(
					hrefOf(
						AppRoute.DashboardWidget({
							dashboardId: AppRoute.DashboardWidget.fields.dashboardId.make(
								$.props.dashboardId,
							),
							widgetId,
							search: pickDashboardControlParams($.props.search),
						}),
					),
				),
			)
		case "embed":
			return openEmbed($, widgetId)
		case "clone":
			return isEditing ? $.run(CloneBoardWidget.make(target)) : $.model
		case "delete":
			return Option.isNone(widget) || !isEditing
				? $.model
				: $.run(
						RemoveBoardWidget.make(target),
						ShowToast.make({
							type: "default",
							title: "Widget removed",
							description: "",
							timeoutMs: 6000,
							rootAction: {
								label: "Undo",
								action: {
									_tag: "RestoreDashboardWidgets",
									orgId: $.props.context.orgId,
									dashboardId: $.props.dashboardId,
									widgets: [widget.value],
								},
							},
						}),
					)
		case "alert":
			return Option.match(widget, {
				onNone: () => $.model,
				onSome: (found) =>
					$.run(
						navigate(
							hrefOf(
								AppRoute.AlertsCreate({
									search: createAlertSearch($.props.dashboardId, found, valuesOf($)),
								}),
							),
						),
					),
			})
		default:
			return $.model
	}
}

const isTitleEditable = ($: $) => {
	const gate = gateOf($)
	return gate.canEdit && !gate.isWriteBlocked
}

export const writeUpdate = {
	PickedTimeRange: ($: $, { patch }: { readonly patch: TimeSearchPatch }) => {
		const timeRange = timeRangeOfPatch(patch)
		return timeRange === undefined ? $.model : pickTimeRange($, timeRange)
	},
	GotLinkedCursor: ($: $, { message }: { readonly message: LinkedCursorMessage }) =>
		LinkedCursorMessage.match(message, {
			CompletedMountLinkedCursor: () => $.model,
			SelectedChartRange: ({ startMs, endMs }) => {
				if (gateOf($).isEditing || endMs <= startMs) return $.model
				return Option.match(
					Option.all({
						startTime: decodeIso(DateTime.formatIso(DateTime.makeUnsafe(startMs))),
						endTime: decodeIso(DateTime.formatIso(DateTime.makeUnsafe(endMs))),
					}),
					{
						onNone: () => $.model,
						onSome: ({ startTime, endTime }) =>
							pickTimeRange($, { type: "absolute", startTime, endTime }),
					},
				)
			},
		}),
	ClosedExpandedWidget: ($: $) => $.evolve({ expandedWidgetId: null }),
	PickedRefreshInterval: ($: $, { seconds }: { readonly seconds: number }) =>
		Option.match(decodeInterval(seconds), { onNone: () => $.model, onSome: (s) => pickRefresh($, s) }),
	ClickedToggleEdit: ($: $) =>
		$.run(
			navigate(
				gateOf($).isEditing
					? boardHref($, pickDashboardControlParams($.props.search))
					: editModeHref($),
			),
		),
	PickedMoreAction: ($: $, { value }: { readonly value: string }) => moreAction($, value),
	PickedWidgetAction: ($: $, { widgetId, value }: { readonly widgetId: string; readonly value: string }) =>
		widgetAction($, widgetId, value),
	ClickedTitle: ($: $) => {
		const document = documentOf($.model, $.queries)
		return document === null || !isTitleEditable($) ? $.model : $.evolve({ titleDraft: document.name })
	},
	ChangedTitleDraft: ($: $, { value }: { readonly value: string }) =>
		$.model.titleDraft === null ? $.model : $.evolve({ titleDraft: value }),
	SubmittedTitle: ($: $) => {
		const draft = $.model.titleDraft
		const document = documentOf($.model, $.queries)
		if (draft === null) return $.model
		const name = Str.trim(draft)
		const closed = $.evolve({ titleDraft: null })
		return name === "" || document === null || name === document.name || !isTitleEditable($)
			? closed
			: saveEdit($, { _tag: "Name", name }, { titleDraft: null })
	},
	CancelledTitle: ($: $) => $.evolve({ titleDraft: null }),
	// Not gated on a failed write, as Foldkit's: the editor closed on Save, and a success clears the banner.
	SavedTags: ($: $, { tags }: { readonly tags: ReadonlyArray<string> }) =>
		saveEdit($, { _tag: "Tags", tags }, { isTagEditorOpen: false }),
	ClosedTagEditor: ($: $) => $.evolve({ isTagEditorOpen: false }),
	// One write for the whole session; not gated on a failed write: a success clears the banner.
	SavedVariables: ($: $, { variables }: { readonly variables: ReadonlyArray<Variable> }) =>
		saveEdit($, { _tag: "Variables", variables }, { isVariablesOpen: false }),
	ClosedVariablesManager: ($: $) => $.evolve({ isVariablesOpen: false }),
	ToggledImportReport: ($: $) => $.evolve({ isImportReportOpen: !$.model.isImportReportOpen }),
	ClickedDismissImportReport: ($: $) =>
		gateOf($).isWriteBlocked
			? $.model
			: $.evolve({ isImportReportOpen: false }).run(DismissBoardImportReport.make(targetOf($))),
	// A failure turns editing off and closes the picker; a failed drop or a held edit keeps its banner.
	CompletedWrite: (
		$: $,
		{
			result,
			editGeneration,
			savedToast,
		}: {
			readonly result: Result.Result<"Synced" | "Behind", string>
			readonly editGeneration?: number
			readonly savedToast?: NativeToast
		},
	) =>
		Result.match(result, {
			// A save that a newer one of its field replaced lost nothing, so its failure is not shown.
			onFailure: (error) =>
				editGeneration !== undefined &&
				!Arr.some($.model.unsavedEdits, (held) => held.generation === editGeneration)
					? $.model
					: $.evolve({
							persistenceError: error,
							isPickerOpen: false,
							pickerTarget: null,
							unsavedEdits: Arr.map($.model.unsavedEdits, (held) =>
								held.generation === editGeneration ? { ...held, isFailed: true } : held,
							),
						}),
			onSuccess: (sync) => {
				const saved = savedToast === undefined ? [] : [ShowToast.make(savedToast)]
				const unsavedEdits = Arr.filter(
					$.model.unsavedEdits,
					(held) => held.generation !== editGeneration,
				)
				if (sync === "Behind")
					return $.evolve({ unsavedEdits }).run(ShowToast.make(behindToastContent), ...saved)
				const keepsBanner = $.model.layoutWrite?._tag === "Failed" || unsavedEdits.length > 0
				return $.evolve(
					keepsBanner ? { unsavedEdits } : { persistenceError: null, unsavedEdits },
				).run(...saved)
			},
		}),
	CompletedExport: ($: $, { error }: { readonly error: string | null }) =>
		error === null ? $.model : $.run(errorToast("Couldn't export the dashboard", error)),
}

/**
 * The dialog closes on the add, and an add from view mode carries the board into edit mode with
 * the viewer's controls.
 */
const addPicked = ($: $, pick: { readonly presetId: string | null; readonly chartId: string | null }) => {
	const closed = $.evolve({ isPickerOpen: false, pickerTarget: null })
	const gate = gateOf($)
	if (gate.isWriteBlocked)
		return closed.run(
			errorToast(
				"Dashboard editing is unavailable right now",
				"Reconnect to the dashboard store, then add the widget again.",
			),
		)
	const add = AddBoardWidget.make({ ...targetOf($), ...pick, target: $.model.pickerTarget })
	return gate.isEditing ? closed.run(add) : closed.run(add, navigate(editModeHref($)))
}

export const pickerUpdate = {
	ClickedAddWidget: ($: $) => $.evolve({ isPickerOpen: true, pickerTarget: null }),
	ClosedPicker: ($: $) => $.evolve({ isPickerOpen: false, pickerTarget: null }),
	PickedPickerTab: ($: $, { value }: { readonly value: string }) => $.evolve({ pickerTab: value }),
	ClickedWidgetPreset: ($: $, { presetId }: { readonly presetId: string }) =>
		addPicked($, { presetId, chartId: null }),
	ClickedChartStyle: ($: $, { chartId }: { readonly chartId: string }) =>
		addPicked($, { presetId: null, chartId }),
	GotPickerChartMessage: (
		$: $,
		{ slot, message }: { readonly slot: string; readonly message: Chart.Message },
	) =>
		$.evolve({
			pickerCharts: {
				...$.model.pickerCharts,
				[slot]: Chart.update($.model.pickerCharts[slot] ?? Chart.init(), message),
			},
		}),
}
