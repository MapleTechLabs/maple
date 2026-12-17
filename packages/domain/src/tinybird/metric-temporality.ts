/**
 * The bits of `metric_catalog.Temporalities`: the OTLP `AggregationTemporality` values, which are
 * already disjoint bits. A metric that reported both in a window reads 3.
 */
export const METRIC_TEMPORALITY_BITS = { delta: 1, cumulative: 2 } as const

export type MetricTemporality = keyof typeof METRIC_TEMPORALITY_BITS

/**
 * The temporalities of the grouped points of a raw metric table as that mask. The catalog views
 * write it and the raw fallback reads it, so both name a point's temporality alike.
 */
export const METRIC_TEMPORALITIES_SQL = `groupBitOr(toUInt8(multiIf(AggregationTemporality = ${METRIC_TEMPORALITY_BITS.delta}, ${METRIC_TEMPORALITY_BITS.delta}, AggregationTemporality = ${METRIC_TEMPORALITY_BITS.cumulative}, ${METRIC_TEMPORALITY_BITS.cumulative}, 0)))`

/** The temporalities a mask holds; none for a gauge or an hour written before the column. */
export const metricTemporalities = (mask: number): ReadonlyArray<MetricTemporality> => [
	...(mask === METRIC_TEMPORALITY_BITS.delta || mask === BOTH ? (["delta"] as const) : []),
	...(mask === METRIC_TEMPORALITY_BITS.cumulative || mask === BOTH ? (["cumulative"] as const) : []),
]

const BOTH = 3
