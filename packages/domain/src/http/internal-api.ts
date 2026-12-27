import { HttpApi, OpenApi } from "effect/http-api"
import { AgentFeedbackTriageApiGroup } from "./agent-feedback-triage"
import { AiModelsInternalApiGroup } from "./ai-models"
import { AiEvaluationsInternalApiGroup } from "./ai-evaluations"
import { AiSessionsInternalApiGroup } from "./ai-sessions"
import { McpInternalApiGroup } from "./mcp"
import { AiTriageApiGroup } from "./ai-triage"
import { BillingApiGroup } from "./billing"
import { CodeReviewApiGroup } from "./code-review"
import { DemoApiGroup } from "./demo"
import { AuditTrailApiGroup } from "./audit-trail"
import { CloudSecurityApiGroup } from "./cloud-security"
import { ComplianceApiGroup } from "./compliance"
import { DeviceSecurityApiGroup } from "./device-security"
import { SecurityFindingsApiGroup } from "./security-findings"
import { AnthropicCostApiGroup } from "./anthropic-cost"
import { FeatureRequestApiGroup } from "./feature-requests"
import { CloudflareCostApiGroup } from "./cloudflare-cost"
import { OpenAiCostApiGroup } from "./openai-cost"
import { MorphCostApiGroup } from "./morph-cost"
import { DependencyScanApiGroup } from "./dependency-scan"
import { RepoScanApiGroup } from "./repo-scan"
import { DigestApiGroup } from "./digest"
import { SetupEmailApiGroup } from "./setup-email"
import { ErrorsApiGroup } from "./errors"
import { GithubCostApiGroup } from "./github-cost"
import { IntegrationsApiGroup } from "./integrations"
import { OpenRouterCostApiGroup } from "./openrouter-cost"
import { CostBudgetsApiGroup } from "./cost-budgets"
import { CostServiceLinksApiGroup } from "./cost-service-links"
import { OpenRouterKeyApiGroup } from "./openrouter-key"
import { EnterpriseSsoApiGroup } from "./enterprise-sso"
import { PlanetScaleCostApiGroup } from "./planetscale-cost"
import { OrgClickHouseSettingsApiGroup } from "./org-clickhouse-settings"
import {
	OrganizationCreationApiGroup,
	OrganizationRegionApiGroup,
	OrganizationsApiGroup,
} from "./organizations"
import { QueryEngineApiGroup } from "./query-engine"
import { RolesApiGroup } from "./roles"
import { SavedViewsApiGroup } from "./saved-views"
import { SecurityAuditReadsApiGroup } from "./security-audit"
import { ServiceMapWorldApiGroup } from "./service-map-world"
import { SessionReplaysInternalApiGroup } from "./session-replay"
import { UsersInternalApiGroup } from "./users"
import { VercelCostApiGroup } from "./vercel-cost"
import { GcpCostApiGroup } from "./gcp-cost"
import { ApiSchemaErrors, ApiUnexpectedErrors } from "./api-boundary"

/**
 * The dashboard's private transport.
 *
 * Deliberately a separate `HttpApi` from `MapleApi` rather than another group
 * inside it, so the groups here carry session-only authorization without
 * loosening it for anything else. Nothing here appears in the API reference.
 *
 * What belongs here is transport whose request and response shapes are allowed
 * to change with the UI — raw SQL, generic query documents, dashboard-builder
 * facet discovery, infrastructure drill-downs — plus the dashboard-only product
 * workflows (checkout and billing controls, digest subscriptions, saved explorer views, demo seeding,
 * AI-triage settings, the error-issue workflow, integration and code-review
 * settings, organization setup, BYO ClickHouse configuration) that were never
 * public API and lived under `/api` until the v1 API was retired. Nothing here is a stable
 * public contract, and nothing here should be promoted to `/v2` without a
 * deliberate redesign of its shape first. See `docs/http-api-migration.md`.
 *
 * `billingPublic` deliberately stays on `MapleApi`: the plan catalog is served
 * unauthenticated so a token-settle gap renders prices instead of a 401, which
 * session-only authorization would defeat.
 *
 * It shares `MapleApi`'s error envelope (`api-boundary.ts`), which `apps/web` decodes.
 */
export class MapleInternalApi extends HttpApi.make("MapleInternalApi")
	.add(AgentFeedbackTriageApiGroup)
	.add(AiModelsInternalApiGroup)
	.add(AiSessionsInternalApiGroup)
	.add(AiEvaluationsInternalApiGroup)
	.add(AiTriageApiGroup)
	.add(AuditTrailApiGroup)
	.add(BillingApiGroup)
	.add(CloudSecurityApiGroup)
	.add(ComplianceApiGroup)
	.add(CodeReviewApiGroup)
	.add(DemoApiGroup)
	.add(DependencyScanApiGroup)
	.add(RepoScanApiGroup)
	.add(DigestApiGroup)
	.add(ErrorsApiGroup)
	.add(DeviceSecurityApiGroup)
	.add(SecurityFindingsApiGroup)
	.add(IntegrationsApiGroup)
	.add(McpInternalApiGroup)
	.add(OpenRouterKeyApiGroup)
	.add(EnterpriseSsoApiGroup)
	.add(OpenRouterCostApiGroup)
	.add(CloudflareCostApiGroup)
	.add(AnthropicCostApiGroup)
	.add(FeatureRequestApiGroup)
	.add(OpenAiCostApiGroup)
	.add(MorphCostApiGroup)
	.add(GithubCostApiGroup)
	.add(PlanetScaleCostApiGroup)
	.add(VercelCostApiGroup)
	.add(GcpCostApiGroup)
	.add(CostBudgetsApiGroup)
	.add(CostServiceLinksApiGroup)
	.add(OrgClickHouseSettingsApiGroup)
	.add(OrganizationsApiGroup)
	.add(OrganizationCreationApiGroup)
	.add(OrganizationRegionApiGroup)
	.add(QueryEngineApiGroup)
	.add(RolesApiGroup)
	.add(SavedViewsApiGroup)
	// The security audit's reads; its writes stay on the ai Worker (`MapleAiApi`).
	.add(SecurityAuditReadsApiGroup)
	.add(ServiceMapWorldApiGroup)
	.add(SetupEmailApiGroup)
	.add(SessionReplaysInternalApiGroup)
	.add(UsersInternalApiGroup)
	.middleware(ApiSchemaErrors)
	.middleware(ApiUnexpectedErrors)
	.annotateMerge(
		OpenApi.annotations({
			title: "Maple Internal API",
			version: "1.0.0",
			description:
				"Private dashboard transport. Not public API, not documented, not stable — do not build against it.",
		}),
	) {}
