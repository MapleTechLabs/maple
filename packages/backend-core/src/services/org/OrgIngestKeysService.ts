import {
	IsoDateTimeString,
	IngestKeyEncryptionError,
	OrgId,
	IngestKeyPersistenceError,
	IngestKeysResponse,
	UserId,
} from "@maple/domain/http"
import {
	computeHmacFingerprint,
	createIngestKeyId,
	generatePrivateIngestKey,
	generatePublicIngestKey,
	hashIngestKey,
	inferIngestKeyType,
	type ResolvedIngestKey,
} from "@maple/backend-platform/credential-tokens"
import * as PG from "@maple-dev/effect-orm/postgres"
import { OrgIngestKeys, type OrgIngestKeyRow, Sources } from "@maple/db/tables"
import { defaultSourceRow } from "./source-rows"
import {
	Number as Num,
	DateTime,
	Array as Arr,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Result,
	Schema,
} from "effect"
import { ingestKeyLookupHmacKey, type EncryptedValue } from "@maple/backend-platform/Crypto"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { CredentialLookupKey } from "@maple/backend-platform/CredentialLookupKey"
import { Env } from "@maple/backend-platform/Env"
import { makeExpiringStore } from "@maple/backend-platform/expiring-store"
import { logOncePerIsolate } from "@maple/backend-platform/observability/log-once"
import {
	openSecret,
	sealSecret,
	secretKeyringFromEnv,
	type SecretKeyring,
} from "@maple/backend-platform/SecretBox"
import { ingestPrivateKeySlot } from "@maple/backend-platform/secret-slots"
import { SharedIngestKeysMemo } from "./shared-ingest-keys-memo"

const toPersistenceError = (error: unknown) =>
	new IngestKeyPersistenceError({
		message: error instanceof Error ? error.message : "Ingest key persistence failed",
	})

const toEncryptionError = (message: string) => new IngestKeyEncryptionError({ message })

const decodeOrgIdSync = Schema.decodeUnknownSync(OrgId)
const decodeIsoDateTimeStringSync = Schema.decodeUnknownSync(IsoDateTimeString)

// TTL for the in-isolate memo of the per-org key row. The scraper's target-list
// poll calls `getOrCreate` once per distinct org on every reconcile (~5.7k
// Postgres round-trips/day) behind only a request-scoped Map, and the row
// changes solely on an explicit reroll — which busts the entry in the writing
// isolate. Matches `OrgClickHouseSettingsService`'s config memo TTL, so
// cross-isolate staleness after a reroll is bounded to minutes.
//
// The store is built per service instance (not at module scope) so it is scoped to
// the layer that owns the connection it caches; module scope would share one memo
// across every database in a process. A Worker that wants it for the whole isolate
// provides `SharedIngestKeysMemo`.
const ORG_INGEST_KEYS_MEMO_TTL_MS = 300_000

const readLookupHmacKey = Effect.flatMap(CredentialLookupKey, (key) =>
	ingestKeyLookupHmacKey(key, toEncryptionError),
)

const encryptPrivateKey = (
	keyring: SecretKeyring,
	orgId: OrgId,
	plaintext: string,
): Effect.Effect<EncryptedValue, IngestKeyEncryptionError> =>
	sealSecret(keyring, ingestPrivateKeySlot, { orgId }, plaintext, () =>
		toEncryptionError("Failed to encrypt private ingest key"),
	)

const decryptPrivateKey = (
	keyring: SecretKeyring,
	row: OrgIngestKeyRow,
): Effect.Effect<string, IngestKeyEncryptionError> =>
	openSecret(
		keyring,
		ingestPrivateKeySlot,
		{ orgId: row.orgId },
		{ ciphertext: row.privateKeyCiphertext, iv: row.privateKeyIv, tag: row.privateKeyTag },
		() => toEncryptionError("Failed to decrypt private ingest key"),
	)

export class OrgIngestKeysService extends Context.Service<OrgIngestKeysService>()(
	"@maple/backend/services/OrgIngestKeysService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "OrgIngestKeysService", toPersistenceError)
			/** Holds the ENCRYPTED row exactly as stored — `toResponse` decrypts per request. */
			const ingestKeysMemo =
				(yield* SharedIngestKeysMemo) ?? (yield* makeExpiringStore<OrgIngestKeyRow>())
			const env = yield* Env
			const keyring = yield* secretKeyringFromEnv(env, toEncryptionError)
			const lookupHmacKey = yield* readLookupHmacKey

			// One-way fingerprint of the configured HMAC key. Operators diff this
			// against the ingest gateway's `maple.ingest.hmac_fingerprint` to detect
			// env-var drift between the two services without exposing the secret.
			yield* logOncePerIsolate(
				"OrgIngestKeysService.hmac_fingerprint",
				Effect.suspend(() =>
					Effect.logInfo("OrgIngestKeysService.hmac_fingerprint").pipe(
						Effect.annotateLogs({ hmac_fingerprint: computeHmacFingerprint(lookupHmacKey) }),
					),
				),
			)

			// Untraced: this wraps a single `Database.execute`, which already emits its
			// own client span. A named `Effect.fn` here only added a second span of
			// byte-identical duration on a hot path, the noise CLAUDE.md says to avoid.
			const selectRow = Effect.fnUntraced(function* (orgId: OrgId) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(OrgIngestKeys)
							.select()
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					),
				)

				return Option.fromNullishOr(rows[0])
			})

			// Untraced: synchronous AES-GCM decrypt, ~0ms — never worth a span.
			const toResponse = Effect.fnUntraced(function* (row: OrgIngestKeyRow) {
				const privateKey = yield* decryptPrivateKey(keyring, row)

				return new IngestKeysResponse({
					publicKey: row.publicKey,
					privateKey,
					publicRotatedAt: decodeIsoDateTimeStringSync(
						DateTime.formatIso(DateTime.makeUnsafe(row.publicRotatedAt)),
					),
					privateRotatedAt: decodeIsoDateTimeStringSync(
						DateTime.formatIso(DateTime.makeUnsafe(row.privateRotatedAt)),
					),
				})
			})

			// Untraced for the same reason as `selectRow`: on the steady-state path it
			// early-returns and contributes nothing but a duplicate span.
			const ensureRow = Effect.fnUntraced(function* (orgId: OrgId, userId: UserId) {
				const now = yield* Clock.currentTimeMillis
				const memoized = yield* ingestKeysMemo.get(orgId)
				if (Option.isSome(memoized)) {
					yield* Effect.annotateCurrentSpan("maple.ingest_keys.memo_hit", true)
					return memoized.value
				}
				yield* Effect.annotateCurrentSpan("maple.ingest_keys.memo_hit", false)

				const existing = yield* selectRow(orgId)
				if (Option.isSome(existing)) {
					yield* ingestKeysMemo.set(
						orgId,
						existing.value,
						Num.sum(now, ORG_INGEST_KEYS_MEMO_TTL_MS),
					)
					return existing.value
				}

				const publicKey = generatePublicIngestKey()
				const privateKey = generatePrivateIngestKey()
				const publicKeyHash = hashIngestKey(publicKey, lookupHmacKey)
				const privateKeyHash = hashIngestKey(privateKey, lookupHmacKey)
				const encryptedPrivate = yield* encryptPrivateKey(keyring, orgId, privateKey)

				yield* dbExecute((db) =>
					db
						.run(
							PG.insertInto(OrgIngestKeys)
								.values({
									orgId,
									publicKey,
									publicKeyHash,
									privateKeyCiphertext: encryptedPrivate.ciphertext,
									privateKeyIv: encryptedPrivate.iv,
									privateKeyTag: encryptedPrivate.tag,
									privateKeyHash,
									publicRotatedAt: now,
									privateRotatedAt: now,
									createdAt: now,
									updatedAt: now,
									createdBy: userId,
									updatedBy: userId,
								})
								.onConflictDoNothing(),
						)
						.pipe(
							// The gateway stamps the default source on everything these keys send.
							Effect.andThen(
								db.run(
									PG.insertInto(Sources)
										.values(defaultSourceRow(orgId, now))
										.onConflictDoNothing(),
								),
							),
						),
				)

				const row = yield* selectRow(orgId)
				if (Option.isNone(row)) {
					return yield* new IngestKeyPersistenceError({
						message: "Failed to create org ingest keys",
					})
				}
				yield* ingestKeysMemo.set(orgId, row.value, Num.sum(now, ORG_INGEST_KEYS_MEMO_TTL_MS))

				return row.value
			})

			const getOrCreate = Effect.fn("OrgIngestKeysService.getOrCreate")(function* (
				orgId: OrgId,
				userId: UserId,
			) {
				const row = yield* ensureRow(orgId, userId)
				return yield* toResponse(row)
			})

			/** Like `getOrCreate`, past the memo: another isolate may have rolled a key since it was filled. */
			const getCurrent = Effect.fn("OrgIngestKeysService.getCurrent")(function* (
				orgId: OrgId,
				userId: UserId,
			) {
				const stored = yield* selectRow(orgId)
				if (Option.isNone(stored)) return yield* getOrCreate(orgId, userId)
				const now = yield* Clock.currentTimeMillis
				yield* ingestKeysMemo.set(orgId, stored.value, Num.sum(now, ORG_INGEST_KEYS_MEMO_TTL_MS))
				return yield* toResponse(stored.value)
			})

			// Batch form for the scraper's target list: memo hits, then one SELECT for
			// every missing org, then the per-org create path only for orgs with no row.
			const getOrCreateMany = Effect.fn("OrgIngestKeysService.getOrCreateMany")(function* (
				orgIds: ReadonlyArray<OrgId>,
				userId: UserId,
			) {
				const now = yield* Clock.currentTimeMillis
				const lookups = yield* Effect.forEach(Arr.dedupe(orgIds), (orgId) =>
					ingestKeysMemo.get(orgId).pipe(
						Effect.map(
							Option.match({
								onNone: () => Result.fail(orgId),
								onSome: (row) => Result.succeed([orgId, row] as const),
							}),
						),
					),
				)
				const [memoHits, misses] = Arr.partition(lookups, (lookup) => lookup)
				yield* Effect.annotateCurrentSpan({
					"maple.ingest_keys.requested": Num.sum(memoHits.length, misses.length),
					"maple.ingest_keys.memo_misses": misses.length,
				})

				const selected = Arr.isArrayNonEmpty(misses)
					? yield* dbExecute((db) =>
							db.run(
								PG.from(OrgIngestKeys)
									.select()
									.where(($) => [$.orgId.in_(...misses)]),
							),
						)
					: []
				yield* Effect.forEach(
					selected,
					(row) => ingestKeysMemo.set(row.orgId, row, Num.sum(now, ORG_INGEST_KEYS_MEMO_TTL_MS)),
					{ discard: true },
				)

				const withoutRow = Arr.difference(
					misses,
					Arr.map(selected, (row) => row.orgId),
				)
				const created = yield* Effect.forEach(withoutRow, (orgId) =>
					ensureRow(orgId, userId).pipe(Effect.map((row) => [orgId, row] as const)),
				)
				const responses = yield* Effect.forEach(
					[...memoHits, ...Arr.map(selected, (row) => [row.orgId, row] as const), ...created],
					([orgId, row]) =>
						toResponse(row).pipe(Effect.map((response) => [orgId, response] as const)),
				)
				return new Map(responses)
			})

			const rerollPublic = Effect.fn("OrgIngestKeysService.rerollPublic")(function* (
				orgId: OrgId,
				userId: UserId,
			) {
				yield* ensureRow(orgId, userId)

				const now = yield* Clock.currentTimeMillis
				const publicKey = generatePublicIngestKey()
				const publicKeyHash = hashIngestKey(publicKey, lookupHmacKey)

				yield* dbExecute((db) =>
					db.run(
						PG.update(OrgIngestKeys)
							.set({
								publicKey,
								publicKeyHash,
								publicRotatedAt: now,
								updatedAt: now,
								updatedBy: userId,
							})
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)

				// The memoized row is now stale in this isolate; others fall off within
				// the TTL. Must come before the re-read so it repopulates with the new key.
				yield* ingestKeysMemo.remove(orgId)

				const row = yield* selectRow(orgId)
				if (Option.isNone(row)) {
					return yield* new IngestKeyPersistenceError({
						message: "Failed to load rerolled public ingest key",
					})
				}
				yield* ingestKeysMemo.set(orgId, row.value, Num.sum(now, ORG_INGEST_KEYS_MEMO_TTL_MS))

				return yield* toResponse(row.value)
			})

			const rerollPrivate = Effect.fn("OrgIngestKeysService.rerollPrivate")(function* (
				orgId: OrgId,
				userId: UserId,
			) {
				yield* ensureRow(orgId, userId)

				const now = yield* Clock.currentTimeMillis
				const privateKey = generatePrivateIngestKey()
				const privateKeyHash = hashIngestKey(privateKey, lookupHmacKey)
				const encryptedPrivate = yield* encryptPrivateKey(keyring, orgId, privateKey)

				yield* dbExecute((db) =>
					db.run(
						PG.update(OrgIngestKeys)
							.set({
								privateKeyCiphertext: encryptedPrivate.ciphertext,
								privateKeyIv: encryptedPrivate.iv,
								privateKeyTag: encryptedPrivate.tag,
								privateKeyHash,
								privateRotatedAt: now,
								updatedAt: now,
								updatedBy: userId,
							})
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)

				yield* ingestKeysMemo.remove(orgId)

				const row = yield* selectRow(orgId)
				if (Option.isNone(row)) {
					return yield* new IngestKeyPersistenceError({
						message: "Failed to load rerolled private ingest key",
					})
				}
				yield* ingestKeysMemo.set(orgId, row.value, Num.sum(now, ORG_INGEST_KEYS_MEMO_TTL_MS))

				return yield* toResponse(row.value)
			})

			const resolveIngestKey = Effect.fn("OrgIngestKeysService.resolveIngestKey")(function* (
				rawKey: string,
			) {
				const keyType = inferIngestKeyType(rawKey)
				if (!keyType) return Option.none()

				const keyHash = hashIngestKey(rawKey, lookupHmacKey)
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(OrgIngestKeys)
							.select("orgId")
							.where(($) => [
								keyType === "public"
									? $.publicKeyHash.eq(keyHash)
									: $.privateKeyHash.eq(keyHash),
							])
							.limit(1),
					),
				)

				const row = Option.fromNullishOr(rows[0])
				if (Option.isNone(row)) return Option.none()

				return Option.some({
					orgId: decodeOrgIdSync(row.value.orgId),
					keyType,
					keyId: createIngestKeyId(keyHash),
				} satisfies ResolvedIngestKey)
			})

			/** Drops the org's memoized row, for a caller whose key the gateway just refused. */
			const forget = (orgId: OrgId) => ingestKeysMemo.remove(orgId)

			return {
				getOrCreate,
				getCurrent,
				getOrCreateMany,
				forget,
				rerollPublic,
				rerollPrivate,
				resolveIngestKey,
			}
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
