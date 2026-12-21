import { generateKeyPairSync, createHash, randomUUID } from "node:crypto"
import { describe, expect, it } from "@effect/vitest"
import { EdgeCacheService } from "@maple/cache"
import { OrganizationWrongRegionError, OrgId, RoleName, UserId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { MapleApiV2, V2RateLimited } from "@maple/domain/http/v2"
import {
	DateTime,
	ConfigProvider,
	Context,
	Effect,
	Exit,
	Layer,
	ManagedRuntime,
	Option,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { ApiAuthorizationV2Live } from "@maple/backend-core/auth/ApiAuthorizationV2Live"
import { ApiV2RateLimiter } from "@maple/backend-core/auth/ApiV2RateLimiter"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { DeviceCredentialsService } from "@maple/backend-core/auth/DeviceCredentialsService"
import { AppAttestTrustAnchor } from "@maple/backend-core/auth/device/app-attest"
import { MembershipRevocationService } from "@maple/backend-lifecycle/MembershipRevocationService"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { OrganizationRegionService } from "@maple/backend-core/org/OrganizationRegionService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { SharedDashboardService } from "@maple/backend-observability/dashboards/SharedDashboardService"
import { LiveActivitiesService } from "@maple/backend-notifications/push/LiveActivitiesService"
import { MobileDevicesService } from "@maple/backend-notifications/push/MobileDevicesService"
import { makeSyntheticAttestation } from "@maple/backend-testing/app-attest-fixture"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import {
	ApiV2RateLimiterAllowAllLayer,
	WarehouseServiceStubLayer,
	Phase1ResourceStubsLayer,
	TelemetryServiceStubsLayer,
	MobilePushServiceUnusedLayer,
} from "./v2-test-support"
import { TelemetryReadService } from "@maple/backend-core/warehouse/TelemetryReadService"
import { HttpV2DeviceCredentialsLive, HttpV2DeviceTokensLive } from "./device-credentials.http"
import { HttpV2WidgetSummaryLive } from "./widget-summary.http"
import { HttpV2ServicesLive } from "./telemetry.http"
import { HttpV2ErrorIssuesLive } from "./error-issues.http"
import { HttpV2ApiKeysLive } from "./api-keys.http"
import { HttpV2MobileDevicesLive } from "./mobile-devices.http"

/**
 * `/v2/device_credentials` + `/v2/device_tokens` + `Authorization: DPoP` over an embedded
 * PGlite, with a real ES256 device key per test. Every rejection case starts from a request
 * that succeeds, so each one isolates the single check it is about.
 */

const freshDb = useFreshTestDb()

const BASE = "http://maple.test"
const TEAM_ID = "TEAMID1234"
const APP_ID = `${TEAM_ID}.com.maple.mobile`
const ORG = Schema.decodeSync(OrgId)("org_device_cred")
const USER = Schema.decodeSync(UserId)("user_device_cred")
const OTHER_USER = Schema.decodeSync(UserId)("user_device_other")
const INSTALLATION = "F9E1B4C0-8F2A-4C6D-9E1B-4C08F2A4C6D9"
const SIGNING_KEY = generateKeyPairSync("ec", {
	namedCurve: "P-256",
	privateKeyEncoding: { type: "pkcs8", format: "pem" },
	publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey

const b64url = (bytes: Uint8Array | string) =>
	(typeof bytes === "string" ? Buffer.from(bytes) : Buffer.from(bytes)).toString("base64url")

interface DeviceKey {
	readonly keys: CryptoKeyPair
	readonly jwk: { kty: "EC"; crv: "P-256"; x: string; y: string }
	readonly jkt: string
}

const newDeviceKey = async (): Promise<DeviceKey> => {
	const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	])
	const exported = await crypto.subtle.exportKey("jwk", keys.publicKey)
	const jwk = { kty: "EC" as const, crv: "P-256" as const, x: exported.x ?? "", y: exported.y ?? "" }
	const jkt = b64url(
		createHash("sha256")
			.update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
			.digest(),
	)
	return { keys, jwk, jkt }
}

interface AttestationWire {
	readonly key_id: string
	readonly attestation_object: string
	readonly challenge: string
}

interface ProofOptions {
	readonly htm: string
	readonly htu: string
	readonly iat?: number
	readonly jti?: string
	readonly accessToken?: string
	readonly ath?: string
	/** Sign with this key while still presenting `key.jwk` in the header. */
	readonly signWith?: CryptoKey
	/** Extra protected-header members, or a replacement `jwk`. */
	readonly header?: Record<string, unknown>
	/** Appended to the signature segment as-is. */
	readonly signatureSuffix?: string
}

const proof = async (key: DeviceKey, options: ProofOptions) => {
	const header = b64url(JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk: key.jwk, ...options.header }))
	const ath =
		options.ath ??
		Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(options.accessToken), (accessToken) =>
				b64url(createHash("sha256").update(accessToken).digest()),
			),
		)
	const payload = b64url(
		JSON.stringify({
			jti: options.jti ?? randomUUID(),
			htm: options.htm,
			htu: options.htu,
			iat: options.iat ?? Math.floor(DateTime.nowUnsafe().epochMilliseconds / 1000),
			...Option.match(Option.fromUndefinedOr(ath), {
				onNone: () => undefined,
				onSome: (ath) => ({ ath }),
			}),
		}),
	)
	const signature = await crypto.subtle.sign(
		{ name: "ECDSA", hash: "SHA-256" },
		options.signWith ?? key.keys.privateKey,
		new TextEncoder().encode(`${header}.${payload}`),
	)
	return `${header}.${payload}.${b64url(new Uint8Array(signature))}${options.signatureSuffix ?? ""}`
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
/** The same 32 bytes spelled differently: the last character's unused low bit set. */
const nonCanonical = (coordinate: string) =>
	`${Str.slice(0, -1)(coordinate)}${ALPHABET[Option.getOrElse(Str.indexOf(Str.slice(-1)(coordinate))(ALPHABET), () => -1) | 1]}`

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3492",
			MCP_PORT: "3493",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: ORG,
			MAPLE_API_BASE_URL: BASE,
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
			MAPLE_DEVICE_TOKEN_SIGNING_KEY: SIGNING_KEY,
			APNS_TEAM_ID: TEAM_ID,
		}),
	)

const edgeCacheStub = Layer.succeed(EdgeCacheService, {
	getOrCompute: (_options, compute) => compute.pipe(Effect.map((value) => ({ value, hit: false }))),
	invalidate: () => Effect.void,
	rawGetDetailed: () => Effect.succeed({ status: "miss" as const, value: Option.none(), readMs: 0 }),
	rawGet: () => Effect.succeedNone,
	rawPut: () => Effect.void,
	rawDelete: () => Effect.void,
})

/** An instance in the US region serving no organization: every one lives in the EU. */
const servedInEuOnly = Layer.mock(OrganizationRegionService)({
	region: "us",
	ensureServedHere: (orgId) =>
		Effect.fail(
			new OrganizationWrongRegionError({
				message: "This organization lives in the EU region.",
				orgId,
				orgRegion: "eu",
				region: "us",
			}),
		),
})

const makeHarness = (
	trustAnchor?: Uint8Array,
	limited?: (key: string) => boolean,
	regions?: Layer.Layer<OrganizationRegionService>,
) => {
	const testDb = freshDb()
	const envLive = EnvTestLive.pipe(Layer.provideMerge(testConfig()))
	const base = Layer.mergeAll(envLive, testDb.layer, edgeCacheStub, AuditLogService.layerMemory)
	const devices = DeviceCredentialsService.layer.pipe(
		trustAnchor === undefined
			? (layer) => layer
			: Layer.provide(Layer.succeed(AppAttestTrustAnchor, trustAnchor)),
	)
	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		AuthService.layer,
		DashboardPersistenceService.layer,
		SharedDashboardService.layer,
		MobileDevicesService.layer,
		LiveActivitiesService.layer,
		MembershipRevocationService.layer,
		devices,
	).pipe(Layer.provideMerge(base))

	const routes = HttpApiBuilder.layer(
		HttpApi.make("MapleApiV2").add(
			MapleApiV2.groups.deviceCredentials,
			MapleApiV2.groups.deviceTokens,
			MapleApiV2.groups.widgetSummary,
			MapleApiV2.groups.services,
			MapleApiV2.groups.errorIssues,
			MapleApiV2.groups.apiKeys,
			MapleApiV2.groups.mobileDevices,
		),
	).pipe(
		Layer.provide(
			Layer.mergeAll(
				HttpV2DeviceCredentialsLive,
				HttpV2DeviceTokensLive,
				// The groups a device key must be refused by, beside the one it may read.
				Layer.mergeAll(HttpV2WidgetSummaryLive, HttpV2ServicesLive).pipe(
					Layer.provide(Layer.effect(TelemetryReadService, TelemetryReadService.make)),
				),
				HttpV2ErrorIssuesLive,
				HttpV2ApiKeysLive,
				HttpV2MobileDevicesLive.pipe(Layer.provide(MobilePushServiceUnusedLayer)),
			),
		),
		Layer.provide(V2TransportErrorBoundaryLive),
		Layer.provide(WarehouseServiceStubLayer),
		Layer.provide(Phase1ResourceStubsLayer),
		Layer.provide(TelemetryServiceStubsLayer),
		Layer.provideMerge(
			regions === undefined
				? ApiAuthorizationV2Live
				: ApiAuthorizationV2Live.pipe(Layer.provide(regions)),
		),
		Layer.provideMerge(
			limited === undefined
				? ApiV2RateLimiterAllowAllLayer
				: Layer.succeed(ApiV2RateLimiter, {
						check: (key) =>
							Effect.succeed(limited(key) ? ("limited" as const) : ("allowed" as const)),
					}),
		),
		Layer.provideMerge(servicesLive),
	)
	const { handler, dispose: disposeHandler } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{ disableLogger: true },
	)
	const runtime = ManagedRuntime.make(servicesLive)

	const send = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
		const response = await handler(
			new Request(`${BASE}${path}`, {
				method,
				headers: {
					...headers,
					...(body === undefined ? undefined : { "content-type": "application/json" }),
				},
				...Option.match(Option.fromUndefinedOr(body), {
					onNone: () => undefined,
					onSome: (body) => ({ body: JSON.stringify(body) }),
				}),
			}),
			Context.empty(),
		)
		const text = await response.text()
		return {
			status: response.status,
			body: text.length === 0 ? null : JSON.parse(text),
			wwwAuthenticate: response.headers.get("www-authenticate"),
		}
	}

	/** A signed-in (self-hosted root) session: the only principal that may manage device keys. */
	const sessionKey = () =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* AuthService
				return (yield* service.loginSelfHosted("test-root-password")).token
			}),
		)

	const apiKey = () =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return (yield* service.create(ORG, USER, { name: "device-cred-test" })).secret
			}),
		)

	interface RegisterOptions {
		readonly attestation?: AttestationWire
		readonly installation?: string
		/** `null` sends no proof; a key signs the proof in place of the registered one. */
		readonly prover?: DeviceKey | null
		readonly publicJwk?: unknown
	}

	const register = async (secret: string, key: DeviceKey, options: RegisterOptions = {}) => {
		const path = `/v2/device_credentials/${options.installation ?? INSTALLATION}`
		const prover = options.prover === undefined ? key : options.prover
		return send(
			"PUT",
			path,
			{
				authorization: `Bearer ${secret}`,
				...(prover === null
					? undefined
					: { dpop: await proof(prover, { htm: "PUT", htu: `${BASE}${path}` }) }),
			},
			{
				public_jwk: options.publicJwk ?? key.jwk,
				...Option.match(Option.fromUndefinedOr(options.attestation), {
					onNone: () => undefined,
					onSome: (attestation) => ({ attestation }),
				}),
			},
		)
	}

	const token = async (key: DeviceKey, options: Partial<ProofOptions> = {}) =>
		send("POST", "/v2/device_tokens", {
			dpop: await proof(key, { htm: "POST", htu: `${BASE}/v2/device_tokens`, ...options }),
		})

	const call = async (
		method: string,
		path: string,
		key: DeviceKey,
		accessToken: string,
		options: Partial<ProofOptions> = {},
	) =>
		send(method, path, {
			authorization: `DPoP ${accessToken}`,
			dpop: await proof(key, { htm: method, htu: `${BASE}${path}`, accessToken, ...options }),
		})

	/** A registered key and a token for it: the starting point of most cases. */
	const enrolled = async () => {
		const secret = await sessionKey()
		const key = await newDeviceKey()
		const registered = await register(secret, key)
		expect(registered.status).toBe(200)
		const issued = await token(key)
		expect(issued.status).toBe(200)
		return { secret, key, accessToken: String(issued.body.access_token) }
	}

	/** Whoever the self-hosted session resolves to, read back from the registered row. */
	const sessionUser = Effect.promise(() =>
		testDb.pglite.query<{ user_id: string }>("select user_id from device_credentials limit 1"),
	).pipe(Effect.map((result) => Schema.decodeUnknownSync(UserId)(result.rows[0]?.user_id)))

	const sql = (statement: string, params: ReadonlyArray<unknown>) =>
		testDb.pglite.query(statement, [...params])

	return {
		send,
		sessionKey,
		apiKey,
		register,
		token,
		call,
		enrolled,
		sql,
		sessionUser,
		runtime,
		dispose: async () => {
			await disposeHandler()
			await runtime.dispose()
		},
	}
}

type Harness = ReturnType<typeof makeHarness>

const withHarness = (body: (harness: Harness) => Promise<void>, trustAnchor?: Uint8Array) => async () => {
	const harness = makeHarness(trustAnchor)
	try {
		await body(harness)
	} finally {
		await harness.dispose()
	}
}

const isAuthorized = (status: number) => status !== 401 && status !== 403

/** Register as an arbitrary member, which the self-hosted session cannot be. */
const registerAs = (harness: Harness, userId: UserId, key: DeviceKey, roles: ReadonlyArray<RoleName> = []) =>
	harness.runtime.runPromiseExit(
		Effect.gen(function* () {
			const devices = yield* DeviceCredentialsService
			const path = `/v2/device_credentials/${INSTALLATION}`
			const dpop = yield* Effect.promise(() => proof(key, { htm: "PUT", htu: `${BASE}${path}` }))
			return yield* devices.register(
				{ orgId: ORG, userId, roles, permissions: Policy.grantsOf(roles) },
				{ installationId: INSTALLATION, publicJwk: key.jwk },
				{ proof: dpop, method: "PUT", path },
			)
		}),
	)

describe("organization served in another region", () => {
	it("refuses a session with the organization's region, so the app can switch hosts", async () => {
		const harness = makeHarness(undefined, undefined, servedInEuOnly)
		try {
			const secret = await harness.sessionKey()
			const response = await harness.send("GET", "/v2/services", { authorization: `Bearer ${secret}` })
			expect(response.status).toBe(403)
			expect(response.body.error._tag).toBe("@maple/http/errors/OrganizationWrongRegionError")
			expect(response.body.error.code).toBe("organization_wrong_region")
			expect(response.body.error.details).toEqual({ org_region: "eu" })
		} finally {
			await harness.dispose()
		}
	})
})

describe("device credential registration", () => {
	it(
		"registers a key with server-chosen scopes and expiries",
		withHarness(async (harness) => {
			const secret = await harness.sessionKey()
			const key = await newDeviceKey()
			const registered = await harness.register(secret, key)
			expect(registered.status).toBe(200)
			expect(registered.body.object).toBe("device_credential")
			expect(registered.body.id).toMatch(/^dcred_/)
			expect(registered.body.jkt).toBe(key.jkt)
			expect(registered.body.scopes).toEqual(["widget_summary:read", "widget_summary:write"])
			expect(registered.body.attested).toBe(false)
			const created = Date.parse(registered.body.created_at)
			expect(Date.parse(registered.body.expires_at) - created).toBe(30 * 24 * 60 * 60 * 1000)
			expect(Date.parse(registered.body.hard_expires_at) - created).toBe(90 * 24 * 60 * 60 * 1000)
		}),
	)

	it(
		"replaces and revokes the installation's previous key",
		withHarness(async (harness) => {
			const first = await harness.enrolled()
			const second = await newDeviceKey()
			expect((await harness.register(first.secret, second)).status).toBe(200)

			const oldToken = await harness.token(first.key)
			expect(oldToken.status).toBe(401)
			expect(oldToken.body.error.code).toBe("invalid_device_credential")
			// A token issued before the replacement dies with its credential.
			expect(
				(await harness.call("GET", "/v2/widget_summary", first.key, first.accessToken)).status,
			).toBe(401)
			expect((await harness.token(second)).status).toBe(200)
		}),
	)

	it(
		"never registers a retired key again",
		withHarness(async (harness) => {
			const first = await harness.enrolled()
			await harness.register(first.secret, await newDeviceKey())
			const reused = await harness.register(first.secret, first.key)
			expect(reused.status).toBe(409)
			expect(reused.body.error.code).toBe("device_key_in_use")
		}),
	)

	it(
		"refreshes the same key in place",
		withHarness(async (harness) => {
			const { secret, key } = await harness.enrolled()
			await harness.sql("update device_credentials set expires_at = now() + interval '1 day'", [])
			const refreshed = await harness.register(secret, key)
			expect(refreshed.status).toBe(200)
			expect(Date.parse(refreshed.body.expires_at)).toBeGreaterThan(
				DateTime.nowUnsafe().epochMilliseconds + 29 * 24 * 60 * 60 * 1000,
			)
			expect((await harness.token(key)).status).toBe(200)
		}),
	)

	it(
		"gives a key registered before a scope existed that scope on its next refresh",
		withHarness(async (harness) => {
			const { secret, key } = await harness.enrolled()
			await harness.sql(`update device_credentials set scopes = '["widget_summary:read"]'::jsonb`, [])
			const refreshed = await harness.register(secret, key)
			expect(refreshed.body.scopes).toEqual(["widget_summary:read", "widget_summary:write"])
		}),
	)

	it(
		"keeps the widget's write scope from a member who may not respond to incidents, and takes it back on a refresh",
		withHarness(async (harness) => {
			const key = await newDeviceKey()
			const scopesAs = async (role: string) => {
				const exit = await registerAs(harness, OTHER_USER, key, [Schema.decodeSync(RoleName)(role)])
				return Exit.isSuccess(exit) ? exit.value.scopes : null
			}
			expect(await scopesAs("org:member")).toEqual(["widget_summary:read", "widget_summary:write"])
			// The same key again, after a move to a role that only reads.
			expect(await scopesAs("org:analyst")).toEqual(["widget_summary:read"])
		}),
	)

	it(
		"rejects a key that is not on the P-256 curve",
		withHarness(async (harness) => {
			const secret = await harness.sessionKey()
			const key = await newDeviceKey()
			const offCurve = { ...key, jwk: { ...key.jwk, y: key.jwk.x } }
			const registered = await harness.register(secret, offCurve)
			expect(registered.status).toBe(400)
			expect(registered.body.error.code).toBe("device_key_invalid")
		}),
	)
})

describe("device token issuance", () => {
	it(
		"issues a DPoP-bound token that reaches the widget summary",
		withHarness(async (harness) => {
			const secret = await harness.sessionKey()
			const key = await newDeviceKey()
			await harness.register(secret, key)
			const issued = await harness.token(key)
			expect(issued.status).toBe(200)
			expect(issued.body).toMatchObject({
				object: "device_token",
				token_type: "DPoP",
				expires_in: 3600,
				scope: "widget_summary:read widget_summary:write",
			})
			const [, payload] = Str.split(".")(String(issued.body.access_token))
			const claims = JSON.parse(Buffer.from(payload ?? "", "base64url").toString("utf8"))
			expect(claims).toMatchObject({
				iss: BASE,
				aud: "maple-api-device",
				org_id: ORG,
				cnf: { jkt: key.jkt },
			})
			expect(claims.exp - claims.iat).toBe(3600)

			const summary = await harness.call(
				"GET",
				"/v2/widget_summary",
				key,
				String(issued.body.access_token),
			)
			expect(isAuthorized(summary.status)).toBe(true)
		}),
	)

	it(
		"rejects a proof for another URL",
		withHarness(async (harness) => {
			const { key } = await harness.enrolled()
			const issued = await harness.token(key, { htu: `${BASE}/v2/device_credentials` })
			expect(issued.status).toBe(400)
			expect(issued.body.error.code).toBe("invalid_dpop_proof")
		}),
	)

	it(
		"rejects a proof for another method",
		withHarness(async (harness) => {
			const { key } = await harness.enrolled()
			expect((await harness.token(key, { htm: "GET" })).status).toBe(400)
		}),
	)

	it(
		"rejects a stale proof",
		withHarness(async (harness) => {
			const { key } = await harness.enrolled()
			expect(
				(
					await harness.token(key, {
						iat: Math.floor(DateTime.nowUnsafe().epochMilliseconds / 1000) - 120,
					})
				).status,
			).toBe(400)
			expect(
				(
					await harness.token(key, {
						iat: Math.floor(DateTime.nowUnsafe().epochMilliseconds / 1000) + 120,
					})
				).status,
			).toBe(400)
		}),
	)

	it(
		"rejects a replayed proof",
		withHarness(async (harness) => {
			const { key } = await harness.enrolled()
			const jti = randomUUID()
			expect((await harness.token(key, { jti })).status).toBe(200)
			const replayed = await harness.token(key, { jti })
			expect(replayed.status).toBe(400)
			expect(replayed.body.error.code).toBe("invalid_dpop_proof")
		}),
	)

	it(
		"rejects a proof signed by a key other than the one it presents",
		withHarness(async (harness) => {
			const { key } = await harness.enrolled()
			const other = await newDeviceKey()
			expect((await harness.token(key, { signWith: other.keys.privateKey })).status).toBe(400)
		}),
	)

	it(
		"rejects an unregistered key",
		withHarness(async (harness) => {
			const issued = await harness.token(await newDeviceKey())
			expect(issued.status).toBe(401)
			expect(issued.body.error.code).toBe("invalid_device_credential")
		}),
	)

	it(
		"rejects a request without a proof",
		withHarness(async (harness) => {
			const issued = await harness.send("POST", "/v2/device_tokens", {})
			expect(issued.status).toBe(400)
			expect(issued.body.error.code).toBe("invalid_dpop_proof")
		}),
	)
})

describe("DPoP-authenticated requests", () => {
	it(
		"rejects a token presented with another registered key's proof",
		withHarness(async (harness) => {
			const { accessToken } = await harness.enrolled()
			const thief = await harness.enrolled()
			const response = await harness.call("GET", "/v2/widget_summary", thief.key, accessToken)
			expect(response.status).toBe(401)
			expect(response.wwwAuthenticate).toContain('error="invalid_dpop_proof"')
		}),
	)

	it(
		"rejects a proof whose ath is not the token's hash",
		withHarness(async (harness) => {
			const { key, accessToken } = await harness.enrolled()
			const response = await harness.call("GET", "/v2/widget_summary", key, accessToken, {
				ath: b64url("not the hash"),
			})
			expect(response.status).toBe(401)
			expect(response.body.error.code).toBe("invalid_dpop_proof")
			expect(response.wwwAuthenticate).toContain('error="invalid_dpop_proof"')
		}),
	)

	it(
		"rejects a token without a proof",
		withHarness(async (harness) => {
			const { accessToken } = await harness.enrolled()
			const response = await harness.send("GET", "/v2/widget_summary", {
				authorization: `DPoP ${accessToken}`,
			})
			expect(response.status).toBe(401)
			expect(response.wwwAuthenticate).toContain('error="invalid_dpop_proof"')
		}),
	)

	it(
		"rejects a replayed request proof",
		withHarness(async (harness) => {
			const { key, accessToken } = await harness.enrolled()
			const jti = randomUUID()
			expect(
				isAuthorized(
					(await harness.call("GET", "/v2/widget_summary", key, accessToken, { jti })).status,
				),
			).toBe(true)
			expect((await harness.call("GET", "/v2/widget_summary", key, accessToken, { jti })).status).toBe(
				401,
			)
		}),
	)

	it(
		"rejects a proof for another path",
		withHarness(async (harness) => {
			const { key, accessToken } = await harness.enrolled()
			const response = await harness.call("GET", "/v2/widget_summary", key, accessToken, {
				htu: `${BASE}/v2/services`,
			})
			expect(response.status).toBe(401)
		}),
	)

	it(
		"rejects a token this server did not sign",
		withHarness(async (harness) => {
			const { key, accessToken } = await harness.enrolled()
			const [header, payload] = Str.split(".")(accessToken)
			const forged = `${header}.${payload}.${b64url(new Uint8Array(64))}`
			const response = await harness.call("GET", "/v2/widget_summary", key, forged)
			expect(response.status).toBe(401)
			expect(response.wwwAuthenticate).toContain('error="invalid_token"')
		}),
	)

	it(
		"can only read the widget summary",
		withHarness(async (harness) => {
			const { key, accessToken } = await harness.enrolled()
			for (const path of ["/v2/error_issues", "/v2/services", "/v2/api_keys", "/v2/mobile_devices"]) {
				expect((await harness.call("GET", path, key, accessToken)).status).toBe(403)
			}
			// Nor renew itself: registration needs `device_credentials:write`.
			const renew = await harness.call(
				"DELETE",
				`/v2/device_credentials/${INSTALLATION}`,
				key,
				accessToken,
			)
			expect(renew.status).toBe(403)
		}),
	)
})

describe("device credential lifecycle", () => {
	it(
		"stops a revoked credential at the token endpoint and on every request",
		withHarness(async (harness) => {
			const { secret, key, accessToken } = await harness.enrolled()
			const revoked = await harness.send("DELETE", `/v2/device_credentials/${INSTALLATION}`, {
				authorization: `Bearer ${secret}`,
			})
			expect(revoked.status).toBe(200)
			expect((await harness.token(key)).status).toBe(401)
			const replaysBefore = (await harness.sql("select key from device_proof_replays", [])).rows.length
			const response = await harness.call("GET", "/v2/widget_summary", key, accessToken)
			expect(response.status).toBe(401)
			expect(response.wwwAuthenticate).toContain('error="invalid_token"')
			// A revoked credential must be rejected before recording the proof jti.
			const replaysAfter = await harness.sql("select key from device_proof_replays", [])
			expect(replaysAfter.rows).toHaveLength(replaysBefore)
		}),
	)

	it(
		"stops an expired credential",
		withHarness(async (harness) => {
			const { key, accessToken } = await harness.enrolled()
			await harness.sql("update device_credentials set expires_at = now() - interval '1 second'", [])
			expect((await harness.token(key)).status).toBe(401)
			expect((await harness.call("GET", "/v2/widget_summary", key, accessToken)).status).toBe(401)
		}),
	)

	it(
		"stops a credential past its hard cap even inside the rolling window",
		withHarness(async (harness) => {
			const { key } = await harness.enrolled()
			await harness.sql(
				"update device_credentials set hard_expires_at = now() - interval '1 second'",
				[],
			)
			expect((await harness.token(key)).status).toBe(401)
		}),
	)

	it(
		"stops the credentials of someone who left the organization",
		withHarness(async (harness) => {
			const { key, accessToken } = await harness.enrolled()
			await harness.runtime.runPromise(
				Effect.gen(function* () {
					const revocation = yield* MembershipRevocationService
					const summary = yield* revocation.revokeMembership(ORG, yield* harness.sessionUser)
					expect(summary.deviceCredentialsRevoked).toBe(1)
				}),
			)
			expect((await harness.token(key)).status).toBe(401)
			expect((await harness.call("GET", "/v2/widget_summary", key, accessToken)).status).toBe(401)
		}),
	)
})

describe("App Attest at registration", () => {
	const attestedRegistration = async (
		harness: Harness,
		override: { readonly clientJkt?: string; readonly installation?: string } = {},
	) => {
		const secret = await harness.sessionKey()
		const key = await newDeviceKey()
		const challenge = await harness.send(
			"GET",
			`/v2/device_credentials/${override.installation ?? INSTALLATION}/attestation_challenge`,
			{ authorization: `Bearer ${secret}` },
		)
		expect(challenge.status).toBe(200)
		return { secret, key, challenge: String(challenge.body.challenge) }
	}

	const attest = async (challenge: string, jkt: string) => {
		const clientDataHash = new Uint8Array(createHash("sha256").update(`${challenge}.${jkt}`).digest())
		const built = await makeSyntheticAttestation({ appId: APP_ID, clientDataHash })
		const attestation: AttestationWire = {
			key_id: Buffer.from(built.keyId).toString("base64"),
			attestation_object: Buffer.from(built.attestationObject).toString("base64"),
			challenge,
		}
		return { attestation, root: built.rootCertificate }
	}

	// The trust anchor is fixed when the service is built, so each case builds its attestation
	// first under a generated root, then a harness that trusts that root.
	const run = async (
		body: (
			harness: Harness,
			registration: Awaited<ReturnType<typeof attestedRegistration>>,
			attestation: AttestationWire,
		) => Promise<void>,
		options: { readonly bindTo?: (key: DeviceKey) => Promise<string> } = {},
	) => {
		const seed = makeHarness()
		const registration = await attestedRegistration(seed)
		await seed.dispose()
		const jkt =
			options.bindTo === undefined ? registration.key.jkt : await options.bindTo(registration.key)
		const { attestation, root } = await attest(registration.challenge, jkt)
		const harness = makeHarness(root)
		try {
			await body(harness, { ...registration, secret: await harness.sessionKey() }, attestation)
		} finally {
			await harness.dispose()
		}
	}

	it("marks a credential attested when its attestation verifies", () =>
		run(async (harness, { secret, key }, attestation) => {
			const registered = await harness.register(secret, key, { attestation })
			expect(registered.status).toBe(200)
			expect(registered.body.attested).toBe(true)
		}))

	it("rejects an attestation bound to a different key", () =>
		run(
			async (harness, { secret, key }, attestation) => {
				const registered = await harness.register(secret, key, { attestation })
				expect(registered.status).toBe(400)
				expect(registered.body.error.code).toBe("device_attestation_invalid")
			},
			{ bindTo: async () => (await newDeviceKey()).jkt },
		))

	it("accepts each challenge once", () =>
		run(async (harness, { secret, key }, attestation) => {
			expect((await harness.register(secret, key, { attestation })).status).toBe(200)
			// The same key and attestation again: only the spent challenge differs from success.
			const replayed = await harness.register(secret, key, { attestation })
			expect(replayed.status).toBe(400)
			expect(replayed.body.error.code).toBe("device_attestation_invalid")
		}))

	it("does not spend the challenge on a registration that fails afterwards", () =>
		run(async (harness, { secret, key }, attestation) => {
			const squatter = await newDeviceKey()
			expect(Exit.isSuccess(await registerAs(harness, OTHER_USER, squatter))).toBe(true)
			expect((await harness.register(secret, key, { attestation })).status).toBe(409)
			await harness.runtime.runPromise(
				Effect.gen(function* () {
					const devices = yield* DeviceCredentialsService
					yield* devices.revoke(ORG, OTHER_USER, INSTALLATION)
				}),
			)
			const retried = await harness.register(secret, key, { attestation })
			expect(retried.status).toBe(200)
			expect(retried.body.attested).toBe(true)
		}))

	it("rejects a challenge issued for another installation", () =>
		run(async (harness, { secret, key }, attestation) => {
			const registered = await harness.register(secret, key, {
				attestation,
				installation: "A1B2C3D4-8F2A-4C6D-9E1B-4C08F2A4C6D9",
			})
			expect(registered.status).toBe(400)
			expect(registered.body.error.code).toBe("device_attestation_invalid")
		}))
})

describe("security hardening", () => {
	it(
		"refuses API keys, even unscoped ones, on every device credential endpoint",
		withHarness(async (harness) => {
			const key = await harness.apiKey()
			const registered = await harness.register(key, await newDeviceKey())
			expect(registered.status).toBe(403)
			expect(registered.body.error.code).toBe("session_required")
			const headers = { authorization: `Bearer ${key}` }
			const path = `/v2/device_credentials/${INSTALLATION}`
			expect((await harness.send("DELETE", path, headers)).status).toBe(403)
			expect((await harness.send("GET", `${path}/attestation_challenge`, headers)).status).toBe(403)
		}),
	)

	it(
		"does not let another member replace or revoke an installation's credential",
		withHarness(async (harness) => {
			const owner = await harness.enrolled()
			const exit = await registerAs(harness, OTHER_USER, await newDeviceKey())
			expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain(
				"DeviceInstallationInUseError",
			)
			const revoked = await harness.runtime.runPromise(
				Effect.gen(function* () {
					const devices = yield* DeviceCredentialsService
					return yield* devices.revoke(ORG, OTHER_USER, INSTALLATION)
				}),
			)
			expect(revoked).toBe(0)
			expect((await harness.token(owner.key)).status).toBe(200)
		}),
	)

	it(
		"keeps one live credential per installation under concurrent registrations",
		withHarness(async (harness) => {
			const secret = await harness.sessionKey()
			const [firstKey, secondKey] = await Promise.all([newDeviceKey(), newDeviceKey()])
			const results = await Promise.all([
				harness.register(secret, firstKey),
				harness.register(secret, secondKey),
			])
			expect(Arr.every(results, (result) => result.status === 200 || result.status === 409)).toBe(true)
			const live = await harness.sql("select id from device_credentials where revoked_at is null", [])
			expect(live.rows).toHaveLength(1)
			// The index itself refuses a second live row, whatever the code path.
			const row = await harness.sql(
				"select org_id, user_id, installation_id, roles, scopes, created_at, expires_at, hard_expires_at from device_credentials where revoked_at is null",
				[],
			)
			const values = row.rows[0] as Record<string, unknown>
			await expect(
				harness.sql(
					`insert into device_credentials (id, org_id, user_id, installation_id, public_jwk, jkt, roles, scopes, created_at, expires_at, hard_expires_at)
					 values ($1, $2, $3, $4, '{}'::jsonb, $5, $6, $7, $8, $9, $10)`,
					[
						randomUUID(),
						values.org_id,
						values.user_id,
						values.installation_id,
						"other-jkt",
						JSON.stringify(values.roles),
						JSON.stringify(values.scopes),
						values.created_at,
						values.expires_at,
						values.hard_expires_at,
					],
				),
			).rejects.toThrow()
		}),
	)

	it(
		"rejects a non-canonical key spelling at registration and in proofs",
		withHarness(async (harness) => {
			const { secret, key } = await harness.enrolled()
			const fresh = await newDeviceKey()
			const respelled = { ...fresh.jwk, x: nonCanonical(fresh.jwk.x) }
			expect((await harness.register(secret, fresh, { publicJwk: respelled })).status).toBe(400)
			// The registered key, respelled: a different thumbprint for the same point.
			const issued = await harness.token(key, {
				header: { jwk: { ...key.jwk, x: nonCanonical(key.jwk.x) } },
			})
			expect(issued.status).toBe(400)
			expect(issued.body.error.code).toBe("invalid_dpop_proof")
		}),
	)

	it(
		"rejects a proof whose signature segment is not base64url",
		withHarness(async (harness) => {
			const { key } = await harness.enrolled()
			const issued = await harness.token(key, { signatureSuffix: "!" })
			expect(issued.status).toBe(400)
		}),
	)

	it(
		"rejects a proof carrying crit",
		withHarness(async (harness) => {
			const { key } = await harness.enrolled()
			expect((await harness.token(key, { header: { crit: ["exp"] } })).status).toBe(400)
		}),
	)

	it(
		"requires proof of possession of the key being registered",
		withHarness(async (harness) => {
			const secret = await harness.sessionKey()
			const key = await newDeviceKey()
			const missing = await harness.register(secret, key, { prover: null })
			expect(missing.status).toBe(400)
			expect(missing.body.error.code).toBe("invalid_dpop_proof")
			const otherKey = await harness.register(secret, key, { prover: await newDeviceKey() })
			expect(otherKey.status).toBe(400)
			expect(otherKey.body.error.code).toBe("invalid_dpop_proof")
		}),
	)

	it(
		"rejects extra JWK members instead of stripping them",
		withHarness(async (harness) => {
			const secret = await harness.sessionKey()
			const key = await newDeviceKey()
			const registered = await harness.register(secret, key, { publicJwk: { ...key.jwk, d: "secret" } })
			expect(registered.status).toBe(400)
		}),
	)
})

describe("device token rate limits", () => {
	it("limits the token endpoint per client IP before verifying anything", async () => {
		const harness = makeHarness(undefined, (key) => Str.startsWith("v2devip:203.0.113.9")(key))
		try {
			const { key } = await harness.enrolled()
			const dpop = await proof(key, { htm: "POST", htu: `${BASE}/v2/device_tokens` })
			const limited = await harness.send("POST", "/v2/device_tokens", {
				dpop,
				"cf-connecting-ip": "203.0.113.9",
			})
			expect(limited.status).toBe(429)
			// Another address is unaffected, and the limited proof's jti was never spent.
			const allowed = await harness.send("POST", "/v2/device_tokens", {
				dpop,
				"cf-connecting-ip": "198.51.100.4",
			})
			expect(allowed.status).toBe(200)
		} finally {
			await harness.dispose()
		}
	})

	it("rejects a rate-limited DPoP resource request before recording its proof jti", async () => {
		let limitDevice = false
		const harness = makeHarness(undefined, (key) => limitDevice && Str.startsWith("v2dev:")(key))
		try {
			const { key, accessToken } = await harness.enrolled()
			const path = "/v2/widget_summary"
			const dpop = await proof(key, { htm: "GET", htu: `${BASE}${path}`, accessToken })
			const replaysBefore = (await harness.sql("select key from device_proof_replays", [])).rows.length

			limitDevice = true
			const limited = await harness.send("GET", path, {
				authorization: `DPoP ${accessToken}`,
				dpop,
			})
			expect(limited.status).toBe(429)
			expect(limited.body.error.code).toBe("rate_limited")
			const replaysWhileLimited = await harness.sql("select key from device_proof_replays", [])
			expect(replaysWhileLimited.rows).toHaveLength(replaysBefore)

			// Once the limit lifts, the same proof still succeeds because its jti was never spent.
			limitDevice = false
			const allowed = await harness.send("GET", path, {
				authorization: `DPoP ${accessToken}`,
				dpop,
			})
			expect(isAuthorized(allowed.status)).toBe(true)
			const replaysAfter = await harness.sql("select key from device_proof_replays", [])
			expect(replaysAfter.rows).toHaveLength(replaysBefore + 1)
		} finally {
			await harness.dispose()
		}
	})

	it(
		"does not record a proof replay or touch last_used_at when authenticate admit rejects",
		withHarness(async (harness) => {
			const { key, accessToken } = await harness.enrolled()
			await harness.sql("update device_credentials set last_used_at = null", [])
			const replaysBefore = (await harness.sql("select key from device_proof_replays", [])).rows.length
			const path = "/v2/widget_summary"
			const dpop = await proof(key, { htm: "GET", htu: `${BASE}${path}`, accessToken })

			const rejected = await harness.runtime.runPromiseExit(
				Effect.gen(function* () {
					const devices = yield* DeviceCredentialsService
					return yield* devices.authenticate(
						accessToken,
						{ proof: dpop, method: "GET", path },
						() => Effect.fail(V2RateLimited.make(undefined, { retryAfterSeconds: 60 })),
					)
				}),
			)
			expect(Exit.isFailure(rejected)).toBe(true)
			const replaysAfterReject = await harness.sql("select key from device_proof_replays", [])
			expect(replaysAfterReject.rows).toHaveLength(replaysBefore)
			const untouched = await harness.sql(
				"select id from device_credentials where last_used_at is not null",
				[],
			)
			expect(untouched.rows).toHaveLength(0)

			// An admitted call with the same proof succeeds, spends the jti, and updates last_used_at.
			const accepted = await harness.runtime.runPromiseExit(
				Effect.gen(function* () {
					const devices = yield* DeviceCredentialsService
					return yield* devices.authenticate(accessToken, { proof: dpop, method: "GET", path })
				}),
			)
			expect(Exit.isSuccess(accepted)).toBe(true)
			const replaysAfterAccept = await harness.sql("select key from device_proof_replays", [])
			expect(replaysAfterAccept.rows).toHaveLength(replaysBefore + 1)
			const touched = await harness.sql(
				"select id from device_credentials where last_used_at is not null",
				[],
			)
			expect(touched.rows).toHaveLength(1)
		}),
	)
})
