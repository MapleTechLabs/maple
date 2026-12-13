import {
	Array as Arr,
	DateTime,
	Effect,
	Number as Num,
	Option,
	Order,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { type AttributeFilter, MetricType } from "@maple/domain/query-engine"
import * as CH from "../ch"
import { formatWarehouseDateTimeMs } from "../datetime"
import { WarehouseExecutor, type WarehouseExecutorError } from "./WarehouseExecutor"
import type { TimeRange } from "./types"

export interface MetricDistributionInput {
	readonly metricName: string
	/** Read only this type. Every histogram type the catalog lists is tried when omitted. */
	readonly metricType?: MetricType
	readonly service?: string
	readonly environment?: string
	/** Predicates on the datapoint Attributes map (metric labels). */
	readonly attributeFilters?: ReadonlyArray<AttributeFilter>
	readonly timeRange: TimeRange
	/** Width of the time buckets the window is cut into, as the metric page's heatmap cuts it. */
	readonly bucketSeconds: number
}

const HistogramMetricType = Schema.Literals(["histogram", "exponential_histogram"])
export type HistogramMetricType = typeof HistogramMetricType.Type

/**
 * One bucket of the merged distribution, in the metric's own unit. An explicit bucket is
 * (lowerBound, upperBound]: `lowerBound` null means open below, `upperBound` null the unbounded
 * last bucket. Exponential buckets are powers of two, 0 to 0 the zero bucket, and a negative
 * range reads [lowerBound, upperBound).
 */
export interface MetricDistributionBucket {
	readonly lowerBound: number | null
	readonly upperBound: number | null
	readonly count: number
}

/** One time bucket of the window: `counts[i]` is the observations in `buckets[i]`. */
export interface MetricDistributionSlice {
	/** Start of the time bucket, `YYYY-MM-DD HH:mm:ss.mmm` UTC. */
	readonly bucket: string
	readonly counts: ReadonlyArray<number>
}

export type MetricDistributionResult =
	| {
			readonly _tag: "found"
			readonly metricType: HistogramMetricType
			/** The one unit the datapoints read carry (UCUM, as the SDK sent it); "" when none, or several. */
			readonly unit: string
			/**
			 * Every unit on the datapoints this read selected, newest first; "" is datapoints that
			 * declare none. More than one means the bounds cannot be labelled: series in different
			 * units, or with and without one, were merged.
			 */
			readonly declaredUnits: ReadonlyArray<string>
			/** Non-empty buckets over the whole window, ascending by upper bound. */
			readonly buckets: ReadonlyArray<MetricDistributionBucket>
			/** The same buckets per time bucket, oldest first. */
			readonly slices: ReadonlyArray<MetricDistributionSlice>
	  }
	/** The name is in the catalog, but not as a histogram type the read may use. */
	| { readonly _tag: "noBuckets"; readonly recordedAs: ReadonlyArray<MetricType> }
	| { readonly _tag: "missing"; readonly similar: ReadonlyArray<string> }

const isMetricType = Schema.is(MetricType)
const isHistogramType = Schema.is(HistogramMetricType)

// Explicit buckets keep the edges the SDK recorded; exponential ones are coarsened on read.
const typePreference = (type: HistogramMetricType): number => (type === "histogram" ? 0 : 1)

const formatTime = (value: DateTime.Utc): string => formatWarehouseDateTimeMs(DateTime.toEpochMillis(value))

type Range = Pick<MetricDistributionBucket, "lowerBound" | "upperBound">

const rangeKey = (range: Range): string => `${range.lowerBound ?? "-inf"}..${range.upperBound ?? "+inf"}`

const byRange: Order.Order<Range> = Order.combine(
	Order.mapInput(Order.Number, (range: Range) => range.upperBound ?? Number.POSITIVE_INFINITY),
	Order.mapInput(Order.Number, (range: Range) => range.lowerBound ?? Number.NEGATIVE_INFINITY),
)

const countOf = (cells: ReadonlyArray<{ readonly count: number }>): number =>
	Num.sumAll(Arr.map(cells, (cell) => cell.count))

/**
 * A cumulative series' first sample in the window only counts as an increase next to the one
 * before it, so the scan reaches back this far whatever the time bucket width. Accepted limit:
 * a series exported less often than this still loses that first increase, as in a breakdown.
 */
const PREDECESSOR_LOOKBACK_SECONDS = 600

/**
 * Where a histogram metric's observations sit: its merged bucket counts over the window and
 * per time bucket. The metric page's heatmap query, with a lookback that does not shrink
 * with a narrow time bucket.
 */
export const metricDistribution = Effect.fn("Observability.metricDistribution")(function* (
	input: MetricDistributionInput,
) {
	const executor = yield* WarehouseExecutor
	const window = {
		orgId: executor.orgId,
		startTime: input.timeRange.startTime,
		endTime: input.timeRange.endTime,
	}
	yield* Effect.annotateCurrentSpan({
		"maple.query.metric_name": input.metricName,
		"maple.query.service": input.service ?? "all",
	})

	// One name has a row per (type, service); the exact read takes them all, suggestions only a few.
	const catalogRows = (match: { readonly exactName: string } | { readonly search: string }) =>
		executor.compiledQuery(
			CH.compile(
				CH.listMetricsQuery({
					...match,
					serviceName: input.service,
					limit: "exactName" in match ? 1000 : 50,
				}),
				window,
			),
			{ profile: "discovery", context: "metricDistribution.catalog" },
		)

	const filtersFor = (metricType: HistogramMetricType) => ({
		metricType,
		serviceName: input.service,
		environments: Option.getOrUndefined(Option.map(Option.fromUndefinedOr(input.environment), Arr.of)),
		attributeFilters: input.attributeFilters,
	})

	const readFor = (metricType: HistogramMetricType) =>
		executor.compiledQuery(
			CH.compile(
				CH.histogramDistributionQuery({
					...filtersFor(metricType),
					lookbackSeconds: Num.ReducerMax.combine(
						input.bucketSeconds,
						PREDECESSOR_LOOKBACK_SECONDS,
					),
				}),
				{ ...window, metricName: input.metricName, bucketSeconds: input.bucketSeconds },
			),
			{ profile: "aggregation", context: "metricDistribution" },
		)

	// The catalog keeps one unit per service: only the datapoints say what one environment or label uses.
	const unitsFor = (metricType: HistogramMetricType) =>
		executor.compiledQuery(
			CH.compile(CH.histogramUnitsQuery(filtersFor(metricType)), {
				...window,
				metricName: input.metricName,
			}),
			{ profile: "discovery", context: "metricDistribution.units" },
		)

	// A name recorded as both histogram types (one environment moved to exponential) is read
	// type by type, explicit first, until one has observations under the filters.
	type Read = Effect.Success<ReturnType<typeof readFor>>
	const firstWithBuckets = (
		types: Arr.NonEmptyReadonlyArray<HistogramMetricType>,
	): Effect.Effect<
		{ readonly metricType: HistogramMetricType; readonly rows: Read },
		WarehouseExecutorError
	> => {
		const [first, ...rest] = types
		return Effect.flatMap(readFor(first), (rows) =>
			rows.length > 0 || !Arr.isReadonlyArrayNonEmpty(rest)
				? Effect.succeed({ metricType: first, rows })
				: firstWithBuckets(rest),
		)
	}

	// The catalog is read even when the type is given: it says whether the name exists, and as what.
	const named = yield* catalogRows({ exactName: input.metricName })
	const exact = Arr.filter(named, (row) => row.metricName === input.metricName)
	if (exact.length === 0) {
		const similar = yield* catalogRows({ search: input.metricName })
		return {
			_tag: "missing",
			similar: Arr.dedupe(Arr.map(similar, (row) => row.metricName)),
		} satisfies MetricDistributionResult
	}
	const recordedAs = Arr.dedupe(
		Arr.filter(
			Arr.map(exact, (row) => row.metricType),
			isMetricType,
		),
	)
	const candidates = Arr.sort(
		Arr.filter(
			Arr.filter(recordedAs, isHistogramType),
			(type) => input.metricType === undefined || type === input.metricType,
		),
		Order.mapInput(Order.Number, typePreference),
	)
	if (!Arr.isReadonlyArrayNonEmpty(candidates)) {
		return { _tag: "noBuckets", recordedAs } satisfies MetricDistributionResult
	}

	const { metricType, rows } = yield* firstWithBuckets(candidates)
	yield* Effect.annotateCurrentSpan("result.rowCount", rows.length)

	const buckets = Arr.sort(
		Arr.map(Rec.values(Arr.groupBy(rows, rangeKey)), (cells): MetricDistributionBucket => ({
			lowerBound: cells[0].lowerBound,
			upperBound: cells[0].upperBound,
			count: countOf(cells),
		})),
		byRange,
	)
	const slices = Arr.map(
		Arr.sort(
			Rec.toEntries(Arr.groupBy(rows, (row) => formatTime(row.bucket))),
			Order.mapInput(Order.String, ([bucket]: readonly [string, unknown]) => bucket),
		),
		([bucket, cells]): MetricDistributionSlice => {
			const byKey = Arr.groupBy(cells, rangeKey)
			return {
				bucket,
				counts: Arr.map(buckets, (range) =>
					Option.match(Rec.get(byKey, rangeKey(range)), { onNone: () => 0, onSome: countOf }),
				),
			}
		},
	)
	// Series recorded in two units cannot share one label: the bounds then go unlabelled.
	// Read with no buckets too: datapoints that counted nothing in the window still declare a unit.
	const unitRows = yield* unitsFor(metricType)
	// "" (no unit declared) is kept: beside a declared unit it is a second one, and no label fits both.
	const declaredUnits = Arr.dedupe(Arr.map(unitRows, (row) => Str.trim(row.unit)))
	const unit = declaredUnits.length === 1 ? (declaredUnits[0] ?? "") : ""
	return {
		_tag: "found",
		metricType,
		unit,
		declaredUnits,
		buckets,
		slices,
	} satisfies MetricDistributionResult
})
