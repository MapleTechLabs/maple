import { Layer } from "effect"
import { ExternalDataSourceServiceLive } from "./services/data-sources/ExternalDataSourceService"
import { AwsConnectionService } from "./services/integrations/AwsConnectionService"
import { AwsEventsService } from "./services/integrations/AwsEventsService"
import { AwsIngestService } from "./services/integrations/AwsIngestService"
import { AwsEventsRateLimiter } from "./services/integrations/aws/AwsEventsRateLimiter"
import { ChatWorkspaceService } from "./services/integrations/ChatWorkspaceService"
import { CloudflareAnalyticsService } from "./services/integrations/CloudflareAnalyticsService"
import { GcpConnectorService } from "./services/integrations/GcpConnectorService"
import { IntegrationInventoryService } from "./services/integrations/IntegrationInventoryService"
import { PlanetScaleConnectionService } from "./services/integrations/PlanetScaleConnectionService"
import { PlanetScaleDiscoveryService } from "./services/integrations/PlanetScaleDiscoveryService"
import { PlanetScaleService } from "./services/integrations/PlanetScaleService"
import { PlanetScaleWebhookService } from "./services/integrations/PlanetScaleWebhookService"
import { RailwayMetricsService } from "./services/integrations/RailwayMetricsService"
import { ScrapeTargetRuntimeService } from "./services/integrations/ScrapeTargetRuntimeService"
import { ScrapeTargetsService } from "./services/integrations/ScrapeTargetsService"
import { SearchConsoleImportService } from "./services/integrations/SearchConsoleImportService"
import { SearchConsoleService } from "./services/integrations/SearchConsoleService"
import { SourceRemovalService } from "./services/integrations/SourceRemovalService"
import { SupabaseConnectionService } from "./services/integrations/SupabaseConnectionService"
import { SupabaseInsightsService } from "./services/integrations/SupabaseInsightsService"
import { SupabaseLogsService } from "./services/integrations/SupabaseLogsService"
import { VercelIntegrationService } from "./services/integrations/VercelIntegrationService"
import { CloudflareOAuthService } from "./services/integrations/oauth/CloudflareOAuthService"
import { GoogleOAuthService } from "./services/integrations/oauth/GoogleOAuthService"
import { LinearOAuthService } from "./services/integrations/oauth/LinearOAuthService"
import { PlanetScaleOAuthService } from "./services/integrations/oauth/PlanetScaleOAuthService"
import { SupabaseOAuthService } from "./services/integrations/oauth/SupabaseOAuthService"
import { PlanetScaleWebhookQueue } from "./services/integrations/planetscale/PlanetScaleWebhookQueue"

/** Cloud, SaaS, OAuth, scrape target, chat workspace, and external data source services. */
export const IntegrationsServicesLive = Layer.mergeAll(
	AwsConnectionService.layer,
	AwsEventsService.layer,
	AwsEventsRateLimiter.layer,
	AwsIngestService.layer,
	GcpConnectorService.layer,
	CloudflareOAuthService.layer,
	CloudflareAnalyticsService.layer,
	LinearOAuthService.layer,
	GoogleOAuthService.layer,
	SearchConsoleService.layer,
	SearchConsoleImportService.layer,
	PlanetScaleOAuthService.layer,
	PlanetScaleDiscoveryService.layer,
	PlanetScaleConnectionService.layer,
	PlanetScaleService.layer,
	PlanetScaleWebhookService.layer,
	PlanetScaleWebhookQueue.layer,
	SupabaseOAuthService.layer,
	SupabaseConnectionService.layer,
	SupabaseLogsService.layer,
	SupabaseInsightsService.layer,
	RailwayMetricsService.layer,
	VercelIntegrationService.layer,
	ScrapeTargetsService.layer,
	ScrapeTargetRuntimeService.layer,
	IntegrationInventoryService.layer,
	SourceRemovalService.layer,
	ChatWorkspaceService.layer,
	ExternalDataSourceServiceLive,
)
