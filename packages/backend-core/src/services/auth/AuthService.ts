import {
	AuthorizationUnavailableError,
	OrganizationAccessDeniedError,
	SelfHostedAuthDisabledError,
	SelfHostedInvalidPasswordError,
	SelfHostedLoginResponse,
	type TenantContext,
	UnauthorizedError,
} from "@maple/domain/http"
import {
	makeGetUserEmail,
	makeGetVerifiedPrimaryEmail,
	makeLoginSelfHosted,
	makeRefreshSelfHostedSession,
	makeResolveMcpTenant,
	makeResolveTenant,
} from "@maple/auth"
import { Context, Effect, Layer, Option } from "effect"
import { SessionAuthConfig } from "@maple/backend-platform/SessionAuthConfig"
import { OrgMembershipService } from "@maple/backend-core/auth/OrgMembershipService"

// The pure tenant-resolution + self-hosted login primitives live in the shared
// `@maple/auth` package (consumed by apps/api AND the standalone
// `apps/electric-sync` worker). This module is the apps/api-flavoured wrapper: an
// `AuthService` Context.Service that binds those primitives to the app's `SessionAuthConfig`.

type HeaderRecord = Record<string, string | undefined>

export interface AuthServiceApi {
	readonly resolveTenant: (
		headers: HeaderRecord,
	) => Effect.Effect<
		TenantContext,
		UnauthorizedError | OrganizationAccessDeniedError | AuthorizationUnavailableError
	>
	/**
	 * Same resolver, wider credentials. It can reject an organization selection
	 * too: `makeResolveMcpTenant` passes no membership verifier, so
	 * `x-maple-org-id` naming anything other than the credential's own
	 * organization is a 403 rather than a silent ignore.
	 */
	readonly resolveMcpTenant: (
		headers: HeaderRecord,
	) => Effect.Effect<
		TenantContext,
		UnauthorizedError | OrganizationAccessDeniedError | AuthorizationUnavailableError
	>
	readonly loginSelfHosted: (
		password: string,
	) => Effect.Effect<SelfHostedLoginResponse, SelfHostedAuthDisabledError | SelfHostedInvalidPasswordError>
	readonly refreshSelfHostedSession: (
		token: string,
	) => Effect.Effect<SelfHostedLoginResponse, SelfHostedAuthDisabledError | UnauthorizedError>
	readonly getUserEmail: (userId: string) => Effect.Effect<string | null>
	/** Null outside Clerk mode, on a failed lookup, or when the primary address is unverified. */
	readonly getVerifiedPrimaryEmail: (userId: string) => Effect.Effect<string | null>
}

export class AuthService extends Context.Service<AuthService, AuthServiceApi>()(
	"@maple/backend/services/AuthService",
	{
		make: Effect.gen(function* () {
			const env = yield* SessionAuthConfig
			// Optional on purpose. Where it is absent (tests, and any runtime that
			// has not wired it), `makeResolveTenant` rejects `x-maple-org-id`
			// outright rather than ignoring it, which is the safe half of the
			// no-silent-ignore rule.
			const membership = yield* Effect.serviceOption(OrgMembershipService)
			const verifyOrgMembership = Option.match(membership, {
				onNone: () => undefined,
				onSome: (service) => service.verify,
			})
			const resolveTenant = makeResolveTenant(env, { verifyOrgMembership: verifyOrgMembership })
			const resolveMcpTenant = makeResolveMcpTenant(env, { customRoleDirectory: verifyOrgMembership })
			const loginSelfHosted = makeLoginSelfHosted(env)
			const refreshSelfHostedSession = makeRefreshSelfHostedSession(env)
			const getUserEmail = makeGetUserEmail(env)
			const getVerifiedPrimaryEmail = makeGetVerifiedPrimaryEmail(env)

			return {
				resolveTenant,
				resolveMcpTenant,
				loginSelfHosted,
				refreshSelfHostedSession,
				getUserEmail,
				getVerifiedPrimaryEmail,
			} satisfies AuthServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
