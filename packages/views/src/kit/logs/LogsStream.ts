// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Mount, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Duration, Effect, Option, Queue, Schema, Stream } from "effect"
import { ROW_LINE_CHARS, ROW_WRAPPED_CHARS, textWindow } from "../../lib/display-text"
import { FindableMatch, Found, foundAfterWindow, foundOf } from "../../lib/findable.helpers"
import { CopyState } from "../attributes/attributes-panel.helpers"
import { afterCopyStatusHold, type CopyStatus } from "../copy-button.helpers"
import { buildLogJsonPayload } from "./log-row-expanded.helpers"
import { LogRowView } from "./log-row-view"
import { NavigationKey, VirtualRow } from "./stream-layout"
import { pinnedColumnParts } from "./stream-layout"
import { Density } from "./viewer"
import { AttributeSource } from "../attributes/AttributesPanelMessage"
import { Eyebrow } from "../Eyebrow"
import { styleText } from "../style-text"
import { ChipCardView } from "./ChipCard"
import { FindableLayers } from "./FindableLayers"
import { LogRow, type RowEvents } from "./LogRow"
import {
	COUNT_ATTRIBUTE,
	CopyLogLink,
	CopyText,
	LAYOUT_ATTRIBUTE,
	ScrollStreamToIndex,
	ScrollStreamToTop,
	STREAM_ATTRIBUTE,
	VirtualizeEvent,
	VirtualizeLogStream,
} from "./VirtualizeLogStream"

// The logs stream (Effect UI), as `../../ui/logs/logs-stream` and its view: a virtualized list of
// rows with keyboard focus, expanded rows (each with its attributes panel), the attribute chips'
// card and find in page. The rows come in as props; a change of `rowsKey` (new data) collapses
// every row, a change of `latestKey` jumps back to the newest rows.

export { pinnedColumnParts } from "./stream-layout"

const ChipRef = Schema.Struct({ index: Schema.Number, key: Schema.String })
type ChipRef = typeof ChipRef.Type

export const LogsStreamProps = Schema.Struct({
	id: Schema.String,
	rows: Schema.Array(LogRowView),
	wrap: Schema.Boolean,
	density: Density,
	pinnedColumns: Schema.Array(Schema.String),
	/** Body search, marked in every message. */
	searchText: Schema.optional(Schema.String),
	/** The zone the times are in, named on the Time column. */
	timeZone: Schema.String,
	isWaiting: Schema.Boolean,
	/** The list footer's count line, formatted by the parent (it is locale-dependent). */
	footerText: Schema.String,
	/** Adds "Filter in" / "Filter out" to the attribute card and Filter / Exclude to expanded rows. */
	canFilter: Schema.Boolean,
	/** The parent draws the stream's box (with its toolbar first, as on /logs): the root is `contents`. */
	isBare: Schema.optional(Schema.Boolean),
	/** The row the detail sheet shows. */
	selectedIndex: Schema.optional(Schema.Number),
	/** Names the data: new data (a reload that prepends rows, a filter) collapses every row. */
	rowsKey: Schema.optional(Schema.String),
	/** A new value is a "Jump to latest": back to the newest rows, every row collapsed. */
	latestKey: Schema.optional(Schema.String),
	/** Lays every row out at this height before the browser measures, so a short stream server-renders whole. */
	initialRowHeight: Schema.optional(Schema.Number),
	/** No detail sheet (the landing): opening a row expands it instead, and Details does nothing. */
	isOpenExpanding: Schema.optional(Schema.Boolean),
})
export type LogsStreamProps = typeof LogsStreamProps.Type

export const LogsStreamModel = Schema.Struct({
	window: Schema.Array(VirtualRow),
	totalSize: Schema.Number,
	focusedIndex: Schema.Option(Schema.Number),
	/** The row find in page matched, whose stand-in holds the browser's active match. */
	found: Schema.Option(Found),
	expandedRows: Schema.Array(Schema.Number),
	isHovering: Schema.Boolean,
	isScrolledAway: Schema.Boolean,
	/** The attribute card on screen, and the chip whose rest-to-reveal delay is running. */
	visibleChip: Schema.Option(ChipRef),
	pendingOpen: Schema.Option(Schema.Struct({ chip: ChipRef, generation: Schema.Number })),
	pendingClose: Schema.Option(Schema.Number),
	chipGeneration: Schema.Number,
	/** The expanded body's JSON copy: which row, and its status. */
	jsonCopy: CopyState,
	/** The `rowsKey` and `latestKey` the Model has caught up with. */
	rowsKey: Schema.String,
	latestKey: Schema.String,
})
export type LogsStreamModel = typeof LogsStreamModel.Type

export const LogsStreamMessage = UiSchema.TaggedEnum({
	/** The virtualizer's window moved or a row was measured. */
	ChangedVirtualWindow: { rows: Schema.Array(VirtualRow), totalSize: Schema.Number },
	/** The scroller left the newest rows, or came back to them. */
	ChangedScrolledAway: { isScrolledAway: Schema.Boolean },
	/** The browser's find in page matched a row that was not rendered. */
	FoundRow: { match: FindableMatch },
	EnteredStream: {},
	LeftStream: {},
	ClickedRow: { index: Schema.Number },
	ClickedExpand: { index: Schema.Number },
	ClickedCopyMessage: { index: Schema.Number },
	ClickedCopyLink: { index: Schema.Number },
	PressedNavigationKey: { key: NavigationKey },
	EnteredChip: { index: Schema.Number, key: Schema.String },
	LeftChip: { index: Schema.Number, key: Schema.String },
	FocusedChip: { index: Schema.Number, key: Schema.String },
	BlurredChip: { index: Schema.Number, key: Schema.String },
	ClickedChip: { index: Schema.Number, key: Schema.String },
	PressedChipEscape: { index: Schema.Number, key: Schema.String },
	EnteredChipCard: {},
	LeftChipCard: {},
	ClickedChipFilter: { negated: Schema.Boolean },
	ClickedCardCopy: { part: Schema.Literals(["key", "value"]) },
	/** A chip open or close delay ran out; `generation` drops the ones a later event superseded. */
	CompletedWaitChipDelay: { generation: Schema.Number },
	/** The expanded body's Details action and its JSON copy (status tracked like `useCopy`). */
	ClickedDetails: { index: Schema.Number },
	ClickedCopyJson: { index: Schema.Number },
	SucceededWriteLogJson: { generation: Schema.Number },
	FailedWriteLogJson: { generation: Schema.Number },
	CompletedWaitLogJsonStatus: { generation: Schema.Number },
	/** An expanded row's attributes panel: Filter or Exclude. */
	ChoseRowAttributeFilter: {
		source: AttributeSource,
		key: Schema.String,
		value: Schema.String,
		negated: Schema.Boolean,
	},
	ChangedRows: { rowsKey: Schema.String },
	RequestedLatest: { latestKey: Schema.String },
})
export type LogsStreamMessage = typeof LogsStreamMessage.Type

export const LogsStreamEvents = UiSchema.TaggedEnum({
	/** The virtualizer's window moved: the last row it renders, for a parent that pages near the end. */
	ChangedWindow: { lastIndex: Schema.Number },
	/** A row was clicked or opened from the keyboard. */
	OpenedLog: { index: Schema.Number },
	/** The reader started or stopped inspecting (hovering, scrolled away, a row expanded). */
	ChangedInspecting: { isInspecting: Schema.Boolean, isScrolledAway: Schema.Boolean },
	/** Filter in / out from an attribute card or an expanded row. */
	ChoseAttributeFilter: {
		source: AttributeSource,
		key: Schema.String,
		value: Schema.String,
		negated: Schema.Boolean,
	},
})
export type LogsStreamEvents = typeof LogsStreamEvents.Type

/** Rest-to-reveal, so sweeping the cursor along a row of chips opens nothing. */
export const CHIP_OPEN_DELAY = Duration.millis(300)
/** Grace period for crossing the gap between a chip and its card. */
export const CHIP_CLOSE_DELAY = Duration.millis(150)

export const WaitChipDelay = Command.make(
	"WaitChipDelay",
	{ args: { generation: Schema.Number, millis: Schema.Number } },
	({ generation, millis }) =>
		Effect.sleep(Duration.millis(millis)).pipe(
			Effect.as(LogsStreamMessage.CompletedWaitChipDelay({ generation })),
		),
)

export const WriteLogJson = Command.make(
	"WriteLogJson",
	{ args: { text: Schema.String, generation: Schema.Number } },
	({ text, generation }) =>
		Effect.map(writeClipboard(text), (isOk) =>
			isOk
				? LogsStreamMessage.SucceededWriteLogJson({ generation })
				: LogsStreamMessage.FailedWriteLogJson({ generation }),
		),
)

export const WaitLogJsonStatus = Command.make(
	"WaitLogJsonStatus",
	{ args: { generation: Schema.Number } },
	({ generation }) => afterCopyStatusHold(LogsStreamMessage.CompletedWaitLogJsonStatus({ generation })),
)

const KEYS = new Map<string, NavigationKey>([
	["j", "Next"],
	["J", "Next"],
	["ArrowDown", "Next"],
	["k", "Previous"],
	["K", "Previous"],
	["ArrowUp", "Previous"],
	["ArrowRight", "Expand"],
	["ArrowLeft", "Collapse"],
	["Escape", "Clear"],
	["Enter", "Open"],
])

const isTyping = (target: EventTarget | null) =>
	target instanceof HTMLElement &&
	(target.isContentEditable || target.closest("input, textarea, select, [contenteditable='true']") !== null)

const isInteractive = (target: EventTarget | null) =>
	target instanceof HTMLElement &&
	target.closest("button, a, [role='button'], [role='menuitem'], [role='option']") !== null

/**
 * List navigation (j/k/↑/↓, Enter, Escape) plus the stream's →/← expand hotkeys, on the document. A
 * Stream of its own, not `HtmlSubscription.onDocument`: Enter must stay with a focused control.
 */
export const navigationKeys: Stream.Stream<LogsStreamMessage> = Stream.callback<LogsStreamMessage>((queue) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const onKeyDown = (event: KeyboardEvent) => {
				const key = KEYS.get(event.key)
				if (
					key === undefined ||
					event.metaKey ||
					event.ctrlKey ||
					event.altKey ||
					isTyping(event.target)
				)
					return
				if (key === "Open" && isInteractive(event.target)) return
				event.preventDefault()
				Queue.offerUnsafe(queue, LogsStreamMessage.PressedNavigationKey({ key }))
			}
			document.addEventListener("keydown", onKeyDown)
			return onKeyDown
		}),
		(onKeyDown) => Effect.sync(() => document.removeEventListener("keydown", onKeyDown)),
	),
)

const isInspecting = (model: LogsStreamModel) =>
	model.isHovering || model.isScrolledAway || model.expandedRows.length > 0

/** The inspect report a change from `before` to `after` owes the parent, if any. */
const inspectReport = (before: LogsStreamModel, after: LogsStreamModel) =>
	isInspecting(before) === isInspecting(after) && before.isScrolledAway === after.isScrolledAway
		? Option.none()
		: Option.some(
				LogsStreamEvents.ChangedInspecting({
					isInspecting: isInspecting(after),
					isScrolledAway: after.isScrolledAway,
				}),
			)

const sameChip = (a: ChipRef, b: ChipRef) => a.index === b.index && a.key === b.key
const isChip = (maybe: Option.Option<ChipRef>, chip: ChipRef) =>
	Option.exists(maybe, (c) => sameChip(c, chip))

const toggled = (rows: ReadonlyArray<number>, index: number, expand: boolean | "toggle") => {
	const isOn = rows.includes(index)
	const on = expand === "toggle" ? !isOn : expand
	if (on === isOn) return rows
	return on ? [...rows, index] : Arr.filter(rows, (row) => row !== index)
}

const closeChip = (model: LogsStreamModel, chip: ChipRef): LogsStreamModel => ({
	...model,
	pendingOpen: Option.exists(model.pendingOpen, (p) => sameChip(p.chip, chip))
		? Option.none()
		: model.pendingOpen,
	visibleChip: isChip(model.visibleChip, chip) ? Option.none() : model.visibleChip,
	pendingClose: isChip(model.visibleChip, chip) ? Option.none() : model.pendingClose,
})

const closeCard = (model: LogsStreamModel): LogsStreamModel => ({
	...model,
	visibleChip: Option.none(),
	pendingClose: Option.none(),
})

const chipOf = (rows: ReadonlyArray<LogRowView>, index: number, key: string) =>
	Option.flatMap(Arr.get(rows, index), (row) => Arr.findFirst(row.chips, (chip) => chip.key === key))

const LogsStreamDef = Html.component({
	name: "LogsStream",
	props: LogsStreamProps,
	model: LogsStreamModel,
	message: LogsStreamMessage,
	events: LogsStreamEvents,
})

/** Tells the parent when the inspect state changed from `before` to `after`. */
const reported = <S extends { readonly emit: (event: LogsStreamEvents) => S }>(
	step: S,
	before: LogsStreamModel,
	after: LogsStreamModel,
): S =>
	Option.match(inspectReport(before, after), { onNone: () => step, onSome: (report) => step.emit(report) })

/** Sets the Model to `next`, reporting the inspect state when it changed. */
const inspected = <S extends { readonly emit: (event: LogsStreamEvents) => S }>(
	$: Readonly<{ model: LogsStreamModel; set: (model: LogsStreamModel) => S }>,
	next: LogsStreamModel,
): S => reported($.set(next), $.model, next)

const ROW_EVENTS: RowEvents<LogsStreamMessage> = {
	clickedRow: (index) => LogsStreamMessage.ClickedRow({ index }),
	clickedExpand: (index) => LogsStreamMessage.ClickedExpand({ index }),
	clickedCopyMessage: (index) => LogsStreamMessage.ClickedCopyMessage({ index }),
	clickedCopyLink: (index) => LogsStreamMessage.ClickedCopyLink({ index }),
	enteredChip: (index, key) => LogsStreamMessage.EnteredChip({ index, key }),
	leftChip: (index, key) => LogsStreamMessage.LeftChip({ index, key }),
	focusedChip: (index, key) => LogsStreamMessage.FocusedChip({ index, key }),
	blurredChip: (index, key) => LogsStreamMessage.BlurredChip({ index, key }),
	clickedChip: (index, key) => LogsStreamMessage.ClickedChip({ index, key }),
	pressedChipEscape: (index, key) => LogsStreamMessage.PressedChipEscape({ index, key }),
	clickedDetails: (index) => LogsStreamMessage.ClickedDetails({ index }),
	clickedCopyJson: (index) => LogsStreamMessage.ClickedCopyJson({ index }),
	choseAttributeFilter: (_index, event) => LogsStreamMessage.ChoseRowAttributeFilter(event),
}

const PINNED_COL_WIDTH = "150px"

/** Sticky column labels. */
const ColumnHeader = (h: Html.H<LogsStreamMessage>, pinnedColumns: ReadonlyArray<string>, timeZone: string) =>
	Eyebrow(
		h,
		{
			as: "div",
			className:
				"sticky top-0 z-10 flex items-center gap-3 px-3 py-1.5 bg-background border-b border-border select-none",
		},
		[
			h.span.attrs({ "aria-hidden": "true", class: "-mr-1.5 shrink-0 w-4" }),
			h.span.attrs({ class: "shrink-0 w-24", title: `Times in ${timeZone}` }).children("Time"),
			h.span.class("shrink-0 w-11").children("Level"),
			h.span.class("shrink-0 w-40 hidden md:inline-block").children("Service"),
			...Arr.map(pinnedColumns, (key) => {
				// The whole key stays readable; only its muted leading segments give way to the naming one.
				const parts = pinnedColumnParts(key)
				return h.span
					.attrs({
						class: "shrink-0 min-w-0 hidden md:flex text-foreground-subtle whitespace-nowrap",
						style: styleText({ width: PINNED_COL_WIDTH }),
						title: key,
					})
					.children(
						parts.prefix !== "" &&
							h.span.class("min-w-0 truncate opacity-50").children(parts.prefix),
						h.span.class("shrink-0").children(parts.label),
						parts.suffix !== "" && h.span.class("shrink-0 opacity-50").children(parts.suffix),
					)
			}),
			h.span.class("min-w-0 flex-1").children("Message"),
		],
	)

/** What find in page searches in a row that is not rendered: the text the row shows. */
const findableText = (row: LogRowView, variant: string): ReadonlyArray<string> => [
	row.severity,
	row.serviceName,
	...Arr.flatMap(row.pinned, (cell) => (cell.isEmpty ? [] : [cell.value])),
	variant === "wrap"
		? textWindow(row.body, undefined, ROW_WRAPPED_CHARS)
		: textWindow(row.firstLine, undefined, ROW_LINE_CHARS),
]

const RowView = (
	h: Html.H<LogsStreamMessage>,
	index: number,
	row: LogRowView,
	start: number,
	isFocused: boolean,
	isExpanded: boolean,
	isSelected: boolean,
	wrap: boolean,
	density: Density,
	highlight: string | undefined,
	panelId: string,
	jsonStatus: CopyStatus,
	canFilter: boolean,
) =>
	LogRow(h, ROW_EVENTS, row, index, start, {
		isFocused,
		isExpanded,
		isSelected,
		wrap,
		density,
		highlight,
		panelId,
		jsonStatus,
		canFilter,
	})

/** The open attribute card, or nothing. */
const ChipCard = (
	h: Html.H<LogsStreamMessage>,
	model: LogsStreamModel,
	rows: ReadonlyArray<LogRowView>,
	canFilter: boolean,
) =>
	Option.match(
		Option.flatMap(model.visibleChip, ({ index, key }) =>
			Option.map(chipOf(rows, index, key), (chip) => ({ index, chip })),
		),
		{
			onNone: () => null,
			onSome: ({ index, chip }) =>
				ChipCardView(h, index, chip, canFilter, {
					enteredCard: LogsStreamMessage.EnteredChipCard(),
					leftCard: LogsStreamMessage.LeftChipCard(),
					clickedCopyKey: LogsStreamMessage.ClickedCardCopy({ part: "key" }),
					clickedCopyValue: LogsStreamMessage.ClickedCardCopy({ part: "value" }),
					clickedFilter: (negated) => LogsStreamMessage.ClickedChipFilter({ negated }),
				}),
		},
	)

const toVirtualizeMessage = VirtualizeEvent.match({
	ChangedVirtualWindow: ({ rows, totalSize }) =>
		LogsStreamMessage.ChangedVirtualWindow({ rows, totalSize }),
	ChangedScrolledAway: ({ isScrolledAway }) => LogsStreamMessage.ChangedScrolledAway({ isScrolledAway }),
	FoundRow: ({ match }) => LogsStreamMessage.FoundRow({ match }),
})

/** The logs stream: `LogsStream(h, { key, props, onEmit })`. */
export const LogsStream = LogsStreamDef.make({
	init: ({ props }) => ({
		window:
			props.initialRowHeight === undefined
				? []
				: Arr.map(props.rows, (_, index) => ({
						index,
						start: Num.multiply(index, props.initialRowHeight ?? 0),
					})),
		totalSize: Num.multiply(props.rows.length, props.initialRowHeight ?? 0),
		focusedIndex: Option.none(),
		found: Option.none(),
		expandedRows: [],
		isHovering: false,
		isScrolledAway: false,
		visibleChip: Option.none(),
		pendingOpen: Option.none(),
		pendingClose: Option.none(),
		chipGeneration: 0,
		jsonCopy: { id: "", status: "idle", generation: 0 },
		rowsKey: props.rowsKey ?? "",
		latestKey: props.latestKey ?? "",
	}),
	update: {
		ChangedVirtualWindow: ($, { rows: rendered, totalSize }) => {
			// A chip that scrolled out of the window unmounts, taking its card along.
			const isRendered = (chip: ChipRef) => Arr.some(rendered, (row) => row.index === chip.index)
			return $.evolve({
				window: rendered,
				totalSize,
				found: (found) =>
					foundAfterWindow(
						found,
						Arr.map(rendered, (row) => row.index),
					),
				visibleChip: (visible) => Option.filter(visible, isRendered),
				pendingOpen: (pending) => Option.filter(pending, (p) => isRendered(p.chip)),
			}).emit(
				LogsStreamEvents.ChangedWindow({
					lastIndex: Option.getOrElse(
						Option.map(Arr.last(rendered), (row) => row.index),
						() => -1,
					),
				}),
			)
		},
		ChangedScrolledAway: ($, { isScrolledAway }) => inspected($, { ...$.model, isScrolledAway }),
		// The found row takes the keyboard focus, so it is marked and j/k carry on from it.
		FoundRow: ($, { match }) =>
			$.evolve({ found: Option.some(foundOf(match)), focusedIndex: Option.some(match.index) }),
		EnteredStream: ($) => inspected($, { ...$.model, isHovering: true }),
		LeftStream: ($) => inspected($, { ...$.model, isHovering: false }),
		ClickedRow: ($, { index }) =>
			$.props.isOpenExpanding === true
				? inspected($, { ...$.model, expandedRows: toggled($.model.expandedRows, index, "toggle") })
				: $.emit(LogsStreamEvents.OpenedLog({ index })),
		ClickedExpand: ($, { index }) =>
			inspected($, { ...$.model, expandedRows: toggled($.model.expandedRows, index, "toggle") }),
		ClickedCopyMessage: ($, { index }) =>
			Option.match(Arr.get($.props.rows, index), {
				onNone: () => $.model,
				onSome: (row) => $.run(CopyText.make({ text: row.rawBody })),
			}),
		ClickedCopyLink: ($, { index }) =>
			Option.match(
				Option.filter(
					Option.map(Arr.get($.props.rows, index), (row) => row.logHref),
					(href) => href !== "",
				),
				{ onNone: () => $.model, onSome: (href) => $.run(CopyLogLink.make({ href })) },
			),
		PressedNavigationKey: ($, { key }) => {
			const count = $.props.rows.length
			// A focus left past the end by fewer new rows counts as none.
			const focused = Option.getOrElse(
				Option.filter($.model.focusedIndex, (index) => index < count),
				() => -1,
			)
			const moveTo = (index: number) =>
				$.evolve({ focusedIndex: Option.some(index) }).run(
					ScrollStreamToIndex.make({ streamId: $.props.id, index }),
				)
			switch (key) {
				case "Next":
					return count === 0
						? $.model
						: moveTo(
								focused < 0
									? 0
									: Num.ReducerMin.combine(Num.increment(focused), Num.decrement(count)),
							)
				case "Previous":
					return count === 0 ? $.model : moveTo(focused <= 0 ? 0 : Num.decrement(focused))
				case "Open":
					if (focused < 0) return $.model
					return $.props.isOpenExpanding === true
						? inspected($, {
								...$.model,
								expandedRows: toggled($.model.expandedRows, focused, "toggle"),
							})
						: $.emit(LogsStreamEvents.OpenedLog({ index: focused }))
				case "Expand":
				case "Collapse":
					return focused < 0
						? $.model
						: inspected($, {
								...$.model,
								expandedRows: toggled($.model.expandedRows, focused, key === "Expand"),
							})
				case "Clear":
					return $.evolve({ focusedIndex: Option.none() })
			}
		},
		EnteredChip: ($, chip) => {
			const generation = Num.increment($.model.chipGeneration)
			return $.evolve({
				chipGeneration: generation,
				pendingOpen: Option.some({ chip, generation }),
				pendingClose: (pending) => (isChip($.model.visibleChip, chip) ? Option.none() : pending),
			}).run(WaitChipDelay.make({ generation, millis: Duration.toMillis(CHIP_OPEN_DELAY) }))
		},
		FocusedChip: ($, chip) => {
			const generation = Num.increment($.model.chipGeneration)
			return $.evolve({
				chipGeneration: generation,
				pendingOpen: Option.some({ chip, generation }),
				pendingClose: (pending) => (isChip($.model.visibleChip, chip) ? Option.none() : pending),
			}).run(WaitChipDelay.make({ generation, millis: Duration.toMillis(CHIP_OPEN_DELAY) }))
		},
		LeftChip: ($, chip) => {
			const pendingOpen = Option.exists($.model.pendingOpen, (p) => sameChip(p.chip, chip))
				? Option.none()
				: $.model.pendingOpen
			if (!isChip($.model.visibleChip, chip)) return $.evolve({ pendingOpen })
			const generation = Num.increment($.model.chipGeneration)
			return $.evolve({
				pendingOpen,
				chipGeneration: generation,
				pendingClose: Option.some(generation),
			}).run(WaitChipDelay.make({ generation, millis: Duration.toMillis(CHIP_CLOSE_DELAY) }))
		},
		BlurredChip: ($, chip) => $.set(closeChip($.model, chip)),
		PressedChipEscape: ($, chip) => $.set(closeChip($.model, chip)),
		ClickedChip: ($, { index, key }) =>
			Option.match(chipOf($.props.rows, index, key), {
				onNone: () => $.model,
				onSome: (chip) => $.run(CopyText.make({ text: `${chip.key}=${chip.value}` })),
			}),
		EnteredChipCard: ($) => $.evolve({ pendingClose: Option.none() }),
		LeftChipCard: ($) => {
			if (Option.isNone($.model.visibleChip)) return $.model
			const generation = Num.increment($.model.chipGeneration)
			return $.evolve({ chipGeneration: generation, pendingClose: Option.some(generation) }).run(
				WaitChipDelay.make({ generation, millis: Duration.toMillis(CHIP_CLOSE_DELAY) }),
			)
		},
		ClickedChipFilter: ($, { negated }) =>
			Option.match($.model.visibleChip, {
				onNone: () => $.model,
				onSome: ({ index, key }) =>
					Option.match(chipOf($.props.rows, index, key), {
						onNone: () => $.set(closeCard($.model)),
						onSome: ({ source, value }) =>
							$.set(closeCard($.model)).emit(
								LogsStreamEvents.ChoseAttributeFilter({ source, key, value, negated }),
							),
					}),
			}),
		CompletedWaitChipDelay: ($, { generation }) => {
			const opening = Option.filter($.model.pendingOpen, (p) => p.generation === generation)
			if (Option.isSome(opening))
				return $.evolve({
					visibleChip: Option.some(opening.value.chip),
					pendingOpen: Option.none(),
					pendingClose: Option.none(),
				})
			return Option.contains($.model.pendingClose, generation) ? $.set(closeCard($.model)) : $.model
		},
		ClickedCardCopy: ($, { part }) =>
			Option.match(
				Option.flatMap($.model.visibleChip, ({ index, key }) =>
					part === "key"
						? Option.some(key)
						: Option.map(chipOf($.props.rows, index, key), (chip) => chip.value),
				),
				{ onNone: () => $.model, onSome: (text) => $.run(CopyText.make({ text })) },
			),
		ClickedDetails: ($, { index }) =>
			$.props.isOpenExpanding === true ? $.model : $.emit(LogsStreamEvents.OpenedLog({ index })),
		ClickedCopyJson: ($, { index }) =>
			Option.match(Arr.get($.props.rows, index), {
				onNone: () => $.model,
				onSome: (row) => {
					const generation = Num.increment($.model.jsonCopy.generation)
					return $.evolve({ jsonCopy: { id: String(index), status: "idle", generation } }).run(
						WriteLogJson.make({ text: buildLogJsonPayload(row.log), generation }),
					)
				},
			}),
		SucceededWriteLogJson: ($, { generation }) =>
			generation === $.model.jsonCopy.generation
				? $.evolve({ jsonCopy: { ...$.model.jsonCopy, status: "copied" } }).run(
						WaitLogJsonStatus.make({ generation }),
					)
				: $.model,
		FailedWriteLogJson: ($, { generation }) =>
			generation === $.model.jsonCopy.generation
				? $.evolve({ jsonCopy: { ...$.model.jsonCopy, status: "error" } }).run(
						WaitLogJsonStatus.make({ generation }),
					)
				: $.model,
		CompletedWaitLogJsonStatus: ($, { generation }) =>
			generation === $.model.jsonCopy.generation
				? $.evolve({ jsonCopy: { ...$.model.jsonCopy, status: "idle" } })
				: $.model,
		ChoseRowAttributeFilter: ($, filter) => $.emit(LogsStreamEvents.ChoseAttributeFilter(filter)),
		// Expansion, an open chip card and a copy were made on the old rows by index, so they go.
		ChangedRows: ($, { rowsKey }) =>
			rowsKey === $.model.rowsKey
				? $.model
				: inspected($, {
						...$.model,
						rowsKey,
						expandedRows: [],
						found: Option.none(),
						visibleChip: Option.none(),
						pendingOpen: Option.none(),
						pendingClose: Option.none(),
						chipGeneration: Num.increment($.model.chipGeneration),
						jsonCopy: {
							id: "",
							status: "idle",
							generation: Num.increment($.model.jsonCopy.generation),
						},
					}),
		RequestedLatest: ($, { latestKey }) =>
			latestKey === $.model.latestKey
				? $.model
				: inspected($, { ...$.model, latestKey, expandedRows: [], isScrolledAway: false }).run(
						ScrollStreamToTop.make({ streamId: $.props.id }),
					),
	},
	subscriptions: ($) => [
		Subscription.make("LogsStreamNavigationKeys", navigationKeys),
		Subscription.make("LogsStreamRows", $.props.rowsKey ?? "", (rowsKey) =>
			Stream.make(LogsStreamMessage.ChangedRows({ rowsKey })),
		),
		Subscription.make("LogsStreamLatest", $.props.latestKey ?? "", (latestKey) =>
			Stream.make(LogsStreamMessage.RequestedLatest({ latestKey })),
		),
	],
	view: (h, model) => {
		const props = h.props
		const focused = Option.getOrElse(model.focusedIndex, () => -1)
		const rows = Arr.flatMap(model.window, ({ index, start }) => {
			const row = props.rows[index]
			return row === undefined
				? []
				: [
						h.lazy(
							RowView,
							index,
							row,
							start,
							index === focused,
							model.expandedRows.includes(index),
							index === props.selectedIndex,
							props.wrap,
							props.density,
							props.searchText,
							`${props.id}-row-${index}-attributes`,
							model.jsonCopy.id === String(index) ? model.jsonCopy.status : "idle",
							props.canFilter,
						),
					]
		})
		const findable = FindableLayers(h, {
			items: props.rows,
			textOf: findableText,
			variant: props.wrap ? "wrap" : "nowrap",
			rendered: Arr.map(model.window, (row) => row.index),
			found: model.found,
		})
		return h.div
			.attrs(
				props.isBare === true
					? { class: "contents" }
					: {
							class: cn(
								"flex min-h-0 flex-1 flex-col",
								props.isWaiting ? "opacity-60 transition-opacity" : "transition-opacity",
							),
							"aria-busy": props.isWaiting ? "true" : undefined,
						},
			)
			.children(
				h.div
					.class("flex-1 min-h-0 relative")
					.on("pointerenter", LogsStreamMessage.EnteredStream())
					.on("pointerleave", LogsStreamMessage.LeftStream())
					.children(
						h.div
							.attrs({
								class: "@container/log absolute inset-0 overflow-y-auto overflow-x-hidden overscroll-contain rounded-md border",
								[`data-${STREAM_ATTRIBUTE}`]: props.id,
								[`data-${COUNT_ATTRIBUTE}`]: String(props.rows.length),
								[`data-${LAYOUT_ATTRIBUTE}`]: `${props.wrap ? "wrap" : "nowrap"} ${props.density}`,
							})
							.onMount(VirtualizeLogStream().pipe(Mount.map(toVirtualizeMessage)))
							.children(
								ColumnHeader(h, props.pinnedColumns, props.timeZone),
								h.div
									.attrs({
										style: styleText({
											height: `${model.totalSize}px`,
											position: "relative",
										}),
										role: "log",
									})
									.children(findable.before, ...rows, findable.after),
							),
						h.div.class(
							"absolute bottom-0 left-0 right-0 h-12 pointer-events-none rounded-b-md bg-linear-to-t from-background to-transparent",
						),
					),
				h.div
					.attrs({
						class: cn(
							"flex flex-wrap items-center gap-3 px-4 py-3 text-xs text-muted-foreground tabular-nums",
							"justify-between",
							"mt-1.5 shrink-0 py-0",
						),
						"data-slot": "list-footer",
					})
					.children(h.span.children(props.footerText)),
				// Lifted into the top layer by its Mount, like Base UI's PreviewCard.
				ChipCard(h, model, props.rows, props.canFilter),
			)
	},
})
