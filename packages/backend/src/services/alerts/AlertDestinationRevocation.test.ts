import { vi } from "vitest"
import { afterEach, describe, expect, it } from "@effect/vitest"
import { OrgId, UserId } from "@maple/domain/http"
import { Array as Arr, ConfigProvider, Effect, Layer, Option, Order, Schema } from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { Env } from "@maple/backend/platform/Env"
import { openSecret, parseSecretKeyring, sealSecret } from "@maple/backend/platform/SecretBox"
import { alertDestinationSecretSlot } from "@maple/backend/platform/secret-slots"
import { cleanupTestDbs, createTestDb, queryFirstRow, type TestDb } from "@maple/backend/testing/test-pglite"
import { emailPublicConfig, emailSecretConfig, type EmailDestinationMember } from "./AlertDestinationConfig"
import { SecretConfigFromJson } from "./AlertDestinationHydration"
import {
	AlertDestinationRevocation,
	AlertDestinationRevocationError,
	CREATOR_LEFT_REASON,
	LAST_RECIPIENT_LEFT_REASON,
} from "./AlertDestinationRevocation"

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const ENCRYPTION_KEY = Buffer.alloc(32, 7)

const config = (encryptionKey = ENCRYPTION_KEY.toString("base64")) =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_APP_BASE_URL: "https://app.example.com",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: encryptionKey,
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
		}),
	)

/** Only Database and Env are required — no delivery, OAuth, cache, or audit layers. */
const makeLayer = (testDb: TestDb, encryptionKey?: string) => {
	const base = Layer.mergeAll(testDb.layer, Env.layer.pipe(Layer.provide(config(encryptionKey))))
	return Layer.mergeAll(AlertDestinationRevocation.layer.pipe(Layer.provide(base)), base)
}

const orgId = Schema.decodeSync(OrgId)("org_alert_rev")
const otherOrgId = Schema.decodeSync(OrgId)("org_alert_other")
const leaverId = Schema.decodeSync(UserId)("user_leaver")
const stayerId = Schema.decodeSync(UserId)("user_stayer")
const thirdId = Schema.decodeSync(UserId)("user_third")

const makeKeyring = () =>
	parseSecretKeyring(
		{ primary: ENCRYPTION_KEY.toString("base64"), decryptOnly: Option.none() },
		(message) => new AlertDestinationRevocationError({ message }),
	)

const encodeSecretJson = Schema.encodeEffect(SecretConfigFromJson)
const decodeSecretJson = Schema.decodeEffect(SecretConfigFromJson)
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const seedEmailDestination = (
	db: TestDb,
	id: string,
	org: OrgId,
	members: ReadonlyArray<EmailDestinationMember>,
	extraPublicConfig: Record<string, unknown> = {},
	createdBy: UserId = leaverId,
) =>
	Effect.gen(function* () {
		const keyring = yield* makeKeyring()
		const secretJson = yield* encodeSecretJson(emailSecretConfig(members))
		const encrypted = yield* sealSecret(
			keyring,
			alertDestinationSecretSlot,
			{ orgId: org, id },
			secretJson,
			(message) => new AlertDestinationRevocationError({ message }),
		)
		const publicConfig = { ...extraPublicConfig, ...emailPublicConfig(members) }
		yield* Effect.promise(() =>
			db.pglite.query(
				`insert into alert_destinations
					(id, org_id, name, type, config_json, secret_ciphertext, secret_iv, secret_tag,
					 created_at, updated_at, created_by, updated_by)
				 values ($1, $2, 'Oncall email', 'email', $3, $4, $5, $6, now(), now(), $7, $7)`,
				[
					id,
					org,
					encodeUnknownJson(publicConfig),
					encrypted.ciphertext,
					encrypted.iv,
					encrypted.tag,
					createdBy,
				],
			),
		)
	})

const seedNonEmailDestination = (
	db: TestDb,
	id: string,
	org: OrgId,
	createdBy: UserId,
	options: {
		readonly type?: string
		readonly enabled?: boolean
		readonly disabledReason?: string | null
	} = {},
) =>
	Effect.promise(() =>
		db.pglite.query(
			`insert into alert_destinations
				(id, org_id, name, type, enabled, disabled_reason, config_json, secret_ciphertext, secret_iv, secret_tag,
				 created_at, updated_at, created_by, updated_by)
			 values ($1, $2, 'Dest ' || $1, $3, $4, $5, '{}'::jsonb, 'c', 'i', 't', now(), now(), $6, $6)`,
			[
				id,
				org,
				options.type ?? "webhook",
				options.enabled ?? true,
				options.disabledReason ?? null,
				createdBy,
			],
		),
	)

const readEncryptedSecret = (db: TestDb, id: string, org: OrgId) =>
	Effect.gen(function* () {
		const row = yield* Effect.promise(() =>
			queryFirstRow<{
				secret_ciphertext: string
				secret_iv: string
				secret_tag: string
			}>(
				db,
				"select secret_ciphertext, secret_iv, secret_tag from alert_destinations where id = $1 and org_id = $2",
				[id, org],
			),
		)
		expect(row).not.toBeNull()
		const keyring = yield* makeKeyring()
		const json = yield* openSecret(
			keyring,
			alertDestinationSecretSlot,
			{ orgId: org, id },
			{
				ciphertext: row!.secret_ciphertext,
				iv: row!.secret_iv,
				tag: row!.secret_tag,
			},
			() => new AlertDestinationRevocationError({ message: "decrypt failed" }),
		)
		return yield* decodeSecretJson(json)
	})

describe("AlertDestinationRevocation", () => {
	it.effect(
		"disables only matching enabled non-email destinations and supports org or global scope",
		() => {
			const db = createTestDb(createdDbs)
			return Effect.gen(function* () {
				const revocation = yield* AlertDestinationRevocation
				const database = yield* Database

				yield* seedNonEmailDestination(db, "00000000-0000-4000-8000-000000000001", orgId, leaverId)
				yield* seedNonEmailDestination(db, "00000000-0000-4000-8000-000000000002", orgId, leaverId, {
					type: "chat",
				})
				yield* seedNonEmailDestination(db, "00000000-0000-4000-8000-000000000003", orgId, leaverId, {
					enabled: false,
					disabledReason: "Already disabled manually",
				})
				yield* seedNonEmailDestination(
					db,
					"00000000-0000-4000-8000-000000000004",
					otherOrgId,
					leaverId,
				)
				yield* seedNonEmailDestination(db, "00000000-0000-4000-8000-000000000005", orgId, stayerId)
				yield* seedEmailDestination(
					db,
					"00000000-0000-4000-8000-000000000006",
					orgId,
					[{ userId: stayerId, email: "stayer@example.com", name: "Stayer" }],
					{},
					leaverId,
				)

				const now = 1_700_000_000_000
				const disabledOrg = yield* database.execute((tx) =>
					tx.transaction(revocation.disableCreatedBy(tx, orgId, leaverId, now)),
				)
				expect(
					Arr.sort(
						Arr.map(disabledOrg, (row) => `${row.orgId}:${row.id}`),
						Order.String,
					),
				).toEqual([
					`${orgId}:00000000-0000-4000-8000-000000000001`,
					`${orgId}:00000000-0000-4000-8000-000000000002`,
				])

				// Idempotent retry in the same org returns nothing.
				const retry = yield* database.execute((tx) =>
					tx.transaction(revocation.disableCreatedBy(tx, orgId, leaverId, now + 1000)),
				)
				expect(retry).toEqual([])

				// Global sweep catches the other org without touching stayer, email, or already-disabled rows.
				const disabledGlobal = yield* database.execute((tx) =>
					tx.transaction(revocation.disableCreatedBy(tx, null, leaverId, now + 2000)),
				)
				expect(disabledGlobal).toEqual([
					{ id: "00000000-0000-4000-8000-000000000004", orgId: otherOrgId },
				])

				const rows = yield* Effect.promise(() =>
					db.pglite.query<{ id: string; enabled: boolean; disabled_reason: string | null }>(
						"select id, enabled, disabled_reason from alert_destinations order by id",
					),
				)
				expect(rows.rows).toEqual([
					{
						id: "00000000-0000-4000-8000-000000000001",
						enabled: false,
						disabled_reason: CREATOR_LEFT_REASON,
					},
					{
						id: "00000000-0000-4000-8000-000000000002",
						enabled: false,
						disabled_reason: CREATOR_LEFT_REASON,
					},
					{
						id: "00000000-0000-4000-8000-000000000003",
						enabled: false,
						disabled_reason: "Already disabled manually",
					},
					{
						id: "00000000-0000-4000-8000-000000000004",
						enabled: false,
						disabled_reason: CREATOR_LEFT_REASON,
					},
					{ id: "00000000-0000-4000-8000-000000000005", enabled: true, disabled_reason: null },
					{ id: "00000000-0000-4000-8000-000000000006", enabled: true, disabled_reason: null },
				])
			}).pipe(Effect.provide(makeLayer(db)))
		},
	)

	it.effect("participates in the caller transaction and rolls back on failure", () => {
		const db = createTestDb(createdDbs)
		return Effect.gen(function* () {
			const revocation = yield* AlertDestinationRevocation
			const database = yield* Database
			const destId = "00000000-0000-4000-8000-000000000010"
			yield* seedNonEmailDestination(db, destId, orgId, leaverId)

			const failed = yield* database
				.execute((tx) =>
					tx.transaction(
						Effect.gen(function* () {
							const disabled = yield* revocation.disableCreatedBy(
								tx,
								orgId,
								leaverId,
								1_700_000_000_000,
							)
							expect(disabled.length).toBe(1)
							return yield* new AlertDestinationRevocationError({ message: "abort tx" })
						}),
					),
				)
				.pipe(Effect.flip)
			expect(failed).toBeInstanceOf(AlertDestinationRevocationError)

			const row = yield* Effect.promise(() =>
				queryFirstRow<{ enabled: boolean; disabled_reason: string | null }>(
					db,
					"select enabled, disabled_reason from alert_destinations where id = $1",
					[destId],
				),
			)
			expect(row).toEqual({ enabled: true, disabled_reason: null })
		}).pipe(Effect.provide(makeLayer(db)))
	})

	it.effect(
		"strips recipients across org or global scope, retains unrelated public fields, re-seals secrets, and auto-disables when empty",
		() => {
			const db = createTestDb(createdDbs)
			return Effect.gen(function* () {
				const revocation = yield* AlertDestinationRevocation
				const sharedDest = "00000000-0000-4000-8000-000000000021"
				const soloOtherOrg = "00000000-0000-4000-8000-000000000022"
				yield* seedEmailDestination(
					db,
					sharedDest,
					orgId,
					[
						{ userId: leaverId, email: "leaver@example.com", name: "Leaver" },
						{ userId: stayerId, email: "stayer@example.com", name: "Stayer" },
						{ userId: thirdId, email: "third@example.com" },
					],
					{ linearTeamId: "team_preserved" },
				)
				yield* seedEmailDestination(db, soloOtherOrg, otherOrgId, [
					{ userId: leaverId, email: "leaver@example.com", name: null },
				])

				expect(yield* revocation.stripFromEmailDestinations(orgId, leaverId)).toBe(1)
				// Second pass in the same org is a no-op.
				expect(yield* revocation.stripFromEmailDestinations(orgId, leaverId)).toBe(0)

				const updatedShared = yield* Effect.promise(() =>
					queryFirstRow<{
						enabled: boolean
						disabled_reason: string | null
						config_json: Record<string, unknown>
					}>(
						db,
						"select enabled, disabled_reason, config_json from alert_destinations where id = $1",
						[sharedDest],
					),
				)
				expect(updatedShared).toEqual({
					enabled: true,
					disabled_reason: null,
					config_json: {
						summary: "Stayer +1 more",
						channelLabel: "stayer@example.com",
						memberUserIds: [stayerId, thirdId],
						linearTeamId: "team_preserved",
					},
				})
				expect(yield* readEncryptedSecret(db, sharedDest, orgId)).toEqual({
					type: "email",
					members: [
						{ userId: stayerId, email: "stayer@example.com", name: "Stayer" },
						{ userId: thirdId, email: "third@example.com" },
					],
				})

				// Other org was untouched by org-scoped revocation.
				const otherBefore = yield* Effect.promise(() =>
					queryFirstRow<{ enabled: boolean }>(
						db,
						"select enabled from alert_destinations where id = $1",
						[soloOtherOrg],
					),
				)
				expect(otherBefore?.enabled).toBe(true)

				// Global sweep strips the other org and auto-disables the now-empty destination.
				expect(yield* revocation.stripFromEmailDestinations(null, leaverId)).toBe(1)
				expect(yield* revocation.stripFromEmailDestinations(null, leaverId)).toBe(0)

				const updatedSolo = yield* Effect.promise(() =>
					queryFirstRow<{
						enabled: boolean
						disabled_at: string | null
						disabled_reason: string | null
						config_json: Record<string, unknown>
					}>(
						db,
						"select enabled, disabled_at, disabled_reason, config_json from alert_destinations where id = $1",
						[soloOtherOrg],
					),
				)
				expect(updatedSolo?.enabled).toBe(false)
				expect(updatedSolo?.disabled_at).not.toBeNull()
				expect(updatedSolo?.disabled_reason).toBe(LAST_RECIPIENT_LEFT_REASON)
				expect(updatedSolo?.config_json).toEqual({
					summary: "Email",
					channelLabel: null,
					memberUserIds: [],
				})
				expect(yield* readEncryptedSecret(db, soloOtherOrg, otherOrgId)).toEqual({
					type: "email",
					members: [],
				})
			}).pipe(Effect.provide(makeLayer(db)))
		},
	)

	it.effect("maps decrypt failures with orgId only when org-scoped", () => {
		const db = createTestDb(createdDbs)
		return Effect.gen(function* () {
			const badDest = "00000000-0000-4000-8000-000000000031"
			yield* Effect.promise(() =>
				db.pglite.query(
					`insert into alert_destinations
						(id, org_id, name, type, config_json, secret_ciphertext, secret_iv, secret_tag,
						 created_at, updated_at, created_by, updated_by)
					 values ($1, $2, 'Corrupt', 'email', '{}'::jsonb, 'bad', 'bad', 'bad', now(), now(), $3, $3)`,
					[badDest, orgId, leaverId],
				),
			)
			const revocation = yield* AlertDestinationRevocation

			const orgScopedError = yield* revocation
				.stripFromEmailDestinations(orgId, leaverId)
				.pipe(Effect.flip)
			expect(orgScopedError).toBeInstanceOf(AlertDestinationRevocationError)
			expect(orgScopedError.message).toBe(`Could not decrypt alert destination ${badDest}`)
			expect(orgScopedError.orgId).toBe(orgId)

			const globalError = yield* revocation.stripFromEmailDestinations(null, leaverId).pipe(Effect.flip)
			expect(globalError).toBeInstanceOf(AlertDestinationRevocationError)
			expect(globalError.message).toBe(`Could not decrypt alert destination ${badDest}`)
			expect(globalError.orgId).toBeUndefined()
		}).pipe(Effect.provide(makeLayer(db)))
	})

	it.effect(
		"fails layer construction with AlertDestinationRevocationError when encryption key is invalid",
		() => {
			const db = createTestDb(createdDbs)
			return Effect.gen(function* () {
				const invalidLayerError = yield* Effect.flatMap(
					AlertDestinationRevocation,
					() => Effect.void,
				).pipe(Effect.provide(makeLayer(db, "not-a-valid-key")), Effect.flip)
				expect(invalidLayerError).toBeInstanceOf(AlertDestinationRevocationError)
			})
		},
	)

	it.effect(
		"locks email destinations FOR UPDATE and preserves other recipients across concurrent removals",
		() => {
			const db = createTestDb(createdDbs)
			const destId = "00000000-0000-4000-8000-000000000041"
			return Effect.gen(function* () {
				const revocation = yield* AlertDestinationRevocation
				yield* seedEmailDestination(db, destId, orgId, [
					{ userId: leaverId, email: "leaver@example.com", name: "Leaver" },
					{ userId: thirdId, email: "third@example.com", name: "Third" },
					{ userId: stayerId, email: "stayer@example.com", name: "Stayer" },
				])

				const queries = vi.spyOn(db.pglite, "query")
				yield* Effect.all(
					[
						revocation.stripFromEmailDestinations(orgId, leaverId),
						revocation.stripFromEmailDestinations(orgId, thirdId),
					],
					{ concurrency: 2 },
				)

				const row = yield* Effect.promise(() =>
					queryFirstRow<{
						enabled: boolean
						config_json: {
							memberUserIds: Array<string>
							summary: string
							channelLabel: string | null
						}
					}>(
						db,
						"select enabled, config_json from alert_destinations where id = $1 and org_id = $2",
						[destId, orgId],
					),
				)
				expect(row).toEqual({
					enabled: true,
					config_json: {
						summary: "Stayer",
						channelLabel: "stayer@example.com",
						memberUserIds: [stayerId],
					},
				})
				expect(yield* readEncryptedSecret(db, destId, orgId)).toEqual({
					type: "email",
					members: [{ userId: stayerId, email: "stayer@example.com", name: "Stayer" }],
				})
				const steps = Arr.flatMap(queries.mock.calls, ([sql]) => {
					if (/^\s*begin\b/iu.test(sql)) return ["begin"]
					if (/\bfrom\s+"?alert_destinations"?[\s\S]*\bfor\s+update\b/iu.test(sql)) return ["lock"]
					if (/^\s*update\s+"?alert_destinations"?/iu.test(sql)) return ["update"]
					if (/^\s*commit\b/iu.test(sql)) return ["commit"]
					if (/^\s*rollback\b/iu.test(sql)) return ["rollback"]
					return []
				})
				queries.mockRestore()
				const transaction = ["begin", "lock", "update", "commit"]
				expect(steps).toEqual([...transaction, ...transaction])
			}).pipe(Effect.provide(makeLayer(db)))
		},
	)
})
