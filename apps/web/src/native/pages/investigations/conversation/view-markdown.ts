// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type * as Markdown from "@/native/model/kit/markdown-document"
import { type ChartSpec, normalizeUnit, parseChartSpec } from "@maple/domain/chat-chart-spec"
import { classifyCell, columnRole, type CellValue } from "./table-cell-value"
import { httpStatusTone } from "@maple/ui/lib/http"
import { LATENCY_TEXT_TONE, latencyLevel } from "@maple/ui/lib/latency-tone"
import { SEVERITY_COLORS, getSeverityInk } from "@maple/ui/lib/severity"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Option, Array as Arr } from "effect"
import * as ChartModel from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { AreaChart } from "@maple/views/kit/charts/AreaChart"
import { BarChart } from "@maple/views/kit/charts/BarChart"
import { HbarChart } from "@maple/views/kit/charts/HbarChart"
import { type MdViews, viewBlocks } from "../../../kit/markdown-fold"
import type { MdOverrides } from "../../../kit/MessageResponse"
import { type CodeHost, CodeBlock } from "./view-code"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { Panel } from "@maple/views/kit/Panel"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"

// The chat's own markdown elements over Streamdown's: tables on Maple's `Table` with recognised
// cells, and ```chart fences as the query builder's plots.

export type ChartHost<M> = Readonly<{
	charts: Readonly<Record<string, ChartModel.Model>>
	theme: ThemeColors | null
	isRuntimeReady: boolean
	nowMs: number
	timeZone: string
	onChart: (id: string, message: ChartModel.Message) => M
}>

/** A cell's text, or `None` when it holds something the model authored itself (a link, an image). */
const inlineText = (inlines: ReadonlyArray<Markdown.Inline>): Option.Option<string> =>
	Arr.reduce<(typeof inlines)[number], Option.Option<string>>(inlines, Option.some(""), (acc, inline) =>
		Option.flatMap(acc, (text) => {
			switch (inline._tag) {
				case "Text":
				case "InlineCode":
					return Option.some(text + inline.value)
				case "HardBreak":
					return Option.some(text)
				case "Emphasis":
				case "Strong":
				case "Strikethrough":
					return Option.map(inlineText(inline.content), (inner) => text + inner)
				case "Link":
				case "Image":
					return Option.none()
			}
		}),
	)

const REF_CLASS =
	"underline decoration-muted-foreground/40 decoration-dotted underline-offset-2 hover:text-primary active:text-primary hover:decoration-primary/50 active:decoration-primary/50"

const entityRef = <M>(h: Html.H<M>, href: string, text: string, className: string) =>
	h.a
		.class(cn(className, REF_CLASS))
		.attrs({ href: href, target: "_blank", rel: "noreferrer" })
		.children(text)

const cellValue = <M>(h: Html.H<M>, value: Exclude<CellValue, { kind: "plain" }>) => {
	switch (value.kind) {
		case "trace":
			return entityRef(
				h,
				`/traces/${encodeURIComponent(value.traceId)}`,
				value.traceId,
				typographyClass({ tone: "foreground", mono: true }),
			)
		case "service":
			return entityRef(h, `/services/${encodeURIComponent(value.name)}`, value.name, "text-foreground")
		case "duration":
			return h.span
				.class(cn("font-mono", LATENCY_TEXT_TONE[latencyLevel(value.ms, value.scale)]))
				.children(
					value.value,
					value.note === null
						? []
						: [h.span.class("ml-1 text-muted-foreground").children(value.note)],
				)
		case "severity":
			return h.span
				.attr(
					"style",
					styleText({
						color: SEVERITY_COLORS[value.label] === undefined ? "" : getSeverityInk(value.label),
					}),
				)
				.children(value.label)
		case "flag":
			return h.span
				.class(value.severe ? "text-severity-error" : "text-muted-foreground")
				.children(value.text)
		case "status":
			return h.span.class(cn("font-mono", TONE_TEXT[httpStatusTone(value.code)])).children(value.text)
	}
}

/** Maple's `Table` in a panel; body cells under a known header are recognised. */
const tableView =
	<M>(h: Html.H<M>, knownServices: ReadonlySet<string>) =>
	(views: MdViews<M>) =>
	(node: Markdown.Table) => {
		const headers = Arr.map(node.headerRow.cells, (cell) =>
			Option.getOrElse(inlineText(cell.content), () => ""),
		)
		const content = (cell: Markdown.TableCell): ReadonlyArray<View.Content<M> | string> =>
			Arr.filter(
				viewBlocks(
					{ blocks: [{ _tag: "Paragraph", content: cell.content }] },
					{
						...views,
						Paragraph: (_paragraph, inline) => h.span.class("contents").children(inline),
					},
				),
				(child): child is View.Content<M> | string => child !== null,
			)
		return Panel(h, { className: "my-3" }).children(
			Table(h, { className: "text-xs" }).children(
				TableHeader(h, { className: "bg-surface-sunken" }).children(
					TableRow(h).children(
						Arr.map(node.headerRow.cells, (cell) =>
							TableHead(h, content(cell), "h-8 px-3", "xs"),
						),
					),
				),
				TableBody(h).children(
					Arr.map(node.bodyRows, (row) =>
						TableRow(h).children(
							Arr.map(row.cells, (cell, column) => {
								const header = headers[column] ?? ""
								const value = Option.match(inlineText(cell.content), {
									onNone: (): CellValue => ({ kind: "plain" }),
									onSome: (text) =>
										classifyCell(text, {
											role: columnRole(header),
											header,
											knownServices,
										}),
								})
								return TableCell(
									h,
									cn(
										"px-3 py-2 text-xs text-foreground tabular-nums",
										"[&_code]:bg-transparent [&_code]:p-0 [&_code]:text-xs",
									),
								).children(value.kind === "plain" ? content(cell) : [cellValue(h, value)])
							}),
						),
					),
				),
			),
		)
	}

const PLOT_HEIGHT = "h-[160px] w-full"

const chartFrame = <M>(h: Html.H<M>, title: string | null, children: ReadonlyArray<View.Content<M>>) =>
	Panel(h, {
		as: "figure",
		padded: "sm",
		// Mono like every other chart; the prose around it is sans. The min width keeps ranked
		// labels readable when the surrounding message is short.
		text: "mono",
		className: "my-3 block min-w-[min(100%,21rem)] space-y-2 overflow-visible",
	}).children(
		title === null
			? []
			: [
					h.figcaption
						.class(typographyClass({ size: "2xs", tone: "muted", weight: "medium" }))
						.children(title),
				],
		children,
	)

const timeseriesRows = (
	spec: Extract<ChartSpec, { readonly data: ReadonlyArray<{ readonly bucket: string }> }>,
) =>
	Arr.map(spec.data, (point): Readonly<Record<string, string | number>> => ({
		bucket: point.bucket,
		...point.series,
	}))

const plot = <M>(h: Html.H<M>, host: ChartHost<M>, id: string, spec: ChartSpec) => {
	const unit = normalizeUnit(spec.unit)
	if (spec.type === "ranked")
		return HbarChart(h, {
			model: host.charts[id] ?? ChartModel.init(),
			onMessage: (message) => host.onChart(id, message),
			data: Arr.map(spec.data, (point) => ({ name: point.name, value: point.value })),
			unit,
			className: PLOT_HEIGHT,
		})

	if (!host.isRuntimeReady || host.theme === null)
		return ChartSkeleton(h, spec.type === "bar" ? "bar" : spec.type, PLOT_HEIGHT)
	if (spec.type === "bar")
		return BarChart(h, {
			model: host.charts[id] ?? ChartModel.init(),
			onMessage: (message) => host.onChart(id, message),
			chartId: id,
			data: timeseriesRows(spec),
			theme: host.theme,
			unit,
			timeZone: host.timeZone,
			nowMs: host.nowMs,
			className: PLOT_HEIGHT,
			legend: "hidden",
		})

	return AreaChart(h, {
		model: host.charts[id] ?? ChartModel.init(),
		onMessage: (message) => host.onChart(id, message),
		chartId: id,
		data: timeseriesRows(spec),
		theme: host.theme,
		unit,
		timeZone: host.timeZone,
		nowMs: host.nowMs,
		className: PLOT_HEIGHT,
		legend: "hidden",
		curveType: "monotone",
		mark: spec.type === "line" ? "line" : "area",
	})
}

/** A ```chart fence as a plot; a payload that is not a chart stays visible as text. */
const chartView = <M>(h: Html.H<M>, host: ChartHost<M>, code: string) =>
	Option.match(Option.fromNullishOr(parseChartSpec(code)), {
		onNone: () =>
			Panel(h, {
				as: "pre",
				tone: "muted",
				padded: "sm",
				text: "xs-muted",
				className: "my-3 block overflow-auto",
			}).children(h.code(code)),
		onSome: (spec) => chartFrame(h, spec.title ?? null, [plot(h, host, code, spec)]),
	})

export const ChatMarkdownOverrides =
	<M>(
		h: Html.H<M>,
		knownServices: ReadonlySet<string>,
		charts: ChartHost<M>,
		code: CodeHost<M>,
	): MdOverrides<M> =>
	(views) => ({
		Table: (node) => tableView(h, knownServices)(views)(node),
		CodeBlock: (block) => {
			const language = Option.getOrElse(block.maybeLanguage, () => "")
			if (language === "chart") return chartView(h, charts, block.value)
			return CodeBlock(h, code, block.value, language)
		},
	})
