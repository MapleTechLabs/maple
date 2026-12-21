import { displayError, isUnexpectedError } from "@maple/web-data/lib/error-messages"
import { DateTime, Effect, Option, Predicate, String as Str } from "effect"

/**
 * An endpoint or transport error's own displayable message (public error bodies, network outages,
 * timeouts, 5xx), otherwise the screen's fallback copy.
 */
export const endpointMessage = (error: unknown, fallback: string): string => {
	const displayed = displayError(error)
	if (!isUnexpectedError(displayed)) return displayed.message
	return Predicate.hasProperty(error, "_tag") &&
		typeof error._tag === "string" &&
		Str.startsWith("@maple/http/errors/")(error._tag) &&
		Predicate.hasProperty(error, "message") &&
		typeof error.message === "string" &&
		error.message.length > 0
		? error.message
		: fallback
}

/** `new Date(iso).toLocaleTimeString()`, read in a Command: the browser's locale and zone. */
export const localeTimeOf = (iso: string): Effect.Effect<string> =>
	Effect.sync(() =>
		Option.match(DateTime.make(iso), {
			onNone: () => "Invalid Date",
			onSome: (dateTime) =>
				DateTime.toDateUtc(
					DateTime.makeUnsafe(DateTime.toEpochMillis(dateTime)),
				).toLocaleTimeString(),
		}),
	)
