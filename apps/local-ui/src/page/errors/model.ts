import * as FilterSections from "@maple/views/ui/filters/filter-sections"
import { Schema } from "effect"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Copies } from "../kit/copies"
import { ErrorsFacets, ErrorsSummary, ErrorTrace, ErrorTypeRow } from "../../native/pages/errors/fetch"

/** One error type card's own state: open or not, and its traces query (kept while closed). */
export const Card = Schema.Struct({
	isExpanded: Schema.Boolean,
	traces: KeyedSchema(Schema.Array(ErrorTrace), LoadFailure),
})
export type Card = typeof Card.Type

export const Model = Schema.TaggedStruct("ErrorsPage", {
	/** The time window's anchor, snapped to the minute; none until the clock is read. */
	maybeAnchorMs: Schema.Option(Schema.Number),
	/** The clock at the last read, for relative times. */
	nowMs: Schema.Number,
	summary: KeyedSchema(Schema.NullOr(ErrorsSummary), LoadFailure),
	byType: KeyedSchema(Schema.Array(ErrorTypeRow), LoadFailure),
	/** When the error types last loaded, for the "New data" pill. */
	byTypeUpdatedAtMs: Schema.Number,
	facets: KeyedSchema(ErrorsFacets, LoadFailure),
	/** Cards by fingerprint hash. */
	cards: Schema.Record(Schema.String, Card),
	sections: FilterSections.Model,
	isRefreshing: Schema.Boolean,
	copies: Copies,
})
export type Model = typeof Model.Type
