import {
	IntegrationsConfigurationError,
	IntegrationsNotConnectedError,
	IntegrationsPersistenceError,
	IntegrationsRevokedError,
	IntegrationsUpstreamError,
	IntegrationsValidationError,
	OrgId,
	type UserId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { PlanetscaleConnections } from "@maple/db/tables"
import * as PlanetScale from "@distilled.cloud/planetscale"
import {
	Number as Num,
	Clock,
	Context,
	Duration,
	Effect,
	Layer,
	Option,
	Redacted,
	Result,
	Schema,
	String as Str,
	Array as Arr,
} from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { Env, type EnvConfig } from "@maple/backend/platform/Env"
import { PlanetScaleOAuthClientSecret } from "@maple/infra/secrets"
import {
	collectPages,
	decodeConsumed,
	isPlanetScaleTokenRejected,
	type PlanetScaleTokenRejectedError,
	runPlanetScale,
} from "@maple/backend/services/integrations/planetscale/api"
import { releasePlanetScaleCostSources } from "../cost/planetscale-cost-sources"
import { makeOAuthConnectionHelpers, toUpstreamError } from "./oauth/connection-helpers"
import type { OAuthFlowInitiator } from "./oauth/oauth-state"
import { newOAuthState } from "./oauth/oauth-state"

const PLANETSCALE_PROVIDER = "planetscale"

/**
 * Where PlanetScale redirects the browser after consent. Stays under `/api/…`
 * even though the control surface moved to `/v2/integrations/planetscale`: the
 * callback is a raw router route, not an API group (docs/api-v2.md), and this
 * exact path is registered in the PlanetScale OAuth app. Owned here rather than
 * by either route module so the v2 `connect` handler and the v1 callback
 * registration cannot drift apart.
 */
export const PLANETSCALE_CALLBACK_PATH = "/api/integrations/planetscale/callback"

const decodeOrgId = Schema.decodeUnknownSync(OrgId)

/** OAuth access tokens use the standard Bearer scheme (service tokens used `token id:secret`). */
export const planetScaleBearerHeader = (accessToken: string): string => `Bearer ${accessToken}`

const REQUEST_TIMEOUT = Duration.seconds(15)
/**
 * The exchange mints the token at auth.planetscale.com but the v1 API validates
 * it against its own store: an immediate `invalid_token` right after a
 * successful exchange smells like propagation lag, so wait once before retrying.
 */
const TOKEN_REJECTED_RETRY_DELAY = Duration.seconds(2)
/** Pagination caps for the org listing: same bounds as the inventory poller. */
const PAGE_SIZE = 100
const MAX_PAGES = 10

interface ResolvedPlanetScaleOAuthConfig {
	readonly clientId: string
	/** Always present: PlanetScale OAuth apps are confidential clients (no PKCE). Redacted until the wire. */
	readonly clientSecret: Redacted.Redacted
	readonly authorizeUrl: string
	readonly tokenUrl: string
	/** Space-delimited, resource-prefixed scopes sent in the authorize request. */
	readonly scopes: string
}

const resolveConfig = Effect.fn("PlanetScaleOAuthService.resolveConfig")(function* (
	env: EnvConfig,
	configuredSecret: Option.Option<Redacted.Redacted>,
) {
	const clientId = yield* Effect.fromOption(
		env.PLANETSCALE_OAUTH_CLIENT_ID,
		() =>
			new IntegrationsConfigurationError({
				message: "PLANETSCALE_OAUTH_CLIENT_ID is required to use the PlanetScale integration",
			}),
	)
	const clientSecret = yield* Effect.fromOption(
		configuredSecret,
		() =>
			new IntegrationsConfigurationError({
				message: "PLANETSCALE_OAUTH_CLIENT_SECRET is required to use the PlanetScale integration",
			}),
	)
	return {
		clientId,
		clientSecret,
		authorizeUrl: env.PLANETSCALE_OAUTH_AUTHORIZE_URL,
		tokenUrl: env.PLANETSCALE_OAUTH_TOKEN_URL,
		scopes: env.PLANETSCALE_OAUTH_SCOPES,
	} satisfies ResolvedPlanetScaleOAuthConfig
})

export interface PlanetScaleOrganization {
	readonly id: string
	readonly name: string
}

export type PlanetScaleAccessTokenError =
	| IntegrationsNotConnectedError
	| IntegrationsRevokedError
	| IntegrationsUpstreamError
	| IntegrationsPersistenceError
	| IntegrationsValidationError
	| IntegrationsConfigurationError

// Lenient decoders for the fields we read from the SDK's unchecked responses.
const OrganizationSchema = Schema.Struct({ id: Schema.String, name: Schema.String })
const CurrentUserSchema = Schema.Struct({
	id: Schema.String,
	email: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

type TokenIntrospectionVerdict = "valid" | "invalid" | "unknown"
const TokenInfoSchema = Schema.Union([
	// PlanetScale's current public contract.
	Schema.Struct({ active: Schema.Boolean }),
	// Legacy Doorkeeper responses observed from the live endpoint omit `active`
	// but identify the token's owner. Requiring that marker prevents arbitrary
	// 2xx JSON objects from being treated as valid tokens.
	Schema.Struct({
		resource_owner_id: Schema.Union([Schema.String, Schema.Number]),
	}),
])
const decodeTokenInfo = Schema.decodeUnknownEffect(Schema.fromJsonString(TokenInfoSchema))

export interface PlanetScaleOAuthServiceApi {
	readonly startConnect: (
		orgId: OrgId,
		userId: UserId,
		options: { readonly callbackUrl: string; readonly returnTo?: string },
	) => Effect.Effect<
		{ readonly redirectUrl: string; readonly state: string },
		IntegrationsConfigurationError | IntegrationsPersistenceError
	>
	/**
	 * Exchange the callback code and persist the grant. Does NOT bind a
	 * PlanetScale organization: the callback route auto-binds when the grant
	 * reaches exactly one org, otherwise the UI's org picker finalizes. The
	 * accessible organizations are returned so the caller can decide without a
	 * second API round-trip.
	 */
	readonly completeConnect: (
		code: string,
		state: string,
		initiator: OAuthFlowInitiator,
	) => Effect.Effect<
		{
			readonly orgId: OrgId
			readonly returnTo: string | null
			readonly organizations: ReadonlyArray<PlanetScaleOrganization>
		},
		| IntegrationsValidationError
		| IntegrationsConfigurationError
		| IntegrationsRevokedError
		| IntegrationsUpstreamError
		| IntegrationsPersistenceError
	>
	readonly getValidAccessToken: (
		orgId: OrgId,
	) => Effect.Effect<{ readonly accessToken: string }, PlanetScaleAccessTokenError>
	/**
	 * Run `use` with the org's access token. A 401 forces one refresh and a retry; when the
	 * fresh token is rejected too, the grant is stamped revoked so pollers stop using it.
	 * `stampRevoked: false` fails as revoked without stamping: for an endpoint whose 401 does not
	 * prove the grant dead (invoices, which a grant without that scope has never been seen to ask).
	 */
	readonly withAccessToken: <A, E>(
		orgId: OrgId,
		use: (accessToken: string) => Effect.Effect<A, E | PlanetScaleTokenRejectedError>,
		options?: { readonly stampRevoked?: boolean },
	) => Effect.Effect<A, Exclude<E, PlanetScaleTokenRejectedError> | PlanetScaleAccessTokenError>
	/** Organizations the stored grant can access: org-picker material. */
	readonly listOrganizations: (
		orgId: OrgId,
	) => Effect.Effect<
		ReadonlyArray<PlanetScaleOrganization>,
		| IntegrationsNotConnectedError
		| IntegrationsRevokedError
		| IntegrationsUpstreamError
		| IntegrationsPersistenceError
		| IntegrationsValidationError
		| IntegrationsConfigurationError
	>
	/** Whether a grant is stored for the org (drives pendingOrgSelection). */
	readonly hasConnection: (orgId: OrgId) => Effect.Effect<boolean, IntegrationsPersistenceError>
	/** Who authorized the stored grant (null when not connected). */
	readonly connectedByUserId: (orgId: OrgId) => Effect.Effect<string | null, IntegrationsPersistenceError>
	/**
	 * Grant lifecycle timestamps (epoch ms), so the UI can name a revoked grant
	 * directly instead of inferring it from whichever downstream call failed, and
	 * the scopes PlanetScale granted (unprefixed, e.g. `write_databases`).
	 */
	readonly grantStatus: (orgId: OrgId) => Effect.Effect<
		{
			readonly revokedAt: number | null
			readonly expiresAt: number | null
			readonly scopes: ReadonlyArray<string>
			/** The grant row's last write, for {@link markRevoked}'s race guard. Null when not connected. */
			readonly updatedAt: number | null
		},
		IntegrationsPersistenceError
	>
	/**
	 * Stamp the grant revoked so pollers stop and the UI asks for a reconnect. A no-op when the
	 * row was rewritten after `unchangedSince` (a reconnect or refresh wins). Best-effort; reports
	 * whether the stamp landed.
	 */
	readonly markRevoked: (orgId: OrgId, unchangedSince: number) => Effect.Effect<boolean>
	/** Drop the stored grant. PlanetScale documents no revoke endpoint. */
	readonly disconnect: (
		orgId: OrgId,
	) => Effect.Effect<{ readonly disconnected: boolean }, IntegrationsPersistenceError>
}

export class PlanetScaleOAuthService extends Context.Service<
	PlanetScaleOAuthService,
	PlanetScaleOAuthServiceApi
>()("@maple/backend/services/PlanetScaleOAuthService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const env = yield* Env
		const clientSecret = yield* PlanetScaleOAuthClientSecret
		const httpClient = yield* HttpClient.HttpClient
		const oauth = yield* makeOAuthConnectionHelpers({
			provider: PLANETSCALE_PROVIDER,
			providerLabel: "PlanetScale",
			database,
			env,
			// A new grant starts clean: an inventory failure from the old one must not count toward
			// the repeated-403 revoke in PlanetScaleService.pollOrg, even if the callback fails after.
			// The Cost page's source is due again too: the new grant may carry the invoice scope, and
			// a grant that sees several organizations is never bound again to say so.
			onUpsert: (db, orgId, currentTime) =>
				Effect.andThen(
					db.run(
						PG.update(PlanetscaleConnections)
							.set({ lastInventoryError: null, updatedAt: currentTime })
							.where(($) => [$.orgId.eq(orgId)]),
					),
					releasePlanetScaleCostSources(db, orgId, currentTime),
				),
		})

		const apiTarget = (accessToken: string) => ({
			apiBaseUrl: env.MAPLE_PLANETSCALE_API_BASE_URL,
			accessToken,
		})

		/**
		 * Ask PlanetScale's auth server whether a token it minted is valid. Purely
		 * diagnostic: never fails, never logs the token. `Option.none` means the
		 * introspection itself was unreachable/undecodable.
		 */
		const introspectToken = Effect.fn("PlanetScaleOAuthService.introspectToken")(function* (
			accessToken: string,
		) {
			return yield* Effect.gen(function* () {
				const request = HttpClientRequest.get(env.PLANETSCALE_OAUTH_TOKEN_INFO_URL).pipe(
					HttpClientRequest.setHeaders({
						Authorization: planetScaleBearerHeader(accessToken),
						Accept: "application/json",
					}),
				)
				const res = yield* httpClient.execute(request)
				const text = yield* res.text
				if (res.status >= 200 && res.status < 300) {
					const tokenInfo = yield* decodeTokenInfo(text).pipe(Effect.option)
					if (Option.isNone(tokenInfo)) {
						yield* Effect.logWarning("PlanetScale token introspection returned invalid JSON")
						return "unknown" satisfies TokenIntrospectionVerdict
					}
					const active = "active" in tokenInfo.value ? tokenInfo.value.active : undefined
					if (active === false) {
						yield* Effect.logInfo("PlanetScale auth server reports an inactive token")
						return "invalid" satisfies TokenIntrospectionVerdict
					}
					// `active: true` is the documented response. A missing field is the
					// legacy Doorkeeper body observed from the live endpoint.
					yield* Effect.logInfo("PlanetScale auth server accepted the token on introspection", {
						contract: active === true ? "active" : "legacy",
					})
					return "valid" satisfies TokenIntrospectionVerdict
				}
				if (res.status === 401 || res.status === 403) {
					yield* Effect.logError("PlanetScale auth server rejected the token on introspection", {
						status: res.status,
						body: Str.slice(0, 200)(text),
					})
					return "invalid" satisfies TokenIntrospectionVerdict
				}
				yield* Effect.logWarning("PlanetScale token introspection returned an unexpected status", {
					status: res.status,
				})
				return "unknown" satisfies TokenIntrospectionVerdict
			}).pipe(
				Effect.timeoutOrElse({
					duration: REQUEST_TIMEOUT,
					orElse: () => Effect.succeed("unknown" satisfies TokenIntrospectionVerdict),
				}),
				Effect.catch((error) =>
					Effect.logWarning("PlanetScale token introspection failed", {
						error: String(error),
					}).pipe(Effect.as("unknown" satisfies TokenIntrospectionVerdict)),
				),
			)
		})

		const fetchOrganizationsWith = (accessToken: string) =>
			runPlanetScale(
				httpClient,
				apiTarget(accessToken),
				"listing organizations",
				collectPages(PlanetScale.listOrganizations, { per_page: PAGE_SIZE }, MAX_PAGES),
			).pipe(
				// The org picker keys its reconnect CTA on the revoked tag.
				Effect.catchTag("@maple/backend/integrations/PlanetScaleForbiddenError", (forbidden) =>
					Effect.fail(new IntegrationsRevokedError({ message: forbidden.message })),
				),
				Effect.flatMap(({ items }) =>
					decodeConsumed(Schema.Array(OrganizationSchema), "organizations")(items),
				),
				Effect.map((organizations) =>
					Arr.map(organizations, (organization): PlanetScaleOrganization => ({
						id: organization.id,
						name: organization.name,
					})),
				),
			)

		/** Connect-time listing: a fresh token has nothing to refresh, so a 401 is final here. */
		const fetchOrganizations = Effect.fn("PlanetScaleOAuthService.fetchOrganizations")(function* (
			accessToken: string,
		) {
			return yield* fetchOrganizationsWith(accessToken).pipe(
				// A dead grant is a revoked-authorization failure, not a generic upstream one:
				// the org picker keys its reconnect CTA on the tag.
				Effect.catchTag("@maple/backend/integrations/PlanetScaleTokenRejectedError", (rejected) =>
					Effect.logError("PlanetScale rejected the OAuth token on /v1/organizations").pipe(
						Effect.andThen(
							Effect.fail(new IntegrationsRevokedError({ message: rejected.message })),
						),
					),
				),
			)
		})

		const startConnect = Effect.fn("PlanetScaleOAuthService.startConnect")(function* (
			orgId: OrgId,
			userId: UserId,
			options: { readonly callbackUrl: string; readonly returnTo?: string },
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const config = yield* resolveConfig(env, clientSecret)
			const state = yield* newOAuthState
			yield* oauth.saveState(
				state,
				{ orgId, userId },
				{ redirectUri: options.callbackUrl, returnTo: options.returnTo ?? null },
			)

			// PlanetScale REQUIRES the scope param: the app's configured scopes are the
			// allowed maximum, not an implicit default, so omitting it fails the authorize
			// with `invalid_scope`. Scopes are resource-prefixed (`organization:read_databases`)
			// and space-delimited. No PKCE: PlanetScale OAuth apps are confidential clients
			// authenticated by the client secret at token exchange.
			const params = new URLSearchParams({
				client_id: config.clientId,
				redirect_uri: options.callbackUrl,
				response_type: "code",
				scope: config.scopes,
				state,
			})
			return { redirectUrl: `${config.authorizeUrl}?${params.toString()}`, state }
		})

		const completeConnect = Effect.fn("PlanetScaleOAuthService.completeConnect")(function* (
			code: string,
			state: string,
			initiator: OAuthFlowInitiator,
		) {
			const config = yield* resolveConfig(env, clientSecret)
			const stateRow = yield* oauth.consumeStateRow(state, initiator)

			const tokenResponse = yield* oauth.exchangeAuthorizationCode(config, code, stateRow.redirectUri)

			const orgId = decodeOrgId(stateRow.orgId)
			yield* Effect.annotateCurrentSpan({ orgId })

			// Diagnostic: the exchange succeeds but the API rejects the token. Record
			// the token's shape (secret-safe: prefix + length only) and what scopes
			// PlanetScale actually granted: an opaque `pscale_oauth_` token vs a JWT,
			// and the granted-scope string, disambiguate why /v1 says `invalid_token`.
			yield* Effect.annotateCurrentSpan({
				"maple.planetscale.token.granted_scope": tokenResponse.scope ?? "(none)",
				"maple.planetscale.token.type": tokenResponse.token_type ?? "(none)",
				"maple.planetscale.token.prefix": Str.slice(0, 13)(tokenResponse.access_token),
				"maple.planetscale.token.length": tokenResponse.access_token.length,
				"maple.planetscale.token.looks_jwt": Str.split(tokenResponse.access_token, ".").length === 3,
				"maple.planetscale.token.expires_in": tokenResponse.expires_in ?? "(none)",
			})

			// The background poller and scraper must renew indefinitely; a grant with
			// no refresh token silently dies at the access-token expiry. Refuse it
			// loudly at connect time instead of storing a doomed connection.
			// PlanetScale documents no revoke endpoint, so the refused token simply
			// expires upstream.
			if (!tokenResponse.refresh_token) {
				yield* Effect.logWarning(
					"PlanetScale OAuth token exchange returned no refresh token — refusing connection",
					{ orgId },
				)
				return yield* new IntegrationsValidationError({
					message:
						"PlanetScale returned no refresh token, so this connection would stop working when the access token expires. Reconnect and grant offline access.",
				})
			}

			// Resolve what the grant can see before persisting anything: a grant with
			// no organizations can never feed metrics, so refuse it up front.
			//
			// A 401 here (milliseconds after a successful exchange) cannot be a real
			// revocation. Retry once (auth→API token-store propagation lag), then
			// introspect the token at the auth server to classify what remains: a dead
			// token means reconnecting may help; an active-but-rejected token means it
			// cannot, and saying "reconnect" would send the user in circles.
			const organizations = yield* fetchOrganizations(tokenResponse.access_token).pipe(
				Effect.catchTag("@maple/http/errors/IntegrationsRevokedError", (rejection) =>
					Effect.gen(function* () {
						yield* Effect.sleep(TOKEN_REJECTED_RETRY_DELAY)
						const retried = yield* Effect.result(fetchOrganizations(tokenResponse.access_token))
						yield* Effect.annotateCurrentSpan({
							"maple.planetscale.orgs.retry_succeeded": Result.isSuccess(retried),
						})
						if (Result.isSuccess(retried)) return retried.success
						if (retried.failure._tag !== "@maple/http/errors/IntegrationsRevokedError") {
							return yield* retried.failure
						}

						const verdict = yield* introspectToken(tokenResponse.access_token)
						yield* Effect.annotateCurrentSpan({
							"maple.planetscale.token.introspection": verdict,
						})
						if (verdict === "valid") {
							return yield* toUpstreamError(
								"PlanetScale's API rejected the new access token even though PlanetScale's auth server reports it as valid. Reconnecting won't help — try again in a few minutes, and contact support if it persists.",
								401,
							)
						}
						return yield* rejection
					}),
				),
			)
			const [firstOrganization] = organizations
			if (firstOrganization === undefined) {
				return yield* new IntegrationsValidationError({
					message: "The PlanetScale authorization grants access to no organizations",
				})
			}

			// Identify the grant for display. `/v1/user` may be outside the app's
			// scopes: fall back to the first organization id rather than failing.
			const currentUser = yield* runPlanetScale(
				httpClient,
				apiTarget(tokenResponse.access_token),
				"reading the current user",
				PlanetScale.getCurrentUser({}),
			).pipe(Effect.flatMap(decodeConsumed(CurrentUserSchema, "the current user")), Effect.option)

			const accessEnc = yield* oauth.sealAccessToken(orgId, tokenResponse.access_token)
			const refreshEnc = yield* oauth.sealRefreshToken(orgId, tokenResponse.refresh_token)
			const currentTime = yield* Clock.currentTimeMillis
			const expiresAt =
				tokenResponse.expires_in != null
					? Num.sum(currentTime, Num.multiply(tokenResponse.expires_in, 1000))
					: null

			yield* oauth.upsertConnection(orgId, currentTime, {
				externalUserId: Option.match(currentUser, {
					onNone: () => firstOrganization.id,
					onSome: (user) => user.id,
				}),
				externalUserEmail: Option.match(currentUser, {
					onNone: () => null,
					onSome: (user) => user.email ?? null,
				}),
				// The bound org slug is not known at exchange time (the picker decides);
				// status reads the org from planetscale_connections instead.
				externalAccountName: null,
				connectedByUserId: stateRow.initiatedByUserId,
				scope: tokenResponse.scope ?? "",
				accessTokenCiphertext: accessEnc.ciphertext,
				accessTokenIv: accessEnc.iv,
				accessTokenTag: accessEnc.tag,
				refreshTokenCiphertext: refreshEnc.ciphertext,
				refreshTokenIv: refreshEnc.iv,
				refreshTokenTag: refreshEnc.tag,
				expiresAt,
			})

			return { orgId, returnTo: stateRow.returnTo ?? null, organizations }
		})

		const getValidAccessToken = Effect.fn("PlanetScaleOAuthService.getValidAccessToken")(function* (
			orgId: OrgId,
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const config = yield* resolveConfig(env, clientSecret)
			// A stamped grant failed a refresh or had a fresh token rejected: refreshing or calling
			// with it again only repeats the 401. Reconnecting clears the stamp.
			const { accessToken } = yield* oauth.getValidConnectionToken(config, orgId, {
				failIfRevoked: true,
			})
			return { accessToken }
		})

		const withAccessToken = <A, E>(
			orgId: OrgId,
			use: (accessToken: string) => Effect.Effect<A, E | PlanetScaleTokenRejectedError>,
			options?: { readonly stampRevoked?: boolean },
		) =>
			resolveConfig(env, clientSecret).pipe(
				Effect.flatMap((config) =>
					oauth.withRejectedTokenRetry(config, orgId, isPlanetScaleTokenRejected, use, options),
				),
				Effect.withSpan("PlanetScaleOAuthService.withAccessToken", { attributes: { orgId } }),
			)

		const listOrganizations = Effect.fn("PlanetScaleOAuthService.listOrganizations")(function* (
			orgId: OrgId,
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			return yield* withAccessToken(orgId, fetchOrganizationsWith)
		})

		const hasConnection = Effect.fn("PlanetScaleOAuthService.hasConnection")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const row = yield* oauth.loadConnection(orgId)
			return row !== null
		})

		const connectedByUserId = Effect.fn("PlanetScaleOAuthService.connectedByUserId")(function* (
			orgId: OrgId,
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const row = yield* oauth.loadConnection(orgId)
			return row?.connectedByUserId ?? null
		})

		const grantStatus = Effect.fn("PlanetScaleOAuthService.grantStatus")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const row = yield* oauth.loadConnection(orgId)
			return {
				revokedAt: row?.revokedAt ?? null,
				expiresAt: row?.expiresAt ?? null,
				scopes: Arr.filter(Str.split(row?.scope ?? "", " "), (scope) => scope !== ""),
				updatedAt: row?.updatedAt ?? null,
			}
		})

		const markRevoked = (orgId: OrgId, unchangedSince: number) =>
			oauth.markConnectionRevoked(orgId, unchangedSince)

		const disconnect = Effect.fn("PlanetScaleOAuthService.disconnect")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			return yield* oauth.deleteConnection(orgId)
		})

		return {
			startConnect,
			completeConnect,
			getValidAccessToken,
			withAccessToken,
			listOrganizations,
			hasConnection,
			connectedByUserId,
			grantStatus,
			markRevoked,
			disconnect,
		} satisfies PlanetScaleOAuthServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(FetchHttpClient.layer))
}
