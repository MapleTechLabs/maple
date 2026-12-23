import { at } from "@maple/backend-testing/indexed"
import { assert, describe, it } from "@effect/vitest"
import { Clock, ConfigProvider, Effect, Exit, Layer, Option, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import {
	ApiKeyId,
	ApiKeyNotFoundError,
	DeviceInstallationInUseError,
	OrgId,
	RoleName,
	UserId,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { pinAuthority } from "@maple/backend-core/auth/pinned-authority"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { ApiKeysService } from "./ApiKeysService"
import { useFreshTestDb, executeSql, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"
import { ORG_A, ORG_B, USER_A, USER_B } from "@maple/backend-testing/test-two-orgs"

const freshDb = useFreshTestDb()

const makeConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			MCP_PORT: "3473",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
		}),
	)

const makeLayer = (testDb: TestDb) =>
	ApiKeysService.layer.pipe(
		Layer.provide(testDb.layer),
		Layer.provide(EnvTestLive),
		Layer.provide(makeConfig()),
	)

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)

const countKeys = (testDb: TestDb, orgId: string) =>
	Effect.promise(() =>
		queryFirstRow<{ total: number; active: number }>(
			testDb,
			`select count(*)::int as total, count(*) filter (where revoked = false)::int as active
			 from api_keys where org_id = $1`,
			[orgId],
		),
	)

describe("ApiKeysService.roll", () => {
	it.effect("revokes the old key and issues a new active key inheriting name/kind", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const svc = yield* ApiKeysService
					const orgId = asOrgId("org_a")

					const created = yield* svc.create(orgId, asUserId("user_a"), {
						name: "CI/CD Pipeline",
						description: "deploys",
						kind: "mcp",
					})
					assert.match(created.txid ?? "", /^\d+$/)

					const rolled = yield* svc.roll(orgId, asUserId("user_b"), created.id, {
						createdByEmail: "roller@example.com",
					})

					// New, distinct key that inherits identity but gets a fresh secret/prefix.
					assert.notStrictEqual(rolled.id, created.id)
					assert.strictEqual(rolled.name, created.name)
					assert.strictEqual(rolled.kind, "mcp")
					assert.notStrictEqual(rolled.keyPrefix, created.keyPrefix)
					assert.notStrictEqual(rolled.secret, created.secret)
					assert.strictEqual(rolled.revoked, false)
					assert.strictEqual(rolled.lastUsedAt, null)
					assert.strictEqual(rolled.expiresAt, null)
					assert.match(rolled.txid ?? "", /^\d+$/)

					const { keys } = yield* svc.list(orgId)
					const oldRow = Option.getOrUndefined(Arr.findFirst(keys, (k) => k.id === created.id))
					const newRow = Option.getOrUndefined(Arr.findFirst(keys, (k) => k.id === rolled.id))

					assert.isDefined(oldRow)
					assert.strictEqual(oldRow?.revoked, true)
					assert.isNumber(oldRow?.revokedAt)
					assert.isDefined(newRow)
					assert.strictEqual(newRow?.revoked, false)

					const resolvedNew = yield* svc.resolveByKey(rolled.secret)
					const resolvedOld = yield* svc.resolveByKey(created.secret)
					assert.isTrue(Option.isSome(resolvedNew))
					if (Option.isSome(resolvedNew)) {
						assert.strictEqual(resolvedNew.value.keyId, rolled.id)
						assert.strictEqual(resolvedNew.value.kind, "mcp")
					}
					assert.deepStrictEqual(resolvedOld, Option.none())
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// fails to roll an already-revoked key
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const svc = yield* ApiKeysService
					const orgId = asOrgId("org_a")

					const created = yield* svc.create(orgId, asUserId("user_a"), { name: "temp" })
					yield* svc.revoke(orgId, created.id)

					const exit = yield* Effect.exit(svc.roll(orgId, asUserId("user_a"), created.id, {}))

					assert.isTrue(Exit.isFailure(exit))
					const failure = Option.getOrUndefined(Exit.findErrorOption(exit))
					assert.instanceOf(failure, ApiKeyNotFoundError)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
		}),
	)

	it.effect("refuses to roll an expired key and leaves it untouched", () => {
		const testDb = freshDb()

		return Effect.gen(function* () {
			const svc = yield* ApiKeysService
			const orgId = asOrgId("org_a")
			const created = yield* svc.create(orgId, asUserId("user_a"), {
				name: "expiring",
				expiresInSeconds: 60,
			})
			yield* TestClock.adjust("2 minutes")

			const exit = yield* Effect.exit(svc.roll(orgId, asUserId("user_a"), created.id, {}))

			assert.instanceOf(Option.getOrUndefined(Exit.findErrorOption(exit)), ApiKeyNotFoundError)
			const counts = yield* countKeys(testDb, orgId)
			assert.deepStrictEqual({ total: counts?.total, active: counts?.active }, { total: 1, active: 1 })
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("carries the source key's expiry onto its successor", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const svc = yield* ApiKeysService
					const orgId = asOrgId("org_a")
					const created = yield* svc.create(orgId, asUserId("user_a"), {
						name: "expiring",
						expiresInSeconds: 3600,
					})

					const rolled = yield* svc.roll(orgId, asUserId("user_a"), created.id, {})

					assert.strictEqual(rolled.expiresAt, created.expiresAt)
					const stored = yield* svc.get(orgId, rolled.id)
					assert.strictEqual(stored.expiresAt, created.expiresAt)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// stores no expiry past the ceiling a caller sets, whatever lifetime was asked for
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const svc = yield* ApiKeysService
					const now = yield* Clock.currentTimeMillis
					const ceiling = now + 60_000
					const longer = yield* svc.create(asOrgId("org_a"), asUserId("user_a"), {
						name: "longer",
						expiresInSeconds: 3600,
						expiresAtCeiling: ceiling,
					})
					const unset = yield* svc.create(asOrgId("org_a"), asUserId("user_a"), {
						name: "unset",
						expiresAtCeiling: ceiling,
					})
					const shorter = yield* svc.create(asOrgId("org_a"), asUserId("user_a"), {
						name: "shorter",
						expiresInSeconds: 30,
						expiresAtCeiling: ceiling,
					})
					assert.strictEqual(longer.expiresAt, ceiling)
					assert.strictEqual(unset.expiresAt, ceiling)
					assert.strictEqual(shorter.expiresAt, now + 30_000)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// refuses to roll an MCP OAuth access key or a device key
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const svc = yield* ApiKeysService
					const orgId = asOrgId("org_a")
					const oauth = yield* svc.create(orgId, asUserId("user_a"), {
						name: "oauth access",
						kind: "mcp",
						metadataJson: { source: "maple_mcp_oauth", roles: [], clientId: "c", resource: "r" },
					})
					const device = yield* svc.replaceDeviceKey(orgId, asUserId("user_a"), {
						deviceId: "device-1",
						name: "widget",
						scopes: [],
						expiresInSeconds: 3600,
						pinned: { roles: [] },
					})

					const oauthExit = yield* Effect.exit(svc.roll(orgId, asUserId("user_a"), oauth.id, {}))
					const deviceExit = yield* Effect.exit(svc.roll(orgId, asUserId("user_a"), device.id, {}))

					assert.instanceOf(
						Option.getOrUndefined(Exit.findErrorOption(oauthExit)),
						ApiKeyNotFoundError,
					)
					assert.instanceOf(
						Option.getOrUndefined(Exit.findErrorOption(deviceExit)),
						ApiKeyNotFoundError,
					)
					const counts = yield* countKeys(testDb, orgId)
					assert.deepStrictEqual(
						{ total: counts?.total, active: counts?.active },
						{ total: 2, active: 2 },
					)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
		}),
	)

	it.effect("still revokes an expired key", () => {
		const testDb = freshDb()

		return Effect.gen(function* () {
			const svc = yield* ApiKeysService
			const orgId = asOrgId("org_a")
			const created = yield* svc.create(orgId, asUserId("user_a"), {
				name: "expiring",
				expiresInSeconds: 60,
			})
			yield* TestClock.adjust("2 minutes")

			const revoked = yield* svc.revoke(orgId, created.id)

			assert.strictEqual(revoked.revoked, true)
			assert.isNumber(revoked.revokedAt)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	/**
	 * Both concurrency barriers live in one place: the conditional
	 * `UPDATE … WHERE revoked = false` that opens the roll transaction. Each caller
	 * reads the key as live before anyone writes (the reads interleave on the
	 * async boundary), so without that predicate every caller would go on to
	 * insert a successor — two live keys from one roll/roll race, and a live
	 * successor for a key a concurrent revoke had already retired.
	 */
	it.effect("concurrency barriers", () =>
		Effect.gen(function* () {
			{
				// roll vs roll: only one successor is ever created
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const svc = yield* ApiKeysService
					const orgId = asOrgId("org_roll_race")
					const created = yield* svc.create(orgId, asUserId("user_a"), { name: "contended" })

					const exits = yield* Effect.all(
						[
							Effect.exit(svc.roll(orgId, asUserId("user_a"), created.id, {})),
							Effect.exit(svc.roll(orgId, asUserId("user_b"), created.id, {})),
						],
						{ concurrency: 2 },
					)

					const succeeded = Arr.filter(exits, Exit.isSuccess)
					assert.strictEqual(succeeded.length, 1, "exactly one roll may win the source row")
					const losers = Arr.filter(exits, Exit.isFailure)
					assert.strictEqual(losers.length, 1)
					assert.instanceOf(
						Option.getOrUndefined(Exit.findErrorOption(at(losers, 0))),
						ApiKeyNotFoundError,
					)

					const counts = yield* countKeys(testDb, orgId)
					assert.deepStrictEqual(
						{ total: counts?.total, active: counts?.active },
						{ total: 2, active: 1 },
						"one successor, and the source is revoked",
					)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// revoke vs roll: a revoked key never gets a successor
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const svc = yield* ApiKeysService
					const orgId = asOrgId("org_revoke_race")
					const created = yield* svc.create(orgId, asUserId("user_a"), { name: "contended" })

					const [revoked, rollExit] = yield* Effect.all(
						[
							svc.revoke(orgId, created.id),
							Effect.exit(svc.roll(orgId, asUserId("user_b"), created.id, {})),
						],
						{ concurrency: 2 },
					)

					assert.strictEqual(revoked.revoked, true)
					assert.isTrue(Exit.isFailure(rollExit), "the roll must lose to the committed revoke")
					assert.instanceOf(
						Option.getOrUndefined(Exit.findErrorOption(rollExit)),
						ApiKeyNotFoundError,
					)

					const counts = yield* countKeys(testDb, orgId)
					assert.deepStrictEqual(
						{ total: counts?.total, active: counts?.active },
						{ total: 1, active: 0 },
						"no successor row exists for the revoked key",
					)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
		}),
	)

	it.effect("returns a reconciliation txid when revoking", () => {
		const testDb = freshDb()

		return Effect.gen(function* () {
			const svc = yield* ApiKeysService
			const orgId = asOrgId("org_a")
			const created = yield* svc.create(orgId, asUserId("user_a"), { name: "temp" })

			const revoked = yield* svc.revoke(orgId, created.id)

			assert.strictEqual(revoked.revoked, true)
			assert.match(revoked.txid ?? "", /^\d+$/)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
})

/**
 * `api_keys` is Electric-synced and carries `last_used_at` in the browser shape, so an
 * unconditional touch per request replicates a full row out of PlanetScale on every
 * authenticated call. Both gates are asserted here because they cover different failure
 * modes: the memo handles a warm isolate, the SQL predicate handles a cold one. Losing
 * either silently restores per-request WAL traffic — invisible until the egress bill.
 */
describe("ApiKeysService.touchLastUsed", () => {
	const readLastUsed = (testDb: TestDb, keyId: string) =>
		Effect.promise(() =>
			queryFirstRow<{ lastUsedAt: Date | null }>(
				testDb,
				`select last_used_at as "lastUsedAt" from api_keys where id = $1`,
				[keyId],
			),
		)

	it.effect("skips the write within the heartbeat window, on a warm and a cold isolate", () => {
		const testDb = freshDb()

		return Effect.gen(function* () {
			const svc = yield* ApiKeysService
			const orgId = asOrgId("org_touch")
			const created = yield* svc.create(orgId, asUserId("user_touch"), {
				name: "hot path",
				kind: "mcp",
			})

			// Driven directly rather than through `resolveByBearer` so the assertions
			// stay on the memo and the SQL gate, not on key resolution.
			yield* svc.touchLastUsed(created.id)
			const afterFirst = yield* readLastUsed(testDb, created.id)
			assert.isOk(afterFirst?.lastUsedAt, "the first touch stamps last_used_at")

			// Warm isolate: clear the column behind the service's back. A second touch on
			// the same instance must not rewrite it — the memo should short-circuit
			// before the query is ever issued.
			yield* Effect.promise(() =>
				executeSql(testDb, `update api_keys set last_used_at = null where id = $1`, [created.id]),
			)
			yield* svc.touchLastUsed(created.id)
			const afterMemoized = yield* readLastUsed(testDb, created.id)
			assert.isNull(afterMemoized?.lastUsedAt ?? null, "memo suppresses the second write")

			// Cold isolate: a fresh service instance over the same database has an empty
			// memo, so the round trip happens — but the SQL predicate must make it a
			// zero-row UPDATE while the stored stamp is inside the heartbeat window.
			const stamped = yield* Effect.promise(() =>
				queryFirstRow<{ lastUsedAt: Date }>(
					testDb,
					`update api_keys set last_used_at = now() where id = $1 returning last_used_at as "lastUsedAt"`,
					[created.id],
				),
			)
			yield* Effect.gen(function* () {
				const coldSvc = yield* ApiKeysService
				yield* coldSvc.touchLastUsed(created.id)
			}).pipe(Effect.provide(makeLayer(testDb)))

			const afterCold = yield* readLastUsed(testDb, created.id)
			assert.strictEqual(
				afterCold?.lastUsedAt?.getTime(),
				stamped?.lastUsedAt.getTime(),
				"SQL gate makes the cold-isolate touch a zero-row update",
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
})

/**
 * Key ids are global UUIDs, so the `org_id` predicate is the only thing standing
 * between one org and another's keys. Each case acts as org B on org A's key and
 * then proves A's key still authenticates, unrevoked, with no successor.
 */
describe("ApiKeysService.hasUsedKeyOfKind", () => {
	it.effect("an agent stays connected after its hour-long token expires, until the key is revoked", () => {
		const testDb = freshDb()

		return Effect.gen(function* () {
			const svc = yield* ApiKeysService
			const orgId = asOrgId("org_agent")
			const userId = asUserId("user_agent")
			const created = yield* svc.create(orgId, userId, {
				name: "Claude Code",
				kind: "mcp",
				expiresInSeconds: 3600,
			})
			assert.isFalse(yield* svc.hasUsedKeyOfKind(orgId, "mcp"), "a key nobody used is no connection")

			yield* svc.touchLastUsed(created.id)
			yield* TestClock.adjust("2 hours")
			assert.isTrue(yield* svc.hasUsedKeyOfKind(orgId, "mcp"))
			assert.isFalse(yield* svc.hasUsedKeyOfKind(orgId, "standard"))

			yield* svc.revoke(orgId, created.id)
			assert.isFalse(yield* svc.hasUsedKeyOfKind(orgId, "mcp"))
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
})

describe("ApiKeysService across orgs", () => {
	const expectNotFound = <A, E>(exit: Exit.Exit<A, E>) => {
		assert.isTrue(Exit.isFailure(exit))
		assert.instanceOf(Option.getOrUndefined(Exit.findErrorOption(exit)), ApiKeyNotFoundError)
	}

	const seedBoth = Effect.gen(function* () {
		const svc = yield* ApiKeysService
		const keyA = yield* svc.create(ORG_A, USER_A, { name: "a-key" })
		const keyB = yield* svc.create(ORG_B, USER_B, { name: "b-key" })
		return { keyA, keyB }
	})

	// The org's only key is still live, still authenticates, and still as that org.
	const assertUntouched = (key: { readonly id: ApiKeyId; readonly secret: string }, orgId: OrgId) =>
		Effect.gen(function* () {
			const svc = yield* ApiKeysService
			const resolved = yield* svc.resolveByKey(key.secret)
			assert.deepStrictEqual(
				Option.map(resolved, (value) => [value.orgId, value.keyId]),
				Option.some([orgId, key.id]),
			)
			const { keys } = yield* svc.list(orgId)
			assert.deepStrictEqual(
				Arr.map(keys, (listed) => [listed.id, listed.revoked]),
				[[key.id, false]],
			)
		})

	it.effect("cannot roll another org's key and cannot revoke or read another org's key", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const svc = yield* ApiKeysService
					const { keyA, keyB } = yield* seedBoth

					expectNotFound(yield* Effect.exit(svc.roll(ORG_B, USER_B, keyA.id, {})))

					yield* assertUntouched(keyA, ORG_A)
					yield* assertUntouched(keyB, ORG_B)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}

			{
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const svc = yield* ApiKeysService
					const { keyA, keyB } = yield* seedBoth

					expectNotFound(yield* Effect.exit(svc.revoke(ORG_B, keyA.id)))
					expectNotFound(yield* Effect.exit(svc.get(ORG_B, keyA.id)))

					yield* assertUntouched(keyA, ORG_A)
					yield* assertUntouched(keyB, ORG_B)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
		}),
	)
})

describe("ApiKeysService.resolveByKey pinned authority", () => {
	const customRole = Schema.decodeSync(RoleName)(Policy.CUSTOM_ROLE_CLERK_KEY)

	it.effect("resolves a custom-role key with the permissions pinned at mint", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const svc = yield* ApiKeysService
					const pinned = pinAuthority({
						roles: [customRole],
						permissions: ["telemetry:read", "alerts:manage"],
					})
					const created = yield* svc.create(asOrgId("org_a"), asUserId("user_a"), {
						name: "custom mcp",
						kind: "mcp",
						metadataJson: { source: "maple_mcp", ...pinned },
					})

					const resolved = yield* svc.resolveByKey(created.secret)

					assert.isTrue(Option.isSome(resolved))
					if (Option.isSome(resolved)) {
						assert.deepStrictEqual(resolved.value.roles, [customRole])
						assert.sameMembers(
							[...resolved.value.permissions],
							["telemetry:read", "alerts:manage"],
						)
					}
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// gives a custom-role key without pinned codes nothing, and an unpinned key everything
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const svc = yield* ApiKeysService
					const bare = yield* svc.create(asOrgId("org_a"), asUserId("user_a"), {
						name: "custom without codes",
						kind: "mcp",
						metadataJson: { source: "maple_mcp", roles: [customRole] },
					})
					const unpinned = yield* svc.create(asOrgId("org_a"), asUserId("user_a"), {
						name: "automation",
					})

					const bareResolved = yield* svc.resolveByKey(bare.secret)
					const unpinnedResolved = yield* svc.resolveByKey(unpinned.secret)

					assert.deepStrictEqual(
						Option.map(bareResolved, (key) => key.permissions),
						Option.some([]),
					)
					assert.deepStrictEqual(
						Option.map(unpinnedResolved, (key) => key.permissions),
						Option.some(Policy.allPermissions),
					)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// preserves pinned namespaces on a namespace-scoped custom-role key
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const svc = yield* ApiKeysService
					const pinned = pinAuthority({
						roles: [customRole],
						permissions: [Policy.SCOPED_READ],
						namespaces: ["payments", "checkout", "payments"],
					})
					const created = yield* svc.create(asOrgId("org_a"), asUserId("user_a"), {
						name: "scoped custom",
						kind: "standard",
						scopes: ["traces:read"],
						metadataJson: { source: "maple_api_key", ...pinned },
					})

					const resolved = yield* svc.resolveByKey(created.secret)

					assert.isTrue(Option.isSome(resolved))
					if (Option.isSome(resolved)) {
						assert.deepStrictEqual(resolved.value.namespaces, ["checkout", "payments"])
					}
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
		}),
	)
})

describe("ApiKeysService device key ownership", () => {
	it.effect("scopes device key replacement and revocation to the owning user", () => {
		const testDb = freshDb()

		return Effect.gen(function* () {
			const svc = yield* ApiKeysService
			const first = yield* svc.replaceDeviceKey(ORG_A, USER_A, {
				deviceId: "install-1",
				name: "Home Screen widgets",
				scopes: ["widget_summary:read"],
				expiresInSeconds: 60,
				pinned: { roles: [] },
			})

			// Another user cannot overwrite a live credential for the same installation.
			const conflict = yield* Effect.exit(
				svc.replaceDeviceKey(ORG_A, USER_B, {
					deviceId: "install-1",
					name: "Home Screen widgets",
					scopes: ["widget_summary:read"],
					expiresInSeconds: 60,
					pinned: { roles: [] },
				}),
			)
			assert.instanceOf(
				Option.getOrUndefined(Exit.findErrorOption(conflict)),
				DeviceInstallationInUseError,
			)

			// Another user's revoke touches nothing.
			assert.strictEqual(yield* svc.revokeDeviceKeys(ORG_A, USER_B, "install-1"), 0)
			assert.isTrue(Option.isSome(yield* svc.resolveByKey(first.secret)))

			// Once expired, another user may claim the installation.
			yield* TestClock.adjust("2 minutes")
			const claimed = yield* svc.replaceDeviceKey(ORG_A, USER_B, {
				deviceId: "install-1",
				name: "Home Screen widgets",
				scopes: ["widget_summary:read"],
				expiresInSeconds: 3600,
				pinned: { roles: [] },
			})
			assert.isTrue(Option.isSome(yield* svc.resolveByKey(claimed.secret)))
			assert.strictEqual(yield* svc.revokeDeviceKeys(ORG_A, USER_B, "install-1"), 1)
			assert.isTrue(Option.isNone(yield* svc.resolveByKey(claimed.secret)))
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("getManageable hides device and MCP OAuth keys behind ApiKeyNotFoundError", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const svc = yield* ApiKeysService
			const standard = yield* svc.create(ORG_A, USER_A, { name: "standard-key" })
			const device = yield* svc.replaceDeviceKey(ORG_A, USER_A, {
				deviceId: "install-hidden",
				name: "Home Screen widgets",
				scopes: ["widget_summary:read"],
				expiresInSeconds: 3600,
				pinned: { roles: [] },
			})
			const mcpOAuth = yield* svc.create(ORG_A, USER_A, {
				name: "Claude OAuth",
				kind: "mcp",
				scopes: ["mcp:tools"],
				metadataJson: {
					source: "maple_mcp_oauth",
					roles: ["org:member"],
					clientId: "client_1",
					resource: "https://api.example.com/mcp",
				},
			})

			const found = yield* svc.getManageable(ORG_A, standard.id)
			assert.strictEqual(found.id, standard.id)

			const deviceExit = yield* Effect.exit(svc.getManageable(ORG_A, device.id))
			assert.isTrue(Exit.isFailure(deviceExit))
			assert.instanceOf(Option.getOrUndefined(Exit.findErrorOption(deviceExit)), ApiKeyNotFoundError)

			const oauthExit = yield* Effect.exit(svc.getManageable(ORG_A, mcpOAuth.id))
			assert.isTrue(Exit.isFailure(oauthExit))
			assert.instanceOf(Option.getOrUndefined(Exit.findErrorOption(oauthExit)), ApiKeyNotFoundError)

			// Internal get still resolves both rows for caller checks and revocation.
			assert.strictEqual((yield* svc.get(ORG_A, device.id)).id, device.id)
			assert.strictEqual((yield* svc.get(ORG_A, mcpOAuth.id)).id, mcpOAuth.id)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
})
