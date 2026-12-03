/** Reading an infra page's query results: its value and its failure. */
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"

export const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
	Option.getOrNull(AsyncResult.value(result))

/** A read's failure while it has no answer to show (a defect reads as one); null otherwise. */
export const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	valueOf(result) !== null
		? null
		: AsyncResult.matchWithError(result, {
				onInitial: () => null,
				onError: (failure): LoadFailure | null => failure,
				onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
				onSuccess: () => null,
			})
