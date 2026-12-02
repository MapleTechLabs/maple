import * as FilterSections from "@maple/views/ui/filters/filter-sections"
import { Schema } from "effect"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Copies } from "../kit/copies"

// The traces list and its facets, as Schemas.

export { DurationStats, FacetOption, TraceFacets, TracePages, TraceRow } from "../../native/pages/traces/rows"
import { TraceFacets, TracePages } from "../../native/pages/traces/rows"

/** A debounced text input: what is typed, and a version that retires superseded timers. */
export const Draft = Schema.Struct({ text: Schema.String, version: Schema.Number, sent: Schema.String })
export type Draft = typeof Draft.Type

export const Model = Schema.TaggedStruct("TracesPage", {
	/** The time window's anchor, snapped to the minute; none until the clock is read. */
	maybeAnchorMs: Schema.Option(Schema.Number),
	/** The clock at the last read, for relative times. */
	nowMs: Schema.Number,
	traces: KeyedSchema(TracePages, LoadFailure),
	facets: KeyedSchema(TraceFacets, LoadFailure),
	isFetchingNextPage: Schema.Boolean,
	/** Bumped when the list is refetched or rekeyed; a next page from an older generation is dropped. */
	pageGeneration: Schema.Number,
	/** When the list last loaded, for the "New data" pill. */
	tracesUpdatedAtMs: Schema.Number,
	search: Draft,
	/** The range filter's draft and the committed values it was last formatted from. */
	duration: Schema.Struct({
		min: Schema.String,
		max: Schema.String,
		version: Schema.Number,
		minValue: Schema.NullOr(Schema.Number),
		maxValue: Schema.NullOr(Schema.Number),
	}),
	sections: FilterSections.Model,
	isRefreshing: Schema.Boolean,
	copies: Copies,
})
export type Model = typeof Model.Type
