import { Array as Arr, Effect, Option, String as Str } from "effect"
import type { MetricType } from "@maple/domain/query-engine"
import * as CH from "../ch"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type { TimeRange } from "./types"

export interface MetricDeclaredUnitInput {
	readonly metricName: string
	readonly metricType: MetricType
	readonly service?: string
	readonly timeRange: TimeRange
}

/**
 * The unit a metric declares (UCUM, as its SDK sent it), or "" when it declares none in range.
 * A name has a catalog row per service; the most recently seen declared unit wins.
 */
export const metricDeclaredUnit = Effect.fn("Observability.metricDeclaredUnit")(function* (
	input: MetricDeclaredUnitInput,
) {
	const executor = yield* WarehouseExecutor
	yield* Effect.annotateCurrentSpan({ orgId: executor.orgId, "maple.query.metric_name": input.metricName })
	const rows = yield* executor.compiledQuery(
		CH.compile(
			CH.listMetricsQuery({
				exactName: input.metricName,
				metricType: input.metricType,
				...(input.service === undefined ? undefined : { serviceName: input.service }),
				limit: 50,
			}),
			{
				orgId: executor.orgId,
				startTime: input.timeRange.startTime,
				endTime: input.timeRange.endTime,
			},
		),
		{ profile: "discovery", context: "metricDeclaredUnit" },
	)
	return Option.getOrElse(
		Arr.findFirst(
			Arr.map(rows, (row) => Str.trim(row.metricUnit)),
			Str.isNonEmpty,
		),
		() => "",
	)
})
