import * as Policy from "@maple/domain/policy"
import { assert, describe, it } from "@effect/vitest"
import {
	OnCallOverrideCreateRequest,
	OnCallScheduleCreateRequest,
	OrgId,
	RoleName,
	UserId,
} from "@maple/domain/http"
import { Effect, Exit, Layer, Option, Schema, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { useFreshTestDb, executeSql, type TestDb } from "@maple/backend/testing/test-pglite"
import { OrgMembersService } from "@maple/backend/services/org/OrgMembersService"
import { getError, stubOrgMembersService } from "./alerts-service-test-support"
import { OnCallSchedulesService } from "./OnCallSchedulesService"

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)
const asRoleName = Schema.decodeUnknownSync(RoleName)

const ORG = asOrgId("org_oncall")
const OTHER_ORG = asOrgId("org_oncall_other")
const ADMIN = Policy.grantsOf([asRoleName("org:admin")])
const MEMBER = Policy.grantsOf([asRoleName("org:member")])
const ana = asUserId("user_ana")
const ben = asUserId("user_ben")
const chen = asUserId("user_chen")
const at = (iso: string) => Date.parse(iso)

const freshDb = useFreshTestDb()

const makeLayer = (testDb: TestDb) =>
	Layer.effect(OnCallSchedulesService, OnCallSchedulesService.make).pipe(
		Layer.provide(
			Layer.merge(
				testDb.layer,
				Layer.succeed(
					OrgMembersService,
					stubOrgMembersService([
						{ userId: ana, email: "ana@acme.test", name: "Ana Alves", imageUrl: null },
						{ userId: ben, email: "ben@acme.test", name: "Ben Brook", imageUrl: null },
						{ userId: chen, email: "chen@acme.test", name: null, imageUrl: null },
					]),
				),
			),
		),
	)

// Weekly handoff, Monday 09:00 Europe/Berlin; Ana holds the week of Monday 2026-11-09.
const weekly = new OnCallScheduleCreateRequest({
	name: "Checkout primary",
	timeZone: "Europe/Berlin",
	layers: [
		{
			name: "Primary",
			participants: [ana, ben, chen],
			rotation: { kind: "weekly", handoffWeekday: "mon", handoffTime: "09:00" },
			startsAt: at("2026-11-09T08:00:00Z"),
		},
	],
})

// Thursday 2026-11-12 18:00 to Friday 09:00, Berlin time.
const benCoversAna = new OnCallOverrideCreateRequest({
	userId: ben,
	startsAt: at("2026-11-12T17:00:00Z"),
	endsAt: at("2026-11-13T08:00:00Z"),
})

const errorTag = <A, E>(exit: Exit.Exit<A, E>) => {
	const error = getError(exit)
	return typeof error === "object" && error !== null && "_tag" in error ? error._tag : undefined
}

describe("OnCallSchedulesService", () => {
	it.effect("an override takes the shift it covers, and deleting it hands the shift back", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			yield* TestClock.setTime(at("2026-11-10T00:00:00Z"))
			const schedules = yield* OnCallSchedulesService
			const schedule = yield* schedules.create(ORG, ana, ADMIN, weekly)
			assert.strictEqual(schedule.onCallNow?.userId, ana)

			const override = yield* schedules.createOverride(ORG, ana, ADMIN, schedule.id, benCoversAna)
			const thursdayEvening = at("2026-11-12T19:00:00Z")
			const covered = yield* schedules.onCallAt(ORG, schedule.id, thursdayEvening)
			assert.strictEqual(covered.shift?.userId, ben)
			assert.deepStrictEqual(covered.shift?.source, { kind: "override", overrideId: override.id })
			assert.strictEqual(covered.shift?.endsAt, "2026-11-13T08:00:00.000Z")

			const listed = yield* schedules.listOverrides(ORG, schedule.id)
			assert.deepStrictEqual(
				Arr.map(listed.overrides, (o) => o.id),
				[override.id],
			)

			yield* schedules.deleteOverride(ORG, ADMIN, schedule.id, override.id)
			const back = yield* schedules.onCallAt(ORG, schedule.id, thursdayEvening)
			assert.strictEqual(back.shift?.userId, ana)
			assert.deepStrictEqual(back.shift?.source, { kind: "layer", layerIndex: 0 })
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("finds the override in force behind a thousand expired ones", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			yield* TestClock.setTime(at("2026-11-10T00:00:00Z"))
			const schedules = yield* OnCallSchedulesService
			const schedule = yield* schedules.create(ORG, ana, ADMIN, weekly)
			yield* schedules.createOverride(
				ORG,
				ana,
				ADMIN,
				schedule.id,
				new OnCallOverrideCreateRequest({
					userId: ben,
					startsAt: at("2026-11-11T00:00:00Z"),
					endsAt: at("2026-12-21T00:00:00Z"),
				}),
			)
			yield* TestClock.adjust("1 second")
			yield* schedules.createOverride(
				ORG,
				ana,
				ADMIN,
				schedule.id,
				new OnCallOverrideCreateRequest({
					userId: chen,
					startsAt: at("2026-12-05T00:00:00Z"),
					endsAt: at("2026-12-07T00:00:00Z"),
				}),
			)
			// Short covers that ended before Ben's began, enough to fill any capped read sorted by start.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO oncall_overrides (id, org_id, schedule_id, user_id, starts_at, ends_at, created_by, created_at)
					 SELECT gen_random_uuid()::text, $1, $2, 'user_chen',
					        '2026-11-01T00:00:00Z'::timestamptz + n * interval '10 minutes',
					        '2026-11-01T00:05:00Z'::timestamptz + n * interval '10 minutes', 'seed', now()
					 FROM generate_series(1, 1200) AS n`,
					[ORG, schedule.id],
				),
			)
			const held = yield* schedules.onCallAt(ORG, schedule.id, at("2026-11-15T12:00:00Z"))
			assert.strictEqual(held.shift?.userId, ben)
			assert.strictEqual(held.shift?.endsAt, "2026-12-05T00:00:00.000Z")
			yield* TestClock.setTime(at("2026-11-15T12:00:00Z"))
			const read = yield* schedules.get(ORG, schedule.id)
			assert.strictEqual(read.onCallNow?.userId, ben)
			assert.strictEqual(read.onCallNow?.endsAt, "2026-12-05T00:00:00.000Z")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("finds the newer override that cuts a short one behind a thousand expired ones", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			yield* TestClock.setTime(at("2026-11-10T00:00:00Z"))
			const schedules = yield* OnCallSchedulesService
			const schedule = yield* schedules.create(ORG, ana, ADMIN, weekly)
			const cover = (userId: typeof ben, startsAt: string, endsAt: string) =>
				schedules.createOverride(
					ORG,
					ana,
					ADMIN,
					schedule.id,
					new OnCallOverrideCreateRequest({ userId, startsAt: at(startsAt), endsAt: at(endsAt) }),
				)
			yield* cover(ben, "2026-11-11T00:00:00Z", "2026-11-21T00:00:00Z")
			yield* TestClock.adjust("1 second")
			yield* cover(chen, "2026-11-18T00:00:00Z", "2026-11-19T00:00:00Z")
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO oncall_overrides (id, org_id, schedule_id, user_id, starts_at, ends_at, created_by, created_at)
					 SELECT gen_random_uuid()::text, $1, $2, 'user_ana',
					        '2026-11-01T00:00:00Z'::timestamptz + n * interval '10 minutes',
					        '2026-11-01T00:05:00Z'::timestamptz + n * interval '10 minutes', 'seed', now()
					 FROM generate_series(1, 1200) AS n`,
					[ORG, schedule.id],
				),
			)
			const held = yield* schedules.onCallAt(ORG, schedule.id, at("2026-11-15T12:00:00Z"))
			assert.strictEqual(held.shift?.userId, ben)
			assert.strictEqual(held.shift?.endsAt, "2026-11-18T00:00:00.000Z")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("names participants who left the org and passes their shift on", () => {
		const testDb = freshDb()
		const directory = [
			{ userId: ana, email: "ana@acme.test", name: "Ana Alves", imageUrl: null },
			{ userId: ben, email: "ben@acme.test", name: "Ben Brook", imageUrl: null },
			{ userId: chen, email: "chen@acme.test", name: null, imageUrl: null },
		]
		return Effect.gen(function* () {
			// Ben's week: Monday 2026-11-16 09:00 Berlin onwards.
			yield* TestClock.setTime(at("2026-11-17T00:00:00Z"))
			const schedules = yield* OnCallSchedulesService
			const schedule = yield* schedules.create(ORG, ana, ADMIN, weekly)
			assert.deepStrictEqual(schedule.departedUserIds, [])
			directory.splice(1, 1)
			const read = yield* schedules.get(ORG, schedule.id)
			assert.deepStrictEqual(read.departedUserIds, [ben])
			assert.strictEqual(read.onCallNow?.userId, chen)
			assert.deepStrictEqual(read.coverageGaps, [])
		}).pipe(
			Effect.provide(
				Layer.effect(OnCallSchedulesService, OnCallSchedulesService.make).pipe(
					Layer.provide(
						Layer.merge(
							testDb.layer,
							Layer.succeed(OrgMembersService, stubOrgMembersService(directory)),
						),
					),
				),
			),
		)
	})

	it.effect("caps schedules per org and upcoming overrides per schedule", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			yield* TestClock.setTime(at("2026-11-10T00:00:00Z"))
			const schedules = yield* OnCallSchedulesService
			const schedule = yield* schedules.create(ORG, ana, ADMIN, weekly)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO oncall_schedules
					   (id, org_id, name, time_zone, layers_json, created_at, updated_at, created_by, updated_by)
					 SELECT gen_random_uuid()::text, $1, 'Filler ' || n, 'UTC', layers_json, now(), now(), 'seed', 'seed'
					 FROM generate_series(1, 49) AS n, oncall_schedules WHERE id = $2`,
					[ORG, schedule.id],
				),
			)
			const fiftyFirst = yield* Effect.exit(schedules.create(ORG, ana, ADMIN, weekly))
			assert.strictEqual(errorTag(fiftyFirst), "@maple/http/errors/AlertValidationError")
			// The cap is per org.
			yield* schedules.create(OTHER_ORG, ana, ADMIN, weekly)

			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO oncall_overrides (id, org_id, schedule_id, user_id, starts_at, ends_at, created_by, created_at)
					 SELECT gen_random_uuid()::text, $1, $2, 'user_ben',
					        '2026-12-01T00:00:00Z'::timestamptz + n * interval '1 hour',
					        '2026-12-01T00:30:00Z'::timestamptz + n * interval '1 hour', 'seed', now()
					 FROM generate_series(1, 500) AS n`,
					[ORG, schedule.id],
				),
			)
			const overCap = yield* Effect.exit(
				schedules.createOverride(ORG, ana, ADMIN, schedule.id, benCoversAna),
			)
			assert.strictEqual(errorTag(overCap), "@maple/http/errors/AlertValidationError")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("deleting a schedule deletes its overrides, and other orgs cannot see it", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			yield* TestClock.setTime(at("2026-11-10T00:00:00Z"))
			const schedules = yield* OnCallSchedulesService
			const schedule = yield* schedules.create(ORG, ana, ADMIN, weekly)
			yield* schedules.createOverride(ORG, ana, ADMIN, schedule.id, benCoversAna)

			const foreign = yield* Effect.exit(schedules.get(OTHER_ORG, schedule.id))
			assert.strictEqual(errorTag(foreign), "@maple/http/errors/OnCallScheduleNotFoundError")
			const denied = yield* Effect.exit(schedules.delete(ORG, MEMBER, schedule.id))
			assert.strictEqual(errorTag(denied), "@maple/http/errors/AlertForbiddenError")

			yield* schedules.delete(ORG, ADMIN, schedule.id)
			const left = yield* Effect.promise(() =>
				testDb.pglite.query<{ n: number }>(
					`SELECT count(*)::int AS n FROM oncall_overrides WHERE schedule_id = $1`,
					[schedule.id],
				),
			)
			assert.deepStrictEqual(left.rows, [{ n: 0 }])
			const gone = yield* Effect.exit(schedules.get(ORG, schedule.id))
			assert.strictEqual(errorTag(gone), "@maple/http/errors/OnCallScheduleNotFoundError")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("lists who is on call now even past a thousand older overrides in the org", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			yield* TestClock.setTime(at("2026-11-12T19:00:00Z"))
			const schedules = yield* OnCallSchedulesService
			const busy = yield* schedules.create(
				ORG,
				ana,
				ADMIN,
				new OnCallScheduleCreateRequest({ ...weekly, name: "Busy" }),
			)
			const covered = yield* schedules.create(ORG, ana, ADMIN, weekly)
			// Past overrides on another schedule, all starting before the active one.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO oncall_overrides (id, org_id, schedule_id, user_id, starts_at, ends_at, created_by, created_at)
					 SELECT gen_random_uuid()::text, $1, $2, 'user_chen',
					        '2026-11-01T00:00:00Z'::timestamptz + n * interval '1 minute',
					        '2026-11-01T00:00:30Z'::timestamptz + n * interval '1 minute', 'seed', now()
					 FROM generate_series(1, 1200) AS n`,
					[ORG, busy.id],
				),
			)
			yield* schedules.createOverride(ORG, ana, ADMIN, covered.id, benCoversAna)
			const listed = yield* schedules.list(ORG)
			const row = Option.getOrUndefined(Arr.findFirst(listed.schedules, (s) => s.id === covered.id))
			assert.strictEqual(row?.onCallNow?.userId, ben)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("names members by their name only, never their email", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const names = yield* (yield* OnCallSchedulesService).memberNames(ORG)
			assert.deepStrictEqual([names.get(ana), names.get(chen)], ["Ana Alves", undefined])
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
})
describe("OnCallSchedulesService calendar feed", () => {
	const summaries = (calendar: string) =>
		Arr.filter(Str.split("\r\n")(calendar), (line) => Str.startsWith("SUMMARY:")(line))

	it.effect("serves the schedule's shifts to whoever holds the link, and to nobody else", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			yield* TestClock.setTime(at("2026-11-10T00:00:00Z"))
			const schedules = yield* OnCallSchedulesService
			const schedule = yield* schedules.create(ORG, ana, ADMIN, weekly)
			assert.isNull(schedule.calendarFeedCreatedAt)

			const feed = yield* schedules.createCalendarFeed(ORG, ADMIN, schedule.id, { replace: false })
			assert.strictEqual((yield* schedules.get(ORG, schedule.id)).calendarFeedCreatedAt, feed.createdAt)

			const calendar = Option.getOrThrow(yield* schedules.calendarFeed(feed.token))
			// A week back to 60 days on: Ana's week, then Ben's, then Chen, who has no display name.
			assert.deepStrictEqual(Arr.take(summaries(calendar), 3), [
				"SUMMARY:On call: Ana Alves (Checkout primary)",
				"SUMMARY:On call: Ben Brook (Checkout primary)",
				"SUMMARY:On call (Checkout primary)",
			])

			// A guess, a truncated link and a link of the wrong shape open nothing.
			assert.isTrue(Option.isNone(yield* schedules.calendarFeed(`${feed.token}x`)))
			assert.isTrue(Option.isNone(yield* schedules.calendarFeed(Str.slice(0, -1)(feed.token))))
			assert.isTrue(Option.isNone(yield* schedules.calendarFeed("")))
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("stores only a hash of the link", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			yield* TestClock.setTime(at("2026-11-10T00:00:00Z"))
			const schedules = yield* OnCallSchedulesService
			const schedule = yield* schedules.create(ORG, ana, ADMIN, weekly)
			const feed = yield* schedules.createCalendarFeed(ORG, ADMIN, schedule.id, { replace: false })
			const stored = yield* Effect.promise(() =>
				testDb.pglite.query<{ row: string }>(
					"select row_to_json(s)::text as row from oncall_schedules s where id = $1",
					[schedule.id],
				),
			)
			const row = stored.rows[0]?.row ?? ""
			assert.isAbove(row.length, 0)
			assert.notInclude(row, feed.token)
			assert.notInclude(row, Str.replace("mcal_", "")(feed.token))
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("a new link replaces the old one, and turning the feed off ends both", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			yield* TestClock.setTime(at("2026-11-10T00:00:00Z"))
			const schedules = yield* OnCallSchedulesService
			const schedule = yield* schedules.create(ORG, ana, ADMIN, weekly)
			const first = yield* schedules.createCalendarFeed(ORG, ADMIN, schedule.id, { replace: false })
			// Without asking to replace, a link in use is left alone.
			assert.strictEqual(
				errorTag(
					yield* Effect.exit(
						schedules.createCalendarFeed(ORG, ADMIN, schedule.id, { replace: false }),
					),
				),
				"@maple/http/errors/OnCallCalendarFeedExistsError",
			)
			assert.isTrue(Option.isSome(yield* schedules.calendarFeed(first.token)))
			const second = yield* schedules.createCalendarFeed(ORG, ADMIN, schedule.id, { replace: true })
			assert.notStrictEqual(first.token, second.token)
			assert.isTrue(Option.isNone(yield* schedules.calendarFeed(first.token)))
			assert.isTrue(Option.isSome(yield* schedules.calendarFeed(second.token)))

			yield* schedules.deleteCalendarFeed(ORG, ADMIN, schedule.id)
			assert.isTrue(Option.isNone(yield* schedules.calendarFeed(second.token)))
			assert.isNull((yield* schedules.get(ORG, schedule.id)).calendarFeedCreatedAt)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("only someone who manages alerts in the schedule's own org can make or end a link", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			yield* TestClock.setTime(at("2026-11-10T00:00:00Z"))
			const schedules = yield* OnCallSchedulesService
			const schedule = yield* schedules.create(ORG, ana, ADMIN, weekly)
			assert.strictEqual(
				errorTag(
					yield* Effect.exit(
						schedules.createCalendarFeed(ORG, MEMBER, schedule.id, { replace: false }),
					),
				),
				"@maple/http/errors/AlertForbiddenError",
			)
			assert.strictEqual(
				errorTag(
					yield* Effect.exit(
						schedules.createCalendarFeed(OTHER_ORG, ADMIN, schedule.id, { replace: false }),
					),
				),
				"@maple/http/errors/OnCallScheduleNotFoundError",
			)
			const feed = yield* schedules.createCalendarFeed(ORG, ADMIN, schedule.id, { replace: false })
			assert.strictEqual(
				errorTag(yield* Effect.exit(schedules.deleteCalendarFeed(OTHER_ORG, ADMIN, schedule.id))),
				"@maple/http/errors/OnCallScheduleNotFoundError",
			)
			assert.isTrue(Option.isSome(yield* schedules.calendarFeed(feed.token)))
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("a deleted schedule's link opens nothing", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			yield* TestClock.setTime(at("2026-11-10T00:00:00Z"))
			const schedules = yield* OnCallSchedulesService
			const schedule = yield* schedules.create(ORG, ana, ADMIN, weekly)
			const feed = yield* schedules.createCalendarFeed(ORG, ADMIN, schedule.id, { replace: false })
			yield* schedules.delete(ORG, ADMIN, schedule.id)
			assert.isTrue(Option.isNone(yield* schedules.calendarFeed(feed.token)))
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
})
