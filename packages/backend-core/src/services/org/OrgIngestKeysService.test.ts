// BOUNDARY-FILE: Test doubles preserve opaque values so the consuming boundary can be exercised.
import { assert, describe, it } from "@effect/vitest"
import {
	Cause,
	ConfigProvider,
	Effect,
	Exit,
	Layer,
	Option,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { IngestKeyEncryptionError, IngestKeyPersistenceError, OrgId, UserId } from "@maple/domain/http"
import { hashIngestKey } from "@maple/backend-platform/credential-tokens"
import { Database, DatabaseError } from "@maple/backend-platform/DatabaseLive"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import type { OrgIngestKeyRow } from "@maple/db/tables"
import { makeExpiringStore } from "@maple/backend-platform/expiring-store"
import { OrgIngestKeysService } from "./OrgIngestKeysService"
import { SharedIngestKeysMemo } from "./shared-ingest-keys-memo"
import {
	useFreshTestDb,
	makeStatementRecorder,
	queryFirstRow,
	type TestDb,
} from "@maple/backend-testing/test-pglite"

// A Database layer that builds successfully (so migrations are never attempted)
// but fails every query, exercising the service's `mapError(toPersistenceError)`
// path. Pointing a real client at an unreachable URL instead fails during
// migration in layer construction, surfacing a raw DatabaseError that never
// reaches the service's mapping — which is exactly the regression the previous
// `String(failure).toContain("DatabaseError")` escape hatch hid.
const failingDatabaseLayer = Layer.succeed(
	Database,
	Database.of({
		execute: () =>
			Effect.fail(new DatabaseError({ message: "simulated query failure", cause: new Error("boom") })),
	}),
)

const freshDb = useFreshTestDb()

const getError = <A, E>(exit: Exit.Exit<A, E>): unknown => {
	if (!Exit.isFailure(exit)) return undefined

	const failure = Option.getOrUndefined(Exit.findErrorOption(exit))
	if (failure !== undefined) return failure

	return Cause.squash(exit.cause)
}

const makeConfig = (encryptionKey?: string) =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			MCP_PORT: "3473",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			...(!(encryptionKey === undefined)
				? { MAPLE_INGEST_KEY_ENCRYPTION_KEY: encryptionKey }
				: undefined),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
		}),
	)

const makeLayer = (testDb: TestDb, encryptionKey = Buffer.alloc(32, 7).toString("base64")) =>
	OrgIngestKeysService.layer.pipe(
		Layer.provide(testDb.layer),
		Layer.provide(EnvTestLive),
		Layer.provide(makeConfig(encryptionKey)),
	)

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)

describe("OrgIngestKeysService", () => {
	it.effect("lazily creates keys for a new org", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const keys = yield* OrgIngestKeysService
					const result = yield* keys.getOrCreate(asOrgId("org_a"), asUserId("user_a"))

					assert.isTrue(Str.startsWith("maple_pk_")(result.publicKey))
					assert.isTrue(Str.startsWith("maple_sk_")(result.privateKey))
					assert.isFalse(Number.isNaN(Date.parse(result.publicRotatedAt)))
					assert.isFalse(Number.isNaN(Date.parse(result.privateRotatedAt)))
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// creates the org's default source with its keys
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const keys = yield* OrgIngestKeysService
					yield* keys.getOrCreate(asOrgId("org_a"), asUserId("user_a"))
					yield* keys.getOrCreate(asOrgId("org_a"), asUserId("user_a"))

					const row = yield* Effect.promise(() =>
						queryFirstRow<{ count: number; name: string; key_hash: string | null }>(
							testDb,
							"SELECT count(*)::int AS count, min(name) AS name, min(key_hash) AS key_hash FROM sources WHERE org_id = $1 AND kind = 'default'",
							["org_a"],
						),
					)
					assert.deepStrictEqual(row, { count: 1, name: "Default", key_hash: null })
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// rerolls only the public key
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const keys = yield* OrgIngestKeysService
					const first = yield* keys.getOrCreate(asOrgId("org_a"), asUserId("user_a"))
					const rerolled = yield* keys.rerollPublic(asOrgId("org_a"), asUserId("user_a"))

					assert.notStrictEqual(rerolled.publicKey, first.publicKey)
					assert.strictEqual(rerolled.privateKey, first.privateKey)
					assert.isTrue(Date.parse(rerolled.publicRotatedAt) >= Date.parse(first.publicRotatedAt))
					assert.strictEqual(rerolled.privateRotatedAt, first.privateRotatedAt)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// rerolls only the private key
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const keys = yield* OrgIngestKeysService
					const first = yield* keys.getOrCreate(asOrgId("org_a"), asUserId("user_a"))
					const rerolled = yield* keys.rerollPrivate(asOrgId("org_a"), asUserId("user_a"))

					assert.strictEqual(rerolled.publicKey, first.publicKey)
					assert.notStrictEqual(rerolled.privateKey, first.privateKey)
					assert.strictEqual(rerolled.publicRotatedAt, first.publicRotatedAt)
					assert.isTrue(Date.parse(rerolled.privateRotatedAt) >= Date.parse(first.privateRotatedAt))
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// keeps keys isolated by org
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const keys = yield* OrgIngestKeysService
					const orgA = yield* keys.getOrCreate(asOrgId("org_a"), asUserId("user_a"))
					const orgB = yield* keys.getOrCreate(asOrgId("org_b"), asUserId("user_b"))

					assert.notStrictEqual(orgA.publicKey, orgB.publicKey)
					assert.notStrictEqual(orgA.privateKey, orgB.privateKey)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// stores private key encrypted at rest
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const keys = yield* OrgIngestKeysService
					const created = yield* keys.getOrCreate(asOrgId("org_a"), asUserId("user_a"))

					const row = yield* Effect.promise(() =>
						queryFirstRow<{
							private_key_ciphertext: string
							private_key_iv: string
							private_key_tag: string
						}>(
							testDb,
							"SELECT private_key_ciphertext, private_key_iv, private_key_tag FROM org_ingest_keys WHERE org_id = $1",
							["org_a"],
						),
					)

					assert.isDefined(row)
					assert.isTrue(Boolean(row?.private_key_ciphertext))
					assert.isTrue(Boolean(row?.private_key_iv))
					assert.isTrue(Boolean(row?.private_key_tag))
					assert.notStrictEqual(row?.private_key_ciphertext, created.privateKey)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
		}),
	)

	it.effect("stores deterministic HMAC hashes for public/private keys", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const lookupHmacKey = "maple-test-lookup-secret"

				yield* Effect.gen(function* () {
					const keys = yield* OrgIngestKeysService
					const created = yield* keys.getOrCreate(asOrgId("org_a"), asUserId("user_a"))

					const row = yield* Effect.promise(() =>
						queryFirstRow<{
							public_key_hash: string
							private_key_hash: string
						}>(
							testDb,
							"SELECT public_key_hash, private_key_hash FROM org_ingest_keys WHERE org_id = $1",
							["org_a"],
						),
					)

					assert.isDefined(row)
					assert.strictEqual(row?.public_key_hash, hashIngestKey(created.publicKey, lookupHmacKey))
					assert.strictEqual(
						row?.private_key_hash,
						hashIngestKey(created.privateKey, lookupHmacKey),
					)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// resolves keys by hash and key type
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const keys = yield* OrgIngestKeysService
					const created = yield* keys.getOrCreate(asOrgId("org_a"), asUserId("user_a"))
					const publicResolved = yield* keys.resolveIngestKey(created.publicKey)
					const privateResolved = yield* keys.resolveIngestKey(created.privateKey)
					const invalidResolved = yield* keys.resolveIngestKey("not-a-maple-key")

					assert.isTrue(Option.isSome(publicResolved))
					assert.isTrue(Option.isSome(privateResolved))
					if (Option.isSome(publicResolved)) {
						assert.strictEqual(publicResolved.value.orgId, asOrgId("org_a"))
						assert.strictEqual(publicResolved.value.keyType, "public")
					}
					if (Option.isSome(privateResolved)) {
						assert.strictEqual(privateResolved.value.orgId, asOrgId("org_a"))
						assert.strictEqual(privateResolved.value.keyType, "private")
					}
					assert.deepStrictEqual(invalidResolved, Option.none())
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// reroll invalidates previous key hashes immediately
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const keys = yield* OrgIngestKeysService
					const first = yield* keys.getOrCreate(asOrgId("org_a"), asUserId("user_a"))
					const rerolledPublic = yield* keys.rerollPublic(asOrgId("org_a"), asUserId("user_a"))
					const oldPublic = yield* keys.resolveIngestKey(first.publicKey)
					const newPublic = yield* keys.resolveIngestKey(rerolledPublic.publicKey)
					const rerolledPrivate = yield* keys.rerollPrivate(asOrgId("org_a"), asUserId("user_a"))
					const oldPrivate = yield* keys.resolveIngestKey(first.privateKey)
					const newPrivate = yield* keys.resolveIngestKey(rerolledPrivate.privateKey)

					assert.deepStrictEqual(oldPublic, Option.none())
					assert.isTrue(Option.isSome(newPublic))
					if (Option.isSome(newPublic)) {
						assert.strictEqual(newPublic.value.orgId, asOrgId("org_a"))
						assert.strictEqual(newPublic.value.keyType, "public")
					}
					assert.deepStrictEqual(oldPrivate, Option.none())
					assert.isTrue(Option.isSome(newPrivate))
					if (Option.isSome(newPrivate)) {
						assert.strictEqual(newPrivate.value.orgId, asOrgId("org_a"))
						assert.strictEqual(newPrivate.value.keyType, "private")
					}
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
		}),
	)

	it.effect("fails fast on invalid encryption key configuration", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			const layer = makeLayer(testDb, "invalid-base64-key")

			const exit = yield* Effect.exit(
				OrgIngestKeysService.use((keys) =>
					keys.getOrCreate(asOrgId("org_a"), asUserId("user_a")),
				).pipe(Effect.provide(layer)),
			)
			const failure = getError(exit)

			assert.isTrue(Exit.isFailure(exit))
			assert.instanceOf(failure, IngestKeyEncryptionError)
		}),
	)

	it.effect("fails when encryption key config is missing", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			const layer = OrgIngestKeysService.layer.pipe(
				Layer.provide(testDb.layer),
				Layer.provide(EnvTestLive),
				Layer.provide(makeConfig()),
			)

			const exit = yield* Effect.exit(
				OrgIngestKeysService.use((keys) =>
					keys.getOrCreate(asOrgId("org_a"), asUserId("user_a")),
				).pipe(Effect.provide(layer)),
			)

			assert.isTrue(Exit.isFailure(exit))
			assert.include(
				Cause.pretty(Exit.isFailure(exit) ? exit.cause : Cause.empty),
				"MAPLE_INGEST_KEY_ENCRYPTION_KEY",
			)
		}),
	)

	it.effect("maps database errors to IngestKeyPersistenceError", () =>
		Effect.gen(function* () {
			const layer = OrgIngestKeysService.layer.pipe(
				Layer.provide(failingDatabaseLayer),
				Layer.provide(EnvTestLive),
				Layer.provide(makeConfig(Buffer.alloc(32, 3).toString("base64"))),
			)

			const exit = yield* Effect.exit(
				OrgIngestKeysService.use((keys) =>
					keys.getOrCreate(asOrgId("org_a"), asUserId("user_a")),
				).pipe(Effect.provide(layer)),
			)
			const failure = getError(exit)

			assert.isTrue(Exit.isFailure(exit))
			assert.instanceOf(failure, IngestKeyPersistenceError)
		}),
	)

	it.effect("getCurrent sees a roll made by another isolate, and getOrCreate does after it", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			const org = asOrgId("org_a")
			const user = asUserId("user_a")
			// Each build has its own memo, like a separate isolate.
			const reader = yield* OrgIngestKeysService.pipe(Effect.provide(makeLayer(testDb)))
			const roller = yield* OrgIngestKeysService.pipe(Effect.provide(makeLayer(testDb)))

			const first = yield* reader.getCurrent(org, user)
			yield* roller.rerollPublic(org, user)
			const rolled = yield* roller.rerollPrivate(org, user)

			assert.strictEqual((yield* reader.getOrCreate(org, user)).privateKey, first.privateKey)
			assert.deepStrictEqual(yield* reader.getCurrent(org, user), rolled)
			assert.deepStrictEqual(yield* reader.getOrCreate(org, user), rolled)
		}),
	)

	it.effect("a shared memo carries an org's keys from one service instance to the next", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const second = makeStatementRecorder()

				const shared = Layer.succeed(
					SharedIngestKeysMemo,
					yield* makeExpiringStore<OrgIngestKeyRow>(),
				)
				const getOrCreate = OrgIngestKeysService.use((keys) =>
					keys.getOrCreate(asOrgId("org_a"), asUserId("user_a")),
				)
				// Two builds of the layer, as two queue batches in one isolate build theirs.
				const first = yield* getOrCreate.pipe(
					Effect.provide(makeLayer(testDb).pipe(Layer.provide(shared))),
				)
				const again = yield* getOrCreate.pipe(
					Effect.withTracer(second.tracer),
					Effect.provide(makeLayer(testDb).pipe(Layer.provide(shared))),
				)
				assert.deepStrictEqual(again, first)
				assert.deepStrictEqual(second.verbs(), [])
			}
			{
				// getOrCreateMany resolves every org with one SELECT and creates only missing rows
				const testDb = freshDb()
				const user = asUserId("user_a")
				const seededOrgs = Arr.map(["org_a", "org_b", "org_c"], (org) => asOrgId(org))
				const newOrg = asOrgId("org_d")
				const orgs = [...seededOrgs, newOrg]
				const coldBatch = makeStatementRecorder()
				const warmBatch = makeStatementRecorder()

				// Seed three orgs through one instance, then read through a fresh one so
				// its memo is cold, like a new isolate.
				const seeded = yield* Effect.forEach(seededOrgs, (orgId) =>
					OrgIngestKeysService.use((keys) => keys.getOrCreate(orgId, user)),
				).pipe(Effect.provide(makeLayer(testDb)))

				const keys = yield* Effect.gen(function* () {
					const service = yield* OrgIngestKeysService
					const cold = yield* service
						.getOrCreateMany([...orgs, ...seededOrgs], user)
						.pipe(Effect.withTracer(coldBatch.tracer))
					yield* service.getOrCreateMany(orgs, user).pipe(Effect.withTracer(warmBatch.tracer))
					return cold
				}).pipe(Effect.provide(makeLayer(testDb)))

				// One batched SELECT for all four orgs, then org_d's first-use create path (keys, default source).
				assert.deepStrictEqual(coldBatch.verbs(), ["SELECT", "SELECT", "INSERT", "INSERT", "SELECT"])
				// Every org is memoized after the first batch: no statements at all.
				assert.deepStrictEqual(warmBatch.verbs(), [])
				assert.strictEqual(keys.size, 4)
				assert.deepStrictEqual(
					Arr.map(seededOrgs, (orgId) => keys.get(orgId)?.publicKey),
					Arr.map(seeded, (response) => response.publicKey),
				)
				assert.isTrue(Str.startsWith("maple_pk_")(keys.get(newOrg)?.publicKey ?? ""))
			}
		}),
	)
})
