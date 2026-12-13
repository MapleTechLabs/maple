// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Component, Mount, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { currencyUnit, formatPercent } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { BAR_CHART_TOKENS, BarChart } from "@maple/views/kit/charts/BarChart"
import * as Chart from "@maple/views/kit/charts/Chart"
import { ResolveThemeColors, ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { styleText } from "@maple/views/kit/style-text"
import { ariaSort } from "@maple/views/kit/Table"
import { tableRowLinkStyles } from "@maple/views/kit/table.styles"
import { Number as Num, Array as Arr, Effect, Option, Schema } from "effect"
import { makeIsland } from "../../effect-island/island"
import {
	type BreakdownRow,
	type CostView,
	costView,
	CURRENCY,
	DAYS,
	DIMENSION_TEXT,
	DIMENSIONS,
	drillTarget,
	ESTIMATED_DAYS,
	formatMoney,
	formatMoneyChange,
	keyLabel,
	keyMark,
	NOW_MS,
} from "./live-cost-data"
import { Delta } from "@maple/views/kit/Delta"
import { ActiveFilterChips } from "@maple/views/kit/filters/ActiveFilterChips"
import { Icon } from "@maple/views/kit/Icon"
import { Panel, PanelChartBody, PanelHeader, PanelTitle } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { Swatch } from "@maple/views/kit/Swatch"
import {
	NumericTableCell,
	SortButton,
	Table,
	TableBody,
	TableHead,
	TableHeader,
	TableRow,
	TruncatedTableCell,
} from "@maple/views/kit/Table"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"

// The dashboard's Cost page over invented spend, drawn by the `@maple/views` kit and the bar
// chart's own definition (the `bar` host). A row's click narrows the page and regroups it.

const CHART_ID = "landing-cost-daily"
const CHART_HEIGHT = 280

const Dimension = Schema.Literals(DIMENSIONS)
const Filter = Schema.Struct({ dimension: Dimension, value: Schema.String })
const SortBy = Schema.Literals(["cost", "change"])

const LiveCostExplorerProps = Schema.Struct({})

const LiveCostExplorerModel = Schema.Struct({
	groupBy: Dimension,
	filters: Schema.Array(Filter),
	sort: SortBy,
	chart: Chart.Model,
	/** Read off the page once the island runs; the server renders the static preview. */
	themeColors: Schema.Option(ThemeColors),
	/** The chart has drawn; until then the static preview holds the box. */
	isChartDrawn: Schema.Boolean,
})
type LiveCostExplorerModel = typeof LiveCostExplorerModel.Type

const LiveCostExplorerMessage = UiSchema.TaggedEnum({
	ResolvedThemeColors: { colors: ThemeColors },
	GotChartMessage: { message: Chart.Message },
	PickedGroupBy: { groupBy: Dimension },
	ClickedRow: { filter: Filter },
	ClickedRemoveFilter: { filter: Filter },
	ClickedClearFilters: {},
	ClickedSort: { sort: SortBy },
})
type LiveCostExplorerMessage = typeof LiveCostExplorerMessage.Type

const BREAKDOWN_ID = "landing-cost-breakdown"

const GROUP_BY_ID = "landing-cost-group-by"

/** A row's click replaces the row that held focus: it moves on to a control that is still there. */
const GROUPING = `#${GROUP_BY_ID} [aria-pressed="true"]`

/** The next animation frame: the browser host draws an update's render on it. */
const nextFrame = Effect.callback<void>((resume) => {
	const frame = requestAnimationFrame(() => resume(Effect.void))
	return Effect.sync(() => cancelAnimationFrame(frame))
})

/** Focuses the first element `selector` matches, once the render that drew it has landed. */
const FocusAfterDrill = Command.make(
	"FocusAfterDrill",
	{ args: { selector: Schema.String } },
	({ selector }) =>
		nextFrame.pipe(
			Effect.andThen(
				Effect.sync(() => {
					const target = document.querySelector(selector)
					if (target instanceof HTMLElement) target.focus()
				}),
			),
			Effect.as(Component.noop),
		),
)

type H = Html.H<LiveCostExplorerMessage>

const hasFilter = (model: LiveCostExplorerModel, filter: typeof Filter.Type): boolean =>
	Arr.some(model.filters, (entry) => entry.dimension === filter.dimension && entry.value === filter.value)

const tile = (h: H, children: ReadonlyArray<View.Content<LiveCostExplorerMessage>>) =>
	h.div.class("min-w-0 px-5 py-4").children(children)

/** The row of figures: cost in the window, the change against the period before, the daily average. */
const figures = (h: H, data: CostView) =>
	h.div
		.class(
			"grid grid-cols-1 divide-y divide-border rounded-md border bg-card sm:grid-cols-3 sm:divide-x sm:divide-y-0",
		)
		.children(
			tile(h, [
				StatFigure(h, {
					label: "Cost",
					value: formatMoney(data.cost),
					caption: `Over ${DAYS} days`,
					size: "md",
				}),
			]),
			tile(h, [
				StatFigure(h, {
					label: "Change",
					value: formatMoneyChange(Num.subtract(data.cost, data.previousCost)),
					caption: HStack(h, { gap: "1.5", as: "span", inline: true }).children(
						Delta(h, { current: data.cost, previous: data.previousCost, invert: true }),
						`against the ${DAYS} days before`,
					),
					size: "md",
				}),
			]),
			tile(h, [
				StatFigure(h, {
					label: "Average per day",
					value: formatMoney(Num.divideUnsafe(data.cost, DAYS)),
					caption: "Per UTC day",
					size: "md",
				}),
			]),
		)

/** Group by on the left, the filters in effect beside it. */
const toolbar = (h: H, model: LiveCostExplorerModel) => {
	const chips = ActiveFilterChips(h, {
		chips: Arr.map(model.filters, (filter) => ({
			id: `${filter.dimension}:${filter.value}`,
			label: DIMENSION_TEXT[filter.dimension].label,
			values: [keyLabel(filter.dimension, filter.value)],
			mark: keyMark(filter.dimension, filter.value),
			onRemove: LiveCostExplorerMessage.ClickedRemoveFilter({ filter }),
		})),
		onClearAll: LiveCostExplorerMessage.ClickedClearFilters(),
		className: "mb-0 min-w-0 max-w-full",
	})
	return HStack(h, { gap: "4", wrap: true, className: "gap-y-2" }).children(
		HStack(h, { gap: "2", className: "min-w-0 max-w-full" })
			.id(GROUP_BY_ID)
			.children(
				Typography(h, { size: "xs", tone: "muted", className: "shrink-0 max-sm:sr-only" }).children(
					"Group by",
				),
				SegmentedSelect(h, {
					ariaLabel: "Group by",
					size: "sm",
					className: "min-w-0 overflow-x-auto max-sm:[&_[data-slot=toggle]]:px-2",
					value: model.groupBy,
					options: Arr.map(DIMENSIONS, (dimension) => ({
						value: dimension,
						label: DIMENSION_TEXT[dimension].label,
					})),
					onChange: (groupBy) => LiveCostExplorerMessage.PickedGroupBy({ groupBy }),
				}),
			),
		chips === null ? [] : [chips],
	)
}

/**
 * The window's days as plain stacked columns, inset like the chart's plot area: what the server
 * renders and what shows until the chart has drawn over it.
 */
const preview = (h: H, data: CostView) => {
	const totals = Arr.map(data.chartRows, (row) =>
		Arr.reduce(data.seriesColors, 0, (sum, [name]) => {
			const point = row[name]
			return Num.sum(sum, typeof point === "number" ? point : 0)
		}),
	)
	const max = Num.ReducerMax.combineAll([1, ...totals])
	return h.div
		.class("absolute inset-0 flex items-end gap-1 pt-2 pb-14 pl-12 pr-1")
		.attr("aria-hidden", "true")
		.children(
			Arr.map(data.chartRows, (row) =>
				h.div
					.class(
						cn(
							"flex h-full min-w-0 flex-1 flex-col-reverse",
							row.partial === true && "opacity-50",
						),
					)
					.key(String(row.bucket))
					.children(
						Arr.map(data.seriesColors, ([name, color]) => {
							const point = row[name]
							return h.div.attr(
								"style",
								styleText({
									height: `${Num.multiply(Num.divideUnsafe(typeof point === "number" ? point : 0, max), 100)}%`,
									"background-color": color,
								}),
							)
						}),
					),
			),
		)
}

const plot = (
	h: H,
	model: LiveCostExplorerModel,
	data: CostView,
): ReadonlyArray<View.Content<LiveCostExplorerMessage>> =>
	Option.match(model.themeColors, {
		onNone: () => [],
		onSome: (theme) => [
			BarChart(h, {
				model: model.chart,
				onMessage: (message) => LiveCostExplorerMessage.GotChartMessage({ message }),
				chartId: CHART_ID,
				host: "bar",
				data: data.chartRows,
				seriesMarks: data.seriesMarks,
				theme,
				unit: currencyUnit(CURRENCY),
				// Cost days are UTC calendar days, whatever the viewer's zone.
				timeZone: "UTC",
				nowMs: NOW_MS,
				stacked: true,
				legend: "visible",
			}),
		],
	})

/** Stacked bars per UTC day, one series per key of the grouping, the tail folded into "Other". */
const dailyChart = (h: H, model: LiveCostExplorerModel, data: CostView) =>
	Panel(h).children(
		PanelHeader(h, {
			divided: false,
			className: "px-3 pt-2.5",
			content: [
				VStack(h, { gap: "0.5", shrink: true }).children(
					PanelTitle(h).children(`Daily cost by ${DIMENSION_TEXT[model.groupBy].noun}`),
					Typography(h, { size: "2xs", tone: "subtle", as: "p" }).children(
						`${CURRENCY} per UTC day. The last ${ESTIMATED_DAYS} days are lighter: the provider can still restate them.`,
					),
				),
			],
		}),
		PanelChartBody(h).children(
			h.div
				.class("relative w-full")
				.attr("style", styleText({ height: `${CHART_HEIGHT}px` }))
				.onMount(
					ResolveThemeColors({ tokens: BAR_CHART_TOKENS }).pipe(
						Mount.map(({ colors }) => LiveCostExplorerMessage.ResolvedThemeColors({ colors })),
					),
				)
				.children(model.isChartDrawn ? [] : [preview(h, data)], plot(h, model, data)),
		),
	)

/** The first and last columns line up with the panel header's inset. */
const FIRST = "in-data-[size=sm]:pl-4"
const LAST = "in-data-[size=sm]:pr-4"
/** Share and the period before drop out on a phone; cost and its change stay. */
const ROOMY = "hidden sm:table-cell"

const head = (h: H, model: LiveCostExplorerModel) => {
	const sortable = (key: typeof SortBy.Type, label: string, className?: string) =>
		TableHead(
			h,
			[
				SortButton(h, { isActive: model.sort === key, direction: "desc", align: "right" }, [
					label,
				]).on("click", LiveCostExplorerMessage.ClickedSort({ sort: key })),
			],
			cn("text-right", className),
		).attrs(ariaSort(model.sort === key, "desc"))

	return TableHeader(h).children(
		TableRow(h).children(
			TableHead(h, [DIMENSION_TEXT[model.groupBy].label], FIRST),
			sortable("cost", "Cost"),
			TableHead(h, ["Share"], cn("text-right", ROOMY)),
			TableHead(h, ["Previous period"], cn("text-right", ROOMY)),
			sortable("change", "Change", LAST),
		),
	)
}

const row = (h: H, model: LiveCostExplorerModel, data: CostView, entry: BreakdownRow) => {
	const filter = { dimension: model.groupBy, value: entry.key }
	const next = drillTarget(model.groupBy, [...model.filters, filter])
	const name = HStack(h, { gap: "2", shrink: true }).children(
		Icon(h, entry.mark.icon, { size: 14, className: cn("shrink-0", entry.mark.className) }),
		TruncatedText(h, { text: entry.label, className: "text-xs" }),
	)
	return TableRow(h)
		.key(entry.key)
		.children(
			TruncatedTableCell(h, cn("min-w-32", FIRST)).children(
				HStack(h, { gap: "2", shrink: true }).children(
					entry.color === undefined
						? Swatch(h, { className: "bg-transparent" })
						: Swatch(h, { color: entry.color }),
					hasFilter(model, filter)
						? name
						: Pressable(h, {
								className: cn(
									tableRowLinkStyles,
									"block min-w-0 text-left focus-visible:ring-0",
								),
							})
								.attr(
									"title",
									next === model.groupBy
										? `Filter to ${DIMENSION_TEXT[model.groupBy].label}: ${entry.label}`
										: `${entry.label} by ${DIMENSION_TEXT[next].noun}`,
								)
								.on("click", LiveCostExplorerMessage.ClickedRow({ filter }))
								.children(name),
				),
			),
			NumericTableCell(h).children(formatMoney(entry.cost)),
			NumericTableCell(h, ROOMY).children(
				formatPercent(Num.divideUnsafe(entry.cost, data.cost), { floor: 0.001 }),
			),
			NumericTableCell(h, ROOMY).children(
				Typography(h, { tone: "muted" }).children(formatMoney(entry.previousCost)),
			),
			NumericTableCell(h, LAST).children(
				HStack(h, { gap: "2", justify: "end" }).children(
					Typography(h, { className: "hidden md:inline" }).children(
						formatMoneyChange(Num.subtract(entry.cost, entry.previousCost)),
					),
					Delta(h, {
						current: entry.cost,
						previous: entry.previousCost,
						invert: true,
						className: "w-16 justify-end",
					}),
				),
			),
		)
}

/** The window's cost per key of the grouping; a row's name narrows the page to it. */
const breakdown = (h: H, model: LiveCostExplorerModel, data: CostView) =>
	Panel(h)
		.id(BREAKDOWN_ID)
		.children(
			PanelHeader(h, {
				title: `Cost by ${DIMENSION_TEXT[model.groupBy].noun}`,
				// On the last level the one row left is not a control, and the hint would point at nothing.
				...(Arr.some(
					data.rows,
					(entry) => !hasFilter(model, { dimension: model.groupBy, value: entry.key }),
				)
					? {
							action: Typography(h, { size: "2xs", tone: "subtle" }).children(
								"Select a row to break it down",
							),
						}
					: undefined),
			}),
			Table(h, { size: "sm", ariaLabel: `Cost by ${DIMENSION_TEXT[model.groupBy].noun}` }).children(
				head(h, model),
				TableBody(h).children(Arr.map(data.rows, (entry) => row(h, model, data, entry))),
			),
		)

const LiveCostExplorerView = (h: H, model: LiveCostExplorerModel) => {
	const data = costView(model.groupBy, model.filters, model.sort)
	return h.div
		.class("live-frame")
		.children(
			h.div
				.class("live-frame__head")
				.children(
					h.span(`/cost · last ${DAYS} days`),
					h.span.class("live-frame__live").children(h.span.class("live-frame__live-dot"), "DEMO"),
				),
			h.div
				.class("grid grid-cols-1 gap-4 bg-background p-3 font-sans text-foreground sm:p-5")
				.children(
					figures(h, data),
					toolbar(h, model),
					dailyChart(h, model, data),
					breakdown(h, model, data),
				),
		)
}

const LiveCostExplorerRoot = Html.component({
	name: "LiveCostExplorer",
	props: LiveCostExplorerProps,
	model: LiveCostExplorerModel,
	message: LiveCostExplorerMessage,
}).make({
	init: () => ({
		groupBy: "provider",
		filters: [],
		sort: "cost",
		chart: Chart.init(),
		themeColors: Option.none(),
		isChartDrawn: false,
	}),
	update: {
		ResolvedThemeColors: ($, { colors }) => $.evolve({ themeColors: Option.some(colors) }),
		GotChartMessage: ($, { message }) =>
			$.evolve({
				chart: Chart.update($.model.chart, message),
				isChartDrawn: (isDrawn) => isDrawn || message._tag === "CompletedMountChart",
			}),
		PickedGroupBy: ($, { groupBy }) => $.evolve({ groupBy }),
		// A row's click: the page narrowed to the row's key, then split by the next dimension.
		ClickedRow: ($, { filter }) => {
			if (hasFilter($.model, filter)) return $.model
			const filters = [...$.model.filters, filter]
			const groupBy = drillTarget(filter.dimension, filters)
			// Regrouped, every new row can be clicked. On the last level the one row left is plain
			// text, so focus goes to the grouping in effect.
			const selector = groupBy === filter.dimension ? GROUPING : `#${BREAKDOWN_ID} tbody button`
			return $.evolve({ filters, groupBy }).run(FocusAfterDrill.make({ selector }))
		},
		// The removed chip held focus, and so did Clear all: it moves to the grouping in effect.
		ClickedRemoveFilter: ($, { filter }) =>
			$.evolve({
				filters: Arr.filter(
					(entry: typeof Filter.Type) =>
						entry.dimension !== filter.dimension || entry.value !== filter.value,
				),
			}).run(FocusAfterDrill.make({ selector: GROUPING })),
		ClickedClearFilters: ($) =>
			$.evolve({ filters: [] }).run(FocusAfterDrill.make({ selector: GROUPING })),
		ClickedSort: ($, { sort }) => $.evolve({ sort }),
	},
	view: (h, model) => LiveCostExplorerView(h, model),
})

export const LiveCostExplorer = makeIsland({ component: LiveCostExplorerRoot, Props: LiveCostExplorerProps })
