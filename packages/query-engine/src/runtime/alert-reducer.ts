import type { QueryEngineAlertObservation, QueryEngineAlertReducer } from "@maple/domain/query-engine"
import { ENGINE_UNGROUPED_GROUP_KEY } from "@maple/query-client"
import { Number as Num, Array as Arr, Match, Option, Result } from "effect"
import type { BucketGroupObs, GroupedAlertObservation } from "./ports"

const applyAlertReducer = (
	observations: ReadonlyArray<QueryEngineAlertObservation>,
	reducer: QueryEngineAlertReducer,
): number | null => {
	const values = Arr.filterMap(observations, (observation) =>
		observation.hasData && observation.value != null
			? Result.succeed(observation.value)
			: Result.failVoid,
	)

	if (values.length === 0) {
		return null
	}

	return Match.value(reducer).pipe(
		Match.when("identity", () => Option.getOrNull(Arr.head(values))),
		Match.when("sum", () => Arr.reduce(values, 0, (sum, value) => Num.sum(sum, value))),
		Match.when("avg", () =>
			Num.divideUnsafe(
				Arr.reduce(values, 0, (sum, value) => Num.sum(sum, value)),
				values.length,
			),
		),
		Match.when("min", () => Num.ReducerMin.combineAll(values)),
		Match.when("max", () => Num.ReducerMax.combineAll(values)),
		Match.exhaustive,
	)
}

/**
 * Reduce per-bucket observations into a single GroupedAlertObservation per
 * group. Used by the unified alert `evaluate` path which executes the same
 * dashboard timeseries queries that widgets use, then collapses each group's
 * bucket series with the configured reducer.
 */
export const reducePerGroupObservations = (
	byGroup: Map<string, Array<QueryEngineAlertObservation>>,
	reducer: QueryEngineAlertReducer,
): ReadonlyArray<GroupedAlertObservation> => {
	const result: Array<GroupedAlertObservation> = []
	for (const [groupKey, observations] of byGroup.entries()) {
		const reducedValue = applyAlertReducer(observations, reducer)
		const totalSampleCount = Arr.reduce(observations, 0, (sum, o) => Num.sum(sum, o.sampleCount))
		const hasData = Arr.some(observations, (o) => o.hasData)
		result.push({
			groupKey,
			value: reducedValue,
			sampleCount: totalSampleCount,
			hasData,
		})
	}
	return result
}

/**
 * The single reduce tail: collapse per-(bucket, group) observations into one
 * `GroupedAlertObservation` per group. An empty result still yields a single
 * ungrouped no-data observation so the alert engine can apply its configured
 * no-data behavior.
 */
export const reduceAlertBuckets = (
	obs: ReadonlyArray<BucketGroupObs>,
	reducer: QueryEngineAlertReducer,
): ReadonlyArray<GroupedAlertObservation> => {
	const byGroup = new Map<string, Array<QueryEngineAlertObservation>>()
	for (const o of obs) {
		const entry = { value: o.value, sampleCount: o.sampleCount, hasData: o.sampleCount > 0 }
		const list = byGroup.get(o.groupKey)
		if (list) list.push(entry)
		else byGroup.set(o.groupKey, [entry])
	}
	if (byGroup.size === 0) {
		byGroup.set(ENGINE_UNGROUPED_GROUP_KEY, [{ value: null, sampleCount: 0, hasData: false }])
	}
	return reducePerGroupObservations(byGroup, reducer)
}
