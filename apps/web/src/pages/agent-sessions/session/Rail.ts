// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Overview's rail: where the time went, cost by model, tokens and the agents. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatCost, type SessionSummary } from "@maple/agent-sessions"
import { formatNumber, formatPercent, pluralize } from "@maple/ui/lib/format"
import { formatSessionDuration } from "@maple/ui/lib/replay-format"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Meter, SegmentedBar } from "@maple/views/kit/Meter"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option } from "effect"
import type { DetectedModel } from "../model/kit/detected-models"
import { TOKEN_BUCKETS } from "../model/kit/token-buckets"
import { SectionHeading } from "../../../kit/SectionHeading"
import { ModelLabel } from "../Marks"
import {
	AGENT_TIME_FILL,
	AGENT_TIME_ICON,
	AGENT_TIME_LABEL,
	AGENT_TIME_TEXT,
	type TimeBandKind,
} from "./span-visuals"

const RailSection = <M>(
	h: Html.H<M>,
	title: string,
	aside: View.Content<M> | undefined,
	children: ReadonlyArray<View.Content<M>>,
) =>
	VStack(h, {
		gap: "3",
		as: "section",
		className: "border-border border-t pt-6 first:border-t-0 first:pt-0",
	}).children(
		SectionHeading(h, { variant: "eyebrow", as: "h3", title, actions: aside, className: "mb-0" }),
		...children,
	)

const sharePercent = (value: number, total: number): number =>
	total <= 0 ? 0 : Num.multiply(Num.divideUnsafe(value, total), 100)

const Clock = <M>(h: Html.H<M>, label: string, value: string, className?: string) =>
	HStack(h, { gap: "1.5", align: "baseline", as: "span" }).children(
		Eyebrow(h, {}, [label]),
		h.span.class(cn("font-semibold text-xs tabular-nums", className)).children(value),
	)

const LegendRow = <M>(
	h: Html.H<M>,
	key: string,
	icon: Parameters<typeof Icon>[1],
	text: string,
	label: string,
	value: string,
) =>
	HStack(h, { gap: "2.5" })
		.key(key)
		.children(
			Icon(h, icon, { size: 14, className: cn("shrink-0", text) }).attr("aria-hidden", "true"),
			h.span.class("min-w-0 flex-1 truncate text-xs").children(label),
			Typography(h, { size: "xs", tone: "muted", numeric: true }).children(value),
		)

const TimeComposition = <M>(h: Html.H<M>, summary: SessionSummary) => {
	const { segments, totalMs } = summary.agentTime
	const bands: ReadonlyArray<{ kind: TimeBandKind; ms: number }> = [
		...segments,
		...(summary.idleMs > 0 ? [{ kind: "idle" as const, ms: summary.idleMs }] : []),
	]
	const total = Num.ReducerMax.combine(
		Arr.reduce(bands, 0, (sum, band) => Num.sum(sum, band.ms)),
		1,
	)
	const legend = Arr.filter(
		Arr.map(bands, (band) => ({ ...band, percent: sharePercent(band.ms, total) })),
		(band) => band.percent >= 0.5,
	)
	return RailSection(h, "Where the time went", undefined, [
		HStack(h, { align: "baseline", wrap: true, className: "gap-x-4 gap-y-1" }).children(
			Clock(h, "Agent time", formatSessionDuration(totalMs), "text-chart-ai-inference"),
			Clock(h, "Wall clock", formatSessionDuration(summary.wallClockMs)),
		),
		SegmentedBar(h, {
			segments: Arr.map(bands, (band) => ({
				key: band.kind,
				value: band.ms,
				className: AGENT_TIME_FILL[band.kind],
			})),
			total,
			className: "h-2 w-full gap-px rounded-xs bg-muted",
		}),
		...Arr.map(legend, (band) =>
			LegendRow(
				h,
				band.kind,
				AGENT_TIME_ICON[band.kind],
				AGENT_TIME_TEXT[band.kind],
				AGENT_TIME_LABEL[band.kind],
				`${formatSessionDuration(band.ms)} · ${formatPercent(Num.divideUnsafe(band.percent, 100))}`,
			),
		),
	])
}

const CostSection = <M>(h: Html.H<M>, summary: SessionSummary, detect: (model: string) => DetectedModel) => {
	const topModelCost = Num.ReducerMax.combineAll([
		...Arr.map(summary.models, (model) => model.cost ?? 0),
		0,
	])
	return RailSection(
		h,
		"Cost by model",
		Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(summary.cost), (cost) =>
				Typography(h, { size: "xs", tone: "primary", mono: true }).children(formatCost(cost)),
			),
		),
		[
			...(summary.models.length === 0
				? [Typography(h, { size: "xs", tone: "muted", as: "p" }).children("no model calls")]
				: Arr.map(summary.models, (model) =>
						h.div
							.key(model.model)
							.class("space-y-1.5")
							.children(
								HStack(h, { gap: "2", align: "baseline", justify: "between" }).children(
									ModelLabel(h, {
										detected: detect(model.model),
										size: 12,
										className: "text-xs",
									}),
									Typography(h, {
										size: "xs",
										tone: "muted",
										mono: true,
										className: "shrink-0",
									}).children(
										`${model.cost === undefined ? "no cost" : formatCost(model.cost)} · ${model.llmCalls} ${pluralize(model.llmCalls, "call")}`,
									),
								),
								model.cost !== undefined &&
									topModelCost > 0 &&
									Meter(h, {
										value: model.cost,
										max: topModelCost,
										minVisible: 0,
										fillClassName: "bg-primary",
										track: "muted",
										corners: "bar",
										className: "w-full",
									}),
							),
					)),
			h.p
				.class("font-prose text-2xs text-muted-foreground leading-relaxed")
				.children(
					summary.cost === undefined
						? "No span reported a cost. Maple does not price tokens itself."
						: "As reported by the instrumentation. Not a bill.",
				),
		],
	)
}

const TokensSection = <M>(h: Html.H<M>, summary: SessionSummary) => {
	const buckets = Arr.filter(TOKEN_BUCKETS, (bucket) => summary.tokens[bucket.key] > 0)
	return RailSection(
		h,
		"Tokens",
		summary.tokens.total > 0
			? Typography(h, { size: "xs", mono: true }).children(formatNumber(summary.tokens.total))
			: undefined,
		summary.tokens.total === 0
			? [Typography(h, { size: "xs", tone: "muted", as: "p" }).children("no token usage reported")]
			: [
					SegmentedBar(h, {
						segments: Arr.map(buckets, (bucket) => ({
							key: bucket.key,
							value: summary.tokens[bucket.key],
							className: bucket.fill,
						})),
						total: summary.tokens.total,
						className: "h-2 w-full gap-px rounded-xs bg-muted",
					}),
					...Arr.map(buckets, (bucket) =>
						LegendRow(
							h,
							bucket.key,
							bucket.icon,
							bucket.text,
							bucket.label,
							formatNumber(summary.tokens[bucket.key]),
						),
					),
					...(summary.tokenReporting === "session-level"
						? [
								Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
									"Reported once for the whole session",
								),
							]
						: []),
				],
	)
}

const AgentsSection = <M>(h: Html.H<M>, summary: SessionSummary) =>
	RailSection(h, "Agents", undefined, [
		HStack(h, { gap: "2", wrap: true }).children(
			...Arr.map(summary.agentNames, (name, index) =>
				HStack(h, { gap: "2", align: "center", shrink: true, as: "span", className: "max-w-full" })
					.key(name)
					.children(
						index > 0 &&
							Icon(h, "ArrowRightIcon", {
								size: 12,
								className: "shrink-0 text-muted-foreground",
							}),
						Badge(h, {
							variant: index === 0 ? "live" : "muted",
							size: "dense",
							mono: true,
							weight: "normal",
							className: "min-w-0 px-2",
						})
							.attr("title", name)
							.children(Typography(h, { truncate: true }).children(name)),
					),
			),
		),
	])

export const OverviewRail = <M>(
	h: Html.H<M>,
	summary: SessionSummary,
	detect: (model: string) => DetectedModel,
) =>
	h.aside
		.class("flex shrink-0 flex-col gap-6 @4xl:w-[21rem] @4xl:border-border @4xl:border-l @4xl:pl-8")
		.children(
			TimeComposition(h, summary),
			CostSection(h, summary, detect),
			TokensSection(h, summary),
			summary.agentNames.length > 0 && AgentsSection(h, summary),
		)
