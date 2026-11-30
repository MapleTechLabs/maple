import type { SupabaseApiTopPathsResponse, SupabaseApiTrafficResponse } from "@maple/domain/http"
import { formatErrorRate, formatLatency, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { resolveSeriesColors } from "@maple/ui/lib/semantic-series-colors"
import { cn } from "@maple/ui/lib/utils"
import { panel, panelHeader } from "@maple/views/ui/panel"
import type { Html, HtmlBuilder } from "foldkit/html"
import { textLink } from "@maple/views/ui/text-link"
import * as BarChart from "@maple/views/charts/bar-chart"
import * as Chart from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { chartLoading, chartPlotArea } from "@maple/views/ui/chart-state"
import { ERROR_RATE_LIMIT } from "../health"
import { STATUS_CLASSES, trafficRows, trafficShares } from "./derive"
import { Message } from "./message"
import type { Model } from "./model"
import { keyedBody, MANAGE_HREF, panelEmpty, panelLink } from "../panel"
import { typography } from "@maple/views/ui/typography"
import { Array as Arr } from "effect"
import { hstack, vstack } from "@maple/views/ui/stack"

// "API requests": the gateway's requests by status class, its totals, and the busiest paths.

type H = HtmlBuilder<Message>

const PLOT_HEIGHT = 220
const STATUS_COLORS = resolveSeriesColors([...STATUS_CLASSES])

const total = (h: H, value: string, label: string, className?: string): Html =>
	vstack(h, { gap: "0.5", align: "end" }, [
		h.span(
			[h.Class(cn("font-mono text-lg font-semibold tabular-nums text-foreground", className))],
			[value],
		),
		typography(h, { size: "2xs", tone: "muted" }, [label]),
	])

const totals = (h: H, traffic: SupabaseApiTrafficResponse): Html =>
	hstack(h, { gap: "6", align: "start" }, [
		total(h, formatNumber(traffic.requests), "requests"),
		total(
			h,
			formatErrorRate(traffic.errorRate5xx),
			"5xx",
			traffic.errorRate5xx >= ERROR_RATE_LIMIT ? "text-severity-error" : undefined,
		),
		total(h, formatLatency(traffic.p95OriginMs), "p95 origin time"),
	])

const legend = (h: H, traffic: SupabaseApiTrafficResponse, isOpen: boolean): Html =>
	hstack(h, { gap: "3", align: "center", justify: "between", wrap: true, className: "px-4 pb-3" }, [
		hstack(
			h,
			{ gap: "4", align: "center", wrap: true },
			Arr.map(trafficShares(traffic.buckets), ({ status, share }) =>
				hstack(
					h,
					{
						gap: "1.5",
						align: "center",
						inline: true,
						as: "span",
						className: "font-mono text-2xs text-muted-foreground",
						attributes: [h.Key(status)],
					},
					[
						h.span([
							h.Class("size-2 rounded-xs"),
							h.Style({
								"background-color": STATUS_COLORS.get(status) ?? "var(--muted-foreground)",
							}),
						]),
						`${status} ${formatPercent(share)}`,
					],
				),
			),
		),
		textLink(
			h,
			{
				size: "2xs",
				onClick: Message.ClickedToggleTopPaths(),
				tone: "muted",
				attributes: [h.AriaExpanded(isOpen)],
			},
			[isOpen ? "Hide top paths" : "Top paths →"],
		),
	])

const bars = (
	h: H,
	model: Model,
	traffic: SupabaseApiTrafficResponse,
	theme: ThemeColors | null,
	timeZone: string,
) =>
	chartPlotArea(h, PLOT_HEIGHT, [
		theme === null || model.chartRuntime._tag !== "Ready"
			? chartLoading(h, { variant: "bar" })
			: h.submodel({
					slotId: "supabase-traffic",
					model: model.charts.traffic ?? Chart.init(),
					view: BarChart.view,
					toParentMessage: (message: Chart.Message) =>
						Message.GotChartMessage({ chartId: "traffic", message }),
					viewInputs: {
						chartId: "supabase-traffic",
						data: trafficRows(traffic.buckets),
						theme,
						timeZone,
						nowMs: model.nowMs,
						stacked: true,
						className: "h-full w-full",
					},
				}),
	])

const PATH_ROW = "flex items-center gap-4 border-t border-border-subtle px-4 py-2 text-xs"

const topPathsList = (h: H, paths: SupabaseApiTopPathsResponse): Html =>
	paths.paths.length === 0
		? panelEmpty(h, ["No paths in this window"])
		: h.div(
				[h.AriaLabel("Top paths")],
				Arr.map(paths.paths, (path) =>
					h.div(
						[h.Key(`${path.method} ${path.path}`), h.Class(PATH_ROW)],
						[
							h.span(
								[h.Class("w-14 shrink-0 font-mono text-2xs text-muted-foreground")],
								[path.method],
							),
							h.span(
								[h.Class("min-w-0 flex-1 truncate font-mono"), h.Title(path.path)],
								[path.path],
							),
							h.span(
								[h.Class("w-20 text-right font-mono tabular-nums")],
								[formatNumber(path.requests)],
							),
							h.span(
								[
									h.Class(
										cn(
											"w-16 text-right font-mono tabular-nums",
											path.errors5xx > 0
												? "text-severity-error"
												: "text-muted-foreground",
										),
									),
								],
								[`${formatNumber(path.errors5xx)} 5xx`],
							),
							h.span(
								[h.Class("w-20 text-right font-mono tabular-nums text-muted-foreground")],
								[formatLatency(path.p95OriginMs)],
							),
						],
					),
				),
			)

const trafficBody = (
	h: H,
	model: Model,
	traffic: SupabaseApiTrafficResponse,
	theme: ThemeColors | null,
	timeZone: string,
	isLogsEnabled: boolean,
): Html => {
	if (traffic.requests === 0)
		return isLogsEnabled
			? panelEmpty(h, ["No API requests in this window"])
			: panelEmpty(h, [
					"API traffic comes from this project's logs. Turn on Logs for it to see requests here. ",
					panelLink(h, MANAGE_HREF, "Manage projects"),
				])
	return h.div(
		[],
		[
			hstack(h, { align: "stretch", justify: "end", className: "px-4 pt-3" }, [totals(h, traffic)]),
			h.div([h.Class("px-4 py-3")], [bars(h, model, traffic, theme, timeZone)]),
			legend(h, traffic, model.isTopPathsOpen),
			...(model.isTopPathsOpen
				? [
						keyedBody(h, model.topPaths, {
							rows: 4,
							failureTitle: "Couldn't load the top paths",
							onRetry: Message.ClickedRetry({ section: "topPaths" }),
							render: (paths) => topPathsList(h, paths),
						}),
					]
				: []),
		],
	)
}

export const trafficPanel = (
	h: H,
	model: Model,
	theme: ThemeColors | null,
	timeZone: string,
	isLogsEnabled: boolean,
): Html =>
	panel(h, { className: "lg:col-span-2" }, [
		panelHeader(h, {
			title: "API requests",
			description: "REST, Auth, Storage and Realtime through the Supabase gateway",
		}),
		keyedBody(h, model.traffic, {
			rows: 6,
			failureTitle: "Couldn't load API requests",
			onRetry: Message.ClickedRetry({ section: "traffic" }),
			render: (traffic) => trafficBody(h, model, traffic, theme, timeZone, isLogsEnabled),
		}),
	])
