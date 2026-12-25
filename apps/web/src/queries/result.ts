/** Shared helpers for reading `AsyncResult` values and failures across native pages. */
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"

/** The value when `result` is `Success`, else `null` (drops stale values during failure). */
export const successValueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
	AsyncResult.isSuccess(result) ? result.value : null

/** The latest known value of `result` (kept across refreshes/failures), or `null` before first load. */
export const latestValueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
	Option.getOrNull(AsyncResult.value(result))

/** The failure of a failed query result (converting defects via `toLoadFailure`), else `null`. */
export const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

/** Match a query result as empty (initial), failed (error or defect), or loaded data. */
export const matchRead = <A, B>(
	result: AsyncResult.AsyncResult<A, LoadFailure>,
	cases: Readonly<{ onEmpty: () => B; onFailure: (failure: LoadFailure) => B; onData: (value: A) => B }>,
): B =>
	AsyncResult.matchWithError(result, {
		onInitial: cases.onEmpty,
		onError: cases.onFailure,
		onDefect: (defect) => cases.onFailure(toLoadFailure(defect)),
		onSuccess: ({ value }) => cases.onData(value),
	})
