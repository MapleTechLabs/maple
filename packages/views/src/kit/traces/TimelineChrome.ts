// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { floor } from "@maple/math"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatDurationAtStep } from "@maple/ui/lib/format"
import { Number as Num, Array as Arr } from "effect"
import { viewportBounds } from "../../traces/clamp-viewport"
import { colorByOf, tickLeft } from "../../traces/timeline/derive"
import { collectMinimapSpans } from "../../traces/timeline/layout"
import type { SpanNodeData } from "../../traces/trace-data"
import { MINIMAP_HEIGHT, TIME_AXIS_HEIGHT, type ViewportState } from "../../traces/trace-timeline-types"
import { typographyClass } from "../typography.helpers"
import { BareInput } from "../BareInput"
import { Button } from "../Button"
import { Icon } from "../Icon"
import { IconButton } from "../IconButton"
import { Layer } from "../Layer"
import { HStack } from "../Stack"
import { styleText } from "../style-text"
import { Typography } from "../Typography"
import { DepthControls } from "./DepthControls"

// The Timeline's chrome (Effect UI), as `../../traces/timeline/view-chrome`: the search, the
// toolbar with the depth controls, the fit button and the color-by picker, the minimap and the
// time axis.

/** What the chrome reads: the search, the trace's bounds and the viewport on them. */
export type TimelineChromeState = Readonly<{
	searchQuery: string
	/** 1-based current search match; 0 = none active. */
	matchCursor: number
	rootSpans: ReadonlyArray<SpanNodeData>
	traceStartMs: number
	traceEndMs: number
	viewport: ViewportState
	colorBy: string
	totalSpanCount: number
	hasSkew: boolean
}>

export type SearchBarEvents<M> = Readonly<{
	changedSearch: (query: string) => M
	pressedSearchKey: (key: string, isShift: boolean) => M
	clickedClearSearch: M
}>

export const TimelineSearchBar = <M>(
	h: Html.H<M>,
	state: TimelineChromeState,
	matchCount: number,
	totalCount: number,
	events: SearchBarEvents<M>,
) =>
	HStack(h, {
		gap: "2",
		align: "center",
		className: "border-b border-border bg-surface-faint px-3 py-1.5",
	}).children(
		Icon(h, "MagnifierIcon", { size: 14, className: "text-muted-foreground shrink-0" }),
		BareInput(h, {
			className:
				"flex-1 font-mono text-xs text-foreground placeholder:text-foreground-subtle pointer-coarse:text-base",
		})
			.attrs({ placeholder: "Search spans…", type: "text" })
			.value(state.searchQuery)
			.on("input", ({ value }) => events.changedSearch(value))
			.on(
				"keydown",
				({ key, shift }) =>
					(key === "Enter" && matchCount > 0) || key === "Escape"
						? events.pressedSearchKey(key, shift)
						: undefined,
				{ preventDefault: true },
			),
		state.searchQuery !== "" &&
			Typography(h, { size: "3xs", tone: "muted", numeric: true, className: "shrink-0" }).children(
				state.matchCursor > 0
					? `${state.matchCursor}/${matchCount}`
					: `${matchCount} of ${totalCount}`,
			),
		state.searchQuery !== "" &&
			IconButton(
				h,
				{
					label: "Clear search",
					size: "icon-2xs",
					hasTooltip: false,
					className: typographyClass({
						tone: "muted",
						hoverTone: "foreground",
						className: "shrink-0",
					}),
				},
				[Icon(h, "XmarkIcon", { size: 12 })],
			).on("click", events.clickedClearSearch),
	)

export type ToolbarIds = Readonly<{
	depth: readonly [string, string, string, string]
	fit: string
	skew: string
	colorBy: string
}>

export type ToolbarEvents<M> = Readonly<{
	clickedCollapseOneLevel: M
	clickedExpandOneLevel: M
	clickedCollapseAll: M
	clickedExpandAll: M
	clickedFit: M
}>

/** The toolbar; `colorByPicker` is the running color-by `Select`, drawn last on the right. */
export const TimelineToolbar = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	state: TimelineChromeState,
	visibleSpanCount: number,
	ids: ToolbarIds,
	events: ToolbarEvents<M>,
	colorByPicker: C,
) =>
	HStack(h, {
		gap: "2",
		align: "center",
		className: "border-b border-border bg-surface-sunken px-3 py-1.5 shrink-0",
	}).children(
		DepthControls(h, {
			onCollapseOneLevel: events.clickedCollapseOneLevel,
			onExpandOneLevel: events.clickedExpandOneLevel,
			onCollapseAll: events.clickedCollapseAll,
			onExpandAll: events.clickedExpandAll,
			triggerIds: ids.depth,
			showShortcuts: true,
		}),
		Button(
			h,
			{
				variant: "ghost",
				size: "sm",
				className: "h-5 w-5 p-0 pointer-coarse:size-7",
				slot: "tooltip-trigger",
			},
			[Icon(h, "AspectRatioIcon")],
		)
			.attrs({ "aria-label": "Fit trace to view", "data-base-ui-tooltip-trigger": "", id: ids.fit })
			.on("click", events.clickedFit),
		HStack(h, {
			gap: "2",
			align: "center",
			shrink: true,
			className: "ml-auto text-3xs text-muted-foreground",
		}).children(
			visibleSpanCount < state.totalSpanCount &&
				Typography(h, { numeric: true, className: "shrink-0" }).children(
					String(visibleSpanCount),
					" of ",
					String(state.totalSpanCount),
					h.span.class("hidden @min-[420px]/timeline:inline").children(" spans"),
				),
			state.hasSkew &&
				HStack(h, {
					gap: "1",
					align: "center",
					as: "span",
					className: "shrink-0 cursor-default text-severity-warn",
				})
					.attrs({
						"data-base-ui-tooltip-trigger": "",
						"data-slot": "tooltip-trigger",
						id: ids.skew,
					})
					.children(
						Icon(h, "AlertWarningIcon", { size: 12 }),
						h.span.class("hidden @min-[400px]/timeline:inline").children("skew"),
					),
			colorByPicker,
		),
	)

/** One div per span: built only when the tree, bounds or colour scheme change, not per viewport. */
const Silhouette = <M>(
	h: Html.H<M>,
	rootSpans: ReadonlyArray<SpanNodeData>,
	traceStartMs: number,
	traceEndMs: number,
	colorBy: string,
) => {
	const { loMs: domainStartMs, durationMs: domainDuration } = viewportBounds(traceStartMs, traceEndMs)
	const { spans, maxDepth } = collectMinimapSpans(
		rootSpans,
		domainStartMs,
		domainDuration,
		colorByOf(colorBy),
	)
	const pitch = Num.ReducerMax.combine(
		1,
		Num.ReducerMin.combine(
			4,
			floor(Num.divideUnsafe(Num.subtract(MINIMAP_HEIGHT, 4), Num.increment(maxDepth))),
		),
	)
	const rowH = Num.ReducerMax.combine(1, Num.decrement(pitch))
	return Layer(h)
		.attr("style", styleText({ "padding-top": "2px", "padding-bottom": "2px" }))
		.children(
			Arr.map(spans, (span) =>
				h.div.attrs({
					class: "absolute",
					style: styleText({
						top: `${Num.ReducerMin.combine(Num.sum(2, Num.multiply(span.depth, pitch)), Num.subtract(Num.subtract(MINIMAP_HEIGHT, rowH), 2))}px`,
						left: `${span.leftPercent}%`,
						width: `${Num.ReducerMax.combine(span.widthPercent, 0.2)}%`,
						height: `${rowH}px`,
						"background-color": span.bgColor,
					}),
				}),
			),
		)
}

/** The minimap at rest: the span silhouette, masks and the viewport rect. */
export const TimelineMinimap = <M>(h: Html.H<M>, state: TimelineChromeState, onDoubleClick: M) => {
	const { loMs: domainStartMs, durationMs: domainDuration } = viewportBounds(
		state.traceStartMs,
		state.traceEndMs,
	)
	const clampFrac = (value: number) => Num.ReducerMax.combine(0, Num.ReducerMin.combine(1, value))
	const start = clampFrac(
		Num.divideUnsafe(Num.subtract(state.viewport.startMs, domainStartMs), domainDuration),
	)
	const end = clampFrac(Num.divideUnsafe(Num.subtract(state.viewport.endMs, domainStartMs), domainDuration))
	const leftPct = Num.multiply(start, 100)
	const widthPct = Num.ReducerMin.combine(
		Num.ReducerMax.combine(Num.multiply(Num.subtract(end, start), 100), 0.5),
		Num.subtract(100, leftPct),
	)
	return h.div
		.attrs({
			class: "relative overflow-hidden border-b border-border bg-surface-faint cursor-crosshair select-none touch-none",
			style: styleText({ height: `${MINIMAP_HEIGHT}px` }),
			title: "Drag to select a range · click to jump · drag the edges to resize · double-click to fit",
		})
		.on("dblclick", onDoubleClick)
		.children(
			h.lazy(Silhouette, state.rootSpans, state.traceStartMs, state.traceEndMs, state.colorBy),
			h.div.attrs({
				class: "pointer-events-none absolute inset-y-0 left-0 bg-surface-well",
				style: styleText({ width: `${leftPct}%` }),
			}),
			h.div.attrs({
				class: "pointer-events-none absolute inset-y-0 right-0 bg-surface-well",
				style: styleText({ left: `${Num.sum(leftPct, widthPct)}%` }),
			}),
			h.div.attrs({
				class: "pointer-events-none absolute inset-y-0 border-x border-primary/70 bg-primary-a2",
				style: styleText({ display: "none" }),
			}),
			h.div
				.attrs({
					class: "pointer-events-none absolute inset-y-0 left-0 w-px bg-foreground/40",
					style: styleText({ display: "none" }),
				})
				.children(
					h.span.class(
						"absolute top-0 whitespace-nowrap bg-surface-float backdrop-blur-sm px-1 font-mono text-4xs leading-3 text-muted-foreground",
					),
				),
			h.div.attrs({
				class: "pointer-events-none absolute inset-y-0 border-x-2 border-primary/60",
				style: styleText({ left: `${leftPct}%`, width: `${widthPct}%` }),
			}),
		)
}

export const TimelineTimeAxis = <M>(
	h: Html.H<M>,
	state: TimelineChromeState,
	ticks: ReadonlyArray<number>,
	intervalMs: number,
) =>
	h.div
		.attrs({
			"aria-hidden": "true",
			class: "relative h-full w-full",
			style: styleText({ height: `${TIME_AXIS_HEIGHT}px` }),
		})
		.children(
			Arr.map(ticks, (offset) =>
				h.span
					.attrs({
						class: "pointer-events-none absolute bottom-1 -translate-x-1/2 whitespace-nowrap font-mono text-3xs font-medium text-muted-foreground",
						style: styleText({ left: tickLeft(offset, state) }),
					})
					.children(formatDurationAtStep(offset, intervalMs)),
			),
		)
