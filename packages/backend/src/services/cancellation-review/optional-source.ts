import { Cause, type Duration, Effect } from "effect"
import { summarizeCause } from "@maple/backend/platform/describe-cause"

/**
 * How long any one source may take; a slow one is left out of the report. Every
 * read has one, so a review always ends well inside its claim's lease.
 */
const SOURCE_TIMEOUT = "30 seconds"

/** A source that could not be read in time is `null` in the report, never the end of it. */
export const optional = <A, E>(
	name: string,
	read: Effect.Effect<A, E>,
	timeout: Duration.Input = SOURCE_TIMEOUT,
): Effect.Effect<A | null> =>
	read.pipe(
		Effect.timeout(timeout),
		Effect.map((value): A | null => value),
		Effect.catchCause((cause) =>
			Cause.hasInterruptsOnly(cause)
				? Effect.interrupt
				: Effect.logWarning("cancellation review could not read a source").pipe(
						Effect.annotateLogs({ source: name, error: summarizeCause(cause) }),
						Effect.as(null),
					),
		),
		Effect.withSpan("CancellationReviewService.readSource", {
			attributes: { "maple.cancellation.source": name },
		}),
	)
