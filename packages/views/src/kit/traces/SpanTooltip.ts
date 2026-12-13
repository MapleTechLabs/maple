// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Num from "effect/Number"
import * as DateTime from "effect/DateTime"
import * as Option from "effect/Option"
import { abs } from "@maple/math"
import type { Html } from "effect/ui/html"
import { calculateSelfTime, getServiceColor } from "@maple/ui/lib/colors"
import { formatDuration, formatPercent } from "@maple/ui/lib/format"
import { getHttpInfo, httpStatusTone } from "@maple/ui/lib/http"
import { getSpanKindLabel } from "@maple/ui/lib/span-kind"
import { spanStartMs } from "@maple/ui/lib/span-tree"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import type { SpanNode } from "@maple/ui/lib/types"
import { MiddleTruncate } from "../MiddleTruncate"
import { HStack } from "../Stack"
import { styleText } from "../style-text"
import { Typography } from "../Typography"

// A span's hover card (Effect UI), as `../../traces/span-tooltip` draws it.

export type SpanTooltipOptions = Readonly<{
	totalDurationMs?: number | undefined
	traceStartTime?: string | undefined
}>

const GRID = "grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-3xs"

const Term = <M>(h: Html.H<M>, label: string) => Typography(h, { tone: "muted" }).children(label)

const statusClass = (statusCode: string): string =>
	statusCode === "Error" ? "text-severity-error" : statusCode === "Ok" ? "text-severity-info" : ""

const StartOffset = <M>(h: Html.H<M>, offsetMs: number) =>
	offsetMs < 0
		? Typography(h, { tone: "warning" }).children(`−${formatDuration(abs(offsetMs))} (clock skew)`)
		: h.span.children(`+${formatDuration(offsetMs)}`)

const DurationBlock = <M>(h: Html.H<M>, span: SpanNode, percent: number) =>
	h.div
		.class("space-y-1")
		.children(
			HStack(h, { align: "center", justify: "between", className: "text-3xs" }).children(
				Term(h, "Duration"),
				h.span.children(
					`${formatDuration(span.durationMs)} (${formatPercent(Num.divideUnsafe(percent, 100))})`,
				),
			),
			h.div
				.class("h-1.5 w-full bg-muted overflow-hidden")
				.children(
					h.div
						.class("h-full bg-primary/70")
						.attr("style", styleText({ width: `${Num.ReducerMax.combine(percent, 1)}%` })),
				),
		)

const HttpBlock = <M>(h: Html.H<M>, span: SpanNode) => {
	const info = getHttpInfo(span)
	if (info === null) return null
	const status = info.statusCode
	return h.div
		.class(`border-t border-border pt-1.5 ${GRID}`)
		.children(
			Term(h, "Method"),
			Typography(h, { weight: "medium" }).children(info.method),
			status != null && [
				Term(h, "HTTP"),
				h.span
					.class(
						httpStatusTone(status) === "neutral"
							? "text-severity-info"
							: TONE_TEXT[httpStatusTone(status)],
					)
					.children(String(status)),
			],
			info.route !== null &&
				info.route !== "" && [
					Term(h, "Route"),
					MiddleTruncate(h, { text: info.route, tail: 14, className: "max-w-[180px]" }),
				],
		)
}

/** A span's name, duration share, self time, kind, offset, status and HTTP facts. */
export const SpanTooltipContent = <M>(h: Html.H<M>, span: SpanNode, options: SpanTooltipOptions = {}) => {
	const serviceColor = getServiceColor(span.serviceName)
	const selfTime = calculateSelfTime(span, span.children)
	const selfPercent =
		span.durationMs > 0 ? Num.multiply(Num.divideUnsafe(selfTime, span.durationMs), 100) : 0
	const { totalDurationMs, traceStartTime } = options
	const durationPercent =
		totalDurationMs === undefined || totalDurationMs === 0
			? null
			: Num.multiply(Num.divideUnsafe(span.durationMs, totalDurationMs), 100)
	const startOffset =
		traceStartTime === undefined
			? null
			: Num.subtract(
					spanStartMs(span),
					Option.getOrUndefined(DateTime.make(traceStartTime))?.epochMilliseconds ?? Number.NaN,
				)
	return h.div
		.class("space-y-2 font-mono text-xs")
		.children(
			HStack(h, { gap: "2", align: "center" }).children(
				serviceColor !== "" &&
					h.div
						.class("h-2.5 w-2.5 shrink-0")
						.attr("style", styleText({ "background-color": serviceColor })),
				Typography(h, { weight: "medium", truncate: true }).children(span.spanName),
			),
			durationPercent !== null && DurationBlock(h, span, durationPercent),
			span.children.length > 0 &&
				HStack(h, { align: "center", justify: "between", className: "text-3xs" }).children(
					Term(h, "Self time"),
					h.span.children(
						`${formatDuration(selfTime)} (${formatPercent(Num.divideUnsafe(selfPercent, 100))})`,
					),
				),
			h.div
				.class(GRID)
				.children(
					Term(h, "Service"),
					h.span.children(span.serviceName),
					Term(h, "Kind"),
					h.span.children(getSpanKindLabel(span.spanKind)),
					startOffset !== null && [Term(h, "Start offset"), StartOffset(h, startOffset)],
					durationPercent === null && [
						Term(h, "Duration"),
						h.span.children(formatDuration(span.durationMs)),
					],
					Term(h, "Status"),
					h.span
						.class(statusClass(span.statusCode))
						.children(span.statusCode === "" ? "Unset" : span.statusCode),
				),
			HttpBlock(h, span),
			span.statusMessage !== "" &&
				h.div
					.class("border-t border-border pt-1.5 text-3xs")
					.children(Term(h, "Message: "), span.statusMessage),
		)
}
