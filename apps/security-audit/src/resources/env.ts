/**
 * The security-audit Worker's config-sourced env, resolved as one `Config`.
 * Holds only what `SecurityAuditWorkflow` and `/api/security-audit/*` writes/settings read.
 */
import type { MapleDomains, MapleRegion, MapleStage } from "@maple/infra/cloudflare"
import { coreServerEnv, githubAppSourceEnv, merge, optionalPlain, sessionEnv } from "@maple/infra/env"
import * as Secrets from "@maple/infra/secrets"

export const securityAuditConfiguredEnv = (input: {
	readonly stage: MapleStage
	readonly region: MapleRegion
	readonly domains: MapleDomains
	/** Whether this deploy has a sandbox Worker. */
	readonly sandbox: boolean
}) =>
	merge(
		coreServerEnv(input.stage, input.region, input.domains),
		sessionEnv,
		githubAppSourceEnv,
		optionalPlain("MAPLE_LLM_PROVIDER"),
		optionalPlain("MAPLE_OPENROUTER_PROVIDER_ORDER"),
		optionalPlain("MAPLE_AUDIT_DISCOVERY_MODEL_OPENROUTER"),
		optionalPlain("MAPLE_AUDIT_VALIDATION_MODEL_OPENROUTER"),
		Secrets.OpenRouterApiKey.optional,
		// Maple's own org: the only one whose model and tool spans carry full content.
		optionalPlain("MAPLE_INTERNAL_ORG_ID"),
		// Required wherever a sandbox Worker deploys: without it repository reads and execution fail.
		...(input.sandbox ? [Secrets.SandboxInternalServiceToken.required] : []),
	)
