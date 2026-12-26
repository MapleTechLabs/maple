// Shared auth core for Maple services. These are the pure tenant-resolution +
// self-hosted login primitives (Clerk session verification and self-hosted
// HS256 JWT verify/sign) with NO dependency on any app's `Env` service: every
// factory takes a structural {@link AuthEnv} (or a `Pick` of it). `apps/api`
// wraps these in an `AuthService` Context.Service bound to its `Env`; the
// standalone `apps/electric-sync` worker feeds them its own small config. Auth
// is the one genuinely cross-service concern, so it lives in this lean package
// (effect + @maple/domain + Clerk) rather than an app. `@clerk/backend` only verifies
// session tokens; every Backend API call goes through `@distilled.cloud/clerk`.
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto"
import { type ClerkClient, createClerkClient } from "@clerk/backend"
import * as Clerk from "@distilled.cloud/clerk"
import { AuthMode, OrgId, RoleName, UserId } from "@maple/primitives"
import {
	AuthorizationUnavailableError,
	OrganizationAccessDeniedError,
	type SessionImpersonation,
	type TenantContext,
	UnauthorizedError,
} from "@maple/domain/http/tenant"
import {
	SelfHostedAuthDisabledError,
	SelfHostedInvalidPasswordError,
	SelfHostedLoginResponse,
} from "@maple/domain/http/auth"
import * as Policy from "@maple/domain/policy"
import {
	Number as Num,
	Cache,
	Clock,
	Duration,
	Effect,
	Exit,
	Option,
	Redacted,
	Result,
	Schema,
	SchemaGetter,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { parseAuthMode } from "./auth-mode"
import { type ClerkApi, clerkApiFor } from "./clerk-api"

/**
 * A self-hosted session is bounded by TWO clocks, because the HMAC key IS the
 * root password: there is no session store to revoke against, so the only thing
 * that can end a leaked token is time.
 *
 * - {@link SELF_HOSTED_SESSION_TTL_SECONDS} bounds ONE minted token: short
 *   enough that a leaked token dies on its own, long enough to cover a working
 *   day of dashboard use without a mid-session logout.
 * - {@link SELF_HOSTED_SESSION_MAX_LIFETIME_SECONDS} bounds the whole login.
 *   Renewal mints a fresh token but carries the ORIGINAL deadline forward in
 *   `session_exp`, so a stolen token cannot be refreshed forever; past the
 *   deadline the root password has to be entered again.
 *
 * The second clock is what makes the first one mean something. Sliding renewal
 * with no absolute cap is indistinguishable from the non-expiring token this
 * replaced.
 */
export const SELF_HOSTED_SESSION_TTL_SECONDS = Num.multiply(Num.multiply(12, 60), 60)
export const SELF_HOSTED_SESSION_MAX_LIFETIME_SECONDS = Num.multiply(
	Num.multiply(Num.multiply(7, 24), 60),
	60,
)

// Minting and verification normally share one clock (one deployment verifying
// what it just signed), but a multi-instance self-hosted install can skew by a
// few seconds, and a fresh token rejected as "issued in the future" is an
// unrecoverable login loop. The leeway therefore applies ONLY to `iat`, which we
// mint ourselves; `nbf`/`exp` boundaries stay exact because they are
// RFC-specified and, on a correctly signed token, attacker-chosen.
const CLOCK_SKEW_LEEWAY_SECONDS = 60

type HeaderRecord = Record<string, string | undefined>

const JwtHeaderSchema = Schema.Struct({
	alg: Schema.optionalKey(Schema.String),
})

// RFC 7519 temporal claims are "seconds since epoch" numbers. `isFinite` rejects
// the one JSON-reachable non-number: an overflowing literal such as `1e999`,
// which parses to `Infinity` and would otherwise mean "never expires".
const JwtSeconds = Schema.Number.check(Schema.isFinite())

// A `roles` claim arrives either as an array or as a comma-separated string.
// Normalization is deliberately ASYMMETRIC and must stay that way: the string
// form splits/trims/drops blanks, the array form is passed through untouched so
// that `["root", "  "]` keeps failing `RoleName` (trimmed, min length 1). Trimming
// array entries here would ACCEPT tokens that are rejected today.
const normalizeRoles = (value: readonly string[] | string): readonly string[] => {
	const roles =
		typeof value === "string"
			? Arr.filter(
					Arr.map(Str.split(",")(value), (part) => Str.trim(part)),
					Boolean,
				)
			: value
	// A self-hosted token that names no role is the root operator: the HMAC key IS
	// the root password, so signing capability already implies root. Preserved from
	// the pre-schema code path rather than introduced here.
	return roles.length > 0 ? roles : ["root"]
}

const SelfHostedRoles = Schema.Union([Schema.Array(Schema.String), Schema.String]).pipe(
	Schema.decodeTo(Schema.Array(RoleName), {
		decode: SchemaGetter.transform(normalizeRoles),
		encode: SchemaGetter.passthrough({ strict: false }),
	}),
	Schema.withDecodingDefaultKey(Effect.succeed<readonly string[]>([])),
)

/**
 * The self-hosted session contract, decoded IMMEDIATELY after the HMAC signature
 * is verified: there is no permissive intermediate payload and no second
 * validation pipeline downstream.
 *
 * Every field a caller is trusted with is required and branded here: `sub` is a
 * `UserId`, `org_id` an `OrgId`, `roles` a normalized `RoleName[]`, and `authMode`
 * the literal `"self_hosted"` (a Clerk-mode token presented on the self-hosted
 * path is not a self-hosted session).
 *
 * `iat` is REQUIRED: `signHs256Jwt` is the only minter that has ever existed and
 * it has always set `iat`, so requiring it invalidates nothing already issued;
 * and it is what gives a pre-`exp` token a bounded life (see the max-age check in
 * {@link verifySelfHostedSessionToken}). `exp`/`session_exp` stay optional for
 * exactly one release cycle: tokens minted before this change carry neither, and
 * requiring them would log every running deployment out at deploy time. They age
 * out under the max-age rule within
 * {@link SELF_HOSTED_SESSION_MAX_LIFETIME_SECONDS}, after which both can be
 * promoted to required. `nbf` is optional because nothing mints it; it is honored
 * if a token carries one.
 */
const SelfHostedSessionClaims = Schema.Struct({
	sub: UserId,
	org_id: OrgId,
	authMode: Schema.Literal("self_hosted"),
	roles: SelfHostedRoles,
	iat: JwtSeconds,
	exp: Schema.optionalKey(JwtSeconds),
	session_exp: Schema.optionalKey(JwtSeconds),
	nbf: Schema.optionalKey(JwtSeconds),
})
type SelfHostedSessionClaims = typeof SelfHostedSessionClaims.Type

const decodeOrgIdSync = Schema.decodeUnknownSync(OrgId)
const decodeUserIdSync = Schema.decodeUnknownSync(UserId)
const decodeRoleNameSync = Schema.decodeUnknownSync(RoleName)
const decodeRoleNameOption = Schema.decodeUnknownOption(RoleName)

const unauthorized = (message: string) =>
	new UnauthorizedError({
		message,
	})

/** A signed-in user with no organization to act in; v2 exposes this one case to clients. */
const noActiveOrganization = () =>
	new UnauthorizedError({ message: "Active organization is required", reason: "no_active_organization" })

// NOTE: the decode helpers below deliberately discard the parse error and the
// JWT checks in `verifySelfHostedSessionToken` do the same. Auth failures must NOT leak
// validation hints (e.g. which schema field rejected the input) to unauthorized
// callers: that's an oracle for credential stuffing. Do not refactor these to
// preserve `cause`.
const decodeOrgId = (value: string, message: string): Effect.Effect<OrgId, UnauthorizedError> =>
	Schema.decodeEffect(OrgId)(value).pipe(Effect.mapError(() => unauthorized(message)))

const decodeUserId = (value: string, message: string): Effect.Effect<UserId, UnauthorizedError> =>
	Schema.decodeEffect(UserId)(value).pipe(Effect.mapError(() => unauthorized(message)))

const decodeRoleName = (value: string, message: string): Effect.Effect<RoleName, UnauthorizedError> =>
	Schema.decodeEffect(RoleName)(value).pipe(Effect.mapError(() => unauthorized(message)))

const getHeader = (headers: HeaderRecord, key: string): string | undefined => {
	const exact = headers[key]
	if (exact) return exact
	return headers[Str.toLowerCase(key)]
}

const getBearerToken = (headers: HeaderRecord): string | undefined => {
	const header = getHeader(headers, "authorization")
	if (!header) return undefined
	const [scheme, token] = Str.split(" ")(header)
	if (!scheme || !token || Str.toLowerCase(scheme) !== "bearer") return undefined
	return token
}

/**
 * The bearer and nothing else. A cookie the browser attaches on its own is never a credential
 * here, so only a caller that can read the session token can act with it.
 */
const toHeaders = (headers: HeaderRecord): Headers => {
	const requestHeaders = new Headers()

	for (const [name, value] of Rec.toEntries(headers)) {
		if (value !== undefined && Str.toLowerCase(name) === "authorization") {
			requestHeaders.set(name, value)
		}
	}

	return requestHeaders
}

const toRequest = (headers: HeaderRecord): Request => {
	const host = getHeader(headers, "host") ?? "localhost"
	const protocol = getHeader(headers, "x-forwarded-proto") ?? "http"

	return new Request(`${protocol}://${host}/`, {
		headers: toHeaders(headers),
	})
}

const decodeBase64Url = (input: string): string => {
	const normalized = Str.replace(/_/g, "/")(Str.replace(/-/g, "+")(input))
	const padding = Num.remainder(normalized.length, 4)
	const padded = padding === 0 ? normalized : `${normalized}${Str.repeat(Num.subtract(4, padding))("=")}`
	return Buffer.from(padded, "base64").toString("utf8")
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const encodeBase64Url = (value: unknown): string => Buffer.from(encodeJson(value)).toString("base64url")

/** HKDF `info` for the session MAC key; bump the version to invalidate every session. */
const SESSION_KEY_INFO = "maple/self-hosted-session-mac/v1"

type SelfHostedSessionKeyEnv = Pick<AuthEnv, "MAPLE_ROOT_PASSWORD" | "MAPLE_SESSION_SIGNING_SECRET">

const selfHostedSessionKeys = new WeakMap<SelfHostedSessionKeyEnv, Buffer>()

/**
 * The HMAC key self-hosted sessions are signed with. With `MAPLE_SESSION_SIGNING_SECRET` set it is
 * HKDF-SHA256 over that secret (salted with the root password, so rotating either revokes every
 * session) and a captured token reveals nothing about the password. Without it the key is derived
 * from the password alone, which is only as strong as the password.
 *
 * Cached per `env` instance (matching `clerkVerifierFor`) so HKDF is not recomputed on every request.
 */
const selfHostedSessionKey = (env: SelfHostedSessionKeyEnv): Effect.Effect<Buffer> => {
	const cached = selfHostedSessionKeys.get(env)
	if (cached !== undefined) return Effect.succeed(cached)
	return Effect.map(requireSecret(env.MAPLE_ROOT_PASSWORD, "MAPLE_ROOT_PASSWORD"), (rootPassword) => {
		const signingSecret = getOptionalSecret(env.MAPLE_SESSION_SIGNING_SECRET ?? Option.none())
		const derived = Buffer.from(
			signingSecret === undefined
				? hkdfSync("sha256", rootPassword, "", SESSION_KEY_INFO, 32)
				: hkdfSync("sha256", signingSecret, rootPassword, SESSION_KEY_INFO, 32),
		)
		selfHostedSessionKeys.set(env, derived)
		return derived
	})
}

const verifySelfHostedSessionToken = Effect.fn("AuthService.verifySelfHostedSessionToken")(function* (
	token: string,
	key: Buffer,
): Effect.fn.Return<SelfHostedSessionClaims, UnauthorizedError> {
	const parts = Str.split(".")(token)
	const [encodedHeader, encodedPayload, encodedSignature] = parts
	if (parts.length !== 3 || encodedPayload === undefined || encodedSignature === undefined) {
		return yield* unauthorized("Invalid JWT format")
	}

	const header = yield* Schema.decodeEffect(Schema.fromJsonString(JwtHeaderSchema))(
		decodeBase64Url(encodedHeader),
	).pipe(Effect.mapError(() => unauthorized("Invalid JWT header")))
	// HS256 is pinned, not negotiated: the header cannot select `none`, another MAC,
	// or an asymmetric algorithm. The only verification below is an HMAC with the
	// session key, so there is no key-confusion surface either.
	if (header.alg !== "HS256") {
		return yield* unauthorized("Unsupported JWT algorithm")
	}

	const data = `${encodedHeader}.${encodedPayload}`
	const expected = createHmac("sha256", key).update(data).digest("base64url")
	const expectedBuffer = Buffer.from(expected)
	const actualBuffer = Buffer.from(encodedSignature)

	if (expectedBuffer.length !== actualBuffer.length || !timingSafeEqual(expectedBuffer, actualBuffer)) {
		return yield* unauthorized("Invalid JWT signature")
	}

	const claims = yield* Schema.decodeEffect(Schema.fromJsonString(SelfHostedSessionClaims))(
		decodeBase64Url(encodedPayload),
	).pipe(Effect.mapError(() => unauthorized("Invalid self-hosted session token")))
	// JWT exp/nbf are in seconds since epoch (RFC 7519); divide Clock millis.
	const currentTimeMs = yield* Clock.currentTimeMillis
	const now = Math.floor(Num.divideUnsafe(currentTimeMs, 1000))

	// Presence, not truthiness: `exp: 0` is a token that expired at the epoch, and
	// a truthiness guard silently turned it into a token that never expires.
	// Boundaries follow RFC 7519 §4.1.4/§4.1.5: `now >= exp` is expired, `now == nbf`
	// is already active.
	if (claims.nbf !== undefined && now < claims.nbf) {
		return yield* unauthorized("JWT is not active yet")
	}

	// An `iat` ahead of now is either a skewed minter or a forged claim buying
	// itself extra life under the max-age rule below. Only the first is worth
	// tolerating, and only by seconds.
	if (claims.iat > Num.sum(now, CLOCK_SKEW_LEEWAY_SECONDS)) {
		return yield* unauthorized("JWT was issued in the future")
	}

	if (claims.exp !== undefined && now >= claims.exp) {
		return yield* unauthorized("JWT has expired")
	}

	// The absolute deadline of the login this token descends from. It survives
	// renewal unchanged, so refreshing cannot extend a session past it.
	if (claims.session_exp !== undefined && now >= claims.session_exp) {
		return yield* unauthorized("Self-hosted session has expired")
	}

	// The backstop, and the rollout mechanism: a token minted before `exp` existed
	// carries only `iat`, and this is what bounds it. It never fires on a current
	// token (`exp` is at most SELF_HOSTED_SESSION_TTL_SECONDS out and the session
	// deadline is capped at the same horizon), so it costs nothing to keep
	// afterwards as a floor under any future minting bug.
	if (Num.subtract(now, claims.iat) >= SELF_HOSTED_SESSION_MAX_LIFETIME_SECONDS) {
		return yield* unauthorized("JWT has expired")
	}

	return claims
})

type SelfHostedTokenClaims = {
	readonly sub: UserId
	readonly org_id: OrgId
	readonly roles: readonly RoleName[]
	readonly authMode: "self_hosted"
	readonly iat: number
	readonly exp: number
	readonly session_exp: number
}

const signHs256Jwt = (payload: SelfHostedTokenClaims, key: Buffer): string => {
	const header = { alg: "HS256", typ: "JWT" }
	const encodedHeader = encodeBase64Url(header)
	const encodedPayload = encodeBase64Url(payload)
	const data = `${encodedHeader}.${encodedPayload}`
	const signature = createHmac("sha256", key).update(data).digest("base64url")
	return `${data}.${signature}`
}

/**
 * The single place a self-hosted session token is minted: login and renewal both
 * go through it, so they cannot drift apart on lifetime.
 *
 * `sessionExpiresAt` is the absolute deadline of the login, chosen once at login
 * and carried forward by every renewal. Clamping `exp` to it is what stops the
 * last renewal before the deadline from handing out a token that outlives it.
 */
const mintSelfHostedSessionToken = (
	tenant: Pick<TenantContext, "orgId" | "userId" | "roles">,
	nowSeconds: number,
	sessionExpiresAt: number,
	key: Buffer,
): { readonly token: string; readonly expiresAt: number } => {
	const expiresAt = Num.ReducerMin.combine(
		Num.sum(nowSeconds, SELF_HOSTED_SESSION_TTL_SECONDS),
		sessionExpiresAt,
	)
	const token = signHs256Jwt(
		{
			sub: tenant.userId,
			org_id: tenant.orgId,
			roles: [...tenant.roles],
			authMode: "self_hosted",
			iat: nowSeconds,
			exp: expiresAt,
			session_exp: sessionExpiresAt,
		},
		key,
	)
	return { token, expiresAt }
}

const constantTimeEquals = (left: string, right: string): boolean => {
	const leftBuffer = Buffer.from(left)
	const rightBuffer = Buffer.from(right)
	const size = Num.ReducerMax.combineAll([leftBuffer.length, rightBuffer.length, 1])
	const normalizedLeft = Buffer.alloc(size)
	const normalizedRight = Buffer.alloc(size)

	leftBuffer.copy(normalizedLeft)
	rightBuffer.copy(normalizedRight)

	return leftBuffer.length === rightBuffer.length && timingSafeEqual(normalizedLeft, normalizedRight)
}

/**
 * An unrecognised `MAPLE_AUTH_MODE` that bypassed boot-time config validation.
 * Misconfigured deployment, not a request that could be answered differently.
 */
export class InvalidAuthModeError extends Schema.TaggedError<InvalidAuthModeError>()(
	"@maple/auth/InvalidAuthModeError",
	{ value: Schema.String, message: Schema.String },
) {}

const getAuthMode = (mode: string): AuthMode => {
	const parsed = parseAuthMode(mode)
	if (Result.isSuccess(parsed)) return parsed.success
	throw new InvalidAuthModeError({ value: Str.trim(mode), message: parsed.failure })
}

const requireAuthMode = (mode: string): Effect.Effect<AuthMode> =>
	Result.match(parseAuthMode(mode), {
		onSuccess: (authMode) => Effect.succeed(authMode),
		onFailure: (message) =>
			// oxlint-disable-next-line maple/no-effect-die -- an invalid auth mode is a misconfigured deployment
			Effect.die(new InvalidAuthModeError({ value: Str.trim(mode), message })),
	})

const makeSelfHostedTenant = (defaultOrgId: string): TenantContext => ({
	orgId: decodeOrgIdSync(defaultOrgId),
	userId: decodeUserIdSync("root"),
	roles: [decodeRoleNameSync("root")],
	permissions: Policy.allPermissions,
	authMode: "self_hosted",
})

type ClerkSessionAuth = {
	readonly isAuthenticated: boolean
	readonly tokenType: string | null | undefined
	readonly userId: string | null | undefined
	readonly orgId: string | null | undefined
	readonly orgRole: string | null | undefined
	/** Session tokens only: the session id and Clerk's `act` claim, set when someone signed in as this user. */
	readonly sessionId?: string | null | undefined
	readonly actor?: { readonly sub?: unknown } | null | undefined
}

/**
 * The impersonation behind a Clerk session token, if any. Only session tokens carry
 * `act`; an `act` without a usable `sub` or session id still counts, so it is never dropped.
 */
export const clerkSessionImpersonation = (auth: ClerkSessionAuth): SessionImpersonation | undefined => {
	if (auth.tokenType !== "session_token" || auth.actor === null || auth.actor === undefined)
		return undefined
	return {
		actorId: typeof auth.actor.sub === "string" && auth.actor.sub !== "" ? auth.actor.sub : "unknown",
		sessionId: typeof auth.sessionId === "string" && auth.sessionId !== "" ? auth.sessionId : "unknown",
	}
}

type ClerkRequestState = {
	readonly isAuthenticated: boolean
	readonly message: string | null
	readonly toAuth: (options?: { readonly treatPendingAsSignedOut?: boolean }) => ClerkSessionAuth | null
}

type ClerkTokenType = "session_token" | "api_key" | "m2m_token" | "oauth_token"
// Clerk takes `"any"` only on its own, never inside the array.
type ClerkAcceptsToken = ClerkTokenType | ReadonlyArray<ClerkTokenType> | "any"

type ClerkAuthenticateRequest = (
	request: Request,
	options: {
		readonly acceptsToken: ClerkAcceptsToken
		readonly jwtKey?: string
	},
) => Promise<ClerkRequestState>

export interface AuthEnv {
	readonly MAPLE_AUTH_MODE: string
	readonly MAPLE_DEFAULT_ORG_ID: string
	readonly MAPLE_ORG_ID_OVERRIDE: Option.Option<string>
	readonly MAPLE_ENVIRONMENT?: string | undefined
	/**
	 * Lets a pinned org admit a non-member with their session role, for a local stack pinned to a
	 * seeded org. Honoured only when `MAPLE_ENVIRONMENT` is `development`; absent means refuse.
	 */
	readonly MAPLE_ORG_ID_OVERRIDE_ADMITS_NONMEMBERS?: boolean | undefined
	readonly MAPLE_ROOT_PASSWORD: Option.Option<Redacted.Redacted>
	/** High-entropy key self-hosted sessions are signed from; absent, they derive from the root password. */
	readonly MAPLE_SESSION_SIGNING_SECRET?: Option.Option<Redacted.Redacted> | undefined
	readonly CLERK_SECRET_KEY: Option.Option<Redacted.Redacted>
	readonly CLERK_PUBLISHABLE_KEY: Option.Option<string>
	readonly CLERK_JWT_KEY: Option.Option<Redacted.Redacted>
}

export { DEFAULT_AUTH_MODE, parseAuthMode } from "./auth-mode"
export { MIN_ROOT_PASSWORD_LENGTH, rootPasswordProblem } from "./root-password"

const getOptionalString = <A>(option: Option.Option<A>): A | undefined => Option.getOrUndefined(option)

const getOptionalSecret = (option: Option.Option<Redacted.Redacted>): string | undefined =>
	Option.match(option, { onNone: () => undefined, onSome: Redacted.value })

/**
 * A secret the auth mode requires but the deployment did not supply. Config is
 * read once at layer build, so this is a misconfigured deployment rather than a
 * request that could be answered differently.
 */
class MissingAuthSecretError extends Schema.TaggedError<MissingAuthSecretError>()(
	"@maple/auth/MissingAuthSecretError",
	{ secret: Schema.String, message: Schema.String },
) {}

const requireSecret = (option: Option.Option<Redacted.Redacted>, label: string): Effect.Effect<string> =>
	Option.match(option, {
		// Config is read once at layer build, so a missing secret is a misconfigured
		// deployment, not a request that could be answered differently.
		onNone: () =>
			// oxlint-disable-next-line maple/no-effect-die -- a missing secret is a misconfigured deployment
			Effect.die(new MissingAuthSecretError({ secret: label, message: `${label} is required` })),
		onSome: (value) => Effect.succeed(Redacted.value(value)),
	})

export type ClerkEnv = Pick<AuthEnv, "CLERK_SECRET_KEY" | "CLERK_PUBLISHABLE_KEY" | "CLERK_JWT_KEY">

const clerkClients = new WeakMap<ClerkEnv, ClerkClient>()

/** The session verifier, built once per env; `undefined` without a secret key. */
const clerkVerifierFor = (env: ClerkEnv): ClerkClient | undefined => {
	if (Option.isNone(env.CLERK_SECRET_KEY)) return undefined
	const cached = clerkClients.get(env)
	if (cached !== undefined) return cached
	const publishableKey = getOptionalString(env.CLERK_PUBLISHABLE_KEY)
	const jwtKey = getOptionalSecret(env.CLERK_JWT_KEY)
	const client = createClerkClient({
		secretKey: Redacted.value(env.CLERK_SECRET_KEY.value),
		...Option.match(Option.fromUndefinedOr(publishableKey), {
			onNone: () => undefined,
			onSome: (publishableKey) => ({ publishableKey }),
		}),
		...Option.match(Option.fromUndefinedOr(jwtKey), {
			onNone: () => undefined,
			onSome: (jwtKey) => ({ jwtKey }),
		}),
	})
	clerkClients.set(env, client)
	return client
}

/** {@link clerkApiFor}, only in Clerk auth mode. */
export const clerkModeApi = (
	env: Pick<AuthEnv, "CLERK_SECRET_KEY" | "MAPLE_AUTH_MODE">,
): ClerkApi | undefined => (getAuthMode(env.MAPLE_AUTH_MODE) === "clerk" ? clerkApiFor(env) : undefined)

const makeClerkAuthenticateRequest = (env: ClerkEnv): ClerkAuthenticateRequest | undefined => {
	const clerkClient = clerkVerifierFor(env)
	if (clerkClient === undefined) return undefined

	return (request, options) =>
		clerkClient.authenticateRequest(request, {
			...Option.match(Option.fromUndefinedOr(options.jwtKey), {
				onNone: () => undefined,
				onSome: (jwtKey) => ({ jwtKey }),
			}),
			acceptsToken:
				typeof options.acceptsToken === "string" ? options.acceptsToken : [...options.acceptsToken],
		})
}

export const makeLoginSelfHosted = (
	env: Pick<
		AuthEnv,
		"MAPLE_AUTH_MODE" | "MAPLE_DEFAULT_ORG_ID" | "MAPLE_ROOT_PASSWORD" | "MAPLE_SESSION_SIGNING_SECRET"
	>,
) =>
	Effect.fn("AuthService.loginSelfHosted")(function* (
		password: string,
	): Effect.fn.Return<
		SelfHostedLoginResponse,
		SelfHostedAuthDisabledError | SelfHostedInvalidPasswordError
	> {
		if ((yield* requireAuthMode(env.MAPLE_AUTH_MODE)) !== "self_hosted") {
			return yield* new SelfHostedAuthDisabledError({
				message: "Self-hosted password login is disabled",
			})
		}

		const rootPassword = yield* requireSecret(env.MAPLE_ROOT_PASSWORD, "MAPLE_ROOT_PASSWORD")

		if (!constantTimeEquals(password, rootPassword)) {
			return yield* new SelfHostedInvalidPasswordError({
				message: "Invalid root password",
			})
		}

		const tenant = makeSelfHostedTenant(env.MAPLE_DEFAULT_ORG_ID)
		const currentTimeMs = yield* Clock.currentTimeMillis
		const now = Math.floor(Num.divideUnsafe(currentTimeMs, 1000))
		// Entering the root password is what starts the absolute clock. Renewal
		// never restarts it: only another login does.
		const sessionExpiresAt = Num.sum(now, SELF_HOSTED_SESSION_MAX_LIFETIME_SECONDS)
		const sessionKey = yield* selfHostedSessionKey(env)
		const { token, expiresAt } = mintSelfHostedSessionToken(tenant, now, sessionExpiresAt, sessionKey)

		return new SelfHostedLoginResponse({
			token,
			orgId: tenant.orgId,
			userId: tenant.userId,
			expiresAt: Num.multiply(expiresAt, 1000),
			sessionExpiresAt: Num.multiply(sessionExpiresAt, 1000),
		})
	})

/**
 * Renewal: trade a still-valid self-hosted token for a fresh one, so a bounded
 * token lifetime does not mean the operator is logged out mid-session.
 *
 * The presented token is re-verified from scratch rather than trusted from the
 * middleware that already let the request through: this function is the only
 * thing standing between a token and a new one, so it does its own checking. An
 * expired token cannot be renewed; that is the point of the expiry.
 */
export const makeRefreshSelfHostedSession = (
	env: Pick<AuthEnv, "MAPLE_AUTH_MODE" | "MAPLE_ROOT_PASSWORD" | "MAPLE_SESSION_SIGNING_SECRET">,
) =>
	Effect.fn("AuthService.refreshSelfHostedSession")(function* (
		token: string,
	): Effect.fn.Return<SelfHostedLoginResponse, SelfHostedAuthDisabledError | UnauthorizedError> {
		if ((yield* requireAuthMode(env.MAPLE_AUTH_MODE)) !== "self_hosted") {
			return yield* new SelfHostedAuthDisabledError({
				message: "Self-hosted session renewal is disabled",
			})
		}

		const sessionKey = yield* selfHostedSessionKey(env)
		const claims = yield* verifySelfHostedSessionToken(token, sessionKey)
		const currentTimeMs = yield* Clock.currentTimeMillis
		const now = Math.floor(Num.divideUnsafe(currentTimeMs, 1000))

		// A token minted before `session_exp` existed still gets a bounded renewal
		// window rather than an unlimited one: its own `iat` plus the same maximum
		// lifetime, which is exactly the deadline the max-age rule already enforces
		// against it. That is the rollout path: legacy sessions renew until they
		// hit the cap, then the operator logs in again.
		const sessionExpiresAt =
			claims.session_exp ?? Num.sum(claims.iat, SELF_HOSTED_SESSION_MAX_LIFETIME_SECONDS)
		const renewed = mintSelfHostedSessionToken(
			{
				orgId: claims.org_id,
				userId: claims.sub,
				roles: claims.roles,
			},
			now,
			sessionExpiresAt,
			sessionKey,
		)

		return new SelfHostedLoginResponse({
			token: renewed.token,
			orgId: claims.org_id,
			userId: claims.sub,
			expiresAt: Num.multiply(renewed.expiresAt, 1000),
			sessionExpiresAt: Num.multiply(sessionExpiresAt, 1000),
		})
	})

/**
 * The header a client uses to name an organization explicitly instead of
 * relying on the session token's active-organization claim.
 *
 * It exists for one shape of caller: the iOS app publishing a Home Screen
 * widget snapshot per organization. A Clerk token carries exactly one active
 * organization, and `setActive` is global session state the foreground is
 * using, so the only way to read another org's data without disturbing the
 * user is to name it per request and prove membership server-side.
 *
 * Namespaced under `x-maple-`: the value is never trusted on its own, only
 * after membership in the named org is proven.
 */
export const ORG_SELECTION_HEADER = "x-maple-org-id"

export interface VerifiedOrgMembership {
	readonly orgId: OrgId
	readonly role: RoleName
	/** What an `org:custom` membership grants (from its public metadata); empty for a built-in role. */
	readonly customPermissions: ReadonlyArray<Policy.Permission>
	/** The namespaces an `org:custom` membership is limited to; absent or empty when its role names none. */
	readonly customNamespaces?: ReadonlyArray<string> | undefined
}

/** The permissions a verified membership grants. */
export const membershipGrants = (membership: VerifiedOrgMembership): Policy.Grants =>
	Policy.grantsOf([membership.role], membership.customPermissions)

/** What a tenant acts with: its permissions, and its namespaces when they limit what it reads. */
type TenantAuthority = Pick<TenantContext, "permissions" | "namespaces">

/** Namespaces ride along only with a namespace-limited role's grants; any other tenant carries none. */
const authorityOf = (
	permissions: Policy.Grants,
	namespaces: ReadonlyArray<string> | undefined,
): TenantAuthority =>
	Policy.isScoped(permissions) ? { permissions, namespaces: namespaces ?? [] } : { permissions }

/** The permissions a verified membership grants, with the namespaces that limit them. */
const membershipAuthority = (membership: VerifiedOrgMembership): TenantAuthority =>
	authorityOf(membershipGrants(membership), membership.customNamespaces)

/**
 * What a session's own roles grant in `orgId`. An `org:custom` role's permissions and namespaces
 * live on the membership, so they come from the verifier (cached, evicted by the Clerk webhook);
 * with no verifier, or no membership found, it holds nothing.
 */
const sessionAuthority = Effect.fnUntraced(function* (
	roles: ReadonlyArray<RoleName>,
	userId: UserId,
	orgId: OrgId,
	verify: VerifyOrgMembership | undefined,
): Effect.fn.Return<TenantAuthority, AuthorizationUnavailableError> {
	if (!Arr.some(roles, (role) => role === Policy.CUSTOM_ROLE_CLERK_KEY)) {
		return { permissions: Policy.grantsOf(roles) }
	}
	if (!verify) return { permissions: Policy.grantsOf(roles, []) }
	const membership = yield* verify(userId, orgId)
	return Option.match(membership, {
		onNone: (): TenantAuthority => ({ permissions: Policy.grantsOf(roles, []) }),
		onSome: (found) =>
			authorityOf(Policy.grantsOf(roles, found.customPermissions), found.customNamespaces),
	})
})

/**
 * Answers "is this user a member of this organization, and with what role".
 * `Option.none()` is a definite no; a failure is "could not find out", which
 * must never be treated as a no.
 *
 * Injected rather than implemented here, the same way `authenticateClerkRequest`
 * is, so this package keeps its "no app Env, fake it in a test" property.
 */
export type VerifyOrgMembership = (
	userId: UserId,
	orgId: OrgId,
) => Effect.Effect<Option.Option<VerifiedOrgMembership>, AuthorizationUnavailableError>

/**
 * A {@link VerifyOrgMembership} that asks Clerk directly, for workers with no membership cache of
 * their own (electric-sync). Each lookup reads the one (user, organization) membership, so a user in
 * many organizations is found in any of them. Answers are kept per pair for a minute in this isolate:
 * that minute is how long a role change takes to reach them, the same as a session token's lifetime.
 * A failed lookup is not kept, and concurrent misses for one pair share one lookup.
 */
export const makeClerkMembershipDirectory = Effect.fnUntraced(function* (
	env: Pick<AuthEnv, "CLERK_SECRET_KEY" | "MAPLE_AUTH_MODE">,
) {
	const clerk = clerkModeApi(env)
	if (clerk === undefined) return undefined
	const memberships = yield* Cache.makeWith(
		Effect.fn("AuthService.clerkMembershipDirectory.load")(function* (key: {
			readonly userId: UserId
			readonly orgId: OrgId
		}) {
			const page = yield* clerk
				.run(
					Clerk.listOrganizationMemberships({
						organization_id: key.orgId,
						user_id: [key.userId],
						limit: 1,
					}),
				)
				.pipe(
					Effect.mapError(
						(error) =>
							new AuthorizationUnavailableError({
								message: `Could not verify organization membership: ${error.message}`,
							}),
					),
				)
			return Option.flatMap(Arr.head(page.data), (row) =>
				Option.map(decodeRoleNameOption(row.role), (role): VerifiedOrgMembership => ({
					orgId: key.orgId,
					role,
					customPermissions:
						role === Policy.CUSTOM_ROLE_CLERK_KEY
							? Policy.customPermissionsFromMembershipMetadata(row.public_metadata)
							: [],
					customNamespaces:
						role === Policy.CUSTOM_ROLE_CLERK_KEY
							? Policy.namespacesFromMembershipMetadata(row.public_metadata)
							: [],
				})),
			)
		}),
		{ capacity: 1000, timeToLive: (exit) => (Exit.isSuccess(exit) ? "1 minute" : Duration.zero) },
	)
	const verify: VerifyOrgMembership = (userId, orgId) => Cache.get(memberships, { userId, orgId })
	return verify
})

const ORGANIZATION_ACCESS_DENIED_MESSAGE = "You are not a member of the requested organization."

const organizationAccessDenied = (requestedOrgId?: OrgId) => {
	// The id is included only when it decoded as an `OrgId`; an unparseable
	// header value is never cast into the brand just to appear in an error.
	if (requestedOrgId === undefined) {
		return new OrganizationAccessDeniedError({ message: ORGANIZATION_ACCESS_DENIED_MESSAGE })
	}
	return new OrganizationAccessDeniedError({
		message: ORGANIZATION_ACCESS_DENIED_MESSAGE,
		requestedOrgId,
	})
}

/**
 * Resolves {@link ORG_SELECTION_HEADER} into a verified membership, or
 * `Option.none()` when the request names no organization.
 *
 * Two invariants, and both are load-bearing:
 *
 * 1. **The header only ever selects among organizations the caller can already
 *    be proven a member of.** Wherever that proof is unavailable (self-hosted
 *    mode, `MAPLE_ORG_ID_OVERRIDE`, API keys, no verifier wired) the request is
 *    rejected, never silently served under the credential's own organization.
 *    Silently ignoring it is the failure mode where a widget renders one
 *    organization's incidents under another's name and nobody notices.
 * 2. **Naming the organization you already have is free**: see
 *    {@link applyRequestedOrg}, which short-circuits before reaching here. That
 *    is what lets a client send the header unconditionally instead of branching.
 */
const selectRequestedOrg = Effect.fnUntraced(function* (
	userId: UserId,
	headers: HeaderRecord,
	verify: VerifyOrgMembership | undefined,
): Effect.fn.Return<
	Option.Option<VerifiedOrgMembership>,
	UnauthorizedError | OrganizationAccessDeniedError | AuthorizationUnavailableError
> {
	const requested = getHeader(headers, ORG_SELECTION_HEADER)
	if (!requested) return Option.none()

	const requestedOrgId = yield* decodeOrgId(requested, "Invalid organization selection")
	if (!verify) return yield* organizationAccessDenied(requestedOrgId)

	// Stamped only when the header actually decides the organization, so
	// `maple.auth.org_source` answers "how much traffic selects an organization
	// explicitly" rather than "how many clients send the header unconditionally".
	yield* Effect.annotateCurrentSpan({
		"maple.auth.org_source": "header",
		"tenant.requestedOrgId": requestedOrgId,
	})

	const membership = yield* verify(userId, requestedOrgId)
	if (Option.isNone(membership)) {
		return yield* organizationAccessDenied(requestedOrgId)
	}
	return membership
})

/** {@link selectRequestedOrg}, applied to a tenant that already has an organization. */
const applyRequestedOrg = Effect.fnUntraced(function* (
	tenant: TenantContext,
	headers: HeaderRecord,
	verify: VerifyOrgMembership | undefined,
): Effect.fn.Return<
	TenantContext,
	UnauthorizedError | OrganizationAccessDeniedError | AuthorizationUnavailableError
> {
	const requested = getHeader(headers, ORG_SELECTION_HEADER)
	if (!requested) return tenant
	// The free no-op. Decoded first so an unparseable value is still rejected.
	const requestedOrgId = yield* decodeOrgId(requested, "Invalid organization selection")
	if (requestedOrgId === tenant.orgId) return tenant

	// `None` means "no header", which the guard above has already ruled out, so
	// this either adopts an organization or fails. There is deliberately no
	// branch here that returns the original tenant: that shape is what a silent
	// ignore looks like, and it is the failure this whole path exists to avoid.
	const membership = yield* selectRequestedOrg(tenant.userId, headers, verify)
	if (Option.isNone(membership)) return yield* organizationAccessDenied(requestedOrgId)

	// The role travels with the organization. Carrying the token's `orgRole`
	// across would grant an admin of org A admin of org B.
	// So do the namespaces: the ones the session held in its own organization must not follow it.
	const { namespaces: _sessionNamespaces, ...rest } = tenant
	return {
		...rest,
		orgId: membership.value.orgId,
		roles: [membership.value.role],
		...membershipAuthority(membership.value),
	}
})

/** The verified Clerk token behind a request, with its user present. */
const authenticateClerkUser = Effect.fnUntraced(function* (
	headers: HeaderRecord,
	env: Pick<AuthEnv, "CLERK_JWT_KEY">,
	authenticateClerkRequest: ClerkAuthenticateRequest,
	acceptsToken: ClerkAcceptsToken,
	acceptPendingSession: boolean = false,
) {
	const jwtKey = getOptionalSecret(env.CLERK_JWT_KEY)
	const requestState = yield* Effect.tryPromise({
		try: () =>
			authenticateClerkRequest(toRequest(headers), {
				acceptsToken,
				...Option.match(Option.fromUndefinedOr(jwtKey), {
					onNone: () => undefined,
					onSome: (jwtKey) => ({ jwtKey }),
				}),
			}),
		catch: (error) =>
			unauthorized(
				`Clerk authentication failed: ${error instanceof Error ? error.message : String(error)}`,
			),
	})

	if (!requestState.isAuthenticated) {
		return yield* unauthorized(requestState.message ?? "Invalid Clerk session token")
	}

	// Clerk reports a `pending` session (one with an unfinished task, such as choosing an
	// organization) as signed out unless asked otherwise.
	const auth = requestState.toAuth({ treatPendingAsSignedOut: !acceptPendingSession })
	if (!auth) {
		return yield* unauthorized("Invalid Clerk session token")
	}

	if (!auth.isAuthenticated) {
		return yield* unauthorized("Invalid Clerk token")
	}

	if (!auth.userId) {
		return yield* unauthorized("Missing user in Clerk session token")
	}

	// Pending by Clerk's own rule: authenticated only because pending sessions were let through.
	const pending = acceptPendingSession && requestState.toAuth()?.isAuthenticated !== true
	return { ...auth, userId: auth.userId, pending }
})

/**
 * The signed-in Clerk user behind a session, with or without an active organization. For the
 * few requests that act before an organization exists, such as creating one; everything
 * organization-scoped goes through {@link makeResolveTenant}.
 */
export const makeResolveClerkUser = (
	env: AuthEnv,
	authenticateClerkRequest = makeClerkAuthenticateRequest(env),
) =>
	Effect.fn("AuthService.resolveClerkUser")(function* (
		headers: HeaderRecord,
	): Effect.fn.Return<UserId, UnauthorizedError> {
		if ((yield* requireAuthMode(env.MAPLE_AUTH_MODE)) !== "clerk" || !authenticateClerkRequest) {
			return yield* unauthorized("A Clerk session is required")
		}
		// A user with no organization yet holds a pending session until they create one, so
		// this is the one place a pending session is accepted.
		const auth = yield* authenticateClerkUser(
			headers,
			env,
			authenticateClerkRequest,
			"session_token",
			true,
		)
		return yield* decodeUserId(auth.userId, "Invalid user in Clerk session token")
	})

export interface ResolveTenantOptions {
	/** Defaults to a Clerk client built from `env`. */
	readonly authenticateClerkRequest?: ClerkAuthenticateRequest | undefined
	/** Defaults to `"session_token"`. */
	readonly acceptsToken?: ClerkAcceptsToken | undefined
	/**
	 * Omit to disable {@link ORG_SELECTION_HEADER} entirely: the header is then
	 * rejected rather than ignored. Callers that have no membership directory to
	 * check against (electric-sync) and callers where the header has no meaning
	 * (`makeResolveMcpTenant`, whose credentials include org-bound API keys)
	 * deliberately pass nothing.
	 */
	readonly verifyOrgMembership?: VerifyOrgMembership | undefined
	/**
	 * Where an `org:custom` session's permissions are looked up, without enabling the header.
	 * Defaults to `verifyOrgMembership`; with neither, `org:custom` holds nothing.
	 */
	readonly customRoleDirectory?: VerifyOrgMembership | undefined
}

export const makeResolveTenant = (
	env: AuthEnv,
	{
		authenticateClerkRequest = makeClerkAuthenticateRequest(env),
		acceptsToken = "session_token",
		verifyOrgMembership,
		customRoleDirectory = verifyOrgMembership,
	}: ResolveTenantOptions = {},
) =>
	Effect.fn("AuthService.resolveTenant")(function* (
		headers: HeaderRecord,
	): Effect.fn.Return<
		TenantContext,
		UnauthorizedError | OrganizationAccessDeniedError | AuthorizationUnavailableError
	> {
		const authMode = yield* requireAuthMode(env.MAPLE_AUTH_MODE)

		if (authMode === "clerk") {
			if (!authenticateClerkRequest) {
				return yield* unauthorized("CLERK_SECRET_KEY is required when MAPLE_AUTH_MODE=clerk")
			}

			const auth = yield* authenticateClerkUser(
				headers,
				env,
				authenticateClerkRequest,
				acceptsToken,
				true,
			)
			// A pending session (a user who has not chosen an organization yet) is only
			// classified so clients can show an org picker, never served.
			if (auth.pending) {
				return yield* auth.orgId ? unauthorized("Invalid Clerk token") : noActiveOrganization()
			}

			const impersonation = clerkSessionImpersonation(auth)
			const stamp = (tenant: TenantContext): TenantContext =>
				impersonation === undefined ? tenant : { ...tenant, impersonation }

			const orgIdOverride = getOptionalString(env.MAPLE_ORG_ID_OVERRIDE)
			const userId = yield* decodeUserId(auth.userId, "Invalid user in Clerk session token")

			// An API key is organization-bound; for keys the header is a rejection.
			const selectable = auth.tokenType === "session_token" ? verifyOrgMembership : undefined

			const sessionRoles: ReadonlyArray<RoleName> =
				typeof auth.orgRole === "string"
					? yield* Effect.map(
							decodeRoleName(auth.orgRole, "Invalid role in Clerk session token"),
							(role) => [role],
						)
					: []

			if (orgIdOverride !== undefined) {
				const pinnedOrgId = yield* decodeOrgId(orgIdOverride, "Invalid MAPLE_ORG_ID_OVERRIDE value")
				// The pin wins over a selection header (every web session names its own
				// org). The role is the verified membership's; a non-member is only let
				// in with their session's role on an explicitly opted-in development pin.
				const pinnedSessionTenant = Effect.map(
					sessionAuthority(sessionRoles, userId, pinnedOrgId, customRoleDirectory),
					(authority): TenantContext =>
						stamp({
							orgId: pinnedOrgId,
							userId,
							roles: sessionRoles,
							...authority,
							authMode: "clerk",
						}),
				)
				if (auth.orgId === pinnedOrgId) return yield* pinnedSessionTenant
				const membership = verifyOrgMembership
					? yield* verifyOrgMembership(userId, pinnedOrgId)
					: Option.none<VerifiedOrgMembership>()
				if (Option.isSome(membership)) {
					return stamp({
						orgId: pinnedOrgId,
						userId,
						roles: [membership.value.role],
						...membershipAuthority(membership.value),
						authMode: "clerk",
					})
				}
				if (
					env.MAPLE_ENVIRONMENT === "development" &&
					env.MAPLE_ORG_ID_OVERRIDE_ADMITS_NONMEMBERS === true
				) {
					return yield* pinnedSessionTenant
				}
				// Otherwise membership the resolver cannot prove (no verifier) is a refusal.
				return yield* organizationAccessDenied(pinnedOrgId)
			}

			if (!auth.orgId) {
				// No active organization in the session. A request that names one it
				// can prove membership of is still serviceable: this is the widget
				// publishing path, whose whole point is not to disturb whatever the
				// foreground has active.
				const selected = yield* selectRequestedOrg(userId, headers, selectable)
				if (Option.isNone(selected)) {
					return yield* noActiveOrganization()
				}
				return stamp({
					orgId: selected.value.orgId,
					userId,
					roles: [selected.value.role],
					...membershipAuthority(selected.value),
					authMode: "clerk",
				})
			}

			const sessionOrgId = yield* decodeOrgId(auth.orgId, "Invalid organization in Clerk session token")
			const clerkTenant: TenantContext = {
				orgId: sessionOrgId,
				userId,
				roles: sessionRoles,
				...(yield* sessionAuthority(sessionRoles, userId, sessionOrgId, customRoleDirectory)),
				authMode: "clerk",
			}

			const selectedTenant = yield* applyRequestedOrg(clerkTenant, headers, selectable)
			return stamp(selectedTenant)
		}

		const token = getBearerToken(headers)
		if (!token) {
			return yield* unauthorized("Self-hosted mode requires a valid bearer token")
		}

		const sessionKey = yield* selfHostedSessionKey(env)
		// `claims` is already the validated tenant: branded ids, a normalized role
		// list and a literal `authMode`. Nothing below re-checks it.
		const claims = yield* verifySelfHostedSessionToken(token, sessionKey)

		// The signing key is the root password, so a self-hosted session holds everything.
		const tenant: TenantContext = {
			orgId: claims.org_id,
			userId: claims.sub,
			roles: claims.roles,
			permissions: Policy.allPermissions,
			authMode: claims.authMode,
		}

		const orgIdOverride = getOptionalString(env.MAPLE_ORG_ID_OVERRIDE)
		const resolved = orgIdOverride
			? {
					...tenant,
					orgId: yield* decodeOrgId(orgIdOverride, "Invalid MAPLE_ORG_ID_OVERRIDE value"),
				}
			: tenant

		// Self-hosted mode has no membership directory to check a selection
		// against, so an honoured header here would be unconditional cross-tenant
		// access. Passing no verifier makes it a rejection.
		return yield* applyRequestedOrg(resolved, headers, undefined)
	})

export const makeResolveMcpTenant = (
	env: AuthEnv,
	/** `customRoleDirectory` is where an `org:custom` session's permissions are looked up; the header stays refused. */
	options: Pick<ResolveTenantOptions, "authenticateClerkRequest" | "customRoleDirectory"> = {},
) =>
	// Accept both api_key (programmatic agents) and session_token: this is the
	// "Clerk / self-hosted session auth" fallback in resolveMcpTenantContext, used
	// by a logged-in browser applying an approved chat proposal via
	// POST /internal/chat/apply. Both resolve to the caller's own org (and a session
	// token keeps the human userId for attribution). The api-key path runs
	// before this fallback, so this only widens the
	// already-last-resort branch; self-hosted HS256 mode already ignored
	// acceptsToken, so this just brings Clerk mode to parity.
	makeResolveTenant(env, { ...options, acceptsToken: ["api_key", "session_token"] })

type ClerkUser = Clerk.User

const extractPrimaryEmail = (u: ClerkUser): string | null => {
	const primary = Arr.findFirst(u.email_addresses, (e) => e.id === u.primary_email_address_id)
	return Option.getOrElse(
		Option.map(primary, (e) => e.email_address),
		() => u.email_addresses[0]?.email_address ?? null,
	)
}

/** The primary address only once Clerk has verified it; never a fallback to another address. */
export const extractVerifiedPrimaryEmail = (u: {
	readonly primary_email_address_id: string | null
	readonly email_addresses: ReadonlyArray<{
		readonly id?: string | undefined
		readonly email_address: string
		readonly verification: { readonly status: string } | null
	}>
}): string | null => {
	return Option.match(
		Arr.findFirst(u.email_addresses, (e) => e.id === u.primary_email_address_id),
		{
			onNone: () => null,
			onSome: (primary) => (primary.verification?.status === "verified" ? primary.email_address : null),
		},
	)
}

/** One Clerk user lookup per call; null outside Clerk mode or on a failed lookup. */
const makeUserEmailLookup =
	(spanName: string, extract: (user: ClerkUser) => string | null) =>
	(env: Pick<AuthEnv, "MAPLE_AUTH_MODE" | "CLERK_SECRET_KEY">) => {
		const api = clerkModeApi(env)
		if (api === undefined) {
			return Effect.fn(spanName)(function* (_userId: string) {
				return null as string | null
			})
		}

		return Effect.fn(spanName)(function* (userId: string) {
			yield* Effect.annotateCurrentSpan("tenant.userId", userId)
			const user = yield* api.run(Clerk.getUser({ user_id: userId })).pipe(Effect.option)

			return Option.match(user, {
				onNone: () => null as string | null,
				onSome: extract,
			})
		})
	}

export const makeGetUserEmail = makeUserEmailLookup("AuthService.getUserEmail", extractPrimaryEmail)

export const makeGetVerifiedPrimaryEmail = makeUserEmailLookup(
	"AuthService.getVerifiedPrimaryEmail",
	extractVerifiedPrimaryEmail,
)

/**
 * The verified primary address of a member. Null without one and for someone who left the
 * organization. A failed lookup is an error, for a caller that tries again.
 */
export const makeFindVerifiedMemberEmail = (env: Pick<AuthEnv, "MAPLE_AUTH_MODE" | "CLERK_SECRET_KEY">) => {
	const api = clerkModeApi(env)
	return Effect.fn("AuthService.findVerifiedMemberEmail")(
		function* (userId: UserId, orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ "tenant.userId": userId, orgId })
			if (api === undefined) return null
			const memberships = yield* api.run(
				Clerk.listOrganizationMemberships({ organization_id: orgId, user_id: [userId], limit: 1 }),
			)
			if (memberships.data.length === 0) return null
			const user = yield* api.run(Clerk.getUser({ user_id: userId }))
			return extractVerifiedPrimaryEmail(user)
		},
		Effect.catchIf(
			(error) => error.status === 404,
			() => Effect.succeed(null),
		),
	)
}

export {
	type ClerkApi,
	type ClerkApiServices,
	CLERK_REQUEST_TIMEOUT,
	clerkApiFor,
	ClerkRequestError,
	makeClerkApi,
} from "./clerk-api"
