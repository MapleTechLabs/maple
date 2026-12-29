import { HttpServerRequest } from "effect/http"
import { CurrentTenant, UnauthorizedError } from "@maple/domain/http"
import { Effect, Layer, Option } from "effect"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { makeResolveTenant } from "@maple/auth"
import { annotateAuthSpan } from "@maple/backend-core/auth/auth-span"
import { recordImpersonation } from "@maple/backend-core/auth/impersonation-audit"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { SessionAuthConfig } from "@maple/backend-platform/SessionAuthConfig"
import { OrganizationRegionService } from "@maple/backend-core/org/OrganizationRegionService"
import { sessionAuditActor, tenantAdmission } from "./admit-tenant"
import { API_KEY_DEFAULT_ROLES, getBearerToken } from "./bearer-token"
import { checkEndpointAccess } from "./endpoint-gate"
import { OrgMembershipService } from "./OrgMembershipService"

export const ApiAuthorizationLive = Layer.effect(
	CurrentTenant.Authorization,
	Effect.gen(function* () {
		const env = yield* SessionAuthConfig
		const apiKeys = yield* ApiKeysService
		const audit = yield* AuditLogService
		const regions = yield* OrganizationRegionService
		// Looks up an `org:custom` session's permissions; the header stays refused here.
		const membership = yield* OrgMembershipService
		const resolveTenant = makeResolveTenant(env, { customRoleDirectory: membership.verify })

		return CurrentTenant.Authorization.of({
			bearer: (httpEffect, options) =>
				Effect.gen(function* () {
					const request = yield* HttpServerRequest.HttpServerRequest

					const token = getBearerToken(request.headers)
					const apiKeyResolved = yield* apiKeys.resolveByBearer(token).pipe(
						Effect.catchTag("@maple/http/errors/ApiKeyLookupPersistenceError", () =>
							Effect.fail(
								new CurrentTenant.AuthorizationUnavailableError({
									message: "API key validation is temporarily unavailable",
								}),
							),
						),
					)

					if (Option.isSome(apiKeyResolved)) {
						const resolved = apiKeyResolved.value
						// Denied attempts are audited with the same attribution as
						// successes: a key probing a surface it is not valid for is
						// exactly what the audit log exists to surface. This layer has
						// no rate limiter, so coalescing is what bounds the volume.
						const { recordDenied, admit } = tenantAdmission(audit, request, options, resolved, {
							type: "api_key",
							apiKeyId: resolved.keyId,
							label: resolved.name,
							source: "api",
						})
						if (resolved.kind !== "standard") {
							yield* recordDenied({ message: "This API key is only valid for the MCP server" })
							return yield* new UnauthorizedError({
								message: "This API key is only valid for the MCP server",
							})
						}
						if (resolved.scopes !== null) {
							yield* recordDenied({ message: "Restricted API keys must use the /v2 API" })
							return yield* new UnauthorizedError({
								message: "Restricted API keys must use the /v2 API",
							})
						}
						yield* annotateAuthSpan("api_key", {
							orgId: resolved.orgId,
							userId: resolved.userId,
							keyId: resolved.keyId,
						})
						const tenant = new CurrentTenant.TenantSchema({
							orgId: resolved.orgId,
							userId: resolved.userId,
							roles: resolved.roles ?? API_KEY_DEFAULT_ROLES,
							permissions: resolved.permissions,
							...Option.match(Option.fromUndefinedOr(resolved.namespaces), {
								onNone: () => undefined,
								onSome: (namespaces) => ({ namespaces }),
							}),
							authMode: "self_hosted",
						})
						return yield* admit(httpEffect, tenant, (onDenied) =>
							checkEndpointAccess(tenant.permissions, options, onDenied),
						)
					}

					const tenant = yield* resolveTenant(request.headers)
					yield* annotateAuthSpan("session", { orgId: tenant.orgId, userId: tenant.userId })
					// API keys are minted per instance; only a session can name an org from elsewhere.
					yield* regions.ensureServedHere(tenant.orgId)
					yield* recordImpersonation(audit, request, tenant, "dashboard")
					const { admit } = tenantAdmission(
						audit,
						request,
						options,
						tenant,
						sessionAuditActor(request),
					)
					return yield* admit(httpEffect, new CurrentTenant.TenantSchema(tenant), (onDenied) =>
						checkEndpointAccess(tenant.permissions, options, onDenied),
					)
				}),
		})
	}),
)
