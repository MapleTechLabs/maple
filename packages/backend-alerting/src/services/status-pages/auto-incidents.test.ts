import { afterEach, assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { AlertIncidentId } from "@maple/domain/http"
import { AlertRuleId, StatusPageComponentId, StatusPageIncidentId } from "@maple/primitives"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import {
	openForAlertIncident,
	openForFlowComponent,
	repairMissingAutoIncidents,
	repairOrphanedAutoIncidents,
	resolveForAlertIncident,
} from "./auto-incidents"
import {
	newPageId,
	NOW,
	ORG,
	seedAlertIncident,
	seedComponent,
	seedIncident,
	seedMonitor,
	seedPage,
} from "./status-page-test-support"
import { StatusPagesService } from "./StatusPagesService"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const pageIncidents = (testDb: TestDb, pageId: string) =>
	Effect.promise(() =>
		testDb.pglite.query<{ title: string; components: number; updates: number }>(
			`SELECT i.title,
				(SELECT count(*)::int FROM status_page_incident_components c WHERE c.incident_id = i.id) AS components,
				(SELECT count(*)::int FROM status_page_incident_updates u WHERE u.incident_id = i.id) AS updates
			 FROM status_page_incidents i WHERE i.page_id = $1`,
			[pageId],
		),
	).pipe(Effect.map((result) => result.rows))

describe("openForFlowComponent", () => {
	it.effect(
		"a second component on a page the alert already opened an incident on joins that incident",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const pageId = newPageId()
				const api = StatusPageComponentId.make(SecureRandom.uuidV4Unsafe())
				const web = StatusPageComponentId.make(SecureRandom.uuidV4Unsafe())
				const alertIncidentId = Schema.decodeSync(AlertIncidentId)(SecureRandom.uuidV4Unsafe())
				yield* seedPage(testDb, { id: pageId, slug: "acme-flow", autoIncidents: "publish" })
				yield* seedComponent(testDb, { id: api, pageId, name: "API", position: 0 })
				yield* seedComponent(testDb, { id: web, pageId, name: "Web", position: 1 })
				yield* seedAlertIncident(testDb, { id: alertIncidentId, status: "open" })
				const database = yield* Database
				const open = (componentId: StatusPageComponentId) =>
					database.execute((db) =>
						db.transaction(
							openForFlowComponent(db, {
								orgId: ORG,
								alertIncidentId,
								pageId,
								componentId,
								status: "down",
								at: NOW,
							}),
						),
					)
				assert.strictEqual(yield* open(api), "created")
				assert.strictEqual(yield* open(web), "attached")
				// The same component again (a retried node) writes nothing.
				assert.strictEqual(yield* open(web), "unchanged")
				// A component that is not on the page (deleted since the flow was saved).
				assert.strictEqual(
					yield* open(StatusPageComponentId.make(SecureRandom.uuidV4Unsafe())),
					"missing",
				)
				assert.deepStrictEqual(yield* pageIncidents(testDb, pageId), [
					{ title: "API is down", components: 2, updates: 2 },
				])
			}).pipe(Effect.provide(testDb.layer))
		},
	)
})

describe("resolveForAlertIncident", () => {
	it.effect("says checks are passing again only when a check read well", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const pageId = newPageId()
			yield* seedPage(testDb, { id: pageId, slug: "acme-resolve" })
			const database = yield* Database
			const resolve = (recovered: boolean) =>
				Effect.gen(function* () {
					const id = SecureRandom.uuidV4Unsafe()
					const alertIncidentId = Schema.decodeSync(AlertIncidentId)(SecureRandom.uuidV4Unsafe())
					yield* seedIncident(testDb, {
						id,
						pageId,
						title: "API is down",
						status: "investigating",
						startedAt: NOW,
						alertIncidentId,
					})
					yield* database.execute((db) =>
						db.transaction(
							resolveForAlertIncident(db, { orgId: ORG, alertIncidentId, at: NOW, recovered }),
						),
					)
					return yield* Effect.promise(() =>
						testDb.pglite.query(
							"SELECT body FROM status_page_incident_updates WHERE incident_id = $1 AND status = 'resolved'",
							[id],
						),
					).pipe(Effect.map((result) => result.rows))
				})
			assert.deepStrictEqual(yield* resolve(true), [
				{ body: "Automated checks are passing again. This incident has been resolved." },
			])
			assert.deepStrictEqual(yield* resolve(false), [{ body: "This incident has been resolved." }])
		}).pipe(Effect.provide(testDb.layer))
	})
})

describe("repairOrphanedAutoIncidents", () => {
	it.effect("leaves an incident someone reopened after its alert resolved", () => {
		const testDb = createTestDb(trackedDbs)
		const service = Layer.effect(StatusPagesService, StatusPagesService.make).pipe(
			Layer.provideMerge(testDb.layer),
		)
		return Effect.gen(function* () {
			const pageId = newPageId()
			const id = StatusPageIncidentId.make(SecureRandom.uuidV4Unsafe())
			const alertIncidentId = Schema.decodeSync(AlertIncidentId)(SecureRandom.uuidV4Unsafe())
			yield* seedPage(testDb, { id: pageId, slug: "acme-reopen" })
			yield* seedAlertIncident(testDb, { id: alertIncidentId, status: "resolved" })
			yield* seedIncident(testDb, {
				id,
				pageId,
				title: "API is down",
				status: "resolved",
				startedAt: NOW,
				alertIncidentId,
			})
			const pages = yield* StatusPagesService
			yield* pages.postUpdate(ORG, id, {
				status: "investigating",
				body: "Still slow for some users",
				source: "dashboard",
			})
			const database = yield* Database
			assert.strictEqual(yield* database.execute((db) => repairOrphanedAutoIncidents(db, NOW)), 0)
			assert.strictEqual((yield* pages.getIncident(ORG, id)).status, "investigating")
		}).pipe(Effect.provide(service))
	})
})

const MINUTE_MS = 60_000

describe("an incident a person posted to", () => {
	/** An automatic incident a person moved to Identified, then its alert's end. */
	const settledAfterPerson = (recovered: boolean) => {
		const testDb = createTestDb(trackedDbs)
		const service = Layer.effect(StatusPagesService, StatusPagesService.make).pipe(
			Layer.provideMerge(testDb.layer),
		)
		return Effect.gen(function* () {
			const pageId = newPageId()
			const id = StatusPageIncidentId.make(SecureRandom.uuidV4Unsafe())
			const alertIncidentId = Schema.decodeSync(AlertIncidentId)(SecureRandom.uuidV4Unsafe())
			yield* seedPage(testDb, { id: pageId, slug: "acme-person" })
			yield* seedAlertIncident(testDb, { id: alertIncidentId, status: "resolved" })
			yield* seedIncident(testDb, {
				id,
				pageId,
				title: "API is down",
				status: "investigating",
				startedAt: NOW,
				alertIncidentId,
			})
			const pages = yield* StatusPagesService
			// Posted after the alert tick that settles it began.
			yield* TestClock.setTime(NOW + 5_000)
			yield* pages.postUpdate(ORG, id, {
				status: "identified",
				body: "A bad deploy. Rolling back.",
				source: "dashboard",
			})
			const database = yield* Database
			yield* database.execute((db) =>
				db.transaction(
					resolveForAlertIncident(db, { orgId: ORG, alertIncidentId, at: NOW, recovered }),
				),
			)
			// Theirs to close from here: the sweep leaves it alone.
			assert.strictEqual(yield* database.execute((db) => repairOrphanedAutoIncidents(db, NOW)), 0)
			return yield* pages.getIncident(ORG, id)
		}).pipe(Effect.provide(service))
	}

	it.effect("moves to Monitoring when checks recover, and is not resolved", () =>
		Effect.gen(function* () {
			const incident = yield* settledAfterPerson(true)
			assert.strictEqual(incident.status, "monitoring")
			assert.strictEqual(incident.resolvedAt, null)
			assert.deepStrictEqual(
				Arr.map(incident.updates, (update) => update.status),
				["monitoring", "identified", "investigating"],
			)
		}),
	)

	it.effect("stays as they left it when the alert ends without a recovery", () =>
		Effect.gen(function* () {
			const incident = yield* settledAfterPerson(false)
			assert.strictEqual(incident.status, "identified")
			assert.strictEqual(incident.updates.length, 2)
		}),
	)
})

describe("the automatic incident template", () => {
	it.effect("opens with the page's words and impact once its delay has passed", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const later = newPageId()
			const atOnce = newPageId()
			const monitorId = SecureRandom.uuidV4Unsafe()
			const ruleId = Schema.decodeSync(AlertRuleId)(SecureRandom.uuidV4Unsafe())
			const alertIncidentId = Schema.decodeSync(AlertIncidentId)(SecureRandom.uuidV4Unsafe())
			yield* seedPage(testDb, {
				id: later,
				slug: "acme-later",
				autoIncidents: "publish",
				autoIncidentTemplate: {
					title: "{component} is unavailable",
					message: "Looking into {component}.",
					impact: "critical",
					delay_minutes: 5,
				},
			})
			yield* seedPage(testDb, { id: atOnce, slug: "acme-at-once", autoIncidents: "draft" })
			yield* seedMonitor(testDb, { id: monitorId, status: "down", alertRuleId: ruleId })
			const component = (pageId: string) =>
				seedComponent(testDb, {
					id: SecureRandom.uuidV4Unsafe(),
					pageId,
					// A replacement pattern in a name stays text.
					name: "API $&",
					position: 0,
					monitorId,
				})
			yield* component(later)
			yield* component(atOnce)
			yield* seedAlertIncident(testDb, {
				id: alertIncidentId,
				status: "open",
				ruleId,
				firstTriggeredAt: NOW,
			})
			const database = yield* Database
			const opened = yield* database.execute((db) =>
				db.transaction(
					openForAlertIncident(db, { orgId: ORG, ruleId, alertIncidentId, at: NOW, now: NOW }),
				),
			)
			assert.strictEqual(opened, 1)
			const titles = (pageId: string) =>
				pageIncidents(testDb, pageId).pipe(Effect.map((rows) => Arr.map(rows, (row) => row.title)))
			assert.deepStrictEqual(yield* titles(atOnce), ["API $& is down"])
			const sweep = (minutes: number) =>
				database.execute((db) => repairMissingAutoIncidents(db, NOW + minutes * MINUTE_MS))
			assert.strictEqual(yield* sweep(4), 0)
			assert.deepStrictEqual(yield* titles(later), [])
			assert.strictEqual(yield* sweep(5), 1)
			assert.strictEqual(yield* sweep(6), 0)
			const [row] = yield* Effect.promise(() =>
				testDb.pglite.query<{ title: string; impact: string; body: string; started: string }>(
					`SELECT i.title, i.impact, u.body, (extract(epoch from i.started_at) * 1000)::bigint::text AS started
					 FROM status_page_incidents i JOIN status_page_incident_updates u ON u.incident_id = i.id
					 WHERE i.page_id = $1`,
					[later],
				),
			).pipe(Effect.map((result) => result.rows))
			assert.deepStrictEqual(row, {
				title: "API $& is unavailable",
				impact: "critical",
				body: "Looking into API $&.",
				started: String(NOW),
			})
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect("brings back no deleted incident, and opens at once when the delay is lowered", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const [first, second] = [newPageId(), newPageId()]
			const monitorId = SecureRandom.uuidV4Unsafe()
			const ruleId = SecureRandom.uuidV4Unsafe()
			const delayed = (delay_minutes: number) => ({
				title: null,
				message: null,
				impact: "major" as const,
				delay_minutes,
			})
			yield* seedPage(testDb, { id: first, slug: "acme-first", autoIncidents: "publish" })
			yield* seedPage(testDb, {
				id: second,
				slug: "acme-second",
				autoIncidents: "publish",
				autoIncidentTemplate: delayed(60),
			})
			yield* seedMonitor(testDb, { id: monitorId, status: "down", alertRuleId: ruleId })
			yield* Effect.forEach([first, second], (pageId) =>
				seedComponent(testDb, {
					id: SecureRandom.uuidV4Unsafe(),
					pageId,
					name: "API",
					position: 0,
					monitorId,
				}),
			)
			yield* seedAlertIncident(testDb, {
				id: SecureRandom.uuidV4Unsafe(),
				status: "open",
				ruleId,
				firstTriggeredAt: NOW,
			})
			const database = yield* Database
			const sweep = (minutes: number) =>
				database.execute((db) => repairMissingAutoIncidents(db, NOW + minutes * MINUTE_MS))
			const run = (sql: string, params: ReadonlyArray<string>) =>
				Effect.promise(() => testDb.pglite.query(sql, [...params]))
			assert.strictEqual(yield* sweep(1), 1)
			yield* run("DELETE FROM status_page_incidents WHERE page_id = $1", [first])
			assert.strictEqual(yield* sweep(2), 0)
			yield* run(
				"UPDATE status_pages SET auto_incident_template = jsonb_set(auto_incident_template, '{delay_minutes}', '0') WHERE id = $1",
				[second],
			)
			assert.strictEqual(yield* sweep(30), 1)
			assert.lengthOf(yield* pageIncidents(testDb, second), 1)
			assert.lengthOf(yield* pageIncidents(testDb, first), 0)
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect("opens nothing for a monitor back up whose alert has not closed yet", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const pageId = newPageId()
			const monitorId = SecureRandom.uuidV4Unsafe()
			const ruleId = SecureRandom.uuidV4Unsafe()
			yield* seedPage(testDb, { id: pageId, slug: "acme-up", autoIncidents: "publish" })
			yield* seedMonitor(testDb, { id: monitorId, status: "up", alertRuleId: ruleId })
			yield* seedComponent(testDb, {
				id: SecureRandom.uuidV4Unsafe(),
				pageId,
				name: "API",
				position: 0,
				monitorId,
			})
			yield* seedAlertIncident(testDb, {
				id: SecureRandom.uuidV4Unsafe(),
				status: "open",
				ruleId,
				firstTriggeredAt: NOW,
			})
			const database = yield* Database
			assert.strictEqual(
				yield* database.execute((db) => repairMissingAutoIncidents(db, NOW + MINUTE_MS)),
				0,
			)
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect("leaves an alert that just resolved to its own hook before settling it", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const pageId = newPageId()
			const alertIncidentId = Schema.decodeSync(AlertIncidentId)(SecureRandom.uuidV4Unsafe())
			yield* seedPage(testDb, { id: pageId, slug: "acme-grace" })
			yield* seedAlertIncident(testDb, {
				id: alertIncidentId,
				status: "resolved",
				firstTriggeredAt: NOW,
			})
			yield* seedIncident(testDb, {
				id: StatusPageIncidentId.make(SecureRandom.uuidV4Unsafe()),
				pageId,
				title: "API is down",
				status: "investigating",
				startedAt: NOW,
				alertIncidentId,
			})
			const database = yield* Database
			const repair = (at: number) => database.execute((db) => repairOrphanedAutoIncidents(db, at))
			assert.strictEqual(yield* repair(NOW + MINUTE_MS), 0)
			assert.strictEqual(yield* repair(NOW + 2 * MINUTE_MS), 1)
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect("opens nothing for an outage shorter than the delay", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const pageId = newPageId()
			const monitorId = SecureRandom.uuidV4Unsafe()
			const ruleId = SecureRandom.uuidV4Unsafe()
			yield* seedPage(testDb, {
				id: pageId,
				slug: "acme-short",
				autoIncidents: "publish",
				autoIncidentTemplate: { title: null, message: null, impact: "major", delay_minutes: 5 },
			})
			yield* seedMonitor(testDb, { id: monitorId, status: "up", alertRuleId: ruleId })
			yield* seedComponent(testDb, {
				id: SecureRandom.uuidV4Unsafe(),
				pageId,
				name: "API",
				position: 0,
				monitorId,
			})
			yield* seedAlertIncident(testDb, {
				id: SecureRandom.uuidV4Unsafe(),
				status: "resolved",
				ruleId,
				firstTriggeredAt: NOW,
			})
			const database = yield* Database
			const opened = yield* database.execute((db) =>
				repairMissingAutoIncidents(db, NOW + 6 * MINUTE_MS),
			)
			assert.strictEqual(opened, 0)
		}).pipe(Effect.provide(testDb.layer))
	})
})
