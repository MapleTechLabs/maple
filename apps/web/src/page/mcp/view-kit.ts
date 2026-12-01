import { cn } from "@maple/ui/lib/utils"
import { formatDurationNs } from "@maple/web-data/lib/tool-analytics"
import { Option, Record, Array as Arr } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import * as Chart from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { chartEmpty } from "@maple/views/ui/chart-state"
import { columnClass } from "@maple/views/ui/column"
import { badge } from "@maple/views/ui/display"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { icon } from "@maple/views/ui/icon"
import { meter } from "@maple/views/ui/meter"
import { panelHeader } from "@maple/views/ui/panel"
import { relativeTime } from "../kit/relative-time"
import { seriesLegend } from "../kit/series-legend"
import { TOOL_CHIP } from "../kit/error-chip"
import { type ToolPlotInputs, toolPlotView } from "../kit/tools/series-chart"
import { volumeSparkCell } from "../kit/tools/spark"
import type { McpClientKind } from "./data"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { hstack } from "@maple/views/ui/stack"
import { inlineCode } from "@maple/views/ui/inline-code"

import {
	clientMarkOf,
	SEMCONV_MCP_URL,
	type McpFilters,
	type McpWindow,
	MCP_CHART_TOKENS,
	scopeText,
	seriesRows,
	clientPlot,
	toolColor,
} from "../../native/pages/mcp/view-data"

export { clientMarkOf, SEMCONV_MCP_URL, MCP_CHART_TOKENS, scopeText, seriesRows, clientPlot, toolColor }
export type { McpFilters, McpWindow }

type PlotSeries = ToolPlotInputs["series"]
type PlotRows = ToolPlotInputs["rows"]

// Pieces every MCP view shares: the chart cell over `toolPlotView`, section headings, client glyphs.

export type McpChartEnv<M> = Readonly<{
	charts: Readonly<Record<string, Chart.Model>>
	theme: ThemeColors
	timeZone: string
	toChart: (chartId: string, message: Chart.Message) => M
	spark: McpSparkEnv<M>
}>

/** A Volume spark's colour, resolved for the canvas, and where its (ignored) messages go. */
export type McpSparkEnv<M> = Readonly<{ color: string; toMessage: (message: Chart.Message) => M }>

/** The Volume cell: the Agent Tools table's line spark, framed even when the row is all zeros. */
export const volumeSpark = <M>(
	h: HtmlBuilder<M>,
	spark: McpSparkEnv<M>,
	chartId: string,
	values: ReadonlyArray<number>,
): Html => volumeSparkCell(h, { chartId, values, color: spark.color, toMessage: spark.toMessage })

/** A chart cell: the title and legend, then the plot (or the empty note). */
export const mcpPlot = <M>(
	h: HtmlBuilder<M>,
	env: McpChartEnv<M>,
	options: Readonly<{
		chartId: string
		title: string
		action?: Html
		rows: PlotRows
		series: PlotSeries
		format: ToolPlotInputs["format"]
		height: number
		className?: string
	}>,
): Html =>
	h.section(
		[h.Class(cn("flex min-w-0 flex-col gap-3.5 border-b border-border px-6 py-5", options.className))],
		[
			panelHeader(h, {
				title: options.title,
				action:
					options.action ??
					(options.series.length > 1
						? seriesLegend(h, {
								items: Arr.map(options.series, (entry) => ({
									key: entry.key,
									label: entry.label,
									color: `var(${entry.token})`,
								})),
							})
						: undefined),
				divided: false,
				className: "px-0 pt-0",
			}),
			options.rows.length === 0
				? chartEmpty(h, { height: options.height }, ["No calls in this window"])
				: h.submodel({
						slotId: options.chartId,
						model: Option.getOrElse(Record.get(env.charts, options.chartId), () => Chart.init()),
						view: toolPlotView,
						toParentMessage: (message) => env.toChart(options.chartId, message),
						viewInputs: {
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
						},
					}),
		],
	)

/** A table section's heading row: the title, its count, and an optional right side. */
export const sectionTitle = <M>(
	h: HtmlBuilder<M>,
	title: string,
	count: string | undefined,
	right?: Html,
): Html =>
	hstack(h, { gap: "3", align: "center", justify: "between", className: "pb-3" }, [
		hstack(h, { gap: "2.5", align: "baseline", className: "font-mono" }, [
			typography(h, { size: "xs", tone: "foreground", weight: "medium" }, [title]),
			...(count === undefined
				? []
				: [
						typography(
							h,
							{ size: "2xs", tone: "subtle", numeric: true, className: "leading-3.5" },
							[count],
						),
					]),
		]),
		...(right === undefined ? [] : [right]),
	])

export const numberCell = <M>(h: HtmlBuilder<M>, value: string, className: string): Html =>
	h.span([h.Class(cn("shrink-0 text-right text-xs tabular-nums", className))], [value])

/** A right-aligned machine-text cell (request id, trace id, clock time), in mono. */
export const idCell = <M>(h: HtmlBuilder<M>, value: string, className: string): Html =>
	h.span([h.Class(cn("shrink-0 text-right font-mono text-xs", className))], [value])

/** The Agent Tools table's "Last call" cell: relative, a date once it is old, absolute on hover. */
export const lastSeenCell = <M>(h: HtmlBuilder<M>, value: number, nowMs: number, timeZone: string): Html =>
	relativeTime(h, {
		value,
		variant: "orDate",
		nowMs,
		timeZone,
		className:
			"hidden w-24 shrink-0 text-right text-2xs tabular-nums text-foreground-subtle @min-[800px]/panel:block",
	})

export const attr = <M>(h: HtmlBuilder<M>, name: string): Html =>
	inlineCode(h, { variant: "chip", size: "2xs" }, [name])

/** The muted mono note on the right of a heading. */
export const headingNote = <M>(h: HtmlBuilder<M>, text: string): Html =>
	typography(h, { size: "2xs", tone: "subtle", mono: true }, [text])

/** A client's glyph in its brand colour: Maple's mark for Maple's own callers, a globe otherwise. */
export const clientIcon = <M>(h: HtmlBuilder<M>, name: string, size = 14): Html => {
	const mark = clientMarkOf(name)
	// Decorative beside the name: drop the Maple mark's own `role="img"` label.
	return icon(h, mark.icon, {
		size,
		className: cn("shrink-0", mark.className),
		removedAttributes: ["role", "aria-label", "aria-hidden"],
		attributes: [h.AriaHidden(true)],
	})
}

/** The client's kind as a quiet uppercase tag; unknown clients carry none. */
export const kindTag = <M>(h: HtmlBuilder<M>, kind: McpClientKind): ReadonlyArray<Html> =>
	kind === "unknown" ? [] : [eyebrow(h, { variant: "mono", as: "span" }, [kind])]

/** `error.type` as a pill, in the tone Agent Sessions gives tool failures. */
export const errorTypeChip = <M>(h: HtmlBuilder<M>, errorType: string): Html =>
	badge(h, { pill: true, size: "xs", mono: true, className: TOOL_CHIP }, [errorType])

/** A call's duration as a bar against the table's slowest, red when the call failed. */
export const durationMeterCell = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ durationNs: number; max: number; isFailed: boolean }>,
): Html =>
	hstack(h, { gap: "2.5", align: "center", justify: "end", as: "span", className: "w-52 shrink-0" }, [
		meter(h, {
			value: options.durationNs,
			max: options.max,
			minVisible: 3,
			fillClassName: options.isFailed ? "bg-severity-error" : "bg-primary",
			track: "muted",
			corners: "bar",
			className: "hidden w-28 shrink-0 @min-[560px]/panel:block",
		}),
		h.span([h.Class("w-14 text-right text-xs tabular-nums")], [formatDurationNs(options.durationNs)]),
	])

/** The result lane's width, shared by its header and cells. */
export const RESULT_LANE = columnClass({ width: "28", shrink: false, inset: "4" })

/** A call's result: `ok`, or its `error.type` chip. */
export const resultCell = <M>(h: HtmlBuilder<M>, errorType: string | null): Html =>
	h.span(
		[h.Class(RESULT_LANE)],
		[
			errorType === null
				? typography(h, { size: "xs", tone: "subtle", mono: true }, ["ok"])
				: errorTypeChip(h, errorType),
		],
	)

/** The scope row: what the page is narrowed to, and the window's totals. */
export const mcpScopeRow = <M>(h: HtmlBuilder<M>, scope: string, count: string, rest: string): Html =>
	hstack(
		h,
		{
			align: "center",
			justify: "between",
			wrap: true,
			className: "gap-x-4 gap-y-2 border-b border-border bg-card px-6 py-2.5 font-mono",
		},
		[
			hstack(h, { gap: "2", wrap: true }, [
				eyebrow(h, { variant: "mono" }, ["Scope"]),
				typography(h, { size: "2xs", tone: "subtle" }, [scope]),
			]),
			hstack(
				h,
				{
					gap: "1.5",
					align: "center",
					as: "span",
					className: typographyClass({ size: "2xs", numeric: true }),
				},
				[typography(h, { tone: "foreground" }, [count]), typography(h, { tone: "muted" }, [rest])],
			),
		],
	)
