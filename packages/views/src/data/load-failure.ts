import { PublicHttpErrorBodySchema } from "@maple/domain/http/error-policy"
import { displayError } from "@maple/web-data/lib/error-messages"
import { Effect, type Result, String as Str } from "effect"

/**
 * A failed load as the Model keeps it: the public error body `displayError` derives from the
 * failure (title, message, recovery), which is everything `ErrorState` renders. Plain data, so it
 * rides in a Message and survives DevTools replay.
 */
export const LoadFailure = PublicHttpErrorBodySchema
export type LoadFailure = typeof LoadFailure.Type

/** The fixed failure sentences: one per class, so the same outage reads the same on every page. */
export const FAILURE_SENTENCE = {
	backend: "Maple's backend is unavailable.",
	warehouse: "Maple couldn't query your telemetry.",
	sync: "Live sync is unavailable.",
	unknown: "Maple hit an unexpected error.",
} as const

/** A transient failure Maple retries: a dropped, timed-out or failing backend or warehouse. */
export const isTransientOutage = (failure: LoadFailure): boolean =>
	failure.type === "api_error" && failure.retryable && failure.recovery === "retry"

/** Warehouse codes (`warehouse_unavailable`, `warehouse_query_failed`) name the query backend, not the API. */
export const isWarehouseFailure = (failure: LoadFailure): boolean =>
	Str.startsWith("warehouse_")(failure.code)

/** Server outages read as one sentence and the way out; the title already names the subject. */
export const failureMessage = (failure: LoadFailure): string => {
	if (!isTransientOutage(failure)) return failure.message
	if (isWarehouseFailure(failure)) return `${FAILURE_SENTENCE.warehouse} Try again in a moment.`
	return Str.startsWith("@maple/web/errors/")(failure._tag)
		? failure.message
		: `${FAILURE_SENTENCE.backend} Try again in a moment.`
}

export const toLoadFailure = (error: unknown): LoadFailure => {
	const failure = displayError(error)
	return { ...failure, message: failureMessage(failure) }
}

/** A load's outcome, never failing: its value, or its failure as a `LoadFailure`. */
export const settled = <A, E, R>(
	effect: Effect.Effect<A, E, R>,
): Effect.Effect<Result.Result<A, LoadFailure>, never, R> =>
	effect.pipe(Effect.mapError(toLoadFailure), Effect.result)

/** `settled`, then the outcome as a Message (`Completed*({ result })`). Pipeable. */
export const settleTo =
	<A, B>(toMessage: (result: Result.Result<A, LoadFailure>) => B) =>
	<E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<B, never, R> =>
		Effect.map(settled(effect), toMessage)

/** What a reader sees of a failure: two failures with one key read as the same message. */
export const failureKey = (failure: LoadFailure): string => `${failure.title}\n${failureMessage(failure)}`

export const isSameFailure = (a: LoadFailure, b: LoadFailure): boolean => failureKey(a) === failureKey(b)

/** Joins `failureKey`s; never part of a title or message. */
export const FAILURE_KEY_SEPARATOR = "\u0000"
