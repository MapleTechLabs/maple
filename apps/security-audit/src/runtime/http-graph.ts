/**
 * `/api/security-audit/*` write and settings routes hosted beside `SecurityAuditWorkflow`.
 * Reads (`SecurityAuditReadsApiGroup`) stay on `apps/api`, which stays warm.
 */
import { MapleSecurityAuditApi } from "@maple/domain/http"
import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { API_CORS_OPTIONS } from "@maple/backend-platform/http/api-cors"
import { ApiErrorBoundaryLive } from "@maple/backend-platform/http/error-boundary"
import { AiCredits } from "@maple/backend-core/billing/AiCredits"
import { SecurityAuditAccess } from "@maple/backend-security/security-audit/SecurityAuditAccess"
import { SecurityAuditRepositorySize } from "@maple/backend-security/security-audit/SecurityAuditRepositorySize"
import { GithubAppClientSecret, GithubAppPrivateKey, GithubAppWebhookSecret } from "@maple/infra/secrets"
import { HttpSecurityAuditLive } from "../routes/security-audit.http"

export const SecurityAuditRoutes = HttpApiBuilder.layer(MapleSecurityAuditApi).pipe(
	Layer.provide(
		HttpSecurityAuditLive.pipe(
			Layer.provide(
				Layer.mergeAll(SecurityAuditAccess.layer, AiCredits.layer, SecurityAuditRepositorySize.layer),
			),
			Layer.provide(
				Layer.mergeAll(
					GithubAppPrivateKey.layer,
					GithubAppClientSecret.layer,
					GithubAppWebhookSecret.layer,
				),
			),
		),
	),
	Layer.provide(ApiErrorBoundaryLive),
	Layer.provideMerge(HttpRouter.cors(API_CORS_OPTIONS)),
)
