import { Layer } from "effect"
import { EdgeCacheServiceLive } from "@maple/backend-platform/CacheBackendLive"
import { ConfigLive } from "./config"
import {
	ApnsPrivateKey,
	AutumnWebhookSecret,
	ClerkWebhookSecret,
	CloudflareOAuthClientSecret,
	GithubAppClientSecret,
	GithubAppPrivateKey,
	GithubAppWebhookSecret,
	GoogleAdsConversionsPassword,
	LinearOAuthClientSecret,
	PlanetScaleOAuthClientSecret,
	PreviewSigninKey,
	ProductEventsIngestKey,
	ScraperInternalToken,
	SearchConsoleClientSecret,
	StatusDomainsApiToken,
	StripeSecretKey,
	SupabaseOAuthClientSecret,
	SupportSlackBotToken,
} from "@maple/infra/secrets"
import { CoreServicesLive } from "@maple/backend-core/layers"
import { ProductEventsService } from "@maple/backend-core/product-events/ProductEventsService"
import { VcsServicesLive } from "@maple/backend-vcs/layers"
import { IntegrationsServicesLive } from "@maple/backend-integrations/layers"
import { NotificationsServicesLive } from "@maple/backend-notifications/layers"
import { ErrorsServicesLive } from "@maple/backend-errors/layers"
import { DetectedIssueWriterLive } from "@maple/backend-errors/DetectedIssueWriterLive"
import { ObservabilityServicesLive } from "@maple/backend-observability/layers"
import { AlertingServicesLive } from "@maple/backend-alerting/layers"
import { InvestigationAlertHooksLive } from "@maple/backend-alerting/InvestigationAlertHooksLive"
import { CostServicesLive } from "@maple/backend-cost/layers"
import { CostBudgetSourceLive } from "@maple/backend-cost/CostBudgetSource"
import { IntegrationCostLifecycleLive } from "@maple/backend-cost/IntegrationCostLifecycleLive"
import { PrReviewServicesLive } from "@maple/backend-pr-review/layers"
import { SecurityServicesLive } from "@maple/backend-security/layers"
import { AwsSecurityEventHandlerLive } from "@maple/backend-security/cloud-security/AwsSecurityEventHandlerLive"
import { IntegrationSecurityLifecycleLive } from "@maple/backend-security/cloud-security/IntegrationSecurityLifecycleLive"
import { LifecycleServicesLive } from "@maple/backend-lifecycle/layers"
import { CancellationReviewQueue } from "@/services/cancellation-review/CancellationReviewQueue"
import { FeatureRequestService } from "@/services/feature-requests/FeatureRequestService"
import { SavedViewsService } from "@/services/saved-views/SavedViewsService"
import { SupportChannelService } from "@/services/support/SupportChannelService"

/** The secrets the api's services and routes read, each bound to this Worker (`resources/env.ts`). */
const ApiSecretsLive = Layer.mergeAll(
	ApnsPrivateKey.layer,
	AutumnWebhookSecret.layer,
	ClerkWebhookSecret.layer,
	CloudflareOAuthClientSecret.layer,
	GithubAppClientSecret.layer,
	GithubAppPrivateKey.layer,
	GithubAppWebhookSecret.layer,
	GoogleAdsConversionsPassword.layer,
	LinearOAuthClientSecret.layer,
	PlanetScaleOAuthClientSecret.layer,
	PreviewSigninKey.layer,
	ProductEventsIngestKey.layer,
	ScraperInternalToken.layer,
	SearchConsoleClientSecret.layer,
	StatusDomainsApiToken.layer,
	StripeSecretKey.layer,
	SupabaseOAuthClientSecret.layer,
	SupportSlackBotToken.layer,
)

/** API-local services owned directly by `apps/api`. */
const ApiLocalServicesLive = Layer.mergeAll(
	CancellationReviewQueue.layer,
	FeatureRequestService.layer,
	SavedViewsService.layer,
	SupportChannelService.layer,
)

/** Cross-domain port implementations wired at the Worker composition root. */
const CrossDomainPortsLive = Layer.mergeAll(
	ProductEventsService.layer,
	CostBudgetSourceLive,
	IntegrationCostLifecycleLive,
	IntegrationSecurityLifecycleLive,
	AwsSecurityEventHandlerLive,
	InvestigationAlertHooksLive,
	DetectedIssueWriterLive,
)

/**
 * Services the HTTP routes read, at group build or per request; each domain package owns its
 * internal service graph, while cross-domain ports and secrets are composed here.
 */
export const HttpServicesLive = Layer.mergeAll(
	VcsServicesLive,
	IntegrationsServicesLive,
	NotificationsServicesLive,
	ErrorsServicesLive,
	ObservabilityServicesLive,
	AlertingServicesLive,
	CostServicesLive,
	PrReviewServicesLive,
	SecurityServicesLive,
	LifecycleServicesLive,
	ApiLocalServicesLive,
).pipe(
	Layer.provideMerge(CoreServicesLive),
	Layer.provideMerge(CrossDomainPortsLive),
	Layer.provideMerge(Layer.mergeAll(ConfigLive, ApiSecretsLive, EdgeCacheServiceLive)),
)
