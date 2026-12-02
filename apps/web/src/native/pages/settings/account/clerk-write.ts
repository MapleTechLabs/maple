import { Effect, Result } from "effect"
import type { ClerkUserResource } from "../../../../platform/clerk"
import {
	type ClerkActionError,
	clerkTry,
	clerkTryReverified,
	currentClerkUser,
} from "../../../../platform/clerk"

// The `/account` tabs' writes: a call on the signed-in Clerk user, settled into a message with
// Clerk's own failure text.

export const withUser = <A>(
	fallback: string,
	run: (user: ClerkUserResource) => Promise<A>,
): Effect.Effect<A, ClerkActionError> =>
	Effect.flatMap(currentClerkUser, (user) => clerkTry(fallback, () => run(user)))

/** A write Clerk refuses for a stale session opens its re-verification challenge, then retries. */
export const withUserReverified = <A>(
	fallback: string,
	run: (user: ClerkUserResource) => Promise<A>,
): Effect.Effect<A, ClerkActionError> =>
	Effect.flatMap(currentClerkUser, (user) => clerkTryReverified(fallback, () => run(user)))

/** The write's outcome as `Result<void, message>` for a Completed message. */
export const settled =
	<B>(toMessage: (result: Result.Result<void, string>) => B) =>
	<A>(effect: Effect.Effect<A, ClerkActionError>): Effect.Effect<B> =>
		effect.pipe(
			Effect.asVoid,
			Effect.mapError((error) => error.message),
			Effect.result,
			Effect.map(toMessage),
		)

/** The write's outcome as one of two messages, the failure in Clerk's own words. */
export const settledWith =
	<A, B, C>(onSuccess: (value: A) => B, onFailure: (error: string) => C) =>
	(effect: Effect.Effect<A, ClerkActionError>): Effect.Effect<B | C> =>
		Effect.match(effect, { onSuccess, onFailure: (error): B | C => onFailure(error.message) })
