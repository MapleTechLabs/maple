import { Schema } from "effect"

// A metric chart's data as every infra detail page reads it: the long-form rows of an
// `*InfraTimeseries` response and its unit, keyed per metric, with the chart's interaction state.

export const SeriesRow = Schema.Struct({
	bucket: Schema.String,
	attributeValue: Schema.String,
	value: Schema.Number,
})

export const SeriesData = Schema.Struct({ rows: Schema.Array(SeriesRow), unit: Schema.String })

export type SeriesData = typeof SeriesData.Type
