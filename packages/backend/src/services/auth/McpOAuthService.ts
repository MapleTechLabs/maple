import { floor } from "@maple/math"
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import {
	ApiKeyId,
	McpOAuthAuthorizationActionResponse,
	McpOAuthAuthorizationConflictError,
	McpOAuthAuthorizationExpiredError,
	McpOAuthAuthorizationInfoResponse,
	McpOAuthAuthorizationNotFoundError,
	McpOAuthPersistenceError,
	type OrgId,
	type RoleName,
	type UserId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { generateApiKey, hashApiKey, hashLookupToken } from "../../platform/credential-tokens"
import { ApiKeys, McpOAuthAuthorizations, McpOAuthClients, McpOAuthRefreshTokens } from "@maple/db/tables"
import { lockRefreshFamily, REFRESH_FAMILY_ABSOLUTE_TTL_MS, revokeRefreshFamily } from "./mcp-oauth-family"
import {
	Number as Num,
	DateTime,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Result,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { Env } from "@maple/backend/platform/Env"
import { McpOAuthRateLimit } from "@maple/backend/platform/bindings"
import { ingestKeyLookupHmacKey } from "@maple/backend/platform/Crypto"
import type * as Policy from "@maple/domain/policy"
import { pinAuthority } from "./pinned-authority"

const AUTHORIZATION_REQUEST_TTL_MS = Num.multiply(Num.multiply(10, 60), 1000)
const AUTHORIZATION_CODE_TTL_MS = Num.multiply(Num.multiply(5, 60), 1000)
const ACCESS_TOKEN_TTL_MS = Num.multiply(Num.multiply(60, 60), 1000)
const REFRESH_TOKEN_TTL_MS = Num.multiply(Num.multiply(Num.multiply(Num.multiply(30, 24), 60), 60), 1000)
const MCP_SCOPE = "mcp:tools"
export class McpOAuthProtocolError extends Schema.TaggedError<McpOAuthProtocolError>()(
	"@maple/backend/errors/McpOAuthProtocolError",
	{
		error: Schema.String,
		message: Schema.String,
	},
) {}

export class McpOAuthRateLimitError extends Schema.TaggedError<McpOAuthRateLimitError>()(
	"@maple/backend/errors/McpOAuthRateLimitError",
	{ message: Schema.String },
) {}

type ApprovalIdentity = {
	readonly orgId: OrgId
	readonly userId: UserId
	readonly roles: ReadonlyArray<RoleName>
	readonly permissions: Policy.Grants
	readonly userEmail: string | null
}

export interface McpOAuthRegistrationInput {
	readonly clientName: string
	readonly redirectUris: ReadonlyArray<string>
	readonly clientUri?: string
}

export interface McpOAuthRegistrationResponse {
	readonly client_id: string
	readonly client_id_issued_at: number
	readonly client_name: string
	readonly client_uri?: string
	readonly redirect_uris: ReadonlyArray<string>
	readonly token_endpoint_auth_method: "none"
	readonly grant_types: ReadonlyArray<"authorization_code" | "refresh_token">
	readonly response_types: ReadonlyArray<"code">
}

export interface McpOAuthAuthorizationInput {
	readonly clientId: string
	readonly redirectUri: string
	readonly responseType: string
	readonly state?: string
	readonly codeChallenge: string
	readonly codeChallengeMethod: string
	readonly resource: string
	readonly scope?: string
	readonly expectedResource: string
}

export interface McpOAuthTokenResponse {
	readonly access_token: string
	readonly token_type: "Bearer"
	readonly expires_in: number
	readonly refresh_token: string
	readonly scope: string
}

export interface McpOAuthAuthorizationCodeInput {
	readonly code: string
	readonly clientId: string
	readonly redirectUri: string
	readonly codeVerifier: string
	readonly resource: string
}

export interface McpOAuthRefreshInput {
	readonly refreshToken: string
	readonly clientId: string
	readonly resource: string
	readonly scope?: string
}

const makeOpaqueToken = (prefix: string) => `${prefix}${randomBytes(32).toString("base64url")}`
const decodeApiKeyId = Schema.decodeUnknownSync(ApiKeyId)

// These errors answer unauthenticated callers; `makeDbExecute` has already logged the driver's message.
const persistenceError = () =>
	new McpOAuthPersistenceError({ message: "MCP authorization is temporarily unavailable" })

// Never redirected to the client: anyone can register a redirect URI, so an error before
// consent is answered on Maple's host rather than sent to it (RFC 9700 4.11).
const protocolError = (error: string, message: string) => new McpOAuthProtocolError({ error, message })

/**
 * `Effect.fn` whose span stays `Ok` on a protocol error: that is the client's 4xx to fix (a
 * revoked or expired grant), so it is recorded as `error.type` instead of failing the span.
 */
const fnClientErrorsOk =
	(name: string) =>
	<Args extends ReadonlyArray<unknown>, A, E, R>(
		body: (...args: Args) => Effect.Effect<A, E | McpOAuthProtocolError, R>,
	) =>
	(...args: Args): Effect.Effect<A, E | McpOAuthProtocolError, R> =>
		body(...args).pipe(
			Effect.map((value): Result.Result<A, McpOAuthProtocolError> => Result.succeed(value)),
			Effect.catchIf(
				(error): error is McpOAuthProtocolError => Schema.is(McpOAuthProtocolError)(error),
				(error) =>
					Effect.annotateCurrentSpan({
						"error.type": error._tag,
						"maple.oauth.error": error.error,
					}).pipe(Effect.as(Result.fail(error))),
			),
			Effect.withSpan(name),
			Effect.flatMap(Effect.fromResult),
		)

const parseScopes = (scope: string | undefined) => {
	const scopes = [...new Set(Arr.filter(Str.split(/\s+/)(scope ?? MCP_SCOPE), Boolean))]
	return scopes.length === 1 && scopes[0] === MCP_SCOPE ? scopes : undefined
}

const isLoopbackHost = (hostname: string) =>
	hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1"

const hasSafeRedirectComponents = (url: URL) => !url.hash && !url.username && !url.password

const McpOAuthRedirectUriSchema = Schema.URLFromString.pipe(
	Schema.check(
		Schema.makeFilter(
			(url) =>
				hasSafeRedirectComponents(url) &&
				(url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname))),
			{ expected: "an HTTPS or loopback HTTP URL without credentials or a fragment" },
		),
	),
)

const LoopbackMcpOAuthRedirectUriSchema = Schema.URLFromString.pipe(
	Schema.check(
		Schema.makeFilter(
			(url) =>
				hasSafeRedirectComponents(url) && url.protocol === "http:" && isLoopbackHost(url.hostname),
			{ expected: "a loopback HTTP URL without credentials or a fragment" },
		),
	),
)

const decodeMcpOAuthRedirectUri = Schema.decodeUnknownOption(McpOAuthRedirectUriSchema)
const decodeLoopbackMcpOAuthRedirectUri = Schema.decodeUnknownOption(LoopbackMcpOAuthRedirectUriSchema)

export const validateMcpOAuthRedirectUri = (value: string): boolean =>
	Option.isSome(decodeMcpOAuthRedirectUri(value))

const parseLoopbackRedirectUri = (value: string) =>
	Option.map(decodeLoopbackMcpOAuthRedirectUri(value), (url) => {
		// RFC 8252 permits only the port to vary. Keep the original suffix so path and query
		// matching does not inherit URL parser normalization.
		const authorityStart = Num.sum(
			Option.getOrElse(Str.indexOf("//")(value), () => -1),
			2,
		)
		const suffixOffset = Str.search(/[/?]/)(Str.slice(authorityStart)(value))
		return {
			protocol: url.protocol,
			hostname: url.hostname,
			suffix: Option.match(suffixOffset, {
				onNone: () => "",
				onSome: (offset) => Str.slice(Num.sum(authorityStart, offset))(value),
			}),
		}
	})

export const matchesMcpOAuthRedirectUri = (registered: string, requested: string): boolean => {
	if (registered === requested) return validateMcpOAuthRedirectUri(registered)

	return Option.match(
		Option.all({
			registered: parseLoopbackRedirectUri(registered),
			requested: parseLoopbackRedirectUri(requested),
		}),
		{
			onNone: () => false,
			onSome: ({ registered, requested }) =>
				registered.protocol === requested.protocol &&
				registered.hostname === requested.hostname &&
				registered.suffix === requested.suffix,
		},
	)
}

const appendOAuthParams = (redirectUri: string, params: Record<string, string | undefined>) => {
	const url = new URL(redirectUri)
	for (const [key, value] of Rec.toEntries(params)) {
		if (value !== undefined) url.searchParams.set(key, value)
	}
	return url.toString()
}

const challengeForVerifier = (verifier: string) => createHash("sha256").update(verifier).digest("base64url")

const verifyPkce = (verifier: string, challenge: string) => {
	if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false
	const actual = Buffer.from(challengeForVerifier(verifier))
	const expected = Buffer.from(challenge)
	return actual.length === expected.length && timingSafeEqual(actual, expected)
}

const oauthKeyMetadata = (
	roles: ReadonlyArray<string>,
	permissions: ReadonlyArray<number> | null,
	clientId: string,
	resource: string,
) => ({
	source: "maple_mcp_oauth",
	roles: [...roles],
	...(permissions === null ? undefined : { permissions: [...permissions] }),
	clientId,
	resource,
})

export class McpOAuthService extends Context.Service<
	McpOAuthService,
	{
		readonly register: (
			input: McpOAuthRegistrationInput,
			requesterKey: string,
		) => Effect.Effect<
			McpOAuthRegistrationResponse,
			McpOAuthProtocolError | McpOAuthRateLimitError | McpOAuthPersistenceError
		>
		readonly startAuthorization: (
			input: McpOAuthAuthorizationInput,
			requesterKey: string,
		) => Effect.Effect<
			{ readonly consentUrl: string },
			McpOAuthProtocolError | McpOAuthRateLimitError | McpOAuthPersistenceError
		>
		readonly inspect: (
			requestId: string,
		) => Effect.Effect<
			McpOAuthAuthorizationInfoResponse,
			McpOAuthAuthorizationNotFoundError | McpOAuthAuthorizationExpiredError | McpOAuthPersistenceError
		>
		readonly approve: (
			requestId: string,
			identity: ApprovalIdentity,
		) => Effect.Effect<
			McpOAuthAuthorizationActionResponse,
			| McpOAuthAuthorizationNotFoundError
			| McpOAuthAuthorizationExpiredError
			| McpOAuthAuthorizationConflictError
			| McpOAuthPersistenceError
		>
		readonly deny: (
			requestId: string,
		) => Effect.Effect<
			McpOAuthAuthorizationActionResponse,
			| McpOAuthAuthorizationNotFoundError
			| McpOAuthAuthorizationExpiredError
			| McpOAuthAuthorizationConflictError
			| McpOAuthPersistenceError
		>
		readonly exchangeAuthorizationCode: (
			input: McpOAuthAuthorizationCodeInput,
			requesterKey: string,
		) => Effect.Effect<
			McpOAuthTokenResponse,
			McpOAuthProtocolError | McpOAuthRateLimitError | McpOAuthPersistenceError
		>
		readonly refresh: (
			input: McpOAuthRefreshInput,
			requesterKey: string,
		) => Effect.Effect<
			McpOAuthTokenResponse,
			McpOAuthProtocolError | McpOAuthRateLimitError | McpOAuthPersistenceError
		>
		readonly revoke: (
			token: string,
			clientId: string,
			requesterKey?: string,
		) => Effect.Effect<void, McpOAuthRateLimitError | McpOAuthPersistenceError>
	}
>()("@maple/backend/services/McpOAuthService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const dbExecute = makeDbExecute(database, "McpOAuthService", persistenceError)
		const env = yield* Env
		// Absent outside the api Worker (tests): the check then passes.
		const rateLimit = yield* Effect.serviceOption(McpOAuthRateLimit)
		const apiKeyHmacKey = yield* ingestKeyLookupHmacKey(
			env,
			(message) => new McpOAuthPersistenceError({ message }),
		)

		const checkRateLimit = Effect.fn("McpOAuthService.checkRateLimit")(function* (key: string) {
			if (Option.isNone(rateLimit)) return
			// A limiter outage fails open: the flow is not refused for it.
			const outcome = yield* rateLimit.value
				.limit(`${env.MAPLE_ENVIRONMENT}:mcp-oauth:${key}`)
				.pipe(Effect.orElseSucceed(() => undefined))
			if (outcome && !outcome.success) {
				return yield* new McpOAuthRateLimitError({
					message: "Too many OAuth requests. Wait a minute and try again.",
				})
			}
		})

		const purgeExpired = Effect.fn("McpOAuthService.purgeExpired")(function* (now: number) {
			yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						yield* db.run(
							PG.deleteFrom(McpOAuthAuthorizations).where(($) => [$.expiresAt.lt(now)]),
						)
						yield* db.run(
							PG.deleteFrom(McpOAuthRefreshTokens).where(($) => [$.expiresAt.lt(now)]),
						)
					}),
				),
			)
		})

		const register = fnClientErrorsOk("McpOAuthService.register")(
			Effect.fnUntraced(function* (input: McpOAuthRegistrationInput, requesterKey: string) {
				yield* checkRateLimit(`register:${requesterKey}`)
				const clientName = Str.slice(0, 120)(Str.trim(input.clientName))
				const redirectUris = [...new Set(input.redirectUris)]
				if (!clientName)
					return yield* protocolError("invalid_client_metadata", "client_name is required")
				if (
					redirectUris.length === 0 ||
					redirectUris.length > 10 ||
					Arr.some(redirectUris, (uri) => uri.length > 2048) ||
					Arr.some(redirectUris, (uri) => !validateMcpOAuthRedirectUri(uri))
				) {
					return yield* protocolError(
						"invalid_redirect_uri",
						"redirect_uris must contain one to ten HTTPS or loopback HTTP URLs without fragments",
					)
				}
				if (
					input.clientUri &&
					(input.clientUri.length > 2048 || !validateMcpOAuthRedirectUri(input.clientUri))
				) {
					return yield* protocolError(
						"invalid_client_metadata",
						"client_uri must be an HTTPS or loopback URL",
					)
				}
				const now = yield* Clock.currentTimeMillis
				const clientId = makeOpaqueToken("maple_mcp_client_")
				yield* dbExecute((db) =>
					db.run(
						PG.insertInto(McpOAuthClients).values({
							clientId,
							clientName,
							redirectUris,
							clientUri: input.clientUri ?? null,
							createdAt: now,
						}),
					),
				)
				return {
					client_id: clientId,
					client_id_issued_at: floor(Num.divideUnsafe(now, 1000)),
					client_name: clientName,
					...(input.clientUri ? { client_uri: input.clientUri } : undefined),
					redirect_uris: redirectUris,
					token_endpoint_auth_method: "none" as const,
					grant_types: ["authorization_code", "refresh_token"] as const,
					response_types: ["code"] as const,
				}
			}),
		)

		const startAuthorization = fnClientErrorsOk("McpOAuthService.startAuthorization")(
			Effect.fnUntraced(function* (input: McpOAuthAuthorizationInput, requesterKey: string) {
				yield* checkRateLimit(`authorize:${requesterKey}`)
				const clients = yield* dbExecute((db) =>
					db.run(
						PG.from(McpOAuthClients)
							.select()
							.where(($) => [$.clientId.eq(input.clientId)])
							.limit(1),
					),
				)
				const client = clients[0]
				if (client === undefined) return yield* protocolError("invalid_request", "Unknown client_id")
				if (
					!Arr.some(client.redirectUris, (registered) =>
						matchesMcpOAuthRedirectUri(registered, input.redirectUri),
					)
				) {
					return yield* protocolError(
						"invalid_request",
						"redirect_uri is not registered for this client",
					)
				}
				if (input.state && input.state.length > 1024) {
					return yield* protocolError("invalid_request", "state is too long")
				}
				if (input.responseType !== "code") {
					return yield* protocolError(
						"unsupported_response_type",
						"Only response_type=code is supported",
					)
				}
				if (
					input.codeChallengeMethod !== "S256" ||
					!/^[A-Za-z0-9_-]{43}$/.test(input.codeChallenge)
				) {
					return yield* protocolError(
						"invalid_request",
						"A valid S256 PKCE code challenge is required",
					)
				}
				if (input.resource !== input.expectedResource) {
					return yield* protocolError(
						"invalid_target",
						"resource must identify this Maple MCP server",
					)
				}
				const scopes = parseScopes(input.scope)
				if (!scopes) return yield* protocolError("invalid_scope", `Only ${MCP_SCOPE} is supported`)
				const now = yield* Clock.currentTimeMillis
				yield* purgeExpired(now)
				const requestId = makeOpaqueToken("mcp_auth_")
				yield* dbExecute((db) =>
					db.run(
						PG.insertInto(McpOAuthAuthorizations).values({
							requestIdHash: hashLookupToken("mcp-oauth/request-id", requestId, apiKeyHmacKey),
							clientId: client.clientId,
							clientName: client.clientName,
							redirectUri: input.redirectUri,
							state: input.state ?? null,
							resource: input.resource,
							scopes,
							codeChallenge: input.codeChallenge,
							createdAt: now,
							expiresAt: Num.sum(now, AUTHORIZATION_REQUEST_TTL_MS),
						}),
					),
				)
				return {
					consentUrl: `${Str.replace(/\/+$/, "")(env.MAPLE_APP_BASE_URL)}/mcp-authorize?request_id=${encodeURIComponent(requestId)}`,
				}
			}),
		)

		const findAuthorization = Effect.fn("McpOAuthService.findAuthorization")(function* (
			requestId: string,
		) {
			if (!Str.startsWith("mcp_auth_")(requestId) || requestId.length > 128) {
				return yield* new McpOAuthAuthorizationNotFoundError({
					message: "OAuth authorization request not found",
				})
			}
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(McpOAuthAuthorizations)
						.select()
						.where(($) => [
							$.requestIdHash.eq(
								hashLookupToken("mcp-oauth/request-id", requestId, apiKeyHmacKey),
							),
						])
						.limit(1),
				),
			)
			if (rows[0] === undefined) {
				return yield* new McpOAuthAuthorizationNotFoundError({
					message: "OAuth authorization request not found",
				})
			}
			return rows[0]
		})

		const requireActiveAuthorization = Effect.fn("McpOAuthService.requireActiveAuthorization")(function* (
			requestId: string,
		) {
			const row = yield* findAuthorization(requestId)
			const now = yield* Clock.currentTimeMillis
			if (row.expiresAt <= now) {
				return yield* new McpOAuthAuthorizationExpiredError({
					message: "OAuth authorization request expired",
				})
			}
			return row
		})

		const inspect = Effect.fn("McpOAuthService.inspect")(function* (requestId: string) {
			const row = yield* requireActiveAuthorization(requestId)
			const status =
				row.usedAt !== null
					? ("used" as const)
					: row.deniedAt !== null
						? ("denied" as const)
						: row.approvedAt !== null
							? ("approved" as const)
							: ("pending" as const)
			return new McpOAuthAuthorizationInfoResponse({
				clientName: row.clientName,
				redirectUri: row.redirectUri,
				resource: row.resource,
				scopes: row.scopes,
				expiresAt: DateTime.formatIso(DateTime.makeUnsafe(row.expiresAt)),
				status,
			})
		})

		const approve = Effect.fn("McpOAuthService.approve")(function* (
			requestId: string,
			identity: ApprovalIdentity,
		) {
			const row = yield* requireActiveAuthorization(requestId)
			if (row.approvedAt !== null || row.deniedAt !== null || row.usedAt !== null) {
				return yield* new McpOAuthAuthorizationConflictError({
					message: "OAuth authorization request was already used",
				})
			}
			const now = yield* Clock.currentTimeMillis
			const code = makeOpaqueToken("mcp_code_")
			const pinned = pinAuthority(identity)
			const updated = yield* dbExecute((db) =>
				db.run(
					PG.update(McpOAuthAuthorizations)
						.set({
							authorizationCodeHash: hashLookupToken(
								"mcp-oauth/authorization-code",
								code,
								apiKeyHmacKey,
							),
							approvedOrgId: identity.orgId,
							approvedUserId: identity.userId,
							approvedRoles: pinned.roles,
							approvedPermissions: pinned.permissions ?? null,
							approvedUserEmail: identity.userEmail,
							approvedAt: now,
							expiresAt: Num.sum(now, AUTHORIZATION_CODE_TTL_MS),
						})
						.where(($) => [
							$.requestIdHash.eq(row.requestIdHash),
							$.approvedAt.isNull(),
							$.deniedAt.isNull(),
						])
						.returning("requestIdHash"),
				),
			)
			if (updated.length === 0) {
				return yield* new McpOAuthAuthorizationConflictError({
					message: "OAuth authorization request was already used",
				})
			}
			return new McpOAuthAuthorizationActionResponse({
				status: "approved",
				redirectUri: appendOAuthParams(row.redirectUri, { code, state: row.state ?? undefined }),
			})
		})

		const deny = Effect.fn("McpOAuthService.deny")(function* (requestId: string) {
			const row = yield* requireActiveAuthorization(requestId)
			if (row.approvedAt !== null || row.deniedAt !== null || row.usedAt !== null) {
				return yield* new McpOAuthAuthorizationConflictError({
					message: "OAuth authorization request was already used",
				})
			}
			const now = yield* Clock.currentTimeMillis
			const updated = yield* dbExecute((db) =>
				db.run(
					PG.update(McpOAuthAuthorizations)
						.set({ deniedAt: now })
						.where(($) => [
							$.requestIdHash.eq(row.requestIdHash),
							$.approvedAt.isNull(),
							$.deniedAt.isNull(),
						])
						.returning("requestIdHash"),
				),
			)
			if (updated.length === 0) {
				return yield* new McpOAuthAuthorizationConflictError({
					message: "OAuth authorization request was already used",
				})
			}
			return new McpOAuthAuthorizationActionResponse({
				status: "denied",
				redirectUri: appendOAuthParams(row.redirectUri, {
					error: "access_denied",
					error_description: "The user denied the authorization request",
					state: row.state ?? undefined,
				}),
			})
		})

		const makeTokenValues = (input: {
			readonly clientId: string
			readonly clientName: string
			readonly resource: string
			readonly scopes: ReadonlyArray<string>
			readonly orgId: string
			readonly userId: string
			readonly roles: ReadonlyArray<string>
			readonly userEmail: string | null
			readonly familyId?: string
		}) => {
			const accessToken = generateApiKey()
			const refreshToken = makeOpaqueToken("maple_mcp_refresh_")
			const accessKeyId = decodeApiKeyId(randomUUID())
			const refreshId = randomUUID()
			const familyId = input.familyId ?? randomUUID()
			return { accessToken, refreshToken, accessKeyId, refreshId, familyId }
		}

		const tokenResponse = (accessToken: string, refreshToken: string, scopes: ReadonlyArray<string>) => ({
			access_token: accessToken,
			token_type: "Bearer" as const,
			expires_in: Num.divideUnsafe(ACCESS_TOKEN_TTL_MS, 1000),
			refresh_token: refreshToken,
			scope: Arr.join(scopes, " "),
		})

		const exchangeAuthorizationCode = fnClientErrorsOk("McpOAuthService.exchangeAuthorizationCode")(
			Effect.fnUntraced(function* (input: McpOAuthAuthorizationCodeInput, requesterKey: string) {
				yield* checkRateLimit(`token:${requesterKey}`)
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(McpOAuthAuthorizations)
							.select()
							.where(($) => [
								$.authorizationCodeHash.eq(
									hashLookupToken(
										"mcp-oauth/authorization-code",
										input.code,
										apiKeyHmacKey,
									),
								),
							])
							.limit(1),
					),
				)
				const row = rows[0]
				const now = yield* Clock.currentTimeMillis
				if (
					row === undefined ||
					row.approvedAt === null ||
					!row.approvedOrgId ||
					!row.approvedUserId ||
					!row.approvedRoles ||
					row.deniedAt !== null ||
					row.usedAt !== null ||
					row.expiresAt <= now ||
					row.clientId !== input.clientId ||
					row.redirectUri !== input.redirectUri ||
					row.resource !== input.resource ||
					!verifyPkce(input.codeVerifier, row.codeChallenge)
				) {
					return yield* protocolError(
						"invalid_grant",
						"Authorization code is invalid, expired, or already used",
					)
				}
				const { approvedOrgId, approvedUserId, approvedRoles, approvedPermissions } = row
				const values = makeTokenValues({
					clientId: row.clientId,
					clientName: row.clientName,
					resource: row.resource,
					scopes: row.scopes,
					orgId: approvedOrgId,
					userId: approvedUserId,
					roles: approvedRoles,
					userEmail: row.approvedUserEmail,
				})
				const issued = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const claimed = yield* db.run(
								PG.update(McpOAuthAuthorizations)
									.set({ usedAt: now })
									.where(($) => [
										$.requestIdHash.eq(row.requestIdHash),
										$.usedAt.isNull(),
										$.expiresAt.gt(now),
									])
									.returning("requestIdHash"),
							)
							if (claimed.length === 0) return false
							yield* db.run(
								PG.insertInto(ApiKeys).values({
									id: values.accessKeyId,
									orgId: approvedOrgId,
									name: row.clientName,
									description: "OAuth access token for the Maple MCP server",
									keyHash: hashApiKey(values.accessToken, apiKeyHmacKey),
									keyPrefix: Str.slice(0, 12)(values.accessToken) + "...",
									kind: "mcp",
									scopes: row.scopes,
									metadataJson: oauthKeyMetadata(
										approvedRoles,
										approvedPermissions,
										row.clientId,
										row.resource,
									),
									expiresAt: Num.sum(now, ACCESS_TOKEN_TTL_MS),
									createdAt: now,
									createdBy: approvedUserId,
									createdByEmail: row.approvedUserEmail,
								}),
							)
							yield* db.run(
								PG.insertInto(McpOAuthRefreshTokens).values({
									id: values.refreshId,
									tokenHash: hashLookupToken(
										"mcp-oauth/refresh-token",
										values.refreshToken,
										apiKeyHmacKey,
									),
									familyId: values.familyId,
									clientId: row.clientId,
									resource: row.resource,
									scopes: row.scopes,
									orgId: approvedOrgId,
									userId: approvedUserId,
									roles: approvedRoles,
									permissions: approvedPermissions,
									userEmail: row.approvedUserEmail,
									accessKeyId: values.accessKeyId,
									createdAt: now,
									expiresAt: Num.sum(now, REFRESH_TOKEN_TTL_MS),
									familyExpiresAt: Num.sum(now, REFRESH_FAMILY_ABSOLUTE_TTL_MS),
								}),
							)
							return true
						}),
					),
				)
				if (!issued)
					return yield* protocolError("invalid_grant", "Authorization code was already used")
				return tokenResponse(values.accessToken, values.refreshToken, row.scopes)
			}),
		)

		const refresh = fnClientErrorsOk("McpOAuthService.refresh")(
			Effect.fnUntraced(function* (input: McpOAuthRefreshInput, requesterKey: string) {
				yield* checkRateLimit(`token:${requesterKey}`)
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(McpOAuthRefreshTokens)
							.select()
							.where(($) => [
								$.tokenHash.eq(
									hashLookupToken(
										"mcp-oauth/refresh-token",
										input.refreshToken,
										apiKeyHmacKey,
									),
								),
							])
							.limit(1),
					),
				)
				const row = rows[0]
				const now = yield* Clock.currentTimeMillis
				const requestedScopes = parseScopes(input.scope)
				if (
					row === undefined ||
					row.expiresAt <= now ||
					row.clientId !== input.clientId ||
					row.resource !== input.resource ||
					!requestedScopes ||
					Arr.some(requestedScopes, (scope) => !row.scopes.includes(scope))
				) {
					return yield* protocolError("invalid_grant", "Refresh token is invalid or expired")
				}
				// The grant's absolute ceiling. Rotation resets `expires_at`, so this is
				// the only thing that ever ends a grant nobody explicitly revoked.
				// A pre-column row is anchored from the row in hand (at most one
				// rotation window old) rather than being grandfathered in forever.
				const familyExpiresAtMs =
					row.familyExpiresAt ?? Num.sum(row.createdAt, REFRESH_FAMILY_ABSOLUTE_TTL_MS)
				if (familyExpiresAtMs <= now) {
					yield* dbExecute((db) => db.transaction(revokeRefreshFamily(db, row.familyId, now)))
					return yield* protocolError(
						"invalid_grant",
						"Authorization has expired; sign in again to reauthorize",
					)
				}
				// The visible `api_keys` row is the only handle a member has on this
				// grant in the UI, and revoking it used to be a no-op the next rotation
				// undid. Treating it as the grant's kill switch is what makes that
				// button (and the membership-removal sweep) actually bite.
				const accessKeyRows = yield* dbExecute((db) =>
					db.run(
						PG.from(ApiKeys)
							.select("revoked", "name")
							.where(($) => [$.id.eq(row.accessKeyId)])
							.limit(1),
					),
				)
				const accessKeyRow = accessKeyRows[0]
				if (accessKeyRow === undefined || accessKeyRow.revoked) {
					yield* dbExecute((db) => db.transaction(revokeRefreshFamily(db, row.familyId, now)))
					return yield* protocolError(
						"invalid_grant",
						"The grant behind this refresh token was revoked",
					)
				}
				if (row.revokedAt !== null) {
					yield* dbExecute((db) => db.transaction(revokeRefreshFamily(db, row.familyId, now)))
					return yield* protocolError(
						"invalid_grant",
						"Refresh token reuse detected; the grant was revoked",
					)
				}
				const values = makeTokenValues({
					clientId: row.clientId,
					clientName: accessKeyRow.name,
					resource: row.resource,
					scopes: requestedScopes,
					orgId: row.orgId,
					userId: row.userId,
					roles: row.roles,
					userEmail: row.userEmail,
					familyId: row.familyId,
				})
				const outcome = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* lockRefreshFamily(db, row.familyId)
							const claimed = yield* db.run(
								PG.update(McpOAuthRefreshTokens)
									.set({ revokedAt: now, replacedById: values.refreshId })
									.where(($) => [
										$.id.eq(row.id),
										$.revokedAt.isNull(),
										$.expiresAt.gt(now),
									])
									.returning("id"),
							)
							if (claimed.length === 0) {
								yield* revokeRefreshFamily(db, row.familyId, now)
								return "reused" as const
							}
							const retiredAccessKey = yield* db.run(
								PG.update(ApiKeys)
									.set({ revoked: true, revokedAt: now })
									.where(($) => [$.id.eq(row.accessKeyId), $.revoked.eq(false)])
									.returning("id"),
							)
							if (retiredAccessKey.length === 0) {
								yield* revokeRefreshFamily(db, row.familyId, now)
								return "revoked" as const
							}
							yield* db.run(
								PG.insertInto(ApiKeys).values({
									id: values.accessKeyId,
									orgId: row.orgId,
									// The client name the member approved, so the key stays recognisable.
									name: accessKeyRow.name,
									description: "OAuth access token for the Maple MCP server",
									keyHash: hashApiKey(values.accessToken, apiKeyHmacKey),
									keyPrefix: Str.slice(0, 12)(values.accessToken) + "...",
									kind: "mcp",
									scopes: requestedScopes,
									metadataJson: oauthKeyMetadata(
										row.roles,
										row.permissions,
										row.clientId,
										row.resource,
									),
									expiresAt: Num.sum(now, ACCESS_TOKEN_TTL_MS),
									createdAt: now,
									createdBy: row.userId,
									createdByEmail: row.userEmail,
								}),
							)
							yield* db.run(
								PG.insertInto(McpOAuthRefreshTokens).values({
									id: values.refreshId,
									tokenHash: hashLookupToken(
										"mcp-oauth/refresh-token",
										values.refreshToken,
										apiKeyHmacKey,
									),
									familyId: row.familyId,
									clientId: row.clientId,
									resource: row.resource,
									scopes: requestedScopes,
									orgId: row.orgId,
									userId: row.userId,
									roles: row.roles,
									permissions: row.permissions,
									userEmail: row.userEmail,
									accessKeyId: values.accessKeyId,
									createdAt: now,
									// Never extended past the rotating token's own window: the
									// grant dies at whichever of the two comes first.
									expiresAt: Num.ReducerMin.combine(
										Num.sum(now, REFRESH_TOKEN_TTL_MS),
										familyExpiresAtMs,
									),
									familyExpiresAt: familyExpiresAtMs,
								}),
							)
							return "issued" as const
						}),
					),
				)
				if (outcome === "reused") {
					return yield* protocolError(
						"invalid_grant",
						"Refresh token reuse detected; the grant was revoked",
					)
				}
				if (outcome === "revoked") {
					return yield* protocolError(
						"invalid_grant",
						"The grant behind this refresh token was revoked",
					)
				}
				return tokenResponse(values.accessToken, values.refreshToken, requestedScopes)
			}),
		)

		const revoke = Effect.fn("McpOAuthService.revoke")(function* (
			token: string,
			clientId: string,
			requesterKey?: string,
		) {
			if (requesterKey !== undefined) {
				yield* checkRateLimit(`revoke:${requesterKey}`)
			}
			const now = yield* Clock.currentTimeMillis
			if (Str.startsWith("maple_mcp_refresh_")(token)) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(McpOAuthRefreshTokens)
							.select()
							.where(($) => [
								$.tokenHash.eq(
									hashLookupToken("mcp-oauth/refresh-token", token, apiKeyHmacKey),
								),
							])
							.limit(1),
					),
				)
				const row = rows[0]
				if (row !== undefined && row.clientId === clientId) {
					yield* dbExecute((db) => db.transaction(revokeRefreshFamily(db, row.familyId, now)))
				}
				return
			}
			const keyHash = hashApiKey(token, apiKeyHmacKey)
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(ApiKeys)
						.select()
						.where(($) => [$.keyHash.eq(keyHash)])
						.limit(1),
				),
			)
			const row = rows[0]
			const metadata = row?.metadataJson
			if (
				row !== undefined &&
				typeof metadata === "object" &&
				metadata !== null &&
				"source" in metadata &&
				metadata.source === "maple_mcp_oauth" &&
				"clientId" in metadata &&
				metadata.clientId === clientId
			) {
				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const refreshRows = yield* db.run(
								PG.from(McpOAuthRefreshTokens)
									.select("familyId")
									.where(($) => [$.accessKeyId.eq(row.id)])
									.limit(1),
							)
							if (refreshRows[0] !== undefined) {
								yield* revokeRefreshFamily(db, refreshRows[0].familyId, now)
								return
							}
							yield* db.run(
								PG.update(ApiKeys)
									.set({ revoked: true, revokedAt: now })
									.where(($) => [$.id.eq(row.id)]),
							)
						}),
					),
				)
			}
		})

		return {
			register,
			startAuthorization,
			inspect,
			approve,
			deny,
			exchangeAuthorizationCode,
			refresh,
			revoke,
		}
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

export const MCP_OAUTH_SCOPE = MCP_SCOPE
