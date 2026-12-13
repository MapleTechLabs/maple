// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The DNS and security sections (Effect UI), as the Foldkit `cloudflare/zone/view-sections`. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { CHART_EMPTY_MESSAGE } from "@maple/views/charts/infra-metric-chart"
import type { LongRow } from "@maple/views/charts/infra-metric-series"
import { stackedBreakdown } from "@maple/views/charts/stacked-breakdown-chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import * as Chart from "@maple/views/kit/charts/Chart"
import { PlotBoxChart } from "@maple/views/kit/charts/PlotBoxChart"
import { columnClass } from "@maple/views/kit/column.helpers"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { CloudflareFilters } from "../model/cloudflare/filters"
import type { ZoneDns, ZoneSecurity } from "../model/cloudflare/data"
import { CHART_HEIGHT, ChartCard, ChartCardMessage } from "../../../kit/ChartCard"
import { ColumnHead, DataTable, DataTableEmpty } from "../../../kit/DataTable"
import { SeriesLegend } from "../../../kit/SeriesLegend"
import { PanelScope } from "./Scope"

export type SectionContext<M> = Readonly<{
	filters: CloudflareFilters
	theme: ThemeColors
	timeZone: string
	charts: Readonly<Record<string, Chart.Model>>
	onChart: (chartId: string, message: Chart.Message) => M
}>

/** Legend chips beyond this collapse into a `+N`, so the legend can never reflow the card header. */
const MAX_LEGEND_CHIPS = 8

const ROW_CLASS = hstackClass({ gap: "4", className: stripClass("hoverRow") })

const INIT_CHART = Chart.init()

export const DNS_REASON = "DNS analytics is a separate dataset with its own dimensions"
export const SECURITY_REASON = "Firewall events carry their own dimensions"

const StackedChart = <M>(
	h: Html.H<M>,
	options: Readonly<{
		title: string
		rows: ReadonlyArray<LongRow>
		colors: Readonly<Record<string, string>>
		order: ReadonlyArray<string>
		scope: View.Content<M> | undefined
		chartId: string
	}>,
	ctx: SectionContext<M>,
) => {
	const built = stackedBreakdown({
		rows: options.rows,
		colors: options.colors,
		order: options.order,
		theme: ctx.theme,
		timeZone: ctx.timeZone,
		gradientPrefix: options.chartId,
	})
	return ChartCard(
		h,
		{
			title: options.title,
			scope: options.scope,
			legend: SeriesLegend(h, {
				maxItems: MAX_LEGEND_CHIPS,
				items: Arr.map(built.legend, ({ name, label, color }) => ({
					key: name,
					label,
					title: label,
					color,
				})),
			}),
		},
		[
			built.isEmpty
				? ChartCardMessage(h, CHART_EMPTY_MESSAGE)
				: PlotBoxChart(h, {
						model: ctx.charts[options.chartId] ?? INIT_CHART,
						onMessage: (message) => ctx.onChart(options.chartId, message),
						chartId: options.chartId,
						spec: built.spec,
						ariaLabel: options.title,
						height: CHART_HEIGHT,
					}),
		],
	)
}

const Busy = <M>(h: Html.H<M>, isWaiting: boolean) =>
	h.div.attrs({
		class: cn("space-y-4", refreshingClass(isWaiting)),
		"aria-busy": isWaiting ? "true" : undefined,
	})

// NOERROR is healthy; NXDOMAIN is the interesting signal; server-side failures render hot.
const RESPONSE_CODE_COLORS = {
	NOERROR: "var(--severity-info)",
	NXDOMAIN: "var(--severity-warn)",
	SERVFAIL: "var(--severity-error)",
	REFUSED: "color-mix(in oklab, var(--severity-error) 60%, transparent)",
	unknown: "color-mix(in oklab, var(--muted-foreground) 35%, transparent)",
} as const satisfies Record<string, string>

const RESPONSE_CODE_ORDER = ["NOERROR", "NXDOMAIN", "SERVFAIL", "REFUSED", "unknown"]

const Cell = <M>(h: Html.H<M>, className: string, text: string) => h.div.class(className).children(text)

/** Nothing when the zone has no DNS analytics. */
export const DnsSection = <M>(h: Html.H<M>, data: ZoneDns, isWaiting: boolean, ctx: SectionContext<M>) => {
	if (data.buckets.length === 0 && data.names.length === 0) return null
	const rows = [...data.names].sort((a, b) => Num.subtract(b.queries, a.queries))
	return Busy(h, isWaiting).children(
		StackedChart(
			h,
			{
				title: "DNS queries by response code",
				rows: Arr.map(data.buckets, (bucket) => ({
					bucket: bucket.bucket,
					attributeValue: bucket.responseCode,
					value: bucket.queries,
				})),
				colors: RESPONSE_CODE_COLORS,
				order: RESPONSE_CODE_ORDER,
				chartId: "cf-dns-chart",
				scope: PanelScope(h, {
					filters: ctx.filters,
					ignoredFilters: data.ignoredFilters,
					reason: DNS_REASON,
					id: "cf-scope-dns",
				}),
			},
			ctx,
		),
		DataTable(
			h,
			{ ariaLabel: "Top DNS query names", isWaiting },
			[
				ColumnHead(h, { label: "Query name", width: columnClass({ min: "56" }) }),
				ColumnHead(h, { label: "Queries", align: "right", width: "w-24" }),
				ColumnHead(h, { label: "NXDOMAIN", align: "right", width: "w-28" }),
			],
			rows.length === 0
				? [DataTableEmpty(h, ["No DNS queries in this window"])]
				: Arr.map(rows, (row) =>
						h.div
							.key(row.queryName)
							.class(ROW_CLASS)
							.children(
								Cell(
									h,
									"w-0 min-w-56 flex-1 truncate font-mono text-xs text-foreground",
									row.queryName,
								),
								Cell(
									h,
									"w-24 text-right text-xs tabular-nums text-foreground-soft",
									formatNumber(row.queries),
								),
								Cell(
									h,
									"w-28 text-right text-xs tabular-nums text-foreground-soft",
									row.queries > 0
										? formatPercent(Num.divideUnsafe(row.nxdomain, row.queries))
										: EMPTY_VALUE,
								),
							),
					),
		),
	)
}

// Blocks render hot, challenges in the warn ramp, pass-through actions stay muted.
const ACTION_COLORS = {
	block: "var(--severity-error)",
	drop: "var(--severity-error)",
	challenge: "var(--severity-warn)",
	jschallenge: "color-mix(in oklab, var(--severity-warn) 75%, transparent)",
	managed_challenge: "color-mix(in oklab, var(--severity-warn) 55%, transparent)",
	skip: "color-mix(in oklab, var(--muted-foreground) 55%, transparent)",
	log: "color-mix(in oklab, var(--muted-foreground) 40%, transparent)",
	allow: "var(--severity-info)",
	unknown: "color-mix(in oklab, var(--muted-foreground) 25%, transparent)",
} as const satisfies Record<string, string>

const ACTION_ORDER = [
	"block",
	"drop",
	"challenge",
	"jschallenge",
	"managed_challenge",
	"skip",
	"log",
	"allow",
	"unknown",
]

/** Nothing when the window has no security events. */
export const SecuritySection = <M>(
	h: Html.H<M>,
	data: ZoneSecurity,
	isWaiting: boolean,
	ctx: SectionContext<M>,
) => {
	if (data.buckets.length === 0 && data.top.length === 0) return null
	const rows = [...data.top].sort((a, b) => Num.subtract(b.events, a.events))
	return Busy(h, isWaiting).children(
		StackedChart(
			h,
			{
				title: "Security events by action",
				rows: Arr.map(data.buckets, (bucket) => ({
					bucket: bucket.bucket,
					attributeValue: bucket.action,
					value: bucket.events,
				})),
				colors: ACTION_COLORS,
				order: ACTION_ORDER,
				chartId: "cf-security-chart",
				scope: PanelScope(h, {
					filters: ctx.filters,
					ignoredFilters: data.ignoredFilters,
					reason: SECURITY_REASON,
					id: "cf-scope-security",
				}),
			},
			ctx,
		),
		DataTable(
			h,
			{ ariaLabel: "Top security rules", isWaiting },
			[
				ColumnHead(h, { label: "Rule", width: columnClass({ min: "52" }) }),
				ColumnHead(h, { label: "Source", width: "w-32", hidden: "hidden md:flex" }),
				ColumnHead(h, { label: "Action", width: "w-32" }),
				ColumnHead(h, { label: "Host", width: "w-44", hidden: "hidden lg:flex" }),
				ColumnHead(h, { label: "Events", align: "right", width: "w-24" }),
			],
			rows.length === 0
				? [DataTableEmpty(h, ["No security events in this window"])]
				: Arr.map(rows, (row) =>
						h.div
							.key(`${row.source}:${row.action}:${row.ruleId}:${row.host}`)
							.class(ROW_CLASS)
							.children(
								Cell(
									h,
									"w-0 min-w-52 flex-1 truncate font-mono text-xs text-foreground",
									row.ruleId,
								),
								Cell(
									h,
									"hidden w-32 truncate font-mono text-xs text-foreground-soft md:block",
									row.source,
								),
								Cell(h, "w-32 truncate font-mono text-xs text-foreground-soft", row.action),
								Cell(
									h,
									"hidden w-44 truncate font-mono text-xs text-foreground-soft lg:block",
									row.host,
								),
								Cell(
									h,
									"w-24 text-right text-xs tabular-nums text-foreground-soft",
									formatNumber(row.events),
								),
							),
					),
		),
	)
}
