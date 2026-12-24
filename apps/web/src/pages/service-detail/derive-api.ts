import { parseBucketMs } from "@maple/ui/lib/format"
import type { ApiBucket, ApiTotals, Endpoint, StatusRow } from "./data"
import { Number as Num, DateTime, Array as Arr, String as Str, Option, Order } from "effect"

// Pure halves of the API tab: status mix, KPI figures, the responses chart, the non-2xx breakdown,
// the table filters and the drawer's latency distribution.

/** The counters a status mix is read from (an endpoint, a bucket or the totals). */
type StatusCounts = Readonly<{
	httpStatusCount: number
	http4xxCount: number
	http5xxCount: number
}>

export type StatusMix = Readonly<{ ok: number; client: number; server: number }>

/** Shares of 2xx (everything below 400), 4xx and 5xx; `null` when no span carried a status code. */
export const statusMix = (counts: StatusCounts): StatusMix | null =>
	counts.httpStatusCount <= 0
		? null
		: {
				client: Num.divideUnsafe(counts.http4xxCount, counts.httpStatusCount),
				server: Num.divideUnsafe(counts.http5xxCount, counts.httpStatusCount),
				ok: Num.ReducerMax.combine(
					0,
					Num.subtract(
						1,
						Num.divideUnsafe(
							Num.sum(counts.http4xxCount, counts.http5xxCount),
							counts.httpStatusCount,
						),
					),
				),
			}

/** Rows sealed before the status counters existed read as unknown, not as "no errors". */
export const knownStatusMix = (
	counts: StatusCounts & Readonly<{ httpClassifiedSpanCount: number }>,
): StatusMix | null => (counts.httpClassifiedSpanCount <= 0 ? null : statusMix(counts))

/** Bytes are exact counts of stored spans; the sampling weight scales them like the request rate. */
const samplingScale = (totals: Readonly<{ spanCount: number; estimatedSpanCount: number }>) =>
	totals.spanCount > 0 ? Num.divideUnsafe(totals.estimatedSpanCount, totals.spanCount) : 1

export type ApiKpis = Readonly<{
	requestsPerSecond: number
	totalRequests: number
	mix: StatusMix | null
	p95DurationMs: number
	/** p95 against the previous window of the same length, as a fraction; `null` without one. */
	p95Change: number | null
	bytesPerSecond: number | null
	avgBodyBytes: number | null
}>

export const apiKpis = (totals: ApiTotals, previous: ApiTotals | null, seconds: number): ApiKpis => ({
	requestsPerSecond: seconds > 0 ? Num.divideUnsafe(totals.estimatedSpanCount, seconds) : 0,
	totalRequests: totals.estimatedSpanCount,
	mix: knownStatusMix(totals),
	p95DurationMs: totals.p95DurationMs,
	p95Change:
		previous === null || previous.p95DurationMs <= 0 || previous.spanCount === 0
			? null
			: Num.divideUnsafe(
					Num.subtract(totals.p95DurationMs, previous.p95DurationMs),
					previous.p95DurationMs,
				),
	bytesPerSecond:
		totals.requestBodyCount === 0 || seconds <= 0
			? null
			: Num.divideUnsafe(Num.multiply(totals.requestBodyBytes, samplingScale(totals)), seconds),
	avgBodyBytes:
		totals.requestBodyCount === 0
			? null
			: Num.divideUnsafe(totals.requestBodyBytes, totals.requestBodyCount),
})

/** The selected window in epoch ms, so axes span all of it and not just the buckets with data. */
export type WindowMs = Readonly<{ startMs: number; endMs: number }>

/**
 * The axis every bucket of the window sits on, a bucket apart. Anchored on a returned bucket so
 * the slots line up with the warehouse's own grid; the warehouse leaves out buckets without
 * traffic, so series are laid on this axis and zero-filled.
 */
export const bucketAxis = (
	buckets: ReadonlyArray<ApiBucket>,
	bucketSeconds: number,
	window: WindowMs,
): ReadonlyArray<number> => {
	const step = Num.multiply(Num.ReducerMax.combine(1, bucketSeconds), 1000)
	const anchor = Arr.reduce<ApiBucket, number | null>(
		buckets,
		null,
		(found, bucket) => found ?? parseBucketMs(bucket.bucket),
	)
	const origin = anchor ?? Num.multiply(Math.floor(Num.divideUnsafe(window.startMs, step)), step)
	// The first slot at or before the window start, the last one starting before its end.
	const first = Num.subtract(
		origin,
		Num.multiply(Math.ceil(Num.divideUnsafe(Num.subtract(origin, window.startMs), step)), step),
	)
	const count = Num.ReducerMax.combine(
		0,
		Math.ceil(Num.divideUnsafe(Num.subtract(window.endMs, first), step)),
	)
	return Array.from({ length: count }, (_, index) => Num.sum(first, Num.multiply(index, step)))
}

/**
 * `build` kept per buckets array and window: a page re-render (a chart hover) hands the chart the
 * same rows, so its spec and encoding are reused instead of rebuilt.
 */
export const perBuckets = <A>(
	build: (buckets: ReadonlyArray<ApiBucket>, bucketSeconds: number, window: WindowMs) => A,
) => {
	const cache = new WeakMap<ReadonlyArray<ApiBucket>, Readonly<{ key: string; value: A }>>()
	return (buckets: ReadonlyArray<ApiBucket>, bucketSeconds: number, window: WindowMs): A => {
		const key = `${bucketSeconds}|${window.startMs}|${window.endMs}`
		const known = cache.get(buckets)
		if (known?.key === key) return known.value
		const value = build(buckets, bucketSeconds, window)
		cache.set(buckets, { key, value })
		return value
	}
}

/** `value` of each bucket on the axis, summed per slot, 0 where the read had none. */
export const onAxis = (
	axis: ReadonlyArray<number>,
	buckets: ReadonlyArray<ApiBucket>,
	value: (bucket: ApiBucket) => number,
): ReadonlyArray<number> => {
	const sums = Arr.reduce(buckets, new Map<number, number>(), (acc, bucket) => {
		const ms = parseBucketMs(bucket.bucket)
		return ms === null ? acc : acc.set(ms, Num.sum(acc.get(ms) ?? 0, value(bucket)))
	})
	return Arr.map(axis, (time) => sums.get(time) ?? 0)
}

/** One series per KPI tile across the window; a silent bucket reads 0, not a gap. */
export const kpiSparks = (buckets: ReadonlyArray<ApiBucket>, bucketSeconds: number, window: WindowMs) => {
	const axis = bucketAxis(buckets, bucketSeconds, window)
	const perSecond = Num.ReducerMax.combine(1, bucketSeconds)
	return {
		requests: onAxis(axis, buckets, (bucket) => Num.divideUnsafe(bucket.estimatedSpanCount, perSecond)),
		client: onAxis(axis, buckets, (bucket) => statusMix(bucket)?.client ?? 0),
		server: onAxis(axis, buckets, (bucket) => statusMix(bucket)?.server ?? 0),
		p95: onAxis(axis, buckets, (bucket) => bucket.p95DurationMs),
		bytes: onAxis(axis, buckets, (bucket) => Num.divideUnsafe(bucket.requestBodyBytes, perSecond)),
	}
}

export const STATUS_CLASSES = ["2xx", "4xx", "5xx", "unknown"] as const
export type StatusClass = (typeof STATUS_CLASSES)[number]

/**
 * The responses chart's long rows: each bucket's request rate split by status class. A bucket
 * sealed before the status counters existed is all "unknown", never 2xx.
 */
export const responseRows = (buckets: ReadonlyArray<ApiBucket>, bucketSeconds: number, window: WindowMs) => {
	const byTime = new Map(
		Arr.flatMap(buckets, (bucket) => {
			const ms = parseBucketMs(bucket.bucket)
			return ms === null ? [] : [[ms, bucket] as const]
		}),
	)
	// Every slot of the window gets rows, so the x axis spans the window and quiet buckets read 0.
	return Arr.flatMap(bucketAxis(buckets, bucketSeconds, window), (ms) => {
		const iso = DateTime.formatIso(DateTime.makeUnsafe(ms))
		const bucket = byTime.get(ms)
		if (bucket === undefined)
			return [
				{ bucket: iso, attributeValue: "2xx", value: 0 },
				{ bucket: iso, attributeValue: "4xx", value: 0 },
				{ bucket: iso, attributeValue: "5xx", value: 0 },
			]
		const rate = Num.divideUnsafe(bucket.estimatedSpanCount, Num.ReducerMax.combine(1, bucketSeconds))
		const mix = knownStatusMix(bucket)
		if (mix === null) return [{ bucket: iso, attributeValue: "unknown", value: rate }]
		return [
			{ bucket: iso, attributeValue: "2xx", value: Num.multiply(rate, mix.ok) },
			{ bucket: iso, attributeValue: "4xx", value: Num.multiply(rate, mix.client) },
			{ bucket: iso, attributeValue: "5xx", value: Num.multiply(rate, mix.server) },
		]
	})
}

/** Whether any bucket's status mix is unknown, so the chart legend names the grey band. */
export const hasUnknownBuckets = (buckets: ReadonlyArray<ApiBucket>) =>
	Arr.some(buckets, (bucket) => knownStatusMix(bucket) === null && bucket.estimatedSpanCount > 0)

/** Status-code reason phrases the breakdown names; unknown codes print bare. */
const REASON_PHRASES = new Map<string, string>([
	["400", "Bad Request"],
	["401", "Unauthorized"],
	["402", "Payment Required"],
	["403", "Forbidden"],
	["404", "Not Found"],
	["405", "Method Not Allowed"],
	["408", "Request Timeout"],
	["409", "Conflict"],
	["410", "Gone"],
	["413", "Content Too Large"],
	["415", "Unsupported Media Type"],
	["422", "Unprocessable Content"],
	["429", "Too Many Requests"],
	["499", "Client Closed Request"],
	["500", "Internal Server Error"],
	["501", "Not Implemented"],
	["502", "Bad Gateway"],
	["503", "Service Unavailable"],
	["504", "Gateway Timeout"],
])

export const reasonPhrase = (code: string): string => REASON_PHRASES.get(code) ?? ""

export const isServerError = (code: string) => Str.startsWith("5")(code)

/** Codes 400 and up; 1xx-3xx are what the breakdown leaves out. */
const isNonOk = (code: string) => Number(code) >= 400

type Ranked = ReadonlyArray<Readonly<{ name: string; count: number }>>

const ranked = (counts: ReadonlyMap<string, number>): Ranked =>
	Arr.sort(
		Arr.map([...counts], ([name, count]) => ({ name, count })),
		byCountDesc,
	)

const byCountDesc = Order.flip(
	Order.mapInput(Order.Number, (entry: { readonly count: number }) => entry.count),
)

const add = (map: Map<string, number>, key: string, count: number) =>
	map.set(key, Num.sum(map.get(key) ?? 0, count))

export type StatusCodeSummary = Readonly<{
	code: string
	count: number
	/** Share of every non-2xx response in the window. */
	share: number
	/** `error.type` values, most frequent first; empty values dropped. */
	errorTypes: Ranked
	/** Endpoints answering with this code, most frequent first. */
	routes: Ranked
}>

/** The non-2xx responses by status code, busiest first. */
export const statusCodeSummaries = (rows: ReadonlyArray<StatusRow>): ReadonlyArray<StatusCodeSummary> => {
	const groups = Arr.reduce(
		Arr.filter(rows, (row) => isNonOk(row.httpStatusCode)),
		new Map<string, { count: number; errorTypes: Map<string, number>; routes: Map<string, number> }>(),
		(acc, row) => {
			const entry = acc.get(row.httpStatusCode) ?? {
				count: 0,
				errorTypes: new Map<string, number>(),
				routes: new Map<string, number>(),
			}
			entry.count = Num.sum(entry.count, row.estimatedSpanCount)
			if (row.errorType !== "") add(entry.errorTypes, row.errorType, row.estimatedSpanCount)
			add(entry.routes, row.spanName, row.estimatedSpanCount)
			return acc.set(row.httpStatusCode, entry)
		},
	)
	const total = Arr.reduce([...groups.values()], 0, (sum, entry) => Num.sum(sum, entry.count))
	return Arr.sort(
		Arr.map([...groups], ([code, entry]) => ({
			code,
			count: entry.count,
			share: total > 0 ? Num.divideUnsafe(entry.count, total) : 0,
			errorTypes: ranked(entry.errorTypes),
			routes: ranked(entry.routes),
		})),
		byCountDesc,
	)
}

/** The busiest codes, the last giving way to the busiest 5xx when none made it: failures stay in sight. */
export const leadingCodes = <A>(codes: ReadonlyArray<A>, codeOf: (code: A) => string, shown = 4) => {
	const leading = Arr.take(codes, shown)
	return Arr.some(leading, (code) => isServerError(codeOf(code)))
		? leading
		: Option.match(
				Arr.findFirst(codes, (code) => isServerError(codeOf(code))),
				{
					onNone: () => leading,
					onSome: (server) => [...Arr.take(codes, Num.decrement(shown)), server],
				},
			)
}

/** Every status code of one endpoint (2xx included), busiest first, with its share of the endpoint. */
export const endpointStatusCodes = (rows: ReadonlyArray<StatusRow>, spanName: string) => {
	const counts = Arr.reduce(
		Arr.filter(rows, (row) => row.spanName === spanName),
		new Map<string, number>(),
		(acc, row) => add(acc, row.httpStatusCode, row.estimatedSpanCount),
	)
	const total = Arr.reduce([...counts.values()], 0, (sum, count) => Num.sum(sum, count))
	return Arr.map(ranked(counts), (entry) => ({
		...entry,
		share: total > 0 ? Num.divideUnsafe(entry.count, total) : 0,
	}))
}

/** "/v1/traces, /v1/logs +3": the leading routes of a code, by their path only. */
export const routeList = (routes: Ranked, shown = 2): string => {
	// GET and POST of one path read the same once the method is dropped: list each path once.
	const all = [
		...new Set(
			Arr.map(routes, (route) =>
				Str.slice(
					Option.match(Str.indexOf(" ")(route.name), {
						onNone: () => 0,
						onSome: (space) => Num.increment(space),
					}),
				)(route.name),
			),
		),
	]
	const paths = all.slice(0, shown)
	const rest = Num.subtract(all.length, shown)
	return rest > 0 ? `${Arr.join(paths, ", ")} +${rest}` : Arr.join(paths, ", ")
}

export const ENDPOINT_FILTERS = ["all", "rejecting", "slow"] as const
export type EndpointFilter = (typeof ENDPOINT_FILTERS)[number]

/** A response share above this marks an endpoint as rejecting. */
export const REJECTING_SHARE = 0.05
/** A p95 above this marks an endpoint as slow. */
export const SLOW_P95_MS = 100

export const ENDPOINT_FILTER_LABELS = {
	all: "All",
	rejecting: "Rejecting > 5%",
	slow: "p95 > 100ms",
} as const satisfies Record<EndpointFilter, string>

/**
 * An endpoint's 5xx share; rows older than the status counters fall back to their Error-status
 * share, which for server spans is the 5xx share by convention.
 */
export const serverShare = (endpoint: Endpoint): number =>
	knownStatusMix(endpoint)?.server ?? endpoint.errorRate

export const matchesFilter = (endpoint: Endpoint, filter: EndpointFilter, query: string): boolean => {
	const needle = Str.toLowerCase(Str.trim(query))
	if (needle !== "" && !Str.includes(needle)(Str.toLowerCase(endpoint.spanName))) return false
	switch (filter) {
		case "all":
			return true
		case "rejecting":
			return Num.sum(knownStatusMix(endpoint)?.client ?? 0, serverShare(endpoint)) > REJECTING_SHARE
		case "slow":
			return endpoint.p95DurationMs > SLOW_P95_MS
	}
}

/** The endpoint the "slowest" badge marks: the worst p95, when it is past the slow line. */
export const slowestEndpoint = (endpoints: ReadonlyArray<Endpoint>): string | null => {
	const worst = Arr.reduce<Endpoint, Endpoint | null>(endpoints, null, (acc, endpoint) =>
		acc === null || endpoint.p95DurationMs > acc.p95DurationMs ? endpoint : acc,
	)
	return worst !== null && worst.p95DurationMs > SLOW_P95_MS ? worst.spanName : null
}

export type HistogramBin = Readonly<{
	fromMs: number
	toMs: number
	/** Share of requests in the bin, 0-1. */
	share: number
	/** Which percentile band the bin's upper edge falls in, for its colour. */
	band: "p50" | "p95" | "p99"
}>

const HISTOGRAM_BINS = 10
const MIN_LATENCY_MS = 0.01

/**
 * The latency distribution from a few quantiles: log-spaced bins between the lowest and highest
 * quantile, each holding the probability mass the piecewise-linear (in log time) CDF puts in it.
 */
export const latencyHistogram = (
	levels: ReadonlyArray<number>,
	valuesMs: ReadonlyArray<number>,
): ReadonlyArray<HistogramBin> => {
	// t-digest quantiles can dip out of order; a running max keeps the CDF monotone.
	const points = Arr.reduce<{ level: number; ms: number }, Array<{ level: number; ms: number }>>(
		Arr.filter(
			Arr.map(levels, (level, index) => ({
				level,
				ms: Num.ReducerMax.combine(MIN_LATENCY_MS, valuesMs[index] ?? 0),
			})),
			(point) => Number.isFinite(point.ms),
		),
		[],
		(acc, point) => [
			...acc,
			{
				level: point.level,
				ms: Num.ReducerMax.combine(point.ms, acc[Num.decrement(acc.length)]?.ms ?? 0),
			},
		],
	)
	const first = points[0]
	const last = points[Num.decrement(points.length)]
	if (first === undefined || last === undefined || last.ms <= first.ms) return []
	const logOf = (ms: number) => Math.log10(Num.ReducerMax.combine(MIN_LATENCY_MS, ms))
	const cdf = (ms: number): number => {
		const x = logOf(ms)
		if (x <= logOf(first.ms)) return first.level
		if (x >= logOf(last.ms)) return last.level
		const upper = Arr.findFirstIndex(points, (point) => logOf(point.ms) >= x)
		if (Option.isNone(upper)) return last.level
		const hi = points[upper.value]
		const lo = points[Num.decrement(upper.value)]
		if (hi === undefined || lo === undefined) return last.level
		const span = Num.subtract(logOf(hi.ms), logOf(lo.ms))
		return span <= 0
			? hi.level
			: Num.sum(
					lo.level,
					Num.multiply(
						Num.divideUnsafe(Num.subtract(x, logOf(lo.ms)), span),
						Num.subtract(hi.level, lo.level),
					),
				)
	}
	const quantileAt = (level: number) =>
		Option.match(
			Arr.findFirst(points, (point) => point.level >= level),
			{ onNone: () => last.ms, onSome: (point) => point.ms },
		)
	const p95 = quantileAt(0.95)
	const p99 = quantileAt(0.99)
	const step = Num.divideUnsafe(Num.subtract(logOf(last.ms), logOf(first.ms)), HISTOGRAM_BINS)
	const mass = Num.subtract(last.level, first.level)
	return Array.from({ length: HISTOGRAM_BINS }, (_, index) => {
		const fromMs = 10 ** Num.sum(logOf(first.ms), Num.multiply(step, index))
		const toMs = 10 ** Num.sum(logOf(first.ms), Num.multiply(step, Num.increment(index)))
		return {
			fromMs,
			toMs,
			share: mass > 0 ? Num.divideUnsafe(Num.subtract(cdf(toMs), cdf(fromMs)), mass) : 0,
			band: toMs <= p95 ? "p50" : toMs <= p99 ? "p95" : "p99",
		}
	})
}
