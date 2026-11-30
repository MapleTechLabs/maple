import { EMPTY_VALUE, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type { ErrorSignal } from "../kit/error-signal"
import type { Html, HtmlBuilder } from "foldkit/html"
import * as Checkbox from "@maple/views/ui/checkbox"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { skeleton } from "@maple/views/ui/skeleton"
import { AppRoute, hrefOf } from "../../../route"
import { truncatedText } from "@maple/views/ui/truncated-text"
import { serviceLabel } from "@maple/views/ui/service-label"
import { actorAvatar } from "../../kit/issue-actor"
import {
	PICKER_HOTKEY,
	type PickerKind,
	severityItems,
	severityPickerTrigger,
	severityReadout,
	stateItems,
	statePickerTrigger,
	stateReadout,
} from "../kit/pickers"
import * as QuickPick from "../kit/quick-pick"
import type * as ContextMenu from "@maple/views/ui/context-menu"
import * as ContextMenuView from "@maple/views/ui/context-menu-view"
import { Option, Array as Arr, String as Str } from "effect"
import { formatExactCount } from "@maple/views/lib/locale"
import { rowMenuEntries } from "./row-menu"
import { Message } from "./message"
import {
	ACTIVITY_SLOT,
	hasActivity,
	formatLastSeen,
	GENERIC_TYPES,
	signalActivity,
	signalSpark,
	type SparkWindow,
	sparkOf,
} from "./view-signal"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { hstackClass, vstackClass } from "@maple/views/ui/stack"
import { timestamp } from "@maple/views/ui/timestamp"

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

export const ROW_SHELL = "flex items-center gap-3 px-3"

export type HeaderSelection = "none" | "some" | "all"

type H = HtmlBuilder<Message>

/** The column labels; the select lane carries the page-wide checkbox once rows exist. */
export const signalHeader = (h: H, selection: HeaderSelection | null): Html =>
	h.div(
		[h.Class("h-7 border-b border-border-subtle bg-surface-sunken")],
		[signalHeaderLabels(h, selection)],
	)

const signalHeaderLabels = (h: H, selection: HeaderSelection | null): Html =>
	eyebrow(h, { as: "div", className: cn(ROW_SHELL, "h-full") }, [
		h.span(
			[h.Class(cn(LANE.select, "flex items-center justify-center"))],
			selection === null
				? []
				: Checkbox.view(h, {
						model: { isChecked: selection === "all" },
						toParentMessage: () => Message.ToggledAllRows(),
						id: "errors-select-all",
						inputId: "errors-select-all-input",
						isIndeterminate: selection === "some",
						ariaLabel: selection === "all" ? "Deselect all errors" : "Select all errors",
					}),
		),
		h.span([h.Class(LANE.severity)], []),
		h.span([h.Class(LANE.identity)], ["Issue"]),
		activityHeader(h, "Activity"),
		h.span(
			[h.Class(LANE.volume)],
			[h.span([h.Class(LANE.spark)], ["Trend · 24h"]), h.span([h.Class(LANE.count)], ["Events"])],
		),
		h.span([h.Class(LANE.service)], ["Service"]),
		h.span([h.Class(LANE.state)], ["Status"]),
		// The avatar lane is narrower than its label: the label runs left into Status's spare width,
		// so it only shows where that lane does.
		h.span(
			[h.Class(cn(LANE.actor, "flex justify-end whitespace-nowrap"))],
			[h.span([h.Class("hidden @3xl/page:inline")], ["Assignee"])],
		),
		h.span(
			[h.Class(cn(LANE.lastSeen, "text-right"))],
			[
				h.span([h.Class("@lg/page:hidden")], ["Seen"]),
				h.span([h.Class("hidden @lg/page:inline")], ["Last seen"]),
			],
		),
	])

/** The activity lane's slots, so the header and skeleton keep the rows' widths. */
const activityHeader = (h: H, label = ""): Html =>
	h.span(
		[h.Class(LANE.activity)],
		[
			h.span([h.Class(cn(ACTIVITY_SLOT.investigation, "whitespace-nowrap"))], [label]),
			h.span([h.Class(ACTIVITY_SLOT.comments)], []),
			h.span([h.Class(ACTIVITY_SLOT.prs)], []),
		],
	)

const SKELETON_WIDTHS = ["72%", "48%", "61%", "39%", "55%", "44%"]

export const signalRowSkeleton = (h: H, index: number): Html =>
	h.div(
		[h.Class(cn(ROW_SHELL, "h-14")), h.AriaHidden(true)],
		[
			h.span([h.Class(LANE.select)], []),
			h.span(
				[h.Class(cn(LANE.severity, "flex items-center justify-center"))],
				[skeleton(h, "size-3.5 rounded-sm")],
			),
			h.span(
				[h.Class(vstackClass({ gap: "1.5", className: LANE.identity }))],
				[
					skeleton(h, "h-3.5", { width: SKELETON_WIDTHS[index % 6] ?? "72%" }),
					skeleton(h, "h-3", { width: SKELETON_WIDTHS[(index + 3) % 6] ?? "48%" }),
				],
			),
			activityHeader(h),
			h.span(
				[h.Class(LANE.volume)],
				[
					h.span([h.Class(LANE.spark)], [skeleton(h, "h-4 w-full")]),
					h.span([h.Class(LANE.count)], [skeleton(h, "ml-auto h-3 w-8")]),
				],
			),
			h.span([h.Class(LANE.service)], [skeleton(h, "h-3 w-16")]),
			h.span([h.Class(LANE.state)], [skeleton(h, "h-3 w-20")]),
			h.span([h.Class(LANE.actor)], [skeleton(h, "size-5 rounded-full")]),
			h.span([h.Class(cn(LANE.lastSeen, "flex justify-end"))], [skeleton(h, "h-3 w-7")]),
		],
	)

export type RowState = Readonly<{
	isSelected: boolean
	/** Anything on the page is selected: the checkbox column stays visible for the sweep. */
	isSelecting: boolean
	isFocused: boolean
	timeZone: string
	nowMs: number
	sparkWindow: SparkWindow
	picker: Readonly<{ kind: PickerKind; quickPick: QuickPick.Model }> | null
	/** The right-click menu, when this row was the last one pressed. */
	rowMenu: ContextMenu.Model | null
	/** `error_issues:triage`: without it the row has no checkbox, pickers or triage menu entries. */
	canTriage: boolean
}>

/** The row is the link; the checkbox and pickers sit inside it. */
export const signalRow = (h: H, signal: ErrorSignal, state: RowState): Html => {
	const href = hrefOf(AppRoute.ErrorIssue({ issueId: signal.id, search: {} }))
	const { dense, isSurging, label } = sparkOf(signal, state.sparkWindow)
	const messageLine = Str.trim(Arr.headNonEmpty(Str.split("\n")(signal.detail)))
	const swap = GENERIC_TYPES.has(signal.title) && messageLine !== ""
	const rowTitle = swap ? messageLine : signal.title
	const rowDetail = swap ? signal.title : signal.detail
	return rowMenuTrigger(h, signal, state, [
		h.a(
			[
				h.Class(
					cn(
						ROW_SHELL,
						"group/row h-14 text-sm",
						"hover:bg-surface-sunken active:bg-surface-sunken data-focused:bg-surface-sunken",
						"data-selected:bg-primary-a2 data-selected:hover:bg-primary-a3 data-selected:active:bg-primary-a3",
						"focus-visible:bg-surface-sunken focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
					),
				),
				...(state.isFocused ? [h.DataAttribute("focused", "true")] : []),
				h.DataAttribute("issue-id", signal.id),
				...(state.isSelected ? [h.DataAttribute("selected", "true")] : []),
				h.Href(href),
				h.OnMouseEnter(Message.HoveredRow({ id: signal.id })),
			],
			[
				h.span(
					[
						h.Class(cn(LANE.select, "flex items-center justify-center")),
						// Selection only feeds the bulk bar: an analyst's lane is empty and selects nothing.
						...(state.canTriage ? [h.DataAttribute("row-select", signal.id)] : []),
						h.Role("presentation"),
					],
					state.canTriage ? rowCheckbox(h, signal, state) : [],
				),
				h.span(
					[h.Class(cn(LANE.severity, "flex items-center justify-center"))],
					[
						state.canTriage
							? severityPicker(h, signal, state)
							: severityReadout(h, signal.severity),
					],
				),
				// Title over message: every row's text starts on the same two lines, whatever their lengths.
				h.span(
					[h.Class(vstackClass({ gap: "0.5", className: LANE.identity }))],
					[
						truncatedText(
							h,
							{
								text: swap ? signal.detail : rowTitle,
								className: typographyClass({ weight: "medium", tone: "foreground" }),
							},
							[rowTitle],
						),
						h.span(
							[h.Class(hstackClass({ gap: "0", align: "center", className: "min-w-0" }))],
							[
								...(rowDetail
									? [
											// A line clamp, not `truncate`: the ellipsis follows the last glyph, never a space.
											typography(
												h,
												{
													as: "span",
													size: "xs",
													tone: "muted",
													className: "line-clamp-1 min-w-0 flex-1 break-all",
													attributes: [h.Title(rowDetail)],
												},
												[rowDetail],
											),
										]
									: []),
								// Inline, an untouched row keeps its whole message line.
								...(hasActivity(signal)
									? [signalActivity(h, signal, LANE.activityInline)]
									: []),
							],
						),
					],
				),
				signalActivity(h, signal, LANE.activity),
				volumeLane(h, signal, dense, isSurging, label),
				...trailingLanes(h, signal, state),
			],
		),
	])
}

const rowCheckbox = (h: H, signal: ErrorSignal, state: RowState): ReadonlyArray<Html> =>
	Checkbox.view(h, {
		model: { isChecked: state.isSelected },
		toParentMessage: () => Message.ToggledRow({ id: signal.id }),
		id: `errors-row-${signal.id}`,
		inputId: `errors-row-${signal.id}-input`,
		ariaLabel: state.isSelected ? "Deselect this error" : "Select this error",
		className: cn(
			"transition-opacity",
			state.isSelecting || state.isSelected
				? "opacity-100"
				: "opacity-0 group-hover/row:opacity-100 group-data-focused/row:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100",
		),
	})

/** The context menu's trigger around the row; only the row last pressed carries the menu itself. */
const rowMenuTrigger = (h: H, signal: ErrorSignal, state: RowState, children: ReadonlyArray<Html>): Html =>
	state.rowMenu === null
		? ContextMenuView.idleTrigger(
				h,
				{
					className: "select-none",
					attributes: [
						h.OnPointerDown((_type, _button, _sx, _sy, _t, clientX, clientY) =>
							Option.some(
								Message.PressedRowPointer({
									id: signal.id,
									point: { x: clientX, y: clientY },
								}),
							),
						),
						h.OnContextMenu(Message.OpenedRowMenu({ id: signal.id })),
					],
				},
				children,
			)
		: h.submodel({
				slotId: state.rowMenu.id,
				model: state.rowMenu,
				view: ContextMenuView.view,
				toParentMessage: (message) => Message.GotRowMenuMessage({ message }),
				viewInputs: {
					entries: rowMenuEntries(h, signal.issue, state.canTriage),
					triggerClassName: "select-none",
					triggerContent: [],
					toTriggerContent: () => children,
					className: "w-56 p-1",
				},
			})

const volumeLane = (
	h: H,
	signal: ErrorSignal,
	dense: ReadonlyArray<number>,
	isSurging: boolean,
	label: string,
): Html =>
	h.span(
		[h.Class(LANE.volume)],
		[
			h.span([h.Class(LANE.spark)], [signalSpark(h, dense, signal, isSurging, label)]),
			h.span(
				[
					h.Class(cn(LANE.count, typographyClass({ size: "xs", numeric: true }))),
					h.Title(
						signal.windowCount === null
							? `None in the last 24 hours · ${formatExactCount(signal.totalCount)} all time`
							: `${formatExactCount(signal.windowCount)} in the last 24 hours${isSurging ? ", surging" : ""} · ${formatExactCount(signal.totalCount)} all time`,
					),
				],
				[
					signal.windowCount === null
						? typography(h, { tone: "faint" }, [EMPTY_VALUE])
						: h.span(
								[
									h.Class(
										isSurging
											? "font-medium text-severity-error"
											: "text-muted-foreground",
									),
								],
								[formatNumber(signal.windowCount)],
							),
				],
			),
		],
	)

const trailingLanes = (h: H, signal: ErrorSignal, state: RowState): ReadonlyArray<Html> => [
	serviceLabel(h, {
		serviceName: signal.serviceName,
		dot: "sm",
		size: "xs",
		tone: "muted",
		className: cn(LANE.service, "@xl/page:flex"),
	}),
	h.span(
		[h.Class(LANE.state)],
		[state.canTriage ? statePicker(h, signal, state) : stateReadout(h, signal.issue.workflowState)],
	),
	h.span([h.Class(LANE.actor)], signal.assignee === null ? [] : [actorAvatar(h, signal.assignee)]),
	timestamp(h, {
		value: signal.lastSeenAt,
		timeZone: state.timeZone,
		nowMs: state.nowMs,
		label: formatLastSeen(signal.lastSeenAt, state.timeZone, state.nowMs),
		className: cn(LANE.lastSeen, "text-right text-xs tabular-nums text-muted-foreground"),
	}),
]

const pickerMessage = (message: QuickPick.Message) => Message.GotPickerMessage({ message })

/** The row link: the picker's anchor while its lane is hidden. */
export const rowSelector = (id: string): string => `a[data-issue-id="${id}"]`

const severityPicker = (h: H, signal: ErrorSignal, state: RowState): Html =>
	state.picker?.kind === "severity"
		? QuickPick.view(h, {
				model: state.picker.quickPick,
				items: severityItems(h),
				current: signal.severity ?? "none",
				placeholder: "Change severity…",
				hotkey: PICKER_HOTKEY.severity,
				label: "Severity",
				toMessage: pickerMessage,
				fallbackAnchorSelector: rowSelector(signal.id),
				trigger: (attributes) =>
					severityPickerTrigger(h, signal.severity, undefined, { isOpen: true, attributes }),
				toView: (parts) => h.span([h.Class("contents")], parts),
			})
		: severityPickerTrigger(h, signal.severity, undefined, {
				isOpen: false,
				onClick: Message.ClickedPickerTrigger({ id: signal.id, kind: "severity" }),
			})

const statePicker = (h: H, signal: ErrorSignal, state: RowState): Html => {
	const current = signal.issue.workflowState
	return state.picker?.kind === "state"
		? QuickPick.view(h, {
				model: state.picker.quickPick,
				items: stateItems(h, current),
				current,
				placeholder: "Change status…",
				hotkey: PICKER_HOTKEY.state,
				label: "Status",
				toMessage: pickerMessage,
				fallbackAnchorSelector: rowSelector(signal.id),
				trigger: (attributes) =>
					statePickerTrigger(h, current, undefined, { isOpen: true, attributes }),
				toView: (parts) => h.span([h.Class("contents")], parts),
			})
		: statePickerTrigger(h, current, undefined, {
				isOpen: false,
				onClick: Message.ClickedPickerTrigger({ id: signal.id, kind: "state" }),
			})
}
