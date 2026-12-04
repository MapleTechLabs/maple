// The on-call oracle's model (`oncall.effect-oracle.test.ts`): who the schedule's own rules put on call,
// computed with `Intl` wall clocks and plain loops. It imports no production code, so it shares no
// time zone or layering logic with `oncall.ts`.

import { Array as Arr, Result, String as Str } from "effect"

export interface ModelRestriction {
	readonly weekdays: ReadonlyArray<string>
	readonly startTime: string
	readonly endTime: string
}

export type ModelRotation =
	| { readonly kind: "daily"; readonly handoffTime: string }
	| { readonly kind: "weekly"; readonly handoffWeekday: string; readonly handoffTime: string }
	| { readonly kind: "custom"; readonly lengthHours: number }

export interface ModelLayer {
	readonly participants: ReadonlyArray<string>
	readonly rotation: ModelRotation
	readonly startsAt: number
	readonly restrictions: ReadonlyArray<ModelRestriction>
}

export interface ModelOverride {
	readonly id: string
	readonly userId: string
	readonly startsAt: number
	readonly endsAt: number
	readonly createdAt: number
}

export interface ModelSchedule {
	readonly timeZone: string
	readonly layers: ReadonlyArray<ModelLayer>
	readonly overrides: ReadonlyArray<ModelOverride>
	readonly absent: ReadonlyArray<string>
}

export type ModelSource =
	| { readonly kind: "override"; readonly overrideId: string }
	| { readonly kind: "layer"; readonly layerIndex: number }

export interface ModelShift {
	readonly userId: string
	readonly startMs: number
	readonly endMs: number
	readonly source: ModelSource
}

export const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000
const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
/** `renderOnCall` JSDoc: "Render ranges are clamped to this length past `fromMs`." */
export const RENDER_RANGE_MS = 90 * DAY_MS
/** `renderOnCall` JSDoc: "Each layer yields at most this many rotation shifts per render; later ones are dropped." */
export const SHIFTS_PER_LAYER = 5_000

// ---- wall clock, from Intl alone ----

/** Whether the runtime resolves the zone name. */
export const isKnownZone = (zone: string): boolean =>
	Result.isSuccess(Result.try(() => new Intl.DateTimeFormat("en-US", { timeZone: zone })))

const formatters = new Map<string, Intl.DateTimeFormat>()
const formatter = (zone: string): Intl.DateTimeFormat => {
	const known = formatters.get(zone)
	if (known !== undefined) return known
	const made = new Intl.DateTimeFormat("en-US", {
		// `resolveZone` in oncall.ts: an unknown zone (only undecoded input carries one) reads as UTC.
		timeZone: isKnownZone(zone) ? zone : "UTC",
		hourCycle: "h23",
		year: "numeric",
		month: "numeric",
		day: "numeric",
		hour: "numeric",
		minute: "numeric",
		second: "numeric",
	})
	formatters.set(zone, made)
	return made
}

/** Local civil fields of an instant: [civil day since 1970-01-01, hour, minute, second]. */
const localFields = (zone: string, ms: number): readonly [number, number, number, number] => {
	const fields = new Map<string, number>()
	for (const part of formatter(zone).formatToParts(new Date(ms))) fields.set(part.type, Number(part.value))
	const field = (name: string) => fields.get(name) ?? 0
	const day = Math.floor(Date.UTC(field("year"), field("month") - 1, field("day")) / DAY_MS)
	return [day, field("hour"), field("minute"), field("second")]
}

const offsetAt = (zone: string, ms: number): number => {
	const whole = Math.floor(ms / 1000) * 1000
	const [day, hour, minute, second] = localFields(zone, whole)
	return day * DAY_MS + hour * HOUR_MS + minute * MINUTE_MS + second * 1000 - whole
}

/** The civil day an instant falls on in the zone. */
export const localDay = (zone: string, ms: number): number => localFields(zone, ms)[0]

/** Civil days count from 1970-01-01, a Thursday. */
export const weekdayOf = (day: number): string => WEEKDAYS[(((day + 3) % 7) + 7) % 7] ?? "mon"

const wallCache = new Map<string, number>()
/**
 * The instant of a local wall time on a civil day (the file header of `oncall.ts`): a time
 * repeated by a fall-back resolves to its first occurrence, and a time skipped by a spring-forward
 * moves forward by the gap, so it reads with the offset in force before the gap.
 */
export const wallTime = (zone: string, day: number, time: string): number => {
	const key = `${zone}|${day}|${time}`
	const known = wallCache.get(key)
	if (known !== undefined) return known
	const hour = Number(Str.slice(time, 0, 2))
	const minute = Number(Str.slice(time, 3, 5))
	const naive = day * DAY_MS + hour * HOUR_MS + minute * MINUTE_MS
	// Every offset in force within 36 hours: zones change at most once in that span.
	const offsets = [...new Set(Arr.map([-36, -12, 0, 12, 36], (h) => offsetAt(zone, naive + h * HOUR_MS)))]
	const exact = Arr.filter(
		Arr.map(offsets, (offset) => naive - offset),
		(ms) => {
			const [d, h, m, s] = localFields(zone, ms)
			return d === day && h === hour && m === minute && s === 0
		},
	)
	const resolved = exact.length > 0 ? Math.min(...exact) : naive - Math.min(...offsets)
	wallCache.set(key, resolved)
	return resolved
}

// ---- one layer ----

interface LayerView {
	/** Every instant in [lo, hi] where this layer's answer can change. */
	readonly changes: ReadonlyArray<number>
	/** The rotation shift containing `ms`; 0 is the one containing `startsAt`. */
	readonly shiftAt: (ms: number) => number
	/** Inside one of the layer's restriction windows, or always when it has none. */
	readonly activeAt: (ms: number) => boolean
}

const layerView = (zone: string, layer: ModelLayer, lo: number, hi: number): LayerView => {
	const rotation = layer.rotation
	const firstDay = localDay(zone, Math.min(lo, layer.startsAt)) - 8
	const lastDay = localDay(zone, hi) + 8
	const days: Array<number> = []
	for (let day = firstDay; day <= lastDay; day++) days.push(day)

	// Handoffs after the anchor; the shift index counts them (the domain schema: "participant 0
	// holds the shift containing this instant").
	const handoffs: Array<number> =
		rotation.kind === "custom"
			? []
			: Arr.filter(
					Arr.map(
						Arr.filter(
							days,
							(day) => rotation.kind === "daily" || weekdayOf(day) === rotation.handoffWeekday,
						),
						(day) => wallTime(zone, day, rotation.handoffTime),
					),
					(ms) => ms > layer.startsAt,
				)
	const lengthMs = rotation.kind === "custom" ? rotation.lengthHours * HOUR_MS : 0
	const shiftAt = (ms: number): number =>
		rotation.kind === "custom"
			? Math.floor((ms - layer.startsAt) / lengthMs)
			: Arr.filter(handoffs, (handoff) => handoff <= ms).length
	const customHandoffs: Array<number> = []
	if (rotation.kind === "custom")
		for (
			let k = Math.max(0, Math.floor((lo - layer.startsAt) / lengthMs));
			layer.startsAt + k * lengthMs <= hi;
			k++
		)
			customHandoffs.push(layer.startsAt + k * lengthMs)

	// A window `endTime <= startTime` crosses midnight into the next day (the domain schema).
	const windows = Arr.flatMap(layer.restrictions, (restriction) =>
		Arr.map(
			Arr.filter(days, (day) => restriction.weekdays.includes(weekdayOf(day))),
			(day) => ({
				startMs: wallTime(zone, day, restriction.startTime),
				endMs: wallTime(
					zone,
					restriction.endTime <= restriction.startTime ? day + 1 : day,
					restriction.endTime,
				),
			}),
		),
	)
	const activeAt = (ms: number): boolean =>
		layer.restrictions.length === 0 || Arr.some(windows, (w) => w.startMs <= ms && ms < w.endMs)

	const changes = Arr.filter(
		[
			layer.startsAt,
			...handoffs,
			...customHandoffs,
			...Arr.flatMap(windows, (w) => [w.startMs, w.endMs]),
		],
		(ms) => ms >= lo && ms <= hi,
	)
	return { changes, shiftAt, activeAt }
}

// ---- the schedule ----

interface Winner {
	readonly userId: string
	readonly source: ModelSource
	/** The underlying shift: one override, or one rotation shift of one layer. */
	readonly key: string
}

interface ScheduleView {
	readonly changes: ReadonlyArray<number>
	readonly winnerAt: (ms: number) => Winner | null
}

/**
 * Who is on call, by the docs' rules ("On-call schedules"): an override "puts one person on call
 * for a time range, over every layer", and "when two overrides overlap, the one made last wins"
 * (ties: the larger id, `OnCallOverride`'s order); otherwise "later layers sit on top of earlier
 * ones wherever they have someone on call". A rotation shift whose person left passes "to the next
 * person in the rotation order who is still in the organization"; overrides of people who left
 * are ignored. `capFrom` is where a render starts counting its SHIFTS_PER_LAYER rotation shifts.
 */
const scheduleView = (
	schedule: ModelSchedule,
	layerIndexes: ReadonlyArray<number>,
	withOverrides: boolean,
	lo: number,
	hi: number,
	capFrom: number,
): ScheduleView => {
	const present = (userId: string) => !schedule.absent.includes(userId)
	const overrides = withOverrides
		? Arr.filter(schedule.overrides, (o) => present(o.userId) && o.endsAt > o.startsAt)
		: []
	const layers = Arr.flatMap(layerIndexes, (index) => {
		const layer = schedule.layers[index]
		if (layer === undefined) return []
		const view = layerView(schedule.timeZone, layer, lo, hi)
		return [{ index, layer, view, firstShift: view.shiftAt(Math.max(capFrom, layer.startsAt)) }]
	})
	const winnerAt = (ms: number): Winner | null => {
		const covering = Arr.filter(overrides, (o) => o.startsAt <= ms && ms < o.endsAt)
		const newest = Arr.reduce<ModelOverride, ModelOverride | null>(covering, null, (best, o) =>
			best === null ||
			o.createdAt > best.createdAt ||
			(o.createdAt === best.createdAt && o.id > best.id)
				? o
				: best,
		)
		if (newest !== null)
			return {
				userId: newest.userId,
				source: { kind: "override", overrideId: newest.id },
				key: `override ${newest.id}`,
			}
		for (const { index, layer, view, firstShift } of [...layers].reverse()) {
			if (ms < layer.startsAt || !view.activeAt(ms)) continue
			const shift = view.shiftAt(ms)
			if (shift - firstShift >= SHIFTS_PER_LAYER) continue
			const count = layer.participants.length
			for (let offset = 0; offset < count; offset++) {
				const userId = layer.participants[(((shift + offset) % count) + count) % count]
				if (userId !== undefined && present(userId))
					return {
						userId,
						source: { kind: "layer", layerIndex: index },
						key: `layer ${index} shift ${shift}`,
					}
			}
		}
		return null
	}
	const changes = [
		...Arr.flatMap(layers, ({ view }) => view.changes),
		...Arr.filter(
			Arr.flatMap(overrides, (o) => [o.startsAt, o.endsAt]),
			(ms) => ms >= lo && ms <= hi,
		),
	]
	return { changes, winnerAt }
}

/** [lo, hi) cut at every change, each stretch named by its winner, stretches of one shift joined. */
const partition = (view: ScheduleView, lo: number, hi: number): Array<ModelShift> => {
	const cuts = [...new Set([lo, hi, ...Arr.filter(view.changes, (ms) => ms > lo && ms < hi)])].sort(
		(a, b) => a - b,
	)
	const out: Array<ModelShift & { key: string }> = []
	for (let i = 0; i + 1 < cuts.length; i++) {
		const startMs = cuts[i] ?? lo
		const endMs = cuts[i + 1] ?? hi
		const winner = view.winnerAt(startMs)
		if (winner === null) continue
		const last = out[out.length - 1]
		if (last !== undefined && last.endMs === startMs && last.key === winner.key)
			out[out.length - 1] = { ...last, endMs }
		else out.push({ userId: winner.userId, startMs, endMs, source: winner.source, key: winner.key })
	}
	return Arr.map(out, ({ userId, startMs, endMs, source }) => ({ userId, startMs, endMs, source }))
}

const allLayers = (schedule: ModelSchedule) => Arr.map(schedule.layers, (_, index) => index)

export interface ExpectedRender {
	readonly layers: ReadonlyArray<ReadonlyArray<ModelShift>>
	readonly effective: ReadonlyArray<ModelShift>
	readonly final: ReadonlyArray<ModelShift>
}

/** What `renderOnCall(schedule, from, to, { rangeLimitMs })` owes. */
export const expectedRender = (
	schedule: ModelSchedule,
	fromMs: number,
	toMs: number,
	rangeLimitMs: number | undefined,
): ExpectedRender => {
	const hi = Math.min(toMs, fromMs + (rangeLimitMs ?? RENDER_RANGE_MS))
	if (hi <= fromMs) return { layers: Arr.map(schedule.layers, () => []), effective: [], final: [] }
	const effective = partition(
		scheduleView(schedule, allLayers(schedule), true, fromMs, hi, fromMs),
		fromMs,
		hi,
	)
	// Back-to-back shifts of one person from one source read as one, for display.
	const final: Array<ModelShift> = []
	for (const shift of effective) {
		const last = final[final.length - 1]
		const sameSource =
			last !== undefined &&
			(last.source.kind === "override"
				? shift.source.kind === "override" && shift.source.overrideId === last.source.overrideId
				: shift.source.kind === "layer" && shift.source.layerIndex === last.source.layerIndex)
		if (last !== undefined && sameSource && last.endMs === shift.startMs && last.userId === shift.userId)
			final[final.length - 1] = { ...last, endMs: shift.endMs }
		else final.push(shift)
	}
	const layers = Arr.map(schedule.layers, (_, index) =>
		partition(scheduleView(schedule, [index], false, fromMs, hi, fromMs), fromMs, hi),
	)
	return { layers, effective, final }
}

/**
 * What `onCallAt(schedule, atMs)` owes: the effective shift containing the instant, with its real
 * handoffs. An override lasts at most 90 days and a rotation shift at most 14, so a shift
 * containing `atMs` lies inside `atMs` ± 91 days.
 */
export const expectedOnCallAt = (schedule: ModelSchedule, atMs: number): ModelShift | null => {
	const lo = atMs - 91 * DAY_MS
	const hi = atMs + 91 * DAY_MS
	const view = scheduleView(schedule, allLayers(schedule), true, lo, hi, lo)
	const winner = view.winnerAt(atMs)
	if (winner === null) return null
	const cuts = [...new Set(view.changes)].sort((a, b) => a - b)
	// Walk out from the instant while the same underlying shift holds.
	let startMs = lo
	for (const cut of [...cuts].reverse()) {
		if (cut > atMs) continue
		if (view.winnerAt(cut - 1)?.key !== winner.key) {
			startMs = cut
			break
		}
	}
	let endMs = atMs
	for (const cut of cuts) {
		if (cut <= atMs) continue
		endMs = cut
		if (view.winnerAt(cut)?.key !== winner.key) break
	}
	return { userId: winner.userId, startMs, endMs, source: winner.source }
}

/** The stretches of [fromMs, toMs) that no interval covers. */
export const expectedGaps = (
	intervals: ReadonlyArray<{ readonly startMs: number; readonly endMs: number }>,
	fromMs: number,
	toMs: number,
): Array<{ startMs: number; endMs: number }> => {
	if (toMs <= fromMs) return []
	const cuts = [
		...new Set([
			fromMs,
			toMs,
			...Arr.filter(
				Arr.flatMap(intervals, (i) => [i.startMs, i.endMs]),
				(ms) => ms > fromMs && ms < toMs,
			),
		]),
	].sort((a, b) => a - b)
	const gaps: Array<{ startMs: number; endMs: number }> = []
	for (let i = 0; i + 1 < cuts.length; i++) {
		const startMs = cuts[i] ?? fromMs
		const endMs = cuts[i + 1] ?? toMs
		if (Arr.some(intervals, (iv) => iv.startMs <= startMs && startMs < iv.endMs)) continue
		const last = gaps[gaps.length - 1]
		if (last !== undefined && last.endMs === startMs)
			gaps[gaps.length - 1] = { startMs: last.startMs, endMs }
		else gaps.push({ startMs, endMs })
	}
	return gaps
}

/** A wall time the zone skips on that day (a spring-forward gap). */
export const isSkippedWallTime = (zone: string, day: number, time: string): boolean => {
	const [d, h, m] = localFields(zone, wallTime(zone, day, time))
	return d !== day || h !== Number(Str.slice(time, 0, 2)) || m !== Number(Str.slice(time, 3, 5))
}

/** A wall time the zone shows twice on that day (a fall-back overlap). */
export const isRepeatedWallTime = (zone: string, day: number, time: string): boolean => {
	const first = wallTime(zone, day, time)
	const later = [...Arr.map([1, 2], (h) => first + (h * HOUR_MS) / 2), first + HOUR_MS, first + 2 * HOUR_MS]
	const [d, h, m] = localFields(zone, first)
	return Arr.some(later, (ms) => {
		const [d2, h2, m2, s2] = localFields(zone, ms)
		return d2 === d && h2 === h && m2 === m && s2 === 0
	})
}
