// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The traffic tab's top (Effect UI), as the Foldkit project page's `view-traffic`: the
 * deploy-regression callout, which requests the strips count, and the linked strips.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { VercelInfraLatencyBucket, VercelInfraRequestBucket } from "@maple/domain/http"
import { formatWarehouseDateTime } from "@maple/query-engine"
import {
	EMPTY_VALUE,
	formatErrorRate,
	formatLatency,
	formatNumber,
	formatPercent,
} from "@maple/ui/lib/format"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { STATUS_CLASS_COLORS } from "@maple/views/lib/cloudflare-constants"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { LinkButton } from "@maple/views/kit/Button"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { Icon } from "@maple/views/kit/Icon"
import { RemovableChip } from "@maple/views/kit/RemovableChip"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography, type TypographyTone } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import {
	deployedAt,
	deployLabel,
	type DeployRegression,
} from "../../../../page/infra-integrations/vercel/deploy-signals"
import {
	requestClassRows,
	vercelProjectTracesWhere,
} from "../../../../page/infra-integrations/vercel/list-model"
import {
	cacheHitRows,
	coldStartRows,
	type DeploySignals,
	latencyRows,
	projectTotals,
	serverErrorRateRows,
} from "../../../../page/infra-integrations/vercel/project-signals"
import { AppRoute, hrefOf } from "../../../../route"
import type { VercelBreakdownBy } from "../../../../route/search"
import { CorrelationStrips, type StripSeries } from "../../../kit/CorrelationStrips"
import { DIMENSIONS } from "./dimensions"

type H<M> = Html.H<M>

const Summary = <M>(
	h: H<M>,
	value: string,
	caption: string,
	tones: Readonly<{ value?: TypographyTone; caption?: TypographyTone }> = {},
): ReadonlyArray<View.Content<M>> => [
	Typography(h, {
		size: "sm",
		tone: tones.value ?? "foreground",
		weight: "semibold",
		numeric: true,
	}).children(value),
	Typography(h, { size: "3xs", tone: tones.caption ?? "muted", mono: true }).children(caption),
]

const rateText = (rate: number | null, format: (rate: number) => string) =>
	rate === null ? EMPTY_VALUE : format(rate)

const requestStrips = <M>(
	h: H<M>,
	buckets: ReadonlyArray<VercelInfraRequestBucket>,
	totals: ReturnType<typeof projectTotals>,
	regression: DeployRegression | null,
): ReadonlyArray<StripSeries<M>> => {
	const failing = totals.serverErrorRate !== null && totals.serverErrorRate >= 0.01
	return [
		{
			id: "vercel-requests",
			label: "Requests",
			source: "log drain · by status",
			rows: requestClassRows(buckets),
			unit: "count",
			stacked: true,
			colors: STATUS_CLASS_COLORS,
			summary: Summary(h, formatNumber(totals.requests), "in this window"),
		},
		{
			id: "vercel-5xx",
			label: "5xx rate",
			source: "log drain · status ≥ 500",
			rows: serverErrorRateRows(buckets),
			unit: "percent",
			colors: { value: "--severity-error" },
			summary: Summary(
				h,
				rateText(totals.serverErrorRate, formatErrorRate),
				regression === null
					? `${formatNumber(totals.requests5xx)} server errors`
					: `peak ${formatErrorRate(regression.peakRate)} after ${deployLabel(regression.deployment)}`,
				{ value: failing ? "error" : "foreground", caption: regression === null ? "muted" : "error" },
			),
		},
		{
			id: "vercel-cache",
			label: "Cache hit",
			source: "x-vercel-cache",
			rows: cacheHitRows(buckets),
			unit: "percent",
			summary: Summary(
				h,
				rateText(totals.cacheHitRate, formatPercent),
				totals.cacheLookups === 0
					? "no cache lookups"
					: `of ${formatNumber(totals.cacheLookups)} lookups`,
			),
		},
	]
}

const strips = <M>(
	h: H<M>,
	buckets: ReadonlyArray<VercelInfraRequestBucket>,
	latency: ReadonlyArray<VercelInfraLatencyBucket> | null,
	regression: DeployRegression | null,
	edgeP95Ms: number | null,
): ReadonlyArray<StripSeries<M>> => {
	const totals = projectTotals(buckets, latency ?? [])
	const requests = requestStrips(h, buckets, totals, regression)
	if (latency === null) return requests
	return [
		...requests,
		{
			id: "vercel-latency",
			label: "Latency p95",
			source: "edge and Invoke Function",
			rows: latencyRows(latency),
			unit: "milliseconds",
			summary: Summary(
				h,
				edgeP95Ms === null ? EMPTY_VALUE : formatLatency(edgeP95Ms),
				"edge, whole window",
			),
		},
		{
			id: "vercel-cold",
			label: "Cold starts",
			source: "Start VM and Init User Code",
			rows: coldStartRows(latency),
			unit: "percent",
			summary: Summary(
				h,
				rateText(totals.coldStartRate, formatPercent),
				`of ${formatNumber(totals.invocations)} invocations`,
			),
		},
	]
}

export type SignalsOptions<M> = Readonly<{
	buckets: ReadonlyArray<VercelInfraRequestBucket>
	/** Null when the trace drain is off: no latency or cold-start strips. */
	latency: ReadonlyArray<VercelInfraLatencyBucket> | null
	deploys: DeploySignals
	edgeP95Ms: number | null
	isWaiting: boolean
	theme: ThemeColors
	timeZone: string
	charts: Readonly<Record<string, Chart.Model>>
	onChart: (chartId: string, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
}>

export const Signals = <M>(h: H<M>, options: SignalsOptions<M>) =>
	CorrelationStrips(h, {
		strips: strips(
			h,
			options.buckets,
			options.latency,
			options.deploys.regressions[options.deploys.regressions.length - 1] ?? null,
			options.edgeP95Ms,
		),
		xDomain: Arr.map(options.buckets, (bucket) => bucket.bucket),
		markers: options.deploys.markers,
		deploys: options.deploys.commits,
		isWaiting: options.isWaiting,
		theme: options.theme,
		timeZone: options.timeZone,
		charts: options.charts,
		onChart: options.onChart,
		onLinkedCursor: options.onLinkedCursor,
	})

export const SignalsLoading = <M>(h: H<M>) => Skeleton(h, { className: "h-96 w-full" })

const Figure = <M>(h: H<M>, value: string, caption: string, tone: TypographyTone) =>
	VStack(h, { gap: "0.5", align: "end" }).children(
		Typography(h, { size: "sm", tone, weight: "semibold", numeric: true }).children(value),
		Typography(h, { size: "3xs", tone: "muted", mono: true }).children(caption),
	)

/** `VercelRegressionCallout`: a production deploy the 5xx rate jumped after, and whether it recovered. */
export const RegressionCallout = <M>(h: H<M>, regression: DeployRegression, projectId: string) => {
	const { deployment, resolvedBy } = regression
	const label = deployLabel(deployment)
	return Alert(h, { variant: "crit" }).children(
		Icon(h, "CircleWarningIcon"),
		AlertTitle(h).children(
			`5xx rose to ${formatErrorRate(regression.peakRate)} after ${label}`,
			resolvedBy === null ? " and is still elevated" : ` and recovered with ${deployLabel(resolvedBy)}`,
		),
		AlertDescription(h).children(
			Arr.join(
				[
					`${formatNumber(regression.failedRequests)} failed requests`,
					...(deployment.commitMessage === null ? [] : [`"${deployment.commitMessage}"`]),
				],
				" · ",
			),
		),
		AlertAction(h, "items-center gap-4").children(
			Figure(h, formatErrorRate(regression.beforeRate), "before", "foreground"),
			Figure(h, formatErrorRate(regression.peakRate), label, "error"),
			LinkButton(
				h,
				{
					size: "sm",
					variant: "outline",
					href: hrefOf(
						AppRoute.Traces({
							search: {
								startTime: formatWarehouseDateTime(deployedAt(deployment)),
								endTime: formatWarehouseDateTime(regression.endsAtMs),
								whereClause: vercelProjectTracesWhere(projectId),
							},
						}),
					),
				},
				["Open traces"],
			),
		),
	)
}

export type RequestFilter = Readonly<{ filterBy: VercelBreakdownBy; filterValue: string }>

/** The clicked row the whole tab is narrowed to, with the way back to every request. */
export const RequestFilterChip = <M>(h: H<M>, filter: RequestFilter, onRemove: M) =>
	RemovableChip(h, {
		label: `${DIMENSIONS[filter.filterBy].column} = ${filter.filterValue === "" ? "(none)" : filter.filterValue}`,
		onRemove,
	})

/** Above the strips: which requests they count. */
export const RequestScope = <M>(h: H<M>, filter: RequestFilter | null, onRemove: M) =>
	HStack(h, { gap: "2" }).children(
		Typography(h, { size: "xs", tone: "muted" }).children("Charts show"),
		...(filter === null
			? [Typography(h, { size: "xs", tone: "foreground", weight: "medium" }).children("every request")]
			: [
					RequestFilterChip(h, filter, onRemove),
					Typography(h, { size: "2xs", tone: "muted" }).children(
						"· latency and cold starts can't be split this way, so they're hidden",
					),
				]),
	)
