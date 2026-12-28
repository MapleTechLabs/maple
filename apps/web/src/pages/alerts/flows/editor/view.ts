/** The alert flow editor's page: its header, toolbar, canvas and inspector, and its load states. */
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Badge, Kbd } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { InlineRenameInput } from "@maple/views/kit/InlineRenameInput"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography } from "@maple/views/kit/Typography"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { FLOW_NOT_FOUND_CODE, flowsHref } from "../../model/flows/data"
import {
	isDirty,
	isGraphChanged,
	lastRunMatchesGraph,
	problemsOf,
	type SaveBlock,
	saveBlock,
} from "../../model/flows/editor-derive"
import { isGraphComplete } from "../../model/flows/graph"
import { portLabel, SHADOW_MODE } from "../../model/flows/kinds"
import { denialReason } from "../../../../kit/session-grants"
import { DashboardPage } from "../../../../kit/DashboardPage"
import { DetailTitle } from "../../../../kit/DetailHeader"
import { ManagersOnlyPage } from "../../../../kit/FormSection"
import { ResourceNotFound } from "../../../../kit/ResourceNotFound"
import {
	canManage,
	type Context,
	editingIdOf,
	failedListsOf,
	isUnavailable,
	isBadIdOf,
	isReadyOf,
	isSessionLoaded,
	lastRunOf,
	mayEditOf,
	type Queries,
	sameDraft,
	stateOf,
	valueOf,
} from "./def"
import { FlowEditorMessage as Msg } from "./messages"
import type { FlowEditorModel } from "./model"
import { FlowCanvasView } from "./view-canvas"
import type { H } from "./view-fields"
import { Inspector, type InspectorView, VersionBadge } from "./view-inspector"

export const NAME_INPUT_ID = "alert-flow-name"
export const LEAVE_DIALOG_ID = "alert-flow-leave"
export const DELETE_DIALOG_ID = "alert-flow-delete"

const SAVE_HINT = {
	loading: "Loading the flow…",
	saving: "Saving…",
	unchanged: "No changes to save",
	empty: "Add a step first",
	unnamed: "Name the flow first",
	invalid: "Fix the problems first",
} as const satisfies Record<Exclude<SaveBlock, null>, string>

/** The breadcrumb's last entry: the flow's name once it is open. */
export const flowTitle = (model: FlowEditorModel): string => (isReadyOf(model) ? model.name : "Alert flow")

/** The editor itself is drawn (not a load, missing or no-access state): it has the inspector rail. */
export const hasEditor = ($: Context): boolean => {
	if (isBadIdOf($.props) || !isSessionLoaded($.props, $.queries.grants)) return false
	return editingIdOf($.props) === null ? canManage($.props, $.queries.grants) : $.model.isOpened
}

/** What a save in flight carries is on its way; edits made after it started still ask first. */
const isCarriedBySave = ($: Context): boolean =>
	$.model.isSaving && (editingIdOf($.props) === null || sameDraft($.model, $.model.pendingSave))

/** Leaving with unsaved edits asks first. */
export const isBlocking = ($: Context): boolean =>
	!isCarriedBySave($) &&
	!$.model.isDeleting &&
	$.model.isOpened &&
	canManage($.props, $.queries.grants) &&
	isDirty(stateOf($))

type EditorView = InspectorView

const TitleOf = (h: H, v: EditorView) =>
	v.model.isRenaming
		? InlineRenameInput(h, { isPageTitle: true, className: "w-full max-w-md" })
				.attrs({ id: NAME_INPUT_ID, "aria-label": "Flow name", autofocus: "" })
				.value(v.model.name)
				.on("input", ({ value }) => Msg.ChangedName({ value }))
				.on("blur", Msg.FinishedRename())
				.on(
					"keydown",
					({ key, composing }) =>
						!composing && (key === "Enter" || key === "Escape")
							? Msg.FinishedRename()
							: undefined,
					{
						preventDefault: true,
					},
				)
		: DetailTitle(h, {
				kind: [v.state.editingId === null ? "New alert flow" : "Alert flow"],
				title: [v.model.name],
				adornment: [
					...(v.mayEdit
						? [
								IconButton(h, { label: "Rename", size: "icon-xs", variant: "ghost-muted" }, [
									Icon(h, "PencilIcon"),
								]).on("click", Msg.ClickedRename()),
							]
						: []),
					...(v.model.saved === null ? [] : [VersionBadge(h, v.model.saved.version)]),
				],
			})

const saveLabel = (v: EditorView): string =>
	v.state.editingId === null
		? "Create flow"
		: v.model.saved !== null && isGraphChanged(v.model)
			? `Save v${Num.increment(v.model.saved.version)}`
			: "Save"

const HeaderActions = (h: H, v: EditorView) => {
	const block = saveBlock(v.state)
	return HStack(h, { gap: "3", wrap: true }).children(
		SegmentedSelect(h, {
			ariaLabel: "Mode",
			size: "sm",
			value: v.model.mode,
			isDisabled: !v.mayEdit,
			options: [
				{ value: SHADOW_MODE, label: "Shadow" },
				{ value: "live", label: "Live" },
			],
			onChange: (mode) => Msg.ChangedMode({ mode }),
		}),
		HStack(h, { gap: "2" }).children(
			...SwitchControl(h, {
				id: "alert-flow-enabled",
				inputId: "alert-flow-enabled-input",
				isChecked: v.model.enabled,
				isDisabled: !v.mayEdit,
				ariaLabel: "Enabled",
				onToggle: Msg.ToggledEnabled(),
			}),
			Typography(h, { size: "ui", tone: "muted" }).children("Enabled"),
		),
		v.mayEdit &&
			v.model.saved !== null &&
			IconButton(
				h,
				{
					label: "Delete flow",
					size: "icon-sm",
					variant: "ghost-muted",
					isDisabled: v.model.isSaving,
				},
				[Icon(h, "TrashIcon")],
			).on("click", Msg.ClickedDelete()),
		v.mayManage &&
			Button(
				h,
				{ size: "sm", isDisabled: block !== null && block !== "saving", isLoading: v.model.isSaving },
				[saveLabel(v)],
			)
				.attr("title", block === null ? undefined : SAVE_HINT[block])
				.on("click", Msg.ClickedSave()),
	)
}

/** One line for the replay: what the flow would have done against what its rules did alone. */
const backtestLine = (model: FlowEditorModel): string => {
	if (!isGraphComplete(model.graph)) return "Fill in every step first: the backtest replays the whole flow."
	if (model.backtestState === "loading") return "Replaying the last 7 days of checks…"
	const replay = model.backtest
	// The counts belong to the graph that was replayed: after an edit they clear until the new one lands.
	if (replay === null || model.backtestSeq !== model.validationSeq)
		return "The graph changed: replaying it to count again…"
	const notes = Arr.isReadonlyArrayNonEmpty(replay.notes) ? ` ${Arr.join(replay.notes, " ")}` : ""
	return `Last ${replay.days} days: ${replay.runs} ${replay.runs === 1 ? "run" : "runs"}, ${replay.incidents_opened} ${replay.incidents_opened === 1 ? "incident" : "incidents"} from this flow against ${replay.rule_incidents} from its rules alone. Counts show runs per step and edge.${notes}`
}

const lastRunLine = (v: EditorView): string => {
	const run = v.lastRun
	if (run === null) return v.isLastRunLoaded ? "This flow has not run yet" : "Loading the last run…"
	return lastRunMatchesGraph(v.state)
		? `The last run, ${portLabel(run.status)}: the steps it reached and the outputs it took are marked.`
		: `The last run, ${portLabel(run.status)}, ran on version ${run.version}; save or revert your edits to see its steps marked here.`
}

const OverlayNote = (h: H, v: EditorView) => {
	if (v.model.overlay === "edit") return false
	if (v.model.overlay === "last_run" && Arr.contains(v.failedLists, "lastRun"))
		return HStack(h, { gap: "2", align: "center" }).children(
			Typography(h, { size: "xs", tone: "warning", as: "p" }).children("Couldn't load the last run."),
			Button(h, { size: "sm", variant: "outline" }, ["Try again"]).on(
				"click",
				Msg.ClickedRetryList({ list: "lastRun" }),
			),
		)
	if (v.model.overlay === "backtest" && v.model.backtestState === "failed")
		return HStack(h, { gap: "2", align: "center" }).children(
			Typography(h, { size: "xs", tone: "warning", as: "p" }).children("The backtest could not run."),
			Button(h, { size: "sm", variant: "outline" }, ["Try again"]).on(
				"click",
				Msg.ChangedOverlay({ overlay: "backtest" }),
			),
		)
	return Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
		v.model.overlay === "backtest" ? backtestLine(v.model) : lastRunLine(v),
	)
}

const Toolbar = (h: H, v: EditorView) => {
	const errors = Arr.filter(v.problems, (problem) => problem.severity === "error").length
	const warnings = Num.subtract(v.problems.length, errors)
	return VStack(h, { gap: "2", className: "border-b border-border-subtle px-4 py-2.5" }).children(
		HStack(h, { gap: "3", justify: "between", wrap: true }).children(
			HStack(h, { gap: "2", wrap: true }).children(
				SegmentedSelect(h, {
					ariaLabel: "Overlay",
					size: "sm",
					value: v.model.overlay,
					options: [
						{ value: "edit", label: "Edit" },
						{ value: "last_run", label: "Last run", isDisabled: v.state.editingId === null },
						{ value: "backtest", label: "Backtest 7d" },
					],
					onChange: (overlay) => Msg.ChangedOverlay({ overlay }),
				}),
				v.model.overlay === "edit" &&
					v.mayEdit &&
					v.state.graph.nodes.length > 0 &&
					Button(h, { variant: "outline", size: "sm" }, [
						Icon(h, "PlusIcon"),
						"Add step",
						Kbd(h, "max-lg:hidden").children("N"),
					])
						.attr("aria-label", "Add step")
						.on("click", Msg.ClickedAddStep()),
			),
			HStack(h, { gap: "2" }).children(
				errors > 0 && Badge(h, { variant: "crit", size: "sm" }).children(`${errors} to fix`),
				warnings > 0 &&
					Badge(h, { variant: "warn", size: "sm" }).children(
						`${warnings} ${warnings === 1 ? "warning" : "warnings"}`,
					),
				// Below lg the canvas's own fit control does this job.
				Button(h, { variant: "ghost-muted", size: "xs", className: "max-lg:hidden" }, [
					Icon(h, "MaximizeIcon"),
					"Fit",
				])
					.attr("title", "Fit the whole flow (1). Press 0 to go back to a readable zoom.")
					.on("click", Msg.ClickedFitView()),
			),
		),
		!v.mayManage &&
			Alert(h, { variant: "info", size: "sm" }).children(
				Icon(h, "ShieldIcon"),
				AlertTitle(h).children("Your role can't change this"),
				AlertDescription(h).children(denialReason("alerts:manage")),
			),
		OverlayNote(h, v),
		v.model.notice !== null &&
			Typography(h, { size: "xs", tone: "warning", as: "p" }).children(v.model.notice),
		v.model.saveFailure !== null &&
			ErrorState(h, {
				failure: v.model.saveFailure,
				title: "Couldn't save the flow",
				variant: "inline",
			}),
	)
}

/** "Unsaved changes": a link or Back held while the draft has edits. */
const LeaveDialog = (h: H, model: FlowEditorModel) =>
	ConfirmDialog(h, {
		id: LEAVE_DIALOG_ID,
		open: model.isLeaveOpen,
		onClose: Msg.RequestedCloseLeaveDialog(),
		title: "Unsaved changes",
		description: "This flow has changes you have not saved. Leave without saving them?",
		cancelLabel: "Stay",
		confirmLabel: "Discard changes",
		onConfirm: Msg.ClickedDiscard(),
	})

const DeleteDialog = (h: H, model: FlowEditorModel) =>
	ConfirmDialog(h, {
		id: DELETE_DIALOG_ID,
		open: model.isDeleteOpen,
		onClose: Msg.RequestedCloseDeleteDialog(),
		title: `Delete ${model.saved?.name ?? "this flow"}?`,
		description:
			"Its runs stop, and a rule no other flow reads opens its own incidents again. An incident those runs still have open is resolved, and so is its status page incident.",
		children:
			model.deleteFailure === null
				? undefined
				: [
						ErrorState(h, {
							failure: model.deleteFailure,
							title: "Couldn't delete the flow",
							variant: "inline",
						}),
					],
		confirmLabel: "Delete flow",
		isPending: model.isDeleting,
		onConfirm: Msg.ClickedConfirmDelete(),
	})

/** One inspector at a time: beside the canvas at `lg`, a sheet below it, so its field ids stay unique. */
const Editor = (h: H, v: EditorView, props: Context["props"]) =>
	DashboardPage(
		h,
		{
			titleContent: TitleOf(h, v),
			actions: HeaderActions(h, v),
			width: "full",
			fill: true,
			rightPanel: Inspector(h, v),
			rightPanelWidth: "w-96",
			rails: {
				isSheet: props.media.isBelowLg,
				open: props.openRail === "right" || v.model.isInspectorOpen ? "right" : undefined,
				onClose: Msg.ClosedInspector(),
			},
		},
		[
			VStack(h, { gap: "0", className: "h-full min-h-0" }).children(
				Toolbar(h, v),
				h.div
					.class(
						v.state.graph.nodes.length === 0
							? "min-h-160 grow lg:min-h-0"
							: "min-h-96 grow lg:min-h-0",
					)
					.children(FlowCanvasView(h, v)),
			),
			LeaveDialog(h, v.model),
			DeleteDialog(h, v.model),
		],
	)

const NotFound = (h: H) =>
	DashboardPage(h, {}, [
		ResourceNotFound(h, {
			title: "This alert flow is unavailable",
			description: "It may have been deleted, or it belongs to a different organization.",
			back: { href: flowsHref(), label: "View flows" },
		}),
	])

const Loading = (h: H) =>
	DashboardPage(
		h,
		{
			titleContent: DetailTitle(h, {
				kind: ["Alert flow"],
				title: [Skeleton(h, { className: "h-6 w-48" })],
			}),
		},
		[Skeleton(h, { className: "h-96 w-full" })],
	)

const failureOf = (result: Queries["existing"]): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

export const FlowEditorView = (h: H, $: Context) => {
	const { props, queries, model } = $
	if (isBadIdOf(props)) return NotFound(h)
	if (!isSessionLoaded(props, queries.grants)) return Loading(h)
	const mayManage = canManage(props, queries.grants)
	const isEdit = editingIdOf(props) !== null
	// Nothing to read on a new flow: a viewer who cannot create one is told who can.
	if (!isEdit && !mayManage)
		return ManagersOnlyPage(h, {
			header: { title: "New alert flow", description: "" },
			permission: "alerts:manage",
			back: { href: flowsHref(), label: "View flows" },
		})
	if (isEdit && !model.isOpened) {
		const failure = failureOf(queries.existing)
		if (failure === null) return Loading(h)
		return failure.code === FLOW_NOT_FOUND_CODE
			? NotFound(h)
			: DashboardPage(h, {}, [
					ErrorState(h, { failure, title: "Couldn't load this flow", onRetry: Msg.ClickedRetry() }),
				])
	}
	const state = stateOf($)
	return Editor(
		h,
		{
			model,
			state,
			problems: problemsOf(state),
			lastRun: lastRunOf(queries.lastRun),
			isLastRunLoaded: AsyncResult.isSuccess(queries.lastRun),
			mayManage,
			mayEdit: mayEditOf($),
			rules: state.rules,
			isRulesUnavailable: isUnavailable(queries.rules),
			isDestinationsUnavailable: isUnavailable(queries.destinations),
			destinations: state.destinations,
			chains: state.chains,
			statusPages: valueOf(queries.statusPages),
			failedLists: failedListsOf(queries),
		},
		props,
	)
}
