/** The AWS resource page's body (Effect UI), as the Foldkit `aws/resource/view`: tiles, charts, traced panel. */
import type { Html } from "effect/ui/html"
import { AWS_INFRA_KINDS, type AwsInfraKindId } from "@maple/domain/aws-infra"
import {
	EMPTY_VALUE,
	formatBytes,
	formatErrorRate,
	formatLatency,
	formatPercent,
	formatRate,
	formatUptime,
} from "@maple/ui/lib/format"
import type { Tone } from "@maple/ui/lib/tone"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { LinkButton } from "@maple/views/kit/Button"
import { Typography } from "@maple/views/kit/Typography"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { ChartError, ChartLoading } from "@maple/views/kit/ChartState"
import { Icon } from "@maple/views/kit/Icon"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack } from "@maple/views/kit/Stack"
import { Number as Num, Array as Arr, Record as Rec } from "effect"
import { AsyncResult } from "effect/reactivity"
import { HOT, type Judgement, judge, perMinute, tracedAs } from "../model/aws/derive"
import { type BucketRow, CHARTS, type Figure, figureOf } from "./charts"
import type { TracedService } from "../model/kit/traced"
import { AppRoute, hrefOf } from "../../../route"
import { IntegrationNotConnected } from "../../../kit/IntegrationEmpty"
import { MetricChartCards, MetricChartsLoading } from "../../../kit/MetricChartCards"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import type { TimeSearch } from "../../../kit/view-tabs"

type Tile = Readonly<{
	eyebrow: string
	value: string
	subline: string
	tone?: Tone | undefined
	spark?: ReadonlyArray<number> | undefined
}>

const percentTile = (eyebrow: string, figure: Figure | null): Tile => ({
	eyebrow,
	value: figure === null ? EMPTY_VALUE : formatPercent(Num.divideUnsafe(figure.value, 100)),
	subline: figure === null ? "not reported" : `peak ${formatPercent(Num.divideUnsafe(figure.peak, 100))}`,
	tone: figure !== null && Num.divideUnsafe(figure.value, 100) >= HOT ? "warn" : undefined,
	spark: figure?.trend,
})

const perMinuteTile = (eyebrow: string, figure: Figure | null, windowMs: number): Tile => ({
	eyebrow,
	value: figure === null ? EMPTY_VALUE : formatRate(perMinute(figure.value, windowMs)),
	subline: figure === null ? "not reported" : `${formatRate(figure.value)} in this window`,
	spark: figure?.trend,
})

const rateTile = (eyebrow: string, part: number, whole: Figure | null): Tile => {
	const rate = whole === null || whole.value <= 0 ? null : Num.divideUnsafe(part, whole.value)
	return {
		eyebrow,
		value: rate === null ? EMPTY_VALUE : formatErrorRate(rate),
		subline: rate === null ? "no traffic" : `${formatRate(part)} of ${formatRate(whole?.value ?? 0)}`,
		tone: rate !== null && rate >= 0.01 ? "crit" : undefined,
	}
}

const plainTile = (
	eyebrow: string,
	figure: Figure | null,
	format: (value: number) => string,
	peakLabel = "peak",
): Tile => ({
	eyebrow,
	value: figure === null ? EMPTY_VALUE : format(figure.value),
	subline: figure === null ? "not reported" : `${peakLabel} ${format(figure.peak)}`,
	spark: figure?.trend,
})

const tilesOf = (
	kind: AwsInfraKindId,
	rows: ReadonlyArray<BucketRow>,
	windowMs: number,
): ReadonlyArray<Tile> => {
	const f = (key: string) => figureOf(kind, rows, key)
	switch (kind) {
		case "ecs":
			return [percentTile("CPU", f("cpu")), percentTile("Memory", f("memory"))]
		case "ec2": {
			const failed = f("statusFailed")
			return [
				percentTile("CPU", f("cpu")),
				plainTile("Network in", f("networkIn"), formatBytes, "busiest bucket"),
				plainTile("Network out", f("networkOut"), formatBytes, "busiest bucket"),
				{
					eyebrow: "Status checks",
					value: (failed?.peak ?? 0) > 0 ? "failing" : failed === null ? EMPTY_VALUE : "passing",
					subline: "instance and system",
					tone: (failed?.peak ?? 0) > 0 ? "crit" : undefined,
				},
			]
		}
		case "loadBalancers": {
			const requests = f("requests")
			const errors = Num.sum(f("target5xx")?.value ?? 0, f("elb5xx")?.value ?? 0)
			return [
				perMinuteTile("Requests / min", requests, windowMs),
				rateTile("5xx", errors, requests),
				plainTile("Target response", f("responseTime"), (seconds) =>
					formatLatency(Num.multiply(seconds, 1000)),
				),
			]
		}
		case "rds":
			return [
				percentTile("CPU", f("cpu")),
				plainTile("Connections", f("connections"), (value) => String(Num.round(value, 0))),
				plainTile("Free storage", f("freeStorage"), formatBytes, "most"),
				plainTile("Free memory", f("freeMemory"), formatBytes, "most"),
			]
		case "lambda": {
			const invocations = f("invocations")
			return [
				perMinuteTile("Invocations / min", invocations, windowMs),
				rateTile("Errors", f("errors")?.value ?? 0, invocations),
				plainTile("Throttles", f("throttles"), formatRate, "busiest bucket"),
				plainTile("Avg duration", f("duration"), formatLatency),
			]
		}
		case "sqs":
			return [
				plainTile("Visible messages", f("visible"), (value) => formatRate(Num.round(value, 0))),
				plainTile("Oldest message", f("oldestAge"), formatUptime),
				perMinuteTile("Sent / min", f("sent"), windowMs),
			]
	}
}

/** The resource's health from the same rules as its list row. */
export const judgementOf = (kind: AwsInfraKindId, rows: ReadonlyArray<BucketRow>): Judgement => {
	const readings = Rec.fromEntries(
		Arr.flatMap(AWS_INFRA_KINDS[kind].metrics, (metric) => {
			const figure = figureOf(kind, rows, metric.key)
			return figure === null ? [] : [[metric.key, { value: figure.value, peak: figure.peak }] as const]
		}),
	)
	return judge(kind, readings)
}

const Stat = <M>(h: Html.H<M>, label: string, value: string) =>
	h.span.children(Typography(h, { tone: "muted" }).children(label), value)

const TracedPanel = <M>(
	h: Html.H<M>,
	service: TracedService | null,
	kind: AwsInfraKindId,
	name: string,
	linkWindow: TimeSearch,
) =>
	Panel(h).children(
		PanelHeader(h, { title: service === null ? "Not traced" : `Traced as ${service.serviceName}` }),
		h.div.class("px-4 pb-4 text-xs").children(
			service === null
				? Typography(h, { as: "p", tone: "muted" }).children(
						`No traced service is named ${name}. Set OTEL_SERVICE_NAME=${name} on the ${AWS_INFRA_KINDS[kind].noun} and its traces line up with these metrics.`,
					)
				: HStack(h, {
						align: "center",
						wrap: true,
						className: "gap-x-6 gap-y-2 tabular-nums",
					}).children(
						Stat(h, "calls/min ", formatRate(Num.multiply(service.throughput, 60))),
						Stat(h, "errors ", formatErrorRate(service.errorRate)),
						Stat(h, "p95 ", formatLatency(service.p95LatencyMs)),
						LinkButton(
							h,
							{
								size: "sm",
								variant: "outline",
								className: "ml-auto",
								href: hrefOf(
									AppRoute.Service({
										serviceName: service.serviceName,
										search: linkWindow,
									}),
								),
							},
							["Open service"],
						),
					),
		),
	)

export const AwsIconMark = <M>(h: Html.H<M>) => Icon(h, "AwsIcon", { size: 16 })

export type BodyInputs<M> = Readonly<{
	kind: AwsInfraKindId
	name: string
	rows: ReadonlyArray<BucketRow>
	windowMs: number
	/** The range on screen, for the links that leave the page. */
	linkWindow: TimeSearch
	traced: AsyncResult.AsyncResult<ReadonlyArray<TracedService>, LoadFailure>
	/** Null until the chart library loaded and the theme's colours are read. */
	theme: ThemeColors | null
	charts: Readonly<Record<string, Chart.Model>>
	initChart: Chart.Model
	onChart: (chartId: string, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
	timeZone: string
	isWaiting: boolean
	onRetryTraced: M
}>

const TRACED_HEIGHT = 64

const TracedError = <M>(h: Html.H<M>, failure: LoadFailure, onRetry: M) =>
	ChartError(h, {
		height: TRACED_HEIGHT,
		failure,
		title: "Couldn't load the traced service",
		onRetry,
		quiet: true,
	})

export const ResourceBody = <M>(h: Html.H<M>, inputs: BodyInputs<M>) => {
	const { kind, rows } = inputs
	if (rows.length === 0)
		return IntegrationNotConnected(h, {
			icon: AwsIconMark(h),
			title: "No metrics in this window",
			description: `CloudWatch sent nothing for this ${AWS_INFRA_KINDS[kind].noun} in this window. Widen the time range, or check that its region is streamed.`,
			integration: "aws",
			actionLabel: "Check the connection",
			actionVariant: "outline",
		})
	const tiles = tilesOf(kind, rows, inputs.windowMs)
	const theme = inputs.theme
	return h.div.class("space-y-4").children(
		StatRail(h, { columns: tiles.length === 2 ? 2 : tiles.length === 3 ? 3 : 4 }).children(
			...Arr.map(tiles, (tile) =>
				StatRailItem(h, {
					eyebrow: tile.eyebrow,
					value: tile.value,
					subline: tile.subline,
					tone: tile.tone,
					spark: tile.spark,
				}),
			),
		),
		theme === null
			? MetricChartsLoading(h, CHARTS[kind].length)
			: MetricChartCards(h, {
					idPrefix: "aws-resource",
					linkedChartId: "aws-resource",
					charts: CHARTS[kind],
					buckets: rows,
					models: inputs.charts,
					initChart: inputs.initChart,
					onChart: inputs.onChart,
					onLinkedCursor: inputs.onLinkedCursor,
					theme,
					timeZone: inputs.timeZone,
					isWaiting: inputs.isWaiting,
				}),
		kind === "ecs" || kind === "lambda"
			? AsyncResult.matchWithError(inputs.traced, {
					onInitial: () => ChartLoading(h, { variant: "line", height: TRACED_HEIGHT }),
					onDefect: (defect) => TracedError(h, toLoadFailure(defect), inputs.onRetryTraced),
					onError: (failure) => TracedError(h, failure, inputs.onRetryTraced),
					onSuccess: ({ value }) =>
						TracedPanel(
							h,
							tracedAs(value, { kind, name: inputs.name }),
							kind,
							inputs.name,
							inputs.linkWindow,
						),
				})
			: null,
	)
}
