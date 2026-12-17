import { Array as Arr, Effect, Number as Num } from "effect"
import type { MetricType } from "@maple/domain/query-engine"
import { metricTemporalities, type MetricTemporality } from "@maple/domain/tinybird/metric-temporality"
import { isMissingWarehouseColumn } from "../capabilities"
import * as CH from "../ch"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type { TimeRange } from "./types"

export interface MetricTemporalityInput {
	readonly metricName: string
	readonly metricType: MetricType
	readonly service?: string
	readonly timeRange: TimeRange
}

export interface MetricTemporalityResult {
	/**
	 * Every temporality the metric reported with in range: both when it switched, none for a gauge.
	 * At the catalog's hour grain: the first and last hour of the range count whole.
	 */
	readonly temporalities: ReadonlyArray<MetricTemporality>
	/** `catalog`: the hourly catalog answered alone. `raw`: some hours predate the column, so the points were read. */
	readonly source: "catalog" | "raw"
}

/** Catalog rows read per metric, one per service. An answer this long may be cut off. */
const CATALOG_ROW_LIMIT = 500

/** Masks are disjoint bits and at most 3, so the union of two is their sum capped at 3. */
const CATALOG_FALLBACK_WARNING =
	"metric_catalog has no Temporalities column on this cluster; reading the metric's raw points. Apply ClickHouse schema to restore the fast path."

const unionMasks = (masks: ReadonlyArray<number>): number =>
	Arr.reduce(Arr.dedupe(masks), 0, (union, mask) => Num.ReducerMin.combine(3, Num.sum(union, mask)))

/**
 * The temporalities one metric reported with. The catalog answers when every hour in range names
 * one. Otherwise the metric's raw points are read too: those of the hours it cannot name, or of
 * the whole window when it lists nothing (a cluster without migration 0084, an unlisted metric).
 */
export const metricTemporality = Effect.fn("Observability.metricTemporality")(function* (
	input: MetricTemporalityInput,
) {
	const executor = yield* WarehouseExecutor
	yield* Effect.annotateCurrentSpan({ orgId: executor.orgId, "maple.query.metric_name": input.metricName })
	const { metricType } = input
	if (metricType === "gauge")
		return { temporalities: [], source: "catalog" } satisfies MetricTemporalityResult
	const params = {
		orgId: executor.orgId,
		startTime: input.timeRange.startTime,
		endTime: input.timeRange.endTime,
	}
	const catalog = yield* executor
		.compiledQuery(
			CH.compile(
				CH.listMetricsWithTemporalityQuery({
					exactName: input.metricName,
					metricType,
					serviceName: input.service,
					limit: CATALOG_ROW_LIMIT,
				}),
				params,
			),
			{ profile: "discovery", context: "metricTemporality" },
		)
		.pipe(
			Effect.catchIf(isMissingWarehouseColumn("Temporalities"), () =>
				Effect.gen(function* () {
					yield* Effect.logWarning(CATALOG_FALLBACK_WARNING).pipe(
						Effect.annotateLogs({ orgId: executor.orgId }),
					)
					yield* Effect.annotateCurrentSpan("query.rollup.fallback", true)
					return []
				}),
			),
		)
	const known = unionMasks(Arr.map(catalog, (row) => row.temporalities))
	const unknown = Arr.filter(catalog, (row) => row.temporalityUnknown !== 0)
	// More services than one read holds: the rows left out could name another temporality.
	const cutOff = catalog.length >= CATALOG_ROW_LIMIT
	// Every hour in range names its temporality: the catalog is the whole answer.
	if (!cutOff && Arr.isReadonlyArrayNonEmpty(catalog) && !Arr.isReadonlyArrayNonEmpty(unknown)) {
		return {
			temporalities: metricTemporalities(known),
			source: "catalog",
		} satisfies MetricTemporalityResult
	}
	// The known hours are answered above, so the raw read takes the unknown ones only: the span
	// from the first to the last, across the metric's services.
	const unknownHours =
		!cutOff && Arr.isReadonlyArrayNonEmpty(unknown)
			? {
					fromSec: Num.ReducerMin.combineAll(Arr.map(unknown, (row) => row.unknownFromSec)),
					toSec: Num.ReducerMax.combineAll(Arr.map(unknown, (row) => row.unknownToSec)),
				}
			: undefined
	const raw = yield* executor.compiledQuery(
		CH.compile(CH.metricTemporalityRawQuery({ metricType, serviceName: input.service, unknownHours }), {
			...params,
			metricName: input.metricName,
		}),
		{ profile: "discovery", context: "metricTemporalityRaw" },
	)
	return {
		temporalities: metricTemporalities(unionMasks([known, ...Arr.map(raw, (row) => row.temporalities)])),
		source: "raw",
	} satisfies MetricTemporalityResult
})
