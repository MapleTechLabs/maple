import { ONCALL_LOOKAROUND_MS } from "@maple/alerting-core"
import { MAX_ONCALL_FUTURE_OVERRIDES, type OnCallScheduleId, type OrgId } from "@maple/domain/http"
import { OnCallOverrides } from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Array as Arr, Effect, Number as Num } from "effect"

const activeOverrides = (db: MapleDb, orgId: OrgId, atMs: number, scheduleId?: OnCallScheduleId) =>
	db.run(
		PG.from(OnCallOverrides)
			.select()
			.where(($) => [
				$.orgId.eq(orgId),
				...(scheduleId === undefined ? [] : [$.scheduleId.eq(scheduleId)]),
				$.startsAt.lte(atMs),
				$.endsAt.gt(atMs),
			]),
	)

/** A capped window must never crowd out the overrides that decide who is on call now. */
export const overridesForOverview = (db: MapleDb, orgId: OrgId, nowMs: number, horizonMs?: number) => {
	const [from, to] = nowWindow(nowMs)
	return Effect.all(
		[activeOverrides(db, orgId, nowMs), overlappingOverrides(db, orgId, from, horizonMs ?? to)],
		{ concurrency: "unbounded" },
	).pipe(Effect.map(([active, nearby]) => Arr.dedupeWith([...active, ...nearby], (a, b) => a.id === b.id)))
}

/** Overrides of the org (or one schedule) that overlap [fromMs, toMs); null `toMs` is open-ended. */
export const overlappingOverrides = (
	db: MapleDb,
	orgId: OrgId,
	fromMs: number,
	toMs: number | null,
	scheduleId?: OnCallScheduleId,
) =>
	db.run(
		PG.from(OnCallOverrides)
			.select()
			.where(($) => [
				$.orgId.eq(orgId),
				...(scheduleId === undefined ? [] : [$.scheduleId.eq(scheduleId)]),
				$.endsAt.gt(fromMs),
				...(toMs === null ? [] : [$.startsAt.lt(toMs)]),
			])
			.orderBy(["startsAt", "asc"])
			.limit(Num.multiply(MAX_ONCALL_FUTURE_OVERRIDES, 2)),
	)

const nowWindow = (nowMs: number) =>
	[Num.subtract(nowMs, ONCALL_LOOKAROUND_MS), Num.sum(nowMs, ONCALL_LOOKAROUND_MS)] as const
/**
 * One schedule's overrides that decide who is on call at `atMs`: the nearest that ended before
 * it and the nearest that start after it (capped, each read from the instant outward, so older
 * or later rows never crowd out the ones bounding its shift), every one holding it, and every
 * override made since the earliest of those that overlaps one, since only a newer one can cut
 * it. The last two are uncapped.
 */
export const decidingOverrides = (db: MapleDb, orgId: OrgId, scheduleId: OnCallScheduleId, atMs: number) =>
	Effect.gen(function* () {
		const [from, to] = nowWindow(atMs)
		const [before, after, active] = yield* Effect.all([
			db.run(
				PG.from(OnCallOverrides)
					.select()
					.where(($) => [
						$.orgId.eq(orgId),
						$.scheduleId.eq(scheduleId),
						$.endsAt.gt(from),
						$.endsAt.lte(atMs),
					])
					.orderBy(["endsAt", "desc"])
					.limit(MAX_ONCALL_FUTURE_OVERRIDES),
			),
			db.run(
				PG.from(OnCallOverrides)
					.select()
					.where(($) => [
						$.orgId.eq(orgId),
						$.scheduleId.eq(scheduleId),
						$.startsAt.gt(atMs),
						$.startsAt.lt(to),
					])
					.orderBy(["startsAt", "asc"])
					.limit(MAX_ONCALL_FUTURE_OVERRIDES),
			),
			activeOverrides(db, orgId, atMs, scheduleId),
		])
		const cutters = Arr.isReadonlyArrayNonEmpty(active)
			? yield* db.run(
					PG.from(OnCallOverrides)
						.select()
						.where(($) => [
							$.orgId.eq(orgId),
							$.scheduleId.eq(scheduleId),
							$.startsAt.lt(Num.ReducerMax.combineAll(Arr.map(active, (o) => o.endsAt))),
							$.endsAt.gt(Num.ReducerMin.combineAll(Arr.map(active, (o) => o.startsAt))),
							$.createdAt.gte(Num.ReducerMin.combineAll(Arr.map(active, (o) => o.createdAt))),
						]),
				)
			: []
		return Arr.dedupeWith([...active, ...cutters, ...before, ...after], (a, b) => a.id === b.id)
	})
