/** The session and billing reads every dashboard page load starts with, without the full route graph. */
import { ApiAuthorizationLive } from "@maple/backend-core/auth/ApiAuthorizationLive"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { DeviceCredentialsService } from "@maple/backend-core/auth/DeviceCredentialsService"
import { OrgMembershipService } from "@maple/backend-core/auth/OrgMembershipService"
import { SessionAuthorizationLive } from "@maple/backend-core/auth/SessionAuthorizationLive"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { AutumnClient } from "@maple/backend-core/billing/autumn-http"
import { BillingCustomerResolver } from "@maple/backend-core/billing/BillingCustomerResolver"
import { BillingOrgService } from "@maple/backend-core/billing/BillingOrgService"
import { DailySpendService } from "@maple/backend-core/billing/DailySpendService"
import { StripeClient } from "@maple/backend-core/billing/stripe-http"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { OrganizationRegionService } from "@maple/backend-core/org/OrganizationRegionService"
import { OrganizationService } from "@maple/backend-core/org/OrganizationService"
import { ProductEventsService } from "@maple/backend-core/product-events/ProductEventsService"
import { EdgeCacheServiceLive } from "@maple/backend-platform/CacheBackendLive"
import { API_CORS_OPTIONS } from "@maple/backend-platform/http/api-cors"
import { ApiErrorBoundaryLive } from "@maple/backend-platform/http/error-boundary"
import { PrReviewAnalyticsService } from "@maple/backend-pr-review/PrReviewAnalyticsService"
import { MapleApi, MapleInternalApi } from "@maple/domain/http"
import { ProductEventsIngestKey, StripeSecretKey } from "@maple/infra/secrets"
import { Layer } from "effect"
import { FetchHttpClient, HttpRouter } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { HttpAuthLive } from "@/routes/auth.http"
import { HttpBillingLive } from "@/routes/internal/billing.http"
import { NotFoundRouter } from "@/routes/not-found.http"
import { ConfigLive } from "./config"

// Already-decorated groups under their own API ids, as in `query-http-graph`.
const AuthApi = HttpApi.make("MapleApi").add(MapleApi.groups.auth)
const BillingApi = HttpApi.make("MapleInternalApi").add(MapleInternalApi.groups.billing)

export const BootRoutes = Layer.mergeAll(
	HttpApiBuilder.layer(AuthApi).pipe(Layer.provide(HttpAuthLive), Layer.provide(ApiErrorBoundaryLive)),
	HttpApiBuilder.layer(BillingApi).pipe(
		Layer.provide(HttpBillingLive),
		Layer.provide(ApiErrorBoundaryLive),
	),
	Layer.fresh(NotFoundRouter),
).pipe(
	Layer.provideMerge(HttpRouter.cors(API_CORS_OPTIONS)),
	Layer.provideMerge(Layer.mergeAll(ApiAuthorizationLive, SessionAuthorizationLive)),
	// `provideMerge`, as in `query-http-graph`: a service hidden here is a 500 in every handler.
	Layer.provideMerge(
		Layer.mergeAll(
			ApiKeysService.layer,
			AuditLogService.layer,
			AuthService.layer,
			AutumnClient.layer,
			BillingCustomerResolver.layer,
			BillingOrgService.layer,
			DailySpendService.layer,
			DeviceCredentialsService.layer,
			OrganizationRegionService.layer,
			OrganizationService.layer,
			OrgMembershipService.layer,
			PrReviewAnalyticsService.layer,
			ProductEventsService.layer,
			StripeClient.layer,
		),
	),
	Layer.provideMerge(FetchHttpClient.layer),
	Layer.provideMerge(
		Layer.mergeAll(ConfigLive, EdgeCacheServiceLive, ProductEventsIngestKey.layer, StripeSecretKey.layer),
	),
)
