/**
 * The whole timeseries path: run the set, merge, apply the comparison window.
 *
 * Everything a chart needs from a stored `QuerySet`, given only a host that can
 * execute one `QuerySpec`.
 */

import { Number as Num, Effect, Array as Arr, Option, Predicate } from "effect"
import type { QueryComparisonMode, QuerySet } from "@maple/query-model"
import { parseWarehouseDateTime, formatWarehouseDateTime } from "../datetime"
import type { FormulaDraft, QueryRunResult } from "../formula-results"
import type { EmptyRangeFallbackStrategy } from "./bucketing"
import { NO_QUERY_DATA_MESSAGE, QuerySetInputError, QuerySetNoDataError } from "./errors"
import type { QuerySetExecutor } from "./port"
import {
	appendPercentChangeSeries,
	collectHiddenResultIds,
	combineRows,
	countSuccessfulQuerySeries,
	hasAnySeriesData,
	mergeQueryRunResults,
	shiftRunResults,
	toDisplayNameById,
} from "./series-merge"
import { runQuerySetWindow, type QuerySetQueryDiagnostics } from "./window"

export interface TimeseriesQuerySetDiagnostics {
	readonly primaryWindow: { readonly startTime: string; readonly endTime: string }
	readonly comparison: {
		readonly mode: QueryComparisonMode
		readonly includePercentChange: boolean
		readonly shiftedByMs: number
		readonly previousStartTime: string | null
		readonly previousEndTime: string | null
		/** Each previous-window series as the rows key it, with the current series it shadows. */
		readonly previousSeries: ReadonlyArray<PreviousSeries>
		/** A plotted previous-window query's failure; `null` when that window ran, data or not. */
		readonly previousError: string | null
	}
	readonly queries: ReadonlyArray<QuerySetQueryDiagnostics>
	readonly previousQueries: ReadonlyArray<QuerySetQueryDiagnostics>
}

export interface PreviousSeries {
	readonly name: string
	/** `null`: this window has no series for the same group. */
	readonly current: string | null
}

export interface TimeseriesQuerySetResult {
	readonly rows: ReadonlyArray<Record<string, string | number>>
	readonly diagnostics: TimeseriesQuerySetDiagnostics
}

export interface RunTimeseriesQuerySetInput {
	readonly querySet: QuerySet
	readonly startTime: string
	readonly endTime: string
	/** Defaults to no widening. Only explore surfaces pass one. */
	readonly fallback?: EmptyRangeFallbackStrategy
	/**
	 * How many points the caller can display (its pixel width). When set, auto
	 * buckets follow the width model instead of the fixed 100-point policy —
	 * see `BucketResolutionOptions`. Dashboard widgets send it; nothing else does.
	 */
	readonly maxDataPoints?: number
}

const OPERATION = "runTimeseriesQuerySet"

/**
 * Diagnostics are always computed, never gated behind a `debug` flag.
 *
 * They were already assembled unconditionally and then thrown away unless the
 * caller asked; and since both hosts of this runner already hold the result
 * in-process, returning them costs nothing on the wire.
 */
export const runTimeseriesQuerySet = Effect.fnUntraced(function* <E>(
	executor: QuerySetExecutor<E>,
	input: RunTimeseriesQuerySetInput,
) {
	const { querySet } = input

	const formulas: FormulaDraft[] = Arr.map(querySet.formulas ?? [], (formula) => ({
		id: formula.id,
		name: formula.name,
		expression: formula.expression,
		legend: formula.legend,
	}))
	const hiddenResultIds = collectHiddenResultIds({
		queries: querySet.queries,
		formulas: querySet.formulas,
	})
	const isPlotted = (result: QueryRunResult): boolean => !hiddenResultIds.has(result.queryId)
	const comparison = {
		mode: querySet.comparison?.mode ?? "none",
		includePercentChange: querySet.comparison?.includePercentChange ?? true,
	}

	// `hidden` queries still run — a formula that references one needs its
	// numbers — so only `enabled` filters here.
	const enabledQueries = Arr.filter(querySet.queries, (query) => query.enabled !== false)
	if (enabledQueries.length === 0) {
		return yield* new QuerySetInputError({
			operation: OPERATION,
			message: "No enabled queries to run",
		})
	}

	const currentWindow = yield* runQuerySetWindow(executor, {
		queries: enabledQueries,
		formulas,
		startTime: input.startTime,
		endTime: input.endTime,
		...(!(input.fallback === undefined) ? { fallback: input.fallback } : undefined),
		...(!(input.maxDataPoints === undefined)
			? { bucket: { maxDataPoints: input.maxDataPoints } }
			: undefined),
	})

	if (countSuccessfulQuerySeries(currentWindow.queryResults) === 0) {
		const details = Arr.flatMap(currentWindow.queryResults, (result) =>
			typeof result.error === "string" && result.error.length > 0 ? [result.error] : [],
		)
		return yield* new QuerySetNoDataError({
			message: details[0] ?? NO_QUERY_DATA_MESSAGE,
			details,
		})
	}

	const allResults = currentWindow.allResults

	if (!Arr.some(allResults, (result) => result.status === "success" && hasAnySeriesData(result.data))) {
		const firstError = Option.getOrUndefined(
			Option.map(
				Arr.findFirst(allResults, (result) => Predicate.isTruthy(result.error)),
				(result) => result.error,
			),
		)
		return yield* new QuerySetNoDataError({
			message: firstError ?? "No successful query results",
			details: firstError === undefined || firstError === null ? [] : [firstError],
		})
	}

	// Data came back, but nothing plottable did — say why rather than drawing an empty chart the
	// reader would blame on the time range. On a ratio widget the plotted series is the formula,
	// so its own failure (an unknown reference, no overlapping buckets) is the useful message.
	if (!Arr.some(allResults, (result) => isPlotted(result) && hasAnySeriesData(result.data))) {
		const plottedError = Option.getOrUndefined(
			Option.map(
				Arr.findFirst(
					allResults,
					(result: QueryRunResult) => isPlotted(result) && Predicate.isTruthy(result.error),
				),
				(result) => result.error,
			),
		)
		return yield* new QuerySetInputError({
			operation: OPERATION,
			message: plottedError ?? "Every query and formula with data is hidden — nothing to plot",
		})
	}

	const displayNameById = toDisplayNameById([
		...enabledQueries,
		...Arr.map(formulas, (formula) => ({
			id: formula.id,
			name: formula.name,
			legend: formula.legend,
		})),
	])

	// ORDER MATTERS: `usedSeriesNames` is shared, and the current window must
	// claim its names before the previous one, or ` (prev)` series would take the
	// unsuffixed spellings.
	const usedSeriesNames = new Set<string>()
	const mergedCurrent = mergeQueryRunResults(Arr.filter(allResults, isPlotted), displayNameById, {
		usedSeriesNames,
	})
	const mergedSets = [mergedCurrent]

	const startMs = parseWarehouseDateTime(input.startTime)
	const endMs = parseWarehouseDateTime(input.endTime)
	const shiftMs = Number.isFinite(startMs) && Number.isFinite(endMs) ? Num.subtract(endMs, startMs) : 0
	let previousStartTime: string | null = null
	let previousEndTime: string | null = null
	let mergedPrevious: ReturnType<typeof mergeQueryRunResults> | null = null
	let previousDiagnostics: ReadonlyArray<QuerySetQueryDiagnostics> = []
	let previousError: string | null = null

	if (comparison.mode === "previous_period" && shiftMs > 0) {
		previousStartTime = formatWarehouseDateTime(Num.subtract(startMs, shiftMs))
		previousEndTime = formatWarehouseDateTime(Num.subtract(endMs, shiftMs))
		// `allowFallback: false`: widening the comparison window would compare the
		// requested period against a differently-sized one.
		const previousWindow = yield* runQuerySetWindow(executor, {
			queries: enabledQueries,
			formulas,
			startTime: previousStartTime,
			endTime: previousEndTime,
			allowFallback: false,
			...(!(input.fallback === undefined) ? { fallback: input.fallback } : undefined),
			...(!(input.maxDataPoints === undefined)
				? { bucket: { maxDataPoints: input.maxDataPoints } }
				: undefined),
		})
		previousDiagnostics = previousWindow.diagnostics

		const plottedPrevious = Arr.filter(previousWindow.allResults, isPlotted)
		previousError = Option.getOrNull(
			Arr.findFirst(plottedPrevious, (result) =>
				result.status === "error"
					? Option.some(result.error ?? "The previous period failed to load")
					: Option.none(),
			),
		)
		const shiftedPreviousResults = shiftRunResults(plottedPrevious, shiftMs)
		mergedPrevious = mergeQueryRunResults(shiftedPreviousResults, displayNameById, {
			seriesSuffix: " (prev)",
			usedSeriesNames,
		})
		mergedSets.push(mergedPrevious)
	}

	const rows = combineRows(mergedSets)
	if (comparison.mode === "previous_period" && comparison.includePercentChange && mergedPrevious) {
		appendPercentChangeSeries(
			rows,
			mergedCurrent.seriesNameByStableKey,
			mergedPrevious.seriesNameByStableKey,
		)
	}

	return {
		rows,
		diagnostics: {
			primaryWindow: { startTime: input.startTime, endTime: input.endTime },
			comparison: {
				mode: comparison.mode,
				includePercentChange: comparison.includePercentChange,
				shiftedByMs: shiftMs > 0 ? shiftMs : 0,
				previousStartTime,
				previousEndTime,
				previousSeries: Arr.map(
					[...(mergedPrevious?.seriesNameByStableKey ?? [])],
					([stableKey, name]) => ({
						name,
						current: mergedCurrent.seriesNameByStableKey.get(stableKey) ?? null,
					}),
				),
				previousError,
			},
			queries: currentWindow.diagnostics,
			previousQueries: previousDiagnostics,
		},
	} satisfies TimeseriesQuerySetResult
})
