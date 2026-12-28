/** A polled read as the Security Center's scan pages show it. */
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"

type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>

const lastFailureOf = <A>(read: Read<A>): LoadFailure | null =>
	AsyncResult.matchWithError(read, {
		onInitial: () => null,
		onSuccess: () => null,
		onError: (error): LoadFailure | null => error,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
	})

const isRefusal = (failure: LoadFailure): boolean =>
	failure.type === "permission_error" || failure.type === "authentication_error"

/** The read's value; one failed poll keeps the last one, a refusal does not. */
export const valueOf = <A>(read: Read<A>): A | null => {
	const failure = lastFailureOf(read)
	return failure !== null && isRefusal(failure) ? null : Option.getOrNull(AsyncResult.value(read))
}

/** The failure to show in place of the read: none while an earlier value stands in for it. */
export const failureOf = <A>(read: Read<A>): LoadFailure | null =>
	valueOf(read) === null ? lastFailureOf(read) : null
