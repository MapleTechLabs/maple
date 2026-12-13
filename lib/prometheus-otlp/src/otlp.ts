/**
 * Converts parsed Prometheus metric families into an OTLP/JSON
 * `ExportMetricsServiceRequest`.
 *
 * JSON shape, chosen to match `opentelemetry-proto`'s `with-serde` types:
 * - camelCase field names; oneofs flattened (`asDouble`, `gauge`/`sum`/`histogram`)
 * - `timeUnixNano`/`startTimeUnixNano` are strings (ns epochs exceed 2^53)
 * - histogram `count`/`bucketCounts` are JSON numbers, not the spec's strings
 * - attribute values as `{ "stringValue": "…" }`
 *
 * `apps/scraper/src/__fixtures__/otlp-export.json` pins that shape; consumers assert against it.
 */
import type { PromMetricFamily, PromSample } from "./parser"

export interface ScrapeOtlpContext {
	/** Resource attributes, emitted in insertion order. */
	readonly resource: Readonly<Record<string, string>>
	readonly scopeName: string
	/** `job` data-point attribute. */
	readonly job: string
	/** `instance` data-point attribute: host of the target URL. */
	readonly instance: string
	/** Extra labels configured on the target (parsed `labelsJson`). */
	readonly targetLabels: Readonly<Record<string, string>>
	readonly scrapeTimeMs: number
}

interface OtlpKeyValue {
	readonly key: string
	readonly value: { readonly stringValue: string }
}

/**
 * Every field is present and the value is nested, not flattened: the receiving serde type has
 * no defaults for an exemplar, and a point whose exemplar fails to decode is lost with it.
 */
interface OtlpExemplar {
	readonly filteredAttributes: ReadonlyArray<OtlpKeyValue>
	readonly timeUnixNano: string
	/** Lowercase hex, or empty when the exemplar names no span. */
	readonly spanId: string
	/** Lowercase hex, or empty when the exemplar names no trace. */
	readonly traceId: string
	readonly value: { readonly asDouble: number }
}

interface OtlpNumberDataPoint {
	readonly attributes: ReadonlyArray<OtlpKeyValue>
	readonly startTimeUnixNano: string
	readonly timeUnixNano: string
	readonly asDouble: number
	/** Absent when the sample has no exemplar. */
	readonly exemplars?: ReadonlyArray<OtlpExemplar>
}

interface OtlpHistogramDataPoint {
	readonly attributes: ReadonlyArray<OtlpKeyValue>
	readonly startTimeUnixNano: string
	readonly timeUnixNano: string
	readonly count: number
	readonly sum?: number
	readonly bucketCounts: ReadonlyArray<number>
	readonly explicitBounds: ReadonlyArray<number>
	/** The buckets' exemplars; absent when none has one. */
	readonly exemplars?: ReadonlyArray<OtlpExemplar>
}

export interface OtlpMetric {
	readonly name: string
	readonly description: string
	readonly unit: string
	readonly gauge?: { readonly dataPoints: ReadonlyArray<OtlpNumberDataPoint> }
	readonly sum?: {
		readonly dataPoints: ReadonlyArray<OtlpNumberDataPoint>
		readonly aggregationTemporality: number
		readonly isMonotonic: boolean
	}
	readonly histogram?: {
		readonly dataPoints: ReadonlyArray<OtlpHistogramDataPoint>
		readonly aggregationTemporality: number
	}
}

export interface OtlpExportRequest {
	readonly resourceMetrics: ReadonlyArray<{
		readonly resource: { readonly attributes: ReadonlyArray<OtlpKeyValue> }
		readonly scopeMetrics: ReadonlyArray<{
			readonly scope: { readonly name: string }
			readonly metrics: ReadonlyArray<OtlpMetric>
		}>
	}>
}

export interface ConvertedOtlp {
	/** Null when the scrape produced no representable data points. */
	readonly request: OtlpExportRequest | null
	readonly dataPointCounts: { readonly sum: number; readonly gauge: number; readonly histogram: number }
	/** Series dropped because a required component was non-finite or incomplete. */
	readonly droppedSeriesCount: number
}

/** Cumulative aggregation temporality (OTLP enum value). */
const CUMULATIVE = 2

/** OTLP "unknown start time": zero nanos. */
const EPOCH_NANO = "0"

/**
 * Epoch ms → ns string. Nanosecond epochs exceed `Number.MAX_SAFE_INTEGER`
 * (~9.0e15 < 1.7e18), so this must go through BigInt.
 */
export const toUnixNano = (epochMs: number): string => (BigInt(Math.round(epochMs)) * 1_000_000n).toString()

/**
 * Target labels first, then scraped labels, then system labels last — a
 * scrape-supplied `job`/`instance` must never override target attribution.
 */
const mergeAttributes = (
	ctx: ScrapeOtlpContext,
	sampleLabels: Readonly<Record<string, string>>,
): ReadonlyArray<OtlpKeyValue> => {
	const merged: Record<string, string> = {
		...ctx.targetLabels,
		...sampleLabels,
		job: ctx.job,
		instance: ctx.instance,
	} satisfies Record<string, string>
	return Object.entries(merged).map(([key, value]) => ({ key, value: { stringValue: value } }))
}

const TRACE_ID_RE = /^[0-9a-f]{32}$/i
const SPAN_ID_RE = /^[0-9a-f]{16}$/i

/** The last epoch millisecond whose nanoseconds fit OTLP's unsigned 64-bit `timeUnixNano`. */
const MAX_UNIX_NANO_MS = 18_446_744_073_709

/**
 * A sample's exemplar as an OTLP one. `trace_id` and `span_id` labels that are W3C ids become
 * the exemplar's ids, every other label a filtered attribute. An exemplar without a timestamp
 * takes its sample's, as Prometheus does; a non-finite value cannot travel in JSON.
 */
const toExemplars = (ctx: ScrapeOtlpContext, sample: PromSample): ReadonlyArray<OtlpExemplar> => {
	const exemplar = sample.exemplar
	if (exemplar === undefined || !Number.isFinite(exemplar.value)) return []
	// A time with no nanosecond form (its own, or one inherited from the sample) drops the exemplar alone.
	const timestampMs = exemplar.timestampMs ?? sample.timestampMs ?? ctx.scrapeTimeMs
	if (!(timestampMs >= 0 && timestampMs <= MAX_UNIX_NANO_MS)) return []
	const { trace_id: traceLabel = "", span_id: spanLabel = "" } = exemplar.labels
	const traceId = TRACE_ID_RE.test(traceLabel) ? traceLabel.toLowerCase() : ""
	const spanId = SPAN_ID_RE.test(spanLabel) ? spanLabel.toLowerCase() : ""
	const kept = Object.entries(exemplar.labels).filter(
		([key]) => !(key === "trace_id" && traceId !== "") && !(key === "span_id" && spanId !== ""),
	)
	return [
		{
			filteredAttributes: kept.map(([key, value]) => ({ key, value: { stringValue: value } })),
			timeUnixNano: toUnixNano(timestampMs),
			spanId,
			traceId,
			value: { asDouble: exemplar.value },
		},
	]
}

const withExemplars = (exemplars: ReadonlyArray<OtlpExemplar>) =>
	exemplars.length === 0 ? undefined : { exemplars }

const numberDataPoint = (ctx: ScrapeOtlpContext, sample: PromSample): OtlpNumberDataPoint => ({
	attributes: mergeAttributes(ctx, sample.labels),
	startTimeUnixNano: EPOCH_NANO,
	timeUnixNano: toUnixNano(sample.timestampMs ?? ctx.scrapeTimeMs),
	asDouble: sample.value,
	...withExemplars(toExemplars(ctx, sample)),
})

/** Stable fingerprint of a label set, excluding a component label. */
const seriesKey = (labels: Readonly<Record<string, string>>, exclude: string): string =>
	JSON.stringify(
		Object.keys(labels)
			.filter((key) => key !== exclude)
			.sort()
			.map((key) => [key, labels[key]]),
	)

const withoutLabel = (labels: Readonly<Record<string, string>>, name: string): Record<string, string> => {
	const { [name]: _, ...rest } = labels
	return rest
}

interface HistogramSeries {
	labels: Record<string, string>
	buckets: Array<{ le: number; cumulative: number }>
	exemplars: Array<OtlpExemplar>
	sum: number | null
	count: number | null
	timestampMs: number | null
}

interface ConversionState {
	readonly metrics: Array<OtlpMetric>
	counts: { sum: number; gauge: number; histogram: number }
	dropped: number
}

/** Group samples by exact sample name (counters may emit `X_total` under family `X`). */
const groupByName = (samples: ReadonlyArray<PromSample>): Map<string, Array<PromSample>> => {
	const groups = new Map<string, Array<PromSample>>()
	for (const sample of samples) {
		const group = groups.get(sample.name)
		if (group) group.push(sample)
		else groups.set(sample.name, [sample])
	}
	return groups
}

const convertNumberFamily = (
	family: PromMetricFamily,
	ctx: ScrapeOtlpContext,
	state: ConversionState,
	kind: "counter" | "gauge",
): void => {
	for (const [name, samples] of groupByName(family.samples)) {
		const dataPoints: Array<OtlpNumberDataPoint> = []
		for (const sample of samples) {
			// JSON cannot carry NaN/Infinity; drop non-finite points.
			if (!Number.isFinite(sample.value)) {
				state.dropped++
				continue
			}
			dataPoints.push(numberDataPoint(ctx, sample))
		}
		if (dataPoints.length === 0) continue
		if (kind === "counter") {
			state.metrics.push({
				name,
				description: family.help ?? "",
				unit: family.unit ?? "",
				sum: { dataPoints, aggregationTemporality: CUMULATIVE, isMonotonic: true },
			})
			state.counts.sum += dataPoints.length
		} else {
			state.metrics.push({
				name,
				description: family.help ?? "",
				unit: family.unit ?? "",
				gauge: { dataPoints },
			})
			state.counts.gauge += dataPoints.length
		}
	}
}

const convertHistogramFamily = (
	family: PromMetricFamily,
	ctx: ScrapeOtlpContext,
	state: ConversionState,
): void => {
	const series = new Map<string, HistogramSeries>()

	const seriesFor = (sample: PromSample): HistogramSeries => {
		const key = seriesKey(sample.labels, "le")
		let entry = series.get(key)
		if (!entry) {
			entry = {
				labels: withoutLabel(sample.labels, "le"),
				buckets: [],
				exemplars: [],
				sum: null,
				count: null,
				timestampMs: sample.timestampMs,
			}
			series.set(key, entry)
		}
		return entry
	}

	for (const sample of family.samples) {
		if (sample.name === `${family.name}_bucket`) {
			const le = sample.labels.le === "+Inf" ? Number.POSITIVE_INFINITY : Number(sample.labels.le)
			if (sample.labels.le === undefined || Number.isNaN(le) || !Number.isFinite(sample.value)) {
				state.dropped++
				continue
			}
			const entry = seriesFor(sample)
			entry.buckets.push({ le, cumulative: sample.value })
			entry.exemplars.push(...toExemplars(ctx, sample))
		} else if (sample.name === `${family.name}_sum`) {
			seriesFor(sample).sum = sample.value
		} else if (sample.name === `${family.name}_count`) {
			seriesFor(sample).count = sample.value
		}
		// A bare `family.name` sample inside a histogram family is malformed; ignore.
	}

	const dataPoints: Array<OtlpHistogramDataPoint> = []
	for (const entry of series.values()) {
		entry.buckets.sort((a, b) => a.le - b.le)

		const infBucket = entry.buckets.find((bucket) => bucket.le === Number.POSITIVE_INFINITY)
		const totalCount = entry.count ?? infBucket?.cumulative ?? null
		if (totalCount === null || !Number.isFinite(totalCount)) {
			state.dropped++
			continue
		}

		const finiteBuckets = entry.buckets.filter((bucket) => Number.isFinite(bucket.le))
		const explicitBounds = finiteBuckets.map((bucket) => bucket.le)

		// Prometheus buckets are cumulative; OTLP bucket_counts are per-bucket.
		// The +Inf bucket becomes the final entry, so
		// bucketCounts.length === explicitBounds.length + 1.
		const bucketCounts: Array<number> = []
		let previous = 0
		for (const bucket of finiteBuckets) {
			bucketCounts.push(Math.max(0, bucket.cumulative - previous))
			previous = bucket.cumulative
		}
		bucketCounts.push(Math.max(0, totalCount - previous))

		dataPoints.push({
			attributes: mergeAttributes(ctx, entry.labels),
			startTimeUnixNano: EPOCH_NANO,
			timeUnixNano: toUnixNano(entry.timestampMs ?? ctx.scrapeTimeMs),
			count: totalCount,
			...(entry.sum !== null && Number.isFinite(entry.sum) ? { sum: entry.sum } : undefined),
			bucketCounts,
			explicitBounds,
			...withExemplars(entry.exemplars),
		})
	}

	if (dataPoints.length > 0) {
		state.metrics.push({
			name: family.name,
			description: family.help ?? "",
			unit: family.unit ?? "",
			histogram: { dataPoints, aggregationTemporality: CUMULATIVE },
		})
		state.counts.histogram += dataPoints.length
	}
}

/**
 * Many OTLP backends drop Summary metrics, so summaries
 * degrade here: `_sum`/`_count` as cumulative sums, quantile series as a
 * gauge keeping the `quantile` attribute — same shape the contrib exporter
 * uses when summaries are unsupported.
 */
const convertSummaryFamily = (
	family: PromMetricFamily,
	ctx: ScrapeOtlpContext,
	state: ConversionState,
): void => {
	const sumPoints: Array<OtlpNumberDataPoint> = []
	const countPoints: Array<OtlpNumberDataPoint> = []
	const quantilePoints: Array<OtlpNumberDataPoint> = []

	for (const sample of family.samples) {
		if (!Number.isFinite(sample.value)) {
			// Includes NaN quantiles ("no observations yet").
			state.dropped++
			continue
		}
		const point = numberDataPoint(ctx, sample)
		if (sample.name === `${family.name}_sum`) sumPoints.push(point)
		else if (sample.name === `${family.name}_count`) countPoints.push(point)
		else quantilePoints.push(point)
	}

	if (sumPoints.length > 0) {
		state.metrics.push({
			name: `${family.name}_sum`,
			description: family.help ?? "",
			unit: family.unit ?? "",
			// Summary sums can decrease with negative observations.
			sum: { dataPoints: sumPoints, aggregationTemporality: CUMULATIVE, isMonotonic: false },
		})
		state.counts.sum += sumPoints.length
	}
	if (countPoints.length > 0) {
		state.metrics.push({
			name: `${family.name}_count`,
			description: family.help ?? "",
			unit: family.unit ?? "",
			sum: { dataPoints: countPoints, aggregationTemporality: CUMULATIVE, isMonotonic: true },
		})
		state.counts.sum += countPoints.length
	}
	if (quantilePoints.length > 0) {
		state.metrics.push({
			name: family.name,
			description: family.help ?? "",
			unit: family.unit ?? "",
			gauge: { dataPoints: quantilePoints },
		})
		state.counts.gauge += quantilePoints.length
	}
}

export const convertFamiliesToOtlp = (
	families: ReadonlyArray<PromMetricFamily>,
	ctx: ScrapeOtlpContext,
): ConvertedOtlp => {
	const state: ConversionState = {
		metrics: [],
		counts: { sum: 0, gauge: 0, histogram: 0 },
		dropped: 0,
	}

	for (const family of families) {
		switch (family.type) {
			case "counter":
				convertNumberFamily(family, ctx, state, "counter")
				break
			case "gauge":
			case "untyped":
				convertNumberFamily(family, ctx, state, "gauge")
				break
			case "histogram":
				convertHistogramFamily(family, ctx, state)
				break
			case "summary":
				convertSummaryFamily(family, ctx, state)
				break
		}
	}

	const request: OtlpExportRequest | null =
		state.metrics.length === 0
			? null
			: {
					resourceMetrics: [
						{
							resource: {
								attributes: Object.entries(ctx.resource).map(([key, value]) => ({
									key,
									value: { stringValue: value },
								})),
							},
							scopeMetrics: [{ scope: { name: ctx.scopeName }, metrics: state.metrics }],
						},
					],
				}

	return { request, dataPointCounts: state.counts, droppedSeriesCount: state.dropped }
}

/**
 * Data points carried by one metric. Exactly one aggregation is ever set by
 * {@link convertFamiliesToOtlp}, but summing is cheaper than proving it.
 */
const metricDataPointCount = (metric: OtlpMetric): number =>
	(metric.gauge?.dataPoints.length ?? 0) +
	(metric.sum?.dataPoints.length ?? 0) +
	(metric.histogram?.dataPoints.length ?? 0)

/** Total data points in an export request, across every resource and scope. */
export const countDataPoints = (request: OtlpExportRequest): number =>
	request.resourceMetrics.reduce(
		(total, resourceMetrics) =>
			total +
			resourceMetrics.scopeMetrics.reduce(
				(scopeTotal, scopeMetrics) =>
					scopeTotal +
					scopeMetrics.metrics.reduce((sum, metric) => sum + metricDataPointCount(metric), 0),
				0,
			),
		0,
	)

/**
 * A metric's data points plus a way to rebuild the metric around a slice of
 * them, keeping the aggregation shape (and a sum's `isMonotonic` /
 * temporality) intact. Going through this instead of casting a shared point
 * array is what keeps the three aggregations type-checked.
 */
interface MetricSlicer {
	readonly count: number
	/** The metric carrying only data points `[from, to)`. */
	readonly slice: (from: number, to: number) => OtlpMetric
}

const slicerFor = (metric: OtlpMetric): MetricSlicer => {
	const head = { name: metric.name, description: metric.description, unit: metric.unit }
	if (metric.gauge !== undefined) {
		const { dataPoints } = metric.gauge
		return {
			count: dataPoints.length,
			slice: (from, to) => ({ ...head, gauge: { dataPoints: dataPoints.slice(from, to) } }),
		}
	}
	if (metric.sum !== undefined) {
		const { dataPoints, ...rest } = metric.sum
		return {
			count: dataPoints.length,
			slice: (from, to) => ({ ...head, sum: { ...rest, dataPoints: dataPoints.slice(from, to) } }),
		}
	}
	if (metric.histogram !== undefined) {
		const { dataPoints, ...rest } = metric.histogram
		return {
			count: dataPoints.length,
			slice: (from, to) => ({
				...head,
				histogram: { ...rest, dataPoints: dataPoints.slice(from, to) },
			}),
		}
	}
	return { count: 0, slice: () => metric }
}

/** One export request carrying every input's resources, in order. */
export const mergeExportRequests = (requests: ReadonlyArray<OtlpExportRequest>): OtlpExportRequest => ({
	resourceMetrics: requests.flatMap((request) => request.resourceMetrics),
})

type ResourceMetrics = OtlpExportRequest["resourceMetrics"][number]

/**
 * Split an export request into requests of at most `maxDataPoints` data points
 * each, so no single POST can exceed a receiver's body limit. A receiver that
 * rejects an oversized body whole loses the entire scrape.
 *
 * Splitting happens at the data-point level, not the metric level: one
 * Prometheus family fans out to a series per shard per table, so a single
 * metric can exceed the budget on its own. A metric may therefore appear in
 * several chunks carrying disjoint data points, which is valid OTLP. Chunks
 * pack across resources and scopes, repeating each one they carry points of,
 * so a request merged from many small scrapes still fills every chunk.
 */
export const splitExportRequest = (
	request: OtlpExportRequest,
	maxDataPoints: number,
): ReadonlyArray<OtlpExportRequest> => {
	if (!Number.isFinite(maxDataPoints) || maxDataPoints <= 0) return [request]
	if (countDataPoints(request) <= maxDataPoints) return [request]

	const chunks: Array<OtlpExportRequest> = []
	let chunk: Array<ResourceMetrics> = []
	let batched = 0
	const flush = () => {
		if (chunk.length > 0) chunks.push({ resourceMetrics: chunk })
		chunk = []
		batched = 0
	}

	for (const resourceMetrics of request.resourceMetrics) {
		for (const scopeMetrics of resourceMetrics.scopeMetrics) {
			let metrics: Array<OtlpMetric> = []
			const close = () => {
				if (metrics.length === 0) return
				chunk.push({
					resource: resourceMetrics.resource,
					scopeMetrics: [{ scope: scopeMetrics.scope, metrics }],
				})
				metrics = []
			}

			for (const metric of scopeMetrics.metrics) {
				const slicer = slicerFor(metric)
				let offset = 0
				while (offset < slicer.count) {
					const take = Math.min(maxDataPoints - batched, slicer.count - offset)
					metrics.push(slicer.slice(offset, offset + take))
					batched += take
					offset += take
					if (batched >= maxDataPoints) {
						close()
						flush()
					}
				}
			}
			close()
		}
	}
	flush()
	return chunks
}

const utf8 = new TextEncoder()

/**
 * Split and serialize an export request into OTLP/JSON bodies of at most
 * `maxDataPoints` points and, where a single point allows, `maxBytes` bytes.
 * A chunk over the byte budget is re-split at the point count its measured
 * size implies, so the common case serializes each point once.
 */
export const encodeExportRequestChunks = (
	request: OtlpExportRequest,
	options: { readonly maxDataPoints: number; readonly maxBytes: number },
): ReadonlyArray<Uint8Array> =>
	splitExportRequest(request, options.maxDataPoints).flatMap((chunk) => {
		const body = utf8.encode(JSON.stringify(chunk))
		const points = countDataPoints(chunk)
		if (body.byteLength <= options.maxBytes || points <= 1) return [body]
		// 10% under the measured ratio, so attribute-heavy slices rarely need a third pass.
		const fit = Math.max(
			1,
			Math.min(points - 1, Math.floor((points * options.maxBytes * 0.9) / body.byteLength)),
		)
		return encodeExportRequestChunks(chunk, { maxDataPoints: fit, maxBytes: options.maxBytes })
	})
