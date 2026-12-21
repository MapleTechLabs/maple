import { HttpApiMiddleware, HttpApiSecurity } from "effect/http-api"
import { Array as Arr, Schema, SchemaGetter, Context as EffectContext } from "effect"
import { type ActorId, type ApiKeyId, AuthMode, OrgId, RoleName, UserId } from "@maple/primitives"
import type { ChatMode, ChatTurnOrigin } from "../chat-session"
import { MapleRegion } from "../organization-regions"
import { limitedAccessMessage, type Permission, PermissionName } from "../policy"
import { HttpTaggedError } from "./error-policy"

export class UnauthorizedError extends HttpTaggedError<UnauthorizedError>()(
	"@maple/http/errors/UnauthorizedError",
	{
		message: Schema.String,
		// Server-side only: the redacted public body never reads it. v2 maps
		// `no_active_organization` to its own public error so clients can branch on it.
		reason: Schema.optionalKey(Schema.Literal("no_active_organization")),
	},
	{
		status: 401,
		code: "invalid_credentials",
		title: "Sign in required",
		message: "Invalid or missing credentials.",
		retry: "never",
		recovery: "reauthenticate",
		exposure: "redacted",
	},
) {}

/** Credential storage could not be consulted; this is not an invalid token. */
export class AuthorizationUnavailableError extends HttpTaggedError<AuthorizationUnavailableError>()(
	"@maple/http/errors/AuthorizationUnavailableError",
	{ message: Schema.String },
	{
		status: 503,
		code: "authorization_unavailable",
		title: "Authentication is temporarily unavailable",
		message: "Authentication is temporarily unavailable. Retry in a few seconds.",
		retry: "backoff",
		recovery: "retry",
		exposure: "redacted",
	},
) {}

/**
 * The caller asked for an organization it cannot prove membership of.
 *
 * 403, and deliberately NOT the 401 `UnauthorizedError` that a missing active
 * organization produces: the credential is fine, the selection is not. A client
 * that cannot tell them apart re-authenticates when it should instead stop
 * asking for that organization — which is exactly what an iOS widget pinned to
 * an org the user has left needs to do.
 */
export class OrganizationAccessDeniedError extends HttpTaggedError<OrganizationAccessDeniedError>()(
	"@maple/http/errors/OrganizationAccessDeniedError",
	{
		message: Schema.String,
		// Set only when the requested value decoded as an OrgId. An undecodable
		// header is never cast into the brand just to put it in an error.
		requestedOrgId: Schema.optionalKey(OrgId),
	},
	{
		status: 403,
		code: "organization_access_denied",
		title: "Organization not available",
		message: "You are not a member of the requested organization.",
		retry: "never",
		recovery: "request_access",
		exposure: "public_message",
	},
) {}

/**
 * The organization lives on another regional instance. 403 rather than a 404: the organization
 * exists and the caller is a member, it is only served somewhere else, which `orgRegion` names.
 */
export class OrganizationWrongRegionError extends HttpTaggedError<OrganizationWrongRegionError>()(
	"@maple/http/errors/OrganizationWrongRegionError",
	{
		message: Schema.String,
		orgId: OrgId,
		orgRegion: MapleRegion,
		region: MapleRegion,
	},
	{
		status: 403,
		code: "organization_wrong_region",
		title: "Organization is in another region",
		message: "This organization is served by another Maple region.",
		retry: "never",
		recovery: "none",
		exposure: "public_message",
		// Lets a client that routed on a stale region switch hosts and retry.
		publicDetails: { org_region: "orgRegion" },
	},
) {}

/** The caller's role reaches no part of this endpoint. 403: the session is fine, the role does not reach it. */
export class LimitedRoleError extends HttpTaggedError<LimitedRoleError>()(
	"@maple/http/errors/LimitedRoleError",
	{ message: Schema.String },
	{
		status: 403,
		code: "limited_role",
		title: "Limited role",
		message: limitedAccessMessage,
		retry: "never",
		recovery: "request_access",
		exposure: "public_message",
	},
) {}

/**
 * Who a request, tool call or job acts as. `TenantSchema` is the form the HTTP middleware
 * provides; the optional fields below it are set only by the MCP and chat surfaces.
 */
export interface TenantContext {
	readonly orgId: OrgId
	readonly userId: UserId
	/** The Clerk roles the permissions came from: for display and pinning, never for checks. */
	readonly roles: ReadonlyArray<RoleName>
	/** What this request may do. Every authorization check reads these (`Policy.can`). */
	readonly permissions: ReadonlyArray<Permission>
	/**
	 * The `service.namespace` values a namespace-limited role may read (`Policy.dataScopeOf`). Set
	 * only beside `telemetry:read_scoped`; a tenant that holds that permission without them reads none.
	 */
	readonly namespaces?: ReadonlyArray<string> | undefined
	readonly authMode: AuthMode
	/** A scoped API key's scopes. Unset for unscoped keys, OAuth tokens and sessions. */
	readonly scopes?: ReadonlyArray<string> | undefined
	/** Set when someone else signed in as this user (a Clerk `act` claim). Writes are allowed and audited. */
	readonly impersonation?: SessionImpersonation | undefined
	/** Set for a scoped API key that grants read access only: MCP tools that change data refuse it. */
	readonly readOnly?: true
	/** The API key the request came with; unset for OAuth tokens and sessions. */
	readonly apiKeyId?: ApiKeyId | undefined
	/** Pre-resolved actor for an API-key-backed agent, preferred over `ensureUserActor(userId)`. */
	readonly actorId?: ActorId
	/** The MCP client's `clientInfo.name`; issue writes attribute to that agent when no `actorId`. */
	readonly mcpClientName?: string
	/** Who drove the chat-engine turn this invocation belongs to; audit attribution keys on it. */
	readonly turnOrigin?: ChatTurnOrigin
	/**
	 * For an unattended turn, who answers for it, settled when it starts: one of Maple's own
	 * producers, or a person with what they hold now. Absent reads as a person holding nothing; a
	 * person without `permissions` holds what their `roles` grant.
	 */
	readonly turnStarter?:
		| { readonly kind: "producer" }
		| {
				readonly kind: "person"
				readonly roles: ReadonlyArray<RoleName>
				readonly permissions?: ReadonlyArray<Permission>
		  }
	/** Durable session and tool call identity, supplied only during approval. */
	readonly probeApprovalId?: string
	/** Which Maple agent ran the chat-engine turn (investigation, code review, ...), so the audit log can name it. */
	readonly chatMode?: ChatMode
}

/** Who is acting behind an impersonated session, and the session it happened in. */
export interface SessionImpersonation {
	readonly actorId: string
	readonly sessionId: string
}

export class TenantSchema extends Schema.Class<TenantSchema>("TenantSchema")({
	orgId: OrgId,
	userId: UserId,
	roles: Schema.Array(RoleName),
	permissions: Schema.Array(PermissionName),
	// A namespace-limited role's namespaces; absent for every other caller.
	namespaces: Schema.optional(Schema.Array(Schema.String)),
	authMode: AuthMode,
	// Present only for API-key auth with restricted scopes (v2). Undefined for
	// session tokens and legacy full-access keys — those bypass scope checks.
	scopes: Schema.optional(Schema.Array(Schema.String)),
	impersonation: Schema.optional(Schema.Struct({ actorId: Schema.String, sessionId: Schema.String })),
}) {}

const isPermissionName = Schema.is(PermissionName)

/**
 * The session as `GET /api/auth/session` answers it. A reader drops permission names it does not
 * know: a newer API may grant one that an open tab's build predates, and that must not fail the read.
 */
export const SessionTenantResponse = Schema.Struct({
	...TenantSchema.fields,
	permissions: Schema.Array(Schema.String).pipe(
		Schema.decodeTo(Schema.Array(PermissionName), {
			decode: SchemaGetter.transform((names) => Arr.filter(names, isPermissionName)),
			encode: SchemaGetter.passthroughSubtype(),
		}),
	),
})
export type SessionTenantResponse = typeof SessionTenantResponse.Type

export class Context extends EffectContext.Service<Context, TenantSchema>()(
	"@maple/domain/http/CurrentTenant",
) {}

export class Authorization extends HttpApiMiddleware.Service<
	Authorization,
	{
		provides: Context
	}
>()("Authorization", {
	error: [
		UnauthorizedError,
		AuthorizationUnavailableError,
		OrganizationAccessDeniedError,
		LimitedRoleError,
		OrganizationWrongRegionError,
	],
	security: {
		bearer: HttpApiSecurity.bearer,
	},
}) {}

/**
 * An API key was presented to a session-only (internal) endpoint.
 *
 * Distinct from `UnauthorizedError` on purpose: the credential is valid, it is
 * simply not accepted here. A bare 401 would read as "your key is broken" and
 * send people to rotate it; this says where the supported surface is instead.
 */
export class ApiKeyNotAcceptedError extends HttpTaggedError<ApiKeyNotAcceptedError>()(
	"@maple/http/errors/ApiKeyNotAcceptedError",
	{
		message: Schema.String,
	},
	{
		status: 403,
		code: "api_key_not_accepted",
		title: "Not available to API keys",
		message:
			"This endpoint backs the Maple dashboard and is not part of the public API. Use the /v2 API instead.",
		retry: "never",
		recovery: "none",
		exposure: "public_message",
	},
) {}

/**
 * Session-only sibling of {@link Authorization}, for endpoints that are
 * dashboard transport rather than public API.
 *
 * Provides the same `Context`, so handlers written against `Authorization` need
 * no changes — only the group's `.middleware(...)` line differs.
 */
export class SessionAuthorization extends HttpApiMiddleware.Service<
	SessionAuthorization,
	{
		provides: Context
	}
>()("SessionAuthorization", {
	error: [
		UnauthorizedError,
		AuthorizationUnavailableError,
		ApiKeyNotAcceptedError,
		OrganizationAccessDeniedError,
		LimitedRoleError,
		OrganizationWrongRegionError,
	],
	security: {
		bearer: HttpApiSecurity.bearer,
	},
}) {}

/** The signed-in user of a session that may have no active organization yet. */
export class CurrentUser extends EffectContext.Service<CurrentUser, { readonly userId: UserId }>()(
	"@maple/domain/http/CurrentUser",
) {}

/**
 * A Clerk session, with or without an active organization. Only for requests that act before an
 * organization exists; everything organization-scoped uses {@link SessionAuthorization}.
 */
export class UserSessionAuthorization extends HttpApiMiddleware.Service<
	UserSessionAuthorization,
	{
		provides: CurrentUser
	}
>()("UserSessionAuthorization", {
	error: [UnauthorizedError, ApiKeyNotAcceptedError],
	security: {
		bearer: HttpApiSecurity.bearer,
	},
}) {}

/**
 * {@link SessionAuthorization} without the region check, for the one request that has to reach an
 * organization before it belongs anywhere: choosing its region in onboarding. On the EU dashboard
 * that organization still reads as US, so the region check would refuse the choice itself.
 */
export class RegionlessSessionAuthorization extends HttpApiMiddleware.Service<
	RegionlessSessionAuthorization,
	{
		provides: Context
	}
>()("RegionlessSessionAuthorization", {
	error: [
		UnauthorizedError,
		AuthorizationUnavailableError,
		ApiKeyNotAcceptedError,
		OrganizationAccessDeniedError,
		LimitedRoleError,
	],
	security: {
		bearer: HttpApiSecurity.bearer,
	},
}) {}
