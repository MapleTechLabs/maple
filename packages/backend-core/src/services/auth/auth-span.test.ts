import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { annotateAuthSpan } from "./auth-span"

it.effect("annotateAuthSpan", () =>
	Effect.gen(function* () {
		// tags the current span as api_key with the key id
		yield* Effect.gen(function* () {
			yield* annotateAuthSpan("api_key", {
				orgId: "org_test",
				userId: "user_test",
				keyId: "key_test",
			})
			const span = yield* Effect.currentSpan
			assert.strictEqual(span.attributes.get("maple.auth.method"), "api_key")
			assert.strictEqual(span.attributes.get("orgId"), "org_test")
			assert.strictEqual(span.attributes.get("tenant.userId"), "user_test")
			assert.strictEqual(span.attributes.get("maple.api_key.id"), "key_test")
		}).pipe(Effect.withSpan("test-root"))

		// tags the current span as session and omits the key id
		yield* Effect.gen(function* () {
			yield* annotateAuthSpan("session", { orgId: "org_test", userId: "user_test" })
			const span = yield* Effect.currentSpan
			assert.strictEqual(span.attributes.get("maple.auth.method"), "session")
			assert.strictEqual(span.attributes.get("maple.api_key.id"), undefined)
		}).pipe(Effect.withSpan("test-root"))
	}),
)
