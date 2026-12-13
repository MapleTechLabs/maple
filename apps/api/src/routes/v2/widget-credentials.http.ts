import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant, DeviceCredentialSessionRequiredError } from "@maple/domain/http"
import { MapleApiV2, isoTimestamp } from "@maple/domain/http/v2"
import { Number as Num, Effect } from "effect"
import { recordHttpAudit } from "@maple/backend/services/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend/services/org/ApiKeysService"
import { AuthService } from "@maple/backend/services/auth/AuthService"
import { CurrentAuditActor } from "@maple/backend/services/auth/audit-actor"
import { pinAuthority } from "@maple/backend/services/auth/pinned-authority"
import { isSignedInPerson } from "./require-person"

/**
 * The widget credential's ceilings, all of them the server's.
 *
 * Choosing them here rather than accepting them from the caller is the whole
 * reason this is a dedicated operation instead of `POST /v2/api_keys` with a
 * `kind`: a client that is compromised — or simply wrong — cannot widen any of
 * them.
 *
 * Two weeks: a credential lifted off a lost device dies on its own soon, and the
 * app re-mints four days ahead (`WidgetCredential.renewalLead` on iOS), on a
 * foreground it was making anyway. Older builds re-mint at seven days, still inside it.
 */
const WIDGET_CREDENTIAL_TTL_SECONDS = Num.multiply(Num.multiply(Num.multiply(60, 60), 24), 14)
/**
 * The fence. `requiredScopeForRoute` derives an API key's required scope from
 * the first path segment, so this reaches `/v2/widget_summary` and nothing
 * else. Composed from the endpoints that summary is built out of, the same
 * credential would need `error_issues:read` + `services:read` + `traces:read` —
 * an organization read key, sitting on a phone.
 *
 * Note what is *not* here: `widget_credentials:write`. A credential cannot
 * renew itself, so renewal is always something a signed-in human's session did.
 */
const WIDGET_CREDENTIAL_SCOPES = ["widget_summary:read"] as const
const WIDGET_CREDENTIAL_NAME = "Home Screen widgets"

/**
 * A widget credential pins its creator's authority and lives on a device, so only a signed-in
 * person may mint or revoke one: API keys (even unscoped ones) and device tokens are refused.
 */
const requireSession = Effect.gen(function* () {
	const actor = yield* CurrentAuditActor
	const tenant = yield* CurrentTenant.Context
	if (!isSignedInPerson(actor)) {
		return yield* new DeviceCredentialSessionRequiredError({
			message: "Widget credentials require a signed-in session.",
		})
	}
	return tenant
})

export const HttpV2WidgetCredentialsLive = HttpApiBuilder.group(MapleApiV2, "widgetCredentials", (handlers) =>
	Effect.gen(function* () {
		const apiKeys = yield* ApiKeysService
		const auth = yield* AuthService

		return handlers
			.handle("mint", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* requireSession
					// The owner the dashboard's Mobile devices list shows, to pick a lost phone out.
					const createdByEmail = yield* auth.getUserEmail(tenant.userId)
					const credential = yield* apiKeys.replaceDeviceKey(tenant.orgId, tenant.userId, {
						createdByEmail,
						deviceId: params.installation_id,
						name: WIDGET_CREDENTIAL_NAME,
						scopes: WIDGET_CREDENTIAL_SCOPES,
						expiresInSeconds: WIDGET_CREDENTIAL_TTL_SECONDS,
						// The signed-in user's own authority. A credential must never
						// outrank the human who asked for it, and the alternative —
						// letting it resolve with the API-key default — is `root`.
						pinned: pinAuthority(tenant),
					})
					// A credential mint is the security event; the secret itself never
					// reaches the row, only which installation it was issued to.
					yield* recordHttpAudit("widget_credential.minted", {
						metadata: {
							installation_id: params.installation_id,
							scopes: credential.scopes ?? WIDGET_CREDENTIAL_SCOPES,
						},
					})
					return {
						object: "widget_credential" as const,
						secret: credential.secret,
						organization_id: tenant.orgId,
						scopes: credential.scopes ?? WIDGET_CREDENTIAL_SCOPES,
						// `replaceDeviceKey` always sets an expiry; the fallback is
						// only here because the shared response type allows none.
						expires_at: isoTimestamp(credential.expiresAt ?? credential.createdAt),
						created_at: isoTimestamp(credential.createdAt),
					}
				}),
			)
			.handle("revoke", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* requireSession
					// Idempotent, and deliberately not a 404 when there is nothing
					// to revoke: this is the sign-out path, and an error the app
					// cannot act on while signing out anyway is worse than silence.
					yield* apiKeys.revokeDeviceKeys(tenant.orgId, tenant.userId, params.installation_id)
					yield* recordHttpAudit("widget_credential.revoked", {
						metadata: { installation_id: params.installation_id },
					})
					return { object: "widget_credential" as const, deleted: true as const }
				}),
			)
	}),
)
