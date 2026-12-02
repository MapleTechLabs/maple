import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { ThemeColors } from "@maple/views/charts/theme-colors"
import * as FilterSections from "@maple/views/ui/filters/filter-sections"
import { Schema } from "effect"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Copies } from "../kit/copies"
import { MetricsListData } from "../../native/pages/metrics/catalog"
import { GridViewport } from "../../native/pages/metrics/derive"
import { MetricSparkline, SummaryRow } from "../../native/pages/metrics/fetch"

/** A debounced text input: what is typed, a version that retires timers, and the last sent value. */
export const Draft = Schema.Struct({ text: Schema.String, version: Schema.Number, sent: Schema.String })
export type Draft = typeof Draft.Type

export const Model = Schema.TaggedStruct("MetricsPage", {
	/** The time window's anchor, snapped to the minute; none until the clock is read. */
	maybeAnchorMs: Schema.Option(Schema.Number),
	/** The clock at the last read: `chartWindow`'s "now". */
	nowMs: Schema.Number,
	list: KeyedSchema(MetricsListData, LoadFailure),
	/** When the list last loaded, for the "New data" pill. */
	listUpdatedAtMs: Schema.Number,
	summary: KeyedSchema(Schema.Array(SummaryRow), LoadFailure),
	sparklines: KeyedSchema(Schema.Array(MetricSparkline), LoadFailure),
	search: Draft,
	sections: FilterSections.Model,
	isRefreshing: Schema.Boolean,
	/** The grid's scroller: width picks the columns, height and offset the drawn rows; 0 before measured. */
	grid: GridViewport,
	themeColors: Schema.NullOr(ThemeColors),
	chartRuntime: ChartRuntime,
	copies: Copies,
})
export type Model = typeof Model.Type
