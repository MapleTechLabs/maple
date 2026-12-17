// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The waterfall's cells: the token split, the axis grid, a span's bar and its name cell. */
import type { Html } from "effect/ui/html"
import {
	type AiSpanCategory,
	type SessionTokenTotals,
	spanEndMs,
	spanFailed,
	spanStartMs,
	spanTtftMs,
} from "@maple/agent-sessions"
import type { AiSessionSpan } from "@maple/domain/http"
import { EMPTY_VALUE, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Badge, SubtleSeparator } from "@maple/views/kit/Display"
import { HStack } from "@maple/views/kit/Stack"
import { Icon } from "@maple/views/kit/Icon"
import { SegmentedBar } from "@maple/views/kit/Meter"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { AxisTick, SessionAxis } from "../model/kit/session-axis"
import { TOKEN_BUCKETS } from "../model/kit/token-buckets"
import { FailedBadge } from "./Kit"
import { CATEGORY_FILL, CATEGORY_ICON, CATEGORY_TEXT } from "./span-visuals"
import { spanHeading } from "./waterfall-rows"

const MAX_INDENT_DEPTH = 6
const INDENT_PX = 14
const AXIS_EDGE_FRACTION = 0.9

export const SpanColumn = <M>(h: Html.H<M>) =>
	HStack(h, { as: "span", shrink: true, gap: "1.5", className: "w-[398px] max-w-[46%] shrink-0" })
export const COL_MODEL = "hidden w-36 shrink-0 truncate px-2 text-muted-foreground @3xl:block"
export const COL_TOKENS =
	"hidden w-32 shrink-0 truncate px-2 text-right tabular-nums text-muted-foreground @3xl:block"
const COL_TOKENS_SPLIT = "hidden w-32 shrink-0 items-center gap-1.5 px-2 @3xl:flex"
export const COL_AXIS = "relative ml-3 min-w-0 flex-1 self-stretch"
export const COL_DUR = "w-[60px] shrink-0 pl-2 text-right tabular-nums"

export const tickAnchor = (index: number, ticks: ReadonlyArray<AxisTick>): string => {
	if (index === 0) return ""
	const atEnd = index === Num.decrement(ticks.length) && (ticks[index]?.fraction ?? 0) > AXIS_EDGE_FRACTION
	return atEnd ? "-translate-x-full" : "-translate-x-1/2"
}

export const AxisGrid = <M>(h: Html.H<M>, ticks: ReadonlyArray<AxisTick>) =>
	Arr.map(ticks, (tick) =>
		h.span
			.key(String(tick.fraction))
			.attrs({
				"aria-hidden": "true",
				class: "absolute inset-y-0",
				style: styleText({ left: `${Num.multiply(tick.fraction, 100)}%` }),
			})
			.children(SubtleSeparator(h, "vertical", "h-full")),
	)

export const TokenCell = <M>(
	h: Html.H<M>,
	tokens: SessionTokenTotals | undefined,
	locale: string,
	isErrored = false,
) => {
	const drawn = tokens === undefined ? [] : Arr.filter(TOKEN_BUCKETS, (bucket) => tokens[bucket.key] > 0)
	if (tokens === undefined || tokens.total === 0 || drawn.length === 0)
		return h.span.class(cn(COL_TOKENS, isErrored && "text-severity-error")).children(EMPTY_VALUE)
	const title = Arr.join(
		[
			`${formatNumber(tokens.total)} tokens`,
			...Arr.map(drawn, (bucket) => `${bucket.label}: ${tokens[bucket.key].toLocaleString(locale)}`),
		],
		"\n",
	)
	return h.span.attrs({ class: COL_TOKENS_SPLIT, title }).children(
		SegmentedBar(h, {
			segments: Arr.map(drawn, (bucket) => ({
				key: bucket.key,
				value: tokens[bucket.key],
				className: bucket.fill,
			})),
			total: tokens.total,
			className: "flex-1 gap-px rounded-xs bg-muted",
		}),
		h.span
			.class(
				cn(
					typographyClass({ tone: "muted", numeric: true, className: "shrink-0" }),
					isErrored && "text-severity-error",
				),
			)
			.children(formatNumber(tokens.total)),
	)
}

export const SpanBar = <M>(
	h: Html.H<M>,
	span: AiSessionSpan,
	axis: SessionAxis,
	category: AiSpanCategory,
	isErrored: boolean,
) => {
	const startMs = spanStartMs(span)
	const left = Num.multiply(axis.fraction(startMs), 100)
	const width = Num.ReducerMax.combine(
		0.35,
		Num.multiply(Num.subtract(axis.fraction(spanEndMs(span)), axis.fraction(startMs)), 100),
	)
	const ttftMs = spanTtftMs(span)
	const ttftShare = ttftMs === undefined ? 0 : Num.multiply(Num.divideUnsafe(ttftMs, span.durationMs), 100)
	const isContainer = category === "agent" && !isErrored
	return h.span
		.attrs({
			class: "absolute inset-y-0 my-auto h-1.5 overflow-hidden rounded-xs",
			style: styleText({ left: `${left}%`, width: `${width}%` }),
		})
		.children(
			...(ttftMs !== undefined && !isErrored
				? [
						h.span.attrs({
							class: "absolute inset-y-0 left-0 bg-chart-2/45",
							style: styleText({ width: `${ttftShare}%` }),
						}),
						h.span.attrs({
							class: "absolute inset-y-0 right-0 bg-chart-2",
							style: styleText({ width: `${Num.subtract(100, ttftShare)}%` }),
						}),
					]
				: [
						h.span.class(
							cn(
								"absolute inset-0",
								isErrored ? "bg-severity-error" : CATEGORY_FILL[category],
								isContainer && "opacity-35",
							),
						),
					]),
		)
}

export const SpanCell = <M>(
	h: Html.H<M>,
	span: AiSessionSpan,
	depth: number,
	category: AiSpanCategory,
	isDelegated: boolean,
) => {
	const isErrored = spanFailed(span)
	const heading = spanHeading(span, category)
	return SpanColumn(h)
		.attrs({
			style: styleText({
				paddingLeft: `${Num.multiply(Num.ReducerMin.combine(depth, MAX_INDENT_DEPTH), INDENT_PX)}px`,
			}),
		})
		.children(
			Icon(h, isErrored ? "CircleXmarkIcon" : CATEGORY_ICON[category], {
				size: 14,
				className: cn("shrink-0", isErrored ? "text-severity-error" : CATEGORY_TEXT[category]),
			}).attr("aria-hidden", "true"),
			heading.operation !== undefined &&
				Typography(h, { tone: "subtle", className: "shrink-0" }).children(heading.operation),
			heading.subject !== undefined &&
				h.span.class("max-w-[60%] shrink-0 truncate font-medium").children(heading.subject),
			span.statusMessage !== "" &&
				Typography(h, { tone: "muted", truncate: true, className: "min-w-0" }).children(
					span.statusMessage,
				),
			isErrored && FailedBadge(h, span.genAi.errorType ?? "Error"),
			isDelegated && Badge(h, { variant: "tag" }).children("Subagent"),
		)
}
