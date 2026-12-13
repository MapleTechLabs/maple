import { ceil, sin } from "@maple/math"
import type { MetricDistributionRow, MetricExemplarRow } from "@maple/domain/http"
import { Number as Num, DateTime, Array as Arr, String as Str } from "effect"
import type { MetricRow } from "../pages/metrics/shared"

// `/lab/metric-exemplars`: one hour of `http.server.request.duration` from `checkout-api`, written
// by hand. Requests take about 60 ms until a slow dependency at 0:38 pushes a slice of them past a
// second for six minutes; the exemplars and the bucket counts tell the same story.

export const EXEMPLARS_METRIC = "http.server.request.duration"
export const EXEMPLARS_NOW = Date.UTC(2026, 10, 22, 15, 0)
const START = Num.subtract(EXEMPLARS_NOW, Num.multiply(60, 60_000))
const MINUTES = 60

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms))
const minuteAt = (index: number) => Num.sum(START, Num.multiply(index, 60_000))

/** Minutes 38 to 43 carry the slow dependency. */
/** How far the slow dependency has taken hold: it builds from 0:36, holds 0:38 to 0:43, then drains. */
const SEVERITY = new Map([
	[36, 0.15],
	[37, 0.55],
	[44, 0.45],
	[45, 0.1],
])
const severity = (index: number) => (index >= 38 && index <= 43 ? 1 : (SEVERITY.get(index) ?? 0))
const blend = (index: number, calm: number, slow: number) =>
	Num.sum(calm, Num.multiply(Num.subtract(slow, calm), severity(index)))

export const EXEMPLARS_CATALOG: ReadonlyArray<MetricRow> = [
	{
		metricName: EXEMPLARS_METRIC,
		metricType: "histogram",
		serviceName: "checkout-api",
		metricDescription: "Duration of HTTP server requests.",
		metricUnit: "s",
		dataPointCount: 14_220,
		firstSeen: "2026-11-21 09:12:00",
		lastSeen: "2026-11-22 15:00:00",
		isMonotonic: false,
	},
]

/** A small deterministic wobble, so the line is not a ruler. */
const wobble = (index: number, salt: number) =>
	Num.sum(
		Num.multiply(
			Num.divideUnsafe(
				Num.increment(sin(Num.sum(Num.multiply(index, 12.9898), Num.multiply(salt, 78.233)))),
				2,
			),
			0.3,
		),
		0.85,
	)

/** The p95 line the chart reads for the default `p95` aggregation. */
export const EXEMPLARS_TIMESERIES: ReadonlyArray<Readonly<Record<string, string | number>>> = Arr.makeBy(
	MINUTES,
	(index) => ({
		bucket: iso(minuteAt(index)),
		A: blend(index, Num.multiply(0.118, wobble(index, 2)), Num.multiply(1.42, wobble(index, 1))),
	}),
)

/** A deterministic hex id of `length` characters. */
const hex = (seed: number, length: number) =>
	Str.slice(
		0,
		length,
	)(
		Arr.join(
			Arr.makeBy(ceil(Num.divideUnsafe(length, 8)), (i) =>
				Str.padStart(
					8,
					"0",
				)((Num.sum(Num.multiply(seed, 2654435761), Num.multiply(i, 40503)) >>> 0).toString(16)),
			),
			"",
		),
	)

/** Each minute's three highest values, slow minutes and the rest. */
const SLOW_TOP = [2.31, 1.64, 0.91]
const FAST_TOP = [0.142, 0.081, 0.047]

const SERVICES = ["checkout-api", "checkout-api", "payments-worker"]

/** The three highest exemplars of each minute, as the query returns them: highest first overall. */
export const EXEMPLARS_ROWS: ReadonlyArray<MetricExemplarRow> = Arr.sort(
	Arr.flatMap(
		Arr.makeBy(MINUTES, (index) => index),
		(index) =>
			Arr.makeBy(3, (rank): MetricExemplarRow => {
				const seed = Num.increment(Num.sum(Num.multiply(index, 3), rank))
				const value = blend(
					index,
					Num.multiply(FAST_TOP[rank] ?? 0, wobble(index, Num.sum(rank, 3))),
					Num.multiply(SLOW_TOP[rank] ?? 0, wobble(index, rank)),
				)
				return {
					bucket: iso(minuteAt(index)),
					timestamp: iso(
						Num.sum(minuteAt(index), Num.multiply(Num.sum(7, Num.multiply(rank, 17)), 1000)),
					),
					value,
					traceId: hex(seed, 32),
					spanId: hex(Num.sum(seed, 7919), 16),
					serviceName: SERVICES[rank] ?? "checkout-api",
				}
			}),
	),
	(a: MetricExemplarRow, b: MetricExemplarRow) => (a.value > b.value ? -1 : a.value < b.value ? 1 : 0),
)

/** The OTel SDK default bounds, in seconds. */
const BOUNDS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5]

/** Requests per bucket per minute: a hump around 50 ms, and in the slow minutes a second one past a second. */
const countAt = (index: number, bucket: number): number => {
	const fast = [4, 22, 160, 410, 290, 120, 38, 6, 1, 0, 0, 0, 0][bucket] ?? 0
	const slow = Num.multiply(severity(index), [0, 0, 0, 0, 0, 0, 2, 9, 31, 58, 44, 4, 0][bucket] ?? 0)
	return Num.round(
		Num.sum(
			Num.multiply(fast, wobble(index, Num.sum(bucket, 11))),
			Num.multiply(slow, wobble(index, Num.sum(bucket, 23))),
		),
		0,
	)
}

export const EXEMPLARS_DISTRIBUTION: ReadonlyArray<MetricDistributionRow> = Arr.flatMap(
	Arr.makeBy(MINUTES, (index) => index),
	(index) =>
		Arr.filter(
			Arr.makeBy(Num.increment(BOUNDS.length), (bucket) => ({
				bucket: iso(minuteAt(index)),
				lowerBound: bucket === 0 ? null : (BOUNDS[Num.decrement(bucket)] ?? null),
				upperBound: BOUNDS[bucket] ?? null,
				count: countAt(index, bucket),
			})),
			(row) => row.count > 0,
		),
)
