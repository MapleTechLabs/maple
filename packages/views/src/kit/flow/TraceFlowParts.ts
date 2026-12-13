// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { sqrt } from "@maple/math"
import type { Html } from "effect/ui/html"
import { type CacheInfo, cacheResultStyles } from "@maple/ui/lib/cache"
import { formatDuration } from "@maple/ui/lib/format"
import { httpStatusTone } from "@maple/ui/lib/http"
import { shortId } from "@maple/ui/lib/ids"
import { TONE_SOFT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { getSmoothStepPath, Position } from "@xyflow/system"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { pickAttr } from "../../service-map/trace-flow/cloud-platforms"
import type { AggregatedDuration, FlowEdgeData, FlowNodeData } from "../../service-map/trace-flow/flow-graph"
import {
	describeSpan,
	type SpanCategory,
	type SpanDescription,
} from "../../service-map/trace-flow/span-category"
import type { XY } from "../../service-map/xyflow/geometry"
import { toneBoxClass } from "../tone-box"
import { typographyClass } from "../typography.helpers"
import { Badge } from "../Display"
import { FlowIcon } from "../FlowIcon"
import { ServiceLabel } from "../ServiceLabel"
import { HStack, VStack } from "../Stack"
import { Typography } from "../Typography"
import { FlowHandle } from "./FlowCanvas"

// The trace flow's node card, edge and legend (Effect UI), as `../../service-map/trace-flow`'s
// `node-card`, `edge` and `legend` draw them.

const HANDLE_CLASSES = "!opacity-0 !w-0 !h-0 !min-w-0 !min-h-0"

const formatCombinedDuration = (isCombined: boolean, single: number, aggregated: AggregatedDuration) => {
	if (!isCombined) {
		const formatted = formatDuration(single)
		return { main: formatted, tooltip: formatted }
	}
	const avg = formatDuration(aggregated.avg)
	return {
		main: `avg ${avg}`,
		tooltip: `Avg: ${avg} | Min: ${formatDuration(aggregated.min)} | Max: ${formatDuration(aggregated.max)} | Total: ${formatDuration(aggregated.total)}`,
	}
}

const CacheSystemIcon = <M>(h: Html.H<M>, system: CacheInfo["system"], size: number) =>
	system !== null && Str.toLowerCase(system) === "redis"
		? FlowIcon(h, "RedisIcon", { size, className: "shrink-0" })
		: FlowIcon(h, "DatabaseIcon", { size, className: "shrink-0 text-current" })

const primaryText = (span: FlowNodeData["span"], desc: SpanDescription): string => {
	const { httpInfo, cacheInfo, category } = desc
	if (category.id === "cache" && cacheInfo) {
		const op = cacheInfo.operation === null ? undefined : Str.toUpperCase(cacheInfo.operation)
		const name = cacheInfo.name ?? span.spanName
		return op ? `${op} ${name}` : name
	}
	if ((category.id === "http" || category.id === "server") && httpInfo)
		return `${httpInfo.method} ${httpInfo.route ?? span.spanName}`
	if (category.id === "db") {
		const operation = pickAttr(span.spanAttributes, "db.operation.name", "db.operation")
		const table = pickAttr(span.spanAttributes, "db.collection.name")
		if (operation) return table ? `${operation} ${table}` : operation
	}
	return span.spanName
}

const BADGE_BASE = "shrink-0 rounded-sm px-1.5 py-0.5 text-3xs font-semibold"

const StatusBadge = <M>(h: Html.H<M>, desc: SpanDescription, isError: boolean, statusCode: string) => {
	const { platform, cacheInfo, httpInfo } = desc
	if (platform?.outcome?.bad)
		return h.span
			.attrs({ class: cn(BADGE_BASE, toneBoxClass("error")), title: `${platform.label} outcome` })
			.children(platform.outcome.value)
	if (cacheInfo?.result)
		return h.span
			.class(cn(BADGE_BASE, "font-mono", cacheResultStyles[cacheInfo.result]))
			.children(cacheInfo.result === "hit" ? "HIT" : "MISS")
	if (httpInfo?.statusCode != null) {
		const code = httpInfo.statusCode
		const tone = httpStatusTone(code)
		return h.span
			.class(
				cn(
					BADGE_BASE,
					"font-mono",
					code >= 200 && code < 300 && "bg-severity-info-a2 text-severity-info",
					code >= 300 && code < 400 && "bg-chart-p50/15 text-chart-p50",
					tone !== "neutral" && TONE_SOFT[tone],
					code < 200 && "text-muted-foreground",
				),
			)
			.children(String(code))
	}
	if (isError)
		return h.span.class(cn(BADGE_BASE, "bg-severity-error-a2 text-severity-error")).children("Error")
	if (statusCode === "Ok")
		return h.span.class(cn(BADGE_BASE, "bg-severity-info-a2 text-severity-info")).children("OK")
	return null
}

const MissingCard = <M>(h: Html.H<M>, nodeId: string, data: FlowNodeData, isSelected: boolean) => [
	FlowHandle(h, nodeId, "target", "top", HANDLE_CLASSES),
	h.div
		.class(
			cn(
				"relative w-[280px] rounded-lg border-2 border-dashed border-foreground-faint bg-surface-well",
				"flex flex-col gap-1 px-3 py-2",
				isSelected && "ring-2 ring-primary ring-offset-2 ring-offset-background",
			),
		)
		.children(
			HStack(h, { gap: "1.5", align: "center", shrink: true, className: "text-2xs" }).children(
				Typography(h, { tone: "muted", weight: "semibold" }).children("Missing span"),
				h.span.class("flex-1"),
				h.span
					.attrs({
						class: cn(
							typographyClass({ mono: true }),
							typographyClass({ tone: "subtle", truncate: true }),
						),
						title: data.span.spanId,
					})
					.children(shortId(data.span.spanId, "span")),
			),
			Typography(h, { size: "3xs", tone: "faint", as: "div", className: "italic" }).children(
				"Not ingested or dropped",
			),
		),
	FlowHandle(h, nodeId, "source", "bottom", HANDLE_CLASSES),
]

const spanIsError = (statusCode: string, httpError: boolean) =>
	statusCode === "Error" || (statusCode !== "Ok" && httpError)

/** The node's children: handles around the span card. */
export const FlowSpanNode = <M>(h: Html.H<M>, nodeId: string, data: FlowNodeData, isSelected: boolean) => {
	const { span, count, combinedSpans, aggregatedDuration, totalDurationMs } = data
	if (span.isMissing) return MissingCard(h, nodeId, data, isSelected)
	const isCombined = count > 1
	const desc = describeSpan(span)
	const { category, httpInfo, cacheInfo } = desc
	const isError =
		spanIsError(span.statusCode, httpInfo?.isError ?? false) ||
		(isCombined && Arr.some(combinedSpans, (s) => s.statusCode === "Error"))
	const { main, tooltip } = formatCombinedDuration(isCombined, span.durationMs, aggregatedDuration)
	const railDurationMs = isCombined ? aggregatedDuration.avg : span.durationMs
	const costFraction =
		totalDurationMs > 0
			? Num.ReducerMin.combine(
					1,
					Num.ReducerMax.combine(0.02, sqrt(Num.divideUnsafe(railDurationMs, totalDurationMs))),
				)
			: 0
	const text = primaryText(span, desc)
	return [
		FlowHandle(h, nodeId, "target", "top", HANDLE_CLASSES),
		h.div
			.class(
				cn(
					"relative w-[280px] rounded-lg border bg-card shadow-raised hover:shadow-popup active:shadow-popup",
					isError && "border-severity-error-a3 bg-severity-error-a1",
					isSelected && "ring-2 ring-primary ring-offset-2 ring-offset-background shadow-popup",
					isCombined &&
						"before:absolute before:inset-0 before:-z-10 before:translate-x-1.5 before:translate-y-1.5 before:rounded-lg before:border before:bg-card",
				),
			)
			.children(
				isCombined &&
					Badge(h, {
						variant: "muted",
						pill: true,
						size: "xs",
						mono: true,
						className: "absolute -top-2 -right-2",
					}).children("×", String(count)),
				HStack(h, { gap: "2", align: "center", className: "p-2 pb-2.5 pr-2.5" }).children(
					h.span
						.class(
							cn(
								"flex size-6 shrink-0 items-center justify-center rounded-md",
								isError
									? "bg-severity-error-a2 text-severity-error"
									: cn(category.accent.soft, category.accent.text),
							),
						)
						.children(
							category.id === "cache" && cacheInfo?.system
								? CacheSystemIcon(h, cacheInfo.system, 14)
								: FlowIcon(h, category.icon, { size: 14 }),
						),
					VStack(h, { gap: "0.5", shrink: true, grow: true }).children(
						HStack(h, { gap: "1.5", shrink: true }).children(
							h.span
								.attrs({
									class: cn(
										"block min-w-0 truncate",
										"font-mono",
										"flex-1 text-2xs font-medium text-foreground",
									),
									title: text,
								})
								.children(text),
							StatusBadge(h, desc, isError, span.statusCode),
						),
						HStack(h, {
							gap: "1.5",
							align: "center",
							shrink: true,
							className: typographyClass({ size: "3xs", tone: "muted" }),
						}).children(
							ServiceLabel(h, { serviceName: span.serviceName, dot: "sm" }),
							Typography(h, { tone: "faint", className: "shrink-0" }).children("·"),
							h.span.class("shrink-0").children(category.label),
							h.span.class("flex-1"),
							Typography(h, { numeric: true, className: "shrink-0" })
								.attrs({ title: tooltip })
								.children(main),
						),
					),
				),
				h.div
					.class(
						"absolute inset-x-0 bottom-0 h-[3px] overflow-hidden rounded-b-lg-inset bg-surface-sunken",
					)
					.children(
						h.div.attrs({
							class: cn("h-full", isError ? "bg-severity-error" : category.accent.rail),
							style: `width: ${Num.multiply(costFraction, 100)}%`,
						}),
					),
			),
		FlowHandle(h, nodeId, "source", "bottom", HANDLE_CLASSES),
	]
}

const LABEL_SHARE_THRESHOLD = 0.05

const strokeWidthForShare = (share: number): number =>
	Num.ReducerMin.combine(4, Num.sum(1.5, Num.multiply(2.5, sqrt(Num.ReducerMax.combine(0, share)))))

const formatShare = (share: number): string | undefined => {
	const pct = Num.round(Num.multiply(share, 100), 0)
	return pct >= 1 ? `${pct}%` : undefined
}

const LabelContent = <M>(h: Html.H<M>, data: FlowEdgeData, hovered: boolean) => {
	const { isError, isMissing, share, count } = data
	if (!(hovered || isError || count > 1 || share >= LABEL_SHARE_THRESHOLD)) return null
	if (isMissing)
		return hovered ? [Typography(h, { tone: "subtle", className: "italic" }).children("no data")] : null
	if (hovered) {
		const sharePct = formatShare(share)
		// Text runs stay split, so the DOM holds the same text nodes as the Foldkit edge.
		return [
			data.startOffsetMs !== undefined &&
				data.startOffsetMs > 0 &&
				h.span.class(data.accentText).children("+", formatDuration(data.startOffsetMs), " → "),
			(isError ? h.span.class(cn(isError && "text-severity-error")) : h.span).children(
				formatDuration(data.durationMs),
			),
			sharePct !== undefined && h.span.children(" (", sharePct, ")"),
			count > 1 &&
				h.span.children(
					" ",
					"· ×",
					String(count),
					", ",
					formatDuration(data.minMs),
					"–",
					formatDuration(data.maxMs),
				),
		]
	}
	if (isError) return [Typography(h, { tone: "error" }).children(formatDuration(data.durationMs))]
	if (count > 1) return [h.span.children("×", String(count), " · ", formatDuration(data.durationMs))]
	return [h.span.children(formatDuration(data.durationMs))]
}

export type TraceFlowEdgeEvents<M> = Readonly<{ onEnter: M; onLeave: M }>

/** The edge's `<g>` children: stroke, wide hover target, and the duration pill. */
export const TraceFlowEdge = <M>(
	h: Html.H<M>,
	source: XY,
	target: XY,
	data: FlowEdgeData,
	hovered: boolean,
	events: TraceFlowEdgeEvents<M>,
) => {
	const [path, labelX, labelY] = getSmoothStepPath({
		sourceX: source.x,
		sourceY: source.y,
		targetX: target.x,
		targetY: target.y,
		sourcePosition: Position.Bottom,
		targetPosition: Position.Top,
		borderRadius: 8,
	})
	const baseWidth = strokeWidthForShare(data.share)
	const label = LabelContent(h, data, hovered)
	return [
		h.path.attrs({
			// A missing edge has no class attribute at all, as Foldkit drops an empty one.
			class: data.isMissing ? undefined : "react-flow__edge-path",
			d: path,
			fill: "none",
			stroke: data.isError ? "var(--severity-error)" : "var(--flow-edge, var(--border))",
			"stroke-width": String(hovered ? Num.sum(baseWidth, 0.5) : baseWidth),
			"stroke-dasharray": data.isMissing ? "4 4" : undefined,
			style: "transition: stroke-width 150ms",
		}),
		h.path
			.attrs({ d: path, fill: "none", stroke: "transparent", "stroke-width": "16" })
			// Effect UI's SVG events have no mouseenter/leave; the pointer pair fires for the mouse alike.
			.on("pointerenter", events.onEnter)
			.on("pointerleave", events.onLeave),
		label !== null &&
			h.foreignObject
				.attrs({
					x: String(Num.subtract(labelX, 90)),
					y: String(Num.subtract(Num.sum(labelY, target.y > source.y ? -16 : 4), 12)),
					width: "180",
					height: "24",
					class: "pointer-events-none overflow-visible",
				})
				.children(
					HStack(h, { justify: "center", className: "h-full" }).children(
						h.span
							.class(
								"whitespace-nowrap rounded-sm border border-border-subtle bg-surface-float px-1.5 py-0.5 text-3xs tabular-nums text-muted-foreground backdrop-blur-sm",
							)
							.children(label),
					),
				),
	]
}

const LegendSeparator = <M>(h: Html.H<M>) => Typography(h, { tone: "faint" }).children("·")

// Hints are instructions, not legend entries: lighter weight and tone so they read as their own group.
const Hint = <M>(h: Html.H<M>, text: string) => Typography(h, { tone: "subtle" }).children(text)

/** The hint, service and category legend under the trace flow. */
export const FlowLegend = <M>(
	h: Html.H<M>,
	services: ReadonlyArray<string>,
	categories: ReadonlyArray<SpanCategory>,
) =>
	HStack(h, {
		align: "center",
		wrap: true,
		className:
			"gap-x-10 gap-y-2 border-t bg-surface-sunken px-3 py-2.5 text-2xs text-muted-foreground shrink-0",
	}).children(
		HStack(h, { gap: "3" }).children(
			Hint(h, "Click to select"),
			LegendSeparator(h),
			Hint(h, "Scroll to zoom"),
			LegendSeparator(h),
			Hint(h, "Drag to pan"),
		),
		// Groups are split by the gap alone, so a wrapped line never starts with a separator.
		services.length > 0 &&
			HStack(h, { gap: "3" }).children(
				Arr.map(services, (service) =>
					ServiceLabel(h, { serviceName: service, dot: "md", weight: "medium", truncate: "none" }),
				),
			),
		// The error swatch closes the span-kind group, so it never strands at the far right.
		HStack(h, { wrap: true, className: "gap-x-3 gap-y-2" }).children(
			Arr.map(categories, (category) =>
				HStack(h, { gap: "1.5" }).children(
					h.span
						.class(
							cn(
								"flex size-3.5 items-center justify-center rounded-sm",
								category.accent.soft,
								category.accent.text,
							),
						)
						.children(FlowIcon(h, category.icon, { size: 9 })),
					Typography(h, { weight: "medium" }).children(category.label),
				),
			),
			HStack(h, { gap: "1.5" }).children(
				h.span.class(
					"size-3.5 rounded-sm bg-severity-error-a2 ring-1 ring-inset ring-severity-error-a4",
				),
				Typography(h, { weight: "medium" }).children("Error"),
			),
		),
	)
