// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { getSeverityInk } from "@maple/ui/lib/severity"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import { ROW_LINE_CHARS, ROW_WRAPPED_CHARS, textWindow } from "../../lib/display-text"
import { badgeVariants } from "../../ui/badge.styles"
import { buttonVariants } from "../../ui/button.styles"
import type { CopyStatus } from "../../ui/copy-button.helpers"
import { rowSelectedClass } from "../../ui/list-row.styles"
import type { LogChip, LogRowView, PinnedCell } from "../../ui/logs/log-row-view"
import { CHIP_CLASS, CHIP_KEY_TONE_CLASSES, CHIP_TONE_CLASSES } from "../../ui/logs/styles.helpers"
import type { Density } from "../../ui/logs/viewer"
import type { AttributesPanelEvents } from "../attributes/AttributesPanel"
import { Icon } from "../Icon"
import { styleText } from "../style-text"
import { timestampTrigger } from "../TooltipTrigger"
import { HighlightedText } from "./Highlight"
import { LogRowExpanded } from "./LogRowExpanded"

// One virtualized log row in the stream (Effect UI), as `../../ui/logs/log-row` draws it, placed
// at its offset. Effect UI gives an event to the innermost element with a handler for it, so the
// row's own controls take `keydown` (and ignore it) to keep Enter and Space on the row itself.

export { COMPACT_ROW_HEIGHT } from "../../ui/logs/log-row.helpers"

/** The handlers a row raises, so the row view stays independent of the stream's messages. */
export interface RowEvents<M> {
	readonly clickedRow: (index: number) => M
	readonly clickedExpand: (index: number) => M
	readonly clickedCopyMessage: (index: number) => M
	readonly clickedCopyLink: (index: number) => M
	readonly enteredChip: (index: number, key: string) => M
	readonly leftChip: (index: number, key: string) => M
	readonly focusedChip: (index: number, key: string) => M
	readonly blurredChip: (index: number, key: string) => M
	readonly clickedChip: (index: number, key: string) => M
	readonly pressedChipEscape: (index: number, key: string) => M
	readonly clickedDetails: (index: number) => M
	readonly clickedCopyJson: (index: number) => M
	readonly choseAttributeFilter: (index: number, event: AttributesPanelEvents) => M
}

/** Per-row state. */
export interface RowState {
	readonly isFocused: boolean
	readonly isExpanded: boolean
	readonly isSelected: boolean
	readonly wrap: boolean
	readonly density: Density
	readonly highlight: string | undefined
	/** The expanded body's attributes panel id (it keys the panel's instance). */
	readonly panelId: string
	readonly jsonStatus: CopyStatus
	readonly canFilter: boolean
}

/** Left-edge rail (and, for errors, a tint) so a scan down the stream stops on what is wrong. */
const SEVERITY_ROW = new Map([
	["FATAL", "before:bg-severity-fatal bg-severity-fatal/[0.14]"],
	["CRITICAL", "before:bg-severity-fatal bg-severity-fatal/[0.14]"],
	["ERROR", "before:bg-severity-error bg-severity-error/[0.05]"],
	["WARN", "before:bg-severity-warn"],
	["WARNING", "before:bg-severity-warn"],
])
const QUIET_SEVERITIES = new Set(["DEBUG", "TRACE"])
// Fatal reads one step past error: a filled label, not just a red word.
const FILLED_SEVERITIES = new Set(["FATAL", "CRITICAL"])
const PINNED_COL_WIDTH = "150px"
/** Chips past this would only squeeze the ones before them; a "+N" mark counts the rest. */
const ROW_CHIP_LIMIT = 2

const ROW_CLASS =
	"hover:bg-surface-sunken active:bg-surface-sunken data-[expanded]:bg-surface-sunken data-[focused]:bg-surface-strong data-[focused]:ring-1 data-[focused]:ring-ring data-[focused]:ring-inset focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
const EXPAND_BUTTON_CLASS =
	"relative -mr-1.5 pointer-coarse:mr-1.5 shrink-0 flex h-4 items-center justify-center w-4 text-foreground-faint after:absolute after:-inset-1.5 pointer-coarse:after:inset-auto pointer-coarse:after:top-1/2 pointer-coarse:after:-left-3 pointer-coarse:after:-translate-y-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 group-hover/row:text-muted-foreground hover:text-foreground active:text-foreground cursor-pointer focus-visible:outline-none focus-visible:text-foreground"
const ROW_ACTION_CLASS =
	"relative inline-flex size-5 items-center justify-center rounded-sm text-3xs text-muted-foreground after:absolute after:-inset-1 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-surface-strong active:bg-surface-strong hover:text-foreground active:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
const ACTIONS_CLASS =
	"absolute right-0 hidden items-center gap-0.5 rounded-md border border-border bg-background p-0.5 group-hover/row:flex group-data-[focused]/row:flex group-focus-within/row:flex"
const ICON_BUTTON_CLASS = cn(
	buttonVariants({
		className: "text-muted-foreground hover:text-foreground active:text-foreground",
		size: "icon-xs",
		variant: "ghost",
	}),
)
const META_BADGE_CLASS = cn(badgeVariants({ mono: false, pill: false, size: "xs", variant: "meta" }))

/** Keeps a key pressed on a row's own control off the row's Enter / Space handler. */
const ownKeys = () => undefined

/** An icon-xs icon button, without a tooltip. */
const RowIconButton = <M>(h: Html.H<M>, label: string, onClick: M, icon: View.Content<M>) =>
	h.button
		.attrs({ type: "button", class: ICON_BUTTON_CLASS, "aria-label": label, "data-slot": "icon-button" })
		.on("click", onClick)
		.on("keydown", ownKeys)
		.children(icon)

/** Truncated text with a native tooltip, for a pinned attribute cell. */
const PinnedCellView = <M>(h: Html.H<M>, cell: PinnedCell) =>
	h.span
		.attrs({
			class: cn(
				"block min-w-0 truncate",
				cn(
					"shrink-0 text-foreground-soft hidden md:block",
					cell.isEmpty && "text-foreground-faint",
					cell.isNumeric && "tabular-nums",
				),
			),
			style: styleText({ width: PINNED_COL_WIDTH }),
			title: `${cell.key}=${cell.value}`,
		})
		.children(cell.value)

/** An attribute chip's trigger button; the card renders apart, only while open (see ChipCard). */
const ChipButton = <M>(h: Html.H<M>, events: RowEvents<M>, index: number, chip: LogChip) =>
	h.button
		.attrs({
			type: "button",
			"aria-label": `Copy ${chip.key}=${chip.value}`,
			class: cn(CHIP_CLASS, CHIP_TONE_CLASSES[chip.tone], "min-w-min shrink"),
		})
		.on("pointerenter", events.enteredChip(index, chip.key))
		.on("pointerleave", events.leftChip(index, chip.key))
		.on("focus", events.focusedChip(index, chip.key))
		.on("blur", events.blurredChip(index, chip.key))
		.on("click", events.clickedChip(index, chip.key))
		.on(
			"keydown",
			({ key }) => (key === "Escape" ? events.pressedChipEscape(index, chip.key) : undefined),
			{
				preventDefault: true,
			},
		)
		.children(
			// The key gives way first; the value always keeps a few characters.
			h.span
				.attr("class", cn("min-w-[3ch] shrink-[4] truncate", CHIP_KEY_TONE_CLASSES[chip.tone]))
				.children(chip.displayKey),
			h.span.attr("class", "shrink-0 opacity-40").children(":"),
			h.span.attr("class", "min-w-[6ch] max-w-[18ch] truncate").children(chip.displayValue),
		)

/** The hover actions, overlaid on the message's tail so they take no width and never cover a chip. */
const RowActions = <M>(h: Html.H<M>, events: RowEvents<M>, row: LogRowView, index: number, state: RowState) =>
	h.span.attr("class", cn(ACTIONS_CLASS, state.wrap ? "-top-1" : "top-1/2 -translate-y-1/2")).children(
		RowIconButton(h, "Copy message", events.clickedCopyMessage(index), Icon(h, "CopyIcon", { size: 14 })),
		row.logHref !== "" &&
			RowIconButton(
				h,
				"Copy link to log",
				events.clickedCopyLink(index),
				Icon(h, "LinkIcon", { size: 14 }),
			),
		row.traceHref !== "" &&
			h.a
				.attrs({
					href: row.traceHref,
					"aria-label": "Open trace",
					title: "Open trace",
					class: ROW_ACTION_CLASS,
				})
				.on("keydown", ownKeys)
				.children(Icon(h, "PulseIcon", { size: 14 })),
		RowIconButton(h, "Open details", events.clickedRow(index), Icon(h, "ExternalLinkIcon", { size: 12 })),
	)

const MessageLane = <M>(
	h: Html.H<M>,
	events: RowEvents<M>,
	row: LogRowView,
	index: number,
	state: RowState,
) =>
	h.span
		.attr(
			"class",
			cn(
				// 22px is the actions' footprint when they sat in the flow; it keeps the row height.
				"min-h-[22px] min-w-0 flex-1 flex gap-2",
				state.wrap ? "items-start" : "items-center",
			),
		)
		.children(
			h.span
				.attr(
					"class",
					cn(
						// The message keeps most of the row; the chips shrink to fit the lane's 40%.
						"relative flex min-w-[55%] flex-1 gap-2",
						state.wrap ? "items-start" : "items-center",
					),
				)
				.children(
					h.span
						.attr(
							"class",
							cn(
								"min-w-0 flex-1",
								QUIET_SEVERITIES.has(row.severity)
									? "text-muted-foreground"
									: "text-foreground",
								// A one-line clamp that breaks anywhere: the ellipsis follows the last glyph that fits.
								state.wrap ? "whitespace-pre-wrap break-words" : "line-clamp-1 break-all",
							),
						)
						.children(
							HighlightedText(
								h,
								state.wrap
									? textWindow(row.body, state.highlight, ROW_WRAPPED_CHARS)
									: textWindow(row.firstLine, state.highlight, ROW_LINE_CHARS),
								state.highlight,
							),
						),
					!state.wrap &&
						row.hiddenLinesLabel !== "" &&
						h.span
							.attrs({ class: META_BADGE_CLASS, "data-slot": "badge" })
							.children("+", row.hiddenLinesLabel),
					RowActions(h, events, row, index, state),
				),
			row.chips.length > 0 &&
				h.span
					.attr(
						"class",
						"ml-auto hidden h-[18px] min-w-0 max-w-[40%] justify-end gap-1 overflow-hidden pl-2 @3xl/log:flex",
					)
					// The lane is as wide as its chips, so the message gets the rest of the row.
					.children(
						...Arr.map(row.chips.slice(0, ROW_CHIP_LIMIT), (chip) =>
							ChipButton(h, events, index, chip),
						),
						row.chips.length > ROW_CHIP_LIMIT &&
							h.span
								.attrs({
									class: cn(CHIP_CLASS, CHIP_TONE_CLASSES.muted, "cursor-default"),
									title: Arr.join(
										Arr.map(
											row.chips.slice(ROW_CHIP_LIMIT),
											(chip) => `${chip.key}=${chip.value}`,
										),
										"\n",
									),
								})
								.children(`+${row.chips.length - ROW_CHIP_LIMIT}`),
					),
		)

/** One stream row, absolutely placed at its virtual `start`. */
export const LogRow = <M>(
	h: Html.H<M>,
	events: RowEvents<M>,
	row: LogRowView,
	index: number,
	start: number,
	state: RowState,
) =>
	h.div
		.key(String(index))
		.attrs({
			"data-index": String(index),
			style: styleText({
				position: "absolute",
				top: "0px",
				left: "0px",
				width: "100%",
				transform: `translateY(${start}px)`,
			}),
			class: "border-b border-border-subtle",
		})
		.children(
			h.div
				.attrs({
					"data-focused": state.isFocused ? "true" : undefined,
					"data-expanded": state.isExpanded ? "true" : undefined,
					tabindex: "0",
					role: "listitem",
					class: cn(
						"group/row relative flex w-full gap-3 pl-3 pr-3 text-xs font-mono cursor-pointer",
						"before:absolute before:inset-y-0 before:left-0 before:w-0.5",
						ROW_CLASS,
						SEVERITY_ROW.get(row.severity),
						state.isSelected && rowSelectedClass(true),
						state.wrap ? "items-start" : "items-center",
						state.density === "comfortable" ? "py-3" : "py-[calc(--spacing(2)-1px)]",
					),
				})
				.on("click", events.clickedRow(index))
				.on(
					"keydown",
					({ key }) => (key === "Enter" || key === " " ? events.clickedRow(index) : undefined),
					{
						preventDefault: true,
					},
				)
				.children(
					h.button
						.attrs({
							type: "button",
							"aria-label": state.isExpanded ? "Collapse log" : "Expand log",
							"aria-expanded": `${state.isExpanded}`,
							class: EXPAND_BUTTON_CLASS,
						})
						.on("click", events.clickedExpand(index))
						.on("keydown", ownKeys)
						.children(
							Icon(h, "ChevronRightIcon", {
								size: 12,
								className: cn("transition-transform", state.isExpanded && "rotate-90"),
							}),
						),
					h.time
						.attrs({
							class: "shrink-0 w-24 text-foreground-soft tabular-nums",
							"data-base-ui-tooltip-trigger": "",
							...timestampTrigger({ epochMs: row.timeMs, timeZone: row.timeZone }),
						})
						.children(
							row.timeMain,
							row.timeFraction !== "" &&
								h.span.attr("class", "text-foreground-subtle").children(row.timeFraction),
						),
					h.span
						.attrs({
							class: cn(
								"shrink-0 w-11 truncate text-3xs leading-4 uppercase tabular-nums font-semibold tracking-caption",
								FILLED_SEVERITIES.has(row.severity) && "rounded-sm px-1 text-on-fill",
							),
							style: styleText(
								FILLED_SEVERITIES.has(row.severity)
									? { "background-color": row.severityColor }
									: { color: getSeverityInk(row.severity) },
							),
							title: row.severity,
						})
						.children(row.severity),
					h.span
						.attr(
							"class",
							"shrink-0 w-40 hidden md:flex h-4 items-center gap-1.5 min-w-0 text-muted-foreground",
						)
						.children(
							h.span.attrs({
								"aria-hidden": "true",
								class: "shrink-0 rounded-dot [corner-shape:squircle] size-1.5",
								style: styleText({ "background-color": row.serviceColor }),
							}),
							h.span.attr("class", "truncate").children(row.serviceName),
						),
					...Arr.map(row.pinned, (cell) => PinnedCellView(h, cell)),
					MessageLane(h, events, row, index, state),
				),
			state.isExpanded &&
				LogRowExpanded(
					h,
					row.log,
					{
						panelId: state.panelId,
						highlight: state.highlight,
						jsonStatus: state.jsonStatus,
						canFilter: state.canFilter,
					},
					{
						clickedDetails: events.clickedDetails(index),
						clickedCopyJson: events.clickedCopyJson(index),
						toPanelEvent: (event) => events.choseAttributeFilter(index, event),
					},
				),
		)
