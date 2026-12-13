// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `VercelAiGatewayPanel` and `VercelRealUsersPanel` (Effect UI): the overview's two side-by-side panels. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type {
	VercelAiGatewayResponse,
	VercelSpeedInsightsResponse,
	VercelWebAnalyticsResponse,
	VercelWebVital,
} from "@maple/domain/http"
import { formatCost } from "@maple/agent-sessions"
import {
	EMPTY_VALUE,
	formatErrorRate,
	formatLatency,
	formatNumber,
	formatPercent,
} from "@maple/ui/lib/format"
import { columnClass } from "@maple/views/kit/column.helpers"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { InfoHint } from "@maple/views/kit/InfoHint"
import { Meter } from "@maple/views/kit/Meter"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography, type TypographyTone } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Order } from "effect"
import {
	VITAL_EXPLAINERS,
	VITAL_THRESHOLDS,
	type VitalRating,
	vitalRating,
	vitalsByKey,
	WEB_VITALS,
} from "../model/vercel/list-model"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { ThresholdScale } from "../../../kit/ThresholdScale"
import { DrainNotice } from "../vercel-kit/Parts"

type H<M> = Html.H<M>

const MODEL_ROWS = 5

/** One read's state in a panel: its value, its failure, or neither while it loads. */
export type Read<A> = Readonly<{ value: A | null; failure: LoadFailure | null }>

const Title = <M>(h: H<M>, text: string, source: string) =>
	HStack(h, { gap: "2", align: "baseline" }).children(
		Typography(h, { size: "xs", tone: "foreground", weight: "medium" }).children(text),
		Typography(h, { size: "3xs", tone: "muted", mono: true }).children(source),
	)

const DrainOff = <M>(h: H<M>, lead: string, text: string) =>
	PanelBody(h).children(DrainNotice(h, { lead, text, actionLabel: "Turn on in settings" }))

/** One read's slot in a panel: its failure, a skeleton, or the body over its data. */
const ReadBody = <A, M>(
	h: H<M>,
	read: Read<A>,
	options: Readonly<{ failure: string; onRetry: M; body: (value: A) => ReadonlyArray<View.Content<M>> }>,
): ReadonlyArray<View.Content<M>> => {
	if (read.failure !== null)
		return [
			ErrorState(h, {
				failure: read.failure,
				title: options.failure,
				onRetry: options.onRetry,
				variant: "row",
			}),
		]
	return read.value === null ? [Skeleton(h, { className: "h-20 w-full" })] : options.body(read.value)
}

// AI Gateway

const AiGatewayBody = <M>(h: H<M>, data: VercelAiGatewayResponse): ReadonlyArray<View.Content<M>> => {
	const { summary } = data
	if (summary.requests === 0)
		return [EmptyMessage(h, { className: "py-8" }).children("No AI Gateway requests in this window")]
	const models = Arr.take(
		Arr.sort(
			data.models,
			Order.mapInput(
				Order.flip(Order.Number),
				(m: VercelAiGatewayResponse["models"][number]) => m.costUsd,
			),
		),
		MODEL_ROWS,
	)
	const maxCost = models[0]?.costUsd ?? 0
	return [
		StatRail(h, { columns: 4, isFlush: true }).children(
			StatRailItem(h, { size: "sm", eyebrow: "Spend", value: formatCost(summary.costUsd) }),
			StatRailItem(h, {
				size: "sm",
				eyebrow: "Requests",
				value: formatNumber(summary.requests),
				subline: `${formatErrorRate(Num.divideUnsafe(summary.errors, summary.requests))} errors`,
				tone: summary.errors > 0 ? "warn" : undefined,
			}),
			StatRailItem(h, {
				size: "sm",
				eyebrow: "Tokens",
				value: formatNumber(Num.sum(summary.inputTokens, summary.outputTokens)),
				subline: `${formatNumber(summary.inputTokens)} in · ${formatNumber(summary.outputTokens)} out`,
			}),
			StatRailItem(h, {
				size: "sm",
				eyebrow: "p95",
				value: summary.p95DurationMs === null ? EMPTY_VALUE : formatLatency(summary.p95DurationMs),
				subline:
					summary.p50DurationMs === null
						? undefined
						: `p50 ${formatLatency(summary.p50DurationMs)}`,
			}),
		),
		PanelBody(h).children(
			VStack(h, { gap: "3", className: "px-4 py-3" }).children(
				...Arr.map(models, (model) =>
					HStack(h, { gap: "3" }).children(
						VStack(h, { gap: "0.5", className: columnClass({ min: "0" }) }).children(
							Typography(h, {
								size: "xs",
								tone: "foreground",
								mono: true,
								truncate: true,
							}).children(model.model),
							Typography(h, {
								size: "3xs",
								tone: "muted",
								mono: true,
								truncate: true,
							}).children(`${model.provider} · ${formatNumber(model.requests)} requests`),
						),
						Meter(h, { value: model.costUsd, max: maxCost, className: "w-24 shrink-0" }),
						Typography(h, {
							size: "xs",
							tone: "soft",
							numeric: true,
							className: "w-16 shrink-0 text-right",
						}).children(formatCost(model.costUsd)),
					),
				),
			),
		),
	]
}

export const AiGatewayPanel = <M>(
	h: H<M>,
	options: Readonly<{ isEnabled: boolean; read: Read<VercelAiGatewayResponse>; onRetry: M }>,
) =>
	Panel(h).children(
		PanelHeader(h, { title: Title(h, "AI Gateway", "ai-gateway drain") }),
		...(options.isEnabled
			? ReadBody(h, options.read, {
					failure: "Couldn't load AI Gateway usage",
					onRetry: options.onRetry,
					body: (data) => AiGatewayBody(h, data),
				})
			: [
					DrainOff(
						h,
						"AI Gateway is off.",
						"Turn on its drain to see model spend, tokens and errors.",
					),
				]),
	)

// Real users

const RATING_TONE = { good: "success", needsImprovement: "warning", poor: "error" } as const satisfies Record<
	VitalRating,
	TypographyTone
>
const RATING_LABEL = {
	good: "good",
	needsImprovement: "needs work",
	poor: "poor",
} as const satisfies Record<VitalRating, string>

const vitalText = (metric: VercelWebVital, p75: number) =>
	metric === "CLS" ? p75.toFixed(2) : formatLatency(p75)

const AnalyticsStats = <M>(h: H<M>, data: VercelWebAnalyticsResponse) => {
	const top = data.pages[0]
	return StatRail(h, { columns: 3, isFlush: true }).children(
		StatRailItem(h, { size: "sm", eyebrow: "Page views", value: formatNumber(data.summary.pageViews) }),
		StatRailItem(h, {
			size: "sm",
			eyebrow: "Visitors",
			value: formatNumber(data.summary.uniqueDevices),
			subline: "device ids rotate daily",
		}),
		StatRailItem(h, {
			size: "sm",
			eyebrow: "Top page",
			value: top === undefined ? EMPTY_VALUE : top.value === "" ? "(none)" : top.value,
			subline:
				top === undefined || data.summary.pageViews === 0
					? undefined
					: `${formatPercent(Num.divideUnsafe(top.count, data.summary.pageViews))} of views`,
		}),
	)
}

const VitalRow = <M>(h: H<M>, metric: VercelWebVital, p75: number) => {
	const rating = vitalRating(metric, p75)
	const [good, poor] = VITAL_THRESHOLDS[metric]
	return HStack(h, { gap: "3" }).children(
		HStack(h, { gap: "1", className: "w-14 shrink-0" }).children(
			Typography(h, { size: "xs", tone: "soft", mono: true }).children(metric),
			InfoHint(h, VITAL_EXPLAINERS[metric]),
		),
		Typography(h, { size: "xs", tone: "foreground", numeric: true, className: "w-16 shrink-0" }).children(
			vitalText(metric, p75),
		),
		ThresholdScale(h, {
			value: p75,
			good,
			poor,
			label: `${metric} p75 ${vitalText(metric, p75)}, ${RATING_LABEL[rating]}`,
			className: "min-w-0 flex-1",
		}),
		Typography(h, {
			size: "3xs",
			tone: RATING_TONE[rating],
			mono: true,
			className: "w-16 shrink-0 text-right",
		}).children(RATING_LABEL[rating]),
	)
}

const VitalRows = <M>(h: H<M>, data: VercelSpeedInsightsResponse): ReadonlyArray<View.Content<M>> => {
	const overall = vitalsByKey(data.metrics)[0]
	if (overall === undefined)
		return [EmptyMessage(h, { className: "py-6" }).children("No Speed Insights readings in this window")]
	return [
		PanelBody(h).children(
			VStack(h, { gap: "2.5", className: "px-4 py-3" }).children(
				...Arr.flatMap(WEB_VITALS, (metric) => {
					const p75 = overall.p75[metric]
					return p75 === undefined ? [] : [VitalRow(h, metric, p75)]
				}),
			),
		),
	]
}

export type RealUsersOptions<M> = Readonly<{
	webAnalytics: Readonly<{ isEnabled: boolean; read: Read<VercelWebAnalyticsResponse>; onRetry: M }>
	speedInsights: Readonly<{ isEnabled: boolean; read: Read<VercelSpeedInsightsResponse>; onRetry: M }>
}>

export const RealUsersPanel = <M>(h: H<M>, options: RealUsersOptions<M>) =>
	Panel(h).children(
		PanelHeader(h, { title: Title(h, "Real users", "web analytics + speed insights") }),
		...(options.webAnalytics.isEnabled
			? ReadBody(h, options.webAnalytics.read, {
					failure: "Couldn't load Web Analytics",
					onRetry: options.webAnalytics.onRetry,
					body: (data) => [AnalyticsStats(h, data)],
				})
			: [
					DrainOff(
						h,
						"Web Analytics is off.",
						"Turn on its drain to see page views, visitors and top pages.",
					),
				]),
		...(options.speedInsights.isEnabled
			? ReadBody(h, options.speedInsights.read, {
					failure: "Couldn't load Speed Insights",
					onRetry: options.speedInsights.onRetry,
					body: (data) => VitalRows(h, data),
				})
			: [
					DrainOff(
						h,
						"Speed Insights is off.",
						"Turn on its drain to see Core Web Vitals from real visits.",
					),
				]),
	)
