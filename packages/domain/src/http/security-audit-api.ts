import { HttpApi, OpenApi } from "effect/http-api"
import { ApiSchemaErrors, ApiUnexpectedErrors } from "./api-boundary"
import { SecurityAuditApiGroup } from "./security-audit"

/**
 * What the security-audit Worker serves over HTTP: `/api/security-audit/*` writes and settings.
 * Separate from `MapleAiApi` because `SecurityAuditWorkflow` and its endpoints live in the
 * dedicated `apps/security-audit` Worker, while `apps/api` forwards writes/settings there over
 * a service binding and serves reads (`SecurityAuditReadsApiGroup`) itself.
 */
export class MapleSecurityAuditApi extends HttpApi.make("MapleSecurityAuditApi")
	.add(SecurityAuditApiGroup)
	.middleware(ApiSchemaErrors)
	.middleware(ApiUnexpectedErrors)
	.annotateMerge(
		OpenApi.annotations({
			title: "Maple Security Audit API",
			version: "1.0.0",
			description:
				"Private dashboard transport for scheduled security audit writes and settings. Not public API, not documented, not stable — do not build against it.",
		}),
	) {}
