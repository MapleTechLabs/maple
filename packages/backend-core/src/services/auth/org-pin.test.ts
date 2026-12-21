import { assert, it } from "@effect/vitest"
import { makeResolveTenant } from "@maple/auth"
import { Cause, ConfigProvider, Effect, Exit, Layer } from "effect"
import { SessionAuthConfig } from "@maple/backend-platform/SessionAuthConfig"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"

// A session in org_123 that is not a member of the pinned org.
const nonMemberSession = async () => ({
	isAuthenticated: true,
	message: null,
	toAuth: () => ({
		isAuthenticated: true,
		tokenType: "session_token",
		userId: "user_123",
		orgId: "org_123",
		orgRole: "org:admin",
	}),
})

const envWith = (extra: Record<string, string>) =>
	EnvTestLive.pipe(
		Layer.provideMerge(
			ConfigProvider.layer(
				ConfigProvider.fromUnknown({
					TINYBIRD_HOST: "https://api.tinybird.co",
					TINYBIRD_TOKEN: "test-token",
					// A multi-org deployment on Tinybird runs tenant reads on an org-scoped token.
					TINYBIRD_SIGNING_KEY: "test-signing-key",
					TINYBIRD_WORKSPACE_ID: "test-workspace",
					MAPLE_AUTH_MODE: "clerk",
					CLERK_SECRET_KEY: "sk_test_123",
					CLERK_JWT_KEY: "jwt_test_123",
					MAPLE_ORG_ID_OVERRIDE: "org_pinned",
					MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64"),
					MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
					...extra,
				}),
			),
		),
	)

const resolvePinned = Effect.gen(function* () {
	const env = yield* SessionAuthConfig
	return yield* makeResolveTenant(env, { authenticateClerkRequest: nonMemberSession })({
		authorization: "Bearer test-token",
	}).pipe(Effect.exit)
})

it.effect("MAPLE_ORG_ID_OVERRIDE with the deployment's Env", () =>
	Effect.gen(function* () {
		// MAPLE_ENVIRONMENT is unset in both cases, so the Env reads it as development.
		// refuses a non-member without the opt-in
		yield* Effect.gen(function* () {
			const exit = yield* resolvePinned
			assert.isTrue(Exit.isFailure(exit))
			if (Exit.isFailure(exit)) {
				assert.include(Cause.pretty(exit.cause), "OrganizationAccessDeniedError")
			}
		}).pipe(Effect.provide(envWith({})))

		// admits a non-member only with the explicit development opt-in
		yield* Effect.gen(function* () {
			const exit = yield* resolvePinned
			assert.isTrue(Exit.isSuccess(exit))
		}).pipe(Effect.provide(envWith({ MAPLE_ORG_ID_OVERRIDE_ADMITS_NONMEMBERS: "true" })))
	}),
)
