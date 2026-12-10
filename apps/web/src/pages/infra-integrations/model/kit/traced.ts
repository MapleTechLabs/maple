import { Schema } from "effect"

// The traced services of a window, for the infra pages' "Traced as": an integration names its
// resource's metrics after the resource, so the traced service of that name is the same thing.

/** A traced service's entry spans: what "Traced as" matches a resource's name against. */
export const TracedService = Schema.Struct({
	serviceName: Schema.String,
	errorRate: Schema.Number,
	throughput: Schema.Number,
	p95LatencyMs: Schema.Number,
})

export type TracedService = typeof TracedService.Type
