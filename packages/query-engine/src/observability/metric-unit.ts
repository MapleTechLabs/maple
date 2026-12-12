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

export interface MetricDeclaredUnit {
	/** The most recently seen declared unit (UCUM, as its SDK sent it), or "" when none is declared in range. */
	readonly unit: string
	/** Other units services declare for the same metric in range: the values may not all be in `unit`. */
	readonly alsoDeclared: ReadonlyArray<string>
}

/**
 * The unit a metric declares. A name has a catalog row per service: the most recently seen
 * declared unit wins, and the others are named so a caller can say the unit is not certain.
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
				declaredUnitOnly: true,
				// One row per service that declares a unit: enough for every service of a large org.
				limit: 1000,
			}),
			{
				orgId: executor.orgId,
				startTime: input.timeRange.startTime,
				endTime: input.timeRange.endTime,
			},
		),
		{ profile: "discovery", context: "metricDeclaredUnit" },
	)
	const units = Arr.dedupe(
		Arr.filter(
			Arr.map(rows, (row) => Str.trim(row.metricUnit)),
			Str.isNonEmpty,
		),
	)
	return {
		unit: Option.getOrElse(Arr.head(units), () => ""),
		alsoDeclared: Arr.drop(units, 1),
	} satisfies MetricDeclaredUnit
})
