/**
 * The on-call oracle, on `@maple/oracle`. It owns who an on-call schedule pages and when: the
 * effective schedule, its merged calendar row and each layer's own shifts from `renderOnCall`, the
 * shift `onCallAt` names at an instant, and the gaps `uncoveredIntervals` reports.
 *
 * ```ts
 * renderOnCall(schedule, overrides, from, to).effective // → the range cut at every handoff, each stretch naming who is paged
 * renderOnCall(schedule, overrides, from, to).final     // → effective, with back-to-back shifts of one person and source joined
 * renderOnCall(schedule, overrides, from, to).layers[i] // → layer i on its own, after its windows
 * onCallAt(schedule, overrides, at)                     // → the effective shift containing `at`, with its real handoffs
 * uncoveredIntervals(shifts, from, to)                  // → the stretches of [from, to) no shift covers
 * ```
 *
 * Ben covers a 40-day override; a later override puts Cara on two days inside it. Asked on day 5,
 * who is on call until when? Ben, until Cara takes over on day 24. `onCallAt` resolves within 15
 * days of the instant, so Cara's override sits outside what it renders, and the answer must not
 * fall back to the end of Ben's override.
 *
 * Three parts decide every answer. The wall clock: handoffs and windows are local times in the
 * schedule's zone, where a time skipped by a spring-forward moves forward by the gap and a repeated
 * time resolves to its first occurrence (the header of `oncall.ts`). The stack: an override "puts
 * one person on call for a time range, over every layer", the one made last wins, and "later
 * layers sit on top of earlier ones wherever they have someone on call" (docs, On-call schedules).
 * The rotation: participant 0 holds the shift containing the layer's `startsAt`, each handoff moves
 * to the next, and a shift whose person left "passes to the next person in the rotation order who
 * is still in the organization"; their overrides are ignored. A layer whose people have all left
 * has nobody on call, so the layer below covers its hours. A caller that passes no `isPresent`
 * counts everyone as present, and a zone name the runtime cannot resolve (only undecoded input
 * carries one) reads as UTC (`resolveZone`).
 *
 * The laws. For every schedule, override set, set of people who left and range, `effective` is
 * the range (clamped to 90 days, and to 5,000 rotation shifts per layer) cut wherever the stack's
 * winner or its underlying shift changes, so every handoff is a bound even between two shifts of
 * one person, and a stretch nobody covers is absent. `final` is `effective` with adjacent shifts of
 * one person and one source joined. `layers[i]` is layer i's own shifts after its windows. For
 * every instant, `onCallAt` names the effective shift containing it, with the handoffs that really
 * start and end it, or null in a gap. For every set of intervals and range, `uncoveredIntervals`
 * returns the uncovered stretches, joined and in order; an empty interval covers nothing. Edges:
 * handoffs in DST gaps and overlaps, windows that cross midnight or last a whole day and touch the
 * next, two overrides made at the same time, a layer whose people all left, a range past the clamp
 * or empty, and windows, layers and overrides that start or end exactly at the range's edges. A caller sees a wrong page target, a calendar event that splits or joins
 * at the wrong time, or a `who_is_on_call` answer that skips a shift.
 *
 * The model (`oncall.oracle-model.ts`) reads only the plan. It resolves wall times with `Intl`,
 * never Effect's `DateTime`, finds the winner at an instant by the three parts above, and cuts the
 * range at every instant where a winner can change. Generated schedules span seven zones, including
 * Santiago (changes at midnight), Lord Howe (30-minute DST) and Apia (skipped a day in 2011), around
 * DST weeks, plus one unknown name; each constructed edge is also planted into sampled schedules.
 * Each law observes typed values (an answer, or the error a call threw) and compares them whole.
 * `renderOnCall` and `uncoveredIntervals` skip work that changes no answer, so their laws carry a work
 * bound (`Work`), judged under a mutation run.
 *
 * Limits: the zones are the seven listed and one unknown name; `onCallAt` is checked without
 * `rangeLimitMs`, which no caller passes it; the 5,000-shift cap is reached only by a one-hour
 * rotation over 220 days. `absentParticipants` is not owned here.
 */
import { Arbitrary, Array as Arr, Effect, Number as Num, Option, Order, Schema, String as Str } from "effect"
import { Gen, Oracle } from "@maple/oracle"
import { OnCallOverride, OnCallScheduleConfig } from "@maple/domain/http/oncall-schedules"
import {
	ONCALL_LOOKAROUND_MS,
	onCallAt,
	renderOnCall,
	uncoveredIntervals,
	type Interval,
	type OnCallOptions,
	type OnCallShift,
} from "./oncall"
import {
	DAY_MS,
	expectedGaps,
	expectedOnCallAt,
	expectedRender,
	isKnownZone,
	isRepeatedWallTime,
	isSkippedWallTime,
	localDay,
	wallTime,
	type ExpectedRender,
	type ModelSchedule,
	type ModelShift,
} from "./oncall.oracle-model"

const HOUR_MS = 3_600_000
const LOOKAROUND_MS = 15 * DAY_MS
// Undecoded input with a zone the runtime cannot resolve.
const UNKNOWN_ZONE = "Mars/Olympus_Mons"
const ZONES = [
	"Europe/Berlin",
	"America/New_York",
	"America/Santiago",
	"Australia/Lord_Howe",
	"Pacific/Apia",
	"UTC",
	"Asia/Kolkata",
	UNKNOWN_ZONE,
] as const
const USERS = ["ana", "ben", "cara", "dev", "eli"] as const
const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const
// Weeks around DST changes: Europe spring and autumn 2026, Apia's skipped day, southern spring.
const SPRING_2026 = Date.UTC(2026, 2, 26)
const AUTUMN_2026 = Date.UTC(2026, 9, 22)
const APIA_SKIP_WEEK = Date.UTC(2011, 11, 26)
const BASES = [SPRING_2026, AUTUMN_2026, APIA_SKIP_WEEK, Date.UTC(2026, 3, 2)] as const

// ---- histories ----

type Time = readonly [number, number]
interface LayerHistory {
	readonly participants: ReadonlyArray<string>
	readonly kind: "daily" | "weekly" | "custom"
	readonly weekday: string
	readonly handoff: Time
	readonly lengthHours: number
	readonly startHours: number
	readonly restrictions: ReadonlyArray<{
		readonly weekdays: ReadonlyArray<string>
		readonly start: Time
		readonly end: Time
	}>
}
interface OverrideHistory {
	readonly userId: string
	readonly startHalfHours: number
	readonly lengthHours: number
	readonly createdAt: number
}
interface History {
	readonly zone: string
	readonly base: number
	readonly layers: ReadonlyArray<LayerHistory>
	readonly overrides: ReadonlyArray<OverrideHistory>
	readonly absent: ReadonlyArray<string>
	readonly fromHours: number
	readonly spanHours: number
	readonly rangeLimitHours: number | null
	readonly atHours: ReadonlyArray<number>
}

const time: Arbitrary.Arbitrary<Time> = Arbitrary.all([Gen.int(0, 23), Gen.pick([0, 15, 30, 59])])
const user = Gen.pick(USERS)
const layerArbitrary: Arbitrary.Arbitrary<LayerHistory> = Arbitrary.all({
	participants: Arbitrary.array(user, { minLength: 1, maxLength: 3 }),
	kind: Gen.pick(["daily", "weekly", "custom"]),
	weekday: Gen.pick(WEEKDAYS),
	// Hours where DST changes happen (Santiago's at midnight, so 23 too).
	handoff: Gen.oneOf(time, Arbitrary.all([Gen.pick([0, 1, 2, 3, 23]), Gen.pick([0, 30])])),
	lengthHours: Gen.oneOf(Gen.pick([1, 5, 24, 25, 168, 336]), Gen.int(1, 336)),
	startHours: Gen.int(-240, 240),
	restrictions: Arbitrary.array(
		// One window in six lasts a whole day (start = end).
		Arbitrary.map(
			Arbitrary.all({
				weekdays: Gen.uniqueArray(Gen.pick(WEEKDAYS), { minLength: 1, maxLength: 7 }),
				start: time,
				end: time,
				allDay: Gen.int(0, 5),
			}),
			(r) => ({ weekdays: r.weekdays, start: r.start, end: r.allDay === 0 ? r.start : r.end }),
		),
		{ maxLength: 2 },
	),
})
// Overrides last up to 90 days (`MAX_ONCALL_OVERRIDE_MS`); most are short.
const overrideArbitrary: Arbitrary.Arbitrary<OverrideHistory> = Arbitrary.all({
	userId: user,
	startHalfHours: Gen.int(-2400, 2400),
	lengthHours: Gen.oneOf(Gen.int(1, 72), Gen.int(72, 2160)),
	createdAt: Gen.int(0, 3),
})
const anyHistory: Arbitrary.Arbitrary<History> = Arbitrary.all({
	zone: Gen.pick(ZONES),
	base: Gen.pick(BASES),
	layers: Arbitrary.array(layerArbitrary, { minLength: 1, maxLength: 3 }),
	overrides: Arbitrary.array(overrideArbitrary, { maxLength: 4 }),
	absent: Gen.uniqueArray(user, { maxLength: 2 }),
	fromHours: Gen.int(-240, 240),
	spanHours: Gen.oneOf(Gen.int(-24, 960), Gen.int(960, 5280)),
	rangeLimitHours: Gen.option(Gen.int(1, 5280)),
	atHours: Arbitrary.array(Gen.int(-480, 480), { minLength: 1, maxLength: 3 }),
})

// Each zone with a week holding its own DST change, and a wall time that change skips or repeats.
const DST_WEEKS: ReadonlyArray<readonly [string, number, Time]> = [
	["Europe/Berlin", SPRING_2026, [2, 30]],
	["Europe/Berlin", AUTUMN_2026, [2, 30]],
	["America/New_York", Date.UTC(2026, 2, 5), [2, 30]],
	["America/New_York", Date.UTC(2026, 9, 29), [1, 30]],
	["America/Santiago", Date.UTC(2026, 3, 2), [23, 30]],
	["America/Santiago", Date.UTC(2026, 8, 3), [0, 30]],
	["Australia/Lord_Howe", Date.UTC(2026, 3, 2), [1, 45]],
	["Australia/Lord_Howe", Date.UTC(2026, 9, 1), [2, 15]],
	["Pacific/Apia", Date.UTC(2011, 11, 26), [9, 0]],
]

/** A long override around the first instant, cut by a newer one more than the lookaround after it. */
interface Cut {
	readonly before: number
	readonly length: number
	readonly after: number
	readonly span: number
}
const cutArbitrary: Arbitrary.Arbitrary<Cut> = Arbitrary.all({
	before: Gen.int(0, 300),
	length: Gen.int(1000, 2100),
	after: Gen.int(370, 560),
	span: Gen.int(1, 72),
})

/**
 * Edges 0 to 2 put the first override's end on the range start, its start on the range end, or the
 * first layer's start there; edges 3 and 4 plant a cut past the lookaround; edge 5 takes the unknown
 * zone; edge 6 has everyone in the second layer leave; edge 7 empties the range. Other edges keep the history.
 */
const snapToEdge = (h: History, edge: number, cut: Cut): History => {
	const end = h.fromHours + h.spanHours
	const at = h.atHours[0] ?? 0
	const [first, ...rest] = h.overrides
	if (edge === 0 && first !== undefined)
		return {
			...h,
			overrides: [{ ...first, startHalfHours: 2 * (h.fromHours - first.lengthHours) }, ...rest],
		}
	if (edge === 1 && first !== undefined)
		return { ...h, overrides: [{ ...first, startHalfHours: 2 * end }, ...rest] }
	if (edge === 2)
		return { ...h, layers: Arr.map(h.layers, (l, i) => (i === 0 ? { ...l, startHours: end } : l)) }
	if (edge === 3 || edge === 4)
		return {
			...h,
			overrides: [
				{
					userId: "ben",
					startHalfHours: 2 * (at - cut.before),
					lengthHours: cut.length,
					createdAt: 0,
				},
				{ userId: "cara", startHalfHours: 2 * (at + cut.after), lengthHours: cut.span, createdAt: 1 },
				...Arr.take(h.overrides, 2),
			],
		}
	if (edge === 5) return { ...h, zone: UNKNOWN_ZONE }
	if (edge === 7) return { ...h, spanHours: Num.ReducerMin.combine(0, h.spanHours) }
	const second = h.layers[1]
	if (edge === 6 && second !== undefined) return { ...h, absent: Arr.dedupe(second.participants) }
	return h
}

const inDstWeek = (
	h: History,
	[zone, base, handoff]: (typeof DST_WEEKS)[number],
	onChange: boolean,
): History => ({
	...h,
	zone,
	base,
	layers: onChange
		? Arr.map(h.layers, (l, i) => (i === 0 ? { ...l, kind: "daily" as const, handoff } : l))
		: h.layers,
})

const arbitrary: Arbitrary.Arbitrary<History> = Arbitrary.map(
	Arbitrary.all({
		history: anyHistory,
		// Half the histories move to a DST week, so the other zones stay common.
		dstWeek: Gen.weighted(
			{ arbitrary: Arbitrary.Constant(null), weight: 1 },
			{ arbitrary: Gen.pick(DST_WEEKS), weight: 1 },
		),
		// Most DST-week histories hand the first layer off daily at the changing wall time.
		onChange: Gen.weighted(
			{ arbitrary: Arbitrary.Constant(true), weight: 3 },
			{ arbitrary: Arbitrary.Constant(false), weight: 1 },
		),
		edge: Gen.int(0, 11),
		cut: cutArbitrary,
	}),
	({ history, dstWeek, onChange, edge, cut }) =>
		snapToEdge(dstWeek === null ? history : inDstWeek(history, dstWeek, onChange), edge, cut),
)

// ---- plan ----

interface Plan {
	readonly schedule: ModelSchedule
	readonly config: OnCallScheduleConfig
	readonly overrides: ReadonlyArray<OnCallOverride>
	readonly fromMs: number
	readonly toMs: number
	readonly rangeLimitMs: number | undefined
	readonly instants: ReadonlyArray<number>
}

const pad = (n: number) => Str.padStart(String(n), 2, "0")
const clock = ([h, m]: Time) => `${pad(h)}:${pad(m)}`
const overrideId = (index: number) => `00000000-0000-4000-8000-${Str.padStart(pad(index), 12, "0")}`
const decodeConfig = Schema.decodeUnknownSync(OnCallScheduleConfig)
const decodeOverrides = Schema.decodeUnknownSync(Schema.Array(OnCallOverride))

const resolve = (history: History): Plan => {
	const layers = Arr.map(history.layers, (layer, index) => ({
		participants: layer.participants,
		rotation:
			layer.kind === "custom"
				? { kind: "custom" as const, lengthHours: layer.lengthHours }
				: layer.kind === "daily"
					? { kind: "daily" as const, handoffTime: clock(layer.handoff) }
					: {
							kind: "weekly" as const,
							handoffWeekday: layer.weekday,
							handoffTime: clock(layer.handoff),
						},
		startsAt: history.base + layer.startHours * HOUR_MS,
		restrictions: Arr.map(layer.restrictions, (r) => ({
			weekdays: r.weekdays,
			startTime: clock(r.start),
			endTime: clock(r.end),
		})),
		name: `Layer ${index}`,
	}))
	const overrides = Arr.map(history.overrides, (o, index) => {
		const startsAt = history.base + o.startHalfHours * (HOUR_MS / 2)
		return {
			id: overrideId(index),
			userId: o.userId,
			startsAt,
			endsAt: startsAt + o.lengthHours * HOUR_MS,
			createdAt: o.createdAt,
		}
	})
	const fromMs = history.base + history.fromHours * HOUR_MS
	return {
		schedule: { timeZone: history.zone, layers, overrides, absent: history.absent },
		// The layers go through the domain schema; the zone does not, so an unknown one reaches production.
		config: { ...decodeConfig({ timeZone: "UTC", layers }), timeZone: history.zone },
		overrides: decodeOverrides(overrides),
		fromMs,
		toMs: fromMs + history.spanHours * HOUR_MS,
		rangeLimitMs: history.rangeLimitHours === null ? undefined : history.rangeLimitHours * HOUR_MS,
		instants: Arr.map(history.atHours, (h) => history.base + h * HOUR_MS),
	}
}

// ---- what production answers ----

/** What a call returned, or the error it threw, as plain data a law can compare whole. */
type Outcome<A> = A | { readonly error: string }

const attempt = <A>(f: () => A): Effect.Effect<Outcome<A>> =>
	Effect.try({
		try: f,
		catch: (error) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
	}).pipe(Effect.catch((error) => Effect.succeed({ error })))

const shiftData = (s: ModelShift): ModelShift => ({
	userId: s.userId,
	startMs: s.startMs,
	endMs: s.endMs,
	source: s.source,
})

interface Observed {
	readonly render: Outcome<ExpectedRender>
	readonly onCallAt: ReadonlyArray<Outcome<{ readonly atMs: number; readonly shift: ModelShift | null }>>
}

/** The functions a law calls: production's, or a planted mutant's. */
interface OnCallCode {
	readonly renderOnCall: typeof renderOnCall
	readonly onCallAt: typeof onCallAt
}
const production: OnCallCode = { renderOnCall, onCallAt }

/** Calls the code as a caller does: no presence callback when nobody left, as self-hosted runs. */
const runWith =
	(code: OnCallCode) =>
	(plan: Plan): Effect.Effect<Observed> => {
		const presence =
			plan.schedule.absent.length === 0
				? {}
				: { isPresent: (userId: string) => !Arr.contains(plan.schedule.absent, userId) }
		const options =
			plan.rangeLimitMs === undefined ? presence : { ...presence, rangeLimitMs: plan.rangeLimitMs }
		return Effect.all({
			render: attempt(() => {
				const render = code.renderOnCall(plan.config, plan.overrides, plan.fromMs, plan.toMs, options)
				return {
					effective: Arr.map(render.effective, shiftData),
					final: Arr.map(render.final, shiftData),
					layers: Arr.map(render.layers, (layer) => Arr.map(layer, shiftData)),
				}
			}),
			onCallAt: Effect.forEach(plan.instants, (atMs) =>
				attempt(() => {
					const shift = code.onCallAt(plan.config, plan.overrides, atMs, presence)
					return { atMs, shift: shift === null ? null : shiftData(shift) }
				}),
			),
		})
	}

const run = runWith(production)

// ---- planted mutants: natural slips, wrapped around the real functions ----

const mutant = (name: string, code: Partial<OnCallCode>) => ({
	name,
	run: runWith({ ...production, ...code }),
})
/** The options without the presence callback or the range limit. */
const withoutPresence = (options: OnCallOptions | undefined): OnCallOptions => {
	const { isPresent: _, ...rest } = options ?? {}
	return rest
}
const withoutLimit = (options: OnCallOptions | undefined): OnCallOptions => {
	const { rangeLimitMs: _, ...rest } = options ?? {}
	return rest
}

/** Tied overrides broken by the lower id: ids reversed going in, and mapped back coming out. */
const swappedTieBreak: typeof renderOnCall = (config, overrides, fromMs, toMs, options) => {
	const ids = Arr.map(overrides, (o) => o.id)
	const flip = (id: OnCallOverride["id"]) =>
		Option.getOrElse(Arr.get(ids, ids.length - 1 - ids.indexOf(id)), () => id)
	const render = renderOnCall(
		config,
		Arr.map(overrides, (o) => ({ ...o, id: flip(o.id) })),
		fromMs,
		toMs,
		options,
	)
	const back = (s: OnCallShift): OnCallShift =>
		s.source.kind === "override"
			? { ...s, source: { kind: "override", overrideId: flip(s.source.overrideId) } }
			: s
	return {
		layers: render.layers,
		effective: Arr.map(render.effective, back),
		final: Arr.map(render.final, back),
	}
}

/** onCallAt as one render of the lookaround, clipped to it. */
const naiveAt = (
	config: OnCallScheduleConfig,
	overrides: ReadonlyArray<OnCallOverride>,
	atMs: number,
	options: OnCallOptions | undefined,
) =>
	Arr.findFirst(
		renderOnCall(config, overrides, atMs - ONCALL_LOOKAROUND_MS, atMs + ONCALL_LOOKAROUND_MS, {
			...options,
			rangeLimitMs: 2 * ONCALL_LOOKAROUND_MS,
		}).effective,
		(s) => s.startMs <= atMs && atMs < s.endMs,
	)
const clippedAt: typeof onCallAt = (config, overrides, atMs, options) =>
	Option.getOrNull(naiveAt(config, overrides, atMs, options))
/** The bug this oracle first caught: a long override cut at the lookaround takes its own bounds. */
const ownBoundsAt: typeof onCallAt = (config, overrides, atMs, options) =>
	Option.getOrNull(
		Option.map(naiveAt(config, overrides, atMs, options), (s) => {
			const source = s.source
			const own =
				source.kind === "override"
					? Arr.findFirst(overrides, (o) => o.id === source.overrideId)
					: Option.none()
			const clipped =
				s.startMs === atMs - ONCALL_LOOKAROUND_MS || s.endMs === atMs + ONCALL_LOOKAROUND_MS
			return Option.match(
				Option.filter(own, () => clipped),
				{
					onNone: () => s,
					onSome: (o) => ({ ...s, startMs: o.startsAt, endMs: o.endsAt }),
				},
			)
		}),
	)

/** uncoveredIntervals re-implemented with one slip. */
const byStart = Order.mapInput(Order.Number, (i: Interval) => i.startMs)
const gapsWith =
	(slip: "keeps empty intervals" | "gap of zero length" | "assumes sorted input") =>
	(shifts: ReadonlyArray<Interval>, fromMs: number, toMs: number): ReadonlyArray<Interval> => {
		if (toMs <= fromMs) return []
		const ordered = slip === "assumes sorted input" ? shifts : Arr.sort(shifts, byStart)
		const { gaps, cursor } = Arr.reduce(
			ordered,
			{ gaps: Arr.empty<Interval>(), cursor: fromMs },
			({ gaps, cursor }, shift) => {
				const empty = slip !== "keeps empty intervals" && shift.endMs <= shift.startMs
				if (shift.endMs <= cursor || shift.startMs >= toMs || empty) return { gaps, cursor }
				const opens = slip === "gap of zero length" ? shift.startMs >= cursor : shift.startMs > cursor
				const next = opens ? [...gaps, { startMs: cursor, endMs: shift.startMs }] : gaps
				return { gaps: next, cursor: Num.max(cursor, shift.endMs) }
			},
		)
		return cursor < toMs ? [...gaps, { startMs: cursor, endMs: toMs }] : gaps
	}

// ---- model and reach ----

interface Expected {
	readonly render: ExpectedRender
	readonly onCallAt: ReadonlyArray<{ readonly atMs: number; readonly shift: ModelShift | null }>
}

const model = (plan: Plan): Expected => ({
	render: expectedRender(plan.schedule, plan.fromMs, plan.toMs, plan.rangeLimitMs),
	onCallAt: Arr.map(plan.instants, (atMs) => ({ atMs, shift: expectedOnCallAt(plan.schedule, atMs) })),
})

const rangeDays = (plan: Plan): ReadonlyArray<number> => {
	const first = localDay(plan.schedule.timeZone, plan.fromMs)
	const last = localDay(
		plan.schedule.timeZone,
		Num.ReducerMax.combine(plan.fromMs, Num.ReducerMin.combine(plan.toMs, plan.fromMs + 40 * DAY_MS)),
	)
	return Arr.range(first, last)
}

const reached = (plan: Plan, _observed: Observed, expected: Expected): ReadonlyArray<string> => {
	const zone = plan.schedule.timeZone
	const layers = plan.schedule.layers
	const live = plan.schedule.overrides
	const handoffs = Arr.flatMap(layers, (l) =>
		l.rotation.kind === "custom" ? [] : [l.rotation.handoffTime],
	)
	const days = handoffs.length === 0 ? [] : rangeDays(plan)
	const hi = Num.ReducerMin.combine(plan.toMs, plan.fromMs + (plan.rangeLimitMs ?? 90 * DAY_MS))
	const cutPastLookaround = Arr.some(expected.onCallAt, ({ atMs, shift }) => {
		const source = shift?.source
		if (shift === null || source?.kind !== "override") return false
		return Option.match(
			Arr.findFirst(live, (o) => o.id === source.overrideId),
			{
				onNone: () => false,
				onSome: (own) =>
					(shift.endMs < own.endsAt && shift.endMs > atMs + LOOKAROUND_MS) ||
					(shift.startMs > own.startsAt && shift.startMs < atMs - LOOKAROUND_MS),
			},
		)
	})
	const states: ReadonlyArray<readonly [string, boolean]> = [
		[
			"handoff in a DST gap",
			Arr.some(handoffs, (t) => Arr.some(days, (d) => isSkippedWallTime(zone, d, t))),
		],
		[
			"handoff at a repeated time",
			Arr.some(handoffs, (t) => Arr.some(days, (d) => isRepeatedWallTime(zone, d, t))),
		],
		[
			"window across midnight",
			Arr.some(layers, (l) => Arr.some(l.restrictions, (r) => r.endTime <= r.startTime)),
		],
		[
			"upper layer everyone left",
			Arr.some(
				layers,
				(l, i) => i > 0 && Arr.every(l.participants, (p) => Arr.contains(plan.schedule.absent, p)),
			),
		],
		[
			"tied overrides",
			Arr.some(live, (a, i) =>
				Arr.some(
					live,
					(b, j) =>
						i < j &&
						a.createdAt === b.createdAt &&
						a.startsAt < b.endsAt &&
						b.startsAt < a.endsAt,
				),
			),
		],
		["range clamped", hi < plan.toMs],
		[
			"shift cap",
			Arr.some(
				layers,
				(l) =>
					l.rotation.kind === "custom" &&
					(hi - Num.ReducerMax.combine(plan.fromMs, l.startsAt)) /
						(l.rotation.lengthHours * HOUR_MS) >
						5_000,
			),
		],
		["empty range", hi <= plan.fromMs],
		[
			"all-day window",
			Arr.some(layers, (l) => Arr.some(l.restrictions, (r) => r.startTime === r.endTime)),
		],
		[
			"range edges",
			hi > plan.fromMs &&
				(Arr.some(layers, (l) => l.startsAt === hi) ||
					Arr.some(live, (o) => o.endsAt === plan.fromMs) ||
					Arr.some(live, (o) => o.startsAt === hi)),
		],
		["nobody left", plan.schedule.absent.length === 0],
		["unknown time zone", !isKnownZone(zone)],
		["override cut past the lookaround", cutPastLookaround],
		[
			"upper window opening at a shared handoff",
			Arr.some(layers, (upper, i) =>
				Arr.some(Arr.take(layers, i), (lower) => {
					const [u, l] = [upper.rotation, lower.rotation]
					return (
						u.kind !== "custom" &&
						l.kind === u.kind &&
						l.handoffTime === u.handoffTime &&
						Arr.some(upper.restrictions, (r) => r.startTime === u.handoffTime)
					)
				}),
			),
		],
		[
			// The day before the range opens has no handoff of its own: it resolves after the opening.
			"daily handoff after a skipped day",
			hi > plan.fromMs &&
				Arr.some(
					layers,
					(l) =>
						l.rotation.kind === "daily" &&
						l.startsAt <= plan.fromMs &&
						wallTime(zone, localDay(zone, plan.fromMs) - 1, l.rotation.handoffTime) > plan.fromMs,
				),
		],
	]
	return Arr.flatMap(states, ([name, hit]) => (hit ? [name] : []))
}

// ---- constructed histories ----

const defaultLayer: LayerHistory = {
	participants: ["ana", "ben"],
	kind: "daily",
	weekday: "mon",
	handoff: [9, 0],
	lengthHours: 24,
	startHours: 0,
	restrictions: [],
}

/** The history every constructed edge starts from: two Berlin layers, one override, one person gone. */
const base: History = {
	zone: "Europe/Berlin",
	base: SPRING_2026,
	layers: [
		defaultLayer,
		{
			...defaultLayer,
			participants: ["cara"],
			startHours: -24,
			restrictions: [{ weekdays: ["sat"], start: [10, 0], end: [16, 0] }],
		},
	],
	overrides: [{ userId: "dev", startHalfHours: 10, lengthHours: 6, createdAt: 1 }],
	absent: ["ben"],
	fromHours: -24,
	spanHours: 168,
	rangeLimitHours: null,
	atHours: [0, 30],
}

/** The first layer of a base, or the default one. */
const firstLayer = (h: History): LayerHistory => Option.getOrElse(Arr.head(h.layers), () => defaultLayer)

// Each edge is planted into a base: the fixed one above, and sampled schedules around it.
const constructed: ReadonlyArray<Oracle.Constructed<History>> = [
	{
		name: "handoff in a DST gap",
		build: (h) => ({
			...h,
			zone: "Europe/Berlin",
			base: SPRING_2026,
			absent: [],
			fromHours: -24,
			spanHours: 240,
			layers: [{ ...firstLayer(h), kind: "daily", handoff: [2, 30], startHours: -96 }],
		}),
	},
	{
		name: "handoff at a repeated time",
		build: (h) => ({
			...h,
			zone: "Europe/Berlin",
			base: AUTUMN_2026,
			fromHours: -24,
			spanHours: 240,
			layers: [
				{ ...firstLayer(h), kind: "weekly", weekday: "sun", handoff: [2, 30], startHours: -200 },
			],
		}),
	},
	{
		name: "window across midnight",
		build: (h) => ({
			...h,
			layers: [
				...Arr.take(h.layers, 2),
				{
					...firstLayer(h),
					restrictions: [{ weekdays: ["fri", "sat", "sun"], start: [18, 0], end: [2, 30] }],
				},
			],
		}),
	},
	{
		name: "upper layer everyone left",
		build: (h) => ({
			...h,
			absent: ["dev", "eli"],
			layers: [
				{ ...firstLayer(h), participants: ["ana"] },
				{ ...firstLayer(h), participants: ["dev", "eli"], startHours: -240 },
			],
		}),
	},
	{
		name: "tied overrides",
		build: (h) => ({
			...h,
			fromHours: 0,
			spanHours: 96,
			overrides: [
				{ userId: "ben", startHalfHours: 4, lengthHours: 24, createdAt: 2 },
				{ userId: "cara", startHalfHours: 20, lengthHours: 24, createdAt: 2 },
			],
		}),
	},
	{ name: "range clamped", build: (h) => ({ ...h, spanHours: 960, rangeLimitHours: 100 }) },
	{
		name: "override cut past the lookaround",
		build: (h) => ({
			...h,
			absent: [],
			// Ben from day -10 for 40 days; Cara, made later, on two days from day 18.
			overrides: [
				{ userId: "ben", startHalfHours: -480, lengthHours: 960, createdAt: 1 },
				{ userId: "cara", startHalfHours: 864, lengthHours: 48, createdAt: 2 },
			],
			atHours: [-120, 0, 480],
		}),
	},
	{
		name: "shift cap",
		build: (h) => ({
			...h,
			overrides: [],
			fromHours: 0,
			spanHours: 5280,
			rangeLimitHours: 5280,
			layers: [{ ...firstLayer(h), kind: "custom", lengthHours: 1, startHours: 0, restrictions: [] }],
		}),
	},
	{ name: "empty range", build: (h) => ({ ...h, spanHours: 0 }) },
	{
		// Weekend windows of 24 hours: Saturday 08:00 to Sunday 08:00 touches Sunday 08:00 to Monday 08:00.
		name: "all-day window",
		build: (h) => ({
			...h,
			zone: "UTC",
			base: SPRING_2026,
			absent: [],
			overrides: [],
			fromHours: 0,
			spanHours: 120,
			layers: [
				{
					...defaultLayer,
					kind: "weekly",
					startHours: -240,
					restrictions: [{ weekdays: ["sat", "sun"], start: [8, 0], end: [8, 0] }],
				},
			],
		}),
	},
	{
		// Windows starting at the range end and ending at its start, a layer starting at its end, an
		// override ending at its start and one starting at its end.
		name: "range edges",
		build: (h) => ({
			...h,
			zone: "UTC",
			fromHours: 0,
			spanHours: 48,
			rangeLimitHours: null,
			layers: [
				{
					...defaultLayer,
					startHours: -48,
					restrictions: [{ weekdays: [...WEEKDAYS], start: [0, 0], end: [6, 0] }],
				},
				{ ...defaultLayer, participants: ["cara"], startHours: 48 },
				{
					...defaultLayer,
					participants: ["ben"],
					startHours: -48,
					restrictions: [{ weekdays: [...WEEKDAYS], start: [20, 0], end: [0, 0] }],
				},
			],
			overrides: [
				{ userId: "dev", startHalfHours: -96, lengthHours: 48, createdAt: 0 },
				{ userId: "eli", startHalfHours: 96, lengthHours: 5, createdAt: 0 },
			],
		}),
	},
	{ name: "unknown time zone", build: (h) => ({ ...h, zone: "Mars/Olympus_Mons" }) },
	{
		// Cara's window opens at the 09:00 handoff both layers share, so where it closes at 16:00 the
		// stretch passes from her piece to Ana's shift that started at the same instant.
		name: "upper window opening at a shared handoff",
		build: (h) => ({
			...h,
			absent: [],
			overrides: [],
			fromHours: 0,
			spanHours: 72,
			layers: [
				{ ...defaultLayer, participants: ["ana"] },
				{
					...defaultLayer,
					participants: ["cara"],
					restrictions: [{ weekdays: [...WEEKDAYS], start: [9, 0], end: [16, 0] }],
				},
			],
		}),
	},
	{
		// Apia skipped 30 December 2011, so the 30th's handoff resolves to the 31st's. A range opening
		// on the 31st at 02:00, before its 09:00 handoff, is still inside the 29th's shift.
		name: "daily handoff after a skipped day",
		build: (h) => ({
			...h,
			zone: "Pacific/Apia",
			base: APIA_SKIP_WEEK,
			absent: [],
			overrides: [],
			fromHours: 108,
			spanHours: 48,
			atHours: [108, 114],
			layers: [{ ...firstLayer(h), kind: "daily", handoff: [9, 0], startHours: -48, restrictions: [] }],
		}),
	},
]

const histories = {
	arbitrary,
	constructed,
	base,
	bases: 2,
	runs: 100,
	states: [...Arr.map(constructed, (c) => c.name), "nobody left"],
	// 5,000 one-hour shifts need a 220-day range, too slow to generate often; a range opening in the
	// hours after Apia's skipped day, or two layers sharing a handoff a window opens at, is too narrow
	// to sample. Their constructed edges reach them.
	constructedOnly: [
		"shift cap",
		"daily handoff after a skipped day",
		"upper window opening at a shared handoff",
	],
}

const renderPart =
	(part: "effective" | "final" | "layers") => (_plan: Plan, observed: Observed, expected: Expected) =>
		"error" in observed.render
			? Oracle.differs("render", observed.render, expected.render[part])
			: Oracle.differs(`render.${part}`, observed.render[part], expected.render[part])

/** The observation with the render's `part` changed; untouched when the render threw. */
const corruptRender =
	<K extends "effective" | "final" | "layers">(
		part: K,
		change: (value: ExpectedRender[K]) => ExpectedRender[K],
	) =>
	(observed: Observed): Observed =>
		"error" in observed.render
			? observed
			: { ...observed, render: { ...observed.render, [part]: change(observed.render[part]) } }

const common = { histories, resolve, model, run, reached }

Oracle.test(
	Oracle.law({
		...common,
		id: "oncall-effective",
		// renderOnCall skips empty ranges, overrides and windows outside the range, and layers not yet
		// started; dropping a shortcut changes no answer, so the bound is what holds it.
		work: { ratio: 1 },
		statement:
			"For every schedule, override set, set of people who left and range, renderOnCall(...).effective is the range, clamped to 90 days and 5,000 rotation shifts per layer, cut wherever the winner or its underlying shift changes: the newest present override covering the stretch, else the topmost started layer inside its windows with someone present, held by the first present participant from the rotation position its handoffs reached; a stretch nobody covers is absent.",
		authority:
			"apps/landing/src/content/docs/alerting/on-call-schedules.md (Layers, Overrides, When someone leaves); packages/domain/src/http/oncall-schedules.ts; oncall.ts header (local times, DST gaps and repeats) and renderOnCall JSDoc (clamps).",
		limits: "Seven zones around four DST weeks; up to three layers, four overrides and two restrictions per layer.",
		owns: ["src/oncall.ts#renderOnCall"],
		check: renderPart("effective"),
		mutants: [
			mutant("tied overrides broken by the lower id", { renderOnCall: swappedTieBreak }),
			mutant("people who left still paged", {
				renderOnCall: (config, overrides, fromMs, toMs, options) =>
					renderOnCall(config, overrides, fromMs, toMs, withoutPresence(options)),
			}),
			mutant("an override that started before the range dropped", {
				renderOnCall: (config, overrides, fromMs, toMs, options) =>
					renderOnCall(
						config,
						Arr.filter(overrides, (o) => o.startsAt >= fromMs),
						fromMs,
						toMs,
						options,
					),
			}),
			mutant("the range limit ignored", {
				renderOnCall: (config, overrides, fromMs, toMs, options) =>
					renderOnCall(config, overrides, fromMs, toMs, withoutLimit(options)),
			}),
		],
		calibrations: [
			{
				name: "a handoff one minute late",
				history: "handoff in a DST gap",
				corrupt: corruptRender("effective", (shifts) =>
					Arr.map(shifts, (s, i) => (i === 0 ? { ...s, endMs: s.endMs - 60_000 } : s)),
				),
			},
		],
	}),
)

Oracle.test(
	Oracle.law({
		...common,
		id: "oncall-final",
		statement:
			"For every schedule and range, renderOnCall(...).final is effective with each run of adjacent shifts of one person from one source joined into one shift.",
		authority:
			'oncall.ts OnCallRender.final: "`effective` with back-to-back shifts of the same person and source merged, for display".',
		limits: "As oncall-effective.",
		owns: ["src/oncall.ts#renderOnCall"],
		check: renderPart("final"),
		mutants: [
			mutant("final shifts never joined", {
				renderOnCall: (config, overrides, fromMs, toMs, options) => {
					const render = renderOnCall(config, overrides, fromMs, toMs, options)
					return { ...render, final: render.effective }
				},
			}),
		],
		calibrations: [
			{
				name: "a final shift split in two",
				history: "handoff in a DST gap",
				corrupt: corruptRender("final", (shifts) =>
					Arr.flatMap(shifts, (s, i) => {
						const middle = Math.floor((s.startMs + s.endMs) / 2)
						return i === 0
							? [
									{ ...s, endMs: middle },
									{ ...s, startMs: middle },
								]
							: [s]
					}),
				),
			},
		],
	}),
)

Oracle.test(
	Oracle.law({
		...common,
		id: "oncall-layers",
		statement:
			"For every schedule and range, renderOnCall(...).layers[i] is layer i alone, without overrides or other layers: its rotation shifts after its windows, each held by the first present participant from its position, clamped as effective is.",
		authority:
			'oncall.ts OnCallRender.layers: "Each layer\'s own shifts after its restrictions, clipped to the range"; OnCallShiftsResponse.layers.',
		limits: "As oncall-effective.",
		owns: ["src/oncall.ts#renderOnCall"],
		check: renderPart("layers"),
		mutants: [
			mutant("a layer's own view ignores its windows", {
				renderOnCall: (config, overrides, fromMs, toMs, options) => ({
					...renderOnCall(config, overrides, fromMs, toMs, options),
					layers: renderOnCall(
						{ ...config, layers: Arr.map(config.layers, (l) => ({ ...l, restrictions: [] })) },
						overrides,
						fromMs,
						toMs,
						options,
					).layers,
				}),
			}),
		],
		calibrations: [
			{
				name: "a layer shift given to the wrong person",
				history: "handoff in a DST gap",
				corrupt: corruptRender("layers", (layers) =>
					Arr.map(layers, (shifts, i) =>
						i === 0
							? Arr.map(shifts, (s, j) => (j === 0 ? { ...s, userId: "nobody" } : s))
							: shifts,
					),
				),
			},
		],
	}),
)

Oracle.test(
	Oracle.law({
		...common,
		id: "oncall-at",
		statement:
			"For every schedule, override set, set of people who left and instant, onCallAt names the effective shift containing the instant, with the handoffs that really start and end it, or null when nobody is on call.",
		authority:
			'oncall.ts onCallAt JSDoc: "Who is on call at `atMs`, with the bounds of the effective shift containing it: the real handoffs around it. Null is a gap"; OnCallAtResponse; who_is_on_call reads the next shift from `endsAt`.',
		limits: "Called without rangeLimitMs, as every caller does.",
		owns: ["src/oncall.ts#onCallAt"],
		check: (_plan, observed, expected) =>
			Oracle.differs("onCallAt", observed.onCallAt, expected.onCallAt),
		mutants: [
			mutant("clipped to the lookaround", { onCallAt: clippedAt }),
			mutant("a long override's own end", { onCallAt: ownBoundsAt }),
			mutant("people who left still on call", {
				onCallAt: (config, overrides, atMs) => onCallAt(config, overrides, atMs),
			}),
		],
		calibrations: [
			{
				// The bug this oracle first caught: inside a long override, its own end, not the newer override's start.
				name: "the long override's own end",
				history: "override cut past the lookaround",
				corrupt: (observed, plan) => ({
					...observed,
					onCallAt: Arr.map(observed.onCallAt, (o) =>
						"error" in o || o.shift === null || o.shift.userId !== "ben"
							? o
							: Option.match(Arr.head(plan.schedule.overrides), {
									onNone: () => o,
									onSome: (own) =>
										o.shift === null
											? o
											: { ...o, shift: { ...o.shift, endMs: own.endsAt } },
								}),
					),
				}),
			},
		],
	}),
)

// ---- uncoveredIntervals ----

interface GapHistory {
	readonly intervals: ReadonlyArray<readonly [number, number]>
	readonly from: number
	readonly span: number
}
interface GapPlan {
	readonly intervals: ReadonlyArray<{ readonly startMs: number; readonly endMs: number }>
	readonly fromMs: number
	readonly toMs: number
}
type Gaps = ReadonlyArray<{ readonly startMs: number; readonly endMs: number }>

const gapHistory = (intervals: GapHistory["intervals"], from: number, span: number): GapHistory => ({
	intervals,
	from,
	span,
})

const gapsRun = (gaps: typeof uncoveredIntervals) => (plan: GapPlan) =>
	attempt((): Gaps =>
		Arr.map(gaps(plan.intervals, plan.fromMs, plan.toMs), (g) => ({
			startMs: g.startMs,
			endMs: g.endMs,
		})),
	)

Oracle.test(
	Oracle.law({
		id: "oncall-gaps",
		// uncoveredIntervals returns early on an empty range and skips intervals it cannot cover.
		work: { ratio: 1 },
		statement:
			"For every list of intervals (in any order, overlapping, empty or outside the range) and every range, uncoveredIntervals returns the stretches of [from, to) that no interval covers, each maximal, in order; nothing when to <= from.",
		authority:
			'oncall.ts uncoveredIntervals JSDoc: "The stretches of [fromMs, toMs) that no shift covers"; docs, Gaps.',
		limits: "Whole-hour bounds.",
		owns: ["src/oncall.ts#uncoveredIntervals"],
		histories: {
			arbitrary: Arbitrary.all({
				intervals: Arbitrary.array(Arbitrary.all([Gen.int(-20, 60), Gen.int(-20, 60)]), {
					maxLength: 6,
				}),
				from: Gen.int(-10, 30),
				span: Gen.int(-5, 40),
			}),
			runs: 300,
			states: ["covered", "uncovered", "empty range"],
			constructed: [
				{
					name: "covered",
					history: gapHistory(
						[
							[-20, 60],
							[3, 9],
						],
						0,
						30,
					),
				},
				{ name: "uncovered", history: gapHistory([], 0, 5) },
				// An empty interval covers nothing: one gap, not two.
				{ name: "empty interval", history: gapHistory([[1, 1]], 0, 2) },
				{ name: "empty range", history: gapHistory([[0, 4]], 3, 0) },
			],
		},
		resolve: (h: GapHistory): GapPlan => ({
			intervals: Arr.map(h.intervals, ([a, b]) => ({ startMs: a * HOUR_MS, endMs: b * HOUR_MS })),
			fromMs: h.from * HOUR_MS,
			toMs: (h.from + h.span) * HOUR_MS,
		}),
		model: (plan): Gaps => expectedGaps(plan.intervals, plan.fromMs, plan.toMs),
		run: gapsRun(uncoveredIntervals),
		reached: (plan, _observed, expected) => [
			...(plan.toMs <= plan.fromMs ? ["empty range"] : []),
			...(plan.toMs > plan.fromMs && expected.length === 0 ? ["covered"] : []),
			...(expected.length > 0 ? ["uncovered"] : []),
		],
		check: (_plan, observed, expected) => Oracle.differs("gaps", observed, expected),
		mutants: Arr.map(
			["keeps empty intervals", "gap of zero length", "assumes sorted input"] as const,
			(slip) => ({ name: slip, run: gapsRun(gapsWith(slip)) }),
		),
		calibrations: [
			{
				name: "a gap one hour short",
				history: "uncovered",
				corrupt: (observed) =>
					"error" in observed
						? observed
						: Arr.map(observed, (g) => ({ ...g, endMs: g.endMs - HOUR_MS })),
			},
		],
	}),
)
