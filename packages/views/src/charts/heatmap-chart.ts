import { DEFAULT_HEATMAP_COLOR_SCALE, type HeatmapColorScale } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Option, Array as Arr, Record as Rec } from "effect"
import { Submodel } from "foldkit"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import type { Message, Model } from "./chart"
import { MeasureChartContainer } from "./foldkit/chart-mounts"
import { ChartSpec, ChartTooltip } from "./chart-spec"
import { FOOTNOTE_BLOCK_H, solveHeatmapLayout } from "./heatmap-layout"
import { heatmapLegend } from "./heatmap-legend"
import {
	buildHeatmapModel,
	deriveHeatmapPoints,
	formatScalar,
	ISO_RE,
	shortenYLabel,
	timeColumnLabeler,
	timeTickColumns,
	timeTooltipLabel,
	truncateYLabel,
} from "./heatmap-model"
import { plotFrame } from "./foldkit/plot-frame"
import { sequentialColorScale } from "./sequential-colors"
import { resolveColor, type ThemeColors } from "./theme-colors"
import { typography } from "../ui/typography"
import { swatch } from "../ui/swatch"
import { chartFrameClass } from "../ui/chart-frame"
import { hstack, vstack } from "../ui/stack"

// The query-builder heatmap. The definition is ./definitions/heatmap.ts.

export interface HeatmapChartInputs {
	/** Row labels by row key, when keys are identities rather than text to show. */
	readonly yLabels?: Readonly<Record<string, string>> | undefined
	/** Every column in order, so empty ones (quiet minutes) keep their place. */
	readonly xDomain?: ReadonlyArray<string> | undefined
	readonly chartId: string
	readonly data: ReadonlyArray<Record<string, unknown>>
	readonly theme: ThemeColors
	readonly className?: string | undefined
	readonly tooltip?: "visible" | "hidden" | undefined
	readonly unit?: string | undefined
	readonly colorScale?: string | undefined
	readonly scaleType?: "linear" | "log" | undefined
	readonly timeZone?: string | undefined
}

type H = HtmlBuilder<Message>

const SCALES = ["amber", "blues", "reds", "viridis", "magma", "cividis"] as const
const FALLBACKS = {
	amber: [
		"oklch(0.32 0.035 70)",
		"oklch(0.45 0.075 65)",
		"oklch(0.58 0.115 60)",
		"oklch(0.71 0.15 57)",
		"oklch(0.85 0.13 78)",
	],
	blues: [
		"oklch(0.32 0.04 255)",
		"oklch(0.45 0.08 252)",
		"oklch(0.58 0.12 250)",
		"oklch(0.71 0.15 248)",
		"oklch(0.85 0.11 238)",
	],
	reds: [
		"oklch(0.32 0.045 28)",
		"oklch(0.45 0.09 28)",
		"oklch(0.58 0.14 28)",
		"oklch(0.71 0.185 30)",
		"oklch(0.85 0.135 45)",
	],
	viridis: [
		"oklch(0.32 0.055 285)",
		"oklch(0.45 0.095 265)",
		"oklch(0.58 0.09 200)",
		"oklch(0.71 0.135 150)",
		"oklch(0.85 0.17 112)",
	],
	magma: [
		"oklch(0.32 0.06 300)",
		"oklch(0.45 0.12 312)",
		"oklch(0.58 0.175 350)",
		"oklch(0.71 0.16 35)",
		"oklch(0.85 0.115 80)",
	],
	cividis: [
		"oklch(0.32 0.045 262)",
		"oklch(0.45 0.055 250)",
		"oklch(0.58 0.03 130)",
		"oklch(0.71 0.075 95)",
		"oklch(0.85 0.13 95)",
	],
} satisfies Readonly<Record<(typeof SCALES)[number], readonly [string, string, string, string, string]>>
const GROUT_FALLBACK = "oklch(0.175 0.008 62)"

/** Every custom property the heatmap reads; a page resolves them with `ResolveThemeColors`. */
export const HEATMAP_TOKENS: ReadonlyArray<string> = [
	...Arr.flatMap(SCALES, (scale) => Arr.map([0, 1, 2, 3, 4], (index) => `--heatmap-${scale}-${index}`)),
	"--heatmap-grout",
	"--foreground",
]

const isKnownScale = (value: string): value is HeatmapColorScale =>
	Arr.some(SCALES, (scale) => scale === value)

const rampStops = (theme: ThemeColors, scale: (typeof SCALES)[number]): ReadonlyArray<string> =>
	Arr.map(FALLBACKS[scale], (fallback, index) =>
		resolveColor(theme, `--heatmap-${scale}-${index}`, fallback),
	)

const grout = (theme: ThemeColors) => resolveColor(theme, "--heatmap-grout", GROUT_FALLBACK)

/** One cell of the 32-cell empty grid: three tinted with an amber stop, the rest faint. */
export const heatmapEmptyCell = (amber: ReadonlyArray<string>, index: number): string =>
	index === 11
		? (amber[1] ?? "")
		: index === 12
			? (amber[3] ?? "")
			: index === 20
				? (amber[2] ?? "")
				: "color-mix(in oklch, var(--foreground) 8%, transparent)"

/** The quiet placeholder: a tiny suggestive grid with three tinted cells. */
const emptyState = (h: H, inputs: HeatmapChartInputs): Html => {
	const { amber, grout: groutColor } = heatmapEmptyColors(inputs.theme)
	return h.div(
		[h.Class(cn("relative h-full w-full", inputs.className))],
		[
			h.div(
				[h.Class("absolute inset-0 grid place-items-center")],
				[
					vstack(h, { gap: "2.5", align: "center" }, [
						h.div(
							[
								h.Class("grid grid-cols-8 gap-0.5 rounded-sm p-0.5"),
								h.Style({ background: groutColor }),
							],
							Array.from({ length: 32 }, (_, i) =>
								h.div([
									h.Class("size-1.5 rounded-2xs"),
									h.Style({ background: heatmapEmptyCell(amber, i) }),
								]),
							),
						),
						typography(h, { size: "2xs", tone: "muted", as: "div" }, ["No data"]),
					]),
				],
			),
		],
	)
}

const tooltipBody = (
	h: H,
	tooltip: ChartTooltip,
	colorAt: (value: number) => string,
	labelX: (x: string) => string,
	label: (y: string) => string,
	unit: string | undefined,
	portal: Attribute<Message>,
): Option.Option<Html> =>
	tooltip._tag !== "HeatmapSlot"
		? Option.none()
		: Option.some(
				h.div(
					[h.Class("contents"), portal],
					[
						typography(h, { tone: "muted", as: "div" }, [
							h.span([], [labelX(tooltip.x)]),
							h.span([h.Class("px-1 text-foreground-faint")], ["·"]),
							h.span([], [label(tooltip.y)]),
						]),
						hstack(
							h,
							{ gap: "1.5", align: "center", className: "mt-1" },
							tooltip.value === null
								? [typography(h, { tone: "muted", className: "italic" }, ["no data"])]
								: [
										swatch(h, { color: colorAt(tooltip.value) }),
										typography(
											h,
											{ tone: "foreground", weight: "medium", numeric: true },
											[formatScalar(tooltip.value, unit)],
										),
									],
						),
					],
				),
			)

/** Labels for the ticked columns; the rest stay blank so the axis reads at an even step. */
const xLabelsOf = (
	columns: ReadonlyArray<string>,
	ticked: ReadonlySet<string>,
	labelX: (x: string) => string,
): Readonly<Record<string, string>> =>
	Rec.fromEntries(Arr.map(columns, (x) => [x, ticked.has(x) ? labelX(x) : ""]))

const footnoteOf = (hiddenX: number, hiddenY: number): string | null =>
	hiddenX > 0 || hiddenY > 0
		? `${Arr.join(
				Arr.filter(
					[
						hiddenX > 0 ? countLabel(hiddenX, "empty column") : null,
						hiddenY > 0 ? countLabel(hiddenY, "empty row") : null,
					],
					(part) => part !== null,
				),
				" · ",
			)} hidden`
		: null

/** Everything the heatmap draws from, or `None` when there is no grid to draw. */
export const heatmapViewModel = (chart: Model, inputs: HeatmapChartInputs) => {
	const model = buildHeatmapModel(deriveHeatmapPoints(inputs.data), inputs.xDomain)
	if (model.xDomain.length === 0 || model.yDomain.length === 0) return Option.none()
	const requested = inputs.colorScale ?? DEFAULT_HEATMAP_COLOR_SCALE
	const palette = isKnownScale(requested) ? requested : "amber"
	const scaleType = inputs.scaleType ?? "linear"
	const stops = rampStops(inputs.theme, palette)
	const colorAt = sequentialColorScale({ stops, domain: model.domain, scaleType })
	const allYIso = Arr.every(model.yDomain, (value) => ISO_RE.test(value))
	const label = (y: string) => inputs.yLabels?.[y] ?? shortenYLabel(y, allYIso, inputs.timeZone)
	const allXIso = Arr.every(model.xDomain, (value) => ISO_RE.test(value))
	const timeLabel = timeColumnLabeler(model.xDomain, inputs.timeZone)
	const labelX = (x: string) => (allXIso ? timeLabel(x) : x)
	// The axis stays compact; the tooltip always says which day (and second) a cell is.
	const tooltipX = (x: string) => (allXIso ? timeTooltipLabel(x, inputs.timeZone) : x)
	const footnote = footnoteOf(model.hiddenX, model.hiddenY)
	const layout = solveHeatmapLayout({
		containerW: chart.containerWidth,
		containerH: chart.containerHeight,
		columns: model.xDomain.length,
		rows: model.yDomain.length,
		longestYLabelChars: Arr.reduce(model.yDomain, 0, (longest, value) =>
			Math.max(longest, label(value).length),
		),
		hasFootnote: footnote !== null,
	})
	const hoveredKey = Option.getOrNull(chart.activeKey)
	const hovered =
		hoveredKey === null
			? null
			: Option.match(
					Arr.findFirst(
						[...model.cells, ...model.holes],
						(slot) => `${slot.x}\u0000${slot.y}` === hoveredKey,
					),
					{ onNone: () => null, onSome: (slot) => slot.value ?? null },
				)
	const spec = ChartSpec.Heatmap({
		cells: model.cells,
		holes: model.holes,
		xDomain: model.xDomain,
		yDomain: model.yDomain,
		yLabels: Rec.fromEntries(
			Arr.map(model.yDomain, (y) => [y, truncateYLabel(label(y), layout.yLabelChars)]),
		),
		// Even ticks need every column in place; a grid with gaps dropped keeps the axis's thinning.
		...(allXIso && inputs.xDomain !== undefined
			? {
					xLabels: xLabelsOf(
						model.xDomain,
						timeTickColumns(
							model.xDomain,
							chart.containerWidth - layout.gutter - layout.rightInset,
							labelX,
							inputs.timeZone,
						),
						labelX,
					),
					xLabelsSpaced: true,
				}
			: allXIso
				? { xLabels: Rec.fromEntries(Arr.map(model.xDomain, (x) => [x, labelX(x)])) }
				: undefined),
		margin: layout.margin,
		paddingInnerX: layout.paddingInnerX,
		paddingInnerY: layout.paddingInnerY,
		radius: layout.radius,
		stops,
		domain: model.domain,
		scaleType,
		grout: grout(inputs.theme),
		foreground: resolveColor(inputs.theme, "--foreground"),
		showTooltip: inputs.tooltip !== "hidden",
	})
	return Option.some({
		spec,
		footnote,
		layout,
		legend: {
			domain: model.domain,
			span: model.span,
			scaleType,
			colorAt,
			unit: inputs.unit,
			hovered,
			insetLeft: layout.gutter,
			insetRight: layout.rightInset,
		},
		colorAt,
		tooltipX,
		label,
	})
}

/** The empty grid's colours: the ramp's amber stops and the grout. */
export const heatmapEmptyColors = (theme: ThemeColors) => ({
	amber: rampStops(theme, "amber"),
	grout: grout(theme),
})

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, HeatmapChartInputs>(
	(chart, inputs, h) =>
		Option.match(heatmapViewModel(chart, inputs), {
			onNone: () => emptyState(h, inputs),
			onSome: ({ spec, footnote, layout, legend, colorAt, tooltipX, label }) =>
				h.div(
					[
						h.Class(chartFrameClass("plot", inputs.className)),
						h.Style({ animation: "tile-in 0.35s ease both" }),
						h.OnMount(MeasureChartContainer()),
					],
					[
						plotFrame(h, {
							chartId: inputs.chartId,
							className: "h-full w-full",
							ariaLabel: "Heatmap",
							spec,
							legend: heatmapLegend(h, legend),
							...(footnote === null
								? undefined
								: {
										footer: h.p(
											[
												h.Class(
													"pt-1 text-right text-3xs leading-3 tabular-nums text-foreground-subtle",
												),
												h.Style({
													height: `${FOOTNOTE_BLOCK_H}px`,
													"padding-left": `${layout.gutter}px`,
													"padding-right": `${layout.rightInset}px`,
												}),
											],
											[footnote],
										),
									}),
							tooltipBody: (portal) =>
								Option.flatMap(chart.tooltip, (tooltip) =>
									tooltipBody(h, tooltip, colorAt, tooltipX, label, inputs.unit, portal),
								),
						}),
					],
				),
		}),
)
