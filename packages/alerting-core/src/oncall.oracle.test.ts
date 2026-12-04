/**
 * This oracle owns who an on-call schedule pages and when: the effective schedule, its merged
 * calendar row and each layer's own shifts from `renderOnCall`, the shift `onCallAt` names at an
 * instant, and the gaps `uncoveredIntervals` reports. It owns those three functions of `oncall.ts`.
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
 * range at every instant where a winner can change: layer starts, handoffs, window edges and
 * override edges. Generated schedules span seven zones, including Santiago (changes at midnight),
 * Lord Howe (30-minute DST) and Apia (skipped a day in 2011), around DST weeks, plus one unknown
 * name. The driver records what each function returns, or the error it throws, and the check
 * compares it whole. `renderOnCall` and `uncoveredIntervals` skip work that changes no answer (an
 * empty range, overrides, windows and layers outside it), so their properties carry a work bound
 * that rejects any change doing more work for the same answer.
 *
 * Limits: the zones are the seven listed and one unknown name; `onCallAt` is checked without
 * `rangeLimitMs`, which no caller passes it; the 5,000-shift cap is reached only by a one-hour
 * rotation over 220 days. `absentParticipants` is not owned here.
 */
import fc from "fast-check"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import {
	differs,
	oracleProperty,
	pass,
	type Observation,
	type OraclePropertyOptions,
} from "@tanstack/oracles"
import { OnCallOverride, OnCallScheduleConfig } from "@maple/domain/http"
import { onCallAt, renderOnCall, uncoveredIntervals } from "./oncall"
import {
	DAY_MS,
	expectedGaps,
	expectedOnCallAt,
	expectedRender,
	isRepeatedWallTime,
	isKnownZone,
	isSkippedWallTime,
	localDay,
	type ExpectedRender,
	type ModelSchedule,
	type ModelShift,
} from "./oncall.oracle-model"

const HOUR_MS = 3_600_000
const LOOKAROUND_MS = 15 * DAY_MS
const ZONES = [
	"Europe/Berlin",
	"America/New_York",
	"America/Santiago",
	"Australia/Lord_Howe",
	"Pacific/Apia",
	"UTC",
	"Asia/Kolkata",
	// Undecoded input with a zone the runtime cannot resolve.
	"Mars/Olympus_Mons",
] as const
const USERS = ["ana", "ben", "cara", "dev", "eli"] as const
const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const
// Weeks around DST changes: Europe spring and autumn 2026, Apia's skipped day, southern spring.
const BASES = [
	Date.UTC(2026, 2, 26),
	Date.UTC(2026, 9, 22),
	Date.UTC(2011, 11, 26),
	Date.UTC(2026, 3, 2),
] as const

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

const time = fc.tuple(fc.integer({ min: 0, max: 23 }), fc.constantFrom(0, 15, 30, 59))
const user = fc.constantFrom(...USERS)
const layerArbitrary = fc.record({
	participants: fc.array(user, { minLength: 1, maxLength: 3 }),
	kind: fc.constantFrom("daily", "weekly", "custom"),
	weekday: fc.constantFrom(...WEEKDAYS),
	handoff: fc.oneof(time, fc.tuple(fc.constantFrom(0, 1, 2, 3), fc.constantFrom(0, 30))),
	lengthHours: fc.oneof(fc.constantFrom(1, 5, 24, 25, 168, 336), fc.integer({ min: 1, max: 336 })),
	startHours: fc.integer({ min: -240, max: 240 }),
	restrictions: fc.array(
		fc.record({
			weekdays: fc.uniqueArray(fc.constantFrom(...WEEKDAYS), { minLength: 1, maxLength: 7 }),
			start: time,
			end: time,
		}),
		{ maxLength: 2 },
	),
})
// Overrides last up to 90 days (`MAX_ONCALL_OVERRIDE_MS`); most are short.
const overrideArbitrary = fc.record({
	userId: user,
	startHalfHours: fc.integer({ min: -2400, max: 2400 }),
	lengthHours: fc.oneof(fc.integer({ min: 1, max: 72 }), fc.integer({ min: 72, max: 2160 })),
	createdAt: fc.integer({ min: 0, max: 3 }),
})
const arbitrary: fc.Arbitrary<History> = fc.record({
	zone: fc.constantFrom(...ZONES),
	base: fc.constantFrom(...BASES),
	layers: fc.array(layerArbitrary, { minLength: 1, maxLength: 3 }),
	overrides: fc.array(overrideArbitrary, { maxLength: 4 }),
	absent: fc.uniqueArray(user, { maxLength: 2 }),
	fromHours: fc.integer({ min: -240, max: 240 }),
	spanHours: fc.oneof(fc.integer({ min: -24, max: 960 }), fc.integer({ min: 960, max: 5280 })),
	rangeLimitHours: fc.option(fc.integer({ min: 1, max: 5280 }), { nil: null }),
	atHours: fc.array(fc.integer({ min: -480, max: 480 }), { minLength: 1, maxLength: 3 }),
})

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
	const toMs = fromMs + history.spanHours * HOUR_MS
	return {
		schedule: { timeZone: history.zone, layers, overrides, absent: history.absent },
		// The layers go through the domain schema; the zone does not, so an unknown one reaches production.
		config: { ...decodeConfig({ timeZone: "UTC", layers }), timeZone: history.zone },
		overrides: decodeOverrides(overrides),
		fromMs,
		toMs,
		rangeLimitMs: history.rangeLimitHours === null ? undefined : history.rangeLimitHours * HOUR_MS,
		instants: Arr.map(history.atHours, (h) => history.base + h * HOUR_MS),
	}
}

// ---- driver ----

const errorData = (error: unknown) => ({
	error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
})
const shiftData = (s: ModelShift): ModelShift => ({
	userId: s.userId,
	startMs: s.startMs,
	endMs: s.endMs,
	source: s.source,
})

/** Calls production as a caller does, and records each answer, or the error it throws. */
const driver: OraclePropertyOptions<History, Expected, Plan>["driver"] = (plan, observe) => {
	// A caller with nobody gone passes no presence at all, as self-hosted deployments do.
	const presence =
		plan.schedule.absent.length === 0
			? {}
			: { isPresent: (userId: string) => !plan.schedule.absent.includes(userId) }
	const options =
		plan.rangeLimitMs === undefined ? presence : { ...presence, rangeLimitMs: plan.rangeLimitMs }
	try {
		const render = renderOnCall(plan.config, plan.overrides, plan.fromMs, plan.toMs, options)
		observe("render", {
			effective: Arr.map(render.effective, shiftData),
			final: Arr.map(render.final, shiftData),
			layers: Arr.map(render.layers, (layer) => Arr.map(layer, shiftData)),
		})
	} catch (error) {
		observe("render", errorData(error))
	}
	for (const atMs of plan.instants) {
		try {
			const shift = onCallAt(plan.config, plan.overrides, atMs, presence)
			observe("onCallAt", { atMs, shift: shift === null ? null : shiftData(shift) })
		} catch (error) {
			observe("onCallAt", { atMs, ...errorData(error) })
		}
	}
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
		Math.max(plan.fromMs, Math.min(plan.toMs, plan.fromMs + 40 * DAY_MS)),
	)
	return Array.from({ length: last - first + 1 }, (_, i) => first + i)
}

const reached = (plan: Plan, _trace: ReadonlyArray<Observation>, expected: Expected): Array<string> => {
	const zone = plan.schedule.timeZone
	const handoffs = Arr.flatMap(plan.schedule.layers, (l) =>
		l.rotation.kind === "custom" ? [] : [l.rotation.handoffTime],
	)
	const days = handoffs.length === 0 ? [] : rangeDays(plan)
	const states: Array<string> = []
	if (Arr.some(handoffs, (t) => Arr.some(days, (d) => isSkippedWallTime(zone, d, t))))
		states.push("handoff in a DST gap")
	if (Arr.some(handoffs, (t) => Arr.some(days, (d) => isRepeatedWallTime(zone, d, t))))
		states.push("handoff at a repeated time")
	if (Arr.some(plan.schedule.layers, (l) => Arr.some(l.restrictions, (r) => r.endTime <= r.startTime)))
		states.push("window across midnight")
	if (
		Arr.some(
			plan.schedule.layers,
			(l, i) => i > 0 && Arr.every(l.participants, (p) => plan.schedule.absent.includes(p)),
		)
	)
		states.push("upper layer everyone left")
	const live = plan.schedule.overrides
	if (
		Arr.some(live, (a, i) =>
			Arr.some(
				live,
				(b, j) =>
					i < j && a.createdAt === b.createdAt && a.startsAt < b.endsAt && b.startsAt < a.endsAt,
			),
		)
	)
		states.push("tied overrides")
	if (Math.min(plan.toMs, plan.fromMs + (plan.rangeLimitMs ?? 90 * DAY_MS)) < plan.toMs)
		states.push("range clamped")
	if (
		Arr.some(
			plan.schedule.layers,
			(l) =>
				l.rotation.kind === "custom" &&
				(Math.min(plan.toMs, plan.fromMs + (plan.rangeLimitMs ?? 90 * DAY_MS)) -
					Math.max(plan.fromMs, l.startsAt)) /
					(l.rotation.lengthHours * HOUR_MS) >
					5_000,
		)
	)
		states.push("shift cap")
	const hi = Math.min(plan.toMs, plan.fromMs + (plan.rangeLimitMs ?? 90 * DAY_MS))
	if (hi <= plan.fromMs) states.push("empty range")
	if (Arr.some(plan.schedule.layers, (l) => Arr.some(l.restrictions, (r) => r.startTime === r.endTime)))
		states.push("all-day window")
	if (
		hi > plan.fromMs &&
		(Arr.some(plan.schedule.layers, (l) => l.startsAt === hi) ||
			Arr.some(live, (o) => o.endsAt === plan.fromMs) ||
			Arr.some(live, (o) => o.startsAt === hi))
	)
		states.push("range edges")
	if (plan.schedule.absent.length === 0) states.push("nobody left")
	if (!isKnownZone(zone)) states.push("unknown time zone")
	if (
		Arr.some(expected.onCallAt, ({ atMs, shift }) => {
			const source = shift?.source
			if (shift === null || source?.kind !== "override") return false
			const own = Option.getOrUndefined(Arr.findFirst(live, (o) => o.id === source.overrideId))
			if (own === undefined) return false
			return (
				(shift.endMs < own.endsAt && shift.endMs > atMs + LOOKAROUND_MS) ||
				(shift.startMs > own.startsAt && shift.startMs < atMs - LOOKAROUND_MS)
			)
		})
	)
		states.push("override cut past the lookaround")
	return states
}

// ---- constructed histories ----

const layerArbitraryDefault: LayerHistory = {
	participants: ["ana", "ben"],
	kind: "daily",
	weekday: "mon",
	handoff: [9, 0],
	lengthHours: 24,
	startHours: 0,
	restrictions: [],
}

const SPRING_2026 = BASES[0]
const AUTUMN_2026 = BASES[1]
const constructed = [
	{
		name: "handoff in a DST gap",
		enters: ["handoff in a DST gap"],
		build: (h: History): History => ({
			...h,
			zone: "Europe/Berlin",
			base: SPRING_2026,
			absent: [],
			fromHours: -24,
			spanHours: 240,
			layers: [
				{
					...(h.layers[0] ?? layerArbitraryDefault),
					kind: "daily",
					handoff: [2, 30],
					startHours: -96,
				},
			],
		}),
	},
	{
		name: "handoff at a repeated time",
		enters: ["handoff at a repeated time"],
		build: (h: History): History => ({
			...h,
			zone: "Europe/Berlin",
			base: AUTUMN_2026,
			fromHours: -24,
			spanHours: 240,
			layers: [
				{
					...(h.layers[0] ?? layerArbitraryDefault),
					kind: "weekly",
					weekday: "sun",
					handoff: [2, 30],
					startHours: -200,
				},
			],
		}),
	},
	{
		name: "window across midnight",
		enters: ["window across midnight"],
		build: (h: History): History => ({
			...h,
			layers: [
				...h.layers.slice(0, 2),
				{
					...(h.layers[0] ?? layerArbitraryDefault),
					restrictions: [{ weekdays: ["fri", "sat", "sun"], start: [18, 0], end: [2, 30] }],
				},
			],
		}),
	},
	{
		name: "upper layer everyone left",
		enters: ["upper layer everyone left"],
		build: (h: History): History => ({
			...h,
			absent: ["dev", "eli"],
			layers: [
				{ ...(h.layers[0] ?? layerArbitraryDefault), participants: ["ana"] },
				{ ...(h.layers[0] ?? layerArbitraryDefault), participants: ["dev", "eli"], startHours: -240 },
			],
		}),
	},
	{
		name: "tied overrides",
		enters: ["tied overrides"],
		build: (h: History): History => ({
			...h,
			fromHours: 0,
			spanHours: 96,
			overrides: [
				{ userId: "ben", startHalfHours: 4, lengthHours: 24, createdAt: 2 },
				{ userId: "cara", startHalfHours: 20, lengthHours: 24, createdAt: 2 },
			],
		}),
	},
	{
		name: "range clamped",
		enters: ["range clamped"],
		build: (h: History): History => ({ ...h, spanHours: 960, rangeLimitHours: 100 }),
	},
	{
		name: "override cut past the lookaround",
		enters: ["override cut past the lookaround"],
		build: (h: History): History => ({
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
		enters: ["shift cap"],
		drawnBases: 0,
		build: (h: History): History => ({
			...h,
			overrides: [],
			fromHours: 0,
			spanHours: 5280,
			rangeLimitHours: 5280,
			layers: [
				{
					...(h.layers[0] ?? layerArbitraryDefault),
					kind: "custom",
					lengthHours: 1,
					startHours: 0,
					restrictions: [],
				},
			],
		}),
	},
	{
		name: "empty range",
		enters: ["empty range"],
		build: (h: History): History => ({ ...h, spanHours: 0 }),
	},
	{
		// Weekend windows of 24 hours: Saturday 08:00 to Sunday 08:00 touches Sunday 08:00 to Monday 08:00.
		name: "all-day window",
		enters: ["all-day window", "nobody left"],
		build: (h: History): History => ({
			...h,
			zone: "UTC",
			base: SPRING_2026,
			absent: [],
			overrides: [],
			fromHours: 0,
			spanHours: 120,
			layers: [
				{
					...layerArbitraryDefault,
					kind: "weekly",
					handoff: [9, 0],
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
		enters: ["range edges"],
		build: (h: History): History => ({
			...h,
			zone: "UTC",
			fromHours: 0,
			spanHours: 48,
			rangeLimitHours: null,
			layers: [
				{
					...layerArbitraryDefault,
					startHours: -48,
					restrictions: [{ weekdays: [...WEEKDAYS], start: [0, 0], end: [6, 0] }],
				},
				{ ...layerArbitraryDefault, participants: ["cara"], startHours: 48 },
				{
					...layerArbitraryDefault,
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
	{
		name: "unknown time zone",
		enters: ["unknown time zone"],
		build: (h: History): History => ({ ...h, zone: "Mars/Olympus_Mons" }),
	},
]
const STATES = [...Arr.map(constructed, (c) => c.name), "nobody left"]

const histories = {
	arbitrary,
	runs: 20,
	fixedSeeds: [1],
	bases: 2,
	states: STATES,
	constructed,
}

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
	Option.getOrUndefined(Arr.findFirst(trace, (o) => o.checkpoint === checkpoint))?.value

const renderPart =
	(part: "effective" | "final" | "layers") =>
	(plan: Plan, trace: ReadonlyArray<Observation>, expected: Expected) => {
		const observed = valueAt(trace, "render")
		const actual = isRecord(observed) && part in observed ? observed[part] : observed
		return differs("render", part, actual, expected.render[part]) ?? pass
	}

oracleProperty({
	id: "oncall-effective",
	// renderOnCall skips empty ranges, overrides and windows outside the range, and layers not yet
	// started; dropping a shortcut changes no answer, so the bound is what holds it.
	work: { ratio: 1 },
	law: {
		statement:
			"For every schedule, override set, set of people who left and range, renderOnCall(...).effective is the range, clamped to 90 days and 5,000 rotation shifts per layer, cut wherever the winner or its underlying shift changes: the newest present override covering the stretch, else the topmost started layer inside its windows with someone present, held by the first present participant from the rotation position its handoffs reached; a stretch nobody covers is absent.",
		authority:
			"apps/landing/src/content/docs/alerting/on-call-schedules.md (Layers, Overrides, When someone leaves); packages/domain/src/http/oncall-schedules.ts (OnCallScheduleConfig, OnCallOverride); packages/domain/src/oncall-schedules.ts (OnCallLayer.startsAt, OnCallRestriction); oncall.ts header (local times, DST gaps and repeats) and renderOnCall JSDoc (clamps).",
		limits: "Seven zones around four DST weeks; up to three layers, four overrides and two restrictions per layer.",
	},
	owns: ["src/oncall.ts#renderOnCall"],
	histories,
	resolve,
	model: (plan) => model(plan),
	reached,
	driver,
	check: renderPart("effective"),
	calibrations: [
		{
			name: "a handoff one minute late",
			law: "effective",
			history: { constructed: "handoff in a DST gap" },
			corrupt: (trace) =>
				corruptRender(trace, "effective", (shifts) =>
					Arr.map(shifts, (s, i) =>
						i === 0 && isRecord(s) && typeof s.endMs === "number"
							? { ...s, endMs: s.endMs - 60_000 }
							: s,
					),
				),
		},
	],
})

oracleProperty({
	id: "oncall-final",
	law: {
		statement:
			"For every schedule and range, renderOnCall(...).final is effective with each run of adjacent shifts of one person from one source joined into one shift.",
		authority:
			'oncall.ts OnCallRender.final: "`effective` with back-to-back shifts of the same person and source merged, for display".',
		limits: "As oncall-effective.",
	},
	owns: ["src/oncall.ts#renderOnCall"],
	histories,
	resolve,
	model: (plan) => model(plan),
	reached,
	driver,
	check: renderPart("final"),
	calibrations: [
		{
			name: "a final shift split in two",
			law: "final",
			history: { constructed: "handoff in a DST gap" },
			corrupt: (trace) => {
				const render = valueAt(trace, "render")
				if (!isRecord(render) || !Arr.isArray(render.final)) return undefined
				const [first, ...rest] = render.final
				if (!isRecord(first) || typeof first.startMs !== "number" || typeof first.endMs !== "number")
					return undefined
				const middle = Math.floor((first.startMs + first.endMs) / 2)
				const split = [{ ...first, endMs: middle }, { ...first, startMs: middle }, ...rest]
				return Arr.map(trace, (o) =>
					o.checkpoint === "render" ? { ...o, value: { ...render, final: split } } : o,
				)
			},
		},
	],
})

oracleProperty({
	id: "oncall-layers",
	law: {
		statement:
			"For every schedule and range, renderOnCall(...).layers[i] is layer i alone, without overrides or other layers: its rotation shifts after its windows, each held by the first present participant from its position, clamped as effective is.",
		authority:
			'oncall.ts OnCallRender.layers: "Each layer\'s own shifts after its restrictions, clipped to the range"; OnCallShiftsResponse.layers.',
		limits: "As oncall-effective.",
	},
	owns: ["src/oncall.ts#renderOnCall"],
	histories,
	resolve,
	model: (plan) => model(plan),
	reached,
	driver,
	check: renderPart("layers"),
	calibrations: [
		{
			name: "a layer shift given to the wrong person",
			law: "layers",
			history: { constructed: "handoff in a DST gap" },
			corrupt: (trace) =>
				corruptRender(trace, "layers", (layers) =>
					Arr.map(layers, (shifts, i) =>
						i === 0 && Arr.isArray(shifts)
							? Arr.map(shifts, (s, j) =>
									j === 0 && isRecord(s) ? { ...s, userId: "nobody" } : s,
								)
							: shifts,
					),
				),
		},
	],
})

oracleProperty({
	id: "oncall-at",
	law: {
		statement:
			"For every schedule, override set, set of people who left and instant, onCallAt names the effective shift containing the instant, with the handoffs that really start and end it, or null when nobody is on call.",
		authority:
			'oncall.ts onCallAt JSDoc: "Who is on call at `atMs`, with the bounds of the effective shift containing it: the real handoffs around it. Null is a gap"; OnCallAtResponse; who_is_on_call reads the next shift from `endsAt`.',
		limits: "Called without rangeLimitMs, as every caller does.",
	},
	owns: ["src/oncall.ts#onCallAt"],
	histories,
	resolve,
	model: (plan) => model(plan),
	reached,
	driver,
	check: (_plan, trace, expected) =>
		differs(
			"onCallAt",
			"onCallAt",
			Arr.map(
				Arr.filter(trace, (o) => o.checkpoint === "onCallAt"),
				(o) => o.value,
			),
			expected.onCallAt,
		) ?? pass,
	calibrations: [
		{
			name: "the long override's own end",
			law: "onCallAt",
			history: { constructed: "override cut past the lookaround" },
			corrupt: (trace, plan) =>
				Arr.map(trace, (o) => {
					const value = o.value
					if (
						o.checkpoint !== "onCallAt" ||
						typeof value !== "object" ||
						value === null ||
						!("shift" in value)
					)
						return o
					const shift = value.shift
					if (
						typeof shift !== "object" ||
						shift === null ||
						!("userId" in shift) ||
						shift.userId !== "ben"
					)
						return o
					const own = plan.schedule.overrides[0]
					return own === undefined
						? o
						: { ...o, value: { ...value, shift: { ...shift, endMs: own.endsAt } } }
				}),
		},
	],
})

// ---- uncoveredIntervals ----

interface GapHistory {
	readonly intervals: ReadonlyArray<readonly [number, number]>
	readonly from: number
	readonly span: number
}
const gapArbitrary: fc.Arbitrary<GapHistory> = fc.record({
	intervals: fc.array(fc.tuple(fc.integer({ min: -20, max: 60 }), fc.integer({ min: -20, max: 60 })), {
		maxLength: 6,
	}),
	from: fc.integer({ min: -10, max: 30 }),
	span: fc.integer({ min: -5, max: 40 }),
})
const gapPlan = (h: GapHistory) => ({
	intervals: Arr.map(h.intervals, ([a, b]) => ({ startMs: a * HOUR_MS, endMs: b * HOUR_MS })),
	fromMs: h.from * HOUR_MS,
	toMs: (h.from + h.span) * HOUR_MS,
})

oracleProperty({
	id: "oncall-gaps",
	// uncoveredIntervals returns early on an empty range and skips intervals it cannot cover.
	work: { ratio: 1 },
	law: {
		statement:
			"For every list of intervals (in any order, overlapping, empty or outside the range) and every range, uncoveredIntervals returns the stretches of [from, to) that no interval covers, each maximal, in order; nothing when to <= from.",
		authority:
			'oncall.ts uncoveredIntervals JSDoc: "The stretches of [fromMs, toMs) that no shift covers"; docs, Gaps.',
		limits: "Whole-hour bounds.",
	},
	owns: ["src/oncall.ts#uncoveredIntervals"],
	histories: {
		arbitrary: gapArbitrary,
		runs: 200,
		fixedSeeds: [1],
		states: ["covered", "uncovered", "empty range"],
		constructed: [
			{
				name: "covered",
				enters: ["covered"],
				build: (h: GapHistory): GapHistory => ({
					...h,
					intervals: [[-20, 60], ...h.intervals.slice(0, 5)],
					from: 0,
					span: 30,
				}),
			},
			{
				name: "uncovered",
				enters: ["uncovered"],
				build: (h: GapHistory): GapHistory => ({ ...h, intervals: [], span: 5 }),
			},
			{
				name: "empty range",
				enters: ["empty range"],
				build: (h: GapHistory): GapHistory => ({ ...h, span: 0 }),
			},
		],
	},
	resolve: gapPlan,
	model: (plan) => expectedGaps(plan.intervals, plan.fromMs, plan.toMs),
	reached: (plan, _trace, expected) => [
		...(plan.toMs <= plan.fromMs ? ["empty range"] : []),
		...(plan.toMs > plan.fromMs && expected.length === 0 ? ["covered"] : []),
		...(expected.length > 0 ? ["uncovered"] : []),
	],
	driver: (plan, observe) => {
		try {
			observe(
				"gaps",
				Arr.map(uncoveredIntervals(plan.intervals, plan.fromMs, plan.toMs), (g) => ({
					startMs: g.startMs,
					endMs: g.endMs,
				})),
			)
		} catch (error) {
			observe("gaps", errorData(error))
		}
	},
	check: (_plan, trace, expected) => differs("gaps", "gaps", valueAt(trace, "gaps"), expected) ?? pass,
	calibrations: [
		{
			name: "a gap one hour short",
			law: "gaps",
			history: { constructed: "uncovered" },
			corrupt: (trace) =>
				Arr.map(trace, (o) =>
					o.checkpoint === "gaps" && Arr.isArray(o.value)
						? {
								...o,
								value: Arr.map(o.value, (g) =>
									isRecord(g) && typeof g.endMs === "number"
										? { ...g, endMs: g.endMs - HOUR_MS }
										: g,
								),
							}
						: o,
				),
		},
	],
})

/** The trace with one part of the render observation replaced; undefined when the render threw. */
function corruptRender<T>(
	trace: ReadonlyArray<Observation>,
	part: "effective" | "layers",
	change: (value: ReadonlyArray<unknown>) => T,
): ReadonlyArray<Observation> | undefined {
	const render = valueAt(trace, "render")
	if (!isRecord(render) || !(part in render)) return undefined
	const value = render[part]
	if (!Arr.isArray(value)) return undefined
	return Arr.map(trace, (o) =>
		o.checkpoint === "render" ? { ...o, value: { ...render, [part]: change(value) } } : o,
	)
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null
