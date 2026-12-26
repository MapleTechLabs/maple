import { createHash } from "node:crypto"
import { describe, expect, it } from "@effect/vitest"
import { OrgId, RoleName, UserId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import {
	Array as Arr,
	ConfigProvider,
	Effect,
	Exit,
	Layer,
	Option,
	Schema,
	String as Str,
	DateTime,
} from "effect"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { useFreshTestDb, executeSql, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { OnboardingAgentRunService } from "@maple/backend-core/onboarding/OnboardingAgentRunService"
import { CliDeviceAuthService } from "./CliDeviceAuthService"

const freshDb = useFreshTestDb()

const config = (overrides: Record<string, string> = {}) =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_APP_BASE_URL: "https://app.example.com",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			...overrides,
		}),
	)

const makeLayer = (testDb: TestDb, overrides: Record<string, string> = {}) => {
	const base = Layer.mergeAll(testDb.layer, EnvTestLive.pipe(Layer.provide(config(overrides))))
	const apiKeys = ApiKeysService.layer.pipe(Layer.provide(base))
	const runs = OnboardingAgentRunService.layer.pipe(Layer.provide(base))
	return CliDeviceAuthService.layer.pipe(
		Layer.provideMerge(Layer.merge(apiKeys, runs)),
		Layer.provide(base),
	)
}

/** A handoff as the start route makes it: the code, then the run it hands to the agent. */
const startHandoff = Effect.gen(function* () {
	const auth = yield* CliDeviceAuthService
	const handoff = yield* auth.createHandoff(
		{
			orgId,
			userId,
			roles: [memberRole],
			permissions: memberGrants,
			userEmail: null,
		},
		"onboarding",
	)
	yield* (yield* OnboardingAgentRunService).start({ orgId, userId }, handoff.codeHash)
	return handoff
})

const orgId = Schema.decodeSync(OrgId)("org_cli")
const userId = Schema.decodeSync(UserId)("user_cli")
const memberRole = Schema.decodeSync(RoleName)("org:member")
const memberGrants = Policy.grantsOf([memberRole])

describe("CliDeviceAuthService", () => {
	it.effect("mints a CLI key with a bounded lifetime rather than a permanent one", () =>
		Effect.gen(function* () {
			{
				const db = freshDb()
				yield* Effect.gen(function* () {
					const auth = yield* CliDeviceAuthService
					const started = yield* auth.start("Maple CLI on laptop", "127.0.0.1")
					yield* auth.approve(started.userCode, {
						orgId,
						userId,
						roles: [memberRole],
						permissions: memberGrants,
						userEmail: null,
					})
					yield* auth.poll(started.deviceCode)

					const row = yield* Effect.promise(() =>
						queryFirstRow<{ expires_at: string | null; kind: string }>(
							db,
							"select expires_at, kind from api_keys",
						),
					)
					expect(row?.kind).toBe("standard")
					expect(row?.expires_at).not.toBe(null)
					const ninetyDays = 90 * 24 * 60 * 60 * 1000
					const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
					expect(DateTime.toEpochMillis(DateTime.makeUnsafe(row!.expires_at!)) - now).toBe(
						ninetyDays,
					)
				}).pipe(Effect.provide(makeLayer(db)))
			}
			{
				// runs an idempotent browser approval flow and preserves roles
				const db = freshDb()
				yield* Effect.gen(function* () {
					const auth = yield* CliDeviceAuthService
					const apiKeys = yield* ApiKeysService
					const started = yield* auth.start("Maple CLI on laptop", "127.0.0.1")
					expect(started.userCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
					const complete = new URL(started.verificationUriComplete)
					expect(complete.searchParams.get("user_code")).toBe(started.userCode)
					expect(complete.searchParams.get("region")).toBe("us")
					expect(new URL(started.verificationUri).searchParams.get("region")).toBe("us")

					const pending = yield* auth.poll(started.deviceCode)
					expect(pending.status).toBe("pending")
					const inspected = yield* auth.inspect(Str.toLowerCase(started.userCode))
					expect(inspected.deviceName).toBe("Maple CLI on laptop")

					yield* auth.approve(started.userCode, {
						orgId,
						userId,
						roles: [memberRole],
						permissions: Policy.grantsOf([memberRole]),
						userEmail: "member@example.com",
					})
					const [first, second] = yield* Effect.all(
						[auth.poll(started.deviceCode), auth.poll(started.deviceCode)],
						{ concurrency: 2 },
					)
					expect(first.status).toBe("complete")
					expect(second.status).toBe("complete")
					if (first.status !== "complete" || second.status !== "complete") return
					expect(second.token).toBe(first.token)

					const resolved = yield* apiKeys.resolveByKey(first.token)
					expect(Option.isSome(resolved)).toBe(true)
					if (Option.isSome(resolved)) {
						expect(resolved.value.cliManaged).toBe(true)
						expect(resolved.value.roles).toEqual([memberRole])
					}
				}).pipe(Effect.provide(makeLayer(db)))
			}
			{
				// names the issuing region in the link, since only that region can approve the code
				const db = freshDb()
				yield* Effect.gen(function* () {
					const started = yield* (yield* CliDeviceAuthService).start(
						"Maple CLI on laptop",
						"127.0.0.1",
					)
					const complete = new URL(started.verificationUriComplete)
					expect(complete.origin).toBe("https://app.eu.example.com")
					expect(complete.searchParams.get("region")).toBe("eu")
					expect(complete.searchParams.get("user_code")).toBe(started.userCode)
				}).pipe(
					Effect.provide(
						makeLayer(db, {
							MAPLE_REGION: "eu",
							MAPLE_APP_BASE_URL: "https://app.eu.example.com/",
						}),
					),
				)
			}
			{
				// signs a CLI in with a handoff code the signed-in person approved in advance
				const db = freshDb()
				yield* Effect.gen(function* () {
					const auth = yield* CliDeviceAuthService
					const apiKeys = yield* ApiKeysService
					const handoff = yield* startHandoff
					expect(Str.startsWith("maple_ho_")(handoff.code)).toBe(true)

					const polled = yield* auth.poll(handoff.code)
					expect(polled.status).toBe("complete")
					if (polled.status !== "complete") return
					expect(polled.orgId).toBe(orgId)
					const resolved = yield* apiKeys.resolveByKey(polled.token)
					expect(Option.map(resolved, (key) => key.roles)).toEqual(Option.some([memberRole]))

					// Once claimed, the code is spent: a copy left in a transcript signs nothing in.
					const replayed = yield* auth.poll(handoff.code)
					expect(replayed.status).toBe("expired")

					// A guessed code next to a real one signs nothing in.
					const guessed = yield* auth.poll(`${handoff.code}x`)
					expect(guessed.status).toBe("expired")
				}).pipe(Effect.provide(makeLayer(db)))
			}
		}),
	)

	it.effect("a code whose run was replaced or never saved signs nothing in", () =>
		Effect.gen(function* () {
			{
				const db = freshDb()
				yield* Effect.gen(function* () {
					const auth = yield* CliDeviceAuthService
					const replaced = yield* startHandoff
					// Copying the prompt again replaces the run the first code was for.
					yield* startHandoff
					expect((yield* auth.poll(replaced.code)).status).toBe("expired")
					const orphan = yield* auth.createHandoff(
						{
							orgId,
							userId,
							roles: [memberRole],
							permissions: memberGrants,
							userEmail: null,
						},
						"onboarding",
					)
					expect((yield* auth.poll(orphan.code)).status).toBe("expired")
					// The refused claims rolled back: neither code holds a key.
					const keys = yield* Effect.promise(() =>
						queryFirstRow<{ count: number }>(
							db,
							"select count(*)::int as count from cli_device_authorizations where api_key_id is not null",
						),
					)
					expect(keys?.count).toBe(0)
				}).pipe(Effect.provide(makeLayer(db)))
			}
			{
				// two concurrent claims of one handoff code sign in exactly one CLI
				const db = freshDb()
				yield* Effect.gen(function* () {
					const auth = yield* CliDeviceAuthService
					const handoff = yield* startHandoff
					const claims = yield* Effect.all([auth.poll(handoff.code), auth.poll(handoff.code)], {
						concurrency: 2,
					})
					expect(Arr.filter(claims, (claim) => claim.status === "complete").length).toBe(1)
				}).pipe(Effect.provide(makeLayer(db)))
			}
			{
				// returns denied and expired terminal states without creating credentials
				const db = freshDb()
				yield* Effect.gen(function* () {
					const auth = yield* CliDeviceAuthService
					const denied = yield* auth.start("Maple CLI", "127.0.0.1")
					yield* auth.deny(denied.userCode)
					expect((yield* auth.poll(denied.deviceCode)).status).toBe("denied")

					const expired = yield* auth.start("Maple CLI", "127.0.0.2")
					yield* Effect.promise(() =>
						executeSql(
							db,
							"UPDATE cli_device_authorizations SET expires_at = '1969-01-01T00:00:00Z'",
						),
					)
					expect((yield* auth.poll(expired.deviceCode)).status).toBe("expired")
				}).pipe(Effect.provide(makeLayer(db)))
			}
			{
				// refuses device and user codes planted in the database without the lookup key
				const db = freshDb()
				yield* Effect.gen(function* () {
					const auth = yield* CliDeviceAuthService
					const started = yield* auth.start("Maple CLI", "127.0.0.1")
					expect((yield* auth.poll(started.deviceCode)).status).toBe("pending")

					const plainSha256 = (value: string) => createHash("sha256").update(value).digest("hex")
					const plantedDevice = "attacker-chosen-device-code"
					const plantedUser = "ABCDEFGH"
					yield* Effect.promise(() =>
						executeSql(
							db,
							"UPDATE cli_device_authorizations SET device_code_hash = $1, user_code_hash = $2",
							[plainSha256(plantedDevice), plainSha256(plantedUser)],
						),
					)
					expect((yield* auth.poll(plantedDevice)).status).toBe("expired")
					expect(
						Exit.isFailure(
							yield* auth
								.approve(plantedUser, {
									orgId,
									userId,
									roles: [memberRole],
									permissions: memberGrants,
									userEmail: null,
								})
								.pipe(Effect.exit),
						),
					).toBe(true)
				}).pipe(Effect.provide(makeLayer(db)))
			}
		}),
	)
})
