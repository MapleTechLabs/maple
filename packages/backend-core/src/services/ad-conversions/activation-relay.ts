/**
 * How the default region, which alone holds ad sign-ups and serves the export, learns of an
 * activation in another region. Every region uses the same Clerk instance, so the other region
 * leaves the time in the user's private metadata, which only Maple's backend can read or write.
 */
import * as Clerk from "@distilled.cloud/clerk"
import type { ClerkApi } from "@maple/auth"
import { Array as Arr, Effect, HashMap, Option, Schema } from "effect"
import { decodeAdClick } from "./ad-click"

const PrivateMetadata = Schema.Struct({ adActivatedAt: Schema.Number.check(Schema.isInt()) })

const activatedAtIn = (user: Clerk.User): Option.Option<number> =>
	Option.map(Schema.decodeUnknownOption(PrivateMetadata)(user.private_metadata), (m) => m.adActivatedAt)

/** Leaves the activation time on a user an ad brought, once; returns whether it was written. */
export const leaveActivation = Effect.fnUntraced(function* (
	clerk: ClerkApi,
	userId: string,
	activatedAt: number,
) {
	const user = yield* clerk.run(Clerk.getUser({ user_id: userId })).pipe(
		Effect.asSome,
		Effect.catchIf(
			(error) => error.status === 404,
			() => Effect.succeedNone,
		),
	)
	if (Option.isNone(user) || Option.isSome(activatedAtIn(user.value))) return false
	if (decodeAdClick(user.value.unsafe_metadata, user.value.created_at)._tag !== "Valid") return false
	yield* clerk.run(
		Clerk.updateUserMetadata({ user_id: userId, private_metadata: { adActivatedAt: activatedAt } }),
	)
	return true
})

/** The activation times other regions left on these users. */
export const readActivations = Effect.fnUntraced(function* (clerk: ClerkApi, userIds: ReadonlyArray<string>) {
	// Clerk filters by at most 100 user ids per call.
	const pages = yield* Effect.forEach(
		Arr.chunksOf(userIds, 100),
		(chunk) => clerk.run(Clerk.getUserList({ user_id: [...chunk], limit: chunk.length })),
		{ concurrency: 2 },
	)
	// Without `pagination: "cursor"` Clerk answers a bare array; the SDK types both shapes.
	const users = Arr.flatMap(pages, (body) => (Arr.isArray(body) ? body : body.data))
	return HashMap.fromIterable(
		Arr.flatMap(users, (user) =>
			Option.toArray(Option.map(activatedAtIn(user), (at) => [user.id, at] as const)),
		),
	)
})
