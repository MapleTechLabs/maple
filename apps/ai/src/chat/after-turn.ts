/**
 * `AfterResponse` for a chat turn: best-effort work (an audit entry's queue send) runs beside the
 * turn instead of on each tool call's path, and the turn's runtime waits for it before closing.
 */
import { AfterResponse } from "@maple/backend/platform/after-response"
import { Effect, FiberSet, Layer } from "effect"

/** Longest a closing turn waits for its deferred work; a send has its own, shorter timeout. */
const DRAIN_TIMEOUT = "10 seconds"

export const AfterTurnLive = Layer.effect(
	AfterResponse,
	Effect.gen(function* () {
		const pending = yield* FiberSet.make<void, never>()
		// Added after the set's own release, so it runs first: drain, then interrupt what is left.
		yield* Effect.addFinalizer(() =>
			FiberSet.awaitEmpty(pending).pipe(
				Effect.timeoutOrElse({
					duration: DRAIN_TIMEOUT,
					orElse: () =>
						Effect.flatMap(FiberSet.size(pending), (count) =>
							Effect.logWarning(
								"[ChatTurn] deferred work still pending at turn end; interrupting it",
							).pipe(Effect.annotateLogs({ pending: count })),
						),
				}),
			),
		)
		return (work: Effect.Effect<void>) => FiberSet.run(pending, work).pipe(Effect.asVoid)
	}),
)
