import { Schema } from "effect"
import { MetricType } from "@maple/domain/query-engine"
import { OutputTimeRange } from "./shared"

/** One exemplar: the trace and span an SDK sampled while recording a metric value. */
export const MetricExemplarEntry = Schema.Struct({
	/** Start of the time bucket the exemplar was ranked in, UTC. */
	bucket: Schema.String,
	/** When the value was recorded, UTC. */
	timestamp: Schema.String,
	value: Schema.Number,
	traceId: Schema.String,
	spanId: Schema.String,
	serviceName: Schema.String,
	/**
	 * The attributes the SDK's view dropped from the datapoint and kept on the exemplar (the
	 * route, the user tier). Absent when it kept none.
	 */
	filteredAttributes: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})

export const GetMetricExemplarsOutput = Schema.Struct({
	metricName: Schema.String,
	metricType: MetricType,
	timeRange: OutputTimeRange,
	bucketSeconds: Schema.Number,
	/** Exemplars kept per time bucket, highest value first. */
	perBucket: Schema.Number,
	filters: Schema.Struct({
		service: Schema.optionalKey(Schema.String),
		environment: Schema.optionalKey(Schema.String),
		attributeFilterCount: Schema.optionalKey(Schema.Number),
	}),
	/** Highest value first across the window. */
	exemplars: Schema.Array(MetricExemplarEntry),
	/** True when `limit` cut the list. */
	truncated: Schema.Boolean,
})

/**
 * One bucket of a histogram metric's distribution, in the metric's unit. An explicit bucket is
 * (lowerBound, upperBound]; an exponential one is a power-of-two range, 0 to 0 the zero bucket,
 * and a negative range reads [lowerBound, upperBound).
 */
export const MetricDistributionBucket = Schema.Struct({
	/** Null when the bucket is open below: the lowest explicit bucket. */
	lowerBound: Schema.NullOr(Schema.Number),
	/** Null for the unbounded last bucket. */
	upperBound: Schema.NullOr(Schema.Number),
	/** Observations recorded in the window. */
	count: Schema.Number,
	/** `count` over `total`, 0 to 1. */
	share: Schema.Number,
	/** Share of observations in this bucket and every one listed before it, 0 to 1. */
	cumulativeShare: Schema.Number,
})

export const GetMetricDistributionOutput = Schema.Struct({
	metricName: Schema.String,
	metricType: Schema.Literals(["histogram", "exponential_histogram"]),
	/** The unit the datapoints read were recorded in (UCUM: s, ms, By), which the bounds are in. "" when they carry none, or more than one. */
	unit: Schema.String,
	/** Set when the datapoints read were recorded in several units ("" is none declared), so the bounds carry no unit label. */
	conflictingUnits: Schema.optionalKey(Schema.Array(Schema.String)),
	timeRange: OutputTimeRange,
	filters: Schema.Struct({
		service: Schema.optionalKey(Schema.String),
		environment: Schema.optionalKey(Schema.String),
		/** The datapoint label matched; without `attributeValue` the label only has to exist. */
		attributeKey: Schema.optionalKey(Schema.String),
		attributeValue: Schema.optionalKey(Schema.String),
	}),
	/** Observations in the window, over every bucket (cut ones included). */
	total: Schema.Number,
	/** Non-empty buckets, ascending by upper bound. */
	buckets: Schema.Array(MetricDistributionBucket),
	/** True when the bucket cap cut the list; the highest ranges are the ones left out. */
	truncated: Schema.Boolean,
	/** True when series with different bucket bounds were merged, so ranges overlap. */
	mixedLayouts: Schema.Boolean,
	/** Width of the time buckets in `timeBuckets`, seconds. */
	bucketSeconds: Schema.Number,
	/** With over_time: the same buckets per time bucket, oldest first; `counts[i]` belongs to `buckets[i]`. */
	timeBuckets: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				/** Start of the time bucket, UTC. */
				bucket: Schema.String,
				total: Schema.Number,
				counts: Schema.Array(Schema.Number),
			}),
		),
	),
})
