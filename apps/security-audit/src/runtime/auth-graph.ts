import { EdgeCacheServiceLive } from "@maple/backend-platform/CacheBackendLive"
import { Env } from "@maple/backend-platform/Env"
import { SessionAuthConfig } from "@maple/backend-platform/SessionAuthConfig"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { OrgMembershipService } from "@maple/backend-core/auth/OrgMembershipService"
import { SessionAuthorizationLive } from "@maple/backend-core/auth/SessionAuthorizationLive"
import { OrganizationRegionService } from "@maple/backend-core/org/OrganizationRegionService"
import { Layer } from "effect"

/** Session-only auth graph for `/api/security-audit/*` writes and settings. */
export const SecurityAuditAuthLive = Layer.mergeAll(SessionAuthorizationLive).pipe(
	Layer.provideMerge(AuthService.layer),
	Layer.provideMerge(OrganizationRegionService.layer),
	// This Worker always binds the audit queue and never lists entries, so it needs no warehouse.
	Layer.provideMerge(AuditLogService.layerQueueOnly),
	Layer.provideMerge(OrgMembershipService.layer),
	Layer.provideMerge(Layer.mergeAll(Env.layer, SessionAuthConfig.layer, EdgeCacheServiceLive)),
)
