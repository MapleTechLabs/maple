import { HttpApiBuilder } from "effect/http-api"
import {
	CliDeviceActionResponse,
	CliDeviceConflictError,
	CliDevicePersistenceError,
	CurrentTenant,
	MapleApi,
	PublicProductsResponse,
	UnauthorizedError,
} from "@maple/domain/http"
import { publicProductOf } from "@maple/domain/product"
import { Env } from "@maple/backend-platform/Env"
import { Array as Arr, Effect, Option, Redacted, String as Str } from "effect"
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { recordHttpAudit } from "@maple/backend-core/audit/AuditLogService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { CliDeviceAuthService } from "@maple/backend-core/auth/CliDeviceAuthService"
import { McpOAuthService } from "@maple/backend-core/auth/McpOAuthService"
import { PreviewSignInService } from "@maple/backend-core/auth/PreviewSignInService"
import { SelfHostedLoginRateLimiter } from "@maple/backend-core/auth/SelfHostedLoginRateLimiter"
import { clientIpFromRequest } from "../http/client-ip"

const bearerToken = (header: string | undefined) => {
	if (!header) return undefined
	const [scheme, token] = Str.split(" ")(header)
	return Str.toLowerCase(scheme) === "bearer" ? token : undefined
}

/** The products change only with a deploy; browsers and the edge may keep them five minutes. */
const PUBLIC_PRODUCTS_CACHE = "public, max-age=300"

const withRetryAfter = (seconds: number) =>
	HttpEffect.appendPreResponseHandler((_request, response) =>
		Effect.succeed(HttpServerResponse.setHeader(response, "Retry-After", String(seconds))),
	)

export const HttpAuthPublicLive = HttpApiBuilder.group(MapleApi, "authPublic", (handlers) =>
	Effect.gen(function* () {
		const authService = yield* AuthService
		const cliAuth = yield* CliDeviceAuthService
		const previewSignIn = yield* PreviewSignInService
		const loginLimiter = yield* SelfHostedLoginRateLimiter
		const env = yield* Env
		const publicProducts = new PublicProductsResponse({
			products: Arr.map(env.products, publicProductOf),
		})
		return handlers
			.handle("login", ({ payload }) =>
				Effect.gen(function* () {
					const request = yield* HttpServerRequest.HttpServerRequest
					const key = clientIpFromRequest(request)
					yield* loginLimiter
						.check(key)
						.pipe(Effect.tapError((error) => withRetryAfter(error.retryAfterSeconds)))
					return yield* authService.loginSelfHosted(payload.password).pipe(
						Effect.catchTag("@maple/http/errors/SelfHostedInvalidPasswordError", (invalid) =>
							loginLimiter.recordFailure().pipe(
								Effect.tapError((error) => withRetryAfter(error.retryAfterSeconds)),
								Effect.andThen(Effect.fail(invalid)),
							),
						),
					)
				}),
			)
			.handle("cliDeviceStart", ({ payload }) =>
				Effect.gen(function* () {
					const request = yield* HttpServerRequest.HttpServerRequest
					const requesterKey = clientIpFromRequest(request)
					return yield* cliAuth.start(payload.deviceName, requesterKey)
				}),
			)
			.handle("cliDevicePoll", ({ payload }) => cliAuth.poll(payload.deviceCode))
			.handle("previewSignInStatus", () => previewSignIn.status)
			.handle("previewSignIn", ({ payload }) =>
				Effect.gen(function* () {
					const request = yield* HttpServerRequest.HttpServerRequest
					const key = clientIpFromRequest(request)
					yield* loginLimiter
						.check(key, { bucket: "preview-signin" })
						.pipe(Effect.tapError((error) => withRetryAfter(error.retryAfterSeconds)))
					return yield* previewSignIn.signIn(payload.key).pipe(
						Effect.catchTag("@maple/http/errors/PreviewSignInInvalidKeyError", (invalid) =>
							loginLimiter.recordFailure({ bucket: "preview-signin" }).pipe(
								Effect.tapError((error) => withRetryAfter(error.retryAfterSeconds)),
								Effect.andThen(Effect.fail(invalid)),
							),
						),
					)
				}),
			)
			.handle("listProducts", () =>
				Effect.as(
					HttpEffect.appendPreResponseHandler((_request, response) =>
						Effect.succeed(
							HttpServerResponse.setHeader(response, "Cache-Control", PUBLIC_PRODUCTS_CACHE),
						),
					),
					publicProducts,
				),
			)
	}),
)

export const HttpAuthLive = HttpApiBuilder.group(MapleApi, "auth", (handlers) =>
	Effect.gen(function* () {
		const auth = yield* AuthService
		const apiKeys = yield* ApiKeysService
		const internalOrgId = Option.getOrUndefined((yield* Env).MAPLE_INTERNAL_ORG_ID)
		return handlers
			.handle("session", () =>
				Effect.map(CurrentTenant.Context, (tenant) =>
					// Every org's Admin role carries the Maple team's triage permission, which works only in
					// Maple's own org. The dashboard elsewhere is not told about a page it cannot open.
					tenant.orgId === internalOrgId
						? tenant
						: new CurrentTenant.TenantSchema({
								...tenant,
								permissions: Arr.filter(
									tenant.permissions,
									(permission) => permission !== "agent_feedback:triage",
								),
							}),
				),
			)
			.handle("sessionRefresh", () =>
				Effect.gen(function* () {
					const request = yield* HttpServerRequest.HttpServerRequest
					const token = bearerToken(request.headers.authorization)
					// The middleware only guarantees SOME accepted credential; renewal
					// specifically trades one self-hosted bearer for another, so an
					// absent one is unauthorized rather than a 500 on `undefined`.
					if (!token) {
						return yield* new UnauthorizedError({
							message: "Self-hosted session renewal requires a bearer token",
						})
					}
					return yield* auth.refreshSelfHostedSession(token)
				}),
			)
			.handle("cliSessionRevoke", () =>
				Effect.gen(function* () {
					const request = yield* HttpServerRequest.HttpServerRequest
					const resolved = yield* apiKeys
						.resolveByBearer(bearerToken(request.headers.authorization))
						.pipe(
							Effect.mapError(
								(error) => new CliDevicePersistenceError({ message: error.message }),
							),
						)
					if (Option.isNone(resolved) || !resolved.value.cliManaged) {
						return yield* new CliDeviceConflictError({
							message: "The active credential is not a browser-issued Maple CLI credential",
						})
					}
					yield* apiKeys
						.revoke(resolved.value.orgId, resolved.value.keyId)
						.pipe(
							Effect.mapError(
								(error) => new CliDevicePersistenceError({ message: error.message }),
							),
						)
					return new CliDeviceActionResponse({ status: "revoked" })
				}),
			)
	}),
)

export const HttpAuthSessionLive = HttpApiBuilder.group(MapleApi, "authSession", (handlers) =>
	Effect.gen(function* () {
		const cliAuth = yield* CliDeviceAuthService
		const auth = yield* AuthService
		const mcpOAuth = yield* McpOAuthService
		return handlers
			.handle("cliDeviceInspect", ({ params }) => cliAuth.inspect(Redacted.value(params.userCode)))
			.handle("cliDeviceApprove", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const userEmail = yield* auth.getUserEmail(tenant.userId)
					const pending = yield* cliAuth.inspect(Redacted.value(params.userCode))
					const approved = yield* cliAuth.approve(Redacted.value(params.userCode), {
						orgId: tenant.orgId,
						userId: tenant.userId,
						roles: tenant.roles,
						permissions: tenant.permissions,
						userEmail,
					})
					yield* recordHttpAudit("cli_session.approved", {
						metadata: { deviceName: pending.deviceName, roles: [...tenant.roles] },
					})
					return approved
				}),
			)
			.handle("cliDeviceDeny", ({ params }) => cliAuth.deny(Redacted.value(params.userCode)))
			.handle("mcpOAuthAuthorizationInspect", ({ params }) => mcpOAuth.inspect(params.requestId))
			.handle("mcpOAuthAuthorizationApprove", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const userEmail = yield* auth.getUserEmail(tenant.userId)
					const pending = yield* mcpOAuth.inspect(params.requestId)
					const approved = yield* mcpOAuth.approve(params.requestId, {
						orgId: tenant.orgId,
						userId: tenant.userId,
						roles: tenant.roles,
						permissions: tenant.permissions,
						userEmail,
					})
					// The redirect's host only: its query can carry the client's state.
					const redirectHost = Option.liftThrowable(() => new URL(pending.redirectUri).host)()
					yield* recordHttpAudit("mcp_connection.granted", {
						metadata: {
							clientName: pending.clientName,
							resource: pending.resource,
							scopes: pending.scopes,
							roles: [...tenant.roles],
							...(Option.isSome(redirectHost)
								? { redirectHost: redirectHost.value }
								: undefined),
						},
					})
					return approved
				}),
			)
			.handle("mcpOAuthAuthorizationDeny", ({ params }) => mcpOAuth.deny(params.requestId))
	}),
)
