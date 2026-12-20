import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { MobileDevices, LiveActivities } from "@maple/db/tables"
import type { OrgId, UserId } from "@maple/primitives"
import { Array as Arr, Effect } from "effect"

// Null org covers all memberships on user deletion.
/** A phone is pushed alert names, values and Live Activity series; its activities go with it. */
export const deleteMobileDevices = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId | null,
	userId: UserId,
) {
	const deleted = yield* db.run(
		PG.deleteFrom(MobileDevices)
			.where(($) => [orgId === null ? undefined : $.orgId.eq(orgId), $.userId.eq(userId)])
			.returning("id"),
	)
	const [first, ...rest] = Arr.map(deleted, (row) => row.id)
	if (first !== undefined) {
		yield* db.run(PG.deleteFrom(LiveActivities).where(($) => [$.deviceId.in_(first, ...rest)]))
	}
	return deleted.length
})

/** Ends every active Live Activity on a device (e.g., when a shared phone moves to another user). */
export const endLiveActivitiesForDevice = (
	db: MapleDb,
	orgId: OrgId,
	deviceId: string,
	reason: string,
	now: number,
) =>
	db.run(
		PG.update(LiveActivities)
			.set({ endedAt: now, endedReason: reason, updatedAt: now })
			.where(($) => [$.orgId.eq(orgId), $.deviceId.eq(deviceId), $.endedAt.isNull()]),
	)
