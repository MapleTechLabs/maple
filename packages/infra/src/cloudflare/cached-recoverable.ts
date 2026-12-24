import { Cause, Effect, Exit } from "effect"

/**
 * Single-flight `Effect.cached` that forgets failures, so a transient build failure is retried.
 * Waiters await a Promise, not a `Deferred`: workerd resumes a promise in the awaiting request's
 * I/O context, while a `Deferred` would resume it inside the first request's.
 *
 * The first caller runs the build. When it is cancelled, a waiter builds again: the interrupt
 * belongs to that caller alone.
 */
export const cachedRecoverable = <A, E, R>(
	self: Effect.Effect<A, E, R>,
): Effect.Effect<Effect.Effect<A, E, R>> =>
	Effect.sync(() => {
		let success: Exit.Exit<A, E> | undefined
		let inFlight: Promise<Exit.Exit<A, E>> | undefined
		// Uninterruptible around the build: a cancel between publishing `inFlight` and guarding it
		// would leave a promise nobody settles, and every later caller waiting on it.
		const cached: Effect.Effect<A, E, R> = Effect.uninterruptibleMask((restore) =>
			Effect.gen(function* () {
				if (success !== undefined) return yield* success
				if (inFlight !== undefined) {
					const run = inFlight
					const exit = yield* restore(Effect.promise(() => run))
					if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
						return yield* restore(cached)
					return yield* exit
				}
				let settle!: (exit: Exit.Exit<A, E>) => void
				// @effect-diagnostics-next-line newPromise:off -- a native Promise hands the waiter back to its own Workers I/O context
				inFlight = new Promise((resolve) => {
					settle = resolve
				})
				return yield* restore(self).pipe(
					Effect.onExit((exit) =>
						Effect.sync(() => {
							if (Exit.isSuccess(exit)) success = exit
							inFlight = undefined
							settle(exit)
						}),
					),
				)
			}),
		)
		return cached
	})
