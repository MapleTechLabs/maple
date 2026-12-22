import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Schema, Array as Arr, String as Str, DateTime, Option } from "effect"
import { TestClock } from "effect/testing"
import { CreateSourceRequest, OrgId, UpdateSourceRequest, UserId } from "@maple/domain/http"

import { hashIngestKey } from "@maple/backend-platform/credential-tokens"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { useFreshTestDb, executeSql, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"
import { SourcesService } from "./SourcesService"

const freshDb = useFreshTestDb()

const LOOKUP_HMAC_KEY = "maple-test-lookup-secret"

const config = ConfigProvider.layer(
	ConfigProvider.fromUnknown({
		PORT: "3472",
		MCP_PORT: "3473",
		TINYBIRD_HOST: "https://api.tinybird.co",
		TINYBIRD_TOKEN: "test-token",
		MAPLE_AUTH_MODE: "self_hosted",
		MAPLE_ROOT_PASSWORD: "test-root-password",
		MAPLE_DEFAULT_ORG_ID: "default",
		MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
		MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: LOOKUP_HMAC_KEY,
	}),
)

const makeLayer = (testDb: TestDb) =>
	SourcesService.layer.pipe(Layer.provide(testDb.layer), Layer.provide(EnvTestLive), Layer.provide(config))

const orgA = Schema.decodeSync(OrgId)("org_a")
const orgB = Schema.decodeSync(OrgId)("org_b")
const user = Schema.decodeSync(UserId)("user_a")

/**
 * An integration source as its service creates it, with what its poller last reported. Fixture
 * rows reuse their own id as their source's.
 */
const insertSource = (
	testDb: TestDb,
	id: string,
	platform: string,
	name: string,
	poll: { readonly okAt?: number; readonly error?: string; readonly disconnected?: boolean } = {},
) =>
	Effect.promise(() =>
		executeSql(
			testDb,
			`INSERT INTO sources (id, org_id, name, platform, kind, last_poll_ok_at, last_poll_error,
				disconnected_at, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, 'integration', $5, $6, CASE WHEN $7 THEN now() END, now(), now())`,
			[
				id,
				orgA,
				name,
				platform,
				poll.okAt === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(poll.okAt)),
				poll.error ?? null,
				poll.disconnected === true,
			],
		),
	)

const ownSources = (keys: SourcesService["Service"], orgId: OrgId) =>
	keys.list(orgId).pipe(Effect.map((sources) => Arr.filter(sources, (source) => source.kind !== "default")))

describe("SourcesService", () => {
	it.effect("creates a source whose token is stored only as its lookup hash", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const keys = yield* SourcesService
					const created = yield* keys.create(
						orgA,
						user,
						new CreateSourceRequest({
							platform: "nodejs",
							name: "  Checkout staging  ",
							allowedSignals: ["traces", "logs", "traces"],
							rateLimitRps: 200,
							resourceAttributes: [{ key: " service.name ", value: "checkout", mode: "set" }],
						}),
					)

					assert.isTrue(Str.startsWith("maple_src_")(created.secret))
					assert.isTrue(Str.startsWith(created.source.keyPrefix ?? "-")(created.secret))
					assert.strictEqual(created.source.name, "Checkout staging")
					assert.deepStrictEqual(created.source.allowedSignals, ["traces", "logs"])
					assert.deepStrictEqual(created.source.resourceAttributes, [
						{ key: "service.name", value: "checkout", mode: "set" },
					])

					const row = yield* Effect.promise(() =>
						queryFirstRow<{ key_hash: string }>(
							testDb,
							"SELECT key_hash FROM sources WHERE id = $1",
							[created.source.id],
						),
					)
					assert.strictEqual(row?.key_hash, hashIngestKey(created.secret, LOOKUP_HMAC_KEY))

					const listed = yield* keys.list(orgA)
					assert.deepStrictEqual(
						Arr.map(listed, (source) => source.kind),
						["default", "token"],
					)
					assert.deepStrictEqual(listed[1], created.source)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// rejects reserved, duplicate and out-of-range settings
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const keys = yield* SourcesService
					const attempt = (request: CreateSourceRequest) =>
						keys.create(orgA, user, request).pipe(
							Effect.flip,
							Effect.map((error) => error._tag),
						)

					const reserved = yield* attempt(
						new CreateSourceRequest({
							platform: "nodejs",
							name: "a",
							resourceAttributes: [{ key: "maple_org_id", value: "other", mode: "set" }],
						}),
					)
					const duplicate = yield* attempt(
						new CreateSourceRequest({
							platform: "nodejs",
							name: "a",
							resourceAttributes: [
								{ key: "env", value: "a", mode: "set" },
								{ key: "env", value: "b", mode: "default" },
							],
						}),
					)
					const rate = yield* attempt(
						new CreateSourceRequest({ platform: "nodejs", name: "a", rateLimitRps: 0 }),
					)
					const signals = yield* attempt(
						new CreateSourceRequest({ platform: "nodejs", name: "a", allowedSignals: [] }),
					)
					const name = yield* attempt(new CreateSourceRequest({ platform: "nodejs", name: "   " }))
					const expiry = yield* attempt(
						new CreateSourceRequest({ platform: "nodejs", name: "a", expiresAtMs: 0 }),
					)
					const reservedCase = yield* attempt(
						new CreateSourceRequest({
							platform: "nodejs",
							name: "a",
							resourceAttributes: [{ key: "Maple_Org_Id", value: "other", mode: "set" }],
						}),
					)
					const emptyValue = yield* attempt(
						new CreateSourceRequest({
							platform: "nodejs",
							name: "a",
							resourceAttributes: [{ key: "service.name", value: "", mode: "default" }],
						}),
					)
					const description = yield* attempt(
						new CreateSourceRequest({
							platform: "nodejs",
							name: "a",
							description: Str.repeat(501)("x"),
						}),
					)

					assert.deepStrictEqual(
						[
							reserved,
							duplicate,
							rate,
							signals,
							name,
							expiry,
							reservedCase,
							emptyValue,
							description,
						],
						Array(9).fill("@maple/http/errors/SourceValidationError"),
					)
					assert.deepStrictEqual(yield* ownSources(keys, orgA), [])
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
		}),
	)

	it.effect("a browser source gets a public token, on create and on roll", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const keys = yield* SourcesService
					const created = yield* keys.create(
						orgA,
						user,
						new CreateSourceRequest({ platform: "browser", name: "Web" }),
					)
					assert.isTrue(Str.startsWith("maple_src_pk_")(created.secret))
					assert.strictEqual(created.source.keyPrefix?.length, "maple_src_pk_".length + 5)
					assert.isTrue(Str.startsWith(created.source.keyPrefix ?? "-")(created.secret))

					const rolled = yield* keys.roll(orgA, user, created.source.id)
					assert.isTrue(Str.startsWith("maple_src_pk_")(rolled.secret))

					const server = yield* keys.create(
						orgA,
						user,
						new CreateSourceRequest({ platform: "nodejs", name: "API" }),
					)
					assert.isFalse(Str.startsWith("maple_src_pk_")(server.secret))
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// roll replaces the secret but keeps the id and settings
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const keys = yield* SourcesService
					const created = yield* keys.create(
						orgA,
						user,
						new CreateSourceRequest({ platform: "nodejs", name: "k", rateLimitRps: 5 }),
					)
					const rolled = yield* keys.roll(orgA, user, created.source.id)

					assert.notStrictEqual(rolled.secret, created.secret)
					assert.strictEqual(rolled.source.id, created.source.id)
					assert.strictEqual(rolled.source.rateLimitRps, 5)

					const oldHashRow = yield* Effect.promise(() =>
						queryFirstRow<{ id: string }>(testDb, "SELECT id FROM sources WHERE key_hash = $1", [
							hashIngestKey(created.secret, LOOKUP_HMAC_KEY),
						]),
					)
					assert.isUndefined(oldHashRow)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// keeps sources isolated by org
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const keys = yield* SourcesService
					const created = yield* keys.create(
						orgA,
						user,
						new CreateSourceRequest({ platform: "nodejs", name: "k" }),
					)

					const errors = yield* Effect.all([
						keys.get(orgB, created.source.id).pipe(Effect.flip),
						keys
							.update(orgB, user, created.source.id, new UpdateSourceRequest({ name: "x" }))
							.pipe(Effect.flip),
						keys.pause(orgB, user, created.source.id, null).pipe(Effect.flip),
						keys.resume(orgB, user, created.source.id).pipe(Effect.flip),
						keys.roll(orgB, user, created.source.id).pipe(Effect.flip),
						keys.delete(orgB, created.source.id).pipe(Effect.flip),
					])

					assert.deepStrictEqual(
						Arr.map(errors, (error) => error._tag),
						Array(6).fill("@maple/http/errors/SourceNotFoundError"),
					)
					assert.deepStrictEqual(yield* ownSources(keys, orgB), [])
					assert.strictEqual((yield* keys.get(orgA, created.source.id)).status, "active")
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// caps an organization at 100 sources
				const testDb = freshDb()

				yield* Effect.gen(function* () {
					const keys = yield* SourcesService
					yield* Effect.forEach(
						Array.from({ length: 100 }, (_, index) => index),
						(index) =>
							keys.create(
								orgA,
								user,
								new CreateSourceRequest({ platform: "nodejs", name: `k${index}` }),
							),
					)
					const overCap = yield* keys
						.create(orgA, user, new CreateSourceRequest({ platform: "nodejs", name: "k100" }))
						.pipe(Effect.flip)

					assert.strictEqual(overCap._tag, "@maple/http/errors/SourceValidationError")
					assert.strictEqual((yield* ownSources(keys, orgA)).length, 100)
					assert.isTrue(
						(yield* keys.create(
							orgB,
							user,
							new CreateSourceRequest({ platform: "nodejs", name: "b" }),
						)).secret.length > 0,
					)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
		}),
	)

	it.effect("accepts an unchanged past expiry on update", () => {
		const testDb = freshDb()

		return Effect.gen(function* () {
			const keys = yield* SourcesService
			const created = yield* keys.create(
				orgA,
				user,
				new CreateSourceRequest({ platform: "nodejs", name: "k", expiresAtMs: 5_000 }),
			)
			yield* TestClock.adjust("10 seconds")
			const updated = yield* keys.update(
				orgA,
				user,
				created.source.id,
				new UpdateSourceRequest({ name: "renamed", expiresAtMs: 5_000 }),
			)
			const moved = yield* keys
				.update(orgA, user, created.source.id, new UpdateSourceRequest({ expiresAtMs: 6_000 }))
				.pipe(Effect.flip)

			assert.strictEqual(updated.name, "renamed")
			assert.strictEqual(moved._tag, "@maple/http/errors/SourceValidationError")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("reports an expired source as expired even while paused", () => {
		const testDb = freshDb()

		return Effect.gen(function* () {
			const keys = yield* SourcesService
			const created = yield* keys.create(
				orgA,
				user,
				new CreateSourceRequest({ platform: "nodejs", name: "k", expiresAtMs: 5_000 }),
			)
			yield* keys.pause(orgA, user, created.source.id, null)
			yield* TestClock.adjust("10 seconds")
			assert.strictEqual((yield* keys.get(orgA, created.source.id)).status, "expired")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("lists one default source per org that only takes a name and description", () => {
		const testDb = freshDb()

		return Effect.gen(function* () {
			const keys = yield* SourcesService
			const [first] = yield* keys.list(orgA)
			const [again] = yield* keys.list(orgA)
			assert.strictEqual(first?.id, again?.id)
			assert.strictEqual(first?.kind, "default")
			assert.isNull(first?.keyPrefix)
			if (first === undefined) return

			const renamed = yield* keys.update(
				orgA,
				user,
				first.id,
				new UpdateSourceRequest({ name: "Prod" }),
			)
			assert.strictEqual(renamed.name, "Prod")

			const refused = yield* Effect.all([
				keys
					.update(orgA, user, first.id, new UpdateSourceRequest({ rateLimitRps: 5 }))
					.pipe(Effect.flip),
				keys.pause(orgA, user, first.id, null).pipe(Effect.flip),
				keys.roll(orgA, user, first.id).pipe(Effect.flip),
				keys.delete(orgA, first.id).pipe(Effect.flip),
			])
			assert.deepStrictEqual(
				Arr.map(refused, (error) => error._tag),
				Array(4).fill("@maple/http/errors/SourceValidationError"),
			)
			assert.strictEqual((yield* keys.list(orgA)).length, 1)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("reads an AWS source's health from its metric stream, not from the role check", () => {
		const testDb = freshDb()
		const now = 2 * 3_600_000
		const iso = (ms: number | null) => (ms === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ms)))
		const insertAws = (
			id: string,
			name: string,
			connection: {
				readonly verifiedAt: number
				readonly stream: boolean
				readonly streamChangedAt?: number
				readonly receivedAt?: number
				/** The gateway's stamp on the source row; the delivery time unless it lags. */
				readonly lastUsedAt?: number
				readonly error?: string
			},
		) =>
			Effect.gen(function* () {
				// Every one of them passed its last role check a minute ago.
				yield* insertSource(testDb, id, "aws", name, { okAt: now - 60_000 })
				yield* Effect.promise(() =>
					executeSql(testDb, `UPDATE sources SET last_used_at = $2 WHERE id = $1;`, [
						id,
						iso(connection.lastUsedAt ?? connection.receivedAt ?? null),
					]),
				)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`INSERT INTO aws_connections (id, org_id, source_id, account_id, modules, verified_at,
							metric_stream, metric_stream_changed_at, stream_last_received_at, stream_last_error, created_by,
							created_at, updated_at)
						 VALUES ($1, $2, $1, $3, '[]', $4, $5, $6, $7, $8, 'user_a', now(), now())`,
						[
							id,
							orgA,
							Str.slice(-12)(id),
							iso(connection.verifiedAt),
							connection.stream
								? JSON.stringify({ regions: ["us-east-1"], namespaces: ["AWS/ECS"] })
								: null,
							iso(connection.streamChangedAt ?? null),
							iso(connection.receivedAt ?? null),
							connection.error ?? null,
						],
					),
				)
			})

		return Effect.gen(function* () {
			const keys = yield* SourcesService
			yield* TestClock.adjust("2 hours")
			yield* insertAws("6a1e2f3a-0000-4000-8000-000000000001", "off", {
				verifiedAt: now - 3_600_000,
				stream: false,
			})
			yield* insertAws("6a1e2f3a-0000-4000-8000-000000000002", "just deployed", {
				verifiedAt: now - 5 * 60_000,
				stream: true,
			})
			yield* insertAws("6a1e2f3a-0000-4000-8000-000000000003", "never delivered", {
				verifiedAt: now - 3_600_000,
				stream: true,
			})
			// A stream turned on long after the role is due its first delivery from then, not from the role.
			yield* insertAws("6a1e2f3a-0000-4000-8000-000000000007", "stream just added", {
				verifiedAt: now - 3_600_000,
				stream: true,
				streamChangedAt: now - 5 * 60_000,
			})
			yield* insertAws("6a1e2f3a-0000-4000-8000-000000000004", "refused", {
				verifiedAt: now - 3_600_000,
				stream: true,
				receivedAt: now - 2 * 60_000,
				error: "This Maple organization is over its plan limit",
			})
			yield* insertAws("6a1e2f3a-0000-4000-8000-000000000005", "streaming", {
				verifiedAt: now - 3_600_000,
				stream: true,
				receivedAt: now - 2 * 60_000,
			})
			yield* insertAws("6a1e2f3a-0000-4000-8000-000000000006", "stopped", {
				verifiedAt: now - 3_600_000,
				stream: true,
				receivedAt: now - 3_600_000,
			})
			// Deliveries arrive, but the source row's stamp stopped an hour and a half ago.
			yield* insertAws("6a1e2f3a-0000-4000-8000-000000000008", "streaming, row lags", {
				verifiedAt: now - 3_600_000,
				stream: true,
				receivedAt: now - 2 * 60_000,
				lastUsedAt: now - 90 * 60_000,
			})

			const sources = yield* ownSources(keys, orgA)
			assert.deepStrictEqual(
				Arr.map(sources, (source) => [
					source.name,
					source.health.status,
					source.health.problem,
				]).sort(),
				[
					["just deployed", "pending", null],
					[
						"never delivered",
						"failing",
						"No metrics have arrived. Run the setup script again to deploy the metric stream",
					],
					["off", "paused", "No metric stream: Maple receives nothing from this account"],
					["refused", "failing", "This Maple organization is over its plan limit"],
					["stopped", "stale", "No data in the last 30 minutes"],
					["stream just added", "pending", null],
					["streaming, row lags", "healthy", null],
					["streaming", "healthy", null],
				],
			)
			// Last data is the last delivery: a passing role check is not data.
			assert.strictEqual(
				Option.getOrUndefined(Arr.findFirst(sources, (source) => source.name === "streaming"))?.health
					.lastDataAt,
				DateTime.formatIso(DateTime.makeUnsafe(now - 2 * 60_000)),
			)
			assert.isNull(
				Option.getOrUndefined(Arr.findFirst(sources, (source) => source.name === "never delivered"))
					?.health.lastDataAt,
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("reads a revoked GitHub installation as disconnected", () => {
		const testDb = freshDb()
		const insertInstallation = (id: string, login: string, status: string) =>
			Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO vcs_installations (id, org_id, source_id, provider, external_installation_id, account_login, account_type, external_account_id, status, installed_by_user_id, created_at, updated_at)
					 VALUES ($1, $2, $1, 'github', $3, $4, 'Organization', $3, $5, 'user_a', now(), now())`,
					[id, orgA, `ext-${login}`, login, status],
				),
			)

		return Effect.gen(function* () {
			const keys = yield* SourcesService
			yield* insertSource(testDb, "7a1e2f3a-0000-4000-8000-000000000001", "github", "GitHub acme")
			yield* insertSource(testDb, "7a1e2f3a-0000-4000-8000-000000000002", "github", "GitHub globex", {
				error: "The GitHub installation is suspended",
				disconnected: true,
			})
			yield* insertInstallation("7a1e2f3a-0000-4000-8000-000000000001", "acme", "active")
			yield* insertInstallation("7a1e2f3a-0000-4000-8000-000000000002", "globex", "suspended")

			const sources = yield* ownSources(keys, orgA)
			assert.deepStrictEqual(
				Arr.map(sources, (source) => [source.name, source.platform, source.health.status]).sort(),
				[
					["GitHub acme", "github", "pending"],
					["GitHub globex", "github", "disconnected"],
				],
			)
			assert.strictEqual(
				Option.getOrUndefined(Arr.findFirst(sources, (source) => source.name === "GitHub globex"))
					?.health.problem,
				"The GitHub installation is suspended",
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
})
