// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The functions tab's charts (Effect UI), as the Foldkit project page's `view-functions`:
 * invocations, cold starts, duration and init time per bucket, for every route or the picked one.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { VercelInfraFunctionBucket } from "@maple/domain/http"
import { EMPTY_VALUE, formatLatency, formatNumber, formatPercent } from "@maple/ui/lib/format"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { RemovableChip } from "@maple/views/kit/RemovableChip"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr } from "effect"
import type { CommitMarker } from "../../../kit/service-metrics/marker-layout"
import { functionRows } from "../model/vercel/project-signals"
import { CorrelationStrips, type StripSeries } from "../../../kit/CorrelationStrips"

type H<M> = Html.H<M>

const Summary = <M>(h: H<M>, value: string, caption: string): ReadonlyArray<View.Content<M>> => [
	Typography(h, { size: "sm", tone: "foreground", weight: "semibold", numeric: true }).children(value),
	Typography(h, { size: "3xs", tone: "muted", mono: true }).children(caption),
]

const sum = (
	buckets: ReadonlyArray<VercelInfraFunctionBucket>,
	pick: (b: VercelInfraFunctionBucket) => number,
) => Arr.reduce(buckets, 0, (total, bucket) => Num.sum(total, pick(bucket)))

/** The largest bucket value: a window-wide quantile would need the raw spans, the peak needs none. */
const peak = (
	buckets: ReadonlyArray<VercelInfraFunctionBucket>,
	pick: (b: VercelInfraFunctionBucket) => number,
) => Arr.reduce(buckets, 0, (max, bucket) => Num.ReducerMax.combine(max, pick(bucket)))

const strips = <M>(
	h: H<M>,
	buckets: ReadonlyArray<VercelInfraFunctionBucket>,
): ReadonlyArray<StripSeries<M>> => {
	const rows = functionRows(buckets)
	const invocations = sum(buckets, (b) => b.invocations)
	const coldStarts = sum(buckets, (b) => b.coldStarts)
	return [
		{
			id: "vercel-fn-invocations",
			label: "Invocations",
			source: "Invoke Function",
			rows: rows.invocations,
			unit: "count",
			summary: Summary(h, formatNumber(invocations), "in this window"),
		},
		{
			id: "vercel-fn-cold",
			label: "Cold starts",
			source: "share of invocations",
			rows: rows.coldStarts,
			unit: "percent",
			summary: Summary(
				h,
				invocations === 0 ? EMPTY_VALUE : formatPercent(Num.divideUnsafe(coldStarts, invocations)),
				`${formatNumber(coldStarts)} cold starts`,
			),
		},
		{
			id: "vercel-fn-duration",
			label: "Duration",
			source: "Invoke Function · p50, p95",
			rows: rows.duration,
			unit: "milliseconds",
			summary: Summary(
				h,
				invocations === 0 ? EMPTY_VALUE : formatLatency(peak(buckets, (b) => b.p95DurationMs)),
				"peak p95 bucket",
			),
		},
		{
			id: "vercel-fn-init",
			label: "Init time",
			source: "cold starts · p50, p95",
			rows: rows.init,
			unit: "milliseconds",
			summary: Summary(
				h,
				coldStarts === 0 ? EMPTY_VALUE : formatLatency(peak(buckets, (b) => b.initP95Ms)),
				coldStarts === 0 ? "no cold starts" : "peak p95 bucket",
			),
		},
	]
}

/** Which invocations the charts show: every one, or those of the picked route and host, each removable. */
const ScopeLine = <M>(h: H<M>, options: FunctionSignalsOptions<M>) =>
	HStack(h, { gap: "2" }).children(
		Typography(h, { size: "xs", tone: "muted" }).children("Charts show"),
		options.route === undefined && options.host === undefined
			? Typography(h, { size: "xs", tone: "foreground", weight: "medium" }).children("every invocation")
			: null,
		options.route === undefined
			? null
			: RemovableChip(h, {
					label: `route = ${options.route === "" ? "(no route)" : options.route}`,
					onRemove: options.onClearRoute,
				}),
		options.host === undefined
			? null
			: RemovableChip(h, { label: `calls ${options.host}`, onRemove: options.onClearHost }),
	)

export type FunctionSignalsOptions<M> = Readonly<{
	route: string | undefined
	host: string | undefined
	/** The filled buckets, or null while they load. */
	buckets: ReadonlyArray<VercelInfraFunctionBucket> | null
	failure: LoadFailure | null
	isWaiting: boolean
	deploys: ReadonlyArray<CommitMarker>
	/** Null until the chart runtime and theme are in. */
	theme: ThemeColors | null
	timeZone: string
	charts: Readonly<Record<string, Chart.Model>>
	onChart: (chartId: string, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
	onClearRoute: M
	onClearHost: M
	onRetry: M
}>

export const FunctionSignals = <M>(
	h: H<M>,
	options: FunctionSignalsOptions<M>,
): ReadonlyArray<View.Content<M>> => {
	const scope = ScopeLine(h, options)
	if (options.failure !== null)
		return [
			scope,
			ErrorState(h, {
				failure: options.failure,
				title: "Couldn't load the functions over time",
				onRetry: options.onRetry,
			}),
		]
	if (options.buckets === null || options.theme === null)
		return [scope, Skeleton(h, { className: "h-96 w-full" })]
	return [
		scope,
		CorrelationStrips(h, {
			strips: strips(h, options.buckets),
			xDomain: Arr.map(options.buckets, (bucket) => bucket.bucket),
			deploys: options.deploys,
			isWaiting: options.isWaiting,
			theme: options.theme,
			timeZone: options.timeZone,
			charts: options.charts,
			onChart: options.onChart,
			onLinkedCursor: options.onLinkedCursor,
		}),
	]
}
