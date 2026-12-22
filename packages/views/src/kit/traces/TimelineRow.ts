import type { Html } from "effect/ui/html"
import { getServiceInk } from "@maple/ui/lib/colors"
import { countLabel, formatDuration } from "@maple/ui/lib/format"
import { spanEventMarkers, type TimelineSpanEvent } from "@maple/ui/lib/span-event-markers"
import { TONE_FILL, TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Option } from "effect"
import { describeSpan } from "../../service-map/trace-flow/span-category"
import { type Bar, ROW_PITCH } from "../../traces/timeline/layout"
import { DEPTH_INDENT, ROW_HEIGHT } from "../../traces/trace-timeline-types"
import { hstackClass } from "../stack.helpers"
import { typographyClass } from "../typography.helpers"
import { DisclosureChevron } from "../DisclosureChevron"
import { Icon } from "../Icon"
import { IconButton } from "../IconButton"
import { styleText } from "../style-text"
import { tooltipTrigger } from "../TooltipTrigger"

// A timeline row (Effect UI), as `../../traces/timeline/view-row`: the sticky label cell with the
// tree indent, toggle, category glyph and duration, then the bar on the viewport's scale.

/** What a row tells its timeline. ⌥ on the toggle folds the whole subtree. */
export type TimelineRowEvents<M> = Readonly<{
	clickedRow: (spanId: string) => M
	doubleClickedRow: (spanId: string) => M
	enteredRow: (spanId: string) => M
	leftRow: (spanId: string) => M
	clickedToggle: (spanId: string, isWholeSubtree: boolean) => M
}>

export type TimelineRowState = Readonly<{
	/** The row's DOM id, which the tree names while the row has the keyboard focus. */
	id: string
	index: number
	isSelected: boolean
	isFocused: boolean
	isHovered: boolean
	isDimmed: boolean
	isMatched: boolean
	showService: boolean
	events: ReadonlyArray<TimelineSpanEvent> | undefined
	/** The decoration pass's output: clip chevrons and outside label side. */
	leftPct: number
	rightPct: number
	/** Base UI `useId`s for the event markers' tooltip triggers. */
	markerId: (index: number) => string
}>

const MAX_INDENT_DEPTH = 12
const BAR_LEFT = "clamp(-50%, calc((var(--b0) - var(--vp0)) * var(--vpk) * 1%), 150%)"
const BAR_RIGHT = "calc(100% - clamp(-50%, calc((var(--b1) - var(--vp0)) * var(--vpk) * 1%), 150%))"

/**
 * The bar width a span name needs inside its bar (11px mono, 6.6px a glyph, plus padding and the
 * border), rounded up to a 16px container step: under it the name draws beside the bar instead.
 */
const LABEL_FIT: Arr.NonEmptyReadonlyArray<{
	readonly upTo: number
	readonly inside: string
	readonly outside: string
}> = [
	{ upTo: 48, inside: "@min-[48px]/bar:inline", outside: "@max-[48px]/bar:block" },
	{ upTo: 64, inside: "@min-[64px]/bar:inline", outside: "@max-[64px]/bar:block" },
	{ upTo: 80, inside: "@min-[80px]/bar:inline", outside: "@max-[80px]/bar:block" },
	{ upTo: 96, inside: "@min-[96px]/bar:inline", outside: "@max-[96px]/bar:block" },
	{ upTo: 112, inside: "@min-[112px]/bar:inline", outside: "@max-[112px]/bar:block" },
	{ upTo: 128, inside: "@min-[128px]/bar:inline", outside: "@max-[128px]/bar:block" },
	{ upTo: 144, inside: "@min-[144px]/bar:inline", outside: "@max-[144px]/bar:block" },
	{ upTo: 160, inside: "@min-[160px]/bar:inline", outside: "@max-[160px]/bar:block" },
	{ upTo: 176, inside: "@min-[176px]/bar:inline", outside: "@max-[176px]/bar:block" },
	{ upTo: 192, inside: "@min-[192px]/bar:inline", outside: "@max-[192px]/bar:block" },
	{ upTo: 208, inside: "@min-[208px]/bar:inline", outside: "@max-[208px]/bar:block" },
	{ upTo: 224, inside: "@min-[224px]/bar:inline", outside: "@max-[224px]/bar:block" },
	{ upTo: 240, inside: "@min-[240px]/bar:inline", outside: "@max-[240px]/bar:block" },
	{ upTo: 256, inside: "@min-[256px]/bar:inline", outside: "@max-[256px]/bar:block" },
	{ upTo: 272, inside: "@min-[272px]/bar:inline", outside: "@max-[272px]/bar:block" },
	{ upTo: 288, inside: "@min-[288px]/bar:inline", outside: "@max-[288px]/bar:block" },
	{ upTo: 304, inside: "@min-[304px]/bar:inline", outside: "@max-[304px]/bar:block" },
	{ upTo: 320, inside: "@min-[320px]/bar:inline", outside: "@max-[320px]/bar:block" },
	{ upTo: 336, inside: "@min-[336px]/bar:inline", outside: "@max-[336px]/bar:block" },
	{ upTo: 352, inside: "@min-[352px]/bar:inline", outside: "@max-[352px]/bar:block" },
	{ upTo: 368, inside: "@min-[368px]/bar:inline", outside: "@max-[368px]/bar:block" },
	{ upTo: 384, inside: "@min-[384px]/bar:inline", outside: "@max-[384px]/bar:block" },
	{ upTo: 400, inside: "@min-[400px]/bar:inline", outside: "@max-[400px]/bar:block" },
] as const

const labelFit = (name: string) => {
	const needed = Num.sum(Num.multiply(name.length, 6.6), 16)
	return Option.getOrElse(
		Arr.findFirst(LABEL_FIT, (step) => needed <= step.upTo),
		() => Arr.lastNonEmpty(LABEL_FIT),
	)
}

const LabelCell = <M>(
	h: Html.H<M>,
	bar: Bar,
	state: TimelineRowState,
	durationLabel: string,
	events: TimelineRowEvents<M>,
) => {
	const indentDepth = Num.ReducerMin.combine(bar.depth, MAX_INDENT_DEPTH)
	const { category, cacheInfo } = describeSpan(bar.span)
	const spanId = bar.span.spanId
	const verb = bar.isCollapsed ? "Expand" : "Collapse"
	return h.div
		.attrs({
			class: "@container/label sticky left-0 z-10 relative flex items-center gap-1 shrink-0 border-r border-border bg-inherit pr-2 text-2xs",
			style: styleText({
				width: "var(--sidebar-w)",
				"padding-left": `${Num.sum(Num.multiply(indentDepth, DEPTH_INDENT), 4)}px`,
			}),
		})
		.children(
			...(indentDepth === 0
				? []
				: Arr.makeBy(indentDepth, (level) =>
						h.span.attrs({
							"aria-hidden": "true",
							class: "absolute top-0 bottom-0 border-l border-foreground/[0.06]",
							style: styleText({ left: `${Num.sum(Num.multiply(level, DEPTH_INDENT), 8)}px` }),
						}),
					)),
			h.span.attrs({
				class: "shrink-0",
				style: styleText({
					width: "3px",
					height: `${Num.subtract(ROW_HEIGHT, 8)}px`,
					"background-color": bar.borderColor,
				}),
			}),
			bar.depth > MAX_INDENT_DEPTH &&
				h.span
					.attrs({
						class: typographyClass({
							size: "3xs",
							tone: "muted",
							numeric: true,
							className: "shrink-0",
						}),
						title: `Depth ${bar.depth}`,
					})
					.children("L", String(bar.depth)),
			bar.hasChildren
				? IconButton(
						h,
						{
							label: verb,
							size: "icon-2xs",
							// The native title carries the shortcut hint, so no tooltip trigger per row.
							hasTooltip: false,
							// No coarse-pointer hit area: it would cover the span label beside it.
							variant: "ghost-muted",
							className: "pointer-coarse:after:hidden",
						},
						[DisclosureChevron(h, { isOpen: !bar.isCollapsed, size: 12 })],
					)
						.attrs({
							tabindex: "-1",
							title: `${verb} (⌥ for the whole subtree)`,
							"data-toggle-span": spanId,
						})
						.on("click", ({ alt }) => events.clickedToggle(spanId, alt))
				: h.span.class("inline-block size-4 shrink-0"),
			h.span.attrs({ class: hstackClass({ className: "shrink-0" }), title: category.label }).children(
				Icon(h, category.icon, {
					size: 12,
					className: bar.isError ? TONE_TEXT.crit : category.accent.text,
				}),
			),
			h.span
				.class(
					cn(
						"truncate font-mono font-medium text-foreground-soft",
						bar.isError && TONE_TEXT.crit,
						bar.span.isMissing === true &&
							typographyClass({ tone: "muted", className: "italic" }),
					),
				)
				.children(bar.span.spanName),
			state.showService &&
				h.span
					.attrs({
						class: "min-w-0 max-w-[40%] truncate text-3xs @max-[240px]/label:hidden",
						style: styleText({ color: getServiceInk(bar.span.serviceName) }),
					})
					.children(bar.span.serviceName),
			cacheInfo?.result !== undefined &&
				cacheInfo.result !== null &&
				h.span
					.class(
						cn(
							"text-4xs font-semibold px-1 shrink-0 uppercase",
							cacheInfo.result === "hit" ? "text-primary" : "text-chart-p50",
						),
					)
					.children(cacheInfo.result),
			bar.isCollapsed &&
				bar.childCount > 0 &&
				h.span
					.attrs({
						class: "flex items-center gap-0.5 shrink-0 text-4xs text-foreground-subtle",
						title: countLabel(bar.childCount, "hidden span"),
					})
					.children(Icon(h, "UiLayersIcon", { size: 9 }), String(bar.childCount)),
			h.span
				.class("ml-auto shrink-0 pl-2 text-3xs tabular-nums text-muted-foreground")
				.children(durationLabel),
		)
}

const eventLabel = (marker: Readonly<{ name: string; offsetLabel: string; isException: boolean }>) =>
	`${marker.isException ? "Exception" : "Event"}: ${marker.name === "" ? "(unnamed event)" : marker.name} at ${marker.offsetLabel}`

const EventMarkers = <M>(
	h: Html.H<M>,
	bar: Bar,
	state: TimelineRowState,
	events: ReadonlyArray<TimelineSpanEvent>,
) =>
	h.div
		.attrs({
			class: "pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2",
			style: styleText({ height: `${Num.subtract(ROW_HEIGHT, 8)}px` }),
		})
		.children(
			Arr.map(spanEventMarkers(events, bar.offsetStartMs, bar.span.durationMs), (marker, index) =>
				h.span
					.attrs({
						"aria-label": eventLabel(marker),
						...tooltipTrigger(
							`${marker.name === "" ? "(unnamed event)" : marker.name} ${marker.offsetLabel}`,
						),
						class: "pointer-events-auto absolute -top-0.5 -bottom-0.5 z-1 flex w-2 -translate-x-1/2 justify-center",
						"data-base-ui-tooltip-trigger": "",
						"data-slot": "tooltip-trigger",
						"data-span-event": "",
						id: state.markerId(index),
						style: styleText({
							left: `clamp(-10%, calc((${marker.atMs} - var(--vp0)) * var(--vpk) * 1%), 110%)`,
						}),
						tabindex: "0",
					})
					.children(
						h.span.class(
							cn(
								"h-full w-0.5 rounded-full",
								marker.isException ? TONE_FILL.crit : "bg-foreground/55",
							),
						),
					),
			),
		)

const ClipChevron = <M>(h: Html.H<M>, bar: Bar, side: "left" | "right", isShown: boolean) =>
	h.span
		.attrs({
			"aria-hidden": "true",
			class:
				side === "left"
					? "pointer-events-none absolute left-0.5 top-1/2 hidden -translate-y-1/2 font-mono text-4xs leading-none"
					: "pointer-events-none absolute right-0.5 top-1/2 hidden -translate-y-1/2 font-mono text-4xs leading-none",
			[side === "left" ? "data-clip-left" : "data-clip-right"]: "",
			style: styleText({ color: bar.borderColor, display: isShown ? "block" : "none" }),
		})
		.children(side === "left" ? "‹" : "›")

const TimelineCell = <M>(h: Html.H<M>, bar: Bar, state: TimelineRowState, durationLabel: string) => {
	const isOffscreen = state.leftPct > 100 || state.rightPct < 0
	// An outside label takes whichever side of the bar has more of the lane left.
	const isLabelLeft = state.leftPct > Num.subtract(100, state.rightPct)
	const fit = labelFit(bar.span.spanName)
	return h.div.class("group/cell relative flex-1 min-w-0 overflow-hidden").children(
		h.div
			.attrs({
				class: "@container/bar absolute top-1/2 -translate-y-1/2 flex items-center whitespace-nowrap font-mono text-2xs",
				"data-span-bar": "",
				style: styleText({
					left: BAR_LEFT,
					right: BAR_RIGHT,
					"min-width": "2px",
					height: `${Num.subtract(ROW_HEIGHT, 8)}px`,
					"background-color": bar.fill,
					"border-left": `3px solid ${bar.borderColor}`,
					"--b0": String(bar.offsetStartMs),
					"--b1": String(bar.offsetEndMs),
				}),
			})
			.children(
				h.div
					.class("flex min-w-0 flex-1 items-center overflow-hidden")
					.children(
						h.span
							.class(cn("hidden truncate px-1.5 text-foreground-soft", fit.inside))
							.children(bar.span.spanName),
						h.span
							.class(
								"ml-auto hidden shrink-0 px-1.5 text-muted-foreground tabular-nums @min-[140px]/bar:inline",
							)
							.children(durationLabel),
					),
				h.span
					.attrs({
						class: cn(
							"pointer-events-none absolute top-1/2 hidden -translate-y-1/2 whitespace-nowrap font-mono text-3xs text-muted-foreground left-full ml-1 data-[side=left]:left-auto data-[side=left]:right-full data-[side=left]:ml-0 data-[side=left]:mr-1",
							fit.outside,
						),
						"data-outside-label": "",
						"data-side": isLabelLeft ? "left" : undefined,
						style: isOffscreen ? styleText({ visibility: "hidden" }) : undefined,
					})
					.children(
						h.span.class("text-foreground-soft").children(bar.span.spanName),
						" · ",
						durationLabel,
					),
			),
		state.events !== undefined && state.events.length > 0 && EventMarkers(h, bar, state, state.events),
		ClipChevron(h, bar, "left", state.leftPct < 0),
		ClipChevron(h, bar, "right", state.rightPct > 100),
	)
}

/** One row, keyed by its span so a moved window patches rows in place. */
export const TimelineRow = <M>(
	h: Html.H<M>,
	bar: Bar,
	state: TimelineRowState,
	events: TimelineRowEvents<M>,
) => {
	const spanId = bar.span.spanId
	const durationLabel = formatDuration(bar.span.durationMs)
	return h.div
		.key(spanId)
		.attrs({
			class: cn(
				"absolute left-0 right-0 flex items-stretch cursor-pointer select-none",
				"hover:bg-surface-sunken active:bg-surface-sunken",
				state.isHovered && "bg-surface-sunken",
				state.isSelected && "bg-primary-a2",
				state.isMatched && "ring-1 ring-inset ring-primary-a4",
				// After the match ring, so the match stepped to (the focused row) reads stronger.
				state.isFocused && "ring-1 ring-inset ring-primary/60",
				state.isDimmed && "opacity-40",
			),
			id: state.id,
			role: "treeitem",
			"aria-expanded": bar.hasChildren ? (bar.isCollapsed ? "false" : "true") : undefined,
			"aria-level": String(Num.increment(bar.depth)),
			"aria-label": `${bar.span.spanName}, ${bar.span.serviceName}, ${durationLabel}${bar.isError ? ", error" : ""}`,
			"aria-posinset": String(bar.position),
			"aria-selected": state.isSelected ? "true" : "false",
			"aria-setsize": String(bar.siblingCount),
			"data-row-id": spanId,
			style: styleText({
				transform: `translateY(${Num.multiply(state.index, ROW_PITCH)}px)`,
				height: `${ROW_HEIGHT}px`,
			}),
		})
		.on("click", events.clickedRow(spanId))
		.on("dblclick", events.doubleClickedRow(spanId))
		.on("pointerenter", events.enteredRow(spanId))
		.on("pointerleave", events.leftRow(spanId))
		.children(LabelCell(h, bar, state, durationLabel, events), TimelineCell(h, bar, state, durationLabel))
}
