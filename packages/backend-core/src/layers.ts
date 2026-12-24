import { Layer } from "effect"
import { ApiKeysService } from "./services/org/ApiKeysService"
import { AuditLogService } from "./services/audit/AuditLogService"
import { AuditTrailService } from "./services/audit-trail/AuditTrailService"
import { AuthService } from "./services/auth/AuthService"
import { AutumnClient } from "./services/billing/autumn-http"
import { BillingCustomerResolver } from "./services/billing/BillingCustomerResolver"
import { BillingOrgService } from "./services/billing/BillingOrgService"
import { CliDeviceAuthService } from "./services/auth/CliDeviceAuthService"
import { DailySpendService } from "./services/billing/DailySpendService"
import { DemoService } from "./services/org/DemoService"
import { EnterpriseSsoService } from "./services/org/enterprise-sso/EnterpriseSsoService"
import { IngestAttributeMappingService } from "./services/org/IngestAttributeMappingService"
import { IngestRulePreviewService } from "./services/org/IngestRulePreviewService"
import { IngestRuleService } from "./services/org/IngestRuleService"
import { McpConnectionsService } from "./services/auth/McpConnectionsService"
import { McpOAuthService } from "./services/auth/McpOAuthService"
import { MigrationService } from "./services/migration/MigrationService"
import { MigrationFilesService } from "./services/migration/import/MigrationFilesService"
import { OnboardingAgentRunService } from "./services/onboarding/OnboardingAgentRunService"
import { OrgClickHouseRuntimeConfig } from "./services/org/OrgClickHouseRuntimeConfig"
import { OrgClickHouseSettingsService } from "./services/org/OrgClickHouseSettingsService"
import { OrgIngestKeysService } from "./services/org/OrgIngestKeysService"
import { OrgMembersService } from "./services/org/OrgMembersService"
import { OrgOpenRouterKeyService } from "./services/org/OrgOpenRouterKeyService"
import { OrganizationFeatureFlagsService } from "./services/org/OrganizationFeatureFlagsService"
import { OrganizationService } from "./services/org/OrganizationService"
import { PaidOrgs } from "./services/billing/PaidOrgs"
import { PreviewSignInService } from "./services/auth/PreviewSignInService"
import { ProbeService } from "./services/org/ProbeService"
import { PromqlQueryService } from "./services/promql/PromqlQueryService"
import { QueryEngineService } from "./services/warehouse/QueryEngineService"
import { RetentionService } from "./services/retention/RetentionService"
import { SelfHostedLoginRateLimiter } from "./services/auth/SelfHostedLoginRateLimiter"
import { SignalPresenceService } from "./services/org/SignalPresenceService"
import { SourceUsageService } from "./services/org/SourceUsageService"
import { SourcesService } from "./services/org/SourcesService"
import { StripeClient } from "./services/billing/stripe-http"
import { TelemetryReadService } from "./services/warehouse/TelemetryReadService"
import { WarehouseQueryService } from "./services/warehouse/WarehouseQueryService"

/** Core auth, org, billing, warehouse, retention, and audit services. */
export const CoreServicesLive = Layer.mergeAll(
	AuthService.layer,
	ApiKeysService.layer,
	CliDeviceAuthService.layer,
	McpOAuthService.layer,
	McpConnectionsService.layer,
	PreviewSignInService.layer,
	SelfHostedLoginRateLimiter.layer,
	OrgMembersService.layer,
	OrgIngestKeysService.layer,
	SourcesService.layer,
	SourceUsageService.layer,
	OrgClickHouseRuntimeConfig.layer,
	OrgClickHouseSettingsService.layer,
	OrganizationService.layer,
	OrganizationFeatureFlagsService.layer,
	OrgOpenRouterKeyService.layer,
	EnterpriseSsoService.layer,
	IngestAttributeMappingService.layer,
	IngestRuleService.layer,
	IngestRulePreviewService.layer,
	ProbeService.layer,
	RetentionService.layer,
	SignalPresenceService.layer,
	DemoService.layer,
	OnboardingAgentRunService.layer,
	MigrationService.layer,
	MigrationFilesService.layer,
	AutumnClient.layer,
	StripeClient.layer,
	DailySpendService.layer,
	BillingCustomerResolver.layer,
	BillingOrgService.layer,
	PaidOrgs.layer,
	AuditLogService.layer,
	AuditTrailService.layer,
	WarehouseQueryService.layer,
	QueryEngineService.layer,
	PromqlQueryService.layer,
	TelemetryReadService.layer,
)
