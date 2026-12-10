import { MODEL_OIDC_AUDIENCE, modelOidcIssuer } from "@maple/domain/model-oidc"
import { type ResolvedModelProvider } from "@maple/backend/services/org/OrgModelProviderService"
import {
	MODEL_TOKEN_SECONDS,
	makeOidcSigner,
} from "@maple/backend/services/integrations/aws/oidc"
import { Clock, Effect, Option, Redacted } from "effect"
import type { OrgModelProviderChoice } from "@maple/ai-platform/llm"

/**
 * The two env values federation needs, read off the Worker's raw env record.
 *
 * The turn's runtime input carries the raw record, not the decoded `Env` service — yielding `Env`
 * inside the turn's program collapses its requirement to `unknown`, which the ManagedRuntime refuses.
 */
export const oidcEnvFrom = (
	env: Record<string, unknown>,
): {
	readonly MAPLE_AWS_OIDC_SIGNING_KEY: Option.Option<Redacted.Redacted>
	readonly MAPLE_API_BASE_URL: string
} => {
	const key = env.MAPLE_AWS_OIDC_SIGNING_KEY
	const apiBaseUrl = env.MAPLE_API_BASE_URL
	return {
		MAPLE_API_BASE_URL: typeof apiBaseUrl === "string" ? apiBaseUrl : "",
		MAPLE_AWS_OIDC_SIGNING_KEY:
			typeof key === "string"
				? Option.some(Redacted.make(key))
				: Redacted.isRedacted(key)
					? Option.some(key as Redacted.Redacted)
					: Option.none(),
	}
}

/**
 * The org's provider as the model stack takes it, with the credential in hand.
 *
 * A federated row stores nothing, so the token is minted here, per turn, from this deployment's
 * issuer — the endpoint verifies it against `{api}/oidc/models/jwks.json`. A deployment with no
 * signing key yields `undefined`: the turn falls back to Maple's account rather than failing.
 */
export const choiceForRun = (
	resolved: ResolvedModelProvider,
	env: {
		readonly MAPLE_AWS_OIDC_SIGNING_KEY: Option.Option<Redacted.Redacted>
		readonly MAPLE_API_BASE_URL: string
	},
): Effect.Effect<OrgModelProviderChoice | undefined> =>
	Effect.gen(function* () {
		const credential: Option.Option<Redacted.Redacted> =
			resolved.credential === "workload_identity"
				? yield* Effect.gen(function* () {
						const signingKey = env.MAPLE_AWS_OIDC_SIGNING_KEY
						if (Option.isNone(signingKey)) return Option.none<Redacted.Redacted>()
						const signer = yield* makeOidcSigner(
							modelOidcIssuer(env.MAPLE_API_BASE_URL),
							MODEL_OIDC_AUDIENCE,
							signingKey.value,
							MODEL_TOKEN_SECONDS,
						)
						const now = yield* Clock.currentTimeMillis
						const token = yield* signer.mint(`org:${resolved.provider}:model`, now)
						return Option.some(token)
					}).pipe(
						Effect.catchTag("@maple/backend/integrations/AwsOidcKeyError", () =>
							Effect.succeed(Option.none<Redacted.Redacted>()),
						),
					)
				: resolved.apiKey

		if (Option.isNone(credential) || resolved.provider === "maple") return undefined
		return {
			provider: resolved.provider,
			protocol: resolved.protocol,
			...(Option.isSome(resolved.baseUrl) ? { baseUrl: resolved.baseUrl.value } : undefined),
			...(Option.isSome(resolved.model) ? { model: resolved.model.value } : undefined),
			credential: credential.value,
		}
	})
