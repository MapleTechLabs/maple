import {
	MAX_METRICS_GROUP_BY_KEYS,
	PRODUCT_EVENTS_NUMERIC_METRICS,
	type QueryEngineExecuteRequest,
	type QuerySpec,
} from "@maple/domain/query-engine"
import { QueryEngineValidationError } from "@maple/domain/http/query-engine"
import {
	maxBreakdownRangeSeconds,
	MAX_LIST_RANGE_SECONDS,
	MAX_QUERY_RANGE_SECONDS,
	MAX_SPARKLINES_POINTS,
	MAX_TIMESERIES_POINTS,
	MAX_TIMESERIES_RANGE_SECONDS,
	MAX_TRACE_INDEX_RANGE_SECONDS,
	MAX_UNFILTERED_BREAKDOWN_RANGE_SECONDS,
	formatRangeSeconds,
} from "@maple/query-client"
import { Number as Num, Array as Arr, Effect, Result, String as Str } from "effect"
import { computeBucketSeconds, parseWarehouseDateTime } from "../datetime"
import type { AlertEvaluateRequest, TimeRangeBounds } from "./ports"

export const validateTimeRange = Effect.fn("QueryEngineService.validateTimeRange")(function* (
	request: {
		readonly startTime: string
		readonly endTime: string
	},
	maxRangeSeconds: number = MAX_QUERY_RANGE_SECONDS,
): Effect.fn.Return<TimeRangeBounds, QueryEngineValidationError> {
	const startMs = parseWarehouseDateTime(request.startTime)
	const endMs = parseWarehouseDateTime(request.endTime)

	if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
		return yield* new QueryEngineValidationError({
			message: "Invalid time range",
			details: ["startTime and endTime must be valid datetime strings"],
		})
	}

	if (endMs <= startMs) {
		return yield* new QueryEngineValidationError({
			message: "Invalid time range",
			details: ["endTime must be greater than startTime"],
		})
	}

	const rangeSeconds = Num.divideUnsafe(Num.subtract(endMs, startMs), 1000)
	if (rangeSeconds > maxRangeSeconds) {
		return yield* new QueryEngineValidationError({
			message: "Time range too large",
			details: [`Maximum supported range is ${formatRangeSeconds(maxRangeSeconds)}`],
		})
	}

	return {
		startMs,
		endMs,
		rangeSeconds,
	}
})

/**
 * Refuses a window too long for a read that groups `trace_index`: it would visit every index row
 * of the org in it and fail only after spending the whole list budget.
 */
export const validateTraceIndexRange = (
	range: TimeRangeBounds,
	read: string,
): Effect.Effect<void, QueryEngineValidationError> =>
	range.rangeSeconds > MAX_TRACE_INDEX_RANGE_SECONDS
		? Effect.fail(
				new QueryEngineValidationError({
					message: "Time range too large for the trace index",
					details: [
						`${read} reads the trace index, which supports a maximum range of ${formatRangeSeconds(MAX_TRACE_INDEX_RANGE_SECONDS)}`,
						"Narrow the time range",
					],
				}),
			)
		: Effect.void

const validateTraceAttributeFilters = Effect.fn("QueryEngineService.validateTraceAttributeFilters")(
	function* (query: QuerySpec): Effect.fn.Return<void, QueryEngineValidationError> {
		if (query.source !== "traces") return
		if (query.kind !== "timeseries" && query.kind !== "breakdown") return

		const details: string[] = []
		if (
			query.groupBy?.includes("attribute") &&
			(query.filters?.groupByAttributeKeys?.length ?? 0) === 0 &&
			!query.filters?.groupByResourceAttributeKey
		) {
			details.push(
				"groupBy=attribute requires filters.groupByAttributeKeys or filters.groupByResourceAttributeKey",
			)
		}

		if (details.length > 0) {
			return yield* new QueryEngineValidationError({
				message: "Invalid traces attribute filters",
				details,
			})
		}
	},
)

const validateMetricsAttributeFilters = Effect.fn("QueryEngineService.validateMetricsAttributeFilters")(
	function* (query: QuerySpec): Effect.fn.Return<void, QueryEngineValidationError> {
		if (query.source !== "metrics") return
		if (query.kind !== "timeseries" && query.kind !== "breakdown") return

		// `groupBy` is an array for timeseries, a single literal for breakdown.
		const groupBy = query.groupBy
		const wantsAttribute = Arr.isArray(groupBy) ? groupBy.includes("attribute") : groupBy === "attribute"
		const wantsResourceAttribute = Arr.isArray(groupBy)
			? groupBy.includes("resource_attribute")
			: groupBy === "resource_attribute"
		const filters = query.filters
		const attributeKeys = filters.groupByAttributeKeys ?? Arr.fromNullishOr(filters.groupByAttributeKey)
		const resourceKeys =
			filters.groupByResourceAttributeKeys ?? Arr.fromNullishOr(filters.groupByResourceAttributeKey)
		if (wantsAttribute && attributeKeys.length === 0) {
			// Mirror the traces guard: never silently downgrade an attribute grouping
			// to a service grouping — the agent asked for a label breakdown.
			return yield* new QueryEngineValidationError({
				message: "Invalid metrics attribute grouping",
				details: ["groupBy=attribute requires filters.groupByAttributeKey or groupByAttributeKeys"],
			})
		}
		if (wantsResourceAttribute && resourceKeys.length === 0) {
			return yield* new QueryEngineValidationError({
				message: "Invalid metrics attribute grouping",
				details: [
					"groupBy=resource_attribute requires filters.groupByResourceAttributeKey or groupByResourceAttributeKeys",
				],
			})
		}
		const keyCount = Num.sum(
			wantsAttribute ? attributeKeys.length : 0,
			wantsResourceAttribute ? resourceKeys.length : 0,
		)
		if (keyCount > MAX_METRICS_GROUP_BY_KEYS) {
			return yield* new QueryEngineValidationError({
				message: "Invalid metrics attribute grouping",
				details: [`Metrics queries group by at most ${MAX_METRICS_GROUP_BY_KEYS} attribute keys`],
			})
		}
		const isHistogram =
			filters.metricType === "histogram" || filters.metricType === "exponential_histogram"
		if (isHistogram && query.metric === "latest") {
			return yield* new QueryEngineValidationError({
				message: "Invalid metrics aggregation",
				details: ["Histogram metrics do not support latest; use avg, sum, min, max or count"],
			})
		}
	},
)

const LOGS_GROUP_KEY_FIELD = {
	attribute: "groupByAttributeKey",
	resource_attribute: "groupByResourceAttributeKey",
} as const
const LOGS_ATTRIBUTE_GROUPS = ["attribute", "resource_attribute"] as const

const validateLogsAttributeGrouping = Effect.fn("QueryEngineService.validateLogsAttributeGrouping")(
	function* (query: QuerySpec): Effect.fn.Return<void, QueryEngineValidationError> {
		if (query.source !== "logs" || (query.kind !== "breakdown" && query.kind !== "timeseries")) return
		// `groupBy` is an array for timeseries, a single literal for breakdown.
		const groupBy = Arr.ensure(query.groupBy ?? [])
		const details = Arr.filterMap(LOGS_ATTRIBUTE_GROUPS, (group) => {
			const field = LOGS_GROUP_KEY_FIELD[group]
			const value = query.filters?.[field]
			return groupBy.includes(group) && !(value !== undefined && Str.trim(value))
				? Result.succeed(`groupBy=${group} requires filters.${field}`)
				: Result.failVoid
		})
		if (details.length === 0) return
		return yield* new QueryEngineValidationError({ message: "Invalid logs attribute grouping", details })
	},
)

const validateProductEventsAttributeGrouping = Effect.fn(
	"QueryEngineService.validateProductEventsAttributeGrouping",
)(function* (query: QuerySpec): Effect.fn.Return<void, QueryEngineValidationError> {
	if (query.source !== "product_events" || (query.kind !== "timeseries" && query.kind !== "breakdown"))
		return
	const groupBy = query.kind === "timeseries" ? (query.groupBy ?? []) : [query.groupBy]
	if (!groupBy.includes("attribute")) return
	const groupByAttributeKey = query.filters?.groupByAttributeKey
	if (groupByAttributeKey !== undefined && Str.trim(groupByAttributeKey)) return
	return yield* new QueryEngineValidationError({
		message: "Invalid product events attribute grouping",
		details: ["groupBy=attribute requires filters.groupByAttributeKey"],
	})
})

/** A numeric metric aggregates a prop, so it has to be told which one. */
const validateProductEventsNumericMetric = Effect.fn("QueryEngineService.validateProductEventsNumericMetric")(
	function* (query: QuerySpec): Effect.fn.Return<void, QueryEngineValidationError> {
		if (query.source !== "product_events" || (query.kind !== "timeseries" && query.kind !== "breakdown"))
			return
		if (!Arr.contains(PRODUCT_EVENTS_NUMERIC_METRICS, query.metric)) return
		const key = query.filters?.valueAttributeKey
		if (key !== undefined && Str.trim(key)) return
		return yield* new QueryEngineValidationError({
			message: "Invalid product events numeric metric",
			details: [`metric=${query.metric} requires filters.valueAttributeKey`],
		})
	},
)

const validatePointBudget = Effect.fn("QueryEngineService.validatePointBudget")(function* (
	request: QueryEngineExecuteRequest,
	range: TimeRangeBounds,
): Effect.fn.Return<void, QueryEngineValidationError> {
	if (request.query.kind === "timeseries") {
		const bucketSeconds = request.query.bucketSeconds ?? computeBucketSeconds(range.startMs, range.endMs)
		const pointCount = Math.ceil(Num.divideUnsafe(range.rangeSeconds, bucketSeconds))
		if (pointCount <= MAX_TIMESERIES_POINTS) return

		return yield* new QueryEngineValidationError({
			message: "Timeseries query too expensive",
			details: [
				`Requested ${pointCount} points, maximum is ${MAX_TIMESERIES_POINTS}`,
				"Increase bucketSeconds or reduce the time range",
			],
		})
	}

	if (request.query.kind === "sparklines") {
		const metricCount = new Set(request.query.metricNames).size
		if (metricCount === 0) return
		const bucketSeconds = request.query.bucketSeconds ?? computeBucketSeconds(range.startMs, range.endMs)
		const bucketMs = Num.multiply(bucketSeconds, 1000)
		// Match ClickHouse's inclusive [startTime, endTime] bounds + aligned `toStartOfInterval` buckets.
		const bucketsPerMetric = Num.increment(
			Num.subtract(
				Math.floor(Num.divideUnsafe(range.endMs, bucketMs)),
				Math.floor(Num.divideUnsafe(range.startMs, bucketMs)),
			),
		)
		const totalPoints = Num.multiply(metricCount, bucketsPerMetric)
		if (bucketsPerMetric <= MAX_TIMESERIES_POINTS && totalPoints <= MAX_SPARKLINES_POINTS) return

		return yield* new QueryEngineValidationError({
			message: "Sparklines query too expensive",
			details: [
				bucketsPerMetric > MAX_TIMESERIES_POINTS
					? `Requested ${bucketsPerMetric} buckets per metric, maximum is ${MAX_TIMESERIES_POINTS}`
					: `Requested ${totalPoints} total sparkline points (${metricCount} metrics × ${bucketsPerMetric} buckets), maximum is ${MAX_SPARKLINES_POINTS}`,
				"Increase bucketSeconds, reduce the time range, or request fewer metrics",
			],
		})
	}
})

const validateListQuery = Effect.fn("QueryEngineService.validateListQuery")(function* (
	request: QueryEngineExecuteRequest,
	range: TimeRangeBounds,
): Effect.fn.Return<void, QueryEngineValidationError> {
	if (request.query.kind !== "list") return

	if (range.rangeSeconds > MAX_LIST_RANGE_SECONDS) {
		return yield* new QueryEngineValidationError({
			message: "List query time range too large",
			details: [
				`List queries support a maximum range of ${formatRangeSeconds(MAX_LIST_RANGE_SECONDS)}`,
				"Narrow the time range or use a timeseries/breakdown query for wider ranges",
			],
		})
	}
})

const hasNonEmpty = (values: ReadonlyArray<unknown> | undefined): boolean =>
	values !== undefined && values.length > 0

/**
 * Whether the query carries a filter narrow enough to keep ClickHouse from
 * scanning the whole partition prefix. Used to reject obviously broad
 * breakdown queries before they hit Tinybird.
 */
function hasNarrowingFilter(request: QueryEngineExecuteRequest): boolean {
	const query = request.query
	if (!("filters" in query) || !query.filters) return false
	switch (query.source) {
		case "traces": {
			const filters = query.filters
			return Boolean(
				filters.serviceName ||
				filters.spanName ||
				filters.statusCode ||
				filters.minDurationMs !== undefined ||
				filters.maxDurationMs !== undefined ||
				filters.errorsOnly !== undefined ||
				filters.rootSpansOnly ||
				hasNonEmpty(filters.environments) ||
				hasNonEmpty(filters.serviceNames) ||
				hasNonEmpty(filters.spanNames) ||
				hasNonEmpty(filters.namespaces) ||
				hasNonEmpty(filters.commitShas) ||
				hasNonEmpty(filters.attributeFilters) ||
				hasNonEmpty(filters.resourceAttributeFilters),
			)
		}
		case "logs": {
			const filters = query.filters
			return Boolean(
				filters.serviceName ||
				filters.severity ||
				filters.traceId ||
				filters.spanId ||
				filters.search ||
				filters.minSeverity !== undefined ||
				hasNonEmpty(filters.eventNames) ||
				hasNonEmpty(filters.environments) ||
				hasNonEmpty(filters.serviceNames) ||
				hasNonEmpty(filters.severities) ||
				hasNonEmpty(filters.namespaces) ||
				hasNonEmpty(filters.attributeFilters) ||
				hasNonEmpty(filters.resourceAttributeFilters),
			)
		}
		case "metrics": {
			const filters = query.filters
			return Boolean(
				filters.metricName.length > 0 ||
				filters.serviceName ||
				hasNonEmpty(filters.environments) ||
				hasNonEmpty(filters.attributeFilters) ||
				hasNonEmpty(filters.resourceAttributeFilters),
			)
		}
		case "errors": {
			const filters = query.filters
			return Boolean(
				filters.rootOnly ||
				hasNonEmpty(filters.services) ||
				hasNonEmpty(filters.deploymentEnvs) ||
				hasNonEmpty(filters.fingerprintHashes) ||
				hasNonEmpty(filters.errorLabels) ||
				hasNonEmpty(filters.serviceVersions),
			)
		}
		case "product_events": {
			const filters = query.filters
			return Boolean(
				hasNonEmpty(filters.eventNames) ||
				hasNonEmpty(filters.kinds) ||
				hasNonEmpty(filters.sources) ||
				hasNonEmpty(filters.hosts) ||
				hasNonEmpty(filters.pagePaths) ||
				hasNonEmpty(filters.serviceNames) ||
				hasNonEmpty(filters.userIds) ||
				hasNonEmpty(filters.groupIds) ||
				hasNonEmpty(filters.attributeFilters),
			)
		}
	}
}

/**
 * Reject obviously expensive breakdown queries before submission. Wide
 * unfiltered breakdowns scan vast amounts of data; the per-query
 * `max_execution_time` setting (Item B profiles) catches them eventually,
 * but failing fast gives the user a friendlier message and saves the
 * 15-30s wait until ClickHouse trips its own timeout.
 */
const validateBreakdownQuery = Effect.fn("QueryEngineService.validateBreakdownQuery")(function* (
	request: QueryEngineExecuteRequest,
	range: TimeRangeBounds,
): Effect.fn.Return<void, QueryEngineValidationError> {
	if (request.query.kind !== "breakdown") return

	const ceiling = maxBreakdownRangeSeconds(request.query.source)
	if (range.rangeSeconds > ceiling) {
		return yield* new QueryEngineValidationError({
			message: "Breakdown query time range too large",
			details: [
				`Breakdown queries support a maximum range of ${formatRangeSeconds(ceiling)}`,
				"Narrow the time range or use a timeseries query for wider trends",
			],
			fittingRangeSeconds: ceiling,
		})
	}

	if (
		request.query.source !== "product_events" &&
		range.rangeSeconds > MAX_UNFILTERED_BREAKDOWN_RANGE_SECONDS &&
		!hasNarrowingFilter(request)
	) {
		return yield* new QueryEngineValidationError({
			message: "Breakdown query too broad without filters",
			details: [
				`Breakdowns spanning more than ${formatRangeSeconds(MAX_UNFILTERED_BREAKDOWN_RANGE_SECONDS)} require a serviceName, environment, or similar filter`,
				"Add a filter or narrow the time range",
			],
			fittingRangeSeconds: MAX_UNFILTERED_BREAKDOWN_RANGE_SECONDS,
		})
	}
})

/** Timeseries and the services facets read the 365-day rollups; everything else gets the general ceiling. */
const executeRangeCeiling = (query: QuerySpec): number =>
	query.kind === "timeseries" || (query.kind === "facets" && query.source === "services")
		? MAX_TIMESERIES_RANGE_SECONDS
		: query.kind === "breakdown" && query.source === "product_events"
			? Num.ReducerMax.combine(MAX_QUERY_RANGE_SECONDS, maxBreakdownRangeSeconds(query.source))
			: MAX_QUERY_RANGE_SECONDS

const validateSpec = Effect.fnUntraced(function* (query: QuerySpec) {
	yield* validateTraceAttributeFilters(query)
	yield* validateMetricsAttributeFilters(query)
	yield* validateProductEventsAttributeGrouping(query)
	yield* validateProductEventsNumericMetric(query)
	yield* validateLogsAttributeGrouping(query)
})

export const validateExecute = Effect.fn("QueryEngineService.validateExecute")(function* (
	request: QueryEngineExecuteRequest,
): Effect.fn.Return<TimeRangeBounds, QueryEngineValidationError> {
	const range = yield* validateTimeRange(request, executeRangeCeiling(request.query))
	yield* validateSpec(request.query)
	yield* validatePointBudget(request, range)
	yield* validateListQuery(request, range)
	yield* validateBreakdownQuery(request, range)
	return range
})

export const validateEvaluate = Effect.fn("QueryEngineService.validateEvaluate")(function* (
	request: AlertEvaluateRequest,
): Effect.fn.Return<TimeRangeBounds, QueryEngineValidationError> {
	const range = yield* validateTimeRange(request)
	// Attribute-filter validation only applies to a structured spec; raw SQL is
	// validated by `prepareRawSql` at compile and execute time instead.
	if (request.source.kind === "spec") {
		yield* validateSpec(request.source.query)
	}
	return range
})
