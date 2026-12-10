import { assert, describe, it } from "@effect/vitest"
import { createHmac, hkdfSync } from "node:crypto"
import {
	Cause,
	Effect,
	Exit,
	Option,
	Redacted,
	Result,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { TestClock } from "effect/testing"
import { AuthorizationUnavailableError } from "@maple/domain/http/tenant"
import { OrgId, RoleName, UserId } from "@maple/primitives"
import * as Policy from "@maple/domain/policy"
import {
	clerkModeApi,
	extractVerifiedPrimaryEmail,
	InvalidAuthModeError,
	makeLoginSelfHosted,
	makeRefreshSelfHostedSession,
	makeResolveClerkUser,
	makeResolveMcpTenant,
	makeResolveTenant,
	ORG_SELECTION_HEADER,
	parseAuthMode,
	rootPasswordProblem,
	SELF_HOSTED_SESSION_MAX_LIFETIME_SECONDS,
	SELF_HOSTED_SESSION_TTL_SECONDS,
	type VerifiedOrgMembership,
} from "./index"

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)
const asRoleName = Schema.decodeUnknownSync(RoleName)

const baseEnv = {
	MAPLE_AUTH_MODE: "self_hosted",
	MAPLE_ROOT_PASSWORD: Option.some(Redacted.make("test-root-password-0123")),
	MAPLE_SESSION_SIGNING_SECRET: Option.some(Redacted.make("test-session-signing-secret")),
	MAPLE_DEFAULT_ORG_ID: "default",
	MAPLE_ORG_ID_OVERRIDE: Option.none(),
	CLERK_SECRET_KEY: Option.none(),
	CLERK_PUBLISHABLE_KEY: Option.none(),
	CLERK_JWT_KEY: Option.none(),
} as const

const getFailure = <A, E>(exit: Exit.Exit<A, E>): E | undefined =>
	Option.getOrUndefined(Exit.findErrorOption(exit))

// A signing oracle for the self-hosted HS256 scheme: these tokens carry a VALID
// signature made with the real session key, so they get past signature
// verification. Everything they exercise is claim validation.
const rootPassword = "test-root-password-0123"
const sessionKey = Buffer.from(
	hkdfSync("sha256", "test-session-signing-secret", rootPassword, "maple/self-hosted-session-mac/v1", 32),
)
const base64UrlJson = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")

// Takes the payload as raw JSON text so a test can express shapes `JSON.stringify`
// cannot round-trip: notably an overflowing number literal, which `JSON.parse`
// turns into `Infinity` while `JSON.stringify(Infinity)` would emit `null`.
const signClaimsJson = (claimsJson: string, header: unknown = { alg: "HS256", typ: "JWT" }): string => {
	const data = `${base64UrlJson(header)}.${Buffer.from(claimsJson).toString("base64url")}`
	return `${data}.${createHmac("sha256", sessionKey).update(data).digest("base64url")}`
}

const signClaims = (claims: unknown, header?: unknown): string =>
	signClaimsJson(JSON.stringify(claims), header)

// TestClock starts at epoch 0; park it at a round wall-clock so `exp`/`nbf`
// boundaries are exact rather than racing the real clock.
const clockSeconds = 1_700_000_000

// `iat` is required, so the baseline carries one. It is parked at "now" so that
// claim-shape tests below exercise the shape they name and not the max-age rule.
const validClaims = {
	sub: "root",
	org_id: "default",
	roles: ["root"],
	authMode: "self_hosted",
	iat: clockSeconds,
}
// The baseline minus one claim, so a negative test isolates the claim it names.
const withoutClaim = (key: keyof typeof validClaims) =>
	Rec.fromEntries(Arr.filter(Rec.toEntries(validClaims), ([name]) => name !== key))
const atFixedTime = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		yield* TestClock.adjust(`${clockSeconds} seconds`)
		return yield* effect
	})

const resolveSignedToken = (token: string) =>
	atFixedTime(Effect.exit(makeResolveTenant(baseEnv)({ authorization: `Bearer ${token}` })))

const resolveSignedClaims = (claims: unknown, header?: unknown) =>
	resolveSignedToken(signClaims(claims, header))

const resolveSignedClaimsJson = (claimsJson: string) => resolveSignedToken(signClaimsJson(claimsJson))

const assertRejected = <A>(exit: Exit.Exit<A, unknown>, message: string) => {
	const failure = getFailure(exit) as { _tag?: string; message?: string } | undefined
	assert.isTrue(Exit.isFailure(exit))
	assert.strictEqual(failure?._tag, "@maple/http/errors/UnauthorizedError")
	assert.strictEqual(failure?.message, message)
}

describe("makeResolveTenant", () => {
	it.effect("resolves a Clerk tenant from verified session claims", () =>
		Effect.gen(function* () {
			const resolveTenant = makeResolveTenant(
				{
					...baseEnv,
					MAPLE_AUTH_MODE: "clerk",
					CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_123")),
					CLERK_JWT_KEY: Option.some(Redacted.make("jwt_test_123")),
				},
				{
					authenticateClerkRequest: async () => ({
						isAuthenticated: true,
						message: null,
						toAuth: () => ({
							isAuthenticated: true,
							tokenType: "session_token",
							userId: "user_123",
							orgId: "org_123",
							orgRole: "org:admin",
						}),
					}),
				},
			)

			const tenant = yield* resolveTenant({
				authorization: "Bearer test-token",
			})

			assert.deepStrictEqual(tenant, {
				orgId: asOrgId("org_123"),
				userId: asUserId("user_123"),
				roles: [asRoleName("org:admin")],
				permissions: Policy.grantsOf([asRoleName("org:admin")]),
				authMode: "clerk",
			})
		}),
	)

	it.effect("signs a request in by its bearer, never by a session cookie", () =>
		Effect.gen(function* () {
			// Stands in for the provider, which accepts either credential it is shown.
			const resolveTenant = makeResolveTenant(
				{
					...baseEnv,
					MAPLE_AUTH_MODE: "clerk",
					CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_123")),
					CLERK_JWT_KEY: Option.some(Redacted.make("jwt_test_123")),
				},
				{
					authenticateClerkRequest: async (request) => {
						const shown = request.headers.has("authorization") || request.headers.has("cookie")
						return {
							isAuthenticated: shown,
							message: shown ? null : "No credential",
							toAuth: () => ({
								isAuthenticated: true,
								tokenType: "session_token",
								userId: "user_123",
								orgId: "org_123",
								orgRole: "org:admin",
							}),
						}
					},
				},
			)

			assertRejected(
				yield* Effect.exit(resolveTenant({ cookie: "__session=test-token" })),
				"No credential",
			)
			const tenant = yield* resolveTenant({
				Authorization: "Bearer test-token",
				cookie: "__session=other-token",
			})
			assert.strictEqual(tenant.userId, asUserId("user_123"))
		}),
	)

	it.effect("rejects invalid or expired Clerk tokens", () =>
		Effect.gen(function* () {
			const resolveTenant = makeResolveTenant(
				{
					...baseEnv,
					MAPLE_AUTH_MODE: "clerk",
					CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_123")),
					CLERK_JWT_KEY: Option.some(Redacted.make("jwt_test_123")),
				},
				{
					authenticateClerkRequest: async () => {
						throw new Error("token verification failed")
					},
				},
			)

			const exit = yield* Effect.exit(
				resolveTenant({
					authorization: "Bearer bad-token",
				}),
			)
			const failure = getFailure(exit) as { _tag?: string; message?: string } | undefined

			assert.isTrue(Exit.isFailure(exit))
			assert.strictEqual(failure?._tag, "@maple/http/errors/UnauthorizedError")
			assert.strictEqual(failure?.message, "Clerk authentication failed: token verification failed")
		}),
	)

	it.effect("rejects Clerk users without an active organization", () =>
		Effect.gen(function* () {
			const resolveTenant = makeResolveTenant(
				{
					...baseEnv,
					MAPLE_AUTH_MODE: "clerk",
					CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_123")),
					CLERK_JWT_KEY: Option.some(Redacted.make("jwt_test_123")),
				},
				{
					authenticateClerkRequest: async () => ({
						isAuthenticated: true,
						message: null,
						toAuth: () => ({
							isAuthenticated: true,
							tokenType: "session_token",
							userId: "user_123",
							orgId: null,
							orgRole: null,
						}),
					}),
				},
			)

			const exit = yield* Effect.exit(
				resolveTenant({
					authorization: "Bearer test-token",
				}),
			)
			const failure = getFailure(exit)

			assert.isTrue(Exit.isFailure(exit))
			assert.deepInclude(failure, {
				_tag: "@maple/http/errors/UnauthorizedError",
				message: "Active organization is required",
				reason: "no_active_organization",
			})
		}),
	)

	it.effect("rejects self-hosted requests without a bearer token", () =>
		Effect.gen(function* () {
			const resolveTenant = makeResolveTenant(baseEnv)

			const exit = yield* Effect.exit(resolveTenant({}))
			const failure = getFailure(exit) as { _tag?: string; message?: string } | undefined

			assert.isTrue(Exit.isFailure(exit))
			assert.strictEqual(failure?._tag, "@maple/http/errors/UnauthorizedError")
			assert.strictEqual(failure?.message, "Self-hosted mode requires a valid bearer token")
		}),
	)

	it.effect("rejects self-hosted requests with invalid token signature", () =>
		Effect.gen(function* () {
			const token = signClaims(validClaims)
			const data = Str.slice(0, Option.getOrThrow(Str.lastIndexOf(".")(token)))(token)
			const forged = `${data}.${createHmac("sha256", "not-the-root-password").update(data).digest("base64url")}`

			assert.isTrue(Exit.isSuccess(yield* resolveSignedToken(token)))
			const exit = yield* resolveSignedToken(forged)
			const failure = getFailure(exit) as { _tag?: string } | undefined

			assert.isTrue(Exit.isFailure(exit))
			assert.strictEqual(failure?._tag, "@maple/http/errors/UnauthorizedError")
		}),
	)

	it.effect("rejects a token signed with the raw root password", () =>
		Effect.gen(function* () {
			const token = signClaims(validClaims)
			const data = Str.slice(0, Option.getOrThrow(Str.lastIndexOf(".")(token)))(token)
			const legacy = `${data}.${createHmac("sha256", rootPassword).update(data).digest("base64url")}`

			const exit = yield* resolveSignedToken(legacy)
			assert.strictEqual(getFailure(exit)?._tag, "@maple/http/errors/UnauthorizedError")
		}),
	)

	it.effect("rejects a token once the session signing secret changes", () =>
		Effect.gen(function* () {
			const login = yield* makeLoginSelfHosted(baseEnv)(rootPassword)
			const rotated = {
				...baseEnv,
				MAPLE_SESSION_SIGNING_SECRET: Option.some(Redacted.make("another-signing-secret")),
			}
			const exit = yield* Effect.exit(
				makeResolveTenant(rotated)({ authorization: `Bearer ${login.token}` }),
			)
			assert.strictEqual(getFailure(exit)?._tag, "@maple/http/errors/UnauthorizedError")
		}),
	)

	it.effect("signs from the root password when no signing secret is set", () =>
		Effect.gen(function* () {
			const env = { ...baseEnv, MAPLE_SESSION_SIGNING_SECRET: Option.none() }
			const login = yield* makeLoginSelfHosted(env)(rootPassword)
			const tenant = yield* makeResolveTenant(env)({ authorization: `Bearer ${login.token}` })
			assert.strictEqual(tenant.userId, asUserId("root"))

			const exit = yield* Effect.exit(
				makeResolveTenant(baseEnv)({ authorization: `Bearer ${login.token}` }),
			)
			assert.strictEqual(getFailure(exit)?._tag, "@maple/http/errors/UnauthorizedError")
		}),
	)

	it.effect("accepts valid self-hosted bearer tokens", () =>
		Effect.gen(function* () {
			const loginSelfHosted = makeLoginSelfHosted(baseEnv)
			const resolveTenant = makeResolveTenant(baseEnv)
			const login = yield* loginSelfHosted("test-root-password-0123")

			const tenant = yield* resolveTenant({
				authorization: `Bearer ${login.token}`,
			})

			assert.deepStrictEqual(tenant, {
				orgId: asOrgId("default"),
				userId: asUserId("root"),
				roles: [asRoleName("root")],
				permissions: Policy.grantsOf([asRoleName("root")]),
				authMode: "self_hosted",
			})
		}),
	)
})

describe("impersonated Clerk sessions", () => {
	const clerkEnv = {
		...baseEnv,
		MAPLE_AUTH_MODE: "clerk",
		CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_123")),
		CLERK_JWT_KEY: Option.some(Redacted.make("jwt_test_123")),
	} as const
	const resolveWith = (auth: Record<string, unknown>) =>
		makeResolveTenant(clerkEnv, {
			authenticateClerkRequest: async () => ({
				isAuthenticated: true,
				message: null,
				toAuth: () => ({
					isAuthenticated: true,
					tokenType: "session_token",
					userId: "user_123",
					orgId: "org_123",
					orgRole: "org:admin",
					...auth,
				}),
			}),
		})({ authorization: "Bearer test-token" })

	it.effect("carries the impersonator and session from the act claim", () =>
		Effect.gen(function* () {
			const tenant = yield* resolveWith({ sessionId: "sess_1", actor: { sub: "user_support" } })
			assert.deepStrictEqual(tenant.impersonation, { actorId: "user_support", sessionId: "sess_1" })
			// Writes stay allowed: the session keeps the member's own role.
			assert.deepStrictEqual(tenant.roles, [asRoleName("org:admin")])
		}),
	)

	it.effect("still flags an act claim with no usable subject", () =>
		Effect.gen(function* () {
			const tenant = yield* resolveWith({ sessionId: "sess_2", actor: {} })
			assert.deepStrictEqual(tenant.impersonation, { actorId: "unknown", sessionId: "sess_2" })
		}),
	)

	it.effect("leaves an ordinary session unflagged", () =>
		Effect.gen(function* () {
			const tenant = yield* resolveWith({ sessionId: "sess_3", actor: null })
			assert.strictEqual(tenant.impersonation, undefined)
		}),
	)
})

describe("pending Clerk sessions (no organization chosen yet)", () => {
	const clerkEnv = {
		...baseEnv,
		MAPLE_AUTH_MODE: "clerk",
		CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_123")),
		CLERK_JWT_KEY: Option.some(Redacted.make("jwt_test_123")),
	} as const

	// Mirrors @clerk/backend: a pending session reads as signed out unless the caller opts in.
	const pendingSession = async () => ({
		isAuthenticated: true,
		message: null,
		toAuth: ({ treatPendingAsSignedOut = true }: { treatPendingAsSignedOut?: boolean } = {}) =>
			treatPendingAsSignedOut
				? {
						isAuthenticated: false,
						tokenType: "session_token",
						userId: null,
						orgId: null,
						orgRole: null,
					}
				: {
						isAuthenticated: true,
						tokenType: "session_token",
						userId: "user_new",
						orgId: null,
						orgRole: null,
					},
	})

	it.effect("resolves the user, so they can create their first organization", () =>
		Effect.gen(function* () {
			const userId = yield* makeResolveClerkUser(
				clerkEnv,
				pendingSession,
			)({
				authorization: "Bearer test-token",
			})
			assert.strictEqual(userId, asUserId("user_new"))
		}),
	)

	it.effect("is refused on organization-scoped routes as having no active organization", () =>
		Effect.gen(function* () {
			// Membership would be granted, yet a pending session never adopts a selection.
			const resolveTenant = makeResolveTenant(clerkEnv, {
				authenticateClerkRequest: pendingSession,
				acceptsToken: "session_token",
				verifyOrgMembership: (_userId, orgId) =>
					Effect.succeedSome({ orgId, role: asRoleName("org:admin"), customPermissions: [] }),
			})
			const exit = yield* Effect.exit(
				resolveTenant({ authorization: "Bearer test-token", [ORG_SELECTION_HEADER]: "org_123" }),
			)
			assert.deepInclude(getFailure(exit), {
				_tag: "@maple/http/errors/UnauthorizedError",
				reason: "no_active_organization",
			})
		}),
	)
})

describe("makeResolveMcpTenant", () => {
	it.effect("resolves tenant from an org API key", () =>
		Effect.gen(function* () {
			const resolveMcpTenant = makeResolveMcpTenant(
				{
					...baseEnv,
					MAPLE_AUTH_MODE: "clerk",
					CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_123")),
					CLERK_JWT_KEY: Option.some(Redacted.make("jwt_test_123")),
				},
				{
					authenticateClerkRequest: async () => ({
						isAuthenticated: true,
						message: null,
						toAuth: () => ({
							isAuthenticated: true,
							tokenType: "api_key",
							userId: "user_abc",
							orgId: "org_abc",
							orgRole: "org:member",
						}),
					}),
				},
			)

			const tenant = yield* resolveMcpTenant({
				authorization: "Bearer maple_key_xxx",
			})

			assert.deepStrictEqual(tenant, {
				orgId: asOrgId("org_abc"),
				userId: asUserId("user_abc"),
				roles: [asRoleName("org:member")],
				permissions: Policy.grantsOf([asRoleName("org:member")]),
				authMode: "clerk",
			})
		}),
	)

	// The pin is a development-only setting; elsewhere an unprovable membership is refused.
	it.effect("resolves tenant from a user API key with an opted-in development MAPLE_ORG_ID_OVERRIDE", () =>
		Effect.gen(function* () {
			const resolveMcpTenant = makeResolveMcpTenant(
				{
					...baseEnv,
					MAPLE_AUTH_MODE: "clerk",
					CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_123")),
					CLERK_JWT_KEY: Option.some(Redacted.make("jwt_test_123")),
					MAPLE_ORG_ID_OVERRIDE: Option.some("org_override"),
					MAPLE_ORG_ID_OVERRIDE_ADMITS_NONMEMBERS: true,
					MAPLE_ENVIRONMENT: "development",
				},
				{
					authenticateClerkRequest: async () => ({
						isAuthenticated: true,
						message: null,
						toAuth: () => ({
							isAuthenticated: true,
							tokenType: "api_key",
							userId: "user_abc",
							orgId: null,
							orgRole: null,
						}),
					}),
				},
			)

			const tenant = yield* resolveMcpTenant({
				authorization: "Bearer maple_key_xxx",
			})

			assert.deepStrictEqual(tenant, {
				orgId: asOrgId("org_override"),
				userId: asUserId("user_abc"),
				roles: [],
				permissions: Policy.grantsOf([]),
				authMode: "clerk",
			})
		}),
	)

	it.effect("refuses a user API key on a development MAPLE_ORG_ID_OVERRIDE without the opt-in", () =>
		Effect.gen(function* () {
			const resolveMcpTenant = makeResolveMcpTenant(
				{
					...baseEnv,
					MAPLE_AUTH_MODE: "clerk",
					CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_123")),
					CLERK_JWT_KEY: Option.some(Redacted.make("jwt_test_123")),
					MAPLE_ORG_ID_OVERRIDE: Option.some("org_override"),
					MAPLE_ENVIRONMENT: "development",
				},
				{
					authenticateClerkRequest: async () => ({
						isAuthenticated: true,
						message: null,
						toAuth: () => ({
							isAuthenticated: true,
							tokenType: "api_key",
							userId: "user_abc",
							orgId: null,
							orgRole: null,
						}),
					}),
				},
			)

			const exit = yield* Effect.exit(resolveMcpTenant({ authorization: "Bearer maple_key_xxx" }))
			assert.strictEqual(getFailure(exit)?._tag, "@maple/http/errors/OrganizationAccessDeniedError")
		}),
	)

	it.effect("rejects a user API key without org context", () =>
		Effect.gen(function* () {
			const resolveMcpTenant = makeResolveMcpTenant(
				{
					...baseEnv,
					MAPLE_AUTH_MODE: "clerk",
					CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_123")),
					CLERK_JWT_KEY: Option.some(Redacted.make("jwt_test_123")),
				},
				{
					authenticateClerkRequest: async () => ({
						isAuthenticated: true,
						message: null,
						toAuth: () => ({
							isAuthenticated: true,
							tokenType: "api_key",
							userId: "user_abc",
							orgId: null,
							orgRole: null,
						}),
					}),
				},
			)

			const exit = yield* Effect.exit(
				resolveMcpTenant({
					authorization: "Bearer maple_key_xxx",
				}),
			)
			const failure = getFailure(exit) as { _tag?: string; message?: string } | undefined

			assert.isTrue(Exit.isFailure(exit))
			assert.strictEqual(failure?._tag, "@maple/http/errors/UnauthorizedError")
			assert.strictEqual(failure?.message, "Active organization is required")
		}),
	)

	it.effect("falls through to self-hosted mode when MAPLE_AUTH_MODE is self_hosted", () =>
		Effect.gen(function* () {
			const loginSelfHosted = makeLoginSelfHosted(baseEnv)
			const resolveMcpTenant = makeResolveMcpTenant(baseEnv)
			const login = yield* loginSelfHosted("test-root-password-0123")

			const tenant = yield* resolveMcpTenant({
				authorization: `Bearer ${login.token}`,
			})

			assert.deepStrictEqual(tenant, {
				orgId: asOrgId("default"),
				userId: asUserId("root"),
				roles: [asRoleName("root")],
				permissions: Policy.grantsOf([asRoleName("root")]),
				authMode: "self_hosted",
			})
		}),
	)

	// Regression: a logged-in browser applying an approved chat proposal via
	// POST /internal/chat/apply sends a Clerk session_token. The MCP tenant fallback
	// must accept it (not only api_key), or every Clerk-mode apply fails.
	it.effect("accepts a Clerk session_token and resolves the caller's org", () =>
		Effect.gen(function* () {
			let seenAcceptsToken: unknown
			const resolveMcpTenant = makeResolveMcpTenant(
				{
					...baseEnv,
					MAPLE_AUTH_MODE: "clerk",
					CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_123")),
					CLERK_JWT_KEY: Option.some(Redacted.make("jwt_test_123")),
				},
				{
					authenticateClerkRequest: async (_request, options) => {
						seenAcceptsToken = (options as { acceptsToken?: unknown } | undefined)?.acceptsToken
						return {
							isAuthenticated: true,
							message: null,
							toAuth: () => ({
								isAuthenticated: true,
								tokenType: "session_token",
								userId: "user_123",
								orgId: "org_123",
								orgRole: "org:admin",
							}),
						}
					},
				},
			)

			const tenant = yield* resolveMcpTenant({ authorization: "Bearer session-token" })

			assert.deepStrictEqual(seenAcceptsToken, ["api_key", "session_token"])
			assert.deepStrictEqual(tenant, {
				orgId: asOrgId("org_123"),
				userId: asUserId("user_123"),
				roles: [asRoleName("org:admin")],
				permissions: Policy.grantsOf([asRoleName("org:admin")]),
				authMode: "clerk",
			})
		}),
	)
})

describe("extractVerifiedPrimaryEmail", () => {
	const address = (id: string, emailAddress: string, status: "verified" | "unverified") => ({
		id,
		email_address: emailAddress,
		verification: { status },
	})

	it("returns the primary address only once it is verified, never another address", () => {
		const verified = address("e_1", "ada@acme.test", "verified")
		const unverified = address("e_2", "someone@else.test", "unverified")
		const pick = (primaryEmailAddressId: string | null, emailAddresses: ReadonlyArray<typeof verified>) =>
			extractVerifiedPrimaryEmail({
				primary_email_address_id: primaryEmailAddressId,
				email_addresses: emailAddresses,
			})

		assert.strictEqual(pick("e_1", [unverified, verified]), "ada@acme.test")
		assert.strictEqual(pick("e_2", [verified, unverified]), null)
		assert.strictEqual(pick(null, [verified]), null)
	})
})

describe("makeLoginSelfHosted", () => {
	it.effect("rejects invalid root passwords", () =>
		Effect.gen(function* () {
			const loginSelfHosted = makeLoginSelfHosted(baseEnv)
			const exit = yield* Effect.exit(loginSelfHosted("wrong-password"))
			const failure = getFailure(exit) as { _tag?: string; message?: string } | undefined

			assert.isTrue(Exit.isFailure(exit))
			assert.strictEqual(failure?._tag, "@maple/http/errors/SelfHostedInvalidPasswordError")
			assert.strictEqual(failure?.message, "Invalid root password")
		}),
	)
})

// A correctly signed token is NOT a valid session. Anyone holding the root
// password can mint arbitrary claims, and a self-hosted deployment may still be
// carrying tokens minted by an older build, so every claim shape below has to be
// judged on its own merits by `SelfHostedSessionClaims`.
describe("self-hosted session claims (correctly signed, malformed)", () => {
	it.effect("rejects a token whose authMode is not the self_hosted literal", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims({ ...validClaims, authMode: "clerk" }),
				"Invalid self-hosted session token",
			)
		}),
	)

	it.effect("rejects a token with no authMode claim", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims(withoutClaim("authMode")),
				"Invalid self-hosted session token",
			)
		}),
	)

	it.effect("rejects a token with no sub claim", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims(withoutClaim("sub")),
				"Invalid self-hosted session token",
			)
		}),
	)

	it.effect("rejects a token with no org_id claim", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims(withoutClaim("org_id")),
				"Invalid self-hosted session token",
			)
		}),
	)

	it.effect("rejects an untrimmed sub (UserId is a trimmed brand)", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims({ ...validClaims, sub: "root " }),
				"Invalid self-hosted session token",
			)
		}),
	)

	it.effect("rejects an empty org_id", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims({ ...validClaims, org_id: "" }),
				"Invalid self-hosted session token",
			)
		}),
	)

	it.effect("rejects a non-string role entry", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims({ ...validClaims, roles: [1, 2] }),
				"Invalid self-hosted session token",
			)
		}),
	)

	it.effect("rejects a blank role entry inside a roles array", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims({ ...validClaims, roles: ["root", "  "] }),
				"Invalid self-hosted session token",
			)
		}),
	)

	// `iat` is required, not optional: `signHs256Jwt` has always emitted one, so
	// requiring it invalidates nothing already issued; and it is the claim the
	// max-age rule needs in order to bound a token that predates `exp`.
	it.effect("rejects a token with no iat claim", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims({
					sub: "root",
					org_id: "default",
					roles: ["root"],
					authMode: "self_hosted",
				}),
				"Invalid self-hosted session token",
			)
		}),
	)

	it.effect("rejects a non-numeric iat", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims({ ...validClaims, iat: `${clockSeconds}` }),
				"Invalid self-hosted session token",
			)
		}),
	)

	it.effect("rejects a non-numeric session_exp", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims({ ...validClaims, session_exp: "4102444800" }),
				"Invalid self-hosted session token",
			)
		}),
	)

	it.effect("rejects a non-numeric exp", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims({ ...validClaims, exp: "4102444800" }),
				"Invalid self-hosted session token",
			)
		}),
	)

	it.effect("rejects a non-finite exp (an overflowing literal parses to Infinity)", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaimsJson(
					`{"sub":"root","org_id":"default","roles":["root"],"authMode":"self_hosted","iat":${clockSeconds},"exp":1e999}`,
				),
				"Invalid self-hosted session token",
			)
		}),
	)

	it.effect("normalizes a comma-separated roles claim", () =>
		Effect.gen(function* () {
			const exit = yield* resolveSignedClaims({ ...validClaims, roles: " root , viewer " })

			assert.isTrue(Exit.isSuccess(exit))
			assert.deepStrictEqual(Exit.isSuccess(exit) ? exit.value.roles : undefined, [
				asRoleName("root"),
				asRoleName("viewer"),
			])
		}),
	)

	it.effect("defaults an absent roles claim to root", () =>
		Effect.gen(function* () {
			const exit = yield* resolveSignedClaims({
				sub: "root",
				org_id: "default",
				authMode: "self_hosted",
				iat: clockSeconds,
			})

			assert.isTrue(Exit.isSuccess(exit))
			assert.deepStrictEqual(Exit.isSuccess(exit) ? exit.value.roles : undefined, [asRoleName("root")])
		}),
	)

	it.effect("defaults an empty roles claim to root", () =>
		Effect.gen(function* () {
			const exit = yield* resolveSignedClaims({ ...validClaims, roles: [] })

			assert.isTrue(Exit.isSuccess(exit))
			assert.deepStrictEqual(Exit.isSuccess(exit) ? exit.value.roles : undefined, [asRoleName("root")])
		}),
	)

	it.effect("ignores unknown claims rather than trusting them", () =>
		Effect.gen(function* () {
			const exit = yield* resolveSignedClaims({ ...validClaims, admin: true, org_id_override: "other" })

			assert.isTrue(Exit.isSuccess(exit))
			assert.deepStrictEqual(Exit.isSuccess(exit) ? exit.value : undefined, {
				orgId: asOrgId("default"),
				userId: asUserId("root"),
				roles: [asRoleName("root")],
				permissions: Policy.grantsOf([asRoleName("root")]),
				authMode: "self_hosted",
			})
		}),
	)
})

describe("self-hosted session temporal boundaries", () => {
	it.effect("rejects an expired token", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims({ ...validClaims, exp: clockSeconds - 1 }),
				"JWT has expired",
			)
		}),
	)

	// RFC 7519 §4.1.4: the current time must be BEFORE `exp`, so `now === exp` is expired.
	it.effect("rejects a token exactly at its exp boundary", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims({ ...validClaims, exp: clockSeconds }),
				"JWT has expired",
			)
		}),
	)

	it.effect("accepts a token one second before its exp boundary", () =>
		Effect.gen(function* () {
			const exit = yield* resolveSignedClaims({ ...validClaims, exp: clockSeconds + 1 })

			assert.isTrue(Exit.isSuccess(exit))
		}),
	)

	// Regression: `exp: 0` is a token that expired at the epoch. A truthiness guard
	// (`if (payload.exp && ...)`) skipped the check entirely and accepted it forever.
	it.effect("rejects exp = 0 instead of reading it as no expiry", () =>
		Effect.gen(function* () {
			assertRejected(yield* resolveSignedClaims({ ...validClaims, exp: 0 }), "JWT has expired")
		}),
	)

	it.effect("rejects a not-yet-valid token", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims({ ...validClaims, nbf: clockSeconds + 60 }),
				"JWT is not active yet",
			)
		}),
	)

	// RFC 7519 §4.1.5: the current time must be AT or after `nbf`, so `now === nbf` is active.
	it.effect("accepts a token exactly at its nbf boundary", () =>
		Effect.gen(function* () {
			const exit = yield* resolveSignedClaims({ ...validClaims, nbf: clockSeconds })

			assert.isTrue(Exit.isSuccess(exit))
		}),
	)

	it.effect("rejects a token one second before its nbf boundary", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims({ ...validClaims, nbf: clockSeconds + 1 }),
				"JWT is not active yet",
			)
		}),
	)

	it.effect("accepts nbf = 0 (already active) and a token with no exp", () =>
		Effect.gen(function* () {
			const exit = yield* resolveSignedClaims({ ...validClaims, nbf: 0 })

			assert.isTrue(Exit.isSuccess(exit))
		}),
	)

	// `iat` in the future is either a skewed minter or a forgery buying itself
	// extra room under the max-age rule. Only the first is tolerated, by seconds.
	it.effect("rejects a token issued in the future beyond the clock-skew leeway", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims({ ...validClaims, iat: clockSeconds + 61 }),
				"JWT was issued in the future",
			)
		}),
	)

	it.effect("accepts a token issued slightly ahead, within the clock-skew leeway", () =>
		Effect.gen(function* () {
			const exit = yield* resolveSignedClaims({ ...validClaims, iat: clockSeconds + 60 })

			assert.isTrue(Exit.isSuccess(exit))
		}),
	)

	// The rollout rule: a token minted before `exp` existed carries only `iat`, and
	// this is what eventually retires it. Until then it keeps working, which is why
	// `exp` cannot be required on the verify side yet.
	it.effect("accepts a legacy token with no exp while it is inside the max lifetime", () =>
		Effect.gen(function* () {
			const exit = yield* resolveSignedClaims({
				...validClaims,
				iat: clockSeconds - SELF_HOSTED_SESSION_MAX_LIFETIME_SECONDS + 1,
			})

			assert.isTrue(Exit.isSuccess(exit))
		}),
	)

	it.effect("rejects a legacy token with no exp once it passes the max lifetime", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims({
					...validClaims,
					iat: clockSeconds - SELF_HOSTED_SESSION_MAX_LIFETIME_SECONDS,
				}),
				"JWT has expired",
			)
		}),
	)

	// A live `exp` does not rescue a session past its absolute deadline: that is
	// the whole point of tracking the two separately.
	it.effect("rejects a token whose session_exp has passed even though exp has not", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims({
					...validClaims,
					exp: clockSeconds + 3600,
					session_exp: clockSeconds,
				}),
				"Self-hosted session has expired",
			)
		}),
	)

	it.effect("accepts a token one second before its session_exp", () =>
		Effect.gen(function* () {
			const exit = yield* resolveSignedClaims({
				...validClaims,
				exp: clockSeconds + 3600,
				session_exp: clockSeconds + 1,
			})

			assert.isTrue(Exit.isSuccess(exit))
		}),
	)
})

describe("self-hosted session lifetime", () => {
	const decodeTokenClaims = (token: string): Record<string, unknown> => {
		const payload = Str.split(".")(token)[1] ?? ""
		return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
	}

	// TestClock adjustments accumulate within a test, so these advance by a DELTA
	// and never re-park. `atFixedTime` parks the clock and must stay single-use.
	const advanceBy = (seconds: number) => TestClock.adjust(`${seconds} seconds`)

	const resolveToken = (token: string) =>
		Effect.exit(makeResolveTenant(baseEnv)({ authorization: `Bearer ${token}` }))

	it.effect("mints a token bounded by both the token TTL and the absolute session deadline", () =>
		Effect.gen(function* () {
			yield* advanceBy(clockSeconds)
			const login = yield* makeLoginSelfHosted(baseEnv)("test-root-password-0123")
			const claims = decodeTokenClaims(login.token)

			assert.strictEqual(claims.iat, clockSeconds)
			assert.strictEqual(claims.exp, clockSeconds + SELF_HOSTED_SESSION_TTL_SECONDS)
			assert.strictEqual(claims.session_exp, clockSeconds + SELF_HOSTED_SESSION_MAX_LIFETIME_SECONDS)
			// The response mirrors the claims in epoch millis so a non-browser client
			// knows when to renew without decoding the JWT itself.
			assert.strictEqual(login.expiresAt, (clockSeconds + SELF_HOSTED_SESSION_TTL_SECONDS) * 1000)
			assert.strictEqual(
				login.sessionExpiresAt,
				(clockSeconds + SELF_HOSTED_SESSION_MAX_LIFETIME_SECONDS) * 1000,
			)
		}),
	)

	it.effect("stops accepting a minted token once its TTL elapses", () =>
		Effect.gen(function* () {
			yield* advanceBy(clockSeconds)
			const login = yield* makeLoginSelfHosted(baseEnv)("test-root-password-0123")

			yield* advanceBy(SELF_HOSTED_SESSION_TTL_SECONDS - 1)
			assert.isTrue(Exit.isSuccess(yield* resolveToken(login.token)))

			yield* advanceBy(1)
			assertRejected(yield* resolveToken(login.token), "JWT has expired")
		}),
	)

	it.effect("renews into a token that outlives the one it replaced", () =>
		Effect.gen(function* () {
			yield* advanceBy(clockSeconds)
			const login = yield* makeLoginSelfHosted(baseEnv)("test-root-password-0123")

			yield* advanceBy(SELF_HOSTED_SESSION_TTL_SECONDS - 60)
			const renewed = yield* makeRefreshSelfHostedSession(baseEnv)(login.token)

			assert.strictEqual(renewed.orgId, asOrgId("default"))
			assert.strictEqual(renewed.userId, asUserId("root"))

			// Past the original token's expiry, the old one is dead and the new one lives.
			yield* advanceBy(120)
			assertRejected(yield* resolveToken(login.token), "JWT has expired")
			assert.isTrue(Exit.isSuccess(yield* resolveToken(renewed.token)))
		}),
	)

	// Renewal must not be a way to hold a session open forever: the absolute
	// deadline is set once, at login, and every renewal copies it unchanged.
	it.effect("carries the absolute session deadline forward rather than extending it", () =>
		Effect.gen(function* () {
			yield* advanceBy(clockSeconds)
			const login = yield* makeLoginSelfHosted(baseEnv)("test-root-password-0123")

			yield* advanceBy(SELF_HOSTED_SESSION_TTL_SECONDS - 60)
			const renewed = yield* makeRefreshSelfHostedSession(baseEnv)(login.token)

			assert.strictEqual(renewed.sessionExpiresAt, login.sessionExpiresAt)
			assert.strictEqual(
				decodeTokenClaims(renewed.token).session_exp,
				clockSeconds + SELF_HOSTED_SESSION_MAX_LIFETIME_SECONDS,
			)
		}),
	)

	// The last renewal before the deadline must not hand out a token that outlives
	// the session it belongs to.
	it.effect("clamps a renewed token's exp to the session deadline", () =>
		Effect.gen(function* () {
			const sessionExp = clockSeconds + 120
			const token = signClaims({
				...validClaims,
				exp: clockSeconds + 60,
				session_exp: sessionExp,
			})

			const renewed = yield* atFixedTime(makeRefreshSelfHostedSession(baseEnv)(token))

			assert.strictEqual(decodeTokenClaims(renewed.token).exp, sessionExp)
			assert.strictEqual(renewed.expiresAt, sessionExp * 1000)
		}),
	)

	it.effect("refuses to renew a token that has already expired", () =>
		Effect.gen(function* () {
			const token = signClaims({ ...validClaims, exp: clockSeconds - 1 })
			const exit = yield* atFixedTime(Effect.exit(makeRefreshSelfHostedSession(baseEnv)(token)))

			assertRejected(exit, "JWT has expired")
		}),
	)

	it.effect("refuses to renew once the absolute session deadline has passed", () =>
		Effect.gen(function* () {
			const token = signClaims({
				...validClaims,
				exp: clockSeconds + 3600,
				session_exp: clockSeconds,
			})
			const exit = yield* atFixedTime(Effect.exit(makeRefreshSelfHostedSession(baseEnv)(token)))

			assertRejected(exit, "Self-hosted session has expired")
		}),
	)

	// Rollout: a token minted before `session_exp` existed renews into a bounded
	// one, and its deadline is the same one the max-age rule already enforces
	// against it; renewal is not an escape from that clock.
	it.effect("gives a legacy token a bounded deadline derived from its own iat", () =>
		Effect.gen(function* () {
			const legacyIat = clockSeconds - 3600
			const token = signClaims({ ...validClaims, iat: legacyIat })

			const renewed = yield* atFixedTime(makeRefreshSelfHostedSession(baseEnv)(token))

			assert.strictEqual(
				renewed.sessionExpiresAt,
				(legacyIat + SELF_HOSTED_SESSION_MAX_LIFETIME_SECONDS) * 1000,
			)
			assert.strictEqual(
				decodeTokenClaims(renewed.token).session_exp,
				legacyIat + SELF_HOSTED_SESSION_MAX_LIFETIME_SECONDS,
			)
		}),
	)

	it.effect("refuses renewal in Clerk mode, which renews its own sessions", () =>
		Effect.gen(function* () {
			const exit = yield* atFixedTime(
				Effect.exit(
					makeRefreshSelfHostedSession({
						...baseEnv,
						MAPLE_AUTH_MODE: "clerk",
					})(signClaims(validClaims)),
				),
			)
			const failure = getFailure(exit) as { _tag?: string; message?: string } | undefined

			assert.isTrue(Exit.isFailure(exit))
			assert.strictEqual(failure?._tag, "@maple/http/errors/SelfHostedAuthDisabledError")
			assert.strictEqual(failure?.message, "Self-hosted session renewal is disabled")
		}),
	)

	it.effect("refuses to renew a token that is not correctly signed", () =>
		Effect.gen(function* () {
			const exit = yield* atFixedTime(
				Effect.exit(makeRefreshSelfHostedSession(baseEnv)("invalid.token.signature")),
			)

			assertRejected(exit, "Invalid JWT header")
		}),
	)
})

describe("self-hosted JWT algorithm pinning", () => {
	it.effect("rejects alg: none", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims(validClaims, { alg: "none", typ: "JWT" }),
				"Unsupported JWT algorithm",
			)
		}),
	)

	it.effect("rejects an asymmetric alg", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims(validClaims, { alg: "RS256", typ: "JWT" }),
				"Unsupported JWT algorithm",
			)
		}),
	)

	it.effect("rejects a header with no alg", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims(validClaims, { typ: "JWT" }),
				"Unsupported JWT algorithm",
			)
		}),
	)

	it.effect("rejects a case-folded hs256", () =>
		Effect.gen(function* () {
			assertRejected(
				yield* resolveSignedClaims(validClaims, { alg: "hs256", typ: "JWT" }),
				"Unsupported JWT algorithm",
			)
		}),
	)
})

describe(`${ORG_SELECTION_HEADER} (organization selection)`, () => {
	const clerkEnv = {
		...baseEnv,
		MAPLE_AUTH_MODE: "clerk",
		CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_123")),
		CLERK_JWT_KEY: Option.some(Redacted.make("jwt_test_123")),
	} as const

	const clerkAuth =
		(overrides: { orgId?: string | null; tokenType?: string } = {}) =>
		async () => ({
			isAuthenticated: true,
			message: null,
			toAuth: () => ({
				isAuthenticated: true,
				tokenType: overrides.tokenType ?? "session_token",
				userId: "user_123",
				orgId: overrides.orgId === undefined ? "org_123" : overrides.orgId,
				orgRole: "org:admin",
			}),
		})

	/** Counts calls, because "never asked" is the assertion for the no-op path. */
	const verifier = (memberships: ReadonlyArray<{ orgId: string; role: string }>) => {
		let calls = 0
		const verify = (_userId: UserId, orgId: OrgId) => {
			calls += 1
			return Effect.succeed(
				Option.map(
					Arr.findFirst(memberships, (membership) => membership.orgId === orgId),
					(found): VerifiedOrgMembership => ({
						orgId: asOrgId(found.orgId),
						role: asRoleName(found.role),
						customPermissions: [],
					}),
				),
			)
		}
		return { verify, calls: () => calls }
	}

	const assertDenied = <A>(exit: Exit.Exit<A, unknown>) => {
		const failure = getFailure(exit) as { _tag?: string } | undefined
		assert.isTrue(Exit.isFailure(exit))
		assert.strictEqual(failure?._tag, "@maple/http/errors/OrganizationAccessDeniedError")
	}

	it.effect("naming the organization you already have costs nothing", () =>
		Effect.gen(function* () {
			const membership = verifier([{ orgId: "org_123", role: "org:admin" }])
			const resolveTenant = makeResolveTenant(clerkEnv, {
				authenticateClerkRequest: clerkAuth(),
				verifyOrgMembership: membership.verify,
			})

			const tenant = yield* resolveTenant({
				authorization: "Bearer test-token",
				[ORG_SELECTION_HEADER]: "org_123",
			})

			assert.strictEqual(tenant.orgId, asOrgId("org_123"))
			// The invariant that keeps a client free to send the header always.
			assert.strictEqual(membership.calls(), 0)
		}),
	)

	it.effect("adopts a verified organization AND its role, not the token's", () =>
		Effect.gen(function* () {
			const membership = verifier([{ orgId: "org_other", role: "org:member" }])
			const resolveTenant = makeResolveTenant(clerkEnv, {
				authenticateClerkRequest: clerkAuth(),
				verifyOrgMembership: membership.verify,
			})

			const tenant = yield* resolveTenant({
				authorization: "Bearer test-token",
				[ORG_SELECTION_HEADER]: "org_other",
			})

			assert.deepStrictEqual(tenant, {
				orgId: asOrgId("org_other"),
				// Carrying `org:admin` across would make an admin of one org an
				// admin of every org they belong to.
				roles: [asRoleName("org:member")],
				permissions: Policy.grantsOf([asRoleName("org:member")]),
				userId: asUserId("user_123"),
				authMode: "clerk",
			})
		}),
	)

	// The widget's cold case: a token whose session has no active organization
	// at all still resolves when the request names one it can prove.
	it.effect("works with no active organization in the token", () =>
		Effect.gen(function* () {
			const membership = verifier([{ orgId: "org_other", role: "org:member" }])
			const resolveTenant = makeResolveTenant(clerkEnv, {
				authenticateClerkRequest: clerkAuth({ orgId: null }),
				verifyOrgMembership: membership.verify,
			})

			const tenant = yield* resolveTenant({
				authorization: "Bearer test-token",
				[ORG_SELECTION_HEADER]: "org_other",
			})

			assert.strictEqual(tenant.orgId, asOrgId("org_other"))
		}),
	)

	it.effect("refuses an organization the user is not in", () =>
		Effect.gen(function* () {
			const membership = verifier([])
			const resolveTenant = makeResolveTenant(clerkEnv, {
				authenticateClerkRequest: clerkAuth(),
				verifyOrgMembership: membership.verify,
			})

			const exit = yield* Effect.exit(
				resolveTenant({
					authorization: "Bearer test-token",
					[ORG_SELECTION_HEADER]: "org_other",
				}),
			)

			// 403, and deliberately not the 401 that a missing active organization
			// produces: a client must be able to tell "stop asking for that org"
			// from "sign in again".
			assertDenied(exit)
		}),
	)

	it.effect("a lookup failure rejects rather than falling back to the token's org", () =>
		Effect.gen(function* () {
			const resolveTenant = makeResolveTenant(clerkEnv, {
				authenticateClerkRequest: clerkAuth(),
				verifyOrgMembership: () =>
					Effect.fail(new AuthorizationUnavailableError({ message: "Clerk unreachable" })),
			})

			const exit = yield* Effect.exit(
				resolveTenant({
					authorization: "Bearer test-token",
					[ORG_SELECTION_HEADER]: "org_other",
				}),
			)
			const failure = getFailure(exit) as { _tag?: string } | undefined

			assert.isTrue(Exit.isFailure(exit))
			assert.strictEqual(failure?._tag, "@maple/http/errors/AuthorizationUnavailableError")
		}),
	)

	it.effect("rejects the header when no verifier is wired", () =>
		Effect.gen(function* () {
			const resolveTenant = makeResolveTenant(clerkEnv, { authenticateClerkRequest: clerkAuth() })

			const exit = yield* Effect.exit(
				resolveTenant({
					authorization: "Bearer test-token",
					[ORG_SELECTION_HEADER]: "org_other",
				}),
			)

			assertDenied(exit)
		}),
	)

	it.effect("rejects the header for an API-key credential", () =>
		Effect.gen(function* () {
			const membership = verifier([{ orgId: "org_other", role: "org:admin" }])
			// The MCP token types, with a verifier wired so a skipped check is observable.
			const resolveTenant = makeResolveTenant(clerkEnv, {
				authenticateClerkRequest: clerkAuth({ tokenType: "api_key" }),
				acceptsToken: ["api_key", "session_token"],
				verifyOrgMembership: membership.verify,
			})

			const exit = yield* Effect.exit(
				resolveTenant({
					authorization: "Bearer test-token",
					[ORG_SELECTION_HEADER]: "org_other",
				}),
			)

			assertDenied(exit)
			assert.strictEqual(membership.calls(), 0)
		}),
	)

	it.effect("ignores the selection header when MAPLE_ORG_ID_OVERRIDE pins the deployment", () =>
		Effect.gen(function* () {
			const membership = verifier([
				{ orgId: "org_pinned", role: "org:member" },
				{ orgId: "org_other", role: "org:admin" },
			])
			const resolveTenant = makeResolveTenant(
				{ ...clerkEnv, MAPLE_ORG_ID_OVERRIDE: Option.some("org_pinned") },
				{ authenticateClerkRequest: clerkAuth(), verifyOrgMembership: membership.verify },
			)

			const tenant = yield* resolveTenant({
				authorization: "Bearer test-token",
				[ORG_SELECTION_HEADER]: "org_other",
			})

			assert.strictEqual(tenant.orgId, asOrgId("org_pinned"))
		}),
	)

	// The pin replaces the organization, so it must replace the role too.
	it.effect("MAPLE_ORG_ID_OVERRIDE takes its role from the pinned org's membership", () =>
		Effect.gen(function* () {
			const membership = verifier([{ orgId: "org_pinned", role: "org:member" }])
			const resolveTenant = makeResolveTenant(
				{ ...clerkEnv, MAPLE_ORG_ID_OVERRIDE: Option.some("org_pinned") },
				// The session is an `org:admin` of org_123, a different organization.
				{ authenticateClerkRequest: clerkAuth(), verifyOrgMembership: membership.verify },
			)

			const tenant = yield* resolveTenant({ authorization: "Bearer test-token" })

			assert.deepStrictEqual(tenant, {
				orgId: asOrgId("org_pinned"),
				roles: [asRoleName("org:member")],
				permissions: Policy.grantsOf([asRoleName("org:member")]),
				userId: asUserId("user_123"),
				authMode: "clerk",
			})
		}),
	)

	it.effect("MAPLE_ORG_ID_OVERRIDE refuses a non-member outside development", () =>
		Effect.gen(function* () {
			const membership = verifier([])
			const resolveTenant = makeResolveTenant(
				{ ...clerkEnv, MAPLE_ORG_ID_OVERRIDE: Option.some("org_pinned") },
				{ authenticateClerkRequest: clerkAuth(), verifyOrgMembership: membership.verify },
			)

			assertDenied(yield* Effect.exit(resolveTenant({ authorization: "Bearer test-token" })))
		}),
	)

	it.effect("MAPLE_ORG_ID_OVERRIDE refuses a non-member in development without the opt-in", () =>
		Effect.gen(function* () {
			const membership = verifier([])
			const resolveTenant = makeResolveTenant(
				{
					...clerkEnv,
					MAPLE_ORG_ID_OVERRIDE: Option.some("org_pinned"),
					MAPLE_ENVIRONMENT: "development",
				},
				{ authenticateClerkRequest: clerkAuth(), verifyOrgMembership: membership.verify },
			)

			assertDenied(yield* Effect.exit(resolveTenant({ authorization: "Bearer test-token" })))
		}),
	)

	it.effect("MAPLE_ORG_ID_OVERRIDE ignores the non-member opt-in outside development", () =>
		Effect.gen(function* () {
			const resolveTenant = makeResolveTenant(
				{
					...clerkEnv,
					MAPLE_ORG_ID_OVERRIDE: Option.some("org_pinned"),
					MAPLE_ORG_ID_OVERRIDE_ADMITS_NONMEMBERS: true,
					MAPLE_ENVIRONMENT: "production",
				},
				{ authenticateClerkRequest: clerkAuth(), verifyOrgMembership: verifier([]).verify },
			)

			assertDenied(yield* Effect.exit(resolveTenant({ authorization: "Bearer test-token" })))
		}),
	)

	it.effect("MAPLE_ORG_ID_OVERRIDE keeps a non-member's session role on an opted-in development pin", () =>
		Effect.gen(function* () {
			const membership = verifier([])
			const resolveTenant = makeResolveTenant(
				{
					...clerkEnv,
					MAPLE_ORG_ID_OVERRIDE: Option.some("org_pinned"),
					MAPLE_ORG_ID_OVERRIDE_ADMITS_NONMEMBERS: true,
					MAPLE_ENVIRONMENT: "development",
				},
				{ authenticateClerkRequest: clerkAuth(), verifyOrgMembership: membership.verify },
			)

			const tenant = yield* resolveTenant({ authorization: "Bearer test-token" })

			assert.deepStrictEqual(tenant, {
				orgId: asOrgId("org_pinned"),
				roles: [asRoleName("org:admin")],
				permissions: Policy.grantsOf([asRoleName("org:admin")]),
				userId: asUserId("user_123"),
				authMode: "clerk",
			})
		}),
	)

	// No membership directory wired (MCP, electric-sync): the pin can prove nothing.
	it.effect("MAPLE_ORG_ID_OVERRIDE refuses a non-member without a verifier outside development", () =>
		Effect.gen(function* () {
			const resolveTenant = makeResolveTenant(
				{ ...clerkEnv, MAPLE_ORG_ID_OVERRIDE: Option.some("org_pinned") },
				{ authenticateClerkRequest: clerkAuth() },
			)

			assertDenied(yield* Effect.exit(resolveTenant({ authorization: "Bearer test-token" })))
		}),
	)

	it.effect("MAPLE_ORG_ID_OVERRIDE without a verifier still admits an opted-in development session", () =>
		Effect.gen(function* () {
			const resolveTenant = makeResolveTenant(
				{
					...clerkEnv,
					MAPLE_ORG_ID_OVERRIDE: Option.some("org_pinned"),
					MAPLE_ORG_ID_OVERRIDE_ADMITS_NONMEMBERS: true,
					MAPLE_ENVIRONMENT: "development",
				},
				{ authenticateClerkRequest: clerkAuth() },
			)

			const tenant = yield* resolveTenant({ authorization: "Bearer test-token" })

			assert.strictEqual(tenant.orgId, asOrgId("org_pinned"))
		}),
	)

	// Self-hosted mode has no membership directory, so an honoured header would
	// be unconditional cross-tenant access.
	it.effect("rejects the header in self-hosted mode", () =>
		Effect.gen(function* () {
			const exit = yield* atFixedTime(
				Effect.exit(
					makeResolveTenant(baseEnv)({
						authorization: `Bearer ${signClaims(validClaims)}`,
						[ORG_SELECTION_HEADER]: "org_other",
					}),
				),
			)

			assertDenied(exit)
		}),
	)
})

describe("rootPasswordProblem", () => {
	it("accepts a generated password", () => {
		assert.isUndefined(rootPasswordProblem("q3V9n0bS1xYp4LmK8rT2wZcA"))
	})

	it("rejects placeholders, short and empty passwords", () => {
		assert.match(rootPasswordProblem("change-me") ?? "", /placeholder/)
		assert.match(rootPasswordProblem("  CHANGE-ME ") ?? "", /placeholder/)
		assert.match(rootPasswordProblem("short-password") ?? "", /at least 16 characters/)
		assert.match(rootPasswordProblem("   ") ?? "", /cannot be empty/)
	})
})

describe("custom role sessions", () => {
	const clerkEnv = {
		...baseEnv,
		MAPLE_AUTH_MODE: "clerk",
		CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_123")),
		CLERK_JWT_KEY: Option.some(Redacted.make("jwt_test_123")),
	} as const

	const customSession = async () => ({
		isAuthenticated: true,
		message: null,
		toAuth: () => ({
			isAuthenticated: true,
			tokenType: "session_token",
			userId: "user_123",
			orgId: "org_123",
			orgRole: Policy.CUSTOM_ROLE_CLERK_KEY,
		}),
	})

	it.effect("takes an org:custom session's permissions from its membership", () =>
		Effect.gen(function* () {
			const resolveTenant = makeResolveTenant(clerkEnv, {
				authenticateClerkRequest: customSession,
				verifyOrgMembership: (_userId, orgId) =>
					Effect.succeedSome({
						orgId,
						role: asRoleName(Policy.CUSTOM_ROLE_CLERK_KEY),
						customPermissions: ["telemetry:read", "alerts:manage"],
					}),
			})

			const tenant = yield* resolveTenant({ authorization: "Bearer test-token" })

			assert.deepStrictEqual(tenant.roles, [asRoleName(Policy.CUSTOM_ROLE_CLERK_KEY)])
			assert.sameMembers([...tenant.permissions], ["telemetry:read", "alerts:manage"])
		}),
	)

	it.effect("carries a namespace-limited role's namespaces beside its permissions", () =>
		Effect.gen(function* () {
			const resolveTenant = makeResolveTenant(clerkEnv, {
				authenticateClerkRequest: customSession,
				verifyOrgMembership: (_userId, orgId) =>
					Effect.succeedSome({
						orgId,
						role: asRoleName(Policy.CUSTOM_ROLE_CLERK_KEY),
						customPermissions: [Policy.SCOPED_READ],
						customNamespaces: ["checkout"],
					}),
			})

			const tenant = yield* resolveTenant({ authorization: "Bearer test-token" })

			assert.deepStrictEqual(tenant.permissions, [Policy.SCOPED_READ])
			assert.deepStrictEqual(Policy.dataScopeOf(tenant), {
				_tag: "Namespaces",
				namespaces: ["checkout"],
			})
		}),
	)

	it.effect("reads no namespace when a limited role's namespaces are missing from the membership", () =>
		Effect.gen(function* () {
			const resolveTenant = makeResolveTenant(clerkEnv, {
				authenticateClerkRequest: customSession,
				verifyOrgMembership: (_userId, orgId) =>
					Effect.succeedSome({
						orgId,
						role: asRoleName(Policy.CUSTOM_ROLE_CLERK_KEY),
						customPermissions: [Policy.SCOPED_READ],
					}),
			})

			const tenant = yield* resolveTenant({ authorization: "Bearer test-token" })

			assert.deepStrictEqual(Policy.dataScopeOf(tenant), { _tag: "Namespaces", namespaces: [] })
		}),
	)

	it.effect("leaves namespaces off a custom role that reads all telemetry", () =>
		Effect.gen(function* () {
			const resolveTenant = makeResolveTenant(clerkEnv, {
				authenticateClerkRequest: customSession,
				verifyOrgMembership: (_userId, orgId) =>
					Effect.succeedSome({
						orgId,
						role: asRoleName(Policy.CUSTOM_ROLE_CLERK_KEY),
						customPermissions: ["telemetry:read"],
						customNamespaces: ["checkout"],
					}),
			})

			const tenant = yield* resolveTenant({ authorization: "Bearer test-token" })

			assert.isUndefined(tenant.namespaces)
			assert.deepStrictEqual(Policy.dataScopeOf(tenant), Policy.ALL_DATA)
		}),
	)

	it.effect("takes the selected organization's namespaces, never the session organization's", () =>
		Effect.gen(function* () {
			const resolveTenant = makeResolveTenant(clerkEnv, {
				authenticateClerkRequest: customSession,
				verifyOrgMembership: (_userId, orgId) =>
					Effect.succeedSome(
						orgId === "org_123"
							? {
									orgId,
									role: asRoleName(Policy.CUSTOM_ROLE_CLERK_KEY),
									customPermissions: [Policy.SCOPED_READ],
									customNamespaces: ["checkout"],
								}
							: {
									orgId,
									role: asRoleName(Policy.CUSTOM_ROLE_CLERK_KEY),
									customPermissions: [Policy.SCOPED_READ],
									customNamespaces: ["search"],
								},
					),
			})

			const tenant = yield* resolveTenant({
				authorization: "Bearer test-token",
				"x-maple-org-id": "org_other",
			})

			assert.strictEqual(tenant.orgId, "org_other")
			assert.deepStrictEqual(tenant.namespaces, ["search"])
		}),
	)

	it.effect("gives an org:custom session nothing when no membership verifier is wired", () =>
		Effect.gen(function* () {
			const tenant = yield* makeResolveTenant(clerkEnv, { authenticateClerkRequest: customSession })({
				authorization: "Bearer test-token",
			})

			assert.deepStrictEqual(tenant.permissions, [])
		}),
	)

	it.effect("refuses an org:custom session when the membership lookup fails", () =>
		Effect.gen(function* () {
			const resolveTenant = makeResolveTenant(clerkEnv, {
				authenticateClerkRequest: customSession,
				verifyOrgMembership: () =>
					Effect.fail(new AuthorizationUnavailableError({ message: "Clerk is down" })),
			})

			const exit = yield* Effect.exit(resolveTenant({ authorization: "Bearer test-token" }))

			assert.strictEqual(
				(getFailure(exit) as { _tag?: string } | undefined)?._tag,
				"@maple/http/errors/AuthorizationUnavailableError",
			)
		}),
	)
})

describe("MAPLE_AUTH_MODE validation", () => {
	it("trims and lowercases known modes, defaults blank to self_hosted, and rejects unknown values", () => {
		assert.deepStrictEqual(parseAuthMode("clerk"), Result.succeed("clerk"))
		assert.deepStrictEqual(parseAuthMode("  CLERK \n"), Result.succeed("clerk"))
		assert.deepStrictEqual(parseAuthMode("self_hosted"), Result.succeed("self_hosted"))
		assert.deepStrictEqual(parseAuthMode(" SELF_HOSTED "), Result.succeed("self_hosted"))
		assert.deepStrictEqual(parseAuthMode(""), Result.succeed("self_hosted"))
		assert.deepStrictEqual(parseAuthMode("   "), Result.succeed("self_hosted"))

		const typo = parseAuthMode("clerks")
		assert.isTrue(Result.isFailure(typo))
		if (Result.isFailure(typo)) {
			assert.include(typo.failure, "clerks")
		}

		const hyphenated = parseAuthMode("self-hosted")
		assert.isTrue(Result.isFailure(hyphenated))
	})

	it.effect("honours trimmed clerk mode instead of silently falling back to self_hosted", () =>
		Effect.gen(function* () {
			const resolveTenant = makeResolveTenant(
				{
					...baseEnv,
					MAPLE_AUTH_MODE: "  clerk  ",
					CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_123")),
				},
				{
					authenticateClerkRequest: async () => ({
						isAuthenticated: true,
						message: null,
						toAuth: () => ({
							isAuthenticated: true,
							tokenType: "session_token",
							userId: "user_123",
							orgId: "org_123",
							orgRole: "org:admin",
						}),
					}),
				},
			)

			const tenant = yield* resolveTenant({ authorization: "Bearer test-token" })
			assert.strictEqual(tenant.authMode, "clerk")
			assert.strictEqual(tenant.orgId, "org_123")
		}),
	)

	it.effect("dies with InvalidAuthModeError on unknown non-empty MAPLE_AUTH_MODE", () =>
		Effect.gen(function* () {
			const badEnv = { ...baseEnv, MAPLE_AUTH_MODE: "clrek" }
			const assertInvalidModeDefect = <A, E>(exit: Exit.Exit<A, E>) => {
				assert.isTrue(Exit.isFailure(exit))
				if (Exit.isFailure(exit)) {
					const defect = Result.getOrUndefined(Cause.findDefect(exit.cause))
					assert.instanceOf(defect, InvalidAuthModeError)
				}
			}

			assertInvalidModeDefect(
				yield* Effect.exit(makeResolveTenant(badEnv)({ authorization: "Bearer test-token" })),
			)
			assertInvalidModeDefect(
				yield* Effect.exit(makeResolveClerkUser(badEnv)({ authorization: "Bearer test-token" })),
			)
			assertInvalidModeDefect(
				yield* Effect.exit(makeLoginSelfHosted(badEnv)("test-root-password-0123")),
			)
			assertInvalidModeDefect(yield* Effect.exit(makeRefreshSelfHostedSession(badEnv)("token")))

			assert.throws(
				() => clerkModeApi({ MAPLE_AUTH_MODE: "clrek", CLERK_SECRET_KEY: Option.none() }),
				InvalidAuthModeError,
			)
		}),
	)
})
