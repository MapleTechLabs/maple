import { afterEach, assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Logger, Option, References, Array as Arr, DateTime } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { TestClock } from "effect/testing"
import { overlayIncidentId, StatusPageKeys, type StatusPageOverlayEntry } from "@maple/domain/status-page"
import { StatusPageIncidentId, type StatusPageId } from "@maple/primitives"
import type { MapleDb } from "@maple/db/client"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend/testing/test-pglite"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { importEntry, StatusPageReconciler } from "./StatusPageReconciler"
import { type InMemoryStatusPageStore, StatusPageStore } from "./StatusPageStore"
import { StatusPagesService } from "./StatusPagesService"
import {
	DAY_MS,
	NOW,
	newPageId,
	ORG,
	readPage,
	seedAlertIncident,
	seedComponent,
	seedMonitor,
	seedIncident,
	seedPage,
} from "./status-page-test-support"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const entry = (
	overrides: Partial<StatusPageOverlayEntry> & Pick<StatusPageOverlayEntry, "id" | "at">,
): StatusPageOverlayEntry => ({
	incidentId: null,
	title: null,
	status: "investigating",
	impact: "major",
	body: "Update",
	componentIds: [],
	...overrides,
})

const incidentsOf = (testDb: TestDb, pageId: string) =>
	Effect.promise(() =>
		testDb.pglite.query<{
			id: string
			title: string
			status: string
			impact: string
			resolved: boolean
			components: number
		}>(
			`SELECT i.id, i.title, i.status, i.impact, i.resolved_at IS NOT NULL AS resolved,
				(SELECT count(*)::int FROM status_page_incident_components c WHERE c.incident_id = i.id) AS components
			 FROM status_page_incidents i WHERE i.page_id = $1 ORDER BY i.started_at`,
			[pageId],
		),
	).pipe(Effect.map((result) => result.rows))

const updatesOf = (testDb: TestDb, incidentId: string) =>
	Effect.promise(() =>
		testDb.pglite.query<{ overlay_entry_id: string | null; source: string; status: string }>(
			`SELECT overlay_entry_id, source, status FROM status_page_incident_updates WHERE incident_id = $1 ORDER BY created_at`,
			[incidentId],
		),
	).pipe(Effect.map((result) => result.rows))

const putEntry = (store: InMemoryStatusPageStore, pageId: StatusPageId, value: StatusPageOverlayEntry) =>
	store.putKv(StatusPageKeys.overlayEntry(pageId, value.id), JSON.stringify(value))

/** Marks the page published at `at`, as the publisher would after a sweep. */
const markPublished = (testDb: TestDb, pageId: string, at: number) =>
	Effect.promise(() =>
		executeSql(
			testDb,
			`UPDATE status_pages SET published_revision = revision, published_at = $2 WHERE id = $1`,
			[pageId, DateTime.formatIso(DateTime.makeUnsafe(at))],
		),
	)

/** Runs `body` with a reconciler over a fresh database and an in-memory store. */
const withReconciler = <A, E>(
	body: (ctx: {
		readonly testDb: TestDb
		readonly store: InMemoryStatusPageStore
		readonly reconciler: StatusPageReconciler["Service"]
	}) => Effect.Effect<A, E>,
	options: { readonly listPageSize?: number } = {},
) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(NOW)
		const testDb = createTestDb(trackedDbs)
		const store = yield* StatusPageStore.makeInMemoryWith(options)
		const layer = StatusPageReconciler.layer.pipe(
			Layer.provide(Layer.succeed(StatusPageStore, store.api)),
			Layer.provide(testDb.layer),
		)
		return yield* StatusPageReconciler.use((reconciler) => body({ testDb, store, reconciler })).pipe(
			Effect.provide(layer),
		)
	})

describe("StatusPageReconciler", () => {
	it.effect("imports a new incident and its `bg-` follow-up once, keeping keys until published", () =>
		withReconciler(({ testDb, store, reconciler }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				const componentId = SecureRandom.uuidV4Unsafe()
				// No token: entries posted before a revoke still import.
				yield* seedPage(testDb, { id: pageId, slug: "acme-bg" })
				yield* seedComponent(testDb, { id: componentId, pageId, name: "API", position: 0 })

				const opening = entry({
					id: SecureRandom.uuidV4Unsafe(),
					at: NOW,
					title: "Login broken",
					componentIds: [componentId, "not-a-component"],
				})
				const followUp = entry({
					id: SecureRandom.uuidV4Unsafe(),
					at: NOW + 60_000,
					incidentId: overlayIncidentId(opening.id),
					status: "resolved",
					impact: null,
					body: "Fixed",
				})
				yield* putEntry(store, pageId, opening)
				yield* putEntry(store, pageId, followUp)

				const first = yield* reconciler.reconcile(pageId)
				assert.deepStrictEqual(first, { imported: 2, cleared: 0 })
				const incidents = yield* incidentsOf(testDb, pageId)
				assert.deepStrictEqual(
					Arr.map(incidents, ({ title, status, impact, resolved, components }) => ({
						title,
						status,
						impact,
						resolved,
						components,
					})),
					[
						{
							title: "Login broken",
							status: "resolved",
							impact: "major",
							resolved: true,
							components: 1,
						},
					],
				)
				const incidentId = incidents[0]?.id ?? ""
				assert.deepStrictEqual(
					Arr.map(yield* updatesOf(testDb, incidentId), (u) => [u.overlay_entry_id, u.source]),
					[
						[opening.id, "break_glass"],
						[followUp.id, "break_glass"],
					],
				)
				assert.strictEqual((yield* readPage(testDb, pageId))?.revision, "3")

				// Not yet in a published snapshot: the edge must keep overlaying them.
				const unpublished = yield* reconciler.reconcileAll
				assert.deepStrictEqual(unpublished, { pages: 1, imported: 0, cleared: 0, failed: 0 })
				assert.isTrue((yield* store.contents).kv.has(StatusPageKeys.overlayEntry(pageId, opening.id)))

				yield* markPublished(testDb, pageId, NOW + 5 * 60_000)
				const published = yield* reconciler.reconcileAll
				assert.deepStrictEqual(published, { pages: 1, imported: 0, cleared: 2, failed: 0 })
				const { kv } = yield* store.contents
				assert.isFalse(kv.has(StatusPageKeys.overlayEntry(pageId, opening.id)))
				assert.isFalse(kv.has(StatusPageKeys.overlayEntry(pageId, followUp.id)))
				assert.strictEqual((yield* incidentsOf(testDb, pageId)).length, 1)
				assert.strictEqual((yield* updatesOf(testDb, incidentId)).length, 2)
			}),
		),
	)

	it.effect("keeps a key whose page published before the import's revision", () =>
		withReconciler(({ testDb, store, reconciler }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme-lag" })
				const only = entry({ id: SecureRandom.uuidV4Unsafe(), at: NOW })
				yield* putEntry(store, pageId, only)
				yield* reconciler.reconcileAll
				// Published, but a later bump (revision past published_revision) is still pending.
				yield* markPublished(testDb, pageId, NOW + 60_000)
				yield* Effect.promise(() =>
					executeSql(testDb, `UPDATE status_pages SET revision = revision + 1 WHERE id = $1`, [
						pageId,
					]),
				)
				assert.strictEqual((yield* reconciler.reconcileAll).cleared, 0)
				assert.isTrue((yield* store.contents).kv.has(StatusPageKeys.overlayEntry(pageId, only.id)))
			}),
		),
	)

	it.effect("reconciles every page across KV list pages", () =>
		withReconciler(
			({ testDb, store, reconciler }) =>
				Effect.gen(function* () {
					const pageIds = Array.from({ length: 4 }, () => newPageId())
					yield* Effect.forEach(
						pageIds,
						(pageId, index) =>
							seedPage(testDb, { id: pageId, slug: `many-${index}` }).pipe(
								Effect.andThen(
									putEntry(store, pageId, entry({ id: crypto.randomUUID(), at: NOW })),
								),
								Effect.andThen(
									putEntry(store, pageId, entry({ id: crypto.randomUUID(), at: NOW + 1 })),
								),
							),
						{ discard: true },
					)
					// Eight keys, three per list call.
					const result = yield* reconciler.reconcileAll
					assert.deepStrictEqual(result, { pages: 4, imported: 8, cleared: 0, failed: 0 })
					const counts = yield* Effect.forEach(pageIds, (pageId) =>
						incidentsOf(testDb, pageId).pipe(Effect.map((rows) => rows.length)),
					)
					assert.deepStrictEqual(counts, [2, 2, 2, 2])
				}),
			{ listPageSize: 3 },
		),
	)

	it.effect("imports an entry once when two reconciles race", () =>
		withReconciler(({ testDb, store, reconciler }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme-race" })
				const only = entry({ id: SecureRandom.uuidV4Unsafe(), at: NOW, title: "Outage" })
				yield* putEntry(store, pageId, only)
				const results = yield* Effect.all(
					[reconciler.reconcile(pageId), reconciler.reconcile(pageId)],
					{
						concurrency: 2,
					},
				)
				assert.strictEqual(
					Arr.reduce(results, 0, (sum, r) => sum + r.imported),
					1,
				)
				const incidents = yield* incidentsOf(testDb, pageId)
				assert.strictEqual(incidents.length, 1)
				assert.strictEqual((yield* updatesOf(testDb, incidents[0]?.id ?? "")).length, 1)
			}),
		),
	)

	it.effect("rolls back a losing import, leaving no orphan incident", () =>
		withReconciler(({ testDb }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme-lost" })
				const only = entry({ id: SecureRandom.uuidV4Unsafe(), at: NOW, title: "Outage" })
				const scope = { orgId: ORG, pageId, componentIds: [] }
				const database = yield* Database
				// The second import read no update row, as a concurrent run would have.
				const won = yield* database.execute((db) => importEntry(db, scope, only))
				const lost = yield* database.execute((db) => importEntry(db, scope, only))
				assert.deepStrictEqual([won, lost], [true, false])
				assert.strictEqual((yield* incidentsOf(testDb, pageId)).length, 1)
				assert.strictEqual((yield* readPage(testDb, pageId))?.revision, "2")
			}).pipe(Effect.provide(testDb.layer)),
		),
	)

	it.effect(
		"keeps impact and status on a no-change entry, and ignores a status of the other lifecycle",
		() =>
			withReconciler(({ testDb, store, reconciler }) =>
				Effect.gen(function* () {
					const pageId = newPageId()
					const incidentId = SecureRandom.uuidV4Unsafe()
					yield* seedPage(testDb, { id: pageId, slug: "acme-keep" })
					yield* seedIncident(testDb, {
						id: incidentId,
						pageId,
						title: "Slow API",
						impact: "critical",
						status: "identified",
						startedAt: NOW - 60_000,
					})
					yield* putEntry(
						store,
						pageId,
						entry({
							id: SecureRandom.uuidV4Unsafe(),
							at: NOW,
							incidentId,
							status: null,
							impact: null,
							body: "Still on it",
						}),
					)
					yield* putEntry(
						store,
						pageId,
						entry({
							id: SecureRandom.uuidV4Unsafe(),
							at: NOW + 1,
							incidentId,
							status: "completed",
							impact: null,
						}),
					)
					assert.strictEqual((yield* reconciler.reconcile(pageId)).imported, 2)
					const [incident] = yield* incidentsOf(testDb, pageId)
					assert.deepStrictEqual(
						[incident?.status, incident?.impact, incident?.resolved],
						["identified", "critical", false],
					)
					assert.deepStrictEqual(
						Arr.map(yield* updatesOf(testDb, incidentId), (u) => u.status),
						["identified", "identified", "identified"],
					)
				}),
			),
	)

	it.effect("opens a new incident as investigating and major when the entry leaves them null", () =>
		withReconciler(({ testDb, store, reconciler }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme-defaults" })
				yield* putEntry(
					store,
					pageId,
					entry({ id: SecureRandom.uuidV4Unsafe(), at: NOW, status: null, impact: null }),
				)
				yield* reconciler.reconcile(pageId)
				const [incident] = yield* incidentsOf(testDb, pageId)
				assert.deepStrictEqual([incident?.status, incident?.impact], ["investigating", "major"])
			}),
		),
	)
})

describe("StatusPageReconciler.repairAutoIncidents", () => {
	it.effect("opens the page incident a recent alert missed, once, and leaves older alerts alone", () =>
		withReconciler(({ testDb, reconciler }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				const ruleId = SecureRandom.uuidV4Unsafe()
				const monitorId = SecureRandom.uuidV4Unsafe()
				yield* seedPage(testDb, { id: pageId, slug: "acme-missed", autoIncidents: "publish" })
				yield* seedMonitor(testDb, { id: monitorId, status: "down", alertRuleId: ruleId })
				yield* seedComponent(testDb, {
					id: SecureRandom.uuidV4Unsafe(),
					pageId,
					name: "Checkout",
					position: 0,
					monitorId,
				})
				const missed = SecureRandom.uuidV4Unsafe()
				yield* seedAlertIncident(testDb, {
					id: missed,
					status: "open",
					ruleId,
					firstTriggeredAt: NOW - 60_000,
				})
				// Opened long ago: its page incident may have been deleted on purpose.
				yield* seedAlertIncident(testDb, {
					id: SecureRandom.uuidV4Unsafe(),
					status: "open",
					ruleId,
					firstTriggeredAt: NOW - DAY_MS,
				})

				assert.strictEqual(yield* reconciler.repairAutoIncidents, 1)
				const incidents = yield* incidentsOf(testDb, pageId)
				assert.deepStrictEqual(
					Arr.map(incidents, (i) => [i.title, i.status]),
					[["Checkout is down", "investigating"]],
				)
				assert.strictEqual(yield* reconciler.repairAutoIncidents, 0)
			}),
		),
	)

	it.effect("resolves auto incidents whose alert incident is resolved or gone, and only those", () =>
		withReconciler(({ testDb, reconciler }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme-auto" })
				const resolvedAlert = SecureRandom.uuidV4Unsafe()
				const openAlert = SecureRandom.uuidV4Unsafe()
				yield* seedAlertIncident(testDb, { id: resolvedAlert, status: "resolved" })
				yield* seedAlertIncident(testDb, { id: openAlert, status: "open" })
				const orphanOfResolved = SecureRandom.uuidV4Unsafe()
				const orphanOfMissing = SecureRandom.uuidV4Unsafe()
				const stillOpen = SecureRandom.uuidV4Unsafe()
				const seed = (id: string, alertIncidentId: string, startedAt: number) =>
					seedIncident(testDb, {
						id,
						pageId,
						title: id,
						status: "investigating",
						startedAt,
						alertIncidentId,
					})
				yield* seed(orphanOfResolved, resolvedAlert, NOW - 3_000)
				yield* seed(orphanOfMissing, SecureRandom.uuidV4Unsafe(), NOW - 2_000)
				yield* seed(stillOpen, openAlert, NOW - 1_000)
				const before = Number((yield* readPage(testDb, pageId))?.revision)

				assert.strictEqual(yield* reconciler.repairAutoIncidents, 2)
				const incidents = yield* incidentsOf(testDb, pageId)
				assert.deepStrictEqual(
					Arr.map(incidents, (i) => [i.id, i.status]),
					[
						[orphanOfResolved, "resolved"],
						[orphanOfMissing, "resolved"],
						[stillOpen, "investigating"],
					],
				)
				assert.deepStrictEqual(
					Arr.map(yield* updatesOf(testDb, orphanOfMissing), (u) => [u.source, u.status]),
					[
						["dashboard", "investigating"],
						["auto", "resolved"],
					],
				)
				assert.strictEqual(Number((yield* readPage(testDb, pageId))?.revision), before + 2)
				assert.strictEqual(yield* reconciler.repairAutoIncidents, 0)
			}),
		),
	)
})

describe("StatusPageReconciler.advanceMaintenance", () => {
	const statusOf = (testDb: TestDb, pageId: string, id: string) =>
		incidentsOf(testDb, pageId).pipe(
			Effect.map((rows) =>
				Option.getOrNull(
					Option.map(
						Arr.findFirst(rows, (row) => row.id === id),
						(row) => [row.status, row.resolved],
					),
				),
			),
		)

	it.effect("starts maintenance at its window start and completes it at its end, once each", () =>
		withReconciler(({ testDb, reconciler }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme-maintenance" })
				const upgrade = SecureRandom.uuidV4Unsafe()
				const later = SecureRandom.uuidV4Unsafe()
				const incident = SecureRandom.uuidV4Unsafe()
				yield* seedIncident(testDb, {
					id: upgrade,
					pageId,
					title: "Database upgrade",
					kind: "maintenance",
					status: "scheduled",
					startedAt: NOW,
					scheduledStart: NOW + 60_000,
					scheduledEnd: NOW + 120_000,
				})
				yield* seedIncident(testDb, {
					id: later,
					pageId,
					title: "Network work",
					kind: "maintenance",
					status: "scheduled",
					startedAt: NOW,
					scheduledStart: NOW + DAY_MS,
					scheduledEnd: NOW + DAY_MS + 60_000,
				})
				yield* seedIncident(testDb, {
					id: incident,
					pageId,
					title: "Errors",
					status: "investigating",
					startedAt: NOW,
				})
				const revision = () =>
					readPage(testDb, pageId).pipe(Effect.map((row) => Number(row?.revision)))
				const before = yield* revision()

				assert.strictEqual(yield* reconciler.advanceMaintenance, 0)
				yield* TestClock.adjust("1 minute")
				assert.strictEqual(yield* reconciler.advanceMaintenance, 1)
				assert.deepStrictEqual(yield* statusOf(testDb, pageId, upgrade), ["in_progress", false])
				assert.strictEqual(yield* revision(), before + 1)
				assert.strictEqual(yield* reconciler.advanceMaintenance, 0)

				yield* TestClock.adjust("1 minute")
				assert.strictEqual(yield* reconciler.advanceMaintenance, 1)
				assert.deepStrictEqual(yield* statusOf(testDb, pageId, upgrade), ["completed", true])
				assert.deepStrictEqual(
					Arr.map(yield* updatesOf(testDb, upgrade), (u) => [u.source, u.status]),
					[
						["dashboard", "scheduled"],
						["auto", "in_progress"],
						["auto", "completed"],
					],
				)
				assert.strictEqual(yield* revision(), before + 2)
				assert.strictEqual(yield* reconciler.advanceMaintenance, 0)
				assert.deepStrictEqual(yield* statusOf(testDb, pageId, later), ["scheduled", false])
				assert.deepStrictEqual(yield* statusOf(testDb, pageId, incident), ["investigating", false])
			}),
		),
	)

	it.effect(
		"posts both updates, in order, for a window missed whole; leaves completed maintenance alone",
		() =>
			withReconciler(({ testDb, reconciler }) =>
				Effect.gen(function* () {
					const pageId = newPageId()
					yield* seedPage(testDb, { id: pageId, slug: "acme-missed-window" })
					const missed = SecureRandom.uuidV4Unsafe()
					const done = SecureRandom.uuidV4Unsafe()
					yield* seedIncident(testDb, {
						id: missed,
						pageId,
						title: "Missed",
						kind: "maintenance",
						status: "scheduled",
						startedAt: NOW - 3 * 3_600_000,
						scheduledStart: NOW - 2 * 3_600_000,
						scheduledEnd: NOW - 3_600_000,
					})
					yield* seedIncident(testDb, {
						id: done,
						pageId,
						title: "Done early",
						kind: "maintenance",
						status: "completed",
						startedAt: NOW - 2 * 3_600_000,
						resolvedAt: NOW - 90 * 60_000,
						scheduledStart: NOW - 2 * 3_600_000,
						scheduledEnd: NOW - 3_600_000,
					})

					assert.strictEqual(yield* reconciler.advanceMaintenance, 1)
					assert.deepStrictEqual(yield* statusOf(testDb, pageId, missed), ["completed", true])
					assert.deepStrictEqual(
						Arr.map(yield* updatesOf(testDb, missed), (u) => u.status),
						["scheduled", "in_progress", "completed"],
					)
					assert.deepStrictEqual(
						Arr.map(yield* updatesOf(testDb, done), (u) => u.status),
						["completed"],
					)
				}),
			),
	)

	it.effect("starts maintenance with auto-complete off but leaves it in progress past its end", () =>
		withReconciler(({ testDb, reconciler }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme-manual-maintenance" })
				const manual = SecureRandom.uuidV4Unsafe()
				yield* seedIncident(testDb, {
					id: manual,
					pageId,
					title: "Index rebuild",
					kind: "maintenance",
					status: "scheduled",
					startedAt: NOW - 3 * 3_600_000,
					scheduledStart: NOW - 2 * 3_600_000,
					scheduledEnd: NOW - 3_600_000,
					autoComplete: false,
				})

				assert.strictEqual(yield* reconciler.advanceMaintenance, 1)
				assert.deepStrictEqual(yield* statusOf(testDb, pageId, manual), ["in_progress", false])
				yield* TestClock.adjust("1 hour")
				assert.strictEqual(yield* reconciler.advanceMaintenance, 0)
				assert.deepStrictEqual(
					Arr.map(yield* updatesOf(testDb, manual), (u) => u.status),
					["scheduled", "in_progress"],
				)
			}),
		),
	)
})

/** A db whose first statement reads `stale` over its rows: a write that landed after the read. */
const staleFirstRead = (db: MapleDb, stale: Record<string, unknown>): MapleDb => {
	let reads = 0
	const run: MapleDb["run"] = (query, params) => {
		reads += 1
		const fresh = db.run(query, params)
		return reads === 1
			? fresh.pipe(Effect.map((rows) => Arr.map(rows, (row) => Object.assign({}, row, stale))))
			: fresh
	}
	return { ...db, run }
}

describe("status transitions", () => {
	const HOUR = 3_600_000

	it.effect("never reopens maintenance whose window ended, so the sweep announces nothing", () =>
		withReconciler(({ testDb, reconciler }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme-reopen-past" })
				const id = SecureRandom.uuidV4Unsafe()
				yield* seedIncident(testDb, {
					id,
					pageId,
					title: "Database upgrade",
					kind: "maintenance",
					status: "completed",
					startedAt: NOW - 2 * HOUR,
					resolvedAt: NOW - HOUR,
					scheduledStart: NOW - 2 * HOUR,
					scheduledEnd: NOW - HOUR,
				})
				const service = yield* StatusPagesService
				const incidentId = StatusPageIncidentId.make(id)
				const refused = yield* Effect.forEach(["scheduled", "in_progress"] as const, (status) =>
					Effect.flip(
						service.postUpdate(ORG, incidentId, { status, body: "Again", source: "api" }),
					),
				)
				assert.deepStrictEqual(
					Arr.map(refused, (error) => error._tag),
					[
						"@maple/http/errors/StatusPageValidationError",
						"@maple/http/errors/StatusPageValidationError",
					],
				)
				// A break-glass entry asking the same keeps the status but still posts its words.
				const database = yield* Database
				const scope = { orgId: ORG, pageId, componentIds: [] }
				yield* database.execute((db) =>
					importEntry(
						db,
						scope,
						entry({
							id: SecureRandom.uuidV4Unsafe(),
							at: NOW,
							incidentId: id,
							status: "scheduled",
						}),
					),
				)
				assert.strictEqual(yield* reconciler.advanceMaintenance, 0)
				assert.deepStrictEqual(
					Arr.map(yield* updatesOf(testDb, id), (u) => [u.source, u.status]),
					[
						["dashboard", "completed"],
						["break_glass", "completed"],
					],
				)
			}).pipe(
				Effect.provide(
					Layer.effect(StatusPagesService, StatusPagesService.make).pipe(
						Layer.provideMerge(testDb.layer),
					),
				),
			),
		),
	)

	it.effect("an import that read before a manual resolve does not reopen the incident", () =>
		withReconciler(({ testDb }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme-cas" })
				const id = SecureRandom.uuidV4Unsafe()
				// The manual post already resolved it; the import still sees it investigating.
				yield* seedIncident(testDb, {
					id,
					pageId,
					title: "Errors",
					status: "resolved",
					startedAt: NOW - HOUR,
					resolvedAt: NOW - 60_000,
				})
				const database = yield* Database
				const scope = { orgId: ORG, pageId, componentIds: [] }
				const imported = yield* database.execute((db) =>
					importEntry(
						staleFirstRead(db, { status: "investigating", resolvedAt: null }),
						scope,
						entry({ id: SecureRandom.uuidV4Unsafe(), at: NOW, incidentId: id, status: null }),
					),
				)
				assert.isTrue(imported)
				const [row] = yield* incidentsOf(testDb, pageId)
				assert.deepStrictEqual([row?.status, row?.resolved], ["resolved", true])
				assert.deepStrictEqual(
					Arr.map(yield* updatesOf(testDb, id), (u) => u.status),
					["resolved", "resolved"],
				)
			}).pipe(Effect.provide(testDb.layer)),
		),
	)

	it.effect("an import that loses every status race logs a warning and stays for the next run", () =>
		withReconciler(({ testDb }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme-cas-lost" })
				const id = SecureRandom.uuidV4Unsafe()
				yield* seedIncident(testDb, {
					id,
					pageId,
					title: "Errors",
					status: "resolved",
					startedAt: NOW - HOUR,
				})
				// Every read sees it investigating, so each compare-and-set misses.
				const staleAlways = (db: MapleDb): MapleDb => ({
					...db,
					run: (query, params) =>
						db
							.run(query, params)
							.pipe(
								Effect.map((rows) =>
									Arr.map(rows, (row) =>
										Object.assign({}, row, { status: "investigating" }),
									),
								),
							),
				})
				const logs: Array<readonly [unknown, Readonly<Record<string, unknown>>]> = []
				const recorder = Logger.make(({ fiber, message }) => {
					logs.push([message, fiber.getRef(References.CurrentLogAnnotations)])
				})
				const database = yield* Database
				const entryId = SecureRandom.uuidV4Unsafe()
				const imported = yield* database
					.execute((db) =>
						importEntry(
							staleAlways(db),
							{ orgId: ORG, pageId, componentIds: [] },
							entry({ id: entryId, at: NOW, incidentId: id, status: null }),
						),
					)
					.pipe(Effect.provideService(Logger.CurrentLoggers, new Set([recorder])))
				assert.isFalse(imported)
				assert.deepStrictEqual(
					Arr.map(yield* updatesOf(testDb, id), (u) => u.source),
					["dashboard"],
				)
				assert.deepStrictEqual(
					Arr.map(logs, ([message, annotations]) => [
						message,
						annotations["maple.status_page.entry_id"],
					]),
					[[["Status page overlay import lost every status race"], entryId]],
				)
			}).pipe(Effect.provide(testDb.layer)),
		),
	)

	const importLateStart = (
		status: "scheduled" | "completed",
		slug: string,
		minutesAgo: ReadonlyArray<number> = [90],
	) =>
		withReconciler(({ testDb, reconciler }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug })
				const id = SecureRandom.uuidV4Unsafe()
				// A 2h-ago to 1h-ago window; the operator started it 90 minutes ago, imported only now.
				yield* seedIncident(testDb, {
					id,
					pageId,
					title: "Database upgrade",
					kind: "maintenance",
					status,
					startedAt: NOW - 2 * HOUR,
					resolvedAt: status === "completed" ? NOW - HOUR : null,
					scheduledStart: NOW - 2 * HOUR,
					scheduledEnd: NOW - HOUR,
				})
				if (status === "completed")
					yield* Effect.promise(() =>
						executeSql(testDb, `UPDATE status_page_incidents SET updated_at = $2 WHERE id = $1`, [
							id,
							DateTime.formatIso(DateTime.makeUnsafe(NOW - HOUR)),
						]),
					)
				const database = yield* Database
				const scope = { orgId: ORG, pageId, componentIds: [] }
				yield* Effect.forEach(minutesAgo, (minutes) =>
					database.execute((db) =>
						importEntry(
							db,
							scope,
							entry({
								id: SecureRandom.uuidV4Unsafe(),
								at: NOW - minutes * 60_000,
								incidentId: id,
								status: "in_progress",
							}),
						),
					),
				)
				const [row] = yield* incidentsOf(testDb, pageId)
				const advanced = yield* reconciler.advanceMaintenance
				return {
					afterImport: row?.status,
					advanced,
					updates: Arr.map(yield* updatesOf(testDb, id), (u) => [u.source, u.status]),
				}
			}).pipe(Effect.provide(testDb.layer)),
		)

	it.effect("a start posted inside the window but imported after it still starts the maintenance", () =>
		Effect.gen(function* () {
			const result = yield* importLateStart("scheduled", "acme-late-start")
			assert.deepStrictEqual(result, {
				afterImport: "in_progress",
				advanced: 1,
				updates: [
					["dashboard", "scheduled"],
					["break_glass", "in_progress"],
					["auto", "completed"],
				],
			})
		}),
	)

	it.effect("two late starts imported in order never reopen maintenance completed since", () =>
		Effect.gen(function* () {
			const result = yield* importLateStart("completed", "acme-late-starts-done", [110, 100])
			assert.deepStrictEqual(result, {
				afterImport: "completed",
				advanced: 0,
				updates: [
					["dashboard", "completed"],
					["break_glass", "in_progress"],
					["break_glass", "in_progress"],
				],
			})
		}),
	)

	it.effect("a late-imported start records its words but never reopens maintenance completed since", () =>
		Effect.gen(function* () {
			const result = yield* importLateStart("completed", "acme-late-start-done")
			assert.deepStrictEqual(result, {
				afterImport: "completed",
				advanced: 0,
				updates: [
					["dashboard", "completed"],
					["break_glass", "in_progress"],
				],
			})
		}),
	)
})
