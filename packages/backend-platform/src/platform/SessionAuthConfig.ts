import type { AuthEnv } from "@maple/auth"
import { rootPasswordProblem } from "@maple/auth/root-password"
import { optionalRedacted, optionalString, stringWithDefault } from "@maple/infra/config-helpers"
import { Config, Context, Effect, Layer, Option, Redacted } from "effect"
import { EnvValidationError, readAuthMode, refuseBlankDefaultOrg } from "./boot-config"

const sessionAuthConfig = Config.all({
	MAPLE_DEFAULT_ORG_ID: stringWithDefault("MAPLE_DEFAULT_ORG_ID", "default"),
	MAPLE_ENVIRONMENT: stringWithDefault("MAPLE_ENVIRONMENT", "development"),
	MAPLE_ORG_ID_OVERRIDE: optionalString("MAPLE_ORG_ID_OVERRIDE"),
	// Dev-only opt-in: the org pin admits a non-member with their session role.
	MAPLE_ORG_ID_OVERRIDE_ADMITS_NONMEMBERS: stringWithDefault(
		"MAPLE_ORG_ID_OVERRIDE_ADMITS_NONMEMBERS",
		"false",
	).pipe(Config.map((value) => value === "1" || value === "true")),
	MAPLE_ROOT_PASSWORD: optionalRedacted("MAPLE_ROOT_PASSWORD"),
	MAPLE_SESSION_SIGNING_SECRET: optionalRedacted("MAPLE_SESSION_SIGNING_SECRET"),
	CLERK_SECRET_KEY: optionalRedacted("CLERK_SECRET_KEY"),
	CLERK_PUBLISHABLE_KEY: optionalString("CLERK_PUBLISHABLE_KEY"),
	CLERK_JWT_KEY: optionalRedacted("CLERK_JWT_KEY"),
})

const makeSessionAuthConfig = Effect.gen(function* () {
	const env = yield* sessionAuthConfig
	const authMode = yield* readAuthMode
	yield* refuseBlankDefaultOrg(env.MAPLE_DEFAULT_ORG_ID)

	if (authMode !== "clerk" && Option.isNone(env.MAPLE_ROOT_PASSWORD)) {
		return yield* new EnvValidationError({
			message: "MAPLE_ROOT_PASSWORD is required when MAPLE_AUTH_MODE=self_hosted",
		})
	}

	if (authMode === "clerk" && Option.isNone(env.CLERK_SECRET_KEY)) {
		return yield* new EnvValidationError({
			message: "CLERK_SECRET_KEY is required when MAPLE_AUTH_MODE=clerk",
		})
	}

	if (authMode !== "clerk" && Option.isSome(env.MAPLE_ROOT_PASSWORD)) {
		const problem = rootPasswordProblem(Redacted.value(env.MAPLE_ROOT_PASSWORD.value))
		if (problem !== undefined) return yield* new EnvValidationError({ message: problem })
		if (Option.isNone(env.MAPLE_SESSION_SIGNING_SECRET)) {
			yield* Effect.logWarning(
				"MAPLE_SESSION_SIGNING_SECRET is not set; session tokens are signed from the root password. Set it to `openssl rand -base64 32`.",
			)
		}
	}

	return SessionAuthConfig.of({ ...env, MAPLE_AUTH_MODE: authMode })
})

/** What verifies and issues sessions, for a Worker that serves signed-in requests. */
export class SessionAuthConfig extends Context.Service<SessionAuthConfig, AuthEnv>()(
	"@maple/backend/lib/SessionAuthConfig",
) {
	static readonly layer = Layer.effect(this, makeSessionAuthConfig)
}
