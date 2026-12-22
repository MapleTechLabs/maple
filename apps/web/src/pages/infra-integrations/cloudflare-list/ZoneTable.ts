/** The Cloudflare zone table and its loading state (Effect UI), as the Foldkit `view-tables`. */
import type { Html } from "effect/ui/html"
import { ERROR_RATE_WARN, errorRateClass } from "@maple/ui/lib/error-rate"
import {
	EMPTY_VALUE,
	formatBytes,
	formatErrorRate,
	formatLatency,
	formatNumber,
	formatPercentColumn,
} from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { Sparkline } from "@maple/views/kit/charts/Sparkline"
import { SegmentedBar } from "@maple/views/kit/Meter"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, String as Str, Option } from "effect"
import type { ZoneRow } from "../model/cloudflare/data"
import { CLIENT_ERROR_NOTABLE, MIN_RATED_REQUESTS } from "../model/cloudflare/list-model"
import type { ZoneSortKey } from "./def"
import { type Sort, sortRowsByField } from "../../../kit/table-sort"
import { AppRoute, hrefOf } from "../../../route"
import {
	ColumnHead,
	DataTable,
	DataTableEmpty,
	NUMERIC_CELL,
	DataTableRowLink,
	SkeletonRows,
} from "../../../kit/DataTable"
import { MetaLine } from "../../../kit/InfraRowParts"
import type { TimeSearch } from "../../../kit/time-controls"

// The server caps the list at 500 rows, so the row area scrolls rather than growing the page.
// Capped: a short zone name on a wide page otherwise opens a gulf before its numbers.
const NAME = "w-0 flex-1 min-w-52 max-w-90"

// Each lane shows from the page width where the row still fits: 528px of row at its shortest, 720
// with the mix, 816 with bandwidth, 944 with cache, 1040 with latency, then 144 for the account,
// plus the page's 56px of gutter and scrollbar.
const LANE = {
	mix: "hidden w-44 @min-[776px]/page:flex",
	bandwidth: "hidden w-20 justify-end @min-[872px]/page:flex",
	cache: "hidden w-28 @min-[1000px]/page:flex",
	latency: "hidden w-20 justify-end @min-[1096px]/page:flex",
}
const accountLane = (showLatency: boolean) =>
	showLatency ? "hidden w-32 @min-[1240px]/page:flex" : "hidden w-32 @min-[1144px]/page:flex"

export type SparkContext = Readonly<{ theme: ThemeColors | null; isChartReady: boolean }>

type HeadOptions<M> = Readonly<{
	key?: ZoneSortKey | undefined
	sort?: Sort<ZoneSortKey> | undefined
	onSort?: ((key: ZoneSortKey) => M) | undefined
	align?: "right" | undefined
}>

const zoneHead = <M>(h: Html.H<M>, label: string, width: string, options: HeadOptions<M>) => {
	const key = options.key
	return ColumnHead(h, {
		label,
		width,
		align: options.align,
		sort: Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(key), (key) => ({
				onSort: options.sort === undefined ? undefined : options.onSort?.(key),
				isActive: options.sort?.key === key,
				dir: options.sort?.dir ?? "desc",
			})),
		),
	})
}

/** Declared once and rendered by both the table and its skeleton so widths cannot drift. */
const zoneColumns = <M>(
	h: Html.H<M>,
	sort: Sort<ZoneSortKey> | undefined,
	onSort: ((key: ZoneSortKey) => M) | undefined,
	showAccount: boolean,
	showLatency: boolean,
) => [
	zoneHead(h, "Zone", NAME, { key: "zoneName", sort, onSort }),
	...(showAccount ? [zoneHead(h, "Account", accountLane(showLatency), {})] : []),
	zoneHead(h, "Requests", "w-44", { key: "requests", sort, onSort }),
	zoneHead(h, "Status mix", LANE.mix, { key: "clientErrorRate", sort, onSort }),
	zoneHead(h, "5xx", "w-20", { key: "errorRate", sort, onSort, align: "right" }),
	zoneHead(h, "Cache hit", LANE.cache, { key: "cacheHitRate", sort, onSort, align: "right" }),
	...(showLatency
		? [zoneHead(h, "TTFB p99", LANE.latency, { key: "ttfbP99Ms", sort, onSort, align: "right" })]
		: []),
	zoneHead(h, "Bandwidth", LANE.bandwidth, { key: "bytes", sort, onSort, align: "right" }),
]

export const ZoneTableLoading = <M>(h: Html.H<M>) =>
	DataTable(
		h,
		{ ariaLabel: "Zones" },
		zoneColumns(h, undefined, undefined, false, false),
		SkeletonRows(h, 4, () => [
			h.div
				.class(cn(NAME, "space-y-1.5"))
				.children(Skeleton(h, { className: "h-3.5 w-40" }), Skeleton(h, { className: "h-2.5 w-24" })),
			Skeleton(h, { className: "h-4 w-44" }),
			Skeleton(h, { className: cn("h-1.5", LANE.mix) }),
			Skeleton(h, { className: "h-3 w-20" }),
			Skeleton(h, { className: cn("h-3", LANE.cache) }),
			Skeleton(h, { className: cn("h-3", LANE.bandwidth) }),
		]),
	)

const RequestSpark = <M>(
	h: Html.H<M>,
	ctx: SparkContext,
	zone: ZoneRow,
	values: ReadonlyArray<number> | undefined,
	onSpark: () => M,
) =>
	values === undefined || values.length < 2 || ctx.theme === null || !ctx.isChartReady
		? h.div.class("h-5 min-w-0 flex-1")
		: h.div.class("h-5 min-w-0 flex-1").children(
				Sparkline(h, {
					chartId: `cf-spark-${Str.replace(/\W+/g, "_")(zone.zoneName)}`,
					values,
					color: resolveColor(ctx.theme, "--chart-2"),
					className: "h-full w-full",
					revision: 0,
					curve: "monotone",
					fillOpacity: [0.35, 0],
					onMessage: onSpark,
				}),
			)

/**
 * One bar per zone: 2xx/3xx/4xx/5xx shares, captioned with the 5xx share when the zone is serving
 * 5xx (the "Serving 5xx" rule), else the 4xx share, amber at the "Mostly 4xx" threshold.
 */
const StatusMix = <M>(h: Html.H<M>, zone: ZoneRow, rated: boolean) => {
	const label =
		zone.errorRate >= ERROR_RATE_WARN
			? {
					text: `${formatPercentColumn(zone.errorRate)} 5xx`,
					tone: "error" as const,
					title: "1% or more of requests are 5xx",
				}
			: zone.clientErrorRate >= CLIENT_ERROR_NOTABLE
				? {
						text: `${formatPercentColumn(zone.clientErrorRate)} 4xx`,
						tone: "warning" as const,
						title: "Half or more of requests are 4xx",
					}
				: {
						text: `${formatPercentColumn(zone.clientErrorRate)} 4xx`,
						tone: "muted" as const,
						title: undefined,
					}
	return h.div.class(cn("items-center gap-2.5", LANE.mix)).children(
		SegmentedBar(h, {
			className: "w-24 shrink-0 gap-px bg-transparent",
			minVisible: 2,
			label: `2xx ${zone.requests2xx}, 3xx ${zone.requests3xx}, 4xx ${zone.errors4xx}, 5xx ${zone.errors5xx}`,
			segments: [
				{ key: "2xx", value: zone.requests2xx, className: "bg-severity-info" },
				{ key: "3xx", value: zone.requests3xx, className: "bg-chart-2" },
				{ key: "4xx", value: zone.errors4xx, className: "bg-severity-warn" },
				{ key: "5xx", value: zone.errors5xx, className: "bg-severity-error" },
			],
		}),
		Typography(h, { truncate: true, size: "2xs", numeric: true, tone: rated ? label.tone : "muted" })
			.attrs({ title: rated ? label.title : undefined })
			.children(rated ? label.text : EMPTY_VALUE),
	)
}

type RowOptions<M> = Readonly<{
	sparks: ReadonlyMap<string, ReadonlyArray<number>> | undefined
	accounts: ReadonlyMap<string, string> | undefined
	showLatency: boolean
	spark: SparkContext
	timeSearch: TimeSearch
	onSpark: () => M
}>

const ZoneRowView = <M>(h: Html.H<M>, zone: ZoneRow, options: RowOptions<M>) => {
	const rated = zone.requests >= MIN_RATED_REQUESTS
	const meta = MetaLine(h, [
		zone.visits > 0 ? `${formatNumber(zone.visits)} visits` : "",
		rated ? "" : "too few requests to rate",
	])
	return DataTableRowLink(
		h,
		hrefOf(AppRoute.InfraCloudflareZone({ zoneName: zone.zoneName, search: options.timeSearch })),
	)
		.key(zone.serviceName)
		.children(
			h.div.class(cn(NAME, "space-y-0.5")).children(
				Typography(h, {
					size: "xs",
					tone: "foreground",
					weight: "medium",
					mono: true,
					truncate: true,
					as: "div",
					className: "group-hover:text-primary",
				})
					.attr("title", zone.zoneName)
					.children(zone.zoneName),
				meta,
			),
			options.accounts === undefined
				? null
				: h.div.class(accountLane(options.showLatency)).children(
						Typography(h, { size: "2xs", tone: "muted", mono: true, truncate: true })
							.attr("title", options.accounts.get(zone.serviceName))
							.children(options.accounts.get(zone.serviceName) ?? EMPTY_VALUE),
					),
			HStack(h, { gap: "3", align: "center", className: "w-44" }).children(
				Typography(h, {
					size: "xs",
					tone: "soft",
					numeric: true,
					className: "w-[56px] shrink-0",
				}).children(formatNumber(zone.requests)),
				RequestSpark(h, options.spark, zone, options.sparks?.get(zone.serviceName), options.onSpark),
			),
			StatusMix(h, zone, rated),
			h.div
				.class(
					cn(
						"w-20",
						NUMERIC_CELL,
						rated ? errorRateClass(zone.errorRate) : "text-muted-foreground",
					),
				)
				.children(rated ? formatErrorRate(zone.errorRate) : EMPTY_VALUE),
			h.div
				.class(cn("flex-col items-end gap-0.5", LANE.cache))
				.children(
					Typography(h, { size: "xs", tone: "soft", numeric: true }).children(
						zone.cacheHitRate === null ? EMPTY_VALUE : formatPercentColumn(zone.cacheHitRate),
					),
					Typography(h, { size: "3xs", tone: "muted", numeric: true }).children(
						zone.cacheHitRate === null
							? "nothing cacheable"
							: `of ${formatPercentColumn(zone.requests > 0 ? Num.divideUnsafe(zone.cacheableRequests, zone.requests) : 0)} cacheable`,
					),
				),
			options.showLatency
				? h.div
						.class(cn("text-foreground-soft", NUMERIC_CELL, LANE.latency))
						.children(zone.ttfbP99Ms > 0 ? formatLatency(zone.ttfbP99Ms) : EMPTY_VALUE)
				: null,
			h.div
				.class(cn("text-foreground-soft", NUMERIC_CELL, LANE.bandwidth))
				.children(formatBytes(zone.bytes)),
		)
}

export type ZoneTableOptions<M> = Readonly<{
	zones: ReadonlyArray<ZoneRow>
	sparks: ReadonlyMap<string, ReadonlyArray<number>> | undefined
	accounts: ReadonlyMap<string, string> | undefined
	sort: Sort<ZoneSortKey>
	onSort: (key: ZoneSortKey) => M
	emptyMessage: string | undefined
	spark: SparkContext
	/** The list's own time params, carried to the page a row opens. */
	timeSearch: TimeSearch
	onSpark: () => M
}>

export const ZoneTable = <M>(h: Html.H<M>, options: ZoneTableOptions<M>) => {
	const sorted = sortRowsByField(options.zones, options.sort)
	// Latency quantiles are plan-gated; four always-empty columns were most of the old table.
	const showLatency = Arr.some(options.zones, (zone) => zone.ttfbP99Ms > 0)
	return DataTable(
		h,
		{ ariaLabel: "Cloudflare zones" },
		zoneColumns(h, options.sort, options.onSort, options.accounts !== undefined, showLatency),
		sorted.length === 0
			? [DataTableEmpty(h, [options.emptyMessage ?? "No zone traffic in this window"])]
			: Arr.map(sorted, (zone) =>
					ZoneRowView(h, zone, {
						sparks: options.sparks,
						accounts: options.accounts,
						showLatency,
						spark: options.spark,
						timeSearch: options.timeSearch,
						onSpark: options.onSpark,
					}),
				),
	)
}
