// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `VercelAiGatewayPanel` (Effect UI), as `page/infra-integrations/vercel/view-parts`: summary,
 * spend and request charts, then usage by model and by project; its empty and loading states.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { VercelAiGatewayBucket, VercelAiGatewayResponse } from "@maple/domain/http"
import { formatCost } from "@maple/agent-sessions"
import { ERROR_RATE_TEXT, errorRateLevel } from "@maple/ui/lib/error-rate"
import { EMPTY_VALUE, formatErrorRate, formatLatency, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { BarChart } from "@maple/views/kit/charts/BarChart"
import * as Chart from "@maple/views/kit/charts/Chart"
import { ChartLoading } from "@maple/views/kit/ChartState"
import { DocsLink } from "@maple/views/kit/DocsLink"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Order } from "effect"
import { aiGatewayProjectLabel } from "../model/vercel/list-model"
import { projectHref, ROW_CLASS } from "../model/vercel/view-parts"
import { docsUrl } from "../../../kit/docs"
import type { TimeSearch } from "../../../kit/view-tabs"
import { ChartCard } from "../../../kit/ChartCard"
import { ColumnHead, DataTable, DataTableRowLink } from "../../../kit/DataTable"
import { SectionHeading } from "../../../kit/SectionHeading"
import { StatRail, StatRailItem, StatRailLoading } from "../../../kit/StatRail"

type H<M> = Html.H<M>

/** Nothing went through AI Gateway in the window: what makes it show up, or that its drain is off. */
export const AiGatewayEmpty = <M>(h: H<M>, enabled: boolean) =>
	Empty(h, "rounded-md border border-dashed py-14").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "SquareSparkleIcon", { size: 16 })),
			EmptyTitle(h).children(enabled ? "Requests through AI Gateway appear here" : "AI Gateway is off"),
			EmptyDescription(h).children(
				enabled
					? "Call a model through Vercel AI Gateway from a forwarded project. The AI Gateway drain carries each request's model, tokens and cost."
					: "Turn AI Gateway on in the Vercel connection's settings, and Maple adds an AI Gateway drain to the team.",
			),
		),
		EmptyContent(h).children(
			EmptyActions(h).children(DocsLink(h, docsUrl("vercel"), "How AI Gateway usage reaches Maple")),
		),
	)

export const AiGatewayLoading = <M>(h: H<M>) =>
	h.div
		.class("space-y-6")
		.children(
			StatRailLoading(h, 5, 5),
			h.div
				.class("grid grid-cols-1 gap-4 lg:grid-cols-2")
				.children(
					ChartLoading(h, { variant: "bar", height: 240 }),
					ChartLoading(h, { variant: "bar", height: 240 }),
				),
		)

/** The bar charts' rows: one series per key besides `bucket`. */
export type BarRows = ReadonlyArray<Readonly<Record<string, string | number>>>

export const AI_GATEWAY_CHART_IDS = ["vercel-ai-spend", "vercel-ai-requests"] as const

export type BarChartState<M> = Readonly<{
	charts: Readonly<Record<string, Chart.Model>>
	/** Null until the chart runtime and theme are in: a skeleton draws instead. */
	theme: ThemeColors | null
	timeZone: string
	nowMs: number
	onChart: (chartId: string, message: Chart.Message) => M
}>

const EMPTY_CHART = Chart.init()

/** One bar chart; a skeleton until the runtime and theme are in. */
const Bars = <M>(
	h: H<M>,
	state: BarChartState<M>,
	chartId: string,
	rows: BarRows,
	options: Readonly<{ unit?: string; stacked?: boolean }>,
) =>
	state.theme === null
		? ChartLoading(h, { variant: "bar" })
		: BarChart(h, {
				model: state.charts[chartId] ?? EMPTY_CHART,
				onMessage: (message) => state.onChart(chartId, message),
				chartId,
				data: rows,
				theme: state.theme,
				timeZone: state.timeZone,
				nowMs: state.nowMs,
				unit: options.unit,
				stacked: options.stacked,
				legend: "hidden",
				className: "h-full w-full",
			})

const NUM = "w-[96px] text-right text-xs tabular-nums text-foreground-soft"

const errorRate = (errors: number, requests: number) =>
	requests > 0 ? Num.divideUnsafe(errors, requests) : 0

type Usage = Readonly<{
	requests: number
	costUsd: number
	inputTokens: number
	outputTokens: number
	errors: number
}>

const UsageCells = <M>(h: H<M>, usage: Usage): ReadonlyArray<View.Content<M>> => {
	const rate = errorRate(usage.errors, usage.requests)
	return [
		h.div.class(NUM).children(formatNumber(usage.requests)),
		h.div
			.class(cn(NUM, typographyClass({ weight: "medium", tone: "foreground" })))
			.children(formatCost(usage.costUsd)),
		h.div.class(cn(NUM, "hidden md:block")).children(formatNumber(usage.inputTokens)),
		h.div.class(cn(NUM, "hidden md:block")).children(formatNumber(usage.outputTokens)),
		h.div
			.class(cn(NUM, ERROR_RATE_TEXT[errorRateLevel(rate)]))
			.children(usage.errors === 0 ? "0" : `${formatNumber(usage.errors)} · ${formatErrorRate(rate)}`),
	]
}

const usageHeads = <M>(h: H<M>) => [
	ColumnHead<M>(h, { label: "Requests", width: "w-[96px]", align: "right" }),
	ColumnHead<M>(h, { label: "Spend", width: "w-[96px]", align: "right" }),
	ColumnHead<M>(h, { label: "Input tokens", width: "w-[96px]", align: "right", hidden: "hidden md:flex" }),
	ColumnHead<M>(h, { label: "Output tokens", width: "w-[96px]", align: "right", hidden: "hidden md:flex" }),
	ColumnHead<M>(h, { label: "Errors", width: "w-[96px]", align: "right" }),
]

const mostSpendFirst = Order.combine(
	Order.mapInput(Order.flip(Order.Number), (usage: Usage) => usage.costUsd),
	Order.mapInput(Order.flip(Order.Number), (usage: Usage) => usage.requests),
)

const bySpend = <T extends Usage>(rows: ReadonlyArray<T>): ReadonlyArray<T> => Arr.sort(rows, mostSpendFirst)

type ModelUsage = VercelAiGatewayResponse["models"][number]

const ModelRow = <M>(h: H<M>, model: ModelUsage) =>
	HStack(h, { gap: "4", className: ROW_CLASS })
		.key(`${model.provider}:${model.model}`)
		.children(
			HStack(h, { align: "baseline", gap: "2", grow: true, className: "w-0 min-w-[220px]" }).children(
				Typography(h, {
					size: "xs",
					tone: "foreground",
					weight: "medium",
					mono: true,
					truncate: true,
				})
					.attrs({ title: model.model })
					.children(model.model),
				model.provider === ""
					? null
					: Typography(h, {
							size: "3xs",
							tone: "muted",
							mono: true,
							className: "shrink-0",
						}).children(model.provider),
			),
			...UsageCells(h, model),
			h.div
				.class("w-[80px] text-right text-xs tabular-nums text-foreground-soft")
				.children(model.p95DurationMs === null ? EMPTY_VALUE : formatLatency(model.p95DurationMs)),
		)

const ModelsTable = <M>(h: H<M>, models: VercelAiGatewayResponse["models"]) =>
	h.section.class("space-y-3").children(
		SectionHeading(h, { title: "By model", hint: "most spend first", count: String(models.length) }),
		DataTable(
			h,
			{ ariaLabel: "AI Gateway models" },
			[
				ColumnHead<M>(h, { label: "Model", width: "w-0 flex-1 min-w-[220px]" }),
				...usageHeads(h),
				ColumnHead<M>(h, { label: "p95", width: "w-[80px]", align: "right" }),
			],
			Arr.map(bySpend(models), (model) => ModelRow(h, model)),
		),
	)

/** The rows of AI Gateway usage per calling project, most spend first; requests outside a project are one row. */
export const AiGatewayProjectsTable = <M>(
	h: H<M>,
	projects: VercelAiGatewayResponse["projects"],
	projectNames: ReadonlyMap<string, string>,
	time: TimeSearch,
) => {
	const name = (projectId: string) =>
		h.div
			.class("w-0 min-w-[220px] flex-1")
			.children(
				h.span
					.class(
						cn(
							"block truncate font-mono text-xs font-medium",
							projectId === ""
								? "text-muted-foreground"
								: "text-foreground group-hover:text-primary",
						),
					)
					.children(aiGatewayProjectLabel(projectId, projectNames)),
			)
	return DataTable(
		h,
		{ ariaLabel: "AI Gateway projects" },
		[ColumnHead<M>(h, { label: "Project", width: "w-0 flex-1 min-w-[220px]" }), ...usageHeads(h)],
		Arr.map(bySpend(projects), (project) =>
			project.projectId === ""
				? HStack(h, { gap: "4", className: ROW_CLASS })
						.key("")
						.children(name(""), ...UsageCells(h, project))
				: DataTableRowLink(h, projectHref(project.projectId, time))
						.key(project.projectId)
						.children(name(project.projectId), ...UsageCells(h, project)),
		),
	)
}

const PLOT = "h-[200px] w-full px-1 pb-2"

const Charts = <M>(h: H<M>, timeseries: ReadonlyArray<VercelAiGatewayBucket>, state: BarChartState<M>) =>
	h.div.class("grid grid-cols-1 gap-4 lg:grid-cols-2").children(
		ChartCard(h, { title: "Spend", description: "AI Gateway's cost per request, summed per bucket" }, [
			h.div.class(PLOT).children(
				Bars(
					h,
					state,
					AI_GATEWAY_CHART_IDS[0],
					Arr.map(timeseries, (row) => ({ bucket: row.bucket, Spend: row.costUsd })),
					{ unit: "usd" },
				),
			),
		]),
		ChartCard(h, { title: "Requests", description: "Failed: the gateway returned an error" }, [
			h.div.class(PLOT).children(
				Bars(
					h,
					state,
					AI_GATEWAY_CHART_IDS[1],
					Arr.map(timeseries, (row) => ({
						bucket: row.bucket,
						Succeeded: Num.subtract(row.requests, row.errors),
						Failed: row.errors,
					})),
					{ stacked: true },
				),
			),
		]),
	)

export type AiGatewayPanelOptions<M> = Readonly<{
	data: VercelAiGatewayResponse
	/** `data.timeseries` with the window's empty buckets filled. */
	timeseries: ReadonlyArray<VercelAiGatewayBucket>
	projectNames: ReadonlyMap<string, string>
	time: TimeSearch
	charts: BarChartState<M>
}>

const Summary = <M>(h: H<M>, options: AiGatewayPanelOptions<M>) => {
	const { summary } = options.data
	const rate = errorRate(summary.errors, summary.requests)
	const series = options.timeseries
	const models = options.data.models.length
	return StatRail(h, { columns: 5 }).children(
		StatRailItem(h, {
			eyebrow: "Spend",
			value: formatCost(summary.costUsd),
			spark: Arr.map(series, (row) => row.costUsd),
			subline:
				summary.requests > 0
					? `${formatCost(Num.divideUnsafe(summary.costUsd, summary.requests))} per request`
					: undefined,
		}),
		StatRailItem(h, {
			eyebrow: "Requests",
			value: formatNumber(summary.requests),
			spark: Arr.map(series, (row) => row.requests),
			subline: `${models} ${models === 1 ? "model" : "models"}`,
		}),
		StatRailItem(h, {
			eyebrow: "Tokens",
			value: formatNumber(summary.inputTokens),
			hint: "in",
			spark: Arr.map(series, (row) => Num.sum(row.inputTokens, row.outputTokens)),
			subline: `${formatNumber(summary.outputTokens)} out`,
		}),
		StatRailItem(h, {
			eyebrow: "Error rate",
			value: formatErrorRate(rate),
			tone: errorRateLevel(rate),
			spark: Arr.map(series, (row) => row.errors),
			subline: `${formatNumber(summary.errors)} failed`,
		}),
		StatRailItem(h, {
			eyebrow: "p95 latency",
			value: summary.p95DurationMs === null ? EMPTY_VALUE : formatLatency(summary.p95DurationMs),
			compact: true,
			subline:
				summary.p50DurationMs === null ? undefined : `p50 ${formatLatency(summary.p50DurationMs)}`,
		}),
	)
}

/** `VercelAiGatewayPanel`: summary, spend and request charts, then usage by model and by project. */
export const AiGatewayPanel = <M>(h: H<M>, options: AiGatewayPanelOptions<M>) =>
	h.div.class("space-y-6").children(
		Summary(h, options),
		Charts(h, options.timeseries, options.charts),
		ModelsTable(h, options.data.models),
		options.data.projects.length > 0
			? h.section.class("space-y-3").children(
					SectionHeading(h, {
						title: "By project",
						hint: "most spend first",
						count: String(options.data.projects.length),
					}),
					AiGatewayProjectsTable(h, options.data.projects, options.projectNames, options.time),
				)
			: null,
	)
