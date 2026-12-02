// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The panel types' own rail settings (stat, gauge, table, pie, heatmap, funnel, paths, hbar, histogram). */
import type { View } from "@effect/ui"
import {
	DEFAULT_HEATMAP_COLOR_SCALE,
	HEATMAP_COLOR_SCALES,
	type PanelType,
	STAT_AGGREGATES,
} from "@maple/domain/http"
import { Grid } from "@maple/views/kit/Grid"
import { Input } from "@maple/views/kit/Input"
import { HStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { Array as Arr, String as Str } from "effect"
import { toSeriesFieldOptions } from "../../../../page/dashboards/widget/drafts"
import type { EditorState } from "../../../../page/dashboards/widget/editor-state"
import { ROW_LIMIT_MAX, statValueFieldOf } from "../../../../page/dashboards/widget/lowering"
import { ProductEdit } from "../../../../page/dashboards/widget/product-edit"
import { SQL_VALUE_FIELD, sqlValueFieldOf } from "../../../../page/dashboards/widget/raw-sql"
import { isPromqlSource, isSqlSource } from "./data"
import type { EditorH, EditorR, EditorView } from "./editor"
import { WidgetEditorMessage as Msg } from "./messages"
import {
	checkboxRow,
	divider,
	legendField,
	queryOptions,
	railSetting,
	segments,
	unitField,
} from "./view-rail"
import { thresholds } from "./view-rail-thresholds"
import { editorSelect } from "./view-select"

type Content = View.Content<Msg, EditorR>

const titleCase = (value: string): string =>
	`${Str.toUpperCase(Str.slice(0, 1)(value))}${Str.slice(1)(value)}`

/** The SQL column a stat or gauge reduces, typed since the editor cannot list a query's columns. */
const sqlValueField = (h: EditorH, state: EditorState) =>
	railSetting(h, "stat-value-field", "Value column", sqlValueFieldOf(state) !== "", [
		Input(h, { id: "widget-editor-stat-value-field" })
			.attr("placeholder", SQL_VALUE_FIELD)
			.value(sqlValueFieldOf(state))
			.on("input", ({ value }) => Msg.ChangedStatValueField({ value })),
	])

/** The aggregate, and the series it reduces (the first while unset or gone). */
const scalarReduction = (h: EditorH, v: EditorView, state: EditorState): ReadonlyArray<Content> => {
	const fields = toSeriesFieldOptions(state)
	// A fixed endpoint reduces its own field, which the stand-in queries cannot name.
	const valueField = isSqlSource(v.model)
		? [sqlValueField(h, state)]
		: state.keepsStoredSource || isPromqlSource(v.model)
			? []
			: [
					editorSelect(
						h,
						"stat-value-field",
						statValueFieldOf(state),
						Arr.map(fields, (field) => ({ value: field, label: field })),
						{
							className: "w-full",
							toView: (parts) => railSetting(h, "stat-value-field", "Value field", true, parts),
						},
					),
				]
	return [
		editorSelect(
			h,
			"stat-aggregate",
			state.statAggregate,
			Arr.map(STAT_AGGREGATES, (value) => ({ value, label: value })),
			{
				className: "w-full",
				toView: (parts) => railSetting(h, "stat-aggregate", "Aggregate", true, parts),
			},
		),
		...valueField,
	]
}

const numberInput = (
	h: EditorH,
	name: string,
	value: string,
	placeholder: string,
	onInput: (value: string) => Msg,
	bounds: Readonly<{ min: string; max: string }> | null = null,
) =>
	Input(h, { id: `widget-editor-${name}`, type: "number" })
		.attrs({ placeholder, min: bounds?.min, max: bounds?.max })
		.value(value)
		.on("input", ({ value: typed }) => onInput(typed))

/** The arc's sweep. */
const gaugeRange = (h: EditorH, state: EditorState) =>
	Grid(h, { cols: 2, gap: "2" }).children(
		railSetting(h, "gauge-min", "Min", state.gaugeMin !== "", [
			numberInput(h, "gauge-min", state.gaugeMin, "0", (value) =>
				Msg.ChangedGaugeBound({ bound: "min", value }),
			),
		]),
		railSetting(h, "gauge-max", "Max", state.gaugeMax !== "", [
			numberInput(h, "gauge-max", state.gaugeMax, "100", (value) =>
				Msg.ChangedGaugeBound({ bound: "max", value }),
			),
		]),
	)

/** Builder mode only; a fixed endpoint offers it only when it stored a trend source of its own. */
const sparkline = (h: EditorH, v: EditorView, state: EditorState): ReadonlyArray<Content> =>
	v.model.sourceMode === "builder" &&
	(!state.keepsStoredSource || v.widget.display.sparkline?.dataSource !== undefined)
		? [checkboxRow(h, "qb-sparkline", "Show sparkline", state.sparklineEnabled, Msg.ToggledSparkline())]
		: []

const rowLimit = (h: EditorH, state: EditorState) =>
	railSetting(h, "row-limit", "Row limit", state.tableLimit !== "", [
		numberInput(h, "row-limit", state.tableLimit, "50", (value) => Msg.ChangedTableLimit({ value }), {
			min: "1",
			max: String(ROW_LIMIT_MAX),
		}),
	])

/** The palette's five stops. */
const rampSwatch = (h: EditorH, scale: string) =>
	HStack(h, { align: "stretch", as: "span", className: "shrink-0 gap-px" }).children(
		...Arr.map([0, 1, 2, 3, 4], (stop) =>
			h.span
				.class("size-2 rounded-xs")
				.attr("style", styleText({ backgroundColor: `var(--heatmap-${scale}-${stop})` })),
		),
	)

const swatchLabel = (h: EditorH, scale: string) => [
	HStack(h, { gap: "2", as: "span" }).children(rampSwatch(h, scale), titleCase(scale)),
]

/** An unset palette shows the ramp the chart already renders. */
const heatmapColors = (h: EditorH, state: EditorState): ReadonlyArray<Content> => [
	editorSelect(
		h,
		"heatmap-colors",
		state.heatmapColorScale ?? DEFAULT_HEATMAP_COLOR_SCALE,
		Arr.map(HEATMAP_COLOR_SCALES, (scale) => ({ value: scale, label: titleCase(scale) })),
		{
			className: "w-full",
			renderValue: (value) => swatchLabel(h, value),
			renderItem: (option) => swatchLabel(h, option.value),
			toView: (parts) => railSetting(h, "heatmap-colors", "Color scale", true, parts),
		},
	),
	railSetting(h, "heatmap-scaling", "Color scaling", false, [
		segments(
			h,
			state.heatmapScaleType,
			[
				{ value: "linear", label: "Linear" },
				{ value: "log", label: "Log" },
			],
			(scaleType) => Msg.ChangedHeatmapScaleType({ scaleType }),
		),
	]),
]

const product = (edit: ProductEdit): Msg => Msg.ChangedProduct({ edit })

/** Bars, or the step-by-step drop-off view. */
const funnelVariant = (h: EditorH, state: EditorState) =>
	railSetting(h, "funnel-variant", "View", false, [
		segments(
			h,
			state.funnel.variant,
			[
				{ value: "bars", label: "Bars" },
				{ value: "dropoff", label: "Drop-off" },
			],
			(variant) => product(ProductEdit.SetFunnelVariant({ variant })),
		),
	])

/** The chart's tri-state label mode. */
const funnelStepPercent = (h: EditorH, state: EditorState) => {
	const value = state.funnel.showStepPercent
	return railSetting(h, "funnel-step-percent", "Step labels", false, [
		segments(
			h,
			value === null ? "auto" : value ? "conversion" : "off",
			[
				{ value: "auto", label: "Auto" },
				{ value: "conversion", label: "Conversion" },
				{ value: "off", label: "Off" },
			],
			(next) => product(ProductEdit.SetFunnelStepPercent({ value: next })),
		),
	])
}

/** The settings of a panel type other than line, bar and area. */
export const typeSettings = (h: EditorH, v: EditorView, panel: PanelType): ReadonlyArray<Content> => {
	const state = v.state
	switch (panel) {
		case "stat":
			return [
				divider(h),
				unitField(h, state, "Unit"),
				...scalarReduction(h, v, state),
				...sparkline(h, v, state),
				thresholds(h, state),
				...queryOptions(h, state),
			]
		case "gauge":
			return [
				divider(h),
				unitField(h, state, "Unit"),
				...scalarReduction(h, v, state),
				gaugeRange(h, state),
				thresholds(h, state),
				...queryOptions(h, state),
			]
		case "table":
			return [rowLimit(h, state), ...queryOptions(h, state)]
		case "pie":
			return [divider(h), legendField(h, state, false), ...queryOptions(h, state)]
		case "heatmap":
			return [divider(h), ...heatmapColors(h, state), ...queryOptions(h, state)]
		case "hbar":
		case "histogram":
			return queryOptions(h, state)
		case "funnel":
			return [
				divider(h),
				funnelVariant(h, state),
				funnelStepPercent(h, state),
				...queryOptions(h, state),
			]
		case "paths":
			return [divider(h), ...queryOptions(h, state)]
		default:
			return []
	}
}
