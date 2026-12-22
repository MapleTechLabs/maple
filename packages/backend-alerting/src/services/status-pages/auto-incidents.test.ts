import { afterEach, assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { AlertIncidentId } from "@maple/domain/http"
import { StatusPageComponentId, StatusPageIncidentId } from "@maple/primitives"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { openForFlowComponent, repairOrphanedAutoIncidents, resolveForAlertIncident } from "./auto-incidents"
import {
	newPageId,
	NOW,
	ORG,
	seedAlertIncident,
	seedComponent,
	seedIncident,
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
