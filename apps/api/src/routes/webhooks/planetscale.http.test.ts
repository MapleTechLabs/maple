import { floor } from "@maple/math"
import { IntegrationsValidationError, OrgId } from "@maple/domain/http"
import { createHmac } from "node:crypto"
import { afterEach, assert, describe, it } from "@effect/vitest"
import * as PG from "@maple-dev/effect-orm/postgres"
import { PlanetscaleConnections, PlanetscaleDatabases } from "@maple/db/tables"
import { SourceId } from "@maple/primitives"
import { DateTime, ConfigProvider, Context, Effect, Layer, Option, Schema, String as Str } from "effect"
import { FetchHttpClient, HttpRouter } from "effect/http"
import { parseSecretKeyring, sealSecret } from "@maple/backend/platform/SecretBox"
import { planetScaleDatabaseWebhookSecretSlot } from "@maple/backend/platform/secret-slots"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { EnvTestLive } from "@maple/backend/testing/env-test-support"
import {
	cleanupTestDbs,
	createTestDb,
	insertTestSource,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import {
	MAX_PLANETSCALE_WEBHOOK_QUEUE_BYTES,
	PlanetScaleWebhookQueue,
	PlanetScaleWebhookQueueError,
	PlanetScaleWebhookJob,
} from "@maple/backend/services/integrations/planetscale/PlanetScaleWebhookQueue"
import { PLANETSCALE_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS } from "@maple/backend/services/integrations/planetscale/webhook-events"
import { PlanetScaleConnectionService } from "@maple/backend/services/integrations/PlanetScaleConnectionService"
import { PlanetScaleWebhookService } from "@maple/backend/services/integrations/PlanetScaleWebhookService"
import { PlanetScaleWebhookRouter } from "./planetscale.http"

const trackedDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(trackedDbs))

const ENCRYPTION_KEY = Buffer.alloc(32, 5)
const SECRET = "planetscale-webhook-secret"
const CONNECTION_ID = "ps-connection-1"
const WEBHOOK_PATH = `/api/integrations/planetscale/webhook/${CONNECTION_ID}`
const freshTimestamp = () => floor(DateTime.nowUnsafe().epochMilliseconds / 1_000)
const testBody = () =>
	JSON.stringify({
		timestamp: freshTimestamp(),
		event: "webhook.test",
		organization: "acme",
		database: "shop",
	})

const makeConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: ENCRYPTION_KEY.toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
		}),
	)

const makeRouterLayer = (
	testDb: TestDb,
	send: (job: PlanetScaleWebhookJob) => Effect.Effect<void, PlanetScaleWebhookQueueError> = () =>
		Effect.void,
) =>
	PlanetScaleWebhookRouter.pipe(
		Layer.provide(Layer.mergeAll(PlanetScaleConnectionService.layer, PlanetScaleWebhookService.layer)),
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(testDb.layer),
		Layer.provide(
			Layer.succeed(PlanetScaleWebhookQueue, {
				// The queue carries the encoded body; decode it back to the job the producer built.
				send: (prepared) =>
					Schema.decodeEffect(PlanetScaleWebhookJob)(prepared.body).pipe(
						Effect.orDie,
						Effect.flatMap(send),
					),
			}),
		),
		Layer.provide(EnvTestLive),
		Layer.provide(makeConfig()),
	)

const asSourceId = Schema.decodeUnknownSync(SourceId)

/** The connection, and the `shop` database carrying the secret of the webhook Maple registered on it. */
const seedConnection = (testDb: TestDb) =>
	Effect.gen(function* () {
		const database = yield* Database
		const sealError = (message: string) => new IntegrationsValidationError({ message })
		const keyring = yield* parseSecretKeyring(
			{ primary: ENCRYPTION_KEY.toString("base64"), decryptOnly: Option.none() },
			sealError,
		).pipe(Effect.orDie)
		const encrypted = yield* sealSecret(
			keyring,
			planetScaleDatabaseWebhookSecretSlot,
			{ orgId: "org_1", id: "psdb-row-1" },
			SECRET,
			sealError,
		).pipe(Effect.orDie)
		const now = Date.parse("2026-07-11T00:00:00.000Z")
		const sourceId = yield* Effect.promise(() =>
			insertTestSource(testDb, { orgId: "org_1", platform: "planetscale" }).then(asSourceId),
		)
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(PlanetscaleConnections).values({
					id: CONNECTION_ID,
					orgId: OrgId.make("org_1"),
					sourceId,
					psOrganization: "acme",
					connectedByUserId: "user_1",
					createdAt: now,
					updatedAt: now,
				}),
			),
		)
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(PlanetscaleDatabases).values({
					id: "psdb-row-1",
					orgId: OrgId.make("org_1"),
					databaseId: "db_1",
					name: "shop",
					webhookId: "wh_1",
					webhookSecretCiphertext: encrypted.ciphertext,
					webhookSecretIv: encrypted.iv,
					webhookSecretTag: encrypted.tag,
					createdAt: now,
					updatedAt: now,
				}),
			),
		)
	}).pipe(Effect.orDie)

describe("PlanetScaleWebhookRouter", () => {
	it.effect("verifies each delivery with its database's webhook secret", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const database = yield* Database
			const handlerContext = Context.make(Database, database)
			yield* seedConnection(testDb)

			const { handler, dispose } = HttpRouter.toWebHandler(makeRouterLayer(testDb), {
				disableLogger: true,
			})

			yield* Effect.gen(function* () {
				const body = testBody()
				const unknown = yield* Effect.promise(() =>
					handler(
						new Request("http://api.localhost/api/integrations/planetscale/webhook/unknown", {
							method: "POST",
							body,
						}),
						handlerContext,
					),
				)
				assert.strictEqual(unknown.status, 404)

				const rejected = yield* Effect.promise(() =>
					handler(
						new Request(`http://api.localhost${WEBHOOK_PATH}`, {
							method: "POST",
							headers: { "x-planetscale-signature": "invalid" },
							body,
						}),
						handlerContext,
					),
				)
				assert.strictEqual(rejected.status, 401)

				// An unsigned delivery is refused whatever it carries, and an oversized one is never parsed.
				const unsigned = yield* Effect.promise(() =>
					handler(
						new Request(`http://api.localhost${WEBHOOK_PATH}`, { method: "POST", body }),
						handlerContext,
					),
				)
				assert.strictEqual(unsigned.status, 401)
				const oversized = yield* Effect.promise(() =>
					handler(
						new Request(`http://api.localhost${WEBHOOK_PATH}`, {
							method: "POST",
							headers: { "x-planetscale-signature": "invalid" },
							body: Str.repeat(1024 * 1024 + 1)("x"),
						}),
						handlerContext,
					),
				)
				assert.strictEqual(oversized.status, 413)

				// A database Maple registered no webhook on has no secret a signature could match.
				const otherDatabase = JSON.stringify({
					timestamp: freshTimestamp(),
					event: "webhook.test",
					organization: "acme",
					database: "other",
				})
				const unregistered = yield* Effect.promise(() =>
					handler(
						new Request(`http://api.localhost${WEBHOOK_PATH}`, {
							method: "POST",
							headers: {
								"x-planetscale-signature": createHmac("sha256", SECRET)
									.update(otherDatabase, "utf8")
									.digest("hex"),
							},
							body: otherDatabase,
						}),
						handlerContext,
					),
				)
				assert.strictEqual(unregistered.status, 401)

				const signature = createHmac("sha256", SECRET).update(body, "utf8").digest("hex")
				const accepted = yield* Effect.promise(() =>
					handler(
						new Request(`http://api.localhost${WEBHOOK_PATH}`, {
							method: "POST",
							headers: { "x-planetscale-signature": signature },
							body,
						}),
						handlerContext,
					),
				)
				assert.strictEqual(accepted.status, 200)
				assert.strictEqual(yield* Effect.promise(() => accepted.text()), "ok")
			}).pipe(Effect.ensuring(Effect.promise(dispose)))
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect("durably enqueues issue events before returning 202", () => {
		const testDb = createTestDb(trackedDbs)
		const jobs: PlanetScaleWebhookJob[] = []
		return Effect.gen(function* () {
			const database = yield* Database
			yield* seedConnection(testDb)
			const issueBody = JSON.stringify({
				timestamp: freshTimestamp(),
				event: "branch.out_of_memory",
				organization: "acme",
				database: "shop",
				resource: { name: "main" },
			})
			const signature = createHmac("sha256", SECRET).update(issueBody, "utf8").digest("hex")
			const { handler, dispose } = HttpRouter.toWebHandler(
				makeRouterLayer(testDb, (job) => Effect.sync(() => jobs.push(job))),
				{ disableLogger: true },
			)

			yield* Effect.gen(function* () {
				const rejected = yield* Effect.promise(() =>
					handler(
						new Request(`http://api.localhost${WEBHOOK_PATH}`, {
							method: "POST",
							headers: { "x-planetscale-signature": "invalid" },
							body: issueBody,
						}),
						Context.make(Database, database),
					),
				)
				assert.strictEqual(rejected.status, 401)
				assert.strictEqual(jobs.length, 0)

				// Timestamp-less deliveries are rejected with 400 so they cannot bypass receipt dedupe.
				const timestampLessBody = JSON.stringify({
					event: "branch.out_of_memory",
					organization: "acme",
					database: "shop",
				})
				const timestampLess = yield* Effect.promise(() =>
					handler(
						new Request(`http://api.localhost${WEBHOOK_PATH}`, {
							method: "POST",
							headers: {
								"x-planetscale-signature": createHmac("sha256", SECRET)
									.update(timestampLessBody, "utf8")
									.digest("hex"),
							},
							body: timestampLessBody,
						}),
						Context.make(Database, database),
					),
				)
				assert.strictEqual(timestampLess.status, 400)
				assert.strictEqual(jobs.length, 0)

				const oversizedBody = JSON.stringify({
					timestamp: freshTimestamp(),
					event: "branch.out_of_memory",
					organization: "acme",
					database: "shop",
					resource: { payload: Str.repeat(MAX_PLANETSCALE_WEBHOOK_QUEUE_BYTES)("x") },
				})
				const oversized = yield* Effect.promise(() =>
					handler(
						new Request(`http://api.localhost${WEBHOOK_PATH}`, {
							method: "POST",
							headers: {
								"x-planetscale-signature": createHmac("sha256", SECRET)
									.update(oversizedBody, "utf8")
									.digest("hex"),
							},
							body: oversizedBody,
						}),
						Context.make(Database, database),
					),
				)
				assert.strictEqual(oversized.status, 413)
				assert.strictEqual(jobs.length, 0)

				const accepted = yield* Effect.promise(() =>
					handler(
						new Request(`http://api.localhost${WEBHOOK_PATH}`, {
							method: "POST",
							headers: { "x-planetscale-signature": signature },
							body: issueBody,
						}),
						Context.make(Database, database),
					),
				)
				assert.strictEqual(accepted.status, 202)
				assert.strictEqual(jobs.length, 1)
				assert.strictEqual(jobs[0]?.kind, "planetscale-webhook")
				assert.strictEqual(jobs[0]?.orgId, "org_1")
				assert.strictEqual(jobs[0]?.connectionId, CONNECTION_ID)
				assert.strictEqual(
					(jobs[0]?.event.data as { readonly event: string } | undefined)?.event,
					"branch.out_of_memory",
				)
				assert.strictEqual(jobs[0]?.event.type, "dev.maple.planetscale.webhook.received.v1")
				assert.strictEqual(jobs[0]?.event.tenantid, "org_1")
			}).pipe(Effect.ensuring(Effect.promise(dispose)))
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect("enqueues every verified factual event before downstream classification", () => {
		const testDb = createTestDb(trackedDbs)
		const jobs: PlanetScaleWebhookJob[] = []
		return Effect.gen(function* () {
			const database = yield* Database
			yield* seedConnection(testDb)
			const { handler, dispose } = HttpRouter.toWebHandler(
				makeRouterLayer(testDb, (job) => Effect.sync(() => jobs.push(job))),
				{ disableLogger: true },
			)

			const post = (payload: Record<string, unknown>) => {
				const body = JSON.stringify({ timestamp: freshTimestamp(), ...payload })
				return Effect.promise(() =>
					handler(
						new Request(`http://api.localhost${WEBHOOK_PATH}`, {
							method: "POST",
							headers: {
								"x-planetscale-signature": createHmac("sha256", SECRET)
									.update(body, "utf8")
									.digest("hex"),
							},
							body,
						}),
						Context.make(Database, database),
					),
				)
			}

			yield* Effect.gen(function* () {
				// A deploy transition is not an issue, but it IS a chart marker —
				// before the timeline existed this returned 202 and enqueued nothing.
				const deploy = yield* post({
					event: "deploy_request.schema_applied",
					organization: "acme",
					database: "shop",
					resource: { number: 42 },
				})
				assert.strictEqual(deploy.status, 202)
				assert.strictEqual(jobs.length, 1)
				assert.strictEqual(
					(jobs[0]?.event.data as { readonly event: string } | undefined)?.event,
					"deploy_request.schema_applied",
				)

				const branchReady = yield* post({
					event: "branch.ready",
					organization: "acme",
					database: "shop",
					resource: { name: "main" },
				})
				assert.strictEqual(branchReady.status, 202)
				assert.strictEqual(jobs.length, 2)

				const unknown = yield* post({
					event: "branch.some_future_event",
					organization: "acme",
					database: "shop",
				})
				assert.strictEqual(unknown.status, 200)
				assert.strictEqual(jobs.length, 2)
			}).pipe(Effect.ensuring(Effect.promise(dispose)))
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect("acknowledges and drops a verified delivery while events are switched off", () => {
		const testDb = createTestDb(trackedDbs)
		const jobs: PlanetScaleWebhookJob[] = []
		return Effect.gen(function* () {
			const database = yield* Database
			yield* seedConnection(testDb)
			yield* database.execute((db) =>
				db.run(
					PG.update(PlanetscaleConnections)
						.set({ eventsEnabled: false })
						.where(($) => [$.id.eq(CONNECTION_ID)]),
				),
			)
			const body = JSON.stringify({
				timestamp: freshTimestamp(),
				event: "branch.anomaly",
				organization: "acme",
				database: "shop",
			})
			const signature = createHmac("sha256", SECRET).update(body, "utf8").digest("hex")
			const { handler, dispose } = HttpRouter.toWebHandler(
				makeRouterLayer(testDb, (job) => Effect.sync(() => jobs.push(job))),
				{ disableLogger: true },
			)

			yield* Effect.gen(function* () {
				const response = yield* Effect.promise(() =>
					handler(
						new Request(`http://api.localhost${WEBHOOK_PATH}`, {
							method: "POST",
							headers: { "x-planetscale-signature": signature },
							body,
						}),
						Context.make(Database, database),
					),
				)
				assert.strictEqual(response.status, 200)
				assert.strictEqual(jobs.length, 0)
			}).pipe(Effect.ensuring(Effect.promise(dispose)))
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect("returns 503 when durable enqueueing fails", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const database = yield* Database
			yield* seedConnection(testDb)
			const issueBody = JSON.stringify({
				timestamp: freshTimestamp(),
				event: "branch.anomaly",
				organization: "acme",
				database: "shop",
			})
			const signature = createHmac("sha256", SECRET).update(issueBody, "utf8").digest("hex")
			const { handler, dispose } = HttpRouter.toWebHandler(
				makeRouterLayer(testDb, () =>
					Effect.fail(new PlanetScaleWebhookQueueError({ message: "queue unavailable" })),
				),
				{ disableLogger: true },
			)

			yield* Effect.gen(function* () {
				const response = yield* Effect.promise(() =>
					handler(
						new Request(`http://api.localhost${WEBHOOK_PATH}`, {
							method: "POST",
							headers: { "x-planetscale-signature": signature },
							body: issueBody,
						}),
						Context.make(Database, database),
					),
				)
				assert.strictEqual(response.status, 503)
			}).pipe(Effect.ensuring(Effect.promise(dispose)))
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect("rejects replayed deliveries outside the timestamp tolerance window with 400", () => {
		const testDb = createTestDb(trackedDbs)
		const jobs: PlanetScaleWebhookJob[] = []
		return Effect.gen(function* () {
			const database = yield* Database
			yield* seedConnection(testDb)
			const { handler, dispose } = HttpRouter.toWebHandler(
				makeRouterLayer(testDb, (job) => Effect.sync(() => jobs.push(job))),
				{ disableLogger: true },
			)

			const post = (timestamp: number | null | undefined) => {
				const body = JSON.stringify({
					...(timestamp === undefined ? undefined : { timestamp }),
					event: "branch.out_of_memory",
					organization: "acme",
					database: "shop",
					resource: { name: "main" },
				})
				return Effect.promise(() =>
					handler(
						new Request(`http://api.localhost${WEBHOOK_PATH}`, {
							method: "POST",
							headers: {
								"x-planetscale-signature": createHmac("sha256", SECRET)
									.update(body, "utf8")
									.digest("hex"),
							},
							body,
						}),
						Context.make(Database, database),
					),
				)
			}

			yield* Effect.gen(function* () {
				const nowSec = freshTimestamp()
				const stalePast = yield* post(nowSec - PLANETSCALE_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS - 60)
				assert.strictEqual(stalePast.status, 400)

				const staleFuture = yield* post(nowSec + PLANETSCALE_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS + 60)
				assert.strictEqual(staleFuture.status, 400)

				const nullTs = yield* post(null)
				assert.strictEqual(nullTs.status, 400)

				const zeroTs = yield* post(0)
				assert.strictEqual(zeroTs.status, 400)

				assert.strictEqual(jobs.length, 0)

				// A delivery inside the window is accepted and enqueued.
				const withinWindow = yield* post(
					nowSec - PLANETSCALE_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS + 30,
				)
				assert.strictEqual(withinWindow.status, 202)
				assert.strictEqual(jobs.length, 1)
			}).pipe(Effect.ensuring(Effect.promise(dispose)))
		}).pipe(Effect.provide(testDb.layer))
	})
})
