/** The services list's read shapes: overview rows, sparkline series, facets, baselines and commits. */
import { Schema } from "effect"

const CommitBreakdown = Schema.Struct({
	commitSha: Schema.String,
	spanCount: Schema.Number,
	percentage: Schema.Number,
	errorCount: Schema.Number,
	firstSeen: Schema.String,
})

/** `ServiceOverview` (`@maple/query-engine` route-rows): one row per service and environment. */
export const ServiceRow = Schema.Struct({
	serviceName: Schema.String,
	serviceNamespace: Schema.String,
	environment: Schema.String,
	commits: Schema.Array(CommitBreakdown),
	p50LatencyMs: Schema.Number,
	p95LatencyMs: Schema.Number,
	p99LatencyMs: Schema.Number,
	errorRate: Schema.Number,
	throughput: Schema.Number,
	tracedThroughput: Schema.Number,
	hasSampling: Schema.Boolean,
	samplingWeight: Schema.Number,
	spanCount: Schema.Number,
})
export type ServiceRow = typeof ServiceRow.Type

/**
 * `getCustomChartServiceSparklines`, reduced to the two series the row draws (throughput per second)
 * and each point's bucket, for the hovered point's time.
 */
export const Sparklines = Schema.Record(
	Schema.String,
	Schema.Struct({
		buckets: Schema.Array(Schema.String),
		throughput: Schema.Array(Schema.Number),
		errorRate: Schema.Array(Schema.Number),
	}),
)
export type Sparklines = typeof Sparklines.Type

/** A resolved commit: its provider (`github`), subject and when it was committed (epoch ms). */
export const CommitSummary = Schema.Struct({
	provider: Schema.String,
	subject: Schema.String,
	committedAt: Schema.Number,
})
export type CommitSummary = typeof CommitSummary.Type
export const CommitSummaries = Schema.Record(Schema.String, CommitSummary)

const FacetCount = Schema.Struct({ name: Schema.String, count: Schema.Number })
export const ServicesFacets = Schema.Struct({
	environments: Schema.Array(FacetCount),
	namespaces: Schema.Array(FacetCount),
	commitShas: Schema.Array(FacetCount),
})
export type ServicesFacets = typeof ServicesFacets.Type

export const LatencyBaseline = Schema.Struct({
	serviceName: Schema.String,
	serviceNamespace: Schema.String,
	environment: Schema.String,
	baselineP95LatencyMs: Schema.Number,
	baselineSpanCount: Schema.Number,
})
export type LatencyBaseline = typeof LatencyBaseline.Type
