/** The errors list's rows: the column header, a row and its skeleton. */
import { HStack, VStack } from "@maple/views/kit/Stack"
import { allowedTransitionsForAll, type ErrorIssueDocument, type ErrorIssueId } from "@maple/domain/http"
import { EMPTY_VALUE, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type { Html } from "effect/ui/html"
import { Checkbox } from "@maple/views/kit/Checkbox"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { ContextMenu } from "@maple/views/kit/ContextMenu"
import { type ContextMenuEntry, ContextMenuView } from "@maple/views/kit/ContextMenuView"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { ROW_LINK_LIFT, RowLink } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { formatExactCount } from "@maple/views/lib/locale"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { ErrorSignal } from "./model/kit/error-signal"
import { WORKFLOW_LABEL } from "../../kit/issue-workflow"
import { AppRoute, hrefOf } from "../../route"
import {
	SeverityPickerTrigger,
	SeverityReadout,
	StatePickerTrigger,
	StateReadout,
} from "../../kit/IssueTriage"
import { PICKER_HOTKEY, severityPickItems, statePickItems } from "../../kit/issue-pick-items"
import { QuickPick } from "../../kit/QuickPick"
import { WorkflowStateIcon } from "../../kit/WorkflowStateIcon"
import {
	formatLastSeen,
	hasActivity,
	headlineOf,
	SignalActivity,
	SignalSpark,
	type SparkWindow,
	sparkOf,
} from "./hub-signal"
import { ERRORS_WINDOW } from "./hub-data"
import { HubMessage, type PickerKind } from "./hub-messages"

type H = Html.H<HubMessage>

/** Lane geometry, shared by the header and the rows so the two cannot drift. */
export const LANE = {
	// Drawn only while rows are being selected; a list at rest starts at its text.
	select: "w-4 shrink-0",
	identity: "min-w-0 flex-1",
	// Investigation, comments, PRs, assignee: they end the second line, so the title keeps the width.
	// A phone has no room for them beside the service and type.
	activity: "ml-auto hidden shrink-0 items-center gap-2 pl-3 @lg/page:flex",
	volume: "hidden w-[52px] shrink-0 items-center justify-end gap-2 @lg/page:flex @2xl/page:w-36",
	spark: "hidden min-w-0 flex-1 @2xl/page:block",
	count: "w-[52px] shrink-0 text-right",
	lastSeen: "w-14 shrink-0 whitespace-nowrap",
} as const

const ROW_SHELL = "flex items-center gap-3 px-3"

export type HeaderSelection = "none" | "some" | "all"

/** The column labels, and the page-wide checkbox while rows are being selected. */
export const SignalHeader = (h: H, selection: HeaderSelection) =>
	h.div.class("h-7 border-b border-border-subtle bg-surface-sunken").children(
		Eyebrow(h, { as: "div", className: cn(ROW_SHELL, "h-full") }, [
			...(selection === "none"
				? []
				: [
						HStack(h, { as: "span", justify: "center", className: LANE.select }).children(
							Checkbox(h, {
								id: "errors-select-all",
								inputId: "errors-select-all-input",
								isChecked: selection === "all",
								isIndeterminate: selection === "some",
								onToggle: HubMessage.ToggledAllRows(),
								ariaLabel: selection === "all" ? "Deselect all errors" : "Select all errors",
							}),
						),
					]),
			h.span.class(LANE.identity).children("Issue"),
			h.span
				.class(LANE.volume)
				.children(
					h.span.class(LANE.spark).children("Trend · 24h"),
					h.span.class(LANE.count).children("Events"),
				),
			h.span.class(cn(LANE.lastSeen, "text-right")).children("Last seen"),
		]),
	)

const SKELETON_WIDTHS = ["72%", "48%", "61%", "39%", "55%", "44%"]

export const SignalRowSkeleton = (h: H, index: number) =>
	HStack(h, { className: cn(ROW_SHELL, "h-12") })
		.attrs({ "aria-hidden": "true" })
		.children(
			VStack(h, { as: "span", gap: "1.5", className: LANE.identity }).children(
				Skeleton(h, {
					className: "h-3.5",
					style: { width: SKELETON_WIDTHS[Num.remainder(index, 6)] ?? "72%" },
				}),
				Skeleton(h, {
					className: "h-3",
					style: { width: SKELETON_WIDTHS[Num.remainder(Num.sum(index, 3), 6)] ?? "48%" },
				}),
			),
			h.span
				.class(LANE.volume)
				.children(
					h.span.class(LANE.spark).children(Skeleton(h, { className: "h-4 w-full" })),
					h.span.class(LANE.count).children(Skeleton(h, { className: "ml-auto h-3 w-8" })),
				),
			HStack(h, { as: "span", justify: "end", align: "stretch", className: LANE.lastSeen }).children(
				Skeleton(h, { className: "h-3 w-7" }),
			),
		)

export type RowState = Readonly<{
	isSelected: boolean
	/** Anything on the page is selected: every row shows its checkbox for the sweep. */
	isSelecting: boolean
	isFocused: boolean
	timeZone: string
	nowMs: number
	sparkWindow: SparkWindow
	/** The window's counts answered: until then, or after a failure, no count is not "none". */
	isCounted: boolean
	/** The quick-pick open on this row, if any. */
	picker: PickerKind | null
	/** `error_issues:triage`: without it the row has no pickers, selection or triage menu entries. */
	canTriage: boolean
}>

/** The row: the picker's anchor while its lane is hidden. */
export const rowSelector = (id: string): string => `[data-issue-id="${id}"]`

/** What each top-level menu entry does, in entry order. */
export type RowAction =
	| "submenu"
	| "separator"
	| "severity"
	| "select"
	| "claim"
	| "release"
	| "open"
	| "copy-link"
	| "copy-id"
	| "copy-prompt"

/** Status, severity, claiming and selecting are triage: without it the menu opens and copies. */
export const rowActionsOf = (issue: ErrorIssueDocument, canTriage: boolean): ReadonlyArray<RowAction> => [
	...(canTriage
		? [
				"submenu" as const,
				"severity" as const,
				issue.leaseHolder === null ? ("claim" as const) : ("release" as const),
				"select" as const,
				"separator" as const,
			]
		: []),
	"open",
	"copy-link",
	"copy-id",
	...(issue.kind === "error" ? ["copy-prompt" as const] : []),
]

const ROW_ACTION_LABEL = {
	severity: "Change severity…",
	select: "Select",
	claim: "Claim",
	release: "Release",
	open: "Open in new tab",
	"copy-link": "Copy link",
	"copy-id": "Copy ID",
	"copy-prompt": "Copy agent prompt",
} satisfies Record<Exclude<RowAction, "submenu" | "separator">, string>

export const rowTargetsOf = (issue: ErrorIssueDocument) => allowedTransitionsForAll([issue.workflowState])

const rowMenuEntries = (
	h: H,
	issue: ErrorIssueDocument,
	{ canTriage, isSelected }: Pick<RowState, "canTriage" | "isSelected">,
): ReadonlyArray<ContextMenuEntry<HubMessage>> => {
	const targets = rowTargetsOf(issue)
	const current = issue.workflowState
	return Arr.map(rowActionsOf(issue, canTriage), (action): ContextMenuEntry<HubMessage> => {
		switch (action) {
			case "separator":
				return { _tag: "Separator" }
			case "submenu":
				return {
					_tag: "Submenu",
					content: [WorkflowStateIcon(h, current), h.span.children("Change status")],
					className: "w-56 p-1",
					entries: [
						{
							_tag: "Item",
							label: WORKFLOW_LABEL[current],
							isDisabled: true,
							content: [
								WorkflowStateIcon(h, current),
								h.span.class("flex-1").children(WORKFLOW_LABEL[current]),
								Icon(h, "CheckIcon", { className: "text-muted-foreground" }),
							],
						},
						...(targets.length === 0
							? [
									{
										_tag: "Item" as const,
										label: `No moves from ${WORKFLOW_LABEL[current]}`,
										isDisabled: true,
										content: [
											h.span
												.class("flex-1")
												.children("No moves from ", WORKFLOW_LABEL[current]),
										],
									},
								]
							: Arr.map(targets, (state) => ({
									_tag: "Item" as const,
									label: WORKFLOW_LABEL[state],
									content: [
										WorkflowStateIcon(h, state),
										h.span.class("flex-1").children(WORKFLOW_LABEL[state]),
									],
								}))),
					],
				}
			case "select":
				return { _tag: "Item", label: isSelected ? "Deselect" : ROW_ACTION_LABEL.select }
			default:
				return { _tag: "Item", label: ROW_ACTION_LABEL[action] }
		}
	})
}

const SeverityLane = (h: H, signal: ErrorSignal, state: RowState) =>
	state.picker === "severity"
		? QuickPick(h, {
				key: `severity-${signal.id}`,
				props: {
					id: `errors-picker-severity-${signal.id}`,
					items: severityPickItems,
					current: signal.severity ?? "none",
					placeholder: "Change severity…",
					hotkey: PICKER_HOTKEY.severity,
					label: "Severity",
					trigger: { _tag: "Severity", value: signal.severity },
					fallbackAnchorSelector: rowSelector(signal.id),
				},
				onEmit: (event) =>
					event._tag === "Picked"
						? HubMessage.PickedPickerValue({ value: event.value })
						: HubMessage.ClosedPicker(),
			})
		: SeverityPickerTrigger(h, signal.severity, { isOpen: false }).on(
				"click",
				HubMessage.ClickedPickerTrigger({ id: signal.id, kind: "severity" }),
			)

const StateLane = (h: H, signal: ErrorSignal, state: RowState) => {
	const current = signal.issue.workflowState
	return state.picker === "state"
		? QuickPick(h, {
				key: `state-${signal.id}`,
				props: {
					id: `errors-picker-state-${signal.id}`,
					items: statePickItems(current),
					current,
					placeholder: "Change status…",
					hotkey: PICKER_HOTKEY.state,
					label: "Status",
					trigger: { _tag: "State", current },
					fallbackAnchorSelector: rowSelector(signal.id),
				},
				onEmit: (event) =>
					event._tag === "Picked"
						? HubMessage.PickedPickerValue({ value: event.value })
						: HubMessage.ClosedPicker(),
			})
		: StatePickerTrigger(h, current, { isOpen: false }).on(
				"click",
				HubMessage.ClickedPickerTrigger({ id: signal.id, kind: "state" }),
			)
}

const RowCheckbox = (h: H, signal: ErrorSignal, state: RowState) =>
	Checkbox(h, {
		id: `errors-row-${signal.id}`,
		inputId: `errors-row-${signal.id}-input`,
		isChecked: state.isSelected,
		onToggle: HubMessage.ToggledRow({ id: signal.id }),
		ariaLabel: state.isSelected ? "Deselect this error" : "Select this error",
		// The lane takes the pointer (`MountRowSelect`); the box would toggle the row a second time.
		className: "pointer-events-none",
	})

/** "12 in the last 24 hours, surging · 340 all time". */
const volumeTitle = (signal: ErrorSignal, isSurging: boolean, isCounted: boolean): string =>
	signal.windowCount === null
		? `${isCounted ? "None in the last 24 hours · " : ""}${formatExactCount(signal.totalCount)} all time`
		: `${formatExactCount(signal.windowCount)} in the last 24 hours${isSurging ? ", surging" : ""} · ${formatExactCount(signal.totalCount)} all time`

const VolumeLane = (
	h: H,
	signal: ErrorSignal,
	dense: ReadonlyArray<number>,
	isSurging: boolean,
	label: string,
) =>
	h.span.class(LANE.volume).children(
		h.span.class(LANE.spark).children(h.lazy(SignalSpark, dense, signal, isSurging, label)),
		h.span.class(cn(LANE.count, typographyClass({ size: "xs", numeric: true }))).children(
			signal.windowCount === null
				? Typography(h, { tone: "faint" }).children(EMPTY_VALUE)
				: Typography(h, {
						weight: isSurging ? "medium" : undefined,
						tone: isSurging ? "error" : "muted",
					}).children(formatNumber(signal.windowCount)),
		),
	)

/** Status and severity, each only once somebody set it or its picker is open, then the service. */
const SecondLineLead = (h: H, signal: ErrorSignal, state: RowState) => {
	// Most open issues sit in Triage with no severity: a row says neither.
	const isStateShown = signal.issue.workflowState !== "triage" || state.picker === "state"
	const isSeverityShown = signal.severity !== null || state.picker === "severity"
	return [
		isStateShown
			? HStack(h, {
					as: "span",
					gap: "0",
					align: "center",
					className: cn("shrink-0", state.canTriage && ROW_LINK_LIFT),
				}).children(
					state.canTriage
						? StateLane(h, signal, state)
						: StateReadout(h, signal.issue.workflowState),
				)
			: null,
		isSeverityShown
			? HStack(h, {
					as: "span",
					justify: "center",
					className: cn("-mx-1 size-6 shrink-0", state.canTriage && ROW_LINK_LIFT),
				}).children(
					state.canTriage ? SeverityLane(h, signal, state) : SeverityReadout(h, signal.severity),
				)
			: null,
		ServiceLabel(h, {
			serviceName: signal.serviceName,
			dot: "sm",
			size: "xs",
			tone: "muted",
			// On a narrow page it shortens with the type, so the marks after them stay in the row.
			className: "flex min-w-0 max-w-44 @xl/page:shrink-0",
		}),
	]
}

/** An issue's page over the window the hub counts in, so the two agree. */
export const issueHref = (issueId: ErrorIssueId) =>
	hrefOf(AppRoute.ErrorIssue({ issueId, search: { timePreset: ERRORS_WINDOW } }))

/** The title's link covers the row; the checkbox, pickers and activity sit above it as siblings. */
export const SignalRow = (h: H, signal: ErrorSignal, state: RowState) => {
	const href = issueHref(signal.id)
	const { dense, isSurging, label } = sparkOf(signal, state.sparkWindow)
	const { title, detail } = headlineOf(signal)
	const row = SelectableRow(h, {
		isSelected: state.isSelected,
		isFocused: state.isFocused,
		className: cn(
			ROW_SHELL,
			"h-12 text-sm",
			"hover:bg-surface-sunken active:bg-surface-sunken data-focused:bg-surface-sunken",
			"data-selected:bg-primary-a2 data-selected:hover:bg-primary-a3 data-selected:active:bg-primary-a3",
		),
	})
		.attrs({
			"data-issue-id": signal.id,
			"data-selected": state.isSelected ? "true" : undefined,
		})
		.children(
			// Selection only feeds the bulk bar, so an analyst has none.
			state.canTriage && state.isSelecting
				? HStack(h, {
						as: "span",
						justify: "center",
						className: cn(LANE.select, ROW_LINK_LIFT, "self-stretch"),
					})
						.attrs({ "data-row-select": signal.id, role: "presentation" })
						.children(RowCheckbox(h, signal, state))
				: null,
			// Title over details: every row's text starts on the same two lines, whatever their lengths.
			VStack(h, { as: "span", gap: "0", className: LANE.identity }).children(
				RowLink(h, {
					href,
					className: cn(
						"block truncate",
						typographyClass({ weight: "medium", tone: "foreground" }),
					),
				})
					// It covers the row, so its tooltip carries what the row leaves out: the full type,
					// the whole message and the exact counts.
					.attr(
						"title",
						Arr.join(
							Arr.filter(
								[
									signal.issue.exceptionType,
									signal.detail,
									volumeTitle(signal, isSurging, state.isCounted),
								],
								(part) => part !== "",
							),
							"\n",
						),
					)
					.children(title),
				HStack(h, { as: "span", gap: "2", align: "center", className: "h-5 min-w-0" }).children(
					...SecondLineLead(h, signal, state),
					detail
						? // A line clamp, not `truncate`: the ellipsis follows the last glyph, never a space.
							Typography(h, {
								as: "span",
								size: "xs",
								tone: "subtle",
								className: "line-clamp-1 min-w-0 flex-auto break-all @xl/page:flex-1",
							}).children(detail)
						: null,
					// An untouched row keeps its whole second line.
					hasActivity(signal)
						? SignalActivity(h, signal, cn(LANE.activity, ROW_LINK_LIFT), (id) =>
								HubMessage.ClickedInvestigation({ id }),
							)
						: null,
				),
			),
			VolumeLane(h, signal, dense, isSurging, label),
			Timestamp(h, {
				value: signal.lastSeenAt,
				timeZone: state.timeZone,
				nowMs: state.nowMs,
				label: formatLastSeen(signal.lastSeenAt, state.timeZone, state.nowMs),
				className: typographyClass({
					size: "xs",
					tone: "muted",
					numeric: true,
					align: "right",
					className: LANE.lastSeen,
				}),
			}),
		)
	return ContextMenu(h, {
		key: `menu-${signal.id}`,
		props: { id: `errors-row-menu-${signal.id}` },
		onEmit: (event) => HubMessage.GotRowMenuEvent({ id: signal.id, event }),
		view: (menu) =>
			ContextMenuView(h, menu, {
				entries: rowMenuEntries(h, signal.issue, state),
				triggerClassName: "select-none",
				triggerContent: [row],
				className: "w-56 p-1",
			}),
	})
}
