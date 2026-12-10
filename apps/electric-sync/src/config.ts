import { type AuthEnv, parseAuthMode, rootPasswordProblem } from "@maple/auth"
import { optionalRedacted, optionalString, stringWithDefault } from "@maple/infra/config-helpers"
import { Config, Context, Effect, Layer, Option, Redacted, Result, Schema, String as Str } from "effect"

// Only the Electric upstream (`ELECTRIC_*`) and the `AuthEnv` fields `makeResolveTenant` reads,
// never the full `@maple/api` `Env`, so this worker needs none of the API's other variables.

/**
 * A boot-time configuration value the process cannot run without. Fails the
 * layer build; the tag plus `variable` is what makes the log say which one.
 */
class SyncConfigInvalidError extends Schema.TaggedError<SyncConfigInvalidError>()(
	"@maple/electric-sync/SyncConfigInvalidError",
	{ variable: Schema.String, message: Schema.String },
) {}

export interface SyncConfigValues extends AuthEnv {
	readonly ELECTRIC_URL: Option.Option<string>
	readonly ELECTRIC_SECRET: Option.Option<Redacted.Redacted>
}

const syncConfig = Config.all({
	// Electric upstream: base URL of the Electric HTTP API (docker `electric`
	// locally, self-hosted ECS `apps/electric` in prod) + optional API secret.
	// Absent ELECTRIC_URL disables sync (the proxy 503s).
	ELECTRIC_URL: optionalString("ELECTRIC_URL"),
	ELECTRIC_SECRET: optionalRedacted("ELECTRIC_SECRET"),
	// Auth (mirrors the AuthEnv subset of @maple/api's Env — same defaults).
	MAPLE_AUTH_MODE: stringWithDefault("MAPLE_AUTH_MODE", "self_hosted"),
	MAPLE_DEFAULT_ORG_ID: stringWithDefault("MAPLE_DEFAULT_ORG_ID", "default"),
	MAPLE_ORG_ID_OVERRIDE: optionalString("MAPLE_ORG_ID_OVERRIDE"),
	MAPLE_ORG_ID_OVERRIDE_ADMITS_NONMEMBERS: stringWithDefault(
		"MAPLE_ORG_ID_OVERRIDE_ADMITS_NONMEMBERS",
		"false",
	).pipe(Config.map((value) => value === "1" || value === "true")),
	// Same default as @maple/api's Env; deploys derive it from the stage.
	MAPLE_ENVIRONMENT: stringWithDefault("MAPLE_ENVIRONMENT", "development"),
	MAPLE_ROOT_PASSWORD: optionalRedacted("MAPLE_ROOT_PASSWORD"),
	MAPLE_SESSION_SIGNING_SECRET: optionalRedacted("MAPLE_SESSION_SIGNING_SECRET"),
	CLERK_SECRET_KEY: optionalRedacted("CLERK_SECRET_KEY"),
	CLERK_PUBLISHABLE_KEY: optionalString("CLERK_PUBLISHABLE_KEY"),
	CLERK_JWT_KEY: optionalRedacted("CLERK_JWT_KEY"),
})

// Fail fast at layer build on the same fatal misconfigurations `@maple/api`'s
// Env catches — a missing self-hosted password or Clerk secret would otherwise
// surface as a per-request defect instead of a startup error.
const makeSyncConfig = Effect.gen(function* () {
	const config: SyncConfigValues = yield* syncConfig
	const parsedAuthMode = parseAuthMode(config.MAPLE_AUTH_MODE)
	if (Result.isFailure(parsedAuthMode)) {
		return yield* new SyncConfigInvalidError({
			variable: "MAPLE_AUTH_MODE",
			message: parsedAuthMode.failure,
		})
	}
	const authMode = parsedAuthMode.success

	if (Str.trim(config.MAPLE_DEFAULT_ORG_ID).length === 0) {
		return yield* new SyncConfigInvalidError({
			variable: "MAPLE_DEFAULT_ORG_ID",
			message: "MAPLE_DEFAULT_ORG_ID cannot be empty",
		})
	}

	if (authMode !== "clerk" && Option.isNone(config.MAPLE_ROOT_PASSWORD)) {
		return yield* new SyncConfigInvalidError({
			variable: "MAPLE_ROOT_PASSWORD",
			message: "MAPLE_ROOT_PASSWORD is required when MAPLE_AUTH_MODE=self_hosted",
		})
	}

	const rootPasswordIssue =
		authMode === "clerk"
			? undefined
			: Option.match(config.MAPLE_ROOT_PASSWORD, {
					onNone: () => undefined,
					onSome: (password) => rootPasswordProblem(Redacted.value(password)),
				})
	if (rootPasswordIssue !== undefined) {
		return yield* new SyncConfigInvalidError({
			variable: "MAPLE_ROOT_PASSWORD",
			message: rootPasswordIssue,
		})
	}

	if (authMode === "clerk" && Option.isNone(config.CLERK_SECRET_KEY)) {
		return yield* new SyncConfigInvalidError({
			variable: "CLERK_SECRET_KEY",
			message: "CLERK_SECRET_KEY is required when MAPLE_AUTH_MODE=clerk",
		})
	}

	return SyncConfig.of({ ...config, MAPLE_AUTH_MODE: authMode })
})

export class SyncConfig extends Context.Service<SyncConfig, SyncConfigValues>()(
	"@maple/electric-sync/SyncConfig",
) {
	static readonly layer = Layer.effect(this, makeSyncConfig)
}
