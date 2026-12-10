/** The overview's read shapes: the facets hint, the health snapshot, usage and the chart series. */
import { Schema } from "effect"

/** The facets hint, persisted per org. */
export const FacetsHint = Schema.Struct({
	environment: Schema.NullOr(Schema.String),
	preset: Schema.String,
	seen: Schema.Boolean,
	/** The series sampled last visit: the refinement read starts beside it, not after it. */
	hasSampling: Schema.optionalKey(Schema.Boolean),
})
export type FacetsHint = typeof FacetsHint.Type

/** The facets hint before any facets load. */
export const DEFAULT_HINT: FacetsHint = { environment: null, preset: "24h", seen: false }

/** The facets the page reads: environment names for the dropdown, service names for the preset. */
export const OverviewFacets = Schema.Struct({
	environments: Schema.Array(Schema.String),
	services: Schema.Array(Schema.String),
})
export type OverviewFacets = typeof OverviewFacets.Type

/** One service's row of `getServiceHealthSnapshot`. */
export const HealthSnapshot = Schema.Struct({
	serviceName: Schema.String,
	environment: Schema.String,
	errorRate: Schema.Number,
	p95LatencyMs: Schema.Number,
	throughput: Schema.Number,
})
export type HealthSnapshot = typeof HealthSnapshot.Type

export const UsageTotals = Schema.Struct({
	logs: Schema.Number,
	traces: Schema.Number,
	metrics: Schema.Number,
})
export type UsageTotals = typeof UsageTotals.Type

/** The usage cards' summed totals and the previous window's, when the response carried them. */
export const Usage = Schema.Struct({ totals: UsageTotals, previous: Schema.NullOr(UsageTotals) })
export type Usage = typeof Usage.Type

/** `ServiceDetailTimeSeriesPoint` (@maple/web-data/warehouse/services): one overview bucket. */
export const OverviewPoint = Schema.Struct({
	bucket: Schema.String,
	throughput: Schema.Number,
	tracedThroughput: Schema.Number,
	hasSampling: Schema.Boolean,
	samplingWeight: Schema.Number,
	errorRate: Schema.Number,
	p50LatencyMs: Schema.Number,
	p95LatencyMs: Schema.Number,
	p99LatencyMs: Schema.Number,
	apdexScore: Schema.Number,
	totalCount: Schema.Number,
	partial: Schema.Boolean,
})
export type OverviewPoint = typeof OverviewPoint.Type

export const RefinementPoint = Schema.Struct({ bucket: Schema.String, throughput: Schema.Number })
export type RefinementPoint = typeof RefinementPoint.Type

/** One service of the setup card's last hour. */
export const SetupServiceRow = Schema.Struct({ serviceName: Schema.String, spanCount: Schema.Number })
export type SetupServiceRow = typeof SetupServiceRow.Type
