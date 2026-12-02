import { Schema } from "effect"

// The traces list and its facets, as Schemas.

export const TraceRow = Schema.Struct({
	traceId: Schema.String,
	/** Root span timestamp: the keyset cursor field, paired with `traceId`. */
	startTime: Schema.DateTimeUtc,
	durationMs: Schema.Number,
	/** Null only when a span-mode trace's spans could not be counted. */
	spanCount: Schema.NullOr(Schema.Number),
	services: Schema.Array(Schema.String),
	rootSpanName: Schema.String,
	rootSpanKind: Schema.String,
	rootSpanAttributes: Schema.Record(Schema.String, Schema.String),
	hasError: Schema.Boolean,
})
export type TraceRow = typeof TraceRow.Type

/** The paged list's data: every loaded page, and whether a full last page asks for more. */
export const TracePages = Schema.Struct({
	pages: Schema.Array(Schema.Array(TraceRow)),
	hasNextPage: Schema.Boolean,
})
export type TracePages = typeof TracePages.Type

export const FacetOption = Schema.Struct({ name: Schema.String, count: Schema.Number })
export type FacetOption = typeof FacetOption.Type

export const DurationStats = Schema.Struct({
	minDurationMs: Schema.Number,
	maxDurationMs: Schema.Number,
	p50DurationMs: Schema.Number,
	p95DurationMs: Schema.Number,
})
export type DurationStats = typeof DurationStats.Type

export const TraceFacets = Schema.Struct({
	services: Schema.Array(FacetOption),
	spanNames: Schema.Array(FacetOption),
	httpMethods: Schema.Array(FacetOption),
	httpStatusCodes: Schema.Array(FacetOption),
	deploymentEnvs: Schema.Array(FacetOption),
	namespaces: Schema.Array(FacetOption),
	errorCount: Schema.Number,
	maybeDurationStats: Schema.Option(DurationStats),
})
export type TraceFacets = typeof TraceFacets.Type
