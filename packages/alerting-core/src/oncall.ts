import { Number as Num, Array as Arr, DateTime, Option, Order, String as Str } from "effect"
import { ONCALL_LOOKAROUND_MS } from "@maple/domain/http/oncall-schedules"
import type {
	OnCallLayer,
	OnCallOverride,
	OnCallRestriction,
	OnCallRotation,
	OnCallScheduleConfig,
	OnCallWeekday,
} from "@maple/domain/http/oncall-schedules"
import type { OnCallOverrideId, UserId } from "@maple/primitives"

// Pure on-call resolution. Handoffs and restrictions are local wall-clock times in the
// schedule's zone. A local time inside a DST gap moves forward by the gap (02:30 becomes
// 03:30); a repeated local time resolves to its first occurrence (Temporal "compatible").

/** Render ranges are clamped to this length past `fromMs`. */
export const MAX_ONCALL_RENDER_RANGE_MS = Num.multiply(90, 86_400_000)
/** Each layer yields at most this many rotation shifts per render; later ones are dropped. */
export const MAX_ONCALL_SHIFTS_PER_LAYER = 5_000
/** `onCallAt` resolves within this distance of the instant, so its bounds are clamped to it. */
export { ONCALL_LOOKAROUND_MS }

export type OnCallSource =
	| { readonly kind: "override"; readonly overrideId: OnCallOverrideId }
	| { readonly kind: "layer"; readonly layerIndex: number }

export interface OnCallShift {
	readonly userId: UserId
	readonly startMs: number
	readonly endMs: number
	readonly source: OnCallSource
}

export interface OnCallRender {
	/** Each layer's own shifts after its restrictions, clipped to the range. */
	readonly layers: ReadonlyArray<ReadonlyArray<OnCallShift>>
	/** The effective schedule after layering and overrides, split at every handoff. */
	readonly effective: ReadonlyArray<OnCallShift>
	/** `effective` with back-to-back shifts of the same person and source merged, for display. */
	readonly final: ReadonlyArray<OnCallShift>
}

export interface Interval {
	readonly startMs: number
	readonly endMs: number
}

export interface OnCallOptions {
	/**
	 * False for someone who can no longer be paged (they left the org). Their rotation shifts
	 * pass to the next participant who can, and their overrides are ignored. Default: everyone.
	 */
	readonly isPresent?: (userId: UserId) => boolean
	/**
	 * The longest range rendered, for a caller that sets its own bounds and needs more than
	 * MAX_ONCALL_RENDER_RANGE_MS. Each layer is still capped at MAX_ONCALL_SHIFTS_PER_LAYER shifts.
	 */
	readonly rangeLimitMs?: number
}

const everyonePresent = (): boolean => true

/** A shift clipped to the render range, with the unclipped bounds of the shift it came from. */
interface Piece extends OnCallShift {
	readonly full: Interval
}

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000

const WEEKDAYS: ReadonlyArray<OnCallWeekday> = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
const weekdayIndex = (weekday: OnCallWeekday): number =>
	Arr.findFirstIndex(WEEKDAYS, (d) => d === weekday).pipe(Option.getOrElse(() => 0))

const mod = (n: number, m: number): number => Num.remainder(Num.sum(Num.remainder(n, m), m), m)

// Civil days are counted from 1970-01-01 (a Thursday), independent of any zone.
const weekdayOfDay = (day: number): number => mod(Num.sum(day, 3), 7)

const parseLocalTime = (time: string) => ({
	hour: Number(Str.slice(0, 2)(time)),
	minute: Number(Str.slice(3, 5)(time)),
})

const localDayOf = (zone: DateTime.TimeZone, ms: number): number => {
	const parts = DateTime.toParts(DateTime.makeZonedUnsafe(ms, { timeZone: zone }))
	return Math.floor(Num.divideUnsafe(Date.UTC(parts.year, Num.decrement(parts.month), parts.day), DAY_MS))
}

/** The instant of a local wall-clock time on a civil day. */
const localTimeOnDay = (zone: DateTime.TimeZone, day: number, time: string): number => {
	const civil = DateTime.toPartsUtc(DateTime.makeUnsafe(Num.multiply(day, DAY_MS)))
	const { hour, minute } = parseLocalTime(time)
	return DateTime.makeZoned(
		{ year: civil.year, month: civil.month, day: civil.day, hour, minute },
		{ timeZone: zone, adjustForTimeZone: true, disambiguation: "compatible" },
	).pipe(
		Option.map(DateTime.toEpochMillis),
		Option.getOrElse(() =>
			Num.sum(
				Num.sum(Num.multiply(day, DAY_MS), Num.multiply(hour, HOUR_MS)),
				Num.multiply(minute, 60_000),
			),
		),
	)
}

interface RotationClock {
	/** Index of the rotation shift containing `ms` (0 is the shift containing the anchor). */
	readonly indexAt: (ms: number) => number
	readonly bounds: (index: number) => Interval
}

const rotationClock = (
	zone: DateTime.TimeZone,
	rotation: OnCallRotation,
	anchorMs: number,
): RotationClock => {
	if (rotation.kind === "custom") {
		const lengthMs = Num.multiply(rotation.lengthHours, HOUR_MS)
		return {
			indexAt: (ms) => Math.floor(Num.divideUnsafe(Num.subtract(ms, anchorMs), lengthMs)),
			bounds: (index) => ({
				startMs: Num.sum(anchorMs, Num.multiply(index, lengthMs)),
				endMs: Num.sum(anchorMs, Num.multiply(Num.increment(index), lengthMs)),
			}),
		}
	}
	const step = rotation.kind === "daily" ? 1 : 7
	const weekdayOffset = (day: number) =>
		rotation.kind === "daily"
			? 0
			: mod(Num.subtract(weekdayOfDay(day), weekdayIndex(rotation.handoffWeekday)), 7)
	const handoffDayAt = (ms: number): number => {
		const day = localDayOf(zone, ms)
		const candidate = Num.subtract(day, weekdayOffset(day))
		if (localTimeOnDay(zone, candidate, rotation.handoffTime) <= ms) return candidate
		const previous = Num.subtract(candidate, step)
		// A date-line jump can skip yesterday entirely. Its compatible handoff
		// then falls today too, so before that handoff the prior shift still owns ms.
		return step === 1 && localTimeOnDay(zone, previous, rotation.handoffTime) > ms
			? Num.decrement(previous)
			: previous
	}
	const anchorDay = handoffDayAt(anchorMs)
	return {
		indexAt: (ms) => Num.round(Num.divideUnsafe(Num.subtract(handoffDayAt(ms), anchorDay), step), 0),
		bounds: (index) => ({
			startMs: localTimeOnDay(
				zone,
				Num.sum(anchorDay, Num.multiply(index, step)),
				rotation.handoffTime,
			),
			endMs: localTimeOnDay(
				zone,
				Num.sum(anchorDay, Num.multiply(Num.increment(index), step)),
				rotation.handoffTime,
			),
		}),
	}
}

const byStart = Order.mapInput(Order.Number, (interval: Interval) => interval.startMs)

const mergeIntervals = (intervals: ReadonlyArray<Interval>): Array<Interval> =>
	Arr.reduce(Arr.sort(intervals, byStart), Arr.empty<Interval>(), (acc, next) => {
		const last = acc[Num.decrement(acc.length)]
		// Accumulators are local to the fold, so in-place updates keep it linear.
		if (last !== undefined && next.startMs <= last.endMs) {
			acc[Num.decrement(acc.length)] = {
				startMs: last.startMs,
				endMs: Num.ReducerMax.combine(last.endMs, next.endMs),
			}
		} else {
			acc.push(next)
		}
		return acc
	})

/** Active windows of a layer's restrictions overlapping [fromMs, toMs). */
const restrictionWindows = (
	zone: DateTime.TimeZone,
	restrictions: ReadonlyArray<OnCallRestriction>,
	fromMs: number,
	toMs: number,
): Array<Interval> => {
	// An overnight window can start two civil dates earlier when a date-line
	// change moves its end from a skipped day into the first day of the range.
	const days = Arr.range(Num.subtract(localDayOf(zone, fromMs), 2), localDayOf(zone, toMs))
	const raw = Arr.flatMap(days, (day) =>
		Arr.flatMap(restrictions, (restriction) => {
			const weekday = WEEKDAYS[weekdayOfDay(day)]
			if (!Arr.some(restriction.weekdays, (d) => d === weekday)) return []
			const crossesMidnight = restriction.endTime <= restriction.startTime
			// A window a DST gap empties (or inverts) yields no piece when clipped, and has no
			// length to join two others, so it is kept rather than filtered.
			return [
				{
					startMs: localTimeOnDay(zone, day, restriction.startTime),
					endMs: localTimeOnDay(
						zone,
						crossesMidnight ? Num.increment(day) : day,
						restriction.endTime,
					),
				},
			]
		}),
	)
	return Arr.filter(mergeIntervals(raw), (w) => w.endMs > fromMs && w.startMs < toMs)
}

const clip = (interval: Interval, fromMs: number, toMs: number): Option.Option<Interval> => {
	const startMs = Num.ReducerMax.combine(interval.startMs, fromMs)
	const endMs = Num.ReducerMin.combine(interval.endMs, toMs)
	return endMs > startMs ? Option.some({ startMs, endMs }) : Option.none()
}

const layerShifts = (
	zone: DateTime.TimeZone,
	layer: OnCallLayer,
	layerIndex: number,
	fromMs: number,
	toMs: number,
	isPresent: (userId: UserId) => boolean,
): Array<Piece> => {
	const startMs = Num.ReducerMax.combine(fromMs, layer.startsAt)
	if (startMs >= toMs) return []
	const clock = rotationClock(zone, layer.rotation, layer.startsAt)
	const first = clock.indexAt(startMs)
	const count = Num.ReducerMin.combine(
		Num.increment(Num.subtract(clock.indexAt(Num.decrement(toMs)), first)),
		MAX_ONCALL_SHIFTS_PER_LAYER,
	)
	const source: OnCallSource = { kind: "layer", layerIndex }
	// The shift's own person, else the next in rotation order who can be paged; none leaves a gap.
	const participantFor = (index: number): Option.Option<UserId> =>
		Arr.findFirst(
			Arr.makeBy(layer.participants.length, (offset) =>
				mod(Num.sum(index, offset), layer.participants.length),
			),
			(position) =>
				Option.filter(Option.fromNullishOr(layer.participants[position]), (userId) =>
					isPresent(userId),
				),
		)
	const rotationShifts = Arr.flatMap(
		Arr.makeBy(Num.ReducerMax.combine(count, 1), (i) => Num.sum(first, i)),
		(index) => {
			const bounds = clock.bounds(index)
			const full = {
				startMs: Num.ReducerMax.combine(bounds.startMs, layer.startsAt),
				endMs: bounds.endMs,
			}
			return Option.all([clip(full, startMs, toMs), participantFor(index)]).pipe(
				Option.map(([interval, userId]) => ({ ...interval, full, userId, source })),
				Option.toArray,
			)
		},
	)
	const restrictions = layer.restrictions ?? []
	if (!Arr.isReadonlyArrayNonEmpty(restrictions)) return rotationShifts
	const windows = restrictionWindows(zone, restrictions, startMs, toMs)
	return Arr.flatMap(rotationShifts, (shift) =>
		Arr.flatMap(windows, (window) =>
			clip(window, shift.startMs, shift.endMs).pipe(
				Option.map((piece) => ({
					...shift,
					...piece,
					full: Option.getOrElse(clip(window, shift.full.startMs, shift.full.endMs), () => piece),
				})),
				Option.toArray,
			),
		),
	)
}

/** Binary search over sorted, disjoint shifts. */
const shiftCovering = <S extends OnCallShift>(
	shifts: ReadonlyArray<S>,
	ms: number,
	lo = 0,
	hi = Num.decrement(shifts.length),
): Option.Option<S> => {
	if (lo > hi) return Option.none()
	const mid = Math.floor(Num.divideUnsafe(Num.sum(lo, hi), 2))
	return Option.flatMap(Arr.get(shifts, mid), (shift) =>
		ms < shift.startMs
			? shiftCovering(shifts, ms, lo, Num.decrement(mid))
			: ms >= shift.endMs
				? shiftCovering(shifts, ms, Num.increment(mid), hi)
				: Option.some(shift),
	)
}

// Most recently created wins; the id breaks ties so the choice is deterministic.
const overrideOrder = Order.combine(
	Order.mapInput(Order.Number, (o: OnCallOverride) => o.createdAt),
	Order.mapInput(Order.String, (o: OnCallOverride) => o.id),
)

const sameSource = (a: OnCallSource, b: OnCallSource): boolean =>
	a.kind === "override"
		? b.kind === "override" && a.overrideId === b.overrideId
		: b.kind === "layer" && a.layerIndex === b.layerIndex

// The same underlying shift: one override, or one rotation shift's piece of a layer. Within one
// source no two shifts or window pieces start together, so the start names the shift.
const samePiece = (a: Piece, b: Piece): boolean =>
	sameSource(a.source, b.source) && a.full.startMs === b.full.startMs

const toShift = ({ userId, startMs, endMs, source }: Piece): OnCallShift => ({
	userId,
	startMs,
	endMs,
	source,
})

const resolveZone = (config: OnCallScheduleConfig): DateTime.TimeZone =>
	// A decoded config always names a valid zone; UTC only guards undecoded input.
	Option.getOrElse(DateTime.zoneMakeNamed(config.timeZone), () => DateTime.zoneMakeOffset(0))

/**
 * Render each layer and the effective schedule over [fromMs, toMs). The range is clamped
 * to MAX_ONCALL_RENDER_RANGE_MS and each layer to MAX_ONCALL_SHIFTS_PER_LAYER shifts.
 */
export const renderOnCall = (
	config: OnCallScheduleConfig,
	overrides: ReadonlyArray<OnCallOverride>,
	fromMs: number,
	toMs: number,
	options: OnCallOptions = {},
): OnCallRender => {
	const { layers, effective } = renderPieces(config, overrides, fromMs, toMs, options)
	const shifts = Arr.map(effective, toShift)
	const final = Arr.reduce(shifts, Arr.empty<OnCallShift>(), (acc, shift) => {
		const last = acc[Num.decrement(acc.length)]
		if (
			last !== undefined &&
			last.endMs === shift.startMs &&
			last.userId === shift.userId &&
			sameSource(last.source, shift.source)
		) {
			acc[Num.decrement(acc.length)] = { ...last, endMs: shift.endMs }
		} else {
			acc.push(shift)
		}
		return acc
	})
	return { layers: Arr.map(layers, (layer) => Arr.map(layer, toShift)), effective: shifts, final }
}

const renderPieces = (
	config: OnCallScheduleConfig,
	overrides: ReadonlyArray<OnCallOverride>,
	fromMs: number,
	toMs: number,
	options: OnCallOptions,
): { readonly layers: ReadonlyArray<ReadonlyArray<Piece>>; readonly effective: Array<Piece> } => {
	const endMs = Num.ReducerMin.combine(
		toMs,
		Num.sum(fromMs, options.rangeLimitMs ?? MAX_ONCALL_RENDER_RANGE_MS),
	)
	if (endMs <= fromMs) return { layers: Arr.map(config.layers, () => []), effective: [] }
	const zone = resolveZone(config)
	const isPresent = options.isPresent ?? everyonePresent
	const layers = Arr.map(config.layers, (layer, index) =>
		layerShifts(zone, layer, index, fromMs, endMs, isPresent),
	)
	const activeOverrides = Arr.filter(
		overrides,
		// An override no longer than zero only adds a cut that merges back, so it needs no filter.
		(o) => o.endsAt > fromMs && o.startsAt < endMs && isPresent(o.userId),
	)

	// Every boundary in play, so the winner is constant on each elementary segment. Shifts and
	// overrides are clipped to the range, so its own ends would only add segments nobody covers.
	const boundaries = Arr.dedupeAdjacent(
		Arr.sort(
			Arr.flatten([
				Arr.flatMap(Arr.flatten(layers), (s) => [s.startMs, s.endMs]),
				Arr.flatMap(activeOverrides, (o) => [
					Num.ReducerMax.combine(o.startsAt, fromMs),
					Num.ReducerMin.combine(o.endsAt, endMs),
				]),
			]),
			Order.Number,
		),
	)
	const segments = Arr.zipWith(
		Arr.dropRight(boundaries, 1),
		Arr.drop(boundaries, 1),
		(startMs, segEnd) => ({
			startMs,
			endMs: segEnd,
		}),
	)

	const winnerAt = (ms: number): Option.Option<Piece> => {
		const covering = Arr.filter(activeOverrides, (o) => o.startsAt <= ms && ms < o.endsAt)
		if (Arr.isArrayNonEmpty(covering)) {
			const winner = Arr.max(covering, overrideOrder)
			const full = { startMs: winner.startsAt, endMs: winner.endsAt }
			return Option.some({
				...full,
				full,
				userId: winner.userId,
				source: { kind: "override", overrideId: winner.id },
			})
		}
		return Arr.findFirst(Arr.reverse(layers), (shifts) => shiftCovering(shifts, ms))
	}

	// Segments merge only within one underlying shift, so every rotation handoff stays a bound.
	const effective = Arr.reduce(segments, Arr.empty<Piece>(), (acc, segment) =>
		Option.match(winnerAt(segment.startMs), {
			onNone: () => acc,
			onSome: (winner) => {
				const last = acc[Num.decrement(acc.length)]
				if (last !== undefined && last.endMs === segment.startMs && samePiece(last, winner)) {
					acc[Num.decrement(acc.length)] = { ...last, endMs: segment.endMs }
				} else {
					acc.push({ ...winner, ...segment })
				}
				return acc
			},
		}),
	)
	return { layers, effective }
}

/**
 * Who is on call at `atMs`, with the bounds of the effective shift containing it: the real
 * handoffs around it. Null is a gap: nobody is on call. Resolution looks ONCALL_LOOKAROUND_MS
 * either side; a shift reaching past that (a long override) is resolved again over its own span,
 * so a newer override cutting into it still bounds it. Callers pass every override that overlaps
 * `atMs` ± MAX_ONCALL_OVERRIDE_MS.
 */
export const onCallAt = (
	config: OnCallScheduleConfig,
	overrides: ReadonlyArray<OnCallOverride>,
	atMs: number,
	options: OnCallOptions = {},
): OnCallShift | null => {
	const pieceAt = (fromMs: number, toMs: number) =>
		shiftCovering(
			renderPieces(config, overrides, fromMs, toMs, {
				...options,
				rangeLimitMs: Num.subtract(toMs, fromMs),
			}).effective,
			atMs,
		)
	const fromMs = Num.subtract(atMs, ONCALL_LOOKAROUND_MS)
	const toMs = Num.sum(atMs, ONCALL_LOOKAROUND_MS)
	return Option.getOrNull(
		pieceAt(fromMs, toMs).pipe(
			Option.flatMap((piece) =>
				piece.startMs === fromMs || piece.endMs === toMs
					? pieceAt(piece.full.startMs, piece.full.endMs)
					: Option.some(piece),
			),
			Option.map(toShift),
		),
	)
}

/** The stretches of [fromMs, toMs) that no shift covers. */
export const uncoveredIntervals = (
	shifts: ReadonlyArray<Interval>,
	fromMs: number,
	toMs: number,
): ReadonlyArray<Interval> => {
	if (toMs <= fromMs) return []
	const { gaps, cursor } = Arr.reduce(
		Arr.sort(shifts, byStart),
		{ gaps: Arr.empty<Interval>(), cursor: fromMs },
		({ gaps, cursor }, shift) => {
			// An empty shift covers nothing, so it must not split a gap.
			if (shift.endMs <= cursor || shift.startMs >= toMs || shift.endMs <= shift.startMs)
				return { gaps, cursor }
			const next = shift.startMs > cursor ? [...gaps, { startMs: cursor, endMs: shift.startMs }] : gaps
			return { gaps: next, cursor: Num.ReducerMax.combine(cursor, shift.endMs) }
		},
	)
	return cursor < toMs ? [...gaps, { startMs: cursor, endMs: toMs }] : gaps
}

/** Participants of any layer whom `isPresent` rejects, in layer order. */
export const absentParticipants = (
	config: OnCallScheduleConfig,
	isPresent: (userId: UserId) => boolean,
): ReadonlyArray<UserId> =>
	Arr.dedupe(
		Arr.flatMap(config.layers, (layer) => Arr.filter(layer.participants, (userId) => !isPresent(userId))),
	)
