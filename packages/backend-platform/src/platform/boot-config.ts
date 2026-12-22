/** What the config services validated at boot (`Env` and the capability configs) share. */
import { parseAuthMode } from "@maple/auth/auth-mode"
import { stringWithDefault } from "@maple/infra/config-helpers"
import { Effect, Schema, String as Str } from "effect"

/** Fatal misconfiguration discovered at startup: fails the layer build, so the worker refuses to boot. */
export class EnvValidationError extends Schema.TaggedError<EnvValidationError>()(
	"@maple/backend/lib/EnvValidationError",
	{ message: Schema.String },
) {}

/** `MAPLE_AUTH_MODE`, normalized. An unknown mode refuses to boot. */
export const readAuthMode = Effect.gen(function* () {
	const raw = yield* stringWithDefault("MAPLE_AUTH_MODE", "self_hosted")
	return yield* Effect.fromResult(parseAuthMode(raw)).pipe(
		Effect.mapError((message) => new EnvValidationError({ message })),
	)
})

/** A default org of spaces would own nothing and match nothing. */
export const refuseBlankDefaultOrg = (defaultOrgId: string) =>
	Str.trim(defaultOrgId) === ""
		? Effect.fail(new EnvValidationError({ message: "MAPLE_DEFAULT_ORG_ID cannot be empty" }))
		: Effect.void
