// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Cloudflare zone table and its loading state (Effect UI), as the Foldkit `view-tables`. */
import type { Html } from "@effect/ui/html"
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
import { Skeleton, SkeletonLine } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import type { ZoneRow } from "../../../../page/infra-integrations/cloudflare/data"
import {
	CLIENT_ERROR_NOTABLE,
	MIN_RATED_REQUESTS,
} from "../../../../page/infra-integrations/cloudflare/list-model"
import type { ZoneSortKey } from "../../../../page/infra-integrations/cloudflare/list/model"
import { type Sort, sortRowsByField } from "../../../../page/kit/table-sort"
import { AppRoute, hrefOf } from "../../../../route"
import {
	ColumnHead,
	DataTable,
	DataTableEmpty,
	NUMERIC_CELL,
	ROW_LINK_CLASS,
	SkeletonRows,
} from "../../../kit/DataTable"
import { MetaLine } from "../../../kit/InfraRowParts"

// The server caps the list at 500 rows, so the row area scrolls rather than growing the page.
// Capped: a short zone name on a wide page otherwise opens a gulf before its numbers.
const NAME = "w-0 flex-1 min-w-52 max-w-90"

export type SparkContext = Readonly<{ theme: ThemeColors | null; isChartReady: boolean }>

type HeadOptions<M> = Readonly<{
	key?: ZoneSortKey | undefined
	sort?: Sort<ZoneSortKey> | undefined
	onSort?: ((key: ZoneSortKey) => M) | undefined
	align?: "right" | undefined
	hidden?: string | undefined
}>

const zoneHead = <M>(h: Html.H<M>, label: string, width: string, options: HeadOptions<M>) => {
	const key = options.key
	return ColumnHead(h, {
		label,
		width,
		align: options.align,
		hidden: options.hidden,
		sort:
			key === undefined
				? undefined
				: {
						onSort: options.sort === undefined ? undefined : options.onSort?.(key),
						isActive: options.sort?.key === key,
						dir: options.sort?.dir ?? "desc",
					},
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
	...(showAccount ? [zoneHead(h, "Account", "w-32", { hidden: "hidden lg:flex" })] : []),
	zoneHead(h, "Requests", "w-48", { key: "requests", sort, onSort }),
	zoneHead(h, "Status mix", "w-52", { key: "clientErrorRate", sort, onSort, hidden: "hidden md:flex" }),
	zoneHead(h, "5xx", "w-20", { key: "errorRate", sort, onSort, align: "right" }),
	zoneHead(h, "Cache hit", "w-32", {
		key: "cacheHitRate",
		sort,
		onSort,
		align: "right",
		hidden: "hidden lg:flex",
	}),
	...(showLatency
		? [
				zoneHead(h, "TTFB p99", "w-20", {
					key: "ttfbP99Ms",
					sort,
					onSort,
					align: "right",
					hidden: "hidden lg:flex",
				}),
			]
		: []),
	zoneHead(h, "Bandwidth", "w-24", {
		key: "bytes",
		sort,
		onSort,
		align: "right",
		hidden: "hidden md:flex",
	}),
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
			Skeleton(h, { className: "h-4 w-48" }),
			Skeleton(h, { className: "hidden h-1.5 w-52 md:block" }),
			Skeleton(h, { className: "h-3 w-20" }),
			SkeletonLine(h, { width: "32", visibleFrom: "lg" }),
			Skeleton(h, { className: "hidden h-3 w-24 md:block" }),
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
					animatesEntrance: false,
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
					className: "text-severity-error",
					title: "1% or more of requests are 5xx",
				}
			: zone.clientErrorRate >= CLIENT_ERROR_NOTABLE
				? {
						text: `${formatPercentColumn(zone.clientErrorRate)} 4xx`,
						className: "text-severity-warn",
						title: "Half or more of requests are 4xx",
					}
				: {
						text: `${formatPercentColumn(zone.clientErrorRate)} 4xx`,
						className: "text-muted-foreground",
						title: undefined,
					}
	return h.div.class("hidden w-52 items-center gap-2.5 md:flex").children(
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
		h.span
			.attrs({
				class: cn(
					"truncate text-2xs tabular-nums",
					rated ? label.className : "text-muted-foreground",
				),
				title: rated ? label.title : undefined,
			})
			.children(rated ? label.text : EMPTY_VALUE),
	)
}

type RowOptions<M> = Readonly<{
	sparks: ReadonlyMap<string, ReadonlyArray<number>> | undefined
	accounts: ReadonlyMap<string, string> | undefined
	showLatency: boolean
	spark: SparkContext
	onSpark: () => M
}>

const ZoneRowView = <M>(h: Html.H<M>, zone: ZoneRow, options: RowOptions<M>) => {
	const rated = zone.requests >= MIN_RATED_REQUESTS
	const meta = MetaLine(h, [
		zone.visits > 0 ? `${formatNumber(zone.visits)} visits` : "",
		rated ? "" : "too few requests to rate",
	])
	return h.a
		.key(zone.serviceName)
		.attrs({
			class: ROW_LINK_CLASS,
			href: hrefOf(AppRoute.InfraCloudflareZone({ zoneName: zone.zoneName, search: {} })),
		})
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
				: h.div
						.class("hidden w-32 truncate font-mono text-2xs text-muted-foreground lg:block")
						.children(options.accounts.get(zone.serviceName) ?? EMPTY_VALUE),
			HStack(h, { gap: "3", align: "center", className: "w-48" }).children(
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
				.class("hidden w-32 flex-col items-end gap-0.5 lg:flex")
				.children(
					Typography(h, { size: "xs", tone: "soft", numeric: true }).children(
						zone.cacheHitRate === null ? EMPTY_VALUE : formatPercentColumn(zone.cacheHitRate),
					),
					Typography(h, { size: "3xs", tone: "muted", numeric: true }).children(
						zone.cacheHitRate === null
							? "nothing cacheable"
							: `of ${formatPercentColumn(zone.requests > 0 ? zone.cacheableRequests / zone.requests : 0)} cacheable`,
					),
				),
			options.showLatency
				? h.div
						.class(cn("hidden w-20 text-foreground-soft lg:block", NUMERIC_CELL))
						.children(zone.ttfbP99Ms > 0 ? formatLatency(zone.ttfbP99Ms) : EMPTY_VALUE)
				: null,
			h.div
				.class(cn("hidden w-24 text-foreground-soft md:block", NUMERIC_CELL))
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
						onSpark: options.onSpark,
					}),
				),
	)
}
