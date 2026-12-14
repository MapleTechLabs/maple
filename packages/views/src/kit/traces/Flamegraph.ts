// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { getSpanColorStyle } from "@maple/ui/lib/colors"
import { formatDuration } from "@maple/ui/lib/format"
import { spanStartMs } from "@maple/ui/lib/span-tree"
import type { SpanNode } from "@maple/ui/lib/types"
import { cn } from "@maple/ui/lib/utils"
import {
	Number as Num,
	DateTime,
	Array as Arr,
	Effect,
	Option,
	Queue,
	Schema,
	Stream,
	String as Str,
} from "effect"
import { findSpanById } from "../../service-map/trace-flow/flow-graph"
import {
	type FlamegraphBar,
	type FlamegraphInput,
	type FlamegraphLayout,
	flamegraphBars,
	minimapBars,
	spanAtMinimapPercent,
} from "../../traces/flamegraph-layout"
import { SpanNodeData, toSpanNodes } from "../../traces/trace-data"
import { XmarkIcon } from "../control-icons"
import { stripClass } from "../rule.helpers"
import { Button } from "../Button"
import { Kbd } from "../Display"
import { EmptyMessage } from "../Empty"
import { IconTree } from "../IconTree"
import { ServiceLabel } from "../ServiceLabel"
import { HStack } from "../Stack"
import { StatusDot } from "../StatusDot"
import { styleText } from "../style-text"
import { Tooltip, TooltipPortal } from "../Tooltip"
import { Typography } from "../Typography"
import { SpanTooltipContent } from "./SpanTooltip"

// The trace page's flamegraph (Effect UI), as `../../traces/flamegraph-view` draws it: click a bar to
// select its span (`SelectedSpan`: the page owns the selection), Shift+click to zoom into it, the
// minimap to move the zoom, Reset to leave it. A hover on a bar shows the span's tooltip.

export const FlamegraphProps = Schema.Struct({
	id: Schema.String,
	rootSpans: Schema.Array(SpanNodeData),
	totalDurationMs: Schema.Number,
	traceStartTime: Schema.String,
	/** The services the legend lists. */
	services: Schema.Array(Schema.String),
	/** The page's selected span: ringed in the primary colour. */
	selectedSpanId: Schema.NullOr(Schema.String),
})
export type FlamegraphProps = typeof FlamegraphProps.Type

export const FlamegraphModel = Schema.Struct({
	/** The span zoomed into, if any. */
	focusedSpanId: Schema.NullOr(Schema.String),
})
export type FlamegraphModel = typeof FlamegraphModel.Type

export const FlamegraphMessage = UiSchema.TaggedEnum({
	ClickedBar: { spanId: Schema.String, isShift: Schema.Boolean },
	ClickedReset: {},
	PointedMinimap: { percent: Schema.Finite },
})
export type FlamegraphMessage = typeof FlamegraphMessage.Type

export const FlamegraphEvents = UiSchema.TaggedEnum({
	/** A bar was clicked: the page selects its span. */
	SelectedSpan: { spanId: Schema.String },
})
export type FlamegraphEvents = typeof FlamegraphEvents.Type

const inputs = new WeakMap<ReadonlyArray<SpanNodeData>, FlamegraphInput>()

/** The layout's input, built once per trace (the props' `rootSpans` array). */
export const flamegraphInputOf = (props: FlamegraphProps): FlamegraphInput => {
	const cached = inputs.get(props.rootSpans)
	if (cached !== undefined) return cached
	const input = {
		rootSpans: toSpanNodes(props.rootSpans),
		totalDurationMs: props.totalDurationMs,
		traceStartTime: props.traceStartTime,
		services: props.services,
	}
	inputs.set(props.rootSpans, input)
	return input
}

/** The id a bar's tooltip trigger carries. */
export const barTriggerId = (flamegraphId: string, spanId: string): string => `${flamegraphId}-bar-${spanId}`

/** The zoomed-into span, if it is still in the trace. */
const focusedSpan = (model: FlamegraphModel, input: FlamegraphInput): Option.Option<SpanNode> =>
	Option.flatMap(Option.fromNullishOr(model.focusedSpanId), (spanId) =>
		Option.fromUndefinedOr(findSpanById(input.rootSpans, spanId)),
	)

/** The Model after a message, and the span a plain click selects. */
export const flamegraphStep = (
	input: FlamegraphInput,
	model: FlamegraphModel,
	message: FlamegraphMessage,
): Readonly<{ model: FlamegraphModel; selected: string | null }> => {
	const focus = (spanId: string | null) => ({ model: { focusedSpanId: spanId }, selected: null })
	const unchanged = { model, selected: null }
	return FlamegraphMessage.match(message, {
		ClickedBar: ({ spanId, isShift }) => {
			if (!isShift) return { model, selected: spanId }
			if (model.focusedSpanId === spanId) return focus(null)
			return findSpanById(input.rootSpans, spanId) === undefined ? unchanged : focus(spanId)
		},
		ClickedReset: () => focus(null),
		PointedMinimap: ({ percent }) => {
			const span = spanAtMinimapPercent(input, percent)
			return span === undefined || model.focusedSpanId === span.spanId ? unchanged : focus(span.spanId)
		},
	})
}

const percentOf = (track: Element, clientX: number): number => {
	const rect = track.getBoundingClientRect()
	return rect.width === 0
		? 0
		: Num.multiply(Num.divideUnsafe(Num.subtract(clientX, rect.left), rect.width), 100)
}

/**
 * The flamegraph listens for a bar's click itself, so it reads Shift; it also drives the minimap,
 * where a press or a drag moves the zoom.
 */
export const MountFlamegraph = Mount.makeStream("MountFlamegraph", {}, (element: HTMLElement) =>
	Stream.callback<FlamegraphMessage>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const state = { isDragging: false }
				const closest = (event: Event, selector: string) =>
					event.target instanceof Element ? event.target.closest(selector) : null
				const point = (event: PointerEvent) => {
					const track = element.querySelector("[data-flame-minimap-track]")
					if (track !== null)
						Queue.offerUnsafe(
							queue,
							FlamegraphMessage.PointedMinimap({ percent: percentOf(track, event.clientX) }),
						)
				}
				const onClick = (event: Event) => {
					const spanId = closest(event, "[data-flame-bar]")?.getAttribute("data-flame-bar")
					if (!(event instanceof MouseEvent) || spanId === null || spanId === undefined) return
					Queue.offerUnsafe(
						queue,
						FlamegraphMessage.ClickedBar({ spanId, isShift: event.shiftKey }),
					)
				}
				// A Shift press on a bar zooms; it should not start a text selection.
				const onMouseDown = (event: Event) => {
					if (
						event instanceof MouseEvent &&
						event.shiftKey &&
						closest(event, "[data-flame-bar]") !== null
					)
						event.preventDefault()
				}
				const onPointerDown = (event: Event) => {
					if (
						!(event instanceof PointerEvent) ||
						event.button !== 0 ||
						closest(event, "[data-flame-minimap]") === null
					)
						return
					state.isDragging = true
					point(event)
				}
				const onPointerMove = (event: Event) => {
					if (state.isDragging && event instanceof PointerEvent) point(event)
				}
				const onPointerUp = () => {
					state.isDragging = false
				}
				element.addEventListener("click", onClick)
				element.addEventListener("mousedown", onMouseDown)
				element.addEventListener("pointerdown", onPointerDown)
				window.addEventListener("pointermove", onPointerMove)
				window.addEventListener("pointerup", onPointerUp)
				window.addEventListener("pointercancel", onPointerUp)
				return { onClick, onMouseDown, onPointerDown, onPointerMove, onPointerUp }
			}),
			(listeners) =>
				Effect.sync(() => {
					element.removeEventListener("click", listeners.onClick)
					element.removeEventListener("mousedown", listeners.onMouseDown)
					element.removeEventListener("pointerdown", listeners.onPointerDown)
					window.removeEventListener("pointermove", listeners.onPointerMove)
					window.removeEventListener("pointerup", listeners.onPointerUp)
					window.removeEventListener("pointercancel", listeners.onPointerUp)
				}),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

// VIEW

type H = Html.H<FlamegraphMessage>

const ROW_HEIGHT = 32
const ROW_GAP = 2
const HEADER_HEIGHT = 40
const TICKS = [0, 25, 50, 75, 100] as const
const MINIMAP_ROW = 4

const px = (value: number): string => `${value}px`

const Header = (h: H, focused: Option.Option<SpanNode>) =>
	HStack(h, { align: "center", justify: "between", className: stripClass("bar") }).children(
		HStack(h, {
			gap: "2",
			align: "center",
			className: "text-xs font-medium text-muted-foreground",
		}).children(
			h.span.children("Flamegraph"),
			Option.match(focused, {
				onNone: () => [],
				onSome: (span) => [
					Typography(h, { tone: "subtle" }).children("/"),
					Typography(h, { tone: "foreground", mono: true }).children(span.spanName),
					Typography(h, { tone: "subtle" }).children(`(${formatDuration(span.durationMs)})`),
				],
			}),
		),
		Option.isSome(focused) &&
			Button(h, { variant: "ghost", size: "sm", className: "h-6 gap-1 text-xs" }, [
				IconTree(h, XmarkIcon, "XmarkIcon"),
				"Reset",
			]).on("click", FlamegraphMessage.ClickedReset()),
	)

const colorStyle = (span: SpanNode): Readonly<Record<string, string>> => {
	const style = getSpanColorStyle(span.spanName, span.serviceName)
	return {
		"--series-color": style.backgroundColor,
		"background-color": "var(--series-color)",
		"--series-ink": style.color,
		color: "var(--series-ink)",
	}
}

const Minimap = (h: H, input: FlamegraphInput, focused: SpanNode) => {
	const { bars, maxDepth } = minimapBars(input)
	const traceStartMs =
		Option.getOrUndefined(DateTime.make(input.traceStartTime))?.epochMilliseconds ?? Number.NaN
	const left = Num.multiply(
		Num.divideUnsafe(Num.subtract(spanStartMs(focused), traceStartMs), input.totalDurationMs),
		100,
	)
	const width = Num.multiply(Num.divideUnsafe(focused.durationMs, input.totalDurationMs), 100)
	return h.div
		.attrs({
			class: "relative border-b bg-surface-faint cursor-crosshair select-none touch-none",
			style: styleText({
				height: px(
					Num.ReducerMin.combine(
						Num.sum(Num.multiply(Num.increment(maxDepth), MINIMAP_ROW), 8),
						60,
					),
				),
			}),
			"data-flame-minimap": "",
		})
		.children(
			h.div.attrs({ class: "absolute inset-x-3 inset-y-1", "data-flame-minimap-track": "" }).children(
				Arr.map(bars, (bar) =>
					h.div.attrs({
						class: "absolute opacity-80",
						style: styleText({
							top: px(Num.multiply(bar.depth, MINIMAP_ROW)),
							left: `${bar.leftPercent}%`,
							width: `${Num.ReducerMax.combine(bar.widthPercent, 0.3)}%`,
							height: px(Num.decrement(MINIMAP_ROW)),
							...(bar.span.statusCode === "Error"
								? { "background-color": "var(--destructive)" }
								: colorStyle(bar.span)),
						}),
					}),
				),
			),
			// In the track's coordinates, so the box sits over the spans it frames.
			h.div.class("pointer-events-none absolute inset-x-3 inset-y-0").children(
				h.div.attrs({
					class: "absolute inset-y-0 border-2 border-primary bg-primary-a3",
					style: styleText({ left: `${left}%`, width: `${Num.ReducerMax.combine(width, 2)}%` }),
				}),
			),
			h.div
				.class("absolute right-3 top-1 text-4xs font-medium text-foreground-subtle")
				.children("Minimap"),
		)
}

const barClass = (bar: FlamegraphBar, isFocused: boolean, isSelected: boolean): string =>
	cn(
		"absolute flex items-center overflow-hidden px-2 text-left font-mono text-2xs font-medium cursor-pointer",
		"hover:brightness-125 active:brightness-125 hover:z-10 active:z-10",
		bar.span.statusCode === "Error" && "bg-destructive-solid text-on-fill",
		isFocused && "ring-2 ring-foreground ring-offset-1 ring-offset-background",
		isSelected && "ring-2 ring-primary ring-offset-1 ring-offset-background z-20",
	)

const barStyle = (bar: FlamegraphBar): Readonly<Record<string, string>> => {
	const geometry = {
		top: px(Num.multiply(bar.lane, Num.sum(ROW_HEIGHT, ROW_GAP))),
		left: `${bar.leftPercent}%`,
		width: `${Num.ReducerMax.combine(bar.widthPercent, 0.5)}%`,
		height: px(ROW_HEIGHT),
		opacity: String(Num.ReducerMax.combine(Num.subtract(1, Num.multiply(bar.depth, 0.06)), 0.5)),
	}
	// An error bar takes its colour from `bg-severity-error` instead.
	return bar.span.statusCode === "Error" ? geometry : { ...geometry, ...colorStyle(bar.span) }
}

/** One bar, a delegated trigger of the flamegraph's tooltip; `h.lazy` skips it while it is unchanged. */
const Bar = (h: H, bar: FlamegraphBar, flamegraphId: string, isFocused: boolean, isSelected: boolean) =>
	h.button
		.key(bar.span.spanId)
		.attrs({
			type: "button",
			id: barTriggerId(flamegraphId, bar.span.spanId),
			// A target of the tooltip's `targets` part, which reads its `id`.
			"data-base-ui-tooltip-trigger": "",
			// Owned here: an empty `data-tooltip` keeps the delegated host (`tooltip-host.ts`) off it.
			"data-tooltip": "",
			"data-flame-bar": bar.span.spanId,
			class: barClass(bar, isFocused, isSelected),
			style: styleText(barStyle(bar)),
			// A bar too narrow for its label still names its span.
			"aria-label": bar.widthPercent > 3 ? undefined : bar.span.spanName,
		})
		.children(
			bar.widthPercent > 3 && [
				Typography(h, { truncate: true }).children(bar.span.spanName),
				bar.widthPercent > 12 &&
					h.span.class("ml-1 truncate text-3xs opacity-60").children(bar.span.serviceName),
				h.span
					.class("ml-auto shrink-0 pl-2 text-3xs opacity-70")
					.children(formatDuration(bar.span.durationMs)),
			],
		)

const Footer = (h: H, services: ReadonlyArray<string>) =>
	HStack(h, {
		align: "center",
		justify: "between",
		className: "border-t bg-surface-sunken px-3 py-2 text-2xs text-muted-foreground",
	}).children(
		HStack(h, { gap: "3", align: "center", className: "text-foreground-faint" }).children(
			h.span.children(Kbd(h, "h-4 font-mono text-3xs").children("Click"), " select"),
			h.span.children(Kbd(h, "h-4 font-mono text-3xs").children("Shift+Click"), " zoom"),
		),
		HStack(h, { gap: "3", align: "center" }).children(
			Arr.map(services, (service) =>
				ServiceLabel(h, { serviceName: service, dot: "md", weight: "medium", truncate: "none" }),
			),
			HStack(h, { gap: "1.5", align: "center" }).children(
				StatusDot(h, { tone: "crit", size: "xl" }),
				Typography(h, { weight: "medium" }).children("Error"),
			),
		),
	)

/** The bars and their one tooltip; a hover re-runs this view, where each bar is an `h.lazy` hit. */
const Lanes = (
	h: H,
	input: FlamegraphInput,
	props: FlamegraphProps,
	model: FlamegraphModel,
	layout: FlamegraphLayout,
) =>
	Tooltip(h, {
		key: `${props.id}-tooltip`,
		props: { id: `${props.id}-tooltip`, side: "top" },
		view: (tooltip) => {
			const span = tooltip.isMounted ? spanOfTrigger(props.id, layout, tooltip.triggerId) : undefined
			return tooltip
				.targets(
					h.div.attrs({
						class: "relative px-3 pt-2",
						style: styleText({
							height: px(
								Num.sum(Num.multiply(layout.totalLanes, Num.sum(ROW_HEIGHT, ROW_GAP)), 8),
							),
						}),
					}),
				)
				.children(
					Arr.map(TICKS, (pct) =>
						h.div.attrs({
							class: "absolute top-0 bottom-0 border-l border-dashed border-foreground/[0.06] pointer-events-none",
							style: styleText({ left: `${pct}%` }),
						}),
					),
					Arr.map(layout.bars, (bar) =>
						h.lazy(
							Bar,
							bar,
							props.id,
							model.focusedSpanId === bar.span.spanId,
							props.selectedSpanId === bar.span.spanId,
						),
					),
					TooltipPortal(h, tooltip, { className: "max-w-sm" })?.children(
						span === undefined
							? []
							: SpanTooltipContent(h, span, {
									totalDurationMs: input.totalDurationMs,
									traceStartTime: input.traceStartTime,
								}),
					),
				)
		},
	})

const Body = (
	h: H,
	input: FlamegraphInput,
	props: FlamegraphProps,
	model: FlamegraphModel,
	focused: Option.Option<SpanNode>,
	layout: FlamegraphLayout,
) => {
	const spanMs = Option.match(focused, {
		onNone: () => props.totalDurationMs,
		onSome: (span) => span.durationMs,
	})
	return h.div
		.attrs({
			class: "relative overflow-x-auto",
			style: styleText({
				height: px(
					Num.sum(
						Num.sum(Num.multiply(layout.totalLanes, Num.sum(ROW_HEIGHT, ROW_GAP)), HEADER_HEIGHT),
						8,
					),
				),
			}),
		})
		.children(
			HStack(h, {
				align: "end",
				className: "sticky top-0 z-10 h-10 border-b bg-background px-3 pb-2",
			}).children(
				Arr.map(TICKS, (pct) =>
					h.div
						.attrs({
							class: "absolute text-2xs font-medium text-muted-foreground",
							style: styleText({ left: `calc(${pct}% + 12px)`, transform: "translateX(-50%)" }),
						})
						.children(formatDuration(Num.divideUnsafe(Num.multiply(spanMs, pct), 100))),
				),
			),
			Lanes(h, input, props, model, layout),
		)
}

const spansById = new WeakMap<FlamegraphLayout, Map<string, SpanNode>>()

/** The span a bar's trigger id names, among the bars laid out now; any flamegraph's id reads it. */
const spanOfTrigger = (flamegraphId: string, layout: FlamegraphLayout, id: string): SpanNode | undefined => {
	const cached = spansById.get(layout)
	const bySpanId = cached ?? new Map(Arr.map(layout.bars, (bar) => [bar.span.spanId, bar.span]))
	if (cached === undefined) spansById.set(layout, bySpanId)
	const prefix = barTriggerId(flamegraphId, "")
	return Str.startsWith(prefix)(id) ? bySpanId.get(Str.slice(prefix.length)(id)) : undefined
}

/** Header, minimap while zoomed, the bars with their tooltip, the legend. */
const FlamegraphView = (h: H, props: FlamegraphProps, model: FlamegraphModel) => {
	if (props.rootSpans.length === 0)
		return EmptyMessage(h, { className: "border p-8 text-sm" }).children("No spans found for this trace")
	const input = flamegraphInputOf(props)
	const focused = focusedSpan(model, input)
	const layout = flamegraphBars(input, Option.getOrUndefined(focused))
	return h.div
		.class("border")
		.onMount(MountFlamegraph({}))
		.children(
			Header(h, focused),
			Option.match(focused, { onNone: () => [], onSome: (span) => [Minimap(h, input, span)] }),
			Body(h, input, props, model, focused, layout),
			Footer(h, input.services),
		)
}

const FlamegraphDef = Html.component({
	name: "Flamegraph",
	props: FlamegraphProps,
	model: FlamegraphModel,
	message: FlamegraphMessage,
	events: FlamegraphEvents,
})

/** The flamegraph: `Flamegraph(h, { props, onEmit: { SelectedSpan } })`. */
export const Flamegraph = FlamegraphDef.make({
	init: () => ({ focusedSpanId: null }),
	update: ($, message) => {
		const next = flamegraphStep(flamegraphInputOf($.props), $.model, message)
		return next.selected === null
			? $.set(next.model)
			: $.emit(FlamegraphEvents.SelectedSpan({ spanId: next.selected }))
	},
	view: (h, model) => FlamegraphView(h, h.props, model),
})

/** The flamegraph drawn at a given Model (zoomed into a span): tests and lab stills. */
export const flamegraphProbe = (model: FlamegraphModel) =>
	FlamegraphDef.make({
		init: () => model,
		update: ($) => $.model,
		view: (h, current) => FlamegraphView(h, h.props, current),
	})
