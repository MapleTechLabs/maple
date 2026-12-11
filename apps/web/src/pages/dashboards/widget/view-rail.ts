// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The "Panel options" rail: the shared fields, then the panel type's own. */
import type { View } from "effect/ui"
import { PANEL_TYPES, WIDGET_UNITS } from "@maple/domain/http"
import { Checkbox, labelId } from "@maple/views/kit/Checkbox"
import { Separator } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Field, FieldInput, FieldLabel } from "@maple/views/kit/Field"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { VStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import type { FieldState } from "@maple/views/kit/field.helpers"
import { Array as Arr, String as Str } from "effect"
import { toPanelType } from "../model/kit/chart-registry"
import { widgetTimeRangeLabel } from "../kit/time-range-label"
import type { EditorState } from "./editor-state"
import { hasLogAxis, offersExemplars, queryCapabilitiesOf } from "./lowering"
import { PRESET_VALUES } from "../../../kit/time-controls"
import { TimeRangePicker, TimeRangePickerEvents } from "../../../kit/TimeRangePicker"
import type { EditorH, EditorR, EditorView } from "./editor"
import { WidgetEditorMessage as Msg } from "./messages"
import { thresholds } from "./view-rail-thresholds"
import { typeSettings } from "./view-rail-types"
import { editorSelect } from "./view-select"

type Content = View.Content<Msg, EditorR>

const stateOf = (isFilled: boolean): FieldState => ({
	isDirty: false,
	isFilled,
	isFocused: false,
	isTouched: false,
	isInvalid: false,
})

const idsOf = (name: string) => ({
	control: `widget-editor-${name}`,
	label: `widget-editor-${name}-label`,
	error: `widget-editor-${name}-error`,
})

/** An eyebrow caption over its control. */
export const railSetting = (
	h: EditorH,
	name: string,
	label: string,
	isFilled: boolean,
	children: ReadonlyArray<Content>,
) =>
	Field(h, { className: "items-stretch gap-1.5", state: stateOf(isFilled) }).children(
		FieldLabel(h, { ids: idsOf(name), isEyebrow: true, state: stateOf(isFilled) }).children(label),
		...children,
	)

export const divider = (h: EditorH) => Separator(h, "horizontal", undefined)

/** The rail's full-width segmented control. */
export const segments = <T extends string>(
	h: EditorH,
	value: T,
	options: ReadonlyArray<{ value: T; label: string }>,
	onChange: (value: T) => Msg,
) => SegmentedSelect(h, { options, value, onChange, size: "sm", className: "w-full *:flex-1 *:text-xs" })

export const checkboxRow = (
	h: EditorH,
	id: string,
	label: string,
	isChecked: boolean,
	onToggle: Msg,
	isDisabled = false,
) =>
	Field(h, { className: "flex-row items-center gap-2", state: stateOf(isChecked) }).children(
		Checkbox(h, {
			id: `${id}-root`,
			inputId: id,
			isChecked,
			onToggle,
			isDisabled,
			className: "shrink-0",
		}),
		FieldLabel(h, {
			ids: { control: id, label: labelId(id), error: `${id}-error` },
			className: "font-normal text-xs text-muted-foreground sm:text-xs",
			state: stateOf(isChecked),
		}).children(label),
	)

const nameField = (h: EditorH, state: EditorState) =>
	railSetting(h, "name", "Name", state.title !== "", [
		FieldInput(h, { ids: idsOf("name"), state: stateOf(state.title !== "") })
			.attr("placeholder", "Untitled widget")
			.value(state.title)
			.on("input", ({ value }) => Msg.ChangedTitle({ value })),
	])

const descriptionField = (h: EditorH, state: EditorState) =>
	railSetting(h, "description", "Description", state.description !== "", [
		Textarea(h, { id: idsOf("description").control })
			.value(state.description)
			.attrs({
				"aria-labelledby": idsOf("description").label,
				placeholder: "Add a description…",
				rows: "2",
			})
			.on("input", ({ value }) => Msg.ChangedDescription({ value })),
	])

/** Dashboard or Custom, and under Custom the override's own picker. */
const timeRangeField = (h: EditorH, v: EditorView, state: EditorState) =>
	railSetting(h, "time-range", "Time range", false, [
		h.div.class("space-y-1.5").children(
			segments(
				h,
				state.timeRange === null ? "dashboard" : "custom",
				[
					{ value: "dashboard", label: "Dashboard" },
					{ value: "custom", label: "Custom" },
				],
				(mode) => Msg.ChangedTimeRangeMode({ mode }),
			),
			state.timeRange !== null &&
				TimeRangePicker(h, {
					key: "widget-editor-widget-time-range",
					props: {
						id: "widget-editor-widget-time-range",
						label: widgetTimeRangeLabel(state.timeRange, v.timeZone, v.model.nowMs ?? 0),
						...(state.timeRange.type === "relative"
							? { selectedPreset: state.timeRange.value }
							: undefined),
						presets: PRESET_VALUES,
						timeZone: v.timeZone,
						hasHotkey: false,
					},
					onEmit: (event) =>
						TimeRangePickerEvents.match(event, {
							PickedRange: ({ patch }) => Msg.PickedWidgetRange({ patch }),
							RejectedRange: () => undefined,
						}),
				}),
		),
	])

const typePicker = (h: EditorH, state: EditorState) =>
	railSetting(h, "type", "Type", false, [
		SegmentedSelect(h, {
			options: Arr.map(PANEL_TYPES, (meta) => ({ value: meta.panelType, label: meta.label })),
			value: toPanelType(state.visualization, state.chartId),
			onChange: (panel) => Msg.ClickedPanelType({ panel }),
			size: "sm",
			ariaLabel: "Panel type",
			className: "grid w-full grid-cols-2 *:text-xs",
		}),
	])

const UNIT_OPTIONS = [
	...Arr.map(
		Arr.filter(WIDGET_UNITS, (unit) => !Str.startsWith("duration_")(unit.token)),
		(unit) => ({ value: unit.token, label: unit.label }),
	),
	{ value: "duration", label: "Duration" },
]

const DURATION_SCALES = [
	{ value: "duration_ns", label: "ns" },
	{ value: "duration_us", label: "us" },
	{ value: "duration_ms", label: "ms" },
	{ value: "duration_s", label: "s" },
]

/** The duration tokens collapse into one entry with a scale under it. */
export const unitField = (h: EditorH, state: EditorState, label = "Y-Axis Unit") => {
	const isDuration = Str.startsWith("duration_")(state.unit)
	return editorSelect(h, "unit", isDuration ? "duration" : state.unit, UNIT_OPTIONS, {
		className: "w-full",
		ariaLabel: label,
		toView: (parts) =>
			railSetting(h, "unit", label, true, [
				...parts,
				...(isDuration
					? [segments(h, state.unit, DURATION_SCALES, (unit) => Msg.ChangedUnit({ unit }))]
					: []),
			]),
	})
}

/** The legend, with the Min/Max/Mean/Last table under it. */
export const legendField = (h: EditorH, state: EditorState, hasSeriesStats = true) =>
	railSetting(h, "legend", "Legend", false, [
		segments(
			h,
			state.legendPosition,
			[
				{ value: "bottom", label: "Bottom" },
				{ value: "right", label: "Right" },
				{ value: "hidden", label: "Hidden" },
			],
			(legendPosition) => Msg.ChangedLegend({ legendPosition }),
		),
		...(hasSeriesStats
			? [
					h.div
						.class("pt-0.5")
						.children(
							checkboxRow(
								h,
								"qb-series-stats",
								"Show Min/Max/Mean/Last stats",
								state.seriesStatsEnabled,
								Msg.ToggledSeriesStats(),
							),
						),
				]
			: []),
	])

/** Comparison and its % change, on the panels whose lowering keeps a comparison. */
export const queryOptions = (h: EditorH, state: EditorState): ReadonlyArray<Content> =>
	queryCapabilitiesOf(state).comparison
		? [
				divider(h),
				editorSelect(
					h,
					"comparison",
					state.comparisonMode,
					[
						{ value: "none", label: "None" },
						{ value: "previous_period", label: "Previous period" },
					],
					{
						className: "w-full",
						ariaLabel: "Comparison",
						toView: (parts) => railSetting(h, "comparison", "Comparison", true, parts),
					},
				),
				divider(h),
				VStack(h, { gap: "3" }).children(
					checkboxRow(
						h,
						"qb-percent-change",
						"% change",
						state.includePercentChange,
						Msg.ToggledPercentChange(),
						state.comparisonMode === "none",
					),
				),
			]
		: []

/** Stacking on bar and area, curve and points on line and area. */
const timeseriesSettings = (h: EditorH, v: EditorView, state: EditorState): ReadonlyArray<Content> => {
	const panel = toPanelType(state.visualization, state.chartId)
	const isStackable = panel === "bar" || panel === "area"
	const isCurved = panel === "line" || panel === "area"
	return [
		...(isStackable
			? [
					railSetting(h, "layout", "Layout", false, [
						segments(
							h,
							state.stacked ? "stacked" : "separate",
							[
								{ value: "separate", label: panel === "bar" ? "Grouped" : "Overlapping" },
								{ value: "stacked", label: "Stacked" },
							],
							(value) => Msg.ChangedStacked({ isStacked: value === "stacked" }),
						),
					]),
				]
			: []),
		...(isCurved
			? [
					railSetting(h, "curve", "Curve", false, [
						segments(
							h,
							state.curveType,
							[
								{ value: "linear", label: "Linear" },
								{ value: "monotone", label: "Smooth" },
							],
							(curveType) => Msg.ChangedCurve({ curveType }),
						),
					]),
					railSetting(h, "points", "Points", false, [
						segments(
							h,
							state.pointsMode,
							[
								{ value: "auto", label: "Auto" },
								{ value: "always", label: "Always" },
								{ value: "never", label: "Never" },
							],
							(pointsMode) => Msg.ChangedPoints({ pointsMode }),
						),
					]),
				]
			: []),
		divider(h),
		unitField(h, state),
		legendField(h, state),
		...(v.model.sourceMode === "builder" && offersExemplars(state, hasLogAxis(v.widget))
			? [
					railSetting(h, "exemplars", "Exemplars", false, [
						checkboxRow(
							h,
							"qb-exemplars",
							"Show the sampled traces behind the line",
							state.exemplarsEnabled,
							Msg.ToggledExemplars(),
						),
					]),
				]
			: []),
		thresholds(h, state),
		...queryOptions(h, state),
	]
}

export const settingsRail = (h: EditorH, v: EditorView) => {
	const state = v.state
	const panel = toPanelType(state.visualization, state.chartId)
	return VStack(h, { gap: "5" }).children(
		Eyebrow(h, { variant: "label", as: "p" }, ["Panel options"]),
		nameField(h, state),
		descriptionField(h, state),
		...(panel === "markdown" ? [] : [timeRangeField(h, v, state)]),
		divider(h),
		typePicker(h, state),
		...(panel === "line" || panel === "bar" || panel === "area"
			? timeseriesSettings(h, v, state)
			: typeSettings(h, v, panel)),
	)
}
