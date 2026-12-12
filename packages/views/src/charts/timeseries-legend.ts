import { hiddenNamesIn } from "./chart"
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

/** A remembered pin may belong to a previous result. Keep it without muting the new legend. */
export const currentLegendFocus = (
	focus: Option.Option<string>,
	series: ReadonlyArray<{ readonly label: string }>,
) => Option.filter(focus, (label) => Arr.some(series, (entry) => entry.label === label))

/**
 * The chart key matching a hovered/pinned legend label, or null when none matches.
 */
export const focusedChartKey = (
	focusedLabel: string | null,
	definitions: ReadonlyArray<SeriesDefinition>,
): string | null => {
	if (focusedLabel === null) return null
	const found = Arr.findFirst(definitions, (definition) => definition.rawKey === focusedLabel)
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
