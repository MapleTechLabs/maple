// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { McpClientKind } from "@maple/domain/mcp-clients"
import { cn } from "@maple/ui/lib/utils"
import * as Chart from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { ChartEmpty } from "@maple/views/kit/ChartState"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Meter } from "@maple/views/kit/Meter"
import { PanelHeader } from "@maple/views/kit/Panel"
import { HStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { columnClass } from "@maple/views/ui/column.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { formatDurationNs } from "@maple/web-data/lib/tool-analytics"
import { Array as Arr, Option, Record } from "effect"
import { TOOL_CHIP } from "../../model/kit/error-chip"
import { McpClientIcon, McpKindTag } from "../../kit/McpClient"
import { RelativeTime } from "../../kit/RelativeTime"
import { SeriesLegend } from "../../kit/SeriesLegend"
import { ToolPlot, type ToolPlotInputs } from "../../kit/ToolPlot"
import { VolumeSparkCell } from "../../kit/ToolSpark"

// Pieces every MCP view shares (Effect UI), ported from the Foldkit `page/mcp/view-kit` (now deleted): the chart cell, section
// headings, number cells, client glyphs, the scope row.

/** A Volume spark's colour, resolved for the canvas, and where its (ignored) messages go. */
export type McpSparkEnv<M> = Readonly<{ color: string; onMessage: (message: Chart.Message) => M }>

/** The charts' Models (by chart id), the theme and zone they draw in, and where their messages go. */
export type McpChartEnv<M> = Readonly<{
	charts: Readonly<Record<string, Chart.Model>>
	theme: ThemeColors
	timeZone: string
	onChart: (chartId: string, message: Chart.Message) => M
	spark: McpSparkEnv<M>
}>

/** The Volume cell: the Agent Tools table's line spark, framed even when the row is all zeros. */
export const VolumeSpark = <M>(
	h: Html.H<M>,
	spark: McpSparkEnv<M>,
	chartId: string,
	values: ReadonlyArray<number>,
) => VolumeSparkCell(h, { chartId, values, color: spark.color, onMessage: spark.onMessage })

/** A subtle "View traces" link in a chart or section header. */
export const ViewTracesLink = <M>(
	h: Html.H<M>,
	href: string,
	options: Readonly<{ label?: string | undefined; ariaLabel?: string | undefined }> = {},
) => {
	const link = TextLink(h, { size: "2xs", href, tone: "muted", isMono: true, className: "shrink-0 gap-1" })
	return (options.ariaLabel === undefined ? link : link.attr("aria-label", options.ariaLabel)).children(
		options.label ?? "View traces",
		Icon(h, "ArrowRightIcon", { size: 10 }),
	)
}

/** A chart cell: the title and legend, then the plot (or the empty note). */
export const McpPlot = <M>(
	h: Html.H<M>,
	env: McpChartEnv<M>,
	options: Readonly<{
		chartId: string
		title: string
		action?: View.Content<M> | undefined
		tracesHref?: string | undefined
		tracesLabel?: string | undefined
		tracesAriaLabel?: string | undefined
		emptyMessage?: string | undefined
		rows: ToolPlotInputs["rows"]
		series: ToolPlotInputs["series"]
		format: ToolPlotInputs["format"]
		height: number
		className?: string | undefined
	}>,
) => {
	const legend =
		options.action ??
		(options.series.length > 1
			? SeriesLegend(h, {
					items: Arr.map(options.series, (entry) => ({
						key: entry.key,
						label: entry.label,
						color: `var(${entry.token})`,
					})),
				})
			: undefined)
	const headerAction =
		options.tracesHref === undefined
			? legend
			: HStack(h, { gap: "3", align: "center", wrap: true }).children(
					legend,
					ViewTracesLink(h, options.tracesHref, {
						label: options.tracesLabel,
						ariaLabel: options.tracesAriaLabel ?? `View traces for ${options.title}`,
					}),
				)
	return h.section
		.class(cn("flex min-w-0 flex-col gap-3.5 border-b border-border px-6 py-5", options.className))
		.children(
			PanelHeader(h, {
				title: options.title,
				action: headerAction,
				divided: false,
				className: "px-0 pt-0",
			}),
			options.rows.length === 0
				? ChartEmpty(h, { height: options.height }, [
						options.emptyMessage ?? "No calls in this window",
					])
				: ToolPlot(h, {
						chartId: options.chartId,
						ariaLabel: options.title,
						height: options.height,
						rows: options.rows,
						series: options.series,
						format: options.format,
						tickCount: 3,
						marginTop: 6,
						theme: env.theme,
						timeZone: env.timeZone,
						model: Option.getOrElse(Record.get(env.charts, options.chartId), () => Chart.init()),
						onMessage: (message) => env.onChart(options.chartId, message),
					}),
		)
}

/** A table section's heading row: the title, its count, and an optional right side. */
export const SectionTitle = <M>(
	h: Html.H<M>,
	title: string,
	count: string | undefined,
	right?: View.Content<M>,
) =>
	HStack(h, { gap: "3", align: "center", justify: "between", className: "pb-3" }).children(
		HStack(h, { gap: "2.5", align: "baseline", className: "font-mono" }).children(
			Typography(h, { size: "xs", tone: "foreground", weight: "medium" }).children(title),
			count !== undefined &&
				Typography(h, {
					size: "2xs",
					tone: "subtle",
					numeric: true,
					className: "leading-3.5",
				}).children(count),
		),
		right,
	)

export const NumberCell = <M>(h: Html.H<M>, value: string, className: string) =>
	h.span.class(cn("shrink-0 text-right text-xs tabular-nums", className)).children(value)

/** A right-aligned machine-text cell (request id, trace id, clock time), in mono. */
export const IdCell = <M>(h: Html.H<M>, value: string, className: string) =>
	h.span.class(cn("shrink-0 text-right font-mono text-xs", className)).children(value)

/** The Agent Tools table's "Last call" cell: relative, a date once it is old, absolute on hover. */
export const LastSeenCell = <M>(h: Html.H<M>, value: number, nowMs: number, timeZone: string) =>
	RelativeTime(h, {
		value,
		variant: "orDate",
		nowMs,
		timeZone,
		className:
			"hidden w-24 shrink-0 text-right text-2xs tabular-nums text-foreground-subtle @min-[800px]/panel:block",
	})

export const Attr = <M>(h: Html.H<M>, name: string) =>
	InlineCode(h, { variant: "chip", size: "2xs" }).children(name)

/** The muted mono note on the right of a heading. */
export const HeadingNote = <M>(h: Html.H<M>, text: string) =>
	Typography(h, { size: "2xs", tone: "subtle", mono: true }).children(text)

export const ClientIcon = McpClientIcon

/** The client's kind as a quiet uppercase tag; unknown clients carry none. */
export const KindTag = <M>(h: Html.H<M>, kind: McpClientKind) => McpKindTag(h, kind)

/** `error.type` as a pill, in the tone Agent Sessions gives tool failures. */
export const ErrorTypeChip = <M>(h: Html.H<M>, errorType: string) =>
	Badge(h, { pill: true, size: "xs", mono: true, className: TOOL_CHIP }).children(errorType)

/** A call's duration as a bar against the table's slowest, red when the call failed. */
export const DurationMeterCell = <M>(
	h: Html.H<M>,
	options: Readonly<{ durationNs: number; max: number; isFailed: boolean }>,
) =>
	HStack(h, {
		gap: "2.5",
		align: "center",
		justify: "end",
		as: "span",
		className: "w-52 shrink-0",
	}).children(
		Meter(h, {
			value: options.durationNs,
			max: options.max,
			minVisible: 3,
			fillClassName: options.isFailed ? "bg-severity-error" : "bg-primary",
			track: "muted",
			corners: "bar",
			className: "hidden w-28 shrink-0 @min-[560px]/panel:block",
		}),
		h.span.class("w-14 text-right text-xs tabular-nums").children(formatDurationNs(options.durationNs)),
	)

/** The result lane's width, shared by its header and cells. */
export const RESULT_LANE = columnClass({ width: "28", shrink: false, inset: "4" })

/** A call's result: `ok`, or its `error.type` chip. */
export const ResultCell = <M>(h: Html.H<M>, errorType: string | null) =>
	h.span
		.class(RESULT_LANE)
		.children(
			errorType === null
				? Typography(h, { size: "xs", tone: "subtle", mono: true }).children("ok")
				: ErrorTypeChip(h, errorType),
		)

/** The scope row: what the page is narrowed to, and the window's totals. */
export const McpScopeRow = <M>(h: Html.H<M>, scope: string, count: string, rest: string) =>
	HStack(h, {
		align: "center",
		justify: "between",
		wrap: true,
		className: "gap-x-4 gap-y-2 border-b border-border bg-card px-6 py-2.5 font-mono",
	}).children(
		HStack(h, { gap: "2", wrap: true }).children(
			Eyebrow(h, { variant: "mono" }, ["Scope"]),
			Typography(h, { size: "2xs", tone: "subtle" }).children(scope),
		),
		HStack(h, {
			gap: "1.5",
			align: "center",
			as: "span",
			className: typographyClass({ size: "2xs", numeric: true }),
		}).children(
			Typography(h, { tone: "foreground" }).children(count),
			Typography(h, { tone: "muted" }).children(rest),
		),
	)
