import { Effect, Option, Redacted } from "effect"
import { Clock } from "effect"
import { MODEL_OIDC_AUDIENCE, modelOidcIssuer } from "@maple/domain/model-oidc"
import { MODEL_TOKEN_SECONDS, makeOidcSigner } from "../integrations/aws/oidc"
import type { ResolvedModelProvider } from "./OrgModelProviderService"

/**
 * What a run needs to reach the org's endpoint, stated structurally so a provider package can take
 * it without this one depending on that package: a stored key or a token minted for the turn.
 */
export interface OrgModelCredential {
	readonly provider: Exclude<ResolvedModelProvider["provider"], "maple">
	readonly protocol: ResolvedModelProvider["protocol"]
	readonly baseUrl?: string
	readonly model?: string
	readonly credential: Redacted.Redacted
}

/** The two env values federation needs, read off a raw env record. */
export interface ModelOidcEnv {
	readonly MAPLE_AWS_OIDC_SIGNING_KEY: Option.Option<Redacted.Redacted>
	readonly MAPLE_API_BASE_URL: string
}

export const oidcEnvFrom = (env: Record<string, unknown>): ModelOidcEnv => {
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
 * The org's provider as a model stack takes it, with the credential in hand.
 *
 * A federated row stores nothing, so the token is minted here, per run, from this deployment's
 * issuer; the endpoint verifies it against `{api}/oidc/models/jwks.json`. A deployment with no
 * signing key yields `undefined`, so the run falls back to Maple's account rather than failing.
 */
export const choiceForRun = (
	resolved: ResolvedModelProvider,
	env: ModelOidcEnv,
): Effect.Effect<OrgModelCredential | undefined> =>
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
						const token = yield* signer.mint(`org:${resolved.orgId}:${resolved.provider}:model`, now)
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
