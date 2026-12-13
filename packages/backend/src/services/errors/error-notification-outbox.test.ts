import { randomUUID } from "node:crypto"
import { afterEach, assert, it } from "@effect/vitest"
import { Clock, Effect } from "effect"
import { TestClock } from "effect/testing"
import * as PG from "@maple-dev/effect-orm/postgres"
import { ErrorNotificationDeliveries } from "@maple/db/tables"
import { AlertDestinationId, OrgId } from "@maple/primitives"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { makeErrorDatabaseExecute } from "./error-persistence"
import { makeErrorNotificationOutbox } from "./error-notification-outbox"

const databases: TestDb[] = []
afterEach(() => cleanupTestDbs(databases))

it.effect("invalid payloads and exhausted deliveries release their claims and stay failed", () =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		const row = {
			orgId: OrgId.make("org_outbox"),
			destinationId: AlertDestinationId.make(randomUUID()),
			status: "queued" as const,
			scheduledAt: now,
			claimedAt: null,
			claimExpiresAt: null,
			claimedBy: null,
			attemptedAt: null,
			errorMessage: null,
			createdAt: now,
			updatedAt: now,
		}
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorNotificationDeliveries).values([
					{ ...row, id: randomUUID(), deliveryKey: "invalid", payloadJson: {}, attemptCount: 0 },
					{
						...row,
						id: randomUUID(),
						deliveryKey: "exhausted",
						attemptCount: 4,
						payloadJson: {
							kind: "resolve",
							issueId: randomUUID(),
							incidentId: randomUUID(),
							serviceName: "checkout",
							exceptionType: "TypeError",
							severity: "warning",
							threshold: 1,
							count: 0,
						},
					},
				]),
			),
		)

		const sent: string[] = []
		const drain = makeErrorNotificationOutbox(
			makeErrorDatabaseExecute(database, "ErrorsService"),
			{
				dispatch: (_orgId, _destinations, request) =>
					Effect.sync(() => {
						sent.push(request.deliveryKey)
						return { delivered: 0, failed: 1, destinations: [] }
					}),
			},
			(id) => `/errors/issues/${id}`,
		)
		yield* drain()
		yield* TestClock.adjust("1 hour")
		yield* drain()

		assert.deepStrictEqual(sent, ["exhausted"])
		const deliveries = yield* database.execute((db) =>
			db.run(PG.from(ErrorNotificationDeliveries).select()),
		)
		assert.lengthOf(deliveries, 2)
		for (const delivery of deliveries) {
			assert.equal(delivery.status, "failed")
			assert.equal(delivery.attemptCount, delivery.deliveryKey === "invalid" ? 1 : 5)
			assert.isNull(delivery.claimedAt)
			assert.isNull(delivery.claimExpiresAt)
			assert.isNull(delivery.claimedBy)
		}
	}).pipe(Effect.provide(createTestDb(databases).layer)),
)
