import { HttpServerRequest } from "effect/http"
import { API_KEY_PREFIX } from "@maple/backend-platform/credential-tokens"
import { CurrentTenant } from "@maple/domain/http"
import { Effect, Layer, String as Str, Option } from "effect"
import { makeResolveTenant } from "@maple/auth"
import { annotateAuthSpan } from "@maple/backend-core/auth/auth-span"
import { CurrentAuditActor } from "@maple/backend-core/auth/audit-actor"
import { recordImpersonation } from "@maple/backend-core/auth/impersonation-audit"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { type AuditedReadSubject, withAuditedRead } from "@maple/backend-core/audit/audit-access"
import { SessionAuthConfig } from "@maple/backend-platform/SessionAuthConfig"
import { OrganizationRegionService } from "@maple/backend-core/org/OrganizationRegionService"
import { getBearerToken } from "./bearer-token"
import { watchHandlerAccess } from "./access-span"
import { recordAccessDenial } from "./audit-denial"
import { checkEndpointAccess } from "./endpoint-gate"
import { provideRequestTenant } from "./request-tenant"
import { OrgMembershipService } from "./OrgMembershipService"

/**
 * The session resolver both layers use. The membership directory looks up an `org:custom`
 * session's permissions; it is required, so a graph that forgets it does not build (the header
 * stays refused).
 */
const sessionResolver = Effect.gen(function* () {
	const env = yield* SessionAuthConfig
	const membership = yield* OrgMembershipService
	return makeResolveTenant(env, { customRoleDirectory: membership.verify })
})

/**
 * Authorization for the internal API: Clerk sessions only.
 *
 * The public `ApiAuthorizationLive` tries an API key first and falls back to a
 * session. This one inverts the posture: an API-key-shaped token is refused
 * outright, because these endpoints are dashboard transport whose request and
 * response shapes change with the UI.
 *
 * The refusal is a prefix test, not a lookup: `API_KEY_PREFIX` identifies the
 * credential without consulting Postgres, so a rejected key costs no database
 * dial on what is the busiest path in the API. Session tokens never match the
 * prefix, so they reach `resolveTenant` exactly as before.
 */
export const SessionAuthorizationLive = Layer.effect(
	CurrentTenant.SessionAuthorization,
	Effect.gen(function* () {
		const audit = yield* AuditLogService
		const regions = yield* OrganizationRegionService
		const resolveTenant = yield* sessionResolver

		return CurrentTenant.SessionAuthorization.of({
			bearer: (httpEffect, options) =>
				Effect.gen(function* () {
					const request = yield* HttpServerRequest.HttpServerRequest

					const token = getBearerToken(request.headers)
					if (token !== undefined && Str.startsWith(API_KEY_PREFIX)(token)) {
						return yield* new CurrentTenant.ApiKeyNotAcceptedError({
							message: "API keys cannot call the internal API; use the /v2 API instead",
						})
					}

					const tenant = yield* resolveTenant(request.headers)
					yield* annotateAuthSpan("session", { orgId: tenant.orgId, userId: tenant.userId })
					yield* regions.ensureServedHere(tenant.orgId)
					yield* recordImpersonation(audit, request, tenant, "dashboard")
					const auditActor = { type: "user", source: "dashboard" } as const
					const caller: AuditedReadSubject = {
						orgId: tenant.orgId,
						actor: { type: "user", userId: tenant.userId },
						source: auditActor.source,
						...Option.match(Option.fromUndefinedOr(tenant.impersonation), {
							onNone: () => undefined,
							onSome: (impersonation) => ({ impersonation }),
						}),
					}
					const recordDenied = recordAccessDenial(audit, request, caller)
					yield* checkEndpointAccess(tenant.permissions, options, recordDenied)
					return yield* httpEffect.pipe(
						watchHandlerAccess(options, recordDenied),
						provideRequestTenant(new CurrentTenant.TenantSchema(tenant)),
						Effect.provideService(CurrentAuditActor, auditActor),
						// Telemetry and replay reads are recorded (see `AuditedRead`).
						withAuditedRead(audit, request, options, caller),
					)
				}),
		})
	}),
)

/**
 * {@link SessionAuthorizationLive} without the region check, for choosing an organization's
 * region in onboarding. Everything else about the session is checked the same way.
 */
export const RegionlessSessionAuthorizationLive = Layer.effect(
	CurrentTenant.RegionlessSessionAuthorization,
	Effect.gen(function* () {
		const audit = yield* AuditLogService
		const resolveTenant = yield* sessionResolver

		return CurrentTenant.RegionlessSessionAuthorization.of({
			bearer: (httpEffect, options) =>
				Effect.gen(function* () {
					const request = yield* HttpServerRequest.HttpServerRequest
					if (Str.startsWith(API_KEY_PREFIX)(getBearerToken(request.headers) ?? "")) {
						return yield* new CurrentTenant.ApiKeyNotAcceptedError({
							message: "API keys cannot call the internal API; use the /v2 API instead",
						})
					}
					const tenant = yield* resolveTenant(request.headers)
					yield* annotateAuthSpan("session", { orgId: tenant.orgId, userId: tenant.userId })
					yield* recordImpersonation(audit, request, tenant, "dashboard")
					const auditActor = { type: "user", source: "dashboard" } as const
					const caller: AuditedReadSubject = {
						orgId: tenant.orgId,
						actor: { type: "user", userId: tenant.userId },
						source: auditActor.source,
						...Option.match(Option.fromUndefinedOr(tenant.impersonation), {
							onNone: () => undefined,
							onSome: (impersonation) => ({ impersonation }),
						}),
					}
					const recordDenied = recordAccessDenial(audit, request, caller)
					yield* checkEndpointAccess(tenant.permissions, options, recordDenied)
					return yield* httpEffect.pipe(
						watchHandlerAccess(options, recordDenied),
						provideRequestTenant(new CurrentTenant.TenantSchema(tenant)),
						Effect.provideService(CurrentAuditActor, auditActor),
						withAuditedRead(audit, request, options, caller),
					)
				}),
		})
	}),
)
