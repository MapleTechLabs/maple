import { vi } from "vitest"
import { assert, describe, it } from "@effect/vitest"
import { DateTime, Array as Arr, Clock, Duration, Effect, Exit, Order, Schema, Option } from "effect"
import { TestClock } from "effect/testing"
import {
	AlertForbiddenError,
	AlertMaintenanceWindowCreateRequest,
	AlertMaintenanceWindowNotFoundError,
	AlertMaintenanceWindowUpdateRequest,
	AlertRuleId,
	AlertValidationError,
	IsoDateTimeString,
	type AlertMaintenanceSchedule,
	type AlertMaintenanceWindowId,
	type AlertSilenceMatchers,
} from "@maple/domain/http"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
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
	memberGrants,
} from "./alerts-service-test-support"

const freshDb = useFreshTestDb()

const iso = Schema.decodeUnknownSync(IsoDateTimeString)
const at = (ms: number) => iso(DateTime.formatIso(DateTime.makeUnsafe(ms)))
const orgId = asOrgId("org_maintenance")
const otherOrgId = asOrgId("org_maintenance_other")
const userId = asUserId("user_maintenance")
const MINUTE = 60_000

// DEFAULT_CLOCK_EPOCH_MS is Tuesday 2023-11-14 22:13:20 UTC.
const nightly: AlertMaintenanceSchedule = {
	_tag: "weekly",
	timeZone: "UTC",
	days: ["tue", "wed", "thu"],
	startTime: "23:30",
	durationMinutes: 60,
}
const TUE_2330 = Date.parse("2023-11-14T23:30:00Z")
const WED_2330 = Date.parse("2023-11-15T23:30:00Z")
const THU_2330 = Date.parse("2023-11-16T23:30:00Z")

const layer = () => makeLayer(freshDb(), makeWarehouseStub({ tracesAggregateRows: [] }))

const createWindow = (
	options: {
		readonly schedule?: AlertMaintenanceSchedule
		readonly matchers?: AlertSilenceMatchers
		readonly org?: typeof orgId
		readonly enabled?: boolean
	} = {},
) =>
	AlertMaintenanceWindowsService.use((windows) =>
		windows.create(
			options.org ?? orgId,
			userId,
			adminGrants,
			new AlertMaintenanceWindowCreateRequest({
				name: "Nightly DB",
				reason: "vacuum",
				matchers: options.matchers ?? { services: ["checkout"] },
				schedule: options.schedule ?? nightly,
				...Option.match(Option.fromUndefinedOr(options.enabled), {
					onNone: () => undefined,
					onSome: (enabled) => ({ enabled }),
				}),
			}),
		),
	)

const byStart = Order.mapInput(Order.Number, (silence: { readonly startsAt: string }) =>
	Date.parse(silence.startsAt),
)

/** The window's silences, in start order. */
const occurrenceSilences = (windowId: AlertMaintenanceWindowId, org = orgId) =>
	AlertSilencesService.use((silences) => silences.list(org)).pipe(
		Effect.map((response) =>
			Arr.sort(
				Arr.filter(response.silences, (silence) => silence.maintenanceWindowId === windowId),
				byStart,
			),
		),
	)

/** The window's silences as `[startsAt, endsAt]`. */
const windows = (windowId: AlertMaintenanceWindowId, org = orgId) =>
	occurrenceSilences(windowId, org).pipe(
		Effect.map((silences) => Arr.map(silences, (silence) => [silence.startsAt, silence.endsAt])),
	)

describe("AlertMaintenanceWindowsService", () => {
	it.effect("materializes idempotently and extends the horizon as time passes", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const service = yield* AlertMaintenanceWindowsService
			const window = yield* createWindow()
			const before = yield* occurrenceSilences(window.id)

			const first = yield* service.materialize(DEFAULT_CLOCK_EPOCH_MS)
			yield* service.materialize(DEFAULT_CLOCK_EPOCH_MS)
			const again = yield* occurrenceSilences(window.id)
			assert.deepStrictEqual(
				Arr.map(again, (s) => s.id),
				Arr.map(before, (s) => s.id),
			)
			assert.strictEqual(first.windows, 1)
			assert.strictEqual(first.failures, 0)

			yield* TestClock.adjust(Duration.hours(24))
			const now = yield* Clock.currentTimeMillis
			yield* service.materialize(now)
			assert.deepStrictEqual(yield* windows(window.id), [
				[at(TUE_2330), at(TUE_2330 + 60 * MINUTE)],
				[at(WED_2330), at(WED_2330 + 60 * MINUTE)],
				[at(THU_2330), at(THU_2330 + 60 * MINUTE)],
			])
		}).pipe(Effect.provide(layer())),
	)

	it.effect("materializes every org's enabled windows and skips disabled ones", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const service = yield* AlertMaintenanceWindowsService
			const enabled = yield* createWindow({ org: otherOrgId })
			const disabled = yield* createWindow({ enabled: false })
			assert.deepStrictEqual(yield* windows(disabled.id), [])

			const result = yield* service.materialize(DEFAULT_CLOCK_EPOCH_MS)
			assert.strictEqual(result.windows, 1)
			assert.lengthOf(yield* windows(enabled.id, otherOrgId), 2)
			assert.deepStrictEqual(yield* windows(disabled.id), [])
		}).pipe(Effect.provide(layer())),
	)

	it.effect("builds a revision again on the window another edit saved first", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const service = yield* AlertMaintenanceWindowsService
			const window = yield* createWindow()
			const seen: Array<ReadonlyArray<string>> = []

			// A duration change, merged into the schedule it was shown; the day moves under its first read.
			const revised = yield* service.revise(orgId, userId, adminGrants, window.id, (current) =>
				Effect.gen(function* () {
					if (current.schedule._tag !== "weekly") return new AlertMaintenanceWindowUpdateRequest({})
					seen.push(current.schedule.days)
					if (seen.length === 1) {
						yield* service.update(
							orgId,
							userId,
							adminGrants,
							window.id,
							new AlertMaintenanceWindowUpdateRequest({
								schedule: { ...nightly, days: ["fri"] },
							}),
						)
					}
					return new AlertMaintenanceWindowUpdateRequest({
						schedule: { ...current.schedule, durationMinutes: 120 },
					})
				}),
			)

			assert.deepStrictEqual(seen, [["tue", "wed", "thu"], ["fri"]])
			assert.deepStrictEqual(revised.schedule, { ...nightly, days: ["fri"], durationMinutes: 120 })
			assert.deepStrictEqual((yield* service.get(orgId, window.id)).schedule, revised.schedule)
		}).pipe(Effect.provide(layer())),
	)

	it.effect("gives up a revision that every attempt loses to another edit", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const service = yield* AlertMaintenanceWindowsService
			const window = yield* createWindow()

			const exit = yield* Effect.exit(
				service.revise(orgId, userId, adminGrants, window.id, () =>
					service
						.update(
							orgId,
							userId,
							adminGrants,
							window.id,
							new AlertMaintenanceWindowUpdateRequest({ reason: "moved again" }),
						)
						.pipe(Effect.as(new AlertMaintenanceWindowUpdateRequest({ name: "Renamed" }))),
				),
			)

			assert.isTrue(Exit.isFailure(exit))
			assert.strictEqual((yield* service.get(orgId, window.id)).name, "Nightly DB")
		}).pipe(Effect.provide(layer())),
	)

	it.effect("refuses members, ended one-off windows and unknown rules", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const service = yield* AlertMaintenanceWindowsService
			const request = (schedule: AlertMaintenanceSchedule, matchers: AlertSilenceMatchers) =>
				new AlertMaintenanceWindowCreateRequest({ name: "x", matchers, schedule })

			const denied = yield* Effect.exit(
				service.create(orgId, userId, memberGrants, request(nightly, { services: ["checkout"] })),
			)
			const ended = yield* Effect.exit(
				service.create(
					orgId,
					userId,
					adminGrants,
					request(
						{
							_tag: "once",
							startsAt: at(DEFAULT_CLOCK_EPOCH_MS - 120 * MINUTE),
							endsAt: at(DEFAULT_CLOCK_EPOCH_MS - 60 * MINUTE),
						},
						{ services: ["checkout"] },
					),
				),
			)
			const unknownRule = yield* Effect.exit(
				service.create(
					orgId,
					userId,
					adminGrants,
					request(nightly, {
						ruleIds: [Schema.decodeSync(AlertRuleId)("0b8f7c1e-2f61-4f1e-9d2a-3c4b5d6e7f80")],
					}),
				),
			)
			assert.instanceOf(getError(denied), AlertForbiddenError)
			assert.instanceOf(getError(ended), AlertValidationError)
			assert.instanceOf(getError(unknownRule), AlertValidationError)
			assert.isTrue(Exit.isFailure(unknownRule))
			assert.lengthOf((yield* service.list(orgId)).windows, 0)
		}).pipe(Effect.provide(layer())),
	)

	it.effect("lists one window's silences, within the org only", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const first = yield* createWindow()
			const second = yield* createWindow({ matchers: { services: ["cart"] } })
			const silences = yield* AlertSilencesService
			const ofFirst = yield* silences.list(orgId, { maintenanceWindowId: first.id })
			assert.lengthOf(ofFirst.silences, 2)
			assert.isTrue(Arr.every(ofFirst.silences, (silence) => silence.maintenanceWindowId === first.id))
			const ofSecond = yield* silences.list(orgId, {
				maintenanceWindowId: second.id,
				status: "scheduled",
			})
			assert.lengthOf(ofSecond.silences, 2)
			assert.lengthOf((yield* silences.list(otherOrgId, { maintenanceWindowId: first.id })).silences, 0)
		}).pipe(Effect.provide(layer())),
	)

	it.effect(
		"delete locks alert_maintenance_windows before alert_silences and leaves no orphaned future silences under concurrent materialize/update",
		() => {
			const db = freshDb()
			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const service = yield* AlertMaintenanceWindowsService
				const window = yield* createWindow()

				const queries = vi.spyOn(db.pglite, "query")
				const [deleteOutcome, secondDeleteOutcome] = yield* Effect.all(
					[
						Effect.exit(service.delete(orgId, userId, adminGrants, window.id)),
						Effect.exit(service.delete(orgId, userId, adminGrants, window.id)),
						service.materialize(DEFAULT_CLOCK_EPOCH_MS),
						Effect.exit(
							service.update(
								orgId,
								userId,
								adminGrants,
								window.id,
								new AlertMaintenanceWindowUpdateRequest({ name: "Concurrent edit" }),
							),
						),
					],
					{ concurrency: "unbounded" },
				)

				const deleteSteps = Arr.flatMap(queries.mock.calls, ([sql]) => {
					if (/^\s*delete\s+from\s+"?alert_maintenance_windows"?/iu.test(sql))
						return ["delete_window"]
					if (/^\s*delete\s+from\s+"?alert_silences"?/iu.test(sql)) return ["delete_silences"]
					return []
				})
				queries.mockRestore()

				// Exactly one delete succeeds and the second fails with AlertMaintenanceWindowNotFoundError.
				const outcomes = [deleteOutcome, secondDeleteOutcome]
				assert.strictEqual(Arr.filter(outcomes, Exit.isSuccess).length, 1)
				const failedDelete = Arr.findFirst(outcomes, Exit.isFailure)
				assert.isTrue(
					failedDelete._tag === "Some" &&
						Schema.is(AlertMaintenanceWindowNotFoundError)(getError(failedDelete.value)),
				)

				// Window row deletion precedes silence retirement (matching syncWindow's lock order).
				const firstDeleteWindow = deleteSteps.indexOf("delete_window")
				const firstDeleteSilences = deleteSteps.indexOf("delete_silences")
				assert.isAtLeast(firstDeleteWindow, 0)
				assert.isAtLeast(firstDeleteSilences, 0)
				assert.isBelow(firstDeleteWindow, firstDeleteSilences)

				// No orphaned future silences survive after concurrent delete + materialize + update.
				assert.deepStrictEqual(yield* occurrenceSilences(window.id), [])
			}).pipe(Effect.provide(makeLayer(db, makeWarehouseStub({ tracesAggregateRows: [] }))))
		},
	)
})
