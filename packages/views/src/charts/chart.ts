// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "effect/ui"
import { Option, Schema, Array as Arr } from "effect"
import { ChartTooltip } from "./chart-spec"

/**
 * One chart's interaction state beside the chart: the hovered
 * datum (from the plot's focus or a legend row), the legend's pinned emphasis, the tooltip datum
 * and the measured container width. The library owns the canvas; this owns what the view reads.
 * Plain state: the owner keeps a `Model` and folds each `Message` into it with `update`.
 */

/** The plot rect and the x scale's domain-to-pixel mapping of the last render. */
export const PlotGeometry = Schema.Struct({
	x: Schema.Number,
	y: Schema.Number,
	width: Schema.Number,
	height: Schema.Number,
	domainStartMs: Schema.Number,
	domainEndMs: Schema.Number,
	rangeStart: Schema.Number,
	rangeEnd: Schema.Number,
	/** A linear numeric y scale's domain ends and their pixels; absent on a band or time y. */
	valueStart: Schema.optionalKey(Schema.Number),
	valueEnd: Schema.optionalKey(Schema.Number),
	valueRangeStart: Schema.optionalKey(Schema.Number),
	valueRangeEnd: Schema.optionalKey(Schema.Number),
})
export type PlotGeometry = typeof PlotGeometry.Type

export const Model = Schema.Struct({
	/** Set once the chart rendered a time x scale; overlays (deploy markers) position against it. */
	plot: Schema.Option(PlotGeometry),
	/** `activeName`: the focused datum's key, shared by plot focus and legend hover. */
	activeKey: Schema.Option(Schema.String),
	/** A legend click pins one key until clicked again. */
	highlightedKey: Schema.Option(Schema.String),
	/** What the tooltip shell's body shows; `None` while the library hides it. */
	tooltip: Schema.Option(ChartTooltip),
	/** `useContainerSize(containerRef).width`, rounded; 0 before the first measurement. */
	containerWidth: Schema.Number,
	/** `useContainerSize(containerRef).height`: a side legend's height cap; 0 before measured. */
	containerHeight: Schema.Number,
	/** Series a time-series legend has hidden, by name: a regroup renumbers the chart keys. */
	hiddenKeys: Schema.Array(Schema.String),
	/** The focused legend button remains focused while the pointer previews another series. */
	focusedLegend: Schema.Option(Schema.String),
	/** A grouped DOM chart's hovered group (a funnel breakdown), beside the hovered row. */
	activeGroup: Schema.Option(Schema.String),
})
export type Model = typeof Model.Type

export const init = (): Model => ({
	plot: Option.none(),
	activeKey: Option.none(),
	highlightedKey: Option.none(),
	tooltip: Option.none(),
	containerWidth: 0,
	containerHeight: 0,
	hiddenKeys: [],
	activeGroup: Option.none(),
	focusedLegend: Option.none(),
})

export const Message = UiSchema.TaggedEnum({
	CompletedMountChart: {},
	FailedMountChart: { reason: Schema.String },
	RenderedPlot: { plot: PlotGeometry },
	ChangedChartFocus: { maybeKey: Schema.Option(Schema.String) },
	/** A click or Enter picked a datum (its focus key); a page that cares reads it, the chart keeps nothing. */
	SelectedChartPoint: { maybeKey: Schema.Option(Schema.String) },
	ChangedChartTooltip: { maybeTooltip: Schema.Option(ChartTooltip) },
	CompletedPortalTooltipBody: {},
	ResizedChartContainer: { width: Schema.Number, height: Schema.Number },
	EnteredLegendItem: { key: Schema.String },
	LeftLegend: {},
	ClickedLegendItem: { key: Schema.String },
	/** A hiding legend's row: `keys` are every series, so the last visible one cannot be hidden. */
	ToggledLegendSeries: { key: Schema.String, keys: Schema.Array(Schema.String) },
	ChangedLegendFocus: { maybeKey: Schema.Option(Schema.String) },
	ChangedActiveGroup: { maybeGroup: Schema.Option(Schema.String) },
	/** The pointer left a DOM chart: no row and no group is hovered. */
	LeftChart: {},
})
export type Message = typeof Message.Type

/**
 * The remembered names that hide a series of this data. When they would hide every series (the
 * data changed to only hidden ones), none is hidden: a plot is never left empty by an old choice.
 */
export const hiddenNamesIn = (
	hiddenNames: ReadonlyArray<string>,
	names: ReadonlyArray<string>,
): ReadonlyArray<string> => {
	const present = Arr.filter(names, (name) => hiddenNames.includes(name))
	return present.length === names.length ? [] : present
}

/**
 * Unhide, or hide unless it is the last series left. The click acts on what this data shows
 * (`hiddenNamesIn`), not on the stored names; names of other data are kept for when it returns.
 */
const toggledHidden = (
	hidden: ReadonlyArray<string>,
	key: string,
	keys: ReadonlyArray<string>,
): ReadonlyArray<string> => {
	const shown = hiddenNamesIn(hidden, keys)
	const elsewhere = Arr.filter(hidden, (name) => !keys.includes(name))
	if (shown.includes(key)) {
		return [...elsewhere, ...Arr.filter(shown, (candidate) => candidate !== key)]
	}
	const remaining = Arr.filter(keys, (candidate) => candidate !== key && !shown.includes(candidate)).length
	return remaining === 0 ? [...elsewhere, ...shown] : [...elsewhere, ...shown, key]
}

const toggled = (current: Option.Option<string>, key: string): Option.Option<string> =>
	Option.isSome(current) && current.value === key ? Option.none() : Option.some(key)

/** The chart's next state; no message starts work, so this is the whole fold. */
export const update = (model: Model, message: Message): Model =>
	Message.match(message, {
		CompletedMountChart: () => model,
		FailedMountChart: () => model,
		RenderedPlot: ({ plot }) => ({ ...model, plot: Option.some(plot) }),
		ChangedChartFocus: ({ maybeKey }) => ({ ...model, activeKey: maybeKey }),
		SelectedChartPoint: () => model,
		ChangedChartTooltip: ({ maybeTooltip }) => ({ ...model, tooltip: maybeTooltip }),
		CompletedPortalTooltipBody: () => model,
		ResizedChartContainer: ({ width, height }) => ({
			...model,
			containerWidth: width,
			containerHeight: height,
		}),
		EnteredLegendItem: ({ key }) => ({ ...model, activeKey: Option.some(key) }),
		LeftLegend: () => ({ ...model, activeKey: Option.none() }),
		ClickedLegendItem: ({ key }) => ({ ...model, highlightedKey: toggled(model.highlightedKey, key) }),
		ChangedLegendFocus: ({ maybeKey }) => ({ ...model, focusedLegend: maybeKey }),
		ChangedActiveGroup: ({ maybeGroup }) => ({ ...model, activeGroup: maybeGroup }),
		LeftChart: () => ({ ...model, activeKey: Option.none(), activeGroup: Option.none() }),
		ToggledLegendSeries: ({ key, keys }) => ({
			...model,
			hiddenKeys: toggledHidden(model.hiddenKeys, key, keys),
		}),
	})
