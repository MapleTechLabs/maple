import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Schema, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { OrgId, UserId } from "@maple/domain/http"
import { StatusPageComponentPublicId, type StatusPageConfig } from "@maple/domain/http/v2"
import { StatusPageComponentId, StatusPageId, UptimeMonitorId } from "@maple/primitives"
import {
	DEFAULT_STATUS_PAGE_THEME,
	STATUS_PAGE_BREAK_GLASS_PREFIX,
	sha256Base64Url,
	type StatusPageTheme,
} from "@maple/domain/status-page"
import { verifyStatusPagePassword } from "@maple/domain/status-page-access"
import { useFreshTestDb, executeSql, type TestDb } from "@maple/backend-testing/test-pglite"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { StatusPagesService, type CreateStatusPageIncidentInput } from "./StatusPagesService"

const freshDb = useFreshTestDb()

const ORG = Schema.decodeSync(OrgId)("org_status")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_status_other")
const USER = Schema.decodeSync(UserId)("user_status")
const MONITOR = UptimeMonitorId.make("33333333-3333-4333-8333-333333333333")
const OTHER_MONITOR = UptimeMonitorId.make("44444444-4444-4444-8444-444444444444")
const DAY = 86_400_000

const makeLayer = (testDb: TestDb) =>
	Layer.effect(StatusPagesService, StatusPagesService.make).pipe(Layer.provide(testDb.layer))

/**
 * The service over a database whose first read after `arm` sees `stale` fields, as a read
 * just before a concurrent write would; `onStaleRead` runs as that read returns.
 */
const makeStaleReadLayer = (testDb: TestDb) => {
	let pending: { stale: Record<string, unknown>; onStaleRead: Effect.Effect<void> } | null = null
	const staleDb = Layer.effect(
		Database,
		Effect.gen(function* () {
			const database = yield* Database
			return {
				execute: (fn) =>
					database.execute((db) =>
						fn({
							...db,
							run: (query, params) => {
								const armed = pending
								pending = null
								const fresh = db.run(query, params)
								return armed === null
									? fresh
									: fresh.pipe(
											Effect.tap(() => armed.onStaleRead),
											Effect.map((rows) =>
												Arr.map(rows, (row) => Object.assign({}, row, armed.stale)),
											),
										)
							},
						}),
					),
			}
		}),
	)
	const arm = (stale: Record<string, unknown>, onStaleRead: Effect.Effect<void> = Effect.void) =>
		Effect.sync(() => {
			pending = { stale, onStaleRead }
		})
	const layer = Layer.effect(StatusPagesService, StatusPagesService.make).pipe(
		Layer.provide(staleDb),
		Layer.provide(testDb.layer),
	)
	return { layer, arm }
}

const seedMonitor = (testDb: TestDb, orgId: OrgId, id: UptimeMonitorId) =>
	Effect.promise(() =>
		executeSql(
			testDb,
			`INSERT INTO uptime_monitors (id, org_id, name, kind, config_json, created_by, created_at, updated_at)
			 VALUES ($1, $2, 'API', 'heartbeat', '{"type":"heartbeat","graceSeconds":60}', $3, now(), now())`,
			[id, orgId, USER],
		),
	)

const pageRow = (testDb: TestDb, pageId: StatusPageId) =>
	Effect.promise(() =>
		testDb.pglite.query<{ revision: string; break_glass_token_sha256: string | null }>(
			`SELECT revision::text, break_glass_token_sha256 FROM status_pages WHERE id = $1`,
			[pageId],
		),
	).pipe(Effect.map((result) => result.rows[0]))

const revision = (testDb: TestDb, pageId: StatusPageId) =>
	pageRow(testDb, pageId).pipe(Effect.map((row) => Number(row?.revision)))

const createPage = (slug: string, orgId: OrgId = ORG) =>
	Effect.gen(function* () {
		const service = yield* StatusPagesService
		return yield* service.create(orgId, { name: `Page ${slug}`, slug, createdBy: USER })
	})

describe("StatusPagesService", () => {
	it.effect("creates, lists, updates and deletes a page, scoped to its org", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* StatusPagesService
					const page = yield* service.create(ORG, {
						name: " Acme ",
						slug: "acme",
						websiteUrl: "https://acme.test",
						theme: { ...DEFAULT_STATUS_PAGE_THEME, accent: "#AABBCC" },
						createdBy: USER,
					})
					assert.strictEqual(page.name, "Acme")
					assert.strictEqual(page.theme.accent, "#aabbcc")
					assert.strictEqual(page.revision, 1)
					assert.strictEqual(page.publishedRevision, 0)
					yield* createPage("elsewhere", OTHER_ORG)

					const listed = yield* service.list(ORG)
					assert.deepStrictEqual(
						Arr.map(listed, (row) => row.slug),
						["acme"],
					)
					const crossOrg = yield* Effect.flip(service.get(OTHER_ORG, page.id))
					assert.strictEqual(crossOrg._tag, "@maple/http/errors/StatusPageNotFoundError")

					const updated = yield* service.update(ORG, page.id, {
						name: "Acme Inc",
						description: "  ",
					})
					assert.strictEqual(updated.name, "Acme Inc")
					assert.isNull(updated.description)
					assert.strictEqual(updated.revision, 2)

					const badUrl = yield* Effect.flip(
						service.update(ORG, page.id, { logoUrl: "http://acme.test/logo.png" }),
					)
					assert.strictEqual(badUrl._tag, "@maple/http/errors/StatusPageValidationError")
					const badColor = yield* Effect.flip(
						service.update(ORG, page.id, {
							theme: { ...DEFAULT_STATUS_PAGE_THEME, card: "red" },
						}),
					)
					assert.strictEqual(badColor._tag, "@maple/http/errors/StatusPageValidationError")

					assert.strictEqual(yield* service.remove(ORG, page.id), page.id)
					const gone = yield* Effect.flip(service.get(ORG, page.id))
					assert.strictEqual(gone._tag, "@maple/http/errors/StatusPageNotFoundError")
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// stores a forced theme with lower-cased colours and refuses unreadable text
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* StatusPagesService
					const page = yield* createPage("themed")
					assert.deepStrictEqual(page.theme, DEFAULT_STATUS_PAGE_THEME)
					const dark: StatusPageTheme = {
						...DEFAULT_STATUS_PAGE_THEME,
						preset: "midnight",
						appearance: "dark",
						background: "#0F1115",
						text: " #F5F5F5 ",
						border: "",
					}
					const updated = yield* service.update(ORG, page.id, { theme: dark })
					assert.deepStrictEqual(updated.theme, {
						...dark,
						background: "#0f1115",
						text: "#f5f5f5",
						border: null,
					})

					const unreadable = yield* Effect.flip(
						service.update(ORG, page.id, {
							theme: { ...DEFAULT_STATUS_PAGE_THEME, appearance: "light", text: "#757575" },
						}),
					)
					assert.strictEqual(unreadable._tag, "@maple/http/errors/StatusPageValidationError")
					assert.include(unreadable.message, "4.49:1")
					assert.strictEqual((yield* service.get(ORG, page.id)).theme.background, "#0f1115")
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// refuses a slug the org already uses, on create and on rename, and allows it in another org
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* StatusPagesService
					const elsewhere = yield* createPage("shared", OTHER_ORG)
					const here = yield* createPage("shared")
					assert.strictEqual(here.slug, elsewhere.slug)
					yield* createPage("taken")
					const onCreate = yield* Effect.flip(createPage("taken"))
					assert.strictEqual(onCreate._tag, "@maple/http/errors/StatusPageSlugTakenError")
					const mine = yield* createPage("mine")
					const onRename = yield* Effect.flip(service.update(ORG, mine.id, { slug: "taken" }))
					assert.strictEqual(onRename._tag, "@maple/http/errors/StatusPageSlugTakenError")
					// Keeping your own slug is not a conflict.
					const same = yield* service.update(ORG, mine.id, { slug: "mine" })
					assert.strictEqual(same.slug, "mine")
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// keeps a slug still served at the bare /s/<slug> reserved in every org until it is renamed
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* StatusPagesService
					const old = yield* createPage("legacy", OTHER_ORG)
					yield* Effect.promise(() =>
						executeSql(testDb, `UPDATE status_pages SET legacy_slug_route = true WHERE id = $1`, [
							old.id,
						]),
					)
					const reserved = yield* Effect.flip(createPage("legacy"))
					assert.strictEqual(reserved._tag, "@maple/http/errors/StatusPageSlugTakenError")
					yield* service.update(OTHER_ORG, old.id, { slug: "legacy-renamed" })
					const mine = yield* createPage("legacy")
					assert.strictEqual(mine.slug, "legacy")
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
		}),
	)

	it.effect("links components only to monitors of the same org and reorders them", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const service = yield* StatusPagesService
			yield* seedMonitor(testDb, ORG, MONITOR)
			yield* seedMonitor(testDb, OTHER_ORG, OTHER_MONITOR)
			const page = yield* createPage("acme")

			const foreign = yield* Effect.flip(
				service.createComponent(ORG, page.id, { name: "API", monitorId: OTHER_MONITOR }),
			)
			assert.strictEqual(foreign._tag, "@maple/http/errors/StatusPageValidationError")

			const api = yield* service.createComponent(ORG, page.id, { name: "API", monitorId: MONITOR })
			const web = yield* service.createComponent(ORG, page.id, { name: "Web" })
			assert.deepStrictEqual([api.position, web.position], [0, 1])

			const reordered = yield* service.reorderComponents(ORG, page.id, [web.id, api.id])
			assert.deepStrictEqual(
				Arr.map(reordered, (row) => [row.name, row.position]),
				[
					["Web", 0],
					["API", 1],
				],
			)
			const partial = yield* Effect.flip(service.reorderComponents(ORG, page.id, [web.id]))
			assert.strictEqual(partial._tag, "@maple/http/errors/StatusPageValidationError")

			// After a delete leaves a gap, a new component still lands last, not on top of one.
			yield* service.removeComponent(ORG, web.id)
			const docs = yield* service.createComponent(ORG, page.id, { name: "Docs" })
			assert.deepStrictEqual(
				Arr.map(yield* service.listComponents(ORG, page.id), (row) => [row.name, row.position]),
				[
					["API", 1],
					["Docs", 2],
				],
			)
			assert.strictEqual(docs.position, 2)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("a post racing the sweep's completion is judged at retry time and never reopens it", () => {
		const testDb = freshDb()
		const { layer, arm } = makeStaleReadLayer(testDb)
		return Effect.gen(function* () {
			const now = Date.UTC(2026, 10, 11, 15)
			yield* TestClock.setTime(now)
			const service = yield* StatusPagesService
			const page = yield* createPage("acme")
			const maintenance = yield* service.createIncident(ORG, page.id, {
				kind: "maintenance",
				title: "Database upgrade",
				impact: "none",
				status: "scheduled",
				body: "Planned",
				componentIds: [],
				source: "dashboard",
				scheduledStart: now + 60_000,
				scheduledEnd: now + 120_000,
			})
			yield* service.postUpdate(ORG, maintenance.id, {
				status: "in_progress",
				body: "Started",
				source: "dashboard",
			})
			yield* service.postUpdate(ORG, maintenance.id, {
				status: "completed",
				body: "Done",
				source: "api",
			})
			// The post read in progress; the window ends before its write, which then finds it completed.
			yield* arm({ status: "in_progress" }, TestClock.adjust("5 minutes"))
			const refused = yield* Effect.flip(
				service.postUpdate(ORG, maintenance.id, {
					status: "in_progress",
					body: "Still going",
					source: "dashboard",
				}),
			)
			assert.include(refused.message, "window has ended")
			const current = yield* service.getIncident(ORG, maintenance.id)
			assert.deepStrictEqual([current.status, current.updates.length], ["completed", 3])
		}).pipe(Effect.provide(layer))
	})

	it.effect("maintenance started ahead of its window counts from the moment it started", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const now = Date.UTC(2026, 10, 11, 15)
			yield* TestClock.setTime(now)
			const service = yield* StatusPagesService
			const page = yield* createPage("acme")
			const maintenance = yield* service.createIncident(ORG, page.id, {
				kind: "maintenance",
				title: "Database upgrade",
				impact: "none",
				status: "scheduled",
				body: "Planned",
				componentIds: [],
				source: "dashboard",
				scheduledStart: now + 3_600_000,
				scheduledEnd: now + 7_200_000,
			})
			const started = yield* service.postUpdate(ORG, maintenance.id, {
				status: "in_progress",
				body: "Started",
				source: "dashboard",
			})
			assert.strictEqual(started.startedAt, now)
			// Moving only the end is allowed before the planned start, and keeps the real one.
			const extended = yield* service.updateIncident(ORG, maintenance.id, {
				scheduledEnd: now + 10_800_000,
			})
			assert.deepStrictEqual([extended.startedAt, extended.scheduledEnd], [now, now + 10_800_000])
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("maintenance recorded as completed ended with its window, not when it was written down", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const now = Date.UTC(2026, 10, 11, 15)
			yield* TestClock.setTime(now)
			const service = yield* StatusPagesService
			const page = yield* createPage("acme")
			const finished = (scheduledEnd: number) =>
				service.createIncident(ORG, page.id, {
					kind: "maintenance",
					title: "Database upgrade",
					impact: "none",
					status: "completed",
					body: "Done",
					componentIds: [],
					source: "dashboard",
					scheduledStart: now - 7_200_000,
					scheduledEnd,
				})
			assert.strictEqual((yield* finished(now - 3_600_000)).resolvedAt, now - 3_600_000)
			// Finished ahead of its planned end: it ended by now.
			assert.strictEqual((yield* finished(now + 3_600_000)).resolvedAt, now)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("lists an org's incidents across pages, filtered by state and paged newest first", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const service = yield* StatusPagesService
			const first = yield* createPage("first")
			const second = yield* createPage("second")
			const other = yield* createPage("other-org", OrgId.make("org_status_other"))
			const open = (pageId: StatusPageId, title: string, orgId: OrgId = ORG) =>
				TestClock.adjust("1 minute").pipe(
					Effect.andThen(
						service.createIncident(orgId, pageId, {
							kind: "incident",
							title,
							impact: "minor",
							status: "investigating",
							body: title,
							componentIds: [],
							source: "api",
							createdBy: USER,
						}),
					),
				)
			const a = yield* open(first.id, "A")
			yield* open(second.id, "B")
			yield* open(first.id, "C")
			yield* open(other.id, "Elsewhere", OrgId.make("org_status_other"))
			yield* service.postUpdate(ORG, a.id, { status: "resolved", body: "Fixed", source: "api" })

			const titles = (options: Parameters<typeof service.listOrgIncidents>[1]) =>
				service
					.listOrgIncidents(ORG, options)
					.pipe(Effect.map((list) => Arr.map(list, (i) => i.title)))
			assert.deepStrictEqual(yield* titles({ pageId: null, state: "all", limit: 10, offset: 0 }), [
				"C",
				"B",
				"A",
			])
			assert.deepStrictEqual(yield* titles({ pageId: null, state: "open", limit: 10, offset: 0 }), [
				"C",
				"B",
			])
			assert.deepStrictEqual(yield* titles({ pageId: null, state: "closed", limit: 10, offset: 0 }), [
				"A",
			])
			assert.deepStrictEqual(yield* titles({ pageId: null, state: "all", limit: 1, offset: 1 }), ["B"])
			assert.deepStrictEqual(yield* titles({ pageId: first.id, state: "all", limit: 10, offset: 0 }), [
				"C",
				"A",
			])
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("backdates an incident's start and records when it ended, refusing impossible times", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const now = Date.UTC(2026, 10, 11, 15)
			yield* TestClock.setTime(now)
			const service = yield* StatusPagesService
			const page = yield* createPage("acme")
			const base: CreateStatusPageIncidentInput = {
				kind: "incident",
				title: "Elevated errors",
				impact: "major",
				status: "investigating",
				body: "Looking",
				componentIds: [],
				source: "dashboard",
			}
			const refused = (effect: Effect.Effect<unknown, { readonly _tag: string }>) =>
				Effect.flip(effect).pipe(
					Effect.map((error) =>
						assert.strictEqual(error._tag, "@maple/http/errors/StatusPageValidationError"),
					),
				)
			yield* refused(service.createIncident(ORG, page.id, { ...base, startedAt: now + 60_000 }))
			yield* refused(
				service.createIncident(ORG, page.id, {
					...base,
					kind: "maintenance",
					status: "scheduled",
					scheduledStart: now + DAY,
					scheduledEnd: now + 2 * DAY,
					startedAt: now - 60_000,
				}),
			)

			const began = now - 55 * 60_000
			const incident = yield* service.createIncident(ORG, page.id, { ...base, startedAt: began })
			assert.strictEqual(incident.startedAt, began)

			const close = (resolvedAt: number) =>
				service.postUpdate(ORG, incident.id, {
					status: "resolved",
					body: "Fixed",
					source: "api",
					resolvedAt,
				})
			yield* refused(close(began - 1))
			yield* refused(close(now + 1))
			yield* refused(
				service.postUpdate(ORG, incident.id, {
					status: "monitoring",
					body: "Watching",
					source: "api",
					resolvedAt: now,
				}),
			)
			const ended = now - 10 * 60_000
			const resolved = yield* close(ended)
			assert.deepStrictEqual([resolved.startedAt, resolved.resolvedAt], [began, ended])

			yield* refused(service.updateIncident(ORG, incident.id, { startedAt: ended + 1 }))
			yield* refused(service.updateIncident(ORG, incident.id, { resolvedAt: now + 1 }))
			const corrected = yield* service.updateIncident(ORG, incident.id, {
				startedAt: began - 60_000,
				resolvedAt: ended + 60_000,
			})
			assert.deepStrictEqual(
				[corrected.startedAt, corrected.resolvedAt],
				[began - 60_000, ended + 60_000],
			)

			const open = yield* service.createIncident(ORG, page.id, base)
			yield* refused(service.updateIncident(ORG, open.id, { resolvedAt: now }))
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("edits a maintenance window only within what its status allows", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const now = Date.UTC(2026, 10, 11, 15)
			const HOUR = 3_600_000
			yield* TestClock.setTime(now)
			const service = yield* StatusPagesService
			const page = yield* createPage("acme")
			const maintenance = yield* service.createIncident(ORG, page.id, {
				kind: "maintenance",
				title: "Database upgrade",
				impact: "none",
				status: "scheduled",
				body: "Planned",
				componentIds: [],
				source: "dashboard",
				scheduledStart: now + HOUR,
				scheduledEnd: now + 2 * HOUR,
			})
			const edit = (patch: { scheduledStart?: number; scheduledEnd?: number }) =>
				service.updateIncident(ORG, maintenance.id, patch)
			const refusedWith = (patch: { scheduledStart?: number; scheduledEnd?: number }) =>
				Effect.flip(edit(patch)).pipe(Effect.map((error) => error.message))

			assert.include(yield* refusedWith({ scheduledStart: now - HOUR }), "can't start in the past")
			assert.include(yield* refusedWith({ scheduledEnd: now + HOUR }), "end after it starts")
			const moved = yield* edit({ scheduledStart: now + 3 * HOUR, scheduledEnd: now + 4 * HOUR })
			assert.deepStrictEqual(
				[moved.scheduledStart, moved.scheduledEnd, moved.startedAt],
				[now + 3 * HOUR, now + 4 * HOUR, now + 3 * HOUR],
			)

			yield* service.postUpdate(ORG, maintenance.id, {
				status: "in_progress",
				body: "Started early",
				source: "dashboard",
			})
			assert.include(yield* refusedWith({ scheduledStart: now + HOUR }), "can't move into the future")
			assert.include(
				yield* refusedWith({ scheduledStart: now - HOUR, scheduledEnd: now - 1 }),
				"end in the future",
			)
			const extended = yield* edit({ scheduledStart: now - HOUR, scheduledEnd: now + 5 * HOUR })
			assert.strictEqual(extended.scheduledEnd, now + 5 * HOUR)

			yield* service.postUpdate(ORG, maintenance.id, {
				status: "completed",
				body: "Done",
				source: "dashboard",
			})
			assert.include(yield* refusedWith({ scheduledEnd: now + 6 * HOUR }), "keeps its window")
			// Sending the saved window back is no change, so it is not refused.
			const unchanged = yield* edit({ scheduledStart: now - HOUR, scheduledEnd: now + 5 * HOUR })
			assert.strictEqual(unchanged.status, "completed")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("rotates a break-glass token, storing only its hash and suffix", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* StatusPagesService
					const page = yield* createPage("acme")
					const token = yield* service.rotateBreakGlassToken(ORG, page.id)
					assert.isTrue(Str.startsWith(STATUS_PAGE_BREAK_GLASS_PREFIX)(token))
					const row = yield* pageRow(testDb, page.id)
					assert.strictEqual(
						row?.break_glass_token_sha256,
						yield* Effect.promise(() => sha256Base64Url(token)),
					)
					// The raw token appears in no column of the page.
					const dump = yield* Effect.promise(() =>
						testDb.pglite.query<{ dump: string }>(
							`SELECT row_to_json(p)::text AS dump FROM status_pages p`,
						),
					)
					assert.isFalse(Arr.some(dump.rows, (entry) => Str.includes(token)(entry.dump)))
					const record = yield* service.get(ORG, page.id)
					assert.strictEqual(record.breakGlassTokenSuffix, Str.slice(-6)(token))

					yield* service.revokeBreakGlassToken(ORG, page.id)
					assert.isNull((yield* pageRow(testDb, page.id))?.break_glass_token_sha256)
					assert.isNull((yield* service.get(ORG, page.id)).breakGlassTokenSuffix)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// stores only a slow hash of the page password and checks visibility against it
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* StatusPagesService
					const page = yield* createPage("acme")
					const early = yield* Effect.flip(service.update(ORG, page.id, { visibility: "password" }))
					assert.include(early.message, "Set a page password")
					const short = yield* Effect.flip(service.setPassword(ORG, page.id, "seven77"))
					assert.strictEqual(short._tag, "@maple/http/errors/StatusPageValidationError")

					const before = yield* revision(testDb, page.id)
					const withPassword = yield* service.setPassword(ORG, page.id, "correct horse battery")
					assert.isTrue(withPassword.hasPassword)
					assert.strictEqual(yield* revision(testDb, page.id), before + 1)
					const stored = yield* Effect.promise(() =>
						testDb.pglite.query<{ password_hash: string; dump: string }>(
							`SELECT password_hash, row_to_json(p)::text AS dump FROM status_pages p WHERE id = $1`,
							[page.id],
						),
					)
					const row = stored.rows[0]
					assert.isTrue(
						yield* verifyStatusPagePassword("correct horse battery", row?.password_hash ?? ""),
					)
					assert.isFalse(Str.includes("correct horse battery")(row?.dump ?? ""))

					const locked = yield* service.update(ORG, page.id, { visibility: "password" })
					assert.strictEqual(locked.visibility, "password")
					const removing = yield* Effect.flip(service.removePassword(ORG, page.id))
					assert.include(removing.message, "before removing its password")

					yield* service.update(ORG, page.id, { visibility: "internal" })
					assert.isFalse((yield* service.removePassword(ORG, page.id)).hasPassword)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
		}),
	)

	it.effect("bumps the page revision on every visible mutation", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const service = yield* StatusPagesService
			const page = yield* createPage("acme")
			const first = yield* service.createComponent(ORG, page.id, { name: "First" })
			const incident = yield* service.createIncident(ORG, page.id, {
				kind: "incident",
				title: "Outage",
				impact: "critical",
				status: "investigating",
				body: "Down",
				componentIds: [first.id],
				source: "dashboard",
			})
			const extra = StatusPageComponentId.make("55555555-5555-4555-8555-555555555555")
			const mutations: ReadonlyArray<readonly [string, Effect.Effect<unknown, unknown>]> = [
				["update", service.update(ORG, page.id, { showPoweredBy: false })],
				["rotateBreakGlassToken", service.rotateBreakGlassToken(ORG, page.id)],
				["revokeBreakGlassToken", service.revokeBreakGlassToken(ORG, page.id)],
				["createComponent", service.createComponent(ORG, page.id, { name: "Second" })],
				["updateComponent", service.updateComponent(ORG, first.id, { manualStatus: "degraded" })],
				[
					"reorderComponents",
					service
						.listComponents(ORG, page.id)
						.pipe(
							Effect.flatMap((rows) =>
								service.reorderComponents(
									ORG,
									page.id,
									Arr.map(rows, (row) => row.id).reverse(),
								),
							),
						),
				],
				[
					"createIncident",
					service.createIncident(ORG, page.id, {
						kind: "incident",
						title: "More",
						impact: "minor",
						status: "identified",
						body: "b",
						componentIds: [],
						source: "api",
					}),
				],
				[
					"postUpdate",
					service.postUpdate(ORG, incident.id, {
						status: "identified",
						body: "Found it",
						source: "api",
					}),
				],
				["updateIncident", service.updateIncident(ORG, incident.id, { title: "Outage in us-east" })],
				["removeIncident", service.removeIncident(ORG, incident.id)],
				["removeComponent", service.removeComponent(ORG, first.id)],
			]
			yield* Effect.forEach(mutations, ([name, mutation]) =>
				Effect.gen(function* () {
					const before = yield* revision(testDb, page.id)
					yield* mutation
					assert.strictEqual(yield* revision(testDb, page.id), before + 1, name)
				}),
			)
			// A failed mutation rolls back its bump with the write.
			const before = yield* revision(testDb, page.id)
			yield* Effect.flip(service.updateComponent(ORG, extra, { name: "Nope" }))
			yield* Effect.flip(
				service.update(ORG, page.id, { theme: { ...DEFAULT_STATUS_PAGE_THEME, accent: "nope" } }),
			)
			assert.strictEqual(yield* revision(testDb, page.id), before)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	describe("config", () => {
		const NO_CHANGES = { fields: [], created: [], updated: [], deleted: [], reordered: false }

		const seeded = (testDb: TestDb) =>
			Effect.gen(function* () {
				const service = yield* StatusPagesService
				yield* seedMonitor(testDb, ORG, MONITOR)
				yield* seedMonitor(testDb, OTHER_ORG, OTHER_MONITOR)
				const page = yield* createPage("config")
				const api = yield* service.createComponent(ORG, page.id, { name: "API", monitorId: MONITOR })
				const web = yield* service.createComponent(ORG, page.id, { name: "Web" })
				const docs = yield* service.createComponent(ORG, page.id, { name: "Docs" })
				return { service, page, api, web, docs, config: yield* service.getConfig(ORG, page.id) }
			})

		it.effect("a document without a visibility keeps the page's, so it never opens a page", () =>
			Effect.gen(function* () {
				{
					const testDb = freshDb()
					yield* Effect.gen(function* () {
						const { service, page, config } = yield* seeded(testDb)
						const internal = yield* service.applyConfig(
							ORG,
							page.id,
							{ ...config, visibility: "internal" },
							USER,
						)
						assert.deepStrictEqual(internal.changes.fields, ["visibility"])
						const { visibility: _visibility, ...withoutVisibility } = config
						const kept = yield* service.applyConfig(ORG, page.id, withoutVisibility, USER)
						assert.strictEqual(kept.config.visibility, "internal")
						assert.deepStrictEqual(kept.changes, NO_CHANGES)
						const refused = yield* Effect.flip(
							service.applyConfig(ORG, page.id, { ...config, visibility: "password" }, USER),
						)
						assert.include(refused.message, "Set a page password")
					}).pipe(Effect.provide(makeLayer(testDb)))
				}
				{
					// refuses ids of another page, duplicates, foreign monitors and bad themes, changing nothing
					const testDb = freshDb()
					yield* Effect.gen(function* () {
						const { service, page, config } = yield* seeded(testDb)
						const other = yield* createPage("config-other")
						const elsewhere = yield* service.createComponent(ORG, other.id, { name: "Elsewhere" })
						const foreignOrgPage = yield* createPage("config-foreign", OTHER_ORG)
						const foreignOrg = yield* service.createComponent(OTHER_ORG, foreignOrgPage.id, {
							name: "X",
						})
						const before = yield* revision(testDb, page.id)
						const first = config.components[0]
						assert.isDefined(first)
						const withRenamedPage = { ...config, name: "Renamed" }
						const cases: ReadonlyArray<readonly [StatusPageConfig, string]> = [
							[
								{
									...withRenamedPage,
									components: [...config.components, { id: elsewhere.id, name: "E" }],
								},
								`Component ${Schema.encodeSync(StatusPageComponentPublicId)(elsewhere.id)} is not on this page`,
							],
							[
								{ ...withRenamedPage, components: [{ id: foreignOrg.id, name: "X" }] },
								`Component ${Schema.encodeSync(StatusPageComponentPublicId)(foreignOrg.id)} is not on this page`,
							],
							[
								{
									...withRenamedPage,
									components: [...config.components, { ...first, name: "Twice" }],
								},
								"is listed more than once",
							],
							[
								{
									...withRenamedPage,
									components: [{ name: "Foreign", monitor_id: OTHER_MONITOR }],
								},
								"Unknown uptime monitor upm_",
							],
							[
								{ ...withRenamedPage, theme: { appearance: "light", text: "#757575" } },
								"4.49:1",
							],
							[
								{ ...withRenamedPage, components: [{ name: " " }] },
								"components[0].name is required",
							],
						]
						yield* Effect.forEach(cases, ([input, message]) =>
							Effect.flip(service.applyConfig(ORG, page.id, input, USER)).pipe(
								Effect.map((error) => {
									assert.strictEqual(
										error._tag,
										"@maple/http/errors/StatusPageValidationError",
									)
									assert.include(error.message, message)
								}),
							),
						)
						assert.strictEqual(yield* revision(testDb, page.id), before)
						assert.deepStrictEqual(yield* service.getConfig(ORG, page.id), config)
						assert.strictEqual((yield* service.listComponents(ORG, other.id)).length, 1)
					}).pipe(Effect.provide(makeLayer(testDb)))
				}
				{
					// with if_version, an edited config is a conflict and nothing is written
					const testDb = freshDb()
					yield* Effect.gen(function* () {
						const { service, page, config, web } = yield* seeded(testDb)
						yield* service.createComponent(ORG, page.id, { name: "Added meanwhile" })
						const moved = yield* service.getConfig(ORG, page.id)
						assert.notStrictEqual(moved.version, config.version)
						const conflict = yield* Effect.flip(
							service.applyConfig(ORG, page.id, config, USER, { ifVersion: config.version }),
						)
						assert.strictEqual(conflict._tag, "@maple/http/errors/StatusPageConflictError")
						assert.include(conflict.message, "changed since it was read")
						assert.deepStrictEqual(yield* service.getConfig(ORG, page.id), moved)

						const applied = yield* service.applyConfig(
							ORG,
							page.id,
							{ ...moved, name: "Fresh" },
							USER,
							{
								ifVersion: moved.version,
							},
						)
						assert.strictEqual(applied.config.name, "Fresh")
						assert.notStrictEqual(applied.config.version, moved.version)
						assert.isTrue(Arr.some(applied.config.components, (c) => c.id === web.id))
					}).pipe(Effect.provide(makeLayer(testDb)))
				}
			}),
		)

		it.effect("a status flip between read and apply is no conflict; a rename by someone else is", () =>
			Effect.gen(function* () {
				{
					const testDb = freshDb()
					yield* Effect.gen(function* () {
						const { service, page, config, web } = yield* seeded(testDb)
						const before = yield* revision(testDb, page.id)
						// What a monitor flip does to the page (`bumpPagesForMonitors`), and a reconcile's bump.
						yield* Effect.promise(() =>
							executeSql(
								testDb,
								`UPDATE status_pages SET revision = revision + 1 WHERE id IN (
							SELECT page_id FROM status_page_components WHERE monitor_id = $1)`,
								[MONITOR],
							),
						)
						yield* Effect.promise(() =>
							executeSql(
								testDb,
								`UPDATE status_pages SET revision = revision + 1 WHERE id = $1`,
								[page.id],
							),
						)
						assert.strictEqual(yield* revision(testDb, page.id), before + 2)
						const applied = yield* service.applyConfig(
							ORG,
							page.id,
							{ ...config, description: "Edited during an outage." },
							USER,
							{ ifVersion: config.version },
						)
						assert.deepStrictEqual(applied.changes.fields, ["description"])

						const read = yield* service.getConfig(ORG, page.id)
						yield* service.updateComponent(ORG, web.id, { name: "Web app" })
						const conflict = yield* Effect.flip(
							service.applyConfig(ORG, page.id, { ...read, name: "Mine" }, USER, {
								ifVersion: read.version,
							}),
						)
						assert.strictEqual(conflict._tag, "@maple/http/errors/StatusPageConflictError")
						assert.strictEqual((yield* service.get(ORG, page.id)).name, read.name)
					}).pipe(Effect.provide(makeLayer(testDb)))
				}
				{
					// a missing or cross-org page is not found
					const testDb = freshDb()
					yield* Effect.gen(function* () {
						const { service, page, config } = yield* seeded(testDb)
						const read = yield* Effect.flip(service.getConfig(OTHER_ORG, page.id))
						assert.strictEqual(read._tag, "@maple/http/errors/StatusPageNotFoundError")
						const write = yield* Effect.flip(
							service.applyConfig(OTHER_ORG, page.id, config, USER),
						)
						assert.strictEqual(write._tag, "@maple/http/errors/StatusPageNotFoundError")
					}).pipe(Effect.provide(makeLayer(testDb)))
				}
			}),
		)
	})

	describe("create with components and drafts", () => {
		const pageCount = (testDb: TestDb) =>
			Effect.promise(() =>
				testDb.pglite.query<{ count: number }>(`SELECT count(*)::int AS count FROM status_pages`),
			).pipe(Effect.map((result) => result.rows[0]?.count))

		it.effect("creates nothing when a component is invalid or names another org's monitor", () => {
			const testDb = freshDb()
			return Effect.gen(function* () {
				yield* seedMonitor(testDb, OTHER_ORG, OTHER_MONITOR)
				const service = yield* StatusPagesService
				const foreign = yield* Effect.flip(
					service.create(ORG, {
						name: "Acme",
						slug: "acme-foreign",
						components: [{ name: "API" }, { name: "Stolen", monitor_id: OTHER_MONITOR }],
						createdBy: USER,
					}),
				)
				assert.strictEqual(foreign._tag, "@maple/http/errors/StatusPageValidationError")
				assert.include(foreign.message, "upm_")
				const blank = yield* Effect.flip(
					service.create(ORG, {
						name: "Acme",
						slug: "acme-blank",
						components: [{ name: "API" }, { name: "   " }],
						createdBy: USER,
					}),
				)
				assert.include(blank.message, "components[1].name")
				assert.strictEqual(yield* pageCount(testDb), 0)
			}).pipe(Effect.provide(makeLayer(testDb)))
		})
	})
})
