import { Effect, Option } from "effect"
import type { HttpServerRequest, HttpServerResponse } from "effect/http"
import type { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { CurrentTenant, type OrgId, type SessionImpersonation, type UserId } from "@maple/domain/http"
import { type AuditedReadSubject, withAuditedRead } from "@maple/backend-core/audit/audit-access"
import type { AuditLogServiceApi } from "@maple/backend-core/audit/AuditLogService"
import { type AccessDenial, watchHandlerAccess } from "./access-span"
import {
	type AuditActorInfo,
	CurrentAuditActor,
	MOBILE_CLIENT_HEADER,
	MOBILE_CLIENT_VALUE,
} from "./audit-actor"
import { recordAccessDenial } from "./audit-denial"
import { provideRequestTenant } from "./request-tenant"

/** How a session authenticated: the dashboard, or the iOS app when the request names it. */
export const sessionAuditActor = (request: HttpServerRequest.HttpServerRequest): AuditActorInfo => ({
	type: "user",
	source: "dashboard",
	...(request.headers[MOBILE_CLIENT_HEADER] === MOBILE_CLIENT_VALUE ? { client: "mobile" } : undefined),
})

interface AuthenticatedCaller {
	readonly orgId: OrgId
	readonly userId: UserId
	readonly impersonation?: SessionImpersonation | undefined
}

/**
 * The last steps every auth layer takes once it knows the caller. `recordDenied` audits a refusal the
 * layer makes itself; `admit` runs the endpoint check, then the handler as the tenant, with refusals
 * and audited reads attributed to the same caller.
 */
export const tenantAdmission = (
	audit: AuditLogServiceApi,
	request: HttpServerRequest.HttpServerRequest,
	options: { readonly endpoint: HttpApiEndpoint.Top; readonly group: HttpApiGroup.Top },
	{ orgId, userId, impersonation }: AuthenticatedCaller,
	auditActor: AuditActorInfo,
) => {
	const caller: AuditedReadSubject = {
		orgId,
		actor: {
			type: auditActor.type,
			userId,
			...Option.match(Option.fromUndefinedOr(auditActor.apiKeyId), {
				onNone: () => undefined,
				onSome: (apiKeyId) => ({ apiKeyId }),
			}),
			...Option.match(Option.fromUndefinedOr(auditActor.label), {
				onNone: () => undefined,
				onSome: (label) => ({ label }),
			}),
		},
		source: auditActor.source,
		...Option.match(Option.fromUndefinedOr(impersonation), {
			onNone: () => undefined,
			onSome: (impersonation) => ({ impersonation }),
		}),
	}
	const recordDenied = recordAccessDenial(audit, request, caller)
	const admit = <E, R, E2>(
		httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
		tenant: CurrentTenant.TenantSchema,
		checkAccess: (onDenied: (denial: AccessDenial) => Effect.Effect<void>) => Effect.Effect<void, E2>,
	) =>
		checkAccess(recordDenied).pipe(
			Effect.andThen(
				httpEffect.pipe(
					watchHandlerAccess(options, recordDenied),
					provideRequestTenant(tenant),
					Effect.provideService(CurrentAuditActor, auditActor),
					// Telemetry and replay reads are recorded (see `AuditedRead`).
					withAuditedRead(audit, request, options, caller),
				),
			),
		)
	return { recordDenied, admit }
}
