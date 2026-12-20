/**
 * The internal dashboard's config-sourced env, and the deploy-time inputs of its Tinybird read
 * JWT. The Worker gets the signed JWT; the signing key never leaves the deploy.
 */
import { Clock, Config, Effect, Number as Num, type Redacted } from "effect"
import type { MapleRegion, MapleStage } from "@maple/infra/cloudflare"
import { merge, requiredPlain, requirePlainEntry, selfObservabilityEnv } from "@maple/infra/env"
import { tinybirdReadJwt } from "@maple/infra/secret-slot-keys"
import * as Secrets from "@maple/infra/secrets"
import { internalReadJwtPayload } from "./tinybird-scopes.ts"

/** The Zero Trust team domain (`<team>.cloudflareaccess.com`): the Access JWT's issuer. */
export const ACCESS_TEAM_DOMAIN_ENV = "MAPLE_ACCESS_TEAM_DOMAIN"
/** The Access application's AUD tag, from the deploy's Application resource. */
export const ACCESS_AUD_ENV = "MAPLE_ACCESS_AUD"
/** The D1 database the collector writes and the pages read. */
export const INTERNAL_D1_BINDING = "INTERNAL_DB"
/** The read-only Postgres Hyperdrive config. Never `MAPLE_DB`, which is read-write. */
export const INTERNAL_PG_BINDING = "MAPLE_INTERNAL_DB"

export const internalConfiguredEnv = (stage: MapleStage, region: MapleRegion) =>
	merge(
		selfObservabilityEnv(stage, region),
		requirePlainEntry("TINYBIRD_HOST"),
		requirePlainEntry("MAPLE_INTERNAL_ORG_ID"),
		requirePlainEntry(ACCESS_TEAM_DOMAIN_ENV),
	)

export interface InternalReadJwtInputs {
	readonly signingKey: Redacted.Redacted
	readonly workspaceId: string
	readonly internalOrgId: string
}

/** What the read JWT is signed from, read only through `resolveDerived`. */
export const internalReadJwtInputs: Config.Config<InternalReadJwtInputs> = Config.all({
	signingKey: Secrets.TinybirdSigningKey.requiredValue,
	workspaceId: requiredPlain("TINYBIRD_WORKSPACE_ID"),
	internalOrgId: requiredPlain("MAPLE_INTERNAL_ORG_ID"),
})

/** Signs the read JWT, valid 90 days from now. */
export const signInternalReadJwt = (inputs: InternalReadJwtInputs) =>
	Clock.currentTimeMillis.pipe(
		Effect.map((nowMs) =>
			tinybirdReadJwt(
				inputs.signingKey,
				internalReadJwtPayload({
					workspaceId: inputs.workspaceId,
					internalOrgId: inputs.internalOrgId,
					nowSeconds: Num.round(Num.divideUnsafe(nowMs, 1000), 0),
				}),
			),
		),
	)
