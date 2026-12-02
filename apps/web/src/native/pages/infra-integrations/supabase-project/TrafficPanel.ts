// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** "API requests": the gateway's requests by status class, its totals, and the busiest paths. */
import type { Html } from "@effect/ui/html"
import type { SupabaseApiTopPathsResponse, SupabaseApiTrafficResponse } from "@maple/domain/http"
import { formatErrorRate, formatLatency, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { resolveSeriesColors } from "@maple/ui/lib/semantic-series-colors"
import { cn } from "@maple/ui/lib/utils"
import type * as Chart from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ChartLoading, ChartPlotArea } from "@maple/views/kit/ChartState"
import { BarChart } from "@maple/views/kit/charts/BarChart"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { styleText } from "@maple/views/kit/style-text"
import { Array as Arr } from "effect"
import type { AsyncResult } from "effect/reactivity"
import { ERROR_RATE_LIMIT } from "../../../../page/infra-integrations/supabase/health"
import { MANAGE_HREF } from "../../../../page/infra-integrations/supabase/panel"
import {
	STATUS_CLASSES,
	trafficRows,
	trafficShares,
} from "../../../../page/infra-integrations/supabase/project/derive"
import { PanelEmpty, PanelLink, ResultBody } from "../supabase-kit/parts"

const PLOT_HEIGHT = 220
const STATUS_COLORS = resolveSeriesColors([...STATUS_CLASSES])

const Total = <M>(h: Html.H<M>, value: string, label: string, className?: string) =>
	VStack(h, { gap: "0.5", align: "end" }).children(
		h.span.class(cn("text-lg font-semibold tabular-nums text-foreground", className)).children(value),
		Typography(h, { size: "2xs", tone: "muted" }).children(label),
	)

const Totals = <M>(h: Html.H<M>, traffic: SupabaseApiTrafficResponse) =>
	HStack(h, { gap: "6", align: "start" }).children(
		Total(h, formatNumber(traffic.requests), "requests"),
		Total(
			h,
			formatErrorRate(traffic.errorRate5xx),
			"5xx",
			traffic.errorRate5xx >= ERROR_RATE_LIMIT ? "text-severity-error" : undefined,
		),
		Total(h, formatLatency(traffic.p95OriginMs), "p95 origin time"),
	)

export type TrafficPanelOptions<M> = Readonly<{
	traffic: AsyncResult.AsyncResult<SupabaseApiTrafficResponse, LoadFailure>
	topPaths: AsyncResult.AsyncResult<SupabaseApiTopPathsResponse, LoadFailure>
	isTopPathsOpen: boolean
	isLogsEnabled: boolean
	/** `null` until the chart library and the theme colours are in. */
	theme: ThemeColors | null
	chart: Chart.Model
	timeZone: string
	nowMs: number
	onChart: (message: Chart.Message) => M
	onToggleTopPaths: M
	onRetryTraffic: M
	onRetryTopPaths: M
}>

const Legend = <M>(h: Html.H<M>, traffic: SupabaseApiTrafficResponse, options: TrafficPanelOptions<M>) =>
	HStack(h, { gap: "3", align: "center", justify: "between", wrap: true, className: "px-4 pb-3" }).children(
		HStack(h, { gap: "4", align: "center", wrap: true }).children(
			...Arr.map(trafficShares(traffic.buckets), ({ status, share }) =>
				HStack(h, {
					gap: "1.5",
					align: "center",
					inline: true,
					as: "span",
					className: "font-mono text-2xs text-muted-foreground",
				})
					.key(status)
					.children(
						h.span.attrs({
							class: "size-2 rounded-xs",
							style: styleText({
								"background-color": STATUS_COLORS.get(status) ?? "var(--muted-foreground)",
							}),
						}),
						`${status} ${formatPercent(share)}`,
					),
			),
		),
		TextLinkButton(h, { size: "2xs", tone: "muted" })
			.attr("aria-expanded", options.isTopPathsOpen ? "true" : "false")
			.on("click", options.onToggleTopPaths)
			.children(options.isTopPathsOpen ? "Hide top paths" : "Top paths →"),
	)

const Bars = <M>(h: Html.H<M>, traffic: SupabaseApiTrafficResponse, options: TrafficPanelOptions<M>) =>
	ChartPlotArea(h, PLOT_HEIGHT).children(
		options.theme === null
			? ChartLoading(h, { variant: "bar" })
			: BarChart(h, {
					model: options.chart,
					onMessage: options.onChart,
					chartId: "supabase-traffic",
					data: trafficRows(traffic.buckets),
					theme: options.theme,
					timeZone: options.timeZone,
					nowMs: options.nowMs,
					stacked: true,
					className: "h-full w-full",
				}),
	)

const PATH_ROW = "flex items-center gap-4 border-t border-border-subtle px-4 py-2 text-xs"

const TopPathsList = <M>(h: Html.H<M>, paths: SupabaseApiTopPathsResponse) =>
	paths.paths.length === 0
		? PanelEmpty(h, ["No paths in this window"])
		: h.div.attr("aria-label", "Top paths").children(
				...Arr.map(paths.paths, (path) =>
					h.div
						.key(`${path.method} ${path.path}`)
						.class(PATH_ROW)
						.children(
							h.span
								.class("w-14 shrink-0 font-mono text-2xs text-muted-foreground")
								.children(path.method),
							h.span
								.attrs({ class: "min-w-0 flex-1 truncate font-mono", title: path.path })
								.children(path.path),
							h.span
								.class("w-20 text-right tabular-nums")
								.children(formatNumber(path.requests)),
							h.span
								.class(
									cn(
										"w-16 text-right tabular-nums",
										path.errors5xx > 0 ? "text-severity-error" : "text-muted-foreground",
									),
								)
								.children(`${formatNumber(path.errors5xx)} 5xx`),
							h.span
								.class("w-20 text-right tabular-nums text-muted-foreground")
								.children(formatLatency(path.p95OriginMs)),
						),
				),
			)

const TrafficBody = <M>(
	h: Html.H<M>,
	traffic: SupabaseApiTrafficResponse,
	options: TrafficPanelOptions<M>,
) => {
	if (traffic.requests === 0)
		return options.isLogsEnabled
			? PanelEmpty(h, ["No API requests in this window"])
			: PanelEmpty(h, [
					"API traffic comes from this project's logs. Turn on Logs for it to see requests here. ",
					PanelLink(h, MANAGE_HREF, "Manage projects"),
				])
	return h.div.children(
		HStack(h, { align: "stretch", justify: "end", className: "px-4 pt-3" }).children(Totals(h, traffic)),
		h.div.class("px-4 py-3").children(Bars(h, traffic, options)),
		Legend(h, traffic, options),
		options.isTopPathsOpen &&
			ResultBody(h, options.topPaths, {
				rows: 4,
				failureTitle: "Couldn't load the top paths",
				onRetry: options.onRetryTopPaths,
				render: (paths) => TopPathsList(h, paths),
			}),
	)
}

export const TrafficPanel = <M>(h: Html.H<M>, options: TrafficPanelOptions<M>) =>
	Panel(h, { className: "lg:col-span-2" }).children(
		PanelHeader(h, {
			title: "API requests",
			description: "REST, Auth, Storage and Realtime through the Supabase gateway",
		}),
		ResultBody(h, options.traffic, {
			rows: 6,
			failureTitle: "Couldn't load API requests",
			onRetry: options.onRetryTraffic,
			render: (traffic) => TrafficBody(h, traffic, options),
		}),
	)
