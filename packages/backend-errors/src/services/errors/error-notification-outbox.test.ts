import { randomUUID } from "node:crypto"
import { afterEach, assert, it } from "@effect/vitest"
import { Array as Arr, Clock, Effect, Option } from "effect"
import { TestClock } from "effect/testing"
import * as PG from "@maple-dev/effect-orm/postgres"
import { ErrorIncidents, ErrorIssues, ErrorNotificationDeliveries } from "@maple/db/tables"
import { AlertDestinationId, ErrorIncidentId, ErrorIssueId, OrgId } from "@maple/primitives"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import type { NotificationRequest } from "@maple/backend-notifications/NotificationDispatcher"
import { buildChatAlertBlocks } from "@maple/backend-notifications/delivery/transports/chat"
import { makeErrorDatabaseExecute } from "./error-persistence"
import { makeErrorNotificationOutbox } from "./error-notification-outbox"
import { deliveryKeyForErrorNotification } from "./error-notification-routing"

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

it.effect("a page whose incident closed while it waited is never sent", () =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		const orgId = OrgId.make("org_outbox")
		const issueId = ErrorIssueId.make(randomUUID())
		const incidentIds = {
			open: ErrorIncidentId.make(randomUUID()),
			resolved: ErrorIncidentId.make(randomUUID()),
		}
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorIncidents).values(
					Arr.map(["open", "resolved"] as const, (status) => ({
						id: incidentIds[status],
						orgId,
						issueId,
						status,
						reason: "first_seen" as const,
						firstTriggeredAt: now,
						lastTriggeredAt: now,
						resolvedAt: null,
						createdAt: now,
						updatedAt: now,
					})),
				),
			),
		)
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorNotificationDeliveries).values(
					Arr.map(["open", "resolved"] as const, (status) => ({
						id: randomUUID(),
						orgId,
						destinationId: AlertDestinationId.make(randomUUID()),
						deliveryKey: status,
						attemptCount: 1,
						payloadJson: {
							kind: "open",
							issueId,
							incidentId: incidentIds[status],
							serviceName: "checkout",
							exceptionType: "TypeError",
							severity: "warning",
							threshold: 1,
							count: 1,
						},
						status: "queued" as const,
						scheduledAt: now,
						claimedAt: null,
						claimExpiresAt: null,
						claimedBy: null,
						attemptedAt: null,
						errorMessage: null,
						createdAt: now,
						updatedAt: now,
					})),
				),
			),
		)

		const sent: string[] = []
		yield* makeErrorNotificationOutbox(
			makeErrorDatabaseExecute(database, "ErrorsService"),
			{
				dispatch: (_orgId, _destinations, request) =>
					Effect.sync(() => {
						sent.push(request.deliveryKey)
						return {
							delivered: 1,
							skipped: 1,
							failed: 0,
							destinations: [
								{
									destinationId: AlertDestinationId.make(randomUUID()),
									destinationName: "Tickets",
									status: "delivered" as const,
									error: null,
									skipped: true as const,
								},
							],
						}
					}),
			},
			(id) => `/errors/issues/${id}`,
		)()

		// The destination was asked for the open one and chose to send nothing.
		assert.deepStrictEqual(sent, ["open"])
		const deliveries = yield* database.execute((db) =>
			db.run(PG.from(ErrorNotificationDeliveries).select("deliveryKey", "status")),
		)
		assert.sameDeepMembers(
			[...deliveries],
			[
				{ deliveryKey: "open", status: "skipped" },
				{ deliveryKey: "resolved", status: "silenced" },
			],
		)
	}).pipe(Effect.provide(createTestDb(databases).layer)),
)

it.effect("a page queued when a merge closed its incident is sent, one closed before the merge is not", () =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		const orgId = OrgId.make("org_outbox")
		const issueId = ErrorIssueId.make(randomUUID())
		const incidents = [
			{ id: ErrorIncidentId.make(randomUUID()), key: "closed by the merge", resolvedAt: now },
			{ id: ErrorIncidentId.make(randomUUID()), key: "closed before it", resolvedAt: now - 60_000 },
		]
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorIssues).values({
					id: issueId,
					orgId,
					fingerprintHash: "1",
					serviceName: "checkout",
					exceptionType: "TypeError",
					exceptionMessage: "boom",
					topFrame: "",
					firstSeenAt: now,
					lastSeenAt: now,
					mergedIntoIssueId: ErrorIssueId.make(randomUUID()),
					archivedAt: now,
					createdAt: now,
					updatedAt: now,
				}),
			),
		)
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorIncidents).values(
					Arr.map(incidents, ({ id, resolvedAt }) => ({
						id,
						orgId,
						issueId,
						status: "resolved" as const,
						reason: "first_seen" as const,
						firstTriggeredAt: now,
						lastTriggeredAt: now,
						resolvedAt,
						createdAt: now,
						updatedAt: now,
					})),
				),
			),
		)
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorNotificationDeliveries).values(
					Arr.map(incidents, ({ id: incidentId, key }) => ({
						id: randomUUID(),
						orgId,
						destinationId: AlertDestinationId.make(randomUUID()),
						deliveryKey: key,
						attemptCount: 1,
						payloadJson: {
							kind: "open" as const,
							issueId,
							incidentId,
							serviceName: "checkout",
							exceptionType: "TypeError",
							severity: "warning",
							threshold: 1,
							count: 1,
						},
						status: "queued" as const,
						scheduledAt: now,
						claimedAt: null,
						claimExpiresAt: null,
						claimedBy: null,
						attemptedAt: null,
						errorMessage: null,
						createdAt: now,
						updatedAt: now,
					})),
				),
			),
		)

		const sent: string[] = []
		yield* makeErrorNotificationOutbox(
			makeErrorDatabaseExecute(database, "ErrorsService"),
			{
				dispatch: (_orgId, _destinations, request) =>
					Effect.sync(() => {
						sent.push(request.deliveryKey)
						return { delivered: 1, failed: 0, destinations: [] }
					}),
			},
			(id) => `/errors/issues/${id}`,
		)()
		assert.deepStrictEqual(sent, ["closed by the merge"])
	}).pipe(Effect.provide(createTestDb(databases).layer)),
)

it.effect("a resolve waits while another drain is still sending its page", () =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		const orgId = OrgId.make("org_outbox")
		const issueId = ErrorIssueId.make(randomUUID())
		const incidentId = ErrorIncidentId.make(randomUUID())
		const destinationId = AlertDestinationId.make(randomUUID())
		const key = (kind: "open" | "resolve") =>
			deliveryKeyForErrorNotification(orgId, incidentId, kind, null)
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorNotificationDeliveries).values(
					Arr.map(["open", "resolve"] as const, (kind) => ({
						id: randomUUID(),
						orgId,
						destinationId,
						deliveryKey: key(kind),
						attemptCount: kind === "open" ? 1 : 0,
						payloadJson: {
							kind,
							issueId,
							incidentId,
							serviceName: "checkout",
							exceptionType: "TypeError",
							severity: "warning",
							threshold: 1,
							count: 1,
						},
						status: kind === "open" ? ("processing" as const) : ("queued" as const),
						scheduledAt: now,
						claimedAt: kind === "open" ? now : null,
						claimExpiresAt: kind === "open" ? now + 30_000 : null,
						claimedBy: kind === "open" ? "another-drain" : null,
						attemptedAt: null,
						errorMessage: null,
						createdAt: now,
						updatedAt: now,
					})),
				),
			),
		)

		const sent: string[] = []
		const drain = makeErrorNotificationOutbox(
			makeErrorDatabaseExecute(database, "ErrorsService"),
			{
				dispatch: (_orgId, _destinations, request) =>
					Effect.sync(() => {
						sent.push(request.deliveryKey)
						return { delivered: 1, failed: 0, destinations: [] }
					}),
			},
			(id) => `/errors/issues/${id}`,
		)
		yield* drain()
		assert.deepStrictEqual(sent, [])

		yield* database.execute((db) =>
			db.run(
				PG.update(ErrorNotificationDeliveries)
					.set({ status: "success", claimedAt: null, claimExpiresAt: null, claimedBy: null })
					.where(($) => [$.deliveryKey.eq(key("open"))]),
			),
		)
		yield* drain()
		assert.deepStrictEqual(sent, [key("resolve")])
	}).pipe(Effect.provide(createTestDb(databases).layer)),
)

it.effect("a page closed before its first send takes its resolve with it", () =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		const orgId = OrgId.make("org_outbox")
		const issueId = ErrorIssueId.make(randomUUID())
		const incidentIds = {
			unsent: ErrorIncidentId.make(randomUUID()),
			retried: ErrorIncidentId.make(randomUUID()),
		}
		const cases = ["unsent", "retried"] as const
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorIncidents).values(
					Arr.map(cases, (name) => ({
						id: incidentIds[name],
						orgId,
						issueId,
						status: "resolved" as const,
						reason: "first_seen" as const,
						firstTriggeredAt: now,
						lastTriggeredAt: now,
						resolvedAt: now,
						createdAt: now,
						updatedAt: now,
					})),
				),
			),
		)
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorNotificationDeliveries).values(
					Arr.flatMap(cases, (name) => {
						const destinationId = AlertDestinationId.make(randomUUID())
						return Arr.map(["open", "resolve"] as const, (kind) => ({
							id: randomUUID(),
							orgId,
							destinationId,
							deliveryKey: deliveryKeyForErrorNotification(
								orgId,
								incidentIds[name],
								kind,
								"production",
							),
							attemptCount: name === "retried" && kind === "open" ? 1 : 0,
							payloadJson: {
								kind,
								issueId,
								incidentId: incidentIds[name],
								serviceName: "checkout",
								exceptionType: "TypeError",
								deploymentEnv: "production",
								severity: "warning",
								threshold: 1,
								count: 1,
							},
							status: "queued" as const,
							// The resolve is due on the next drain, as when Done lands during this one.
							scheduledAt: kind === "open" ? now : now + 60_000,
							claimedAt: null,
							claimExpiresAt: null,
							claimedBy: null,
							attemptedAt: null,
							errorMessage: null,
							createdAt: now,
							updatedAt: now,
						}))
					}),
				),
			),
		)

		yield* makeErrorNotificationOutbox(
			makeErrorDatabaseExecute(database, "ErrorsService"),
			{ dispatch: () => Effect.die("nothing is due to send") },
			(id) => `/errors/issues/${id}`,
		)()

		const deliveries = yield* database.execute((db) =>
			db.run(PG.from(ErrorNotificationDeliveries).select("deliveryKey", "status")),
		)
		const key = (name: (typeof cases)[number], kind: "open" | "resolve") =>
			deliveryKeyForErrorNotification(orgId, incidentIds[name], kind, "production")
		assert.sameDeepMembers(
			[...deliveries],
			[
				{ deliveryKey: key("unsent", "open"), status: "silenced" },
				{ deliveryKey: key("unsent", "resolve"), status: "silenced" },
				{ deliveryKey: key("retried", "open"), status: "silenced" },
				// An earlier attempt may have arrived, so this one is still owed.
				{ deliveryKey: key("retried", "resolve"), status: "queued" },
			],
		)
	}).pipe(Effect.provide(createTestDb(databases).layer)),
)

it.effect("a drain that lost its claim leaves the resolve another drain's page is owed", () =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		const orgId = OrgId.make("org_outbox")
		const issueId = ErrorIssueId.make(randomUUID())
		const incidentId = ErrorIncidentId.make(randomUUID())
		const destinationId = AlertDestinationId.make(randomUUID())
		const key = (kind: "open" | "resolve") =>
			deliveryKeyForErrorNotification(orgId, incidentId, kind, null)
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorIncidents).values({
					id: incidentId,
					orgId,
					issueId,
					status: "resolved",
					reason: "first_seen",
					firstTriggeredAt: now,
					lastTriggeredAt: now,
					resolvedAt: now,
					createdAt: now,
					updatedAt: now,
				}),
			),
		)
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorNotificationDeliveries).values(
					Arr.map(["open", "resolve"] as const, (kind) => ({
						id: randomUUID(),
						orgId,
						destinationId,
						deliveryKey: key(kind),
						attemptCount: 0,
						payloadJson: {
							kind,
							issueId,
							incidentId,
							serviceName: "checkout",
							exceptionType: "TypeError",
							severity: "warning",
							threshold: 1,
							count: 1,
						},
						status: "queued" as const,
						scheduledAt: kind === "open" ? now : now + 60_000,
						claimedAt: null,
						claimExpiresAt: null,
						claimedBy: null,
						attemptedAt: null,
						errorMessage: null,
						createdAt: now,
						updatedAt: now,
					})),
				),
			),
		)

		const dbExecute = makeErrorDatabaseExecute(database, "ErrorsService")
		const sentByAnotherDrain = dbExecute((db) =>
			db.run(
				PG.update(ErrorNotificationDeliveries)
					.set({
						status: "success",
						attemptCount: 2,
						claimedAt: null,
						claimExpiresAt: null,
						claimedBy: null,
					})
					.where(($) => [$.deliveryKey.eq(key("open")), $.status.eq("processing")])
					.returning("id"),
			),
		)
		let calls = 0
		// The due read, the claim, then the incident read: the claim is lost before the third.
		const racing: typeof dbExecute = (run) =>
			Effect.suspend(() => {
				calls += 1
				return calls === 3 ? Effect.andThen(sentByAnotherDrain, dbExecute(run)) : dbExecute(run)
			})
		yield* makeErrorNotificationOutbox(
			racing,
			{ dispatch: () => Effect.die("nothing is due to send") },
			(id) => `/errors/issues/${id}`,
		)()

		const deliveries = yield* database.execute((db) =>
			db.run(PG.from(ErrorNotificationDeliveries).select("deliveryKey", "status")),
		)
		assert.sameDeepMembers(
			[...deliveries],
			[
				{ deliveryKey: key("open"), status: "success" },
				{ deliveryKey: key("resolve"), status: "queued" },
			],
		)
	}).pipe(Effect.provide(createTestDb(databases).layer)),
)

it.effect("includes deployment environment in ruleName, groupKey, dedupeKey, and Slack card title", () =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		const orgId = OrgId.make("org_outbox_env")
		const destinationId = AlertDestinationId.make(randomUUID())
		const issueId = randomUUID()
		const incidentId = randomUUID()
		const baseRow = {
			orgId,
			destinationId,
			status: "queued" as const,
			attemptCount: 0,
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
					{
						...baseRow,
						id: randomUUID(),
						deliveryKey: "with-env",
						payloadJson: {
							kind: "open",
							issueId,
							incidentId,
							serviceName: "checkout-api",
							exceptionType: "TypeError",
							deploymentEnv: "qa",
							severity: "warning",
							threshold: 1,
							count: 3,
						},
					},
					{
						...baseRow,
						id: randomUUID(),
						deliveryKey: "without-env",
						payloadJson: {
							kind: "open",
							issueId,
							incidentId,
							serviceName: "checkout-api",
							exceptionType: "TypeError",
							severity: "warning",
							threshold: 1,
							count: 3,
						},
					},
				]),
			),
		)

		const dispatched: Array<NotificationRequest> = []
		const drain = makeErrorNotificationOutbox(
			makeErrorDatabaseExecute(database, "ErrorsService"),
			{
				dispatch: (_orgId, _destinations, request) =>
					Effect.sync(() => {
						dispatched.push(request)
						return { delivered: 1, failed: 0, destinations: [] }
					}),
			},
			(id) => `https://app.maple.dev/errors/issues/${id}`,
		)
		yield* drain()

		const withEnv = Option.getOrUndefined(Arr.findFirst(dispatched, (r) => r.deliveryKey === "with-env"))
		const withoutEnv = Option.getOrUndefined(
			Arr.findFirst(dispatched, (r) => r.deliveryKey === "without-env"),
		)
		assert.isDefined(withEnv)
		assert.isDefined(withoutEnv)
		if (withEnv === undefined || withoutEnv === undefined) return
		assert.strictEqual(withEnv.ruleName, "[QA] TypeError in checkout-api")
		assert.strictEqual(withEnv.groupKey, "checkout-api (qa)")
		assert.strictEqual(withEnv.dedupeKey, `error:${orgId}:${issueId}:qa`)

		assert.strictEqual(withoutEnv.ruleName, "TypeError in checkout-api")
		assert.strictEqual(withoutEnv.groupKey, "checkout-api")
		assert.strictEqual(withoutEnv.dedupeKey, `error:${orgId}:${issueId}`)

		assert.deepStrictEqual(withEnv.signalDisplay, { label: "Error occurrences", unit: "count" })

		const [card] = buildChatAlertBlocks({
			context: {
				ruleId: withEnv.ruleId,
				ruleName: withEnv.ruleName,
				groupKey: withEnv.groupKey,
				signalType: withEnv.signalType,
				signalDisplay: withEnv.signalDisplay ?? null,
				severity: withEnv.severity,
				comparator: withEnv.comparator,
				threshold: withEnv.threshold,
				thresholdUpper: null,
				eventType: withEnv.eventType,
				incidentId: withEnv.incidentId,
				incidentStatus: withEnv.incidentStatus,
				dedupeKey: withEnv.dedupeKey,
				windowMinutes: withEnv.windowMinutes,
				value: withEnv.value,
				sampleCount: withEnv.sampleCount,
			},
			templated: null,
			linkUrl: withEnv.linkUrl,
		})
		assert.strictEqual(card?.kind, "alert")
		if (card?.kind === "alert") {
			assert.include(card.title, "[QA] TypeError in checkout-api: Triggered")
			assert.include(card.summary, "**Error occurrences** is **3**")
			assert.notInclude(card.summary, "Error Rate")
			assert.notInclude(card.summary, "300%")
			assert.deepStrictEqual(
				Option.getOrUndefined(Arr.findFirst(card.fields, (f) => f.label === "Group")),
				{ label: "Group", value: "`checkout-api (qa)`" },
			)
		}
	}).pipe(Effect.provide(createTestDb(databases).layer)),
)
