import type { McpToolRegistrar } from "./types"
import { McpInvalidInputError } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { MCP_SEARCH_MAX_HOURS } from "../lib/time"
import { formatNumber, formatPercent, toSecondTimestamp, untrustedName } from "../lib/format"
import * as P from "../lib/params"
import { doc, type DocBlock } from "../lib/tool-doc"
import { Effect, Number as Num, Option, Schema, Array as Arr } from "effect"
import { MetricType } from "@maple/domain/query-engine"
import type { GetMetricDistributionOutput } from "@maple/mcp-outputs"
import { computeBucketSecondsForRange, parseWarehouseDateTime } from "@maple/query-engine"
import { metricDistribution } from "@maple/query-engine/observability"

const TOOL = "get_metric_distribution"
const WINDOW = P.timeWindow({ defaultHours: 1, maxHours: MCP_SEARCH_MAX_HOURS })
/** Explicit layouts rarely pass a few dozen buckets; the cap bounds a pathological one. */
const MAX_BUCKETS = 200
const MAX_TIME_BUCKETS = 60

type Output = typeof GetMetricDistributionOutput.Type
type Bucket = Output["buckets"][number]

const formatValue = (value: number): string =>
	Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(6)))

/** A metric that declares no unit, or the dimensionless `1`, has nothing to print after a bound. */
const hasUnit = (unit: string): boolean => unit !== "" && unit !== "1"

/** " s" after a value. */
const unitSuffix = (unit: string): string => (hasUnit(unit) ? ` ${unit}` : "")

/** " (s)" after a column name. */
const unitHeader = (unit: string): string => (hasUnit(unit) ? ` (${unit})` : "")

/** `(0.1, 0.25]`, `<= 0.005` for the open lowest bucket, `> 10` for the unbounded last one. */
const rangeLabel = (
	bucket: Pick<Bucket, "lowerBound" | "upperBound">,
	metricType: Output["metricType"],
): string => {
	const { lowerBound, upperBound } = bucket
	if (lowerBound === null) return upperBound === null ? "any value" : `<= ${formatValue(upperBound)}`
	if (upperBound === null) return `> ${formatValue(lowerBound)}`
	if (lowerBound === upperBound) return formatValue(lowerBound)
	// OTel buckets magnitudes as (a, b], so a negative exponential range mirrors to [-b, -a).
	return metricType === "exponential_histogram" && upperBound < 0
		? `[${formatValue(lowerBound)}, ${formatValue(upperBound)})`
		: `(${formatValue(lowerBound)}, ${formatValue(upperBound)}]`
}

type Edge = Pick<Bucket, "lowerBound" | "upperBound" | "cumulativeShare">

/** Where a share of the observations ends: the first bucket the running share reaches it in. */
const edgeBucket = (buckets: ReadonlyArray<Edge>, share: number): Option.Option<Edge> =>
	Arr.findFirst(buckets, (bucket) => bucket.cumulativeShare >= share)

/** The edge as a sentence part: "at or below 0.25 s". */
const edgeText = (
	buckets: ReadonlyArray<Edge>,
	share: number,
	output: Pick<Output, "metricType" | "unit">,
): string =>
	Option.match(edgeBucket(buckets, share), {
		onNone: () => "above the listed buckets",
		onSome: (bucket) =>
			bucket.upperBound === null
				? `only in the unbounded last bucket (${rangeLabel(bucket, output.metricType)}${unitSuffix(output.unit)})`
				: `at or below ${formatValue(bucket.upperBound)}${unitSuffix(output.unit)}`,
	})

/** The edge as a table cell under a column that names the unit: "<= 0.25". */
const edgeCell = (buckets: ReadonlyArray<Edge>, share: number, metricType: Output["metricType"]): string =>
	Option.match(edgeBucket(buckets, share), {
		onNone: () => "-",
		onSome: (bucket) =>
			bucket.upperBound === null
				? `${rangeLabel(bucket, metricType)} (unbounded)`
				: `<= ${formatValue(bucket.upperBound)}`,
	})

/** Counts with their share of `total` and the running share, in the order given. */
const withShares = <A extends { readonly count: number }>(
	buckets: ReadonlyArray<A>,
	total: number,
): Array<A & { readonly share: number; readonly cumulativeShare: number }> =>
	Arr.mapAccum(buckets, 0, (running, bucket) => {
		const next = Num.sum(running, bucket.count)
		return [
			next,
			{
				...bucket,
				share: total > 0 ? Num.divideUnsafe(bucket.count, total) : 0,
				cumulativeShare: total > 0 ? Num.divideUnsafe(next, total) : 0,
			},
		] as const
	})[1]

/** Ranges ascend by upper bound; one starting below the previous upper bound is another layout's. */
const overlaps = (buckets: ReadonlyArray<Pick<Bucket, "lowerBound" | "upperBound">>): boolean =>
	Arr.some(buckets, (bucket, index) => {
		const previous = buckets[Num.decrement(index)]
		return (
			previous !== undefined &&
			(bucket.lowerBound ?? Number.NEGATIVE_INFINITY) <
				(previous.upperBound ?? Number.POSITIVE_INFINITY)
		)
	})

export function registerGetMetricDistributionTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "Get Metric Distribution",
		description:
			"Where a histogram metric's observations sit: its bucket ranges with the count, share and running share of observations in each, " +
			"merged across every series the filters select, for the whole window. Bounds are in the metric's declared unit, which the result names. " +
			"Use it to see where the latency mass is, whether there are two modes, or how much lands in the unbounded last bucket; over_time=true adds the same per time bucket (the heatmap). " +
			"Reads histogram and exponential_histogram metrics (exponential buckets are merged into power-of-two ranges); a sum or gauge has no buckets and is refused. " +
			"A cumulative series exported less often than every 10 minutes is undercounted by its first export in the window. " +
			`Returns at most ${MAX_BUCKETS} bucket ranges and ${MAX_TIME_BUCKETS} time buckets. metric_name is the OTel name list_metrics reports.`,
		parameters: Schema.Struct({
			metric_name: P.text("The metric, as list_metrics names it, e.g. http.server.request.duration"),
			metric_type: P.optionalOneOf(
				MetricType.literals,
				"Read only this type of metric_name: histogram or exponential_histogram (looked up when omitted, explicit histogram first)",
			),
			...WINDOW.fields,
			service: P.service(),
			environment: P.environment(),
			attribute_key: P.optionalText("A datapoint label to match, e.g. http.route"),
			attribute_value: P.optionalText("Exact value for attribute_key"),
			over_time: P.optionalFlag(
				"Also return the buckets per time bucket (the heatmap), to see the distribution move across the window. Default: false",
			),
			bucket_seconds: P.optionalNumber(
				`Time bucket width in seconds for over_time (auto-computed when omitted; raised so the window has at most ${MAX_TIME_BUCKETS} time buckets)`,
			),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Reading a metric's distribution", "Looking at histogram buckets"],
		handler: Effect.fn("McpTool.getMetricDistribution")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, TOOL)
			const tenant = yield* CurrentMcpTenant
			if (params.attribute_value !== undefined && params.attribute_key === undefined) {
				return yield* new McpInvalidInputError({
					message: "attribute_value needs attribute_key.",
					parameter: "attribute_key",
					example: 'attribute_key="http.route" attribute_value="/checkout"',
				})
			}
			if (params.metric_type === "sum" || params.metric_type === "gauge") {
				return yield* new McpInvalidInputError({
					message: `metric_type=${params.metric_type} has no buckets: only histogram and exponential_histogram metrics have a distribution. Chart a ${params.metric_type} with query_data source=metrics.`,
					parameter: "metric_type",
					example: 'metric_name="http.server.request.duration" metric_type="histogram"',
				})
			}
			const rangeSeconds = Num.divideUnsafe(
				Num.subtract(parseWarehouseDateTime(et), parseWarehouseDateTime(st)),
				1000,
			)
			const bucketSeconds = Num.ReducerMax.combine(
				params.bucket_seconds === undefined
					? computeBucketSecondsForRange(st, et, "chart", 30)
					: Num.ReducerMax.combine(1, Num.round(params.bucket_seconds, 0)),
				Math.ceil(Num.divideUnsafe(rangeSeconds, Num.decrement(MAX_TIME_BUCKETS))),
			)
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.metric_name": params.metric_name,
				"maple.ai.service": params.service ?? "all",
				"maple.ai.bucket_seconds": bucketSeconds,
			})

			const attributeFilters =
				params.attribute_key === undefined
					? []
					: [
							params.attribute_value === undefined
								? { key: params.attribute_key, mode: "exists" as const }
								: {
										key: params.attribute_key,
										value: params.attribute_value,
										mode: "equals" as const,
									},
						]
			const result = yield* withTenantExecutor(
				metricDistribution({
					metricName: params.metric_name,
					...Option.match(Option.fromUndefinedOr(params.metric_type), {
						onNone: () => undefined,
						onSome: (metricType) => ({ metricType }),
					}),
					...Option.match(Option.fromUndefinedOr(params.service), {
						onNone: () => undefined,
						onSome: (service) => ({ service }),
					}),
					...Option.match(Option.fromUndefinedOr(params.environment), {
						onNone: () => undefined,
						onSome: (environment) => ({ environment }),
					}),
					attributeFilters,
					timeRange: { startTime: st, endTime: et },
					bucketSeconds,
				}),
			).pipe(Effect.catchTags(warehouseToMcpHandlers(TOOL)))

			const scoped = params.service === undefined ? "" : ` for service ${params.service}`
			if (result._tag === "missing") {
				const similar = Arr.take(result.similar, 5)
				return yield* new McpInvalidInputError({
					message:
						`No metric named "${params.metric_name}" in ${st} to ${et}${scoped}` +
						(similar.length === 0
							? ". Find the name with list_metrics."
							: `. Similar names: ${Arr.join(similar, ", ")}.`),
					parameter: "metric_name",
					example: 'metric_name="http.server.request.duration"',
				})
			}
			if (result._tag === "noBuckets") {
				const recorded = Arr.join(result.recordedAs, " and ")
				// A histogram type is on record only when metric_type asked for the other one.
				const otherHistogram = Arr.some(
					result.recordedAs,
					(type) => type === "histogram" || type === "exponential_histogram",
				)
				return yield* new McpInvalidInputError({
					message: otherHistogram
						? `"${params.metric_name}" is recorded as ${recorded} in ${st} to ${et}${scoped}, not as ${params.metric_type ?? "a histogram"}. Drop metric_type to read it.`
						: `"${params.metric_name}" is a ${recorded} metric${scoped}, not a histogram: it has no buckets, so it has no distribution to read. Chart its values with query_data source=metrics.`,
					parameter: otherHistogram ? "metric_type" : "metric_name",
					next: otherHistogram
						? []
						: Arr.map(Arr.take(result.recordedAs, 1), (type) =>
								doc.next(
									"query_data",
									{
										source: "metrics",
										kind: "timeseries",
										metric_name: params.metric_name,
										metric_type: type,
										start_time: st,
										end_time: et,
										service: params.service,
									},
									"chart this metric's values",
								),
							),
				})
			}
			yield* Effect.annotateCurrentSpan("result.rowCount", result.buckets.length)

			const total = Num.sumAll(Arr.map(result.buckets, (bucket) => bucket.count))
			const overTime = params.over_time === true
			return {
				metricName: params.metric_name,
				metricType: result.metricType,
				unit: result.unit,
				...(result.declaredUnits.length > 1 ? { conflictingUnits: result.declaredUnits } : undefined),
				timeRange: { start: st, end: et },
				filters: {
					...Option.match(Option.fromUndefinedOr(params.service), {
						onNone: () => undefined,
						onSome: (service) => ({ service }),
					}),
					...Option.match(Option.fromUndefinedOr(params.environment), {
						onNone: () => undefined,
						onSome: (environment) => ({ environment }),
					}),
					...Option.match(Option.fromUndefinedOr(params.attribute_key), {
						onNone: () => undefined,
						onSome: (attributeKey) => ({ attributeKey }),
					}),
					...Option.match(Option.fromUndefinedOr(params.attribute_value), {
						onNone: () => undefined,
						onSome: (attributeValue) => ({ attributeValue }),
					}),
				},
				total,
				buckets: withShares(Arr.take(result.buckets, MAX_BUCKETS), total),
				truncated: result.buckets.length > MAX_BUCKETS,
				mixedLayouts: overlaps(result.buckets),
				bucketSeconds,
				...(overTime
					? {
							timeBuckets: Arr.map(Arr.take(result.slices, MAX_TIME_BUCKETS), (slice) => ({
								bucket: slice.bucket,
								total: Num.sumAll(slice.counts),
								counts: Arr.take(slice.counts, MAX_BUCKETS),
							})),
						}
					: undefined),
			}
		}),
		render: (output) => {
			const suffix = unitSuffix(output.unit)
			const header = unitHeader(output.unit)
			const scope: ReadonlyArray<readonly [string, string | undefined]> = [
				["Metric", `${output.metricName} (${output.metricType})`],
				[
					"Unit",
					output.conflictingUnits !== undefined
						? `not labelled: recorded as ${Arr.join(
								Arr.map(output.conflictingUnits, (unit) =>
									unit === "" ? "no unit" : untrustedName(unit, 40),
								),
								" and ",
							)}`
						: output.unit === ""
							? "none declared"
							: untrustedName(output.unit, 40),
				],
				["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
				["Service", output.filters.service],
				["Environment", output.filters.environment],
				[
					"Label",
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(output.filters.attributeKey), (key) =>
							output.filters.attributeValue === undefined
								? `${untrustedName(key, 80)} is set`
								: `${untrustedName(key, 80)} = ${untrustedName(output.filters.attributeValue, 80)}`,
						),
					),
				],
			]
			// Every filter of this read, so a follow-up reads the same series.
			const window = {
				start_time: output.timeRange.start,
				end_time: output.timeRange.end,
				service: output.filters.service,
				environment: output.filters.environment,
				attribute_key: output.filters.attributeKey,
				attribute_value: output.filters.attributeValue,
			}
			// The cap cuts the highest ranges, so past it "fullest" only speaks for the listed ones.
			const fullestNoun = output.truncated ? "Fullest listed" : "Fullest"
			if (output.buckets.length === 0) {
				return {
					title: "Metric Distribution",
					scope,
					blocks: [],
					empty: {
						message: `No bucketed observations on ${output.metricName} in this window.`,
						hints: [
							"Widen start_time/end_time or drop the filters.",
							"A histogram datapoint exported with a count and sum but no bucket counts has no distribution; query_data source=metrics metric=count or avg still reads it.",
						],
					},
					next: [
						doc.next(
							"list_metrics",
							{
								search: output.metricName,
								service: output.filters.service,
								start_time: output.timeRange.start,
								end_time: output.timeRange.end,
							},
							"check the metric reports in this window",
						),
					],
				}
			}
			const fullest = Arr.reduce(output.buckets, output.buckets[0], (best, bucket) =>
				best === undefined || bucket.count > best.count ? bucket : best,
			)
			const edges = Arr.join(
				Arr.map(
					[0.5, 0.95, 0.99],
					(share) => `${Num.multiply(share, 100)}% ${edgeText(output.buckets, share, output)}`,
				),
				", ",
			)
			const notes = [
				output.metricType === "exponential_histogram"
					? "Exponential histogram: its buckets are merged into power-of-two ranges (wider where it was recorded coarser), so the edges are coarser than the SDK recorded. A positive range is (lower, upper], a negative one [lower, upper)."
					: "A range is (lower, upper]: above the lower bound, up to and including the upper bound.",
				"Buckets with no observations in the window are left out.",
				"Running share: the share of observations in that range and every range listed above it. Where it reaches 50%, 95% and 99% is a bucket edge, not an interpolated percentile: query_data source=metrics metric=p95 estimates inside the bucket.",
				...(output.conflictingUnits !== undefined
					? [
							"The datapoints read here were recorded in more than one unit, so the bounds carry no unit and ranges from different units are merged. Filter by service, environment or attribute_key to read one unit.",
						]
					: output.unit === ""
						? [
								"The metric declares no unit: the bounds are in whatever unit its values were recorded in.",
							]
						: []),
				...(output.mixedLayouts
					? [
							"Series with different bucket bounds were merged, so ranges overlap and a running share is a floor (at least that share is at or below the bound). Filter by service or attribute_key to read one layout.",
						]
					: []),
			]
			const slices = output.timeBuckets ?? []
			const overTime: ReadonlyArray<DocBlock> =
				output.timeBuckets === undefined
					? []
					: [
							doc.heading(`Per ${output.bucketSeconds}s time bucket`),
							doc.table(
								[
									"Time",
									"Observations",
									`50% reached${header}`,
									`95% reached${header}`,
									`${fullestNoun} range${header}`,
								],
								Arr.map(slices, (slice) => {
									const cells = withShares(
										Arr.map(output.buckets, (bucket, index) => ({
											lowerBound: bucket.lowerBound,
											upperBound: bucket.upperBound,
											count: slice.counts[index] ?? 0,
										})),
										slice.total,
									)
									const top = Arr.reduce(cells, cells[0], (best, cell) =>
										best === undefined || cell.count > best.count ? cell : best,
									)
									return [
										toSecondTimestamp(slice.bucket),
										formatNumber(slice.total),
										edgeCell(cells, 0.5, output.metricType),
										edgeCell(cells, 0.95, output.metricType),
										top === undefined ? "-" : rangeLabel(top, output.metricType),
									]
								}),
							),
						]
			return {
				title: "Metric Distribution",
				scope,
				untrusted: true,
				blocks: [
					doc.text(
						`**${formatNumber(output.total)} observations.** The running share reaches ${edges}.` +
							(fullest === undefined
								? ""
								: ` ${fullestNoun} bucket: ${rangeLabel(fullest, output.metricType)}${suffix} with ${formatPercent(fullest.share)}.`),
					),
					doc.table(
						[`Range${header}`, "Count", "Share", "Running share"],
						Arr.map(output.buckets, (bucket) => [
							rangeLabel(bucket, output.metricType),
							formatNumber(bucket.count),
							formatPercent(bucket.share),
							formatPercent(bucket.cumulativeShare),
						]),
					),
					...overTime,
					doc.list(notes),
				],
				...(output.truncated
					? { truncation: { shown: output.buckets.length, noun: "bucket ranges (lowest first)" } }
					: undefined),
				next: [
					...(output.timeBuckets === undefined
						? [
								doc.next(
									TOOL,
									{
										metric_name: output.metricName,
										metric_type: output.metricType,
										...window,
										over_time: true,
									},
									"how the distribution moved across the window",
								),
							]
						: []),
					doc.next(
						"get_metric_exemplars",
						{ metric_name: output.metricName, metric_type: output.metricType, ...window },
						"the traces behind the highest values",
					),
					doc.next(
						"query_data",
						{
							source: "metrics",
							kind: "timeseries",
							metric: "p95",
							metric_name: output.metricName,
							metric_type: output.metricType,
							start_time: output.timeRange.start,
							end_time: output.timeRange.end,
							service: output.filters.service,
							// query_data takes a list, and with none it adds every environment together.
							environments: Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(output.filters.environment), Arr.of),
							),
							attribute_key: output.filters.attributeKey,
							attribute_value: output.filters.attributeValue,
							// This read filtered datapoint labels; unscoped, the chart could resolve the key to a resource attribute.
							attribute_scope: output.filters.attributeKey === undefined ? undefined : "span",
						},
						"p95 over time, interpolated inside the bucket",
					),
				],
			}
		},
	})
}
