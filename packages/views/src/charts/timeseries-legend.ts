import { hiddenNamesIn, type Model } from "./chart"
import { type RateBasis, type SeriesDefinition } from "./timeseries"
import { Array as Arr, Option } from "effect"
import type { IconName } from "../kit/icons.generated"

// The timeseries legend: the compact legend or the Min/Max/Mean/Last table, below or beside the
// plot; shared by the line, area and bar charts.

/** A mark drawn beside a series' name: a provider's logo, a model vendor's, a category's glyph. */
export interface SeriesMark {
	readonly icon: IconName
	readonly className?: string
}

export interface LegendSeries {
	readonly key: string
	readonly label: string
	/** What the legend prints when it is not the label, which stays the name a series hides by. */
	readonly name?: string | undefined
	readonly color: string
	readonly mark?: SeriesMark | undefined
	/** Optional compact secondary text beside the name (e.g. "46%"). */
	readonly secondary?: string | undefined
}

/** Pointer preview takes priority over keyboard focus, then the pin. Skip stale and hidden names. */
export const currentLegendFocus = (
	model: Model,
	labels: ReadonlyArray<string>,
	hidden = hiddenNamesIn(model.hiddenKeys, labels),
): Option.Option<string> => {
	const visible = (label: string) => labels.includes(label) && !hidden.includes(label)
	return Option.firstSomeOf([
		Option.filter(model.activeGroup, visible),
		Option.filter(model.focusedLegend, visible),
		Option.filter(model.highlightedKey, visible),
	])
}

export const focusedChartKey = (
	model: Model,
	definitions: ReadonlyArray<SeriesDefinition>,
): string | null => {
	const focus = currentLegendFocus(
		model,
		Arr.map(definitions, (entry) => entry.rawKey),
	)
	if (Option.isNone(focus)) return null
	const found = Arr.findFirst(definitions, (definition) => definition.rawKey === focus.value)
	return found._tag === "Some" ? found.value.chartKey : null
}

/**
 * The chart keys of the series the legend has hidden. The legend remembers names, so a series
 * stays hidden across a refresh that reorders the keys, and a regroup hides nothing by accident.
 */
export const hiddenChartKeys = (
	hiddenNames: ReadonlyArray<string>,
	definitions: ReadonlyArray<SeriesDefinition>,
): ReadonlyArray<string> => {
	const hidden = hiddenNamesIn(
		hiddenNames,
		Arr.map(definitions, (definition) => definition.rawKey),
	)
	return Arr.flatMap(definitions, (definition) =>
		hidden.includes(definition.rawKey) ? [definition.chartKey] : [],
	)
}

export type TimeseriesLegendInputs = Readonly<{
	series: ReadonlyArray<LegendSeries>
	data: ReadonlyArray<Readonly<Record<string, unknown>>>
	definitions: ReadonlyArray<SeriesDefinition>
	unit: string | undefined
	rateBasis: RateBasis
	nowMs: number
	legend: "hidden" | "visible" | "right" | "top" | undefined
	seriesStats: boolean
	/** Click pins series isolation (`ClickedLegendItem`) instead of hiding (`ToggledLegendSeries`). */
	clickAction?: "hide" | "isolate" | undefined
}>
