// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The errors list's rows: the column header, a row and its skeleton. */
import { HStack, VStack } from "@maple/views/kit/Stack"
import { allowedTransitionsForAll, type ErrorIssueDocument } from "@maple/domain/http"
import { EMPTY_VALUE, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type { Html } from "effect/ui/html"
import { Checkbox } from "@maple/views/kit/Checkbox"
import { LaneLink } from "@maple/views/kit/LaneLink"
import { ContextMenu } from "@maple/views/kit/ContextMenu"
import { type ContextMenuEntry, ContextMenuView } from "@maple/views/kit/ContextMenuView"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { formatExactCount } from "@maple/views/lib/locale"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, String as Str } from "effect"
import type { ErrorSignal } from "./model/kit/error-signal"
import { WORKFLOW_LABEL } from "../../kit/issue-workflow"
import { AppRoute, hrefOf } from "../../route"
import { ActorAvatar } from "../../kit/IssueActor"
import {
	SeverityPickerTrigger,
	SeverityReadout,
	StatePickerTrigger,
	StateReadout,
} from "../../kit/IssueTriage"
import { PICKER_HOTKEY, severityPickItems, statePickItems } from "../../kit/issue-pick-items"
import { QuickPick } from "../../kit/QuickPick"
import { WorkflowRingIcon } from "../../kit/WorkflowRing"
import {
	ACTIVITY_SLOT,
	formatLastSeen,
	GENERIC_TYPES,
	hasActivity,
	SignalActivity,
	SignalSpark,
	type SparkWindow,
	sparkOf,
} from "./hub-signal"
import { HubMessage, type PickerKind } from "./hub-messages"

type H = Html.H<HubMessage>

/** Lane geometry, shared by the header and the rows so the two cannot drift. */
export const LANE = {
	select: "w-4 shrink-0",
	severity: "w-6 shrink-0",
	identity: "min-w-0 flex-1",
	// Investigation, comments, PRs: a lane of its own so each mark lines up down the list.
	// Its own lane only once the row has room; narrower, the same slots end the message line.
	activity: "hidden shrink-0 items-center gap-2 @4xl/page:flex",
	activityInline: "ml-auto flex shrink-0 items-center gap-2 pl-3 @4xl/page:hidden",
	volume: "hidden w-[52px] shrink-0 items-center justify-end gap-2 @lg/page:flex @2xl/page:w-36",
	spark: "hidden min-w-0 flex-1 @2xl/page:block",
	count: "w-[52px] shrink-0 text-right",
	// Inset so the right-aligned Events count and the left-aligned Service read as two columns.
	service: "hidden w-28 shrink-0 pl-3 @xl/page:block",
	state: "hidden w-28 shrink-0 @3xl/page:block",
	actor: "w-5 shrink-0",
	// "26m" or "Nov 12" fits a phone's narrower lane; the header says "Seen" there.
	lastSeen: "w-14 shrink-0 whitespace-nowrap @lg/page:w-20",
} as const

const ROW_SHELL = "flex items-center gap-3 px-3"

export type HeaderSelection = "none" | "some" | "all"

/** The activity lane's slots, so the header and skeleton keep the rows' widths. */
const ActivityHeader = (h: H, label = "") =>
	h.span
		.class(LANE.activity)
		.children(
			h.span.class(cn(ACTIVITY_SLOT.investigation, "whitespace-nowrap")).children(label),
			h.span.class(ACTIVITY_SLOT.comments),
			h.span.class(ACTIVITY_SLOT.prs),
		)

/** The column labels; the select lane carries the page-wide checkbox once rows exist. */
export const SignalHeader = (h: H, selection: HeaderSelection | null) =>
	h.div.class("h-7 border-b border-border-subtle bg-surface-sunken").children(
		Eyebrow(h, { as: "div", className: cn(ROW_SHELL, "h-full") }, [
			HStack(h, { as: "span", justify: "center", className: LANE.select }).children(
				selection === null
					? []
					: Checkbox(h, {
							id: "errors-select-all",
							inputId: "errors-select-all-input",
							isChecked: selection === "all",
							isIndeterminate: selection === "some",
							onToggle: HubMessage.ToggledAllRows(),
							ariaLabel: selection === "all" ? "Deselect all errors" : "Select all errors",
						}),
			),
			h.span.class(LANE.severity),
			h.span.class(LANE.identity).children("Issue"),
			ActivityHeader(h, "Activity"),
			h.span
				.class(LANE.volume)
				.children(
					h.span.class(LANE.spark).children("Trend · 24h"),
					h.span.class(LANE.count).children("Events"),
				),
			h.span.class(LANE.service).children("Service"),
			h.span.class(LANE.state).children("Status"),
			// The avatar lane is narrower than its label: the label runs left into Status's spare width.
			HStack(h, {
				as: "span",
				justify: "end",
				align: "stretch",
				className: cn(LANE.actor, "whitespace-nowrap"),
			}).children(h.span.class("hidden @3xl/page:inline").children("Assignee")),
			h.span
				.class(cn(LANE.lastSeen, "text-right"))
				.children(
					h.span.class("@lg/page:hidden").children("Seen"),
					h.span.class("hidden @lg/page:inline").children("Last seen"),
				),
		]),
	)

const SKELETON_WIDTHS = ["72%", "48%", "61%", "39%", "55%", "44%"]

export const SignalRowSkeleton = (h: H, index: number) =>
	HStack(h, { className: cn(ROW_SHELL, "h-14") })
		.attrs({ "aria-hidden": "true" })
		.children(
			h.span.class(LANE.select),
			HStack(h, { as: "span", justify: "center", className: LANE.severity }).children(
				Skeleton(h, { className: "size-3.5 rounded-sm" }),
			),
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
			ActivityHeader(h),
			h.span
				.class(LANE.volume)
				.children(
					h.span.class(LANE.spark).children(Skeleton(h, { className: "h-4 w-full" })),
					h.span.class(LANE.count).children(Skeleton(h, { className: "ml-auto h-3 w-8" })),
				),
			h.span.class(LANE.service).children(Skeleton(h, { className: "h-3 w-16" })),
			h.span.class(LANE.state).children(Skeleton(h, { className: "h-3 w-20" })),
			h.span.class(LANE.actor).children(Skeleton(h, { className: "size-5 rounded-full" })),
			HStack(h, { as: "span", justify: "end", align: "stretch", className: LANE.lastSeen }).children(
				Skeleton(h, { className: "h-3 w-7" }),
			),
		)

export type RowState = Readonly<{
	isSelected: boolean
	/** Anything on the page is selected: the checkbox column stays visible for the sweep. */
	isSelecting: boolean
	isFocused: boolean
	timeZone: string
	nowMs: number
	sparkWindow: SparkWindow
	/** The quick-pick open on this row, if any. */
	picker: PickerKind | null
	/** `error_issues:triage`: without it the row has no checkbox, pickers or triage menu entries. */
	canTriage: boolean
}>

/** The row link: the picker's anchor while its lane is hidden. */
export const rowSelector = (id: string): string => `a[data-issue-id="${id}"]`

/** What each top-level menu entry does, in entry order. */
export type RowAction =
	| "submenu"
	| "separator"
	| "claim"
	| "release"
	| "open"
	| "copy-link"
	| "copy-id"
	| "copy-prompt"

/** Changing status, claiming and releasing are triage: without it the menu opens and copies. */
export const rowActionsOf = (issue: ErrorIssueDocument, canTriage: boolean): ReadonlyArray<RowAction> => [
	...(canTriage
		? [
				"submenu" as const,
				issue.leaseHolder === null ? ("claim" as const) : ("release" as const),
				"separator" as const,
			]
		: []),
	"open",
	"copy-link",
	"copy-id",
	...(issue.kind === "error" ? ["copy-prompt" as const] : []),
]

const ROW_ACTION_LABEL = {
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
	canTriage: boolean,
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
					content: [WorkflowRingIcon(h, current), h.span.children("Change status")],
					className: "w-56 p-1",
					entries: [
						{
							_tag: "Item",
							label: WORKFLOW_LABEL[current],
							isDisabled: true,
							content: [
								WorkflowRingIcon(h, current),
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
										WorkflowRingIcon(h, state),
										h.span.class("flex-1").children(WORKFLOW_LABEL[state]),
									],
								}))),
					],
				}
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
				{ preventDefault: "always" },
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
				{ preventDefault: "always" },
			)
}

const RowCheckbox = (h: H, signal: ErrorSignal, state: RowState) =>
	Checkbox(h, {
		id: `errors-row-${signal.id}`,
		inputId: `errors-row-${signal.id}-input`,
		isChecked: state.isSelected,
		onToggle: HubMessage.ToggledRow({ id: signal.id }),
		ariaLabel: state.isSelected ? "Deselect this error" : "Select this error",
		className: cn(
			"transition-opacity",
			state.isSelecting || state.isSelected
				? "opacity-100"
				: "opacity-0 group-hover/row:opacity-100 group-data-focused/row:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100",
		),
	})

const VolumeLane = (
	h: H,
	signal: ErrorSignal,
	dense: ReadonlyArray<number>,
	isSurging: boolean,
	label: string,
) =>
	h.span.class(LANE.volume).children(
		h.span.class(LANE.spark).children(h.lazy(SignalSpark, dense, signal, isSurging, label)),
		h.span
			.attrs({
				class: cn(LANE.count, typographyClass({ size: "xs", numeric: true })),
				title:
					signal.windowCount === null
						? `None in the last 24 hours · ${formatExactCount(signal.totalCount)} all time`
						: `${formatExactCount(signal.windowCount)} in the last 24 hours${isSurging ? ", surging" : ""} · ${formatExactCount(signal.totalCount)} all time`,
			})
			.children(
				signal.windowCount === null
					? Typography(h, { tone: "faint" }).children(EMPTY_VALUE)
					: Typography(h, {
							weight: isSurging ? "medium" : undefined,
							tone: isSurging ? "error" : "muted",
						}).children(formatNumber(signal.windowCount)),
			),
	)

/** The row is the link; the checkbox and pickers sit inside it, the context menu around it. */
export const SignalRow = (h: H, signal: ErrorSignal, state: RowState) => {
	const href = hrefOf(AppRoute.ErrorIssue({ issueId: signal.id, search: {} }))
	const { dense, isSurging, label } = sparkOf(signal, state.sparkWindow)
	const messageLine = Str.trim(Arr.headNonEmpty(Str.split("\n")(signal.detail)))
	const swap = GENERIC_TYPES.has(signal.title) && messageLine !== ""
	const rowTitle = swap ? messageLine : signal.title
	const rowDetail = swap ? signal.title : signal.detail
	const link = LaneLink(h, {
		href,
		isSelected: state.isSelected,
		className: cn(
			ROW_SHELL,
			"group/row h-14 text-sm",
			"hover:bg-surface-sunken active:bg-surface-sunken data-focused:bg-surface-sunken",
			"data-selected:bg-primary-a2 data-selected:hover:bg-primary-a3 data-selected:active:bg-primary-a3",
			"focus-visible:bg-surface-sunken focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
		),
	})
		.attrs({
			"data-focused": state.isFocused ? "true" : undefined,
			"data-issue-id": signal.id,
			"data-selected": state.isSelected ? "true" : undefined,
		})
		.children(
			HStack(h, { as: "span", justify: "center", className: LANE.select })
				// Selection only feeds the bulk bar: an analyst's lane is empty and selects nothing.
				.attrs({ "data-row-select": state.canTriage ? signal.id : undefined, role: "presentation" })
				.children(state.canTriage ? RowCheckbox(h, signal, state) : []),
			HStack(h, { as: "span", justify: "center", className: LANE.severity }).children(
				state.canTriage ? SeverityLane(h, signal, state) : SeverityReadout(h, signal.severity),
			),
			// Title over message: every row's text starts on the same two lines, whatever their lengths.
			VStack(h, { as: "span", gap: "0.5", className: LANE.identity }).children(
				TruncatedText(
					h,
					{
						text: swap ? signal.detail : rowTitle,
						className: typographyClass({ weight: "medium", tone: "foreground" }),
					},
					[rowTitle],
				),
				HStack(h, { as: "span", gap: "0", align: "center", className: "min-w-0" }).children(
					rowDetail
						? // A line clamp, not `truncate`: the ellipsis follows the last glyph, never a space.
							Typography(h, {
								as: "span",
								size: "xs",
								tone: "muted",
								className: "line-clamp-1 min-w-0 flex-1 break-all",
							})
								.attr("title", rowDetail)
								.children(rowDetail)
						: null,
					// Inline, an untouched row keeps its whole message line.
					hasActivity(signal)
						? SignalActivity(h, signal, LANE.activityInline, (id) =>
								HubMessage.ClickedInvestigation({ id }),
							)
						: null,
				),
			),
			SignalActivity(h, signal, LANE.activity, (id) => HubMessage.ClickedInvestigation({ id })),
			VolumeLane(h, signal, dense, isSurging, label),
			ServiceLabel(h, {
				serviceName: signal.serviceName,
				dot: "sm",
				size: "xs",
				tone: "muted",
				className: cn(LANE.service, "@xl/page:flex"),
			}),
			h.span
				.class(LANE.state)
				.children(
					state.canTriage
						? StateLane(h, signal, state)
						: StateReadout(h, signal.issue.workflowState),
				),
			h.span
				.class(LANE.actor)
				.children(signal.assignee === null ? [] : ActorAvatar(h, signal.assignee)),
			Timestamp(h, {
				value: signal.lastSeenAt,
				timeZone: state.timeZone,
				nowMs: state.nowMs,
				label: formatLastSeen(signal.lastSeenAt, state.timeZone, state.nowMs),
				className: cn(LANE.lastSeen, "text-right text-xs tabular-nums text-muted-foreground"),
			}),
		)
	return ContextMenu(h, {
		key: `menu-${signal.id}`,
		props: { id: `errors-row-menu-${signal.id}` },
		onEmit: (event) => HubMessage.GotRowMenuEvent({ id: signal.id, event }),
		view: (menu) =>
			ContextMenuView(h, menu, {
				entries: rowMenuEntries(h, signal.issue, state.canTriage),
				triggerClassName: "select-none",
				triggerContent: [link],
				className: "w-56 p-1",
			}),
	})
}
