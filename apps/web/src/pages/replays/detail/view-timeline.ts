import { StatusDot } from "@maple/views/kit/StatusDot"
import { clockWindowOf } from "./derive"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { countLabel, formatDuration } from "@maple/ui/lib/format"
import { formatClock } from "@maple/ui/lib/replay-format"
import { parseAttributes } from "@maple/ui/lib/span-tree"
import { cn } from "@maple/ui/lib/utils"
import { Badge, Kbd } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { HttpSpanLabel } from "@maple/views/kit/HttpSpanLabel"
import { DisclosureChevron } from "@maple/views/kit/DisclosureChevron"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Option, Order } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { AppRoute, hrefOf } from "../../../route"
import { MARKER_LABELS, MARKER_STYLES } from "../recording/replay-meta"
import { parseChTimestampMs, spanRange } from "../recording/replay-timeline"
import { ReplayDetailMessage as Message } from "./messages"
import type { Model, SpanRow, TraceSummary } from "./model"
import {
	bufferedTrack,
	idleBandsTrack,
	markersTrack,
	type Playhead,
	playheadOf,
	scrubHandle,
	scrubSurface,
} from "./view-player"

// The replay editor timeline.

type H = Html.H<Message>

const LANE_GUTTER = "w-28 sm:w-36"
const KINDS = ["click", "input", "scroll", "nav"] as const

const pct = (ms: number, totalMs: number): number =>
	totalMs <= 0
		? 0
		: Num.ReducerMin.combine(
				100,
				Num.ReducerMax.combine(0, Num.multiply(Num.divideUnsafe(ms, totalMs), 100)),
			)

export const markerLegend = (h: H) =>
	HStack(h, {
		align: "center",
		wrap: true,
		as: "ul",
		className: "gap-x-3 gap-y-1 text-3xs text-muted-foreground",
	})
		.attr("aria-label", "Activity marker legend")
		.children(
			Arr.map(KINDS, (kind) =>
				HStack(h, { gap: "1.5", as: "li" }).children(
					StatusDot(h, {
						tone: "custom",
						className: cn("rounded-full ring-1 ring-card", MARKER_STYLES[kind]),
					}),
					MARKER_LABELS[kind],
				),
			),
		)

const timeRuler = (h: H, totalMs: number) => {
	const ticks = Arr.makeBy(7, (i) => Num.divideUnsafe(Num.multiply(totalMs, i), 6))
	return HStack(h, {
		align: "stretch",
		className: "border-b border-border-subtle bg-surface-faint",
	}).children(
		h.div.class(cn(LANE_GUTTER, "shrink-0 border-r border-border-subtle")),
		h.div.class("relative h-5 flex-1").children(
			Arr.map(ticks, (ms, i) =>
				h.span
					.class(
						cn(
							"absolute top-0 -translate-x-1/2 px-1 text-3xs tabular-nums text-muted-foreground",
							i === 0 && "translate-x-0",
							i === Num.decrement(ticks.length) && "-translate-x-full",
							i !== 0 &&
								i !== 3 &&
								i !== Num.decrement(ticks.length) &&
								"@max-[500px]/timeline:hidden",
						),
					)
					.attr("style", styleText({ left: `${pct(ms, totalMs)}%` }))
					.children(formatClock(ms)),
			),
		),
	)
}

const activityTrack = (h: H, model: Model, playhead: Playhead) =>
	HStack(h, { align: "stretch", className: "border-b border-border-subtle" }).children(
		activityGutter(h),
		h.div
			.class("relative h-9 flex-1")
			.children(
				h.div
					.class(
						"absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-muted",
					)
					.children(
						bufferedTrack(h, model),
						idleBandsTrack(h, model),
						h.div
							.class("relative h-full rounded-full bg-primary")
							.attr(
								"style",
								styleText({ width: `${pct(playhead.currentMs, playhead.totalMs)}%` }),
							),
					),
				markersTrack(h, model),
			),
	)

const activityGutter = (h: H) =>
	HStack(h, {
		gap: "1.5",
		className: cn(
			LANE_GUTTER,
			"shrink-0 border-r border-border-subtle px-3 py-2 text-xs font-medium text-muted-foreground",
		),
	}).children(Icon(h, "CursorIcon", { className: "size-3.5" }), "Activity")

/** The text both empty traces states share (the track and the rail's tab). */
export const noLinkedTraces = (
	code: View.Content<Message>,
): ReadonlyArray<View.Content<Message> | string> => [
	"No backend traces were linked to this session. Correlation populates automatically when the page is instrumented with ",
	code,
	" ",
	"tracing.",
]

const tracesHeader = (h: H, count: number | null) =>
	h.div.class("border-b border-border-subtle bg-surface-faint").children(tracesHeaderLabel(h, count))

const tracesHeaderLabel = (h: H, count: number | null) =>
	Eyebrow(
		h,
		{
			as: "div",
			variant: "label",
			className: "flex items-center gap-2 px-3 py-1.5",
		},
		[
			Icon(h, "PulseIcon", { className: "size-3.5" }),
			"Traces",
			...(count !== null && count > 0
				? [
						Badge(h, {
							variant: "live",
							pill: true,
							size: "xs",
							className: "tabular-nums",
						}).children(String(count)),
					]
				: []),
		],
	)

/** What the traces track reads: its rows only move when the recording or the traces change. */
const tracesOf = (model: Model) => ({
	traceSummaries: model.traceSummaries,
	spans: model.spans,
	expandedTraces: model.expandedTraces,
	...clockWindowOf(model),
})
type TracesView = ReturnType<typeof tracesOf>

const rangeOf = (view: TracesView, startTime: string, durationMs: number) =>
	spanRange({
		spanStartIso: startTime,
		durationMs,
		recordingStartEpochMs: view.startTime,
		realTotalMs: view.totalMs,
	})

/** A bar's tooltip: what fired, when on the recording's clock, and for how long. */
const firedAt = (name: string, range: ReturnType<typeof rangeOf>, durationMs: number): string =>
	`${name}: fired at ${formatClock(range.startMs)} · ${Num.round(durationMs, 0)}ms${range.outOfRange ? " · outside recording" : ""}`

const spanRowItem = (h: H, view: TracesView, span: SpanRow) => {
	const range = rangeOf(view, span.startTime, span.durationMs)
	const leftPct = pct(range.startMs, view.totalMs)
	const widthPct = Num.ReducerMax.combine(0.4, Num.subtract(pct(range.endMs, view.totalMs), leftPct))
	return HStack(h, { align: "stretch" })
		.key(span.spanId)
		.children(
			h.div
				.class(cn(LANE_GUTTER, "shrink-0 truncate border-r border-border-subtle px-2 py-1 pl-6"))
				.attr("title", `${span.serviceName} · ${span.spanName}`)
				.children(
					HttpSpanLabel(h, {
						spanName: span.spanName,
						spanAttributes: span.spanAttributes,
						spanKind: span.spanKind,
						className: "text-3xs",
						textClassName: typographyClass({ size: "3xs", tone: "muted" }),
					}),
				),
			Pressable(h, { className: "relative h-5 flex-1 cursor-pointer" })
				.attrs(tooltipTrigger(firedAt(span.spanName, range, span.durationMs)))
				.on("click", Message.RequestedSeek({ offsetMs: range.startMs }))
				.children(
					h.span
						.class(
							cn(
								"absolute top-1/2 h-2.5 -translate-y-1/2 rounded-sm hover:brightness-110 active:brightness-110",
								span.statusCode === "Error" ? "bg-severity-error" : "bg-primary/70",
								range.outOfRange && "opacity-50",
							),
						)
						.attr(
							"style",
							styleText({ left: `${leftPct}%`, width: `${widthPct}%`, minWidth: "4px" }),
						),
				),
		)
}

const BY_START = Order.mapInput(Order.Number, (span: SpanRow) => parseChTimestampMs(span.startTime))

const spanLane = (h: H, view: TracesView, traceId: string) => {
	const data = view.spans[traceId] ?? AsyncData.Loading()
	return AsyncData.matchData(data, {
		onEmpty: () =>
			h.div.class("bg-surface-faint px-3 py-2").children(Skeleton(h, { className: "h-3 w-1/2" })),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				variant: "inline",
				title: "Couldn't load spans for this trace",
				className: "bg-surface-faint px-3 py-2",
			}),
		onData: (spans) =>
			spans.length === 0
				? EmptyMessage(h, { fill: "faint", size: "2xs", className: "py-2" }).children(
						"No spans in this trace",
					)
				: h.div
						.class("max-h-56 space-y-px overflow-y-auto bg-surface-faint py-1")
						.children(Arr.map(Arr.sort(spans, BY_START), (span) => spanRowItem(h, view, span))),
	})
}

const traceRow = (h: H, view: TracesView, summary: TraceSummary) => {
	const isExpanded = view.expandedTraces.includes(summary.traceId)
	const range = rangeOf(view, summary.startTime, summary.durationMs)
	const isError = summary.hasError > 0
	const leftPct = pct(range.startMs, view.totalMs)
	const widthPct = Num.ReducerMax.combine(0.6, Num.subtract(pct(range.endMs, view.totalMs), leftPct))
	return h.li
		.class("border-b border-border-subtle last:border-b-0")
		.key(summary.traceId)
		.children(
			HStack(h, { align: "stretch" }).children(
				HStack(h, {
					gap: "1.5",
					className: cn(LANE_GUTTER, "shrink-0 border-r border-border-subtle pr-2 pl-2 text-xs"),
				}).children(
					IconButton(
						h,
						{
							label: isExpanded
								? "Hide spans"
								: `Show ${countLabel(summary.spanCount, "span")}`,
							size: "icon-xs",
							variant: "ghost-muted",
							className: "size-5 sm:size-5",
						},
						[DisclosureChevron(h, { isOpen: isExpanded })],
					)
						.attr("aria-expanded", isExpanded ? "true" : "false")
						.on(
							"click",
							Message.ToggledTraceSpans({
								traceId: summary.traceId,
								startTime: summary.startTime,
							}),
						),
					SelectableRow(h, {
						href: hrefOf(
							AppRoute.Trace({
								traceId: summary.traceId,
								search: { t: summary.startTime },
							}),
						),
						isSelected: false,
						className:
							"group/trace flex min-w-0 flex-1 items-center rounded-sm px-1 py-1.5 text-left hover:bg-surface-sunken active:bg-surface-sunken",
					})
						.attrs({ target: "_blank", rel: "noreferrer" })
						.attrs(
							tooltipTrigger(
								`Open trace in new tab · ${summary.rootServiceName} · ${countLabel(summary.spanCount, "span")}`,
							),
						)
						.children(
							VStack(h, { gap: "0.5", shrink: true, grow: true, as: "span" }).children(
								HStack(h, {
									gap: "1",
									align: "center",
									as: "span",
									className: "truncate font-medium leading-tight text-foreground",
								}).children(
									HttpSpanLabel(h, {
										spanName: summary.rootSpanName || "trace",
										spanAttributes: parseAttributes(summary.rootSpanAttributes),
										...Option.match(Option.fromUndefinedOr(summary.rootSpanKind), {
											onNone: () => undefined,
											onSome: (rootSpanKind) => ({
												spanKind: rootSpanKind,
											}),
										}),
										className: "min-w-0",
										textClassName: "truncate",
									}),
									Icon(h, "ExternalLinkIcon", {
										className:
											"size-3 shrink-0 text-muted-foreground opacity-0 group-hover/trace:opacity-100",
									}),
								),
								Typography(h, {
									size: "3xs",
									tone: "muted",
									mono: true,
									truncate: true,
									className: "block leading-tight",
								}).children(summary.rootServiceName),
							),
						),
				),
				Pressable(h, { className: "relative h-11 flex-1 cursor-pointer" })
					.attrs(tooltipTrigger(firedAt(summary.rootSpanName, range, summary.durationMs)))
					.on("click", Message.RequestedSeek({ offsetMs: range.startMs }))
					.children(
						Badge(h, {
							variant: isError ? "destructive" : "default",
							size: "xs",
							className: cn(
								"absolute top-1/2 h-5 -translate-y-1/2 justify-start overflow-hidden px-1.5 sm:h-5",
								range.outOfRange &&
									"opacity-60 outline-1 outline-dashed outline-on-fill/70 -outline-offset-1",
							),
						})
							.attr(
								"style",
								styleText({ left: `${leftPct}%`, width: `${widthPct}%`, minWidth: "6px" }),
							)
							.children(
								Typography(h, { truncate: true }).children(
									formatDuration(summary.durationMs),
								),
							),
					),
			),
			isExpanded ? [spanLane(h, view, summary.traceId)] : [],
		)
}

const tracesTrack = (h: H, view: TracesView, traceIds: ReadonlyArray<string>) => {
	if (traceIds.length === 0)
		return h.div.children(
			tracesHeader(h, 0),
			EmptyMessage(h, { prose: true }).children(
				noLinkedTraces(Typography(h, { mono: true }).children("@maple-dev/browser")),
			),
		)
	return h.div.children(
		AsyncData.matchData(view.traceSummaries.data, {
			onEmpty: () => [
				tracesHeader(h, null),
				h.div
					.class("space-y-2 px-3 py-3")
					.children(
						Skeleton(h, { className: "h-4 w-2/3" }),
						Skeleton(h, { className: "h-4 w-1/2" }),
					),
			],
			onFailure: (failure) => [
				tracesHeader(h, null),
				ErrorState(h, {
					failure,
					variant: "inline",
					title: "Couldn't load correlated traces",
					onRetry: Message.ClickedRetryTraces(),
					className: "px-3",
				}),
			],
			onData: (summaries) => [
				tracesHeader(h, summaries.length),
				summaries.length === 0
					? EmptyMessage(h).children(
							"Linked traces aren't available yet, they may still be ingesting",
						)
					: h.ul
							.class("max-h-72 overflow-y-auto")
							.children(Arr.map(summaries, (summary) => traceRow(h, view, summary))),
			],
		}),
	)
}

const timelineHeader = (h: H) =>
	HStack(h, {
		gap: "3",
		align: "center",
		justify: "between",
		className: "border-b border-border bg-surface-sunken px-3 py-2",
	}).children(
		Eyebrow(h, { variant: "label" }, ["Timeline"]),
		markerLegend(h),
		h.span
			.class("hidden items-center gap-1 text-3xs text-muted-foreground @min-[600px]/timeline:flex")
			.children(
				Kbd(h).children("Space"),
				"Play / pause",
				Kbd(h, "ml-2").children("←"),
				Kbd(h).children("→"),
				"5s",
				Kbd(h, "ml-2").children("?"),
				"Shortcuts",
			),
	)

/** The timeline panel: legend, ruler, activity, traces, one playhead over them.  */
export const replayTimeline = (h: H, model: Model, traceIds: ReadonlyArray<string>) => {
	const playhead = playheadOf(model)
	// Without a recording the ruler spans the session, where a playhead stuck at 0 would mean nothing.
	const isPlayable = playhead.totalMs > 0
	const hasBars =
		traceIds.length > 0 &&
		Option.exists(AsyncData.getData(model.traceSummaries.data), (rows) => rows.length > 0)
	return Panel(h, { raised: true, className: "@container/timeline" }).children(
		timelineHeader(h),
		h.div
			.class("relative")
			.children(
				h.div
					.class("relative")
					.children(
						timeRuler(h, clockWindowOf(model).totalMs),
						activityTrack(h, model, playhead),
						scrubSurface(h, model, "timeline").children(
							isPlayable && scrubHandle(h, pct(playhead.currentMs, playhead.totalMs), true),
						),
						isPlayable && !hasBars && playheadLine(h, playhead),
					),
				tracesTrack(h, tracesOf(model), traceIds),
				isPlayable && hasBars && playheadLine(h, playhead),
			),
	)
}

const playheadLine = (h: H, playhead: Playhead) =>
	h.div
		.class("pointer-events-none absolute inset-y-0 right-0 left-28 sm:left-36")
		.children(
			h.div
				.class("absolute inset-y-0 w-px bg-primary/80")
				.attr("style", styleText({ left: `${pct(playhead.currentMs, playhead.totalMs)}%` })),
		)
