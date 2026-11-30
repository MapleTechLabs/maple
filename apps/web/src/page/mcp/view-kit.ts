import { KNOWN_MCP_CLIENTS } from "@maple/domain/mcp-clients"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { cn } from "@maple/ui/lib/utils"
import { errorRate, formatDurationNs } from "@maple/web-data/lib/tool-analytics"
import { Option, Record, Array as Arr, String as Str, Order } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import * as Chart from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { chartEmpty } from "@maple/views/ui/chart-state"
import { columnClass } from "@maple/views/ui/column"
import { badge } from "@maple/views/ui/display"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { icon, type IconName } from "@maple/views/ui/icon"
import { meter } from "@maple/views/ui/meter"
import { panelHeader } from "@maple/views/ui/panel"
import { relativeTime } from "../kit/relative-time"
import { seriesLegend } from "../kit/series-legend"
import { TOOL_CHIP } from "../kit/error-chip"
import type { ToolSeriesPoint } from "../kit/tools/model"
import { type ToolPlotInputs, toolPlotView } from "../kit/tools/series-chart"
import { volumeSparkCell } from "../kit/tools/spark"
import type { McpClientKind } from "./data"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { hstack } from "@maple/views/ui/stack"
import { inlineCode } from "@maple/views/ui/inline-code"

// Pieces every MCP view shares: the chart cell over `toolPlotView`, section headings, client glyphs.

/** The tokens the MCP charts read off the theme. */
export const MCP_CHART_TOKENS = [
	"--primary",
	"--color-severity-error",
	"--muted-foreground",
	"--chart-1",
	"--chart-2",
	"--chart-3",
	"--chart-4",
	"--chart-5",
	"--chart-throughput",
	"--border",
	"--background",
]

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

type PlotSeries = ToolPlotInputs["series"]
type PlotRows = ToolPlotInputs["rows"]

/** The window the page reads: where it starts, its name and its bucket width. */
export type McpWindow = Readonly<{ startMs: number; label: string; bucketLabel: string }>

/** What the toolbar narrows the page to; the scope row names it. */
export type McpFilters = Readonly<{
	search: string
	client: string | undefined
	kind: string | undefined
	isFailingOnly: boolean
}>

/** The scope row's text: the subject (tools or one tool), then the clients, then the failing filter. */
export const scopeText = (subject: string, filters: McpFilters): string => {
	const needle = Str.trim(filters.search)
	const clients = filters.client ?? (filters.kind === undefined ? "all clients" : `${filters.kind} clients`)
	return Arr.join(
		[
			needle === "" ? subject : `${subject} matching "${needle}"`,
			clients,
			...(filters.isFailingOnly ? ["failing only"] : []),
		],
		" · ",
	)
}

/** One row per bucket: the calls, failures, failure rate and percentiles of a merged series. */
export const seriesRows = (points: ReadonlyArray<ToolSeriesPoint>): PlotRows =>
	Arr.map(
		Arr.sort(
			points,
			Order.mapInput(Order.Number, (point: ToolSeriesPoint) => point.bucket),
		),
		(point) => ({
			bucket: formatWarehouseDateTime(point.bucket),
			calls: point.calls,
			failed: point.errors,
			errorRate: errorRate(point),
			p50: point.p50,
			p90: point.p90,
			p95: point.p95,
		}),
	)

const CLIENT_TOKENS = ["--chart-2", "--chart-3", "--chart-4", "--chart-1", "--chart-5"]
const OTHER_KEY = "__other__"

/** A stable slot per name, so one client keeps its colour on every page; a taken slot probes on. */
const clientTokens = (names: ReadonlyArray<string>): ReadonlyMap<string, string> => {
	const taken = new Set<number>()
	return new Map(
		Arr.map(names, (name) => {
			const hash = Arr.reduce(
				Array.from({ length: name.length }, (_, index) =>
					Option.getOrElse(Str.charCodeAt(index)(name), () => 0),
				),
				7,
				(sum, code) => (sum * 31 + code) % 9973,
			)
			const slot = Option.getOrElse(
				Arr.findFirst(
					Array.from(
						{ length: CLIENT_TOKENS.length },
						(_, step) => (hash + step) % CLIENT_TOKENS.length,
					),
					(index) => !taken.has(index),
				),
				() => 0,
			)
			taken.add(slot)
			return [name, CLIENT_TOKENS[slot] ?? "--chart-5"]
		}),
	)
}

/** Calls by client: the top clients by summed calls, the rest folded into "Other". */
export const clientPlot = (
	points: ReadonlyArray<ToolSeriesPoint>,
): Readonly<{ rows: PlotRows; series: PlotSeries }> => {
	const totals = Arr.reduce(points, new Map<string, number>(), (sum, point) =>
		sum.set(point.seriesKey, (sum.get(point.seriesKey) ?? 0) + point.calls),
	)
	const ranked = Arr.map(
		Arr.sort(
			Arr.filter([...totals], ([, calls]) => calls > 0),
			Order.flip(Order.mapInput(Order.Number, (entry: readonly [string, number]) => entry[1])),
		),
		([name]) => name,
	)
	const named = ranked.slice(0, CLIENT_TOKENS.length)
	const rest = new Set(ranked.slice(CLIENT_TOKENS.length))
	const tokens = clientTokens(named)
	const buckets = Arr.sort([...new Set(Arr.map(points, (point) => point.bucket))], Order.Number)
	const callsAt = (bucket: number, keep: (key: string) => boolean) =>
		Arr.reduce(
			Arr.filter(points, (point) => point.bucket === bucket && keep(point.seriesKey)),
			0,
			(sum, point) => sum + point.calls,
		)
	const column = (key: string, keep: (seriesKey: string) => boolean) => ({ key, keep })
	const columns = [
		...Arr.map(named, (name) => column(name, (key) => key === name)),
		...(rest.size === 0 ? [] : [column(OTHER_KEY, (key) => rest.has(key))]),
	]
	return {
		rows: Arr.map(buckets, (bucket) => ({
			bucket: formatWarehouseDateTime(bucket),
			...Record.fromEntries(Arr.map(columns, (entry) => [entry.key, callsAt(bucket, entry.keep)])),
		})),
		series: [
			...Arr.map(named, (name) => ({ key: name, label: name, token: tokens.get(name) ?? "--chart-5" })),
			...(rest.size === 0 ? [] : [{ key: OTHER_KEY, label: "Other", token: "--muted-foreground" }]),
		],
	}
}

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

/** A tool's swatch colour, by its rank, so the same tool reads the same on every MCP view. */
const TOOL_COLORS = ["var(--chart-2)", "var(--chart-1)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)"]
export const toolColor = (index: number): string =>
	TOOL_COLORS[index % TOOL_COLORS.length] ?? "var(--chart-2)"

export const attr = <M>(h: HtmlBuilder<M>, name: string): Html =>
	inlineCode(h, { variant: "chip", size: "2xs" }, [name])

/** The muted mono note on the right of a heading. */
export const headingNote = <M>(h: HtmlBuilder<M>, text: string): Html =>
	typography(h, { size: "2xs", tone: "subtle", mono: true }, [text])

type ClientMark = Readonly<{ icon: IconName; className: string }>

/** Ordered, first match wins: the client name's first lower-case word, its mark and brand tint. */
const CLIENT_MARKS: ReadonlyArray<readonly [string, ClientMark]> = [
	["claude", { icon: "ClaudeIcon", className: "text-brand-claude" }],
	["codex", { icon: "OpenAiIcon", className: "text-foreground" }],
	["cursor", { icon: "CursorIcon", className: "text-foreground" }],
	["vs code", { icon: "VsCodeIcon", className: "text-brand-vscode" }],
	["bun", { icon: "BunIcon", className: "text-foreground" }],
	// The Node mark carries its own green.
	["node", { icon: "NodejsIcon", className: "" }],
	["python", { icon: "PythonIcon", className: "text-brand-python" }],
	["go", { icon: "FrameworkGoIcon", className: "text-brand-go" }],
	["curl", { icon: "SquareTerminalIcon", className: "text-foreground" }],
]

const INTERNAL_CLIENTS = new Set(
	Arr.map(
		Arr.filter(KNOWN_MCP_CLIENTS, (client) => client.kind === "internal"),
		(client) => client.name,
	),
)

/** The mark and tint a client name gets. */
export const clientMarkOf = (name: string): ClientMark => {
	if (INTERNAL_CLIENTS.has(name)) return { icon: "MapleMark", className: "text-primary" }
	// `Python (httpx)`, `Python-urllib` and `codex-mcp-client` all start with their family's word.
	const word = Arr.headNonEmpty(Str.split(Str.toLowerCase(name), /[\s(/-]/))
	const known = Arr.findFirst(
		CLIENT_MARKS,
		([family]) => family === word || family === Str.toLowerCase(name),
	)
	return Option.isSome(known) ? known.value[1] : { icon: "GlobeIcon", className: "text-muted-foreground" }
}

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

export const SEMCONV_MCP_URL = "https://semconv.com/domains/mcp"
