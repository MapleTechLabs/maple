// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The zone's signal strips (Effect UI), as the Foldkit `cloudflare/zone/view-strips`. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { errorRateClass } from "@maple/ui/lib/error-rate"
import {
	EMPTY_VALUE,
	formatBytes,
	formatErrorRate,
	formatLatency,
	formatNumber,
	formatPercent,
} from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Order } from "effect"
import type { ZoneDetail, ZoneRow } from "../../../../page/infra-integrations/cloudflare/data"
import { CLIENT_ERROR_NOTABLE } from "../../../../page/infra-integrations/cloudflare/list-model"
import {
	cacheHitRows,
	errorShareRows,
	latencyRows,
	requestRows,
	type ZoneSignalTotals,
	zoneSignalTotals,
} from "../../../../page/infra-integrations/cloudflare/zone-signals"
import { CorrelationStrips, type StripSeries } from "../../../kit/CorrelationStrips"

const summary = <M>(
	h: Html.H<M>,
	value: string,
	caption?: string,
	valueClassName?: string,
	captionClassName?: string,
): ReadonlyArray<View.Content<M>> => [
	h.span
		.class(
			cn(
				typographyClass({ size: "sm", tone: "foreground", weight: "semibold", numeric: true }),
				valueClassName,
			),
		)
		.children(value),
	...(caption === undefined
		? []
		: [
				h.span
					.class(cn(typographyClass({ size: "3xs", tone: "muted", mono: true }), captionClassName))
					.children(caption),
			]),
]

const buildStrips = <M>(
	h: Html.H<M>,
	detail: ZoneDetail,
	zoneRow: ZoneRow | null,
	totals: ZoneSignalTotals,
): ReadonlyArray<StripSeries<M>> => {
	const strips: ReadonlyArray<StripSeries<M>> = [
		{
			id: "cf-requests",
			label: "Requests",
			source: "by status class",
			rows: requestRows(detail.statusBuckets),
			unit: "count",
			summary: summary(
				h,
				formatNumber(totals.requests),
				zoneRow === null ? undefined : `${formatBytes(zoneRow.bytes)} out`,
			),
		},
		{
			id: "cf-errors",
			label: "Errors",
			source: "4xx and 5xx share",
			rows: errorShareRows(detail.statusBuckets),
			unit: "percent",
			summary: summary(
				h,
				`${formatPercent(totals.clientErrorRate)} 4xx`,
				`5xx ${formatNumber(totals.serverErrors)} · ${formatErrorRate(totals.serverErrorRate)}`,
				totals.clientErrorRate >= CLIENT_ERROR_NOTABLE ? "text-severity-warn" : undefined,
				errorRateClass(totals.serverErrorRate, { neutral: "text-muted-foreground" }),
			),
		},
		{
			id: "cf-cache",
			label: "Cache hit",
			source: "of cacheable traffic",
			rows: cacheHitRows(detail.cacheBuckets),
			unit: "percent",
			summary: summary(
				h,
				totals.cacheHitRate === null ? EMPTY_VALUE : formatPercent(totals.cacheHitRate),
				totals.cacheHitRate === null
					? "nothing cacheable"
					: `${formatPercent(totals.cacheableShare)} is cacheable`,
			),
		},
	]
	// Only zones whose plan exposes timing quantiles get a latency strip.
	const latency = latencyRows(detail.latencyBuckets)
	return latency.length === 0
		? strips
		: [
				...strips,
				{
					id: "cf-latency",
					label: "Latency",
					source: "TTFB and origin p99",
					rows: latency,
					unit: "milliseconds",
					summary: summary(
						h,
						zoneRow === null ? EMPTY_VALUE : formatLatency(zoneRow.ttfbP99Ms),
						zoneRow === null ? undefined : `origin ${formatLatency(zoneRow.originP99Ms)}`,
					),
				},
			]
}

export type ZoneSignalsOptions<M> = Readonly<{
	detail: ZoneDetail
	zoneRow: ZoneRow | null
	isWaiting: boolean
	theme: ThemeColors
	timeZone: string
	charts: Readonly<Record<string, Chart.Model>>
	onChart: (chartId: string, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
}>

/** Requests, errors, cache hits and, on plans with timing, latency on one axis. */
export const ZoneSignals = <M>(h: Html.H<M>, options: ZoneSignalsOptions<M>) => {
	const { detail } = options
	const totals = zoneSignalTotals(detail.statusBuckets, detail.cacheBuckets)
	const strips = Arr.map(buildStrips(h, detail, options.zoneRow, totals), (strip) =>
		(strip.id === "cf-latency" ? detail.latencyIgnoredFilters : detail.ignoredFilters).length > 0
			? { ...strip, source: `zone-wide, filters not applied · ${strip.source}` }
			: strip,
	)
	return CorrelationStrips(h, {
		strips,
		xDomain: Arr.sort(
			[...new Set(Arr.map([...detail.statusBuckets, ...detail.cacheBuckets], (b) => b.bucket))],
			Order.String,
		),
		isWaiting: options.isWaiting,
		theme: options.theme,
		timeZone: options.timeZone,
		charts: options.charts,
		onChart: options.onChart,
		onLinkedCursor: options.onLinkedCursor,
	})
}
