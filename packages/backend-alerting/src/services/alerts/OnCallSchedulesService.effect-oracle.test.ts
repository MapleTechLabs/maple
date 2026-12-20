/**
 * A law over `OnCallSchedulesService` itself, on a real (PGlite) database: what `onCallAt` and the
 * schedule page's `onCallNow` answer equals the on-call model, whatever override rows sit around
 * the instant. The pure oracle in `@maple/alerting-core` holds `onCallAt(config, overrides, at)` to
 * the model for overrides it is handed; this one holds the service's read of those overrides too,
 * where the second half of the long-override bug lived (a capped ±15-day read that dropped the
 * override in force behind expired rows, or the newer one that cuts it).
 *
 * Each history creates a schedule and its overrides through the service (one second apart, so the
 * newest is the last made), optionally inserts 1,200 expired five-minute overrides ahead of them, and
 * asks at a few instants. Every evaluation gets its own database and `TestClock`.
 *
 * Limits: one Berlin layer of three members, nobody gone; instants from the moment the overrides are
 * made to 60 days after; generated overrides start up to 15 days before it and end after it (the
 * service refuses one that has already ended).
 */
import {
	Number as Num,
	DateTime,
	Arbitrary,
	Array as Arr,
	Context,
	Effect,
	Layer,
	Option,
	Schema,
	String as Str,
} from "effect"
import { TestClock } from "effect/testing"
import { Gen, Oracle } from "@maple/oracle"
import {
	expectedOnCallAt,
	type ModelSchedule,
	type ModelShift,
} from "@maple/alerting-core/oncall-oracle-model"
import * as Policy from "@maple/domain/policy"
import {
	OnCallOverrideCreateRequest,
	OnCallScheduleCreateRequest,
	OrgId,
	RoleName,
	UserId,
	type OnCallShiftDocument,
} from "@maple/domain/http"
import { createTestDb, executeSql, type TestDb } from "@maple/backend-testing/test-pglite"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import { stubOrgMembersService } from "./alerts-service-test-support"
import { OnCallSchedulesService } from "./OnCallSchedulesService"

const HOUR_MS = 3_600_000
const ORG = Schema.decodeSync(OrgId)("org_oncall_oracle")
const ADMIN = Policy.grantsOf([Schema.decodeSync(RoleName)("org:admin")])
const asUserId = Schema.decodeUnknownSync(UserId)
const USERS = ["user_ana", "user_ben", "user_chen"] as const
/** When the schedule and its overrides are made. */
const T0 = Date.parse("2026-11-10T00:00:00Z")
/** Expired five-minute covers ahead of everything: 1,200 from 2026-11-01, made the day before T0. */
const FILLER_FROM = Date.parse("2026-11-01T00:00:00Z")
const FILLER_CREATED = Date.parse("2026-11-09T00:00:00Z")
const FILLER_COUNT = 1_200

// ---- histories ----

interface History {
	readonly kind: "daily" | "weekly"
	readonly handoffHour: number
	readonly startHours: number
	readonly overrides: ReadonlyArray<{
		readonly user: (typeof USERS)[number]
		readonly startHalfHours: number
		readonly lengthHours: number
	}>
	readonly filler: boolean
	readonly atHours: ReadonlyArray<number>
}

const anyHistory: Arbitrary.Arbitrary<History> = Arbitrary.all({
	kind: Gen.pick(["daily", "weekly"]),
	handoffHour: Gen.int(0, 23),
	startHours: Gen.int(-336, 0),
	overrides: Arbitrary.array(
		Arbitrary.all({
			user: Gen.pick(USERS),
			startHalfHours: Gen.int(-720, 2880),
			lengthHours: Gen.oneOf(Gen.int(1, 72), Gen.int(72, 2160)),
		}),
		{ maxLength: 4 },
	),
	filler: Gen.pick([false, true]),
	atHours: Arbitrary.array(Gen.int(0, 1440), { minLength: 1, maxLength: 3 }),
})

/** A plan for one targeted zone: offsets in hours from the first instant. */
interface Zone {
	readonly kind: "cut" | "bound" | "none"
	readonly before: number
	readonly length: number
	readonly after: number
	readonly lead: number
}

// Two of five histories plant an edge the runs (12, each on a fresh database) would rarely hit:
// a long override cut more than 15 days past the instant, or one starting just after it.
const zoneArbitrary: Arbitrary.Arbitrary<Zone> = Arbitrary.all({
	kind: Gen.pick(["cut", "cut", "bound", "bound", "none"] as const),
	before: Gen.int(0, 300),
	length: Gen.int(1000, 1400),
	after: Gen.int(370, 560),
	lead: Gen.int(1, 3),
})

const planted = (h: History, zone: Zone): History => {
	const at = h.atHours[0] ?? 0
	if (zone.kind === "cut")
		return {
			...h,
			overrides: [
				...Arr.take(h.overrides, 2),
				{ user: "user_ben", startHalfHours: 2 * (at - zone.before), lengthHours: zone.length },
				{ user: "user_chen", startHalfHours: 2 * (at + zone.after), lengthHours: 48 },
			],
		}
	if (zone.kind === "bound")
		return {
			...h,
			overrides: [{ user: "user_ana", startHalfHours: 2 * (at + zone.lead), lengthHours: 6 }],
		}
	return h
}

const arbitrary: Arbitrary.Arbitrary<History> = Arbitrary.map(
	Arbitrary.all({ history: anyHistory, zone: zoneArbitrary }),
	({ history, zone }) => planted(history, zone),
)

// ---- plan ----

interface Plan {
	readonly request: OnCallScheduleCreateRequest
	readonly overrides: ReadonlyArray<OnCallOverrideCreateRequest>
	readonly filler: boolean
	readonly instants: ReadonlyArray<number>
	readonly schedule: ModelSchedule
}

const resolve = (h: History): Plan => {
	const handoffTime = `${Str.padStart(String(h.handoffHour), 2, "0")}:00`
	const rotation =
		h.kind === "daily"
			? { kind: "daily" as const, handoffTime }
			: { kind: "weekly" as const, handoffWeekday: "mon" as const, handoffTime }
	const startsAt = T0 + h.startHours * HOUR_MS
	// The service refuses an override that has already ended: start it late enough to end after T0.
	const overrides = Arr.map(h.overrides, (o) => {
		const length = o.lengthHours * HOUR_MS
		const start = Num.ReducerMax.combine(T0 + o.startHalfHours * (HOUR_MS / 2), T0 + HOUR_MS - length)
		return { userId: o.user, startsAt: start, endsAt: start + length }
	})
	const filler = h.filler
		? Arr.map(Arr.range(1, FILLER_COUNT), (n) => ({
				id: "filler",
				userId: "user_chen",
				startsAt: FILLER_FROM + n * 10 * 60_000,
				endsAt: FILLER_FROM + n * 10 * 60_000 + 5 * 60_000,
				createdAt: FILLER_CREATED,
			}))
		: []
	return {
		request: new OnCallScheduleCreateRequest({
			name: "Oracle",
			timeZone: "Europe/Berlin",
			layers: [
				{ name: "Primary", participants: Arr.map(USERS, (id) => asUserId(id)), rotation, startsAt },
			],
		}),
		overrides: Arr.map(
			overrides,
			(o) =>
				new OnCallOverrideCreateRequest({
					userId: asUserId(o.userId),
					startsAt: o.startsAt,
					endsAt: o.endsAt,
				}),
		),
		filler: h.filler,
		instants: Arr.map(h.atHours, (hours) => T0 + hours * HOUR_MS),
		schedule: {
			timeZone: "Europe/Berlin",
			layers: [{ participants: USERS, rotation, startsAt, restrictions: [] }],
			overrides: [
				...filler,
				// Made one second apart from T0, so later ones are newer.
				...Arr.map(overrides, (o, i) => ({ ...o, id: `o${i}`, createdAt: T0 + i * 1_000 })),
			],
			absent: [],
		},
	}
}

// ---- the service ----

/** The evaluation's own database, for the raw filler insert. */
class OracleDb extends Context.Service<OracleDb, TestDb>()("OnCallOracleDb") {}

/** A fresh database and service per evaluation (`Oracle.testLayer` gives each its own `TestClock`). */
const evaluationLayer = Layer.unwrap(
	Effect.map(
		Effect.acquireRelease(
			Effect.sync(() => createTestDb()),
			(db) => Effect.promise(() => db.close()),
		),
		(db) =>
			Layer.mergeAll(
				Layer.effect(OnCallSchedulesService, OnCallSchedulesService.make).pipe(
					Layer.provide(
						Layer.merge(
							db.layer,
							Layer.succeed(
								OrgMembersService,
								stubOrgMembersService(
									Arr.map(USERS, (id) => ({
										userId: asUserId(id),
										email: `${id}@acme.test`,
										name: null,
										imageUrl: null,
									})),
								),
							),
						),
					),
				),
				Layer.succeed(OracleDb, db),
			),
	),
)

/** The schedule page's "on call now" carries no source. */
type Now = Omit<ModelShift, "source">

interface Answer {
	readonly atMs: number
	readonly onCallAt: ModelShift | null
	readonly onCallNow: Now | null
}

const nowOf = (
	shift: { readonly userId: string; readonly startsAt: string; readonly endsAt: string } | null,
): Now | null =>
	shift === null
		? null
		: { userId: shift.userId, startMs: Date.parse(shift.startsAt), endMs: Date.parse(shift.endsAt) }

const run = (plan: Plan) =>
	Effect.gen(function* () {
		const schedules = yield* OnCallSchedulesService
		const db = yield* OracleDb
		yield* TestClock.setTime(T0)
		const schedule = yield* schedules.create(ORG, asUserId("user_ana"), ADMIN, plan.request)
		const made = yield* Effect.forEach(plan.overrides, (request) =>
			Effect.tap(schedules.createOverride(ORG, asUserId("user_ana"), ADMIN, schedule.id, request), () =>
				TestClock.adjust("1 second"),
			),
		)
		if (plan.filler) {
			yield* Effect.promise(() =>
				executeSql(
					db,
					`INSERT INTO oncall_overrides (id, org_id, schedule_id, user_id, starts_at, ends_at, created_by, created_at)
					 SELECT gen_random_uuid()::text, $1, $2, 'user_chen',
					        $3::timestamptz + n * interval '10 minutes',
					        $3::timestamptz + n * interval '10 minutes' + interval '5 minutes', 'seed', $4::timestamptz
					 FROM generate_series(1, ${FILLER_COUNT}) AS n`,
					[
						ORG,
						schedule.id,
						DateTime.formatIso(DateTime.makeUnsafe(FILLER_FROM)),
						DateTime.formatIso(DateTime.makeUnsafe(FILLER_CREATED)),
					],
				),
			)
		}
		const ids = Arr.map(made, (o, i) => [String(o.id), `o${i}`] as const)
		const shiftOf = (shift: OnCallShiftDocument | null): ModelShift | null => {
			if (shift === null) return null
			const { source } = shift
			return {
				userId: shift.userId,
				startMs: Date.parse(shift.startsAt),
				endMs: Date.parse(shift.endsAt),
				source:
					source.kind === "layer"
						? source
						: {
								kind: "override",
								// Ours by creation order; the raw-inserted expired rows are all "filler".
								overrideId: Option.match(
									Arr.findFirst(ids, ([id]) => id === source.overrideId),
									{ onNone: () => "filler", onSome: ([, name]) => name },
								),
							},
			}
		}
		return yield* Effect.forEach(plan.instants, (atMs) =>
			Effect.gen(function* () {
				const at = yield* schedules.onCallAt(ORG, schedule.id, atMs)
				yield* TestClock.setTime(atMs)
				const page = yield* schedules.get(ORG, schedule.id)
				const answer: Answer = { atMs, onCallAt: shiftOf(at.shift), onCallNow: nowOf(page.onCallNow) }
				return answer
			}),
		)
	})

const model = (plan: Plan): ReadonlyArray<Answer> =>
	Arr.map(plan.instants, (atMs) => {
		const shift = expectedOnCallAt(plan.schedule, atMs)
		return {
			atMs,
			onCallAt: shift,
			onCallNow:
				shift === null ? null : { userId: shift.userId, startMs: shift.startMs, endMs: shift.endMs },
		}
	})

// ---- constructed histories ----

const base: History = {
	kind: "weekly",
	handoffHour: 9,
	startHours: 0,
	overrides: [],
	filler: false,
	atHours: [12],
}

Oracle.testLayer(
	Oracle.law({
		id: "oncall-service-at",
		statement:
			"For every schedule, set of overrides made through the service (with or without 1,200 expired ones ahead of them) and instant, OnCallSchedulesService.onCallAt and the schedule page's onCallNow name the shift the on-call model gives: who is on call, from the handoff that really starts it to the one that really ends it, or null in a gap.",
		authority:
			'oncall.ts onCallAt JSDoc ("the real handoffs around it"); OnCallAtResponse; OnCallSchedulesService decidingOverrides (every override holding the instant, and every newer one that cuts it, uncapped); who_is_on_call reads the next shift from endsAt.',
		limits: "One Berlin layer of three, nobody gone; instants from T0 to 60 days after; overrides end after T0.",
		owns: ["packages/backend-alerting/src/services/alerts/OnCallSchedulesService.ts#decidingOverrides"],
		histories: {
			arbitrary,
			runs: 12,
			states: [
				"filler",
				"long override cut weeks past the instant",
				"layer shift bounded by an override",
				"gap-free",
			],
			// Twelve generated histories miss these on most random seeds; the constructed edges reach them.
			constructedOnly: [
				"long override cut weeks past the instant",
				"layer shift bounded by an override",
			],
			constructed: [
				{
					// Ben covers 40 days; Chen, made later, takes two days 24 days in.
					name: "long override cut weeks past the instant",
					history: {
						...base,
						overrides: [
							{ user: "user_ben", startHalfHours: 48, lengthHours: 960 },
							{ user: "user_chen", startHalfHours: 1200, lengthHours: 48 },
						],
						atHours: [132],
					},
				},
				{
					name: "the override in force behind a thousand expired ones",
					history: {
						...base,
						overrides: [
							{ user: "user_ben", startHalfHours: 48, lengthHours: 960 },
							{ user: "user_chen", startHalfHours: 1200, lengthHours: 48 },
						],
						filler: true,
						atHours: [132],
					},
				},
				{
					// Found by the generated run (seed 399986296, shrunk): an override ends exactly at the
					// instant, so the layer shift starts there, but the capped ±15-day read, sorted from the
					// oldest, had kept 1,000 expired rows and dropped it.
					name: "an override ending at the instant behind a thousand expired ones",
					history: {
						...base,
						kind: "daily",
						handoffHour: 0,
						overrides: [{ user: "user_ana", startHalfHours: 0, lengthHours: 1 }],
						filler: true,
						atHours: [1],
					},
				},
				{
					// The other side: the next override, which ends the layer shift, behind the same rows.
					name: "the next override behind a thousand expired ones",
					history: {
						...base,
						overrides: [{ user: "user_ben", startHalfHours: 60, lengthHours: 4 }],
						filler: true,
						atHours: [12],
					},
				},
				{
					name: "a newer override cutting a short one behind a thousand expired ones",
					history: {
						...base,
						overrides: [
							{ user: "user_ben", startHalfHours: 48, lengthHours: 240 },
							{ user: "user_chen", startHalfHours: 384, lengthHours: 24 },
						],
						filler: true,
						atHours: [132],
					},
				},
			],
		},
		resolve,
		model,
		run,
		check: (_plan, observed, expected) => Oracle.differs("answers", observed, expected),
		reached: (plan, _observed, expected) => [
			...(plan.filler ? ["filler"] : []),
			...(Arr.some(
				expected,
				(a) =>
					a.onCallAt?.source.kind === "override" &&
					a.onCallAt.endMs - a.atMs > 15 * 24 * HOUR_MS &&
					Arr.some(
						plan.schedule.overrides,
						(o) => o.startsAt === a.onCallAt?.endMs && o.id !== "filler",
					),
			)
				? ["long override cut weeks past the instant"]
				: []),
			...(Arr.some(
				expected,
				(a) =>
					a.onCallAt?.source.kind === "layer" &&
					Arr.some(
						plan.schedule.overrides,
						(o) =>
							o.id !== "filler" &&
							(o.endsAt === a.onCallAt?.startMs || o.startsAt === a.onCallAt?.endMs),
					),
			)
				? ["layer shift bounded by an override"]
				: []),
			...(Arr.every(expected, (a) => a.onCallAt !== null) ? ["gap-free"] : []),
		],
		calibrations: [
			{
				name: "the long override's own end",
				history: "long override cut weeks past the instant",
				corrupt: (observed, plan) =>
					Arr.map(observed, (a) =>
						a.onCallAt === null
							? a
							: {
									...a,
									onCallAt: {
										...a.onCallAt,
										endMs: plan.overrides[0]?.endsAt ?? a.onCallAt.endMs,
									},
								},
					),
			},
		],
	}),
	evaluationLayer,
	{ timeout: 240_000 },
)
