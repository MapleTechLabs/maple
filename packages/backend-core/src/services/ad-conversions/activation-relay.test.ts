import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest"
import { vi } from "vitest"
import { Array as Arr, ConfigProvider, Effect, Fiber, Layer, Schema, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { OrgId, UserId } from "@maple/domain/http"
import type { MapleRegion } from "@maple/domain/organization-regions"
import { Env } from "@maple/backend-platform/Env"
import { testEnvConfig } from "@maple/backend-testing/env-test-support"
import { cleanupTestDbs, createTestDb, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"
import { OnboardingService } from "@maple/backend-core/org/OnboardingService"
import { ProductEventsService } from "@maple/backend-core/product-events/ProductEventsService"
import { AdConversionsService } from "./AdConversionsService"

interface FakeUser {
	readonly unsafe_metadata: object
	readonly private_metadata: object
}

const decodeMetadataWrite = Schema.decodeUnknownSync(
	Schema.Struct({ private_metadata: Schema.Record(Schema.String, Schema.Unknown) }),
)

// The one Clerk instance both regions share, faked before any import captures `fetch`.
const clerk = vi.hoisted(() => {
	const state = {
		users: new Map<string, FakeUser>(),
		mode: "up" as "up" | "down" | "hanging",
		/** The body of every user metadata write, in order. */
		writes: [] as Array<unknown>,
		onHang: () => {},
	}
	const answer = (id: string, user: FakeUser) => ({
		object: "user",
		id,
		external_id: null,
		primary_email_address_id: null,
		primary_phone_number_id: null,
		primary_web3_wallet_id: null,
		username: null,
		first_name: null,
		last_name: null,
		has_image: false,
		public_metadata: {},
		...user,
		email_addresses: [],
		phone_numbers: [],
		web3_wallets: [],
		passkeys: [],
		password_enabled: false,
		two_factor_enabled: false,
		totp_enabled: false,
		backup_code_enabled: false,
		mfa_enabled_at: null,
		mfa_disabled_at: null,
		external_accounts: [],
		saml_accounts: [],
		enterprise_accounts: [],
		last_sign_in_at: null,
		banned: false,
		locked: false,
		lockout_expires_in_seconds: null,
		verification_attempts_remaining: null,
		updated_at: 0,
		created_at: 1_763_913_600_000,
		delete_self_enabled: true,
		create_organization_enabled: true,
		last_active_at: null,
		legal_accepted_at: null,
	})
	globalThis.fetch = async (input, init) => {
		const request = input instanceof Request ? input : new Request(String(input), init)
		const url = new URL(request.url)
		if (state.mode === "down") return Response.json({ errors: [] }, { status: 503 })
		if (state.mode === "hanging") {
			state.onHang()
			return new Promise<Response>(() => {})
		}
		if (request.method === "GET" && url.pathname === "/v1/users") {
			const asked = url.searchParams.getAll("user_id")
			return Response.json(
				Arr.flatMap([...state.users], ([id, user]) => (asked.includes(id) ? [answer(id, user)] : [])),
			)
		}
		const id = Str.split("/")(url.pathname)[3] ?? ""
		const user = state.users.get(id)
		if (user === undefined) {
			return Response.json({ errors: [{ code: "resource_not_found" }] }, { status: 404 })
		}
		if (request.method !== "PATCH") return Response.json(answer(id, user))
		const body = decodeMetadataWrite(await request.json())
		state.writes.push(body)
		const written = { ...user, private_metadata: { ...user.private_metadata, ...body.private_metadata } }
		state.users.set(id, written)
		return Response.json(answer(id, written))
	}
	return state
})

const DAY = 86_400_000
const NOW = 1_764_000_000_000
const SIGNED_UP = NOW - DAY
const FIRST_DATA = NOW - DAY / 2
const ADA = Schema.decodeSync(UserId)("user_ada")
const ORG = Schema.decodeSync(OrgId)("org_ada")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_ada_2")
const CLICK = { type: "gclid", id: "click_ada", clickTime: SIGNED_UP } as const

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))
beforeEach(() => {
	clerk.users = new Map([[ADA, { unsafe_metadata: { adClick: CLICK }, private_metadata: {} }]])
	clerk.mode = "up"
	clerk.writes = []
})

/** One region's instance: its own database, the shared Clerk, and the product events it sent. */
const makeRegion = (region: MapleRegion) => {
	const testDb = createTestDb(trackedDbs)
	const events: Array<string> = []
	const layer = Layer.mergeAll(AdConversionsService.layer, OnboardingService.layer).pipe(
		Layer.provide(
			Layer.succeed(ProductEventsService, {
				enabled: true,
				track: (event) => Effect.sync(() => void events.push(event.name)),
				trackAll: () => Effect.void,
			}),
		),
		Layer.provide(testDb.layer),
		Layer.provide(
			Env.layer.pipe(
				Layer.provide(
					ConfigProvider.layer(
						ConfigProvider.fromUnknown(
							testEnvConfig({
								MAPLE_REGION: region,
								MAPLE_AUTH_MODE: "clerk",
								CLERK_SECRET_KEY: "sk_test_relay",
								TINYBIRD_SIGNING_KEY: "test-signing-key",
								TINYBIRD_WORKSPACE_ID: "test-workspace",
							}),
						),
					),
				),
			),
		),
	)
	const firstData = (at = FIRST_DATA, orgId = ORG) =>
		Effect.gen(function* () {
			yield* TestClock.setTime(at)
			return yield* OnboardingService.use((onboarding) =>
				onboarding.recordFirstDataReceived(
					orgId,
					Effect.succeed(SIGNED_UP),
					{ signals: ["traces"], firstSeenMs: null, windowStartMs: SIGNED_UP },
					ADA,
				),
			)
		}).pipe(Effect.provide(layer))
	const ads = <A, E>(use: (ads: AdConversionsService["Service"]) => Effect.Effect<A, E>) =>
		AdConversionsService.use(use).pipe(Effect.provide(layer))
	return {
		testDb,
		events,
		firstData,
		signUp: ads((service) => service.recordSignup(ADA, CLICK, SIGNED_UP)),
		forget: ads((service) => service.forgetUser(ADA)),
		exported: ads((service) => service.listForExport(NOW)).pipe(
			Effect.map(Arr.map((row) => `${row.conversion} ${row.clickId} ${row.convertedAt}`)),
		),
	}
}

const SIGNUP_ROW = `signup click_ada ${SIGNED_UP}`
const ACTIVATED_ROW = `activated click_ada ${FIRST_DATA}`

describe("an activation in another region", () => {
	it.effect.each(["sign-up first", "first data first"] as const)("reaches the export: %s", (order) =>
		Effect.gen(function* () {
			const [us, eu] = [makeRegion("us"), makeRegion("eu")]
			if (order === "sign-up first") yield* us.signUp
			yield* eu.firstData()
			if (order === "first data first") yield* us.signUp
			assert.deepStrictEqual(yield* us.exported, [SIGNUP_ROW, ACTIVATED_ROW])
			// The other region stores no conversion, and only the time went through Clerk.
			const stored = yield* Effect.promise(() =>
				queryFirstRow<{ rows: number }>(
					eu.testDb,
					"SELECT count(*)::int AS rows FROM ad_conversions",
					[],
				),
			)
			assert.strictEqual(stored?.rows, 0)
			assert.deepStrictEqual(clerk.writes, [{ private_metadata: { adActivatedAt: FIRST_DATA } }])
		}),
	)

	it.effect("counts once with repeated webhooks, exports and organisations", () =>
		Effect.gen(function* () {
			const [us, eu] = [makeRegion("us"), makeRegion("eu")]
			yield* us.signUp
			yield* eu.firstData()
			yield* us.exported
			yield* eu.firstData(FIRST_DATA + 1000, OTHER_ORG)
			yield* us.firstData(FIRST_DATA + 2000)
			yield* us.signUp
			assert.deepStrictEqual(yield* us.exported, [SIGNUP_ROW, ACTIVATED_ROW])
			assert.lengthOf(clerk.writes, 1)
		}),
	)

	it.effect("counts once when the default region activated the person first", () =>
		Effect.gen(function* () {
			const [us, eu] = [makeRegion("us"), makeRegion("eu")]
			yield* us.signUp
			yield* us.firstData()
			yield* eu.firstData(FIRST_DATA + 1000)
			assert.deepStrictEqual(yield* us.exported, [SIGNUP_ROW, ACTIVATED_ROW])
		}),
	)

	it.effect("stays out of the export once the person is deleted", () =>
		Effect.gen(function* () {
			const [us, eu] = [makeRegion("us"), makeRegion("eu")]
			yield* us.signUp
			yield* eu.firstData()
			yield* Effect.all([us.forget, eu.forget])
			yield* us.signUp
			assert.deepStrictEqual(yield* us.exported, [])
			clerk.users.delete(ADA)
			assert.isTrue(yield* eu.firstData(NOW, OTHER_ORG))
			assert.deepStrictEqual(yield* us.exported, [])
		}),
	)

	it.effect("writes nothing about a person no ad brought", () =>
		Effect.gen(function* () {
			clerk.users.set(ADA, { unsafe_metadata: {}, private_metadata: {} })
			assert.isTrue(yield* makeRegion("eu").firstData())
			assert.deepStrictEqual(clerk.writes, [])
		}),
	)

	it.effect("exports what is stored while Clerk is down, and the activation next time", () =>
		Effect.gen(function* () {
			const [us, eu] = [makeRegion("us"), makeRegion("eu")]
			yield* us.signUp
			yield* eu.firstData()
			clerk.mode = "down"
			assert.deepStrictEqual(yield* us.exported, [SIGNUP_ROW])
			clerk.mode = "up"
			assert.deepStrictEqual(yield* us.exported, [SIGNUP_ROW, ACTIVATED_ROW])
		}),
	)

	it.effect("keeps the first-data stamp and its event when Clerk is down", () =>
		Effect.gen(function* () {
			const eu = makeRegion("eu")
			clerk.mode = "down"
			assert.isTrue(yield* eu.firstData())
			assert.isFalse(yield* eu.firstData())
			assert.deepStrictEqual(eu.events, ["first_data_received"])
		}),
	)

	it.effect("waits at most ten seconds for Clerk after first data", () =>
		Effect.gen(function* () {
			const eu = makeRegion("eu")
			clerk.mode = "hanging"
			const asked = new Promise<void>((resolve) => {
				clerk.onHang = resolve
			})
			const running = yield* Effect.forkChild(eu.firstData())
			yield* Effect.promise(() => asked)
			yield* TestClock.adjust("10 seconds")
			assert.isTrue(yield* Fiber.join(running))
			assert.deepStrictEqual(eu.events, ["first_data_received"])
		}),
	)
})
