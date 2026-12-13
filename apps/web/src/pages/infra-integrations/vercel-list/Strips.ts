// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `VercelOverviewStrips` (Effect UI): requests, 5xx rate, cache hits and function p95 on one time
 * axis, with the team's production deploys marked on every strip.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { errorRateLevel } from "@maple/ui/lib/error-rate"
import {
	EMPTY_VALUE,
	formatErrorRate,
	formatLatency,
	formatNumber,
	formatPercent,
} from "@maple/ui/lib/format"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Panel } from "@maple/views/kit/Panel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Typography, type TypographyTone } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Order } from "effect"
import { requestClassRows } from "../model/vercel/list-model"
import {
	cacheHitRows,
	functionLatencyRows,
	functionLatencySummary,
	peakServerErrorRate,
	serverErrorRateRows,
} from "../model/vercel/overview-model"
import { CorrelationStrips, type StripSeries } from "../../../kit/CorrelationStrips"
import type { Overview } from "./derive"

type H<M> = Html.H<M>

const STATUS_COLORS = {
	"2xx": "--severity-info",
	"3xx": "--chart-2",
	"4xx": "--severity-warn",
	"5xx": "--severity-error",
	unknown: "--muted-foreground",
}

const LATENCY_COLORS = { p95: "--chart-p95", p50: "--chart-p50" }

const RATE_TONE = { crit: "error", warn: "warning", neutral: "muted" } as const satisfies Record<
	ReturnType<typeof errorRateLevel>,
	TypographyTone
>

const Summary = <M>(
	h: H<M>,
	value: string,
	caption: string,
	tone: TypographyTone = "foreground",
): ReadonlyArray<View.Content<M>> => [
	Typography(h, { size: "sm", tone, weight: "semibold", numeric: true }).children(value),
	Typography(h, { size: "3xs", tone: "muted", mono: true }).children(caption),
]

const requestStrips = <M>(h: H<M>, o: Overview): ReadonlyArray<StripSeries<M>> => {
	const sum = (pick: (b: Overview["buckets"][number]) => number) =>
		Arr.reduce(o.buckets, 0, (n, b) => Num.sum(n, pick(b)))
	const requests = sum((b) => b.requests)
	const requests5xx = sum((b) => b.requests5xx)
	const lookups = sum((b) => b.cacheLookups)
	const rate = requests === 0 ? null : Num.divideUnsafe(requests5xx, requests)
	const peak = peakServerErrorRate(o.buckets)
	return [
		{
			id: "vercel-requests",
			label: "Requests",
			source: "log drain · by status",
			rows: requestClassRows(o.buckets),
			unit: "count",
			stacked: true,
			colors: STATUS_COLORS,
			summary: Summary(h, formatNumber(requests), "every forwarded project"),
		},
		{
			id: "vercel-5xx",
			label: "5xx rate",
			source: "log drain · status ≥ 500",
			rows: serverErrorRateRows(o.buckets),
			unit: "percent",
			colors: { "5xx": "--severity-error" },
			summary: Summary(
				h,
				rate === null ? EMPTY_VALUE : formatErrorRate(rate),
				peak === null ? "no requests" : `peak ${formatErrorRate(peak)}`,
				rate === null ? "foreground" : RATE_TONE[errorRateLevel(rate)],
			),
		},
		{
			id: "vercel-cache",
			label: "Cache hit",
			source: "x-vercel-cache",
			rows: cacheHitRows(o.buckets),
			unit: "percent",
			summary: Summary(
				h,
				lookups === 0
					? EMPTY_VALUE
					: formatPercent(
							Num.divideUnsafe(
								sum((b) => b.cacheHits),
								lookups,
							),
						),
				lookups === 0 ? "no cache lookups" : "of cache lookups",
			),
		},
	]
}

const latencyStrip = <M>(h: H<M>, latency: NonNullable<Overview["latency"]>): StripSeries<M> => {
	const stats = functionLatencySummary(latency)
	return {
		id: "vercel-fn-p95",
		label: "Function p95",
		source: "trace drain · Invoke Function",
		rows: functionLatencyRows(latency),
		unit: "milliseconds",
		colors: LATENCY_COLORS,
		summary:
			stats === null
				? Summary(h, EMPTY_VALUE, "no invocations")
				: Summary(
						h,
						formatLatency(stats.p95),
						`typical bucket · peak ${formatLatency(stats.peakP95)}${stats.p50 === null ? "" : ` · p50 ${formatLatency(stats.p50)}`}`,
					),
	}
}

const Loading = <M>(h: H<M>) =>
	Panel(h, { padded: true })
		.attrs({ "aria-busy": "true" })
		.children(Skeleton(h, { className: "h-72 w-full" }))

export type StripsOptions<M> = Readonly<{
	overview: Overview
	/** The request series' read: loaded (in `overview.buckets`), failed, or neither. */
	buckets: Readonly<{ isLoaded: boolean; failure: LoadFailure | null }>
	latencyFailure: LoadFailure | null
	/** The chart runtime and theme, or null until both are in. */
	theme: ThemeColors | null
	timeZone: string
	charts: Readonly<Record<string, Chart.Model>>
	onChart: (chartId: string, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
	onRetryBuckets: M
	onRetryLatency: M
}>

/** The strips the drains feed: request strips with logs on, function p95 with traces on. */
export const OverviewStrips = <M>(h: H<M>, options: StripsOptions<M>): ReadonlyArray<View.Content<M>> => {
	const o = options.overview
	const logs = o.status.logsEnabled
	const traces = o.status.tracesEnabled
	const bucketsFailure = logs ? options.buckets.failure : null
	const latencyFailure = traces ? options.latencyFailure : null
	const latency = o.latency
	const failures = [
		...(bucketsFailure === null
			? []
			: [
					ErrorState(h, {
						failure: bucketsFailure,
						title: "Couldn't load the request series",
						onRetry: options.onRetryBuckets,
						variant: "row",
					}),
				]),
		...(latencyFailure === null
			? []
			: [
					ErrorState(h, {
						failure: latencyFailure,
						title: "Couldn't load function latency",
						onRetry: options.onRetryLatency,
						variant: "row",
					}),
				]),
	]
	const bucketsReady = !logs || bucketsFailure !== null || options.buckets.isLoaded
	const latencyReady = !traces || latencyFailure !== null || latency !== null
	if (options.theme === null || !bucketsReady || !latencyReady) return [...failures, Loading(h)]
	const strips = [
		...(logs && bucketsFailure === null ? requestStrips(h, o) : []),
		...(latency === null ? [] : [latencyStrip(h, latency)]),
	]
	if (strips.length === 0) return failures
	return [
		...failures,
		CorrelationStrips(h, {
			strips,
			xDomain: Arr.sort(
				[
					...new Set([
						...Arr.map(o.buckets, (b) => b.bucket),
						...Arr.map(latency ?? [], (b) => b.bucket),
					]),
				],
				Order.String,
			),
			markers: o.markers,
			deploys: o.commits,
			theme: options.theme,
			timeZone: options.timeZone,
			charts: options.charts,
			onChart: options.onChart,
			onLinkedCursor: options.onLinkedCursor,
		}),
	]
}
