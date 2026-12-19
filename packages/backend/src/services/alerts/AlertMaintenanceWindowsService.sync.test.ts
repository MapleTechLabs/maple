/**
 * How a window's silences follow its schedule through edits, passes and races: each running
 * occurrence keeps its own row, an edit ends or reopens running rows, a pass holding a stale
 * read writes nothing, and window-owned silences are managed only through the window.
 */
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Exit, Layer, Option, Order, Schema } from "effect"
import { TestClock } from "effect/testing"
import {
	AlertMaintenanceWindowCreateRequest,
	AlertValidationError,
	type AlertMaintenanceSchedule,
	type AlertMaintenanceWindowId,
} from "@maple/domain/http"

import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend/testing/test-pglite"
import { AlertMaintenanceWindowsService } from "./AlertMaintenanceWindowsService"
import { AlertSilencesService } from "./AlertSilencesService"

import {
	DEFAULT_CLOCK_EPOCH_MS,
	adminGrants,
	asOrgId,
	asUserId,
	getError,
	makeLayer,
	makeWarehouseStub,
} from "./alerts-service-test-support"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const orgId = asOrgId("org_maintenance_sync")
const userId = asUserId("user_maintenance_sync")
const MINUTE = 60_000
const HOUR = 60 * MINUTE
// Tuesday 2023-11-14 22:13:20 UTC.
const NOW = DEFAULT_CLOCK_EPOCH_MS
const TUE_2330 = Date.parse("2023-11-14T23:30:00Z")

const setup = () => {
	const testDb = createTestDb(trackedDbs)
	const layer = Layer.mergeAll(
		makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: [] })),
		testDb.layer,
	)
	return { testDb, layer }
}

const nightly: AlertMaintenanceSchedule = {
	_tag: "weekly",
	timeZone: "UTC",
	days: ["tue", "wed", "thu"],
	startTime: "23:30",
	durationMinutes: 60,
}

const createWindow = (schedule: AlertMaintenanceSchedule, name = "Nightly DB") =>
	AlertMaintenanceWindowsService.use((windows) =>
		windows.create(
			orgId,
			userId,
			adminGrants,
			new AlertMaintenanceWindowCreateRequest({ name, matchers: { services: ["checkout"] }, schedule }),
		),
	)

const byStart = Order.mapInput(Order.Number, (silence: { readonly startsAt: string }) =>
	Date.parse(silence.startsAt),
)

const occurrenceSilences = (windowId: AlertMaintenanceWindowId) =>
	AlertSilencesService.use((silences) => silences.list(orgId)).pipe(
		Effect.map((response) =>
			Arr.sort(
				Arr.filter(response.silences, (silence) => silence.maintenanceWindowId === windowId),
				byStart,
			),
		),
	)

describe("maintenance window sync", () => {
	it.effect("leaves ended one-off windows out of the org's window cap", () => {
		const { testDb, layer } = setup()
		const seedWindows = (onceEndsAtMs: number | null) =>
			executeSql(
				testDb,
				`INSERT INTO alert_maintenance_windows
				   (id, org_id, name, reason, matchers_json, schedule_json, exclude_from_baselines, enabled,
				    once_ends_at, created_at, updated_at, created_by, updated_by)
				 SELECT gen_random_uuid()::text, $1, 'seeded ' || n, null, '{"services":["x"]}',
				        '{"_tag":"weekly","timeZone":"UTC","days":["sat"],"startTime":"02:00","durationMinutes":60}',
				        true, false, CASE WHEN $2::bigint IS NULL THEN NULL ELSE to_timestamp($2::bigint / 1000.0) END,
				        now(), now(), 'u', 'u'
				 FROM generate_series(1, 100) AS n`,
				[orgId, onceEndsAtMs],
			)
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* Effect.promise(() => seedWindows(NOW - HOUR))
			yield* createWindow(nightly, "Allowed")

			yield* Effect.promise(() => seedWindows(null))
			const refused = yield* Effect.exit(createWindow(nightly, "Refused"))
			assert.instanceOf(getError(refused), AlertValidationError)
		}).pipe(Effect.provide(layer))
	})

	it.effect("lets only one of two concurrent creates take an org's last window slot", () => {
		const { testDb, layer } = setup()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO alert_maintenance_windows
					   (id, org_id, name, reason, matchers_json, schedule_json, exclude_from_baselines, enabled,
					    once_ends_at, created_at, updated_at, created_by, updated_by)
					 SELECT gen_random_uuid()::text, $1, 'seeded ' || n, null, '{"services":["x"]}',
					        '{"_tag":"weekly","timeZone":"UTC","days":["sat"],"startTime":"02:00","durationMinutes":60}',
					        true, false, null, now(), now(), 'u', 'u'
					 FROM generate_series(1, 99) AS n`,
					[orgId],
				),
			)
			// PGlite runs one transaction at a time, so this pins the recount inside the
			// transaction; the advisory lock only matters on a real multi-connection Postgres.
			const results = yield* Effect.all(
				[Effect.exit(createWindow(nightly, "First")), Effect.exit(createWindow(nightly, "Second"))],
				{ concurrency: "unbounded" },
			)
			assert.lengthOf(Arr.filter(results, Exit.isSuccess), 1)
			const refused = Arr.findFirst(results, Exit.isFailure).pipe(Option.getOrThrow)
			assert.instanceOf(getError(refused), AlertValidationError)
			const listed = yield* AlertMaintenanceWindowsService.use((service) =>
				service.list(orgId, { limit: 200 }),
			)
			assert.lengthOf(listed.windows, 100)
		}).pipe(Effect.provide(layer))
	})

	it.effect("says a deleted window's silence cannot be edited, without naming an id", () => {
		const { layer } = setup()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const window = yield* createWindow(nightly, "Nightly DB")
			const first = Option.getOrThrow(Arr.head(yield* occurrenceSilences(window.id)))
			// Deleted mid-occurrence: that occurrence's silence is kept, ended at the delete.
			yield* TestClock.setTime(TUE_2330 + 10 * MINUTE)
			yield* AlertMaintenanceWindowsService.use((service) =>
				service.delete(orgId, userId, adminGrants, window.id),
			)
			const silences = yield* AlertSilencesService
			const error = getError(yield* Effect.exit(silences.end(orgId, userId, adminGrants, first.id)))
			assert.strictEqual(
				Schema.is(AlertValidationError)(error) ? error.message : String(error),
				"This silence came from a maintenance window that was deleted, so it cannot be edited",
			)
		}).pipe(Effect.provide(layer))
	})
})
