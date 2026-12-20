import type { AlertIncidentId, OrgId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { AlertIncidentEvents } from "@maple/db/tables"
import { Effect, Number as Num } from "effect"

/**
 * Call while holding the incident row lock, in the transaction appending the event.
 * The timeline sorts by millisecond then UUID. A tie or clock rollback must not let
 * the UUID decide the order. Use the actual clock for delivery scheduling.
 */
export const nextIncidentEventTime = (
	db: MapleDb,
	orgId: OrgId,
	incidentId: AlertIncidentId,
	clock: number,
	firstTriggeredAt: number,
) =>
	Effect.gen(function* () {
		const [last] = yield* db.run(
			PG.from(AlertIncidentEvents)
				.select("createdAt")
				.where(($) => [$.orgId.eq(orgId), $.incidentId.eq(incidentId)])
				.orderBy(["createdAt", "desc"])
				.limit(1),
		)
		const earliest = Num.max(clock, firstTriggeredAt)
		return last === undefined ? earliest : Num.max(earliest, Num.increment(last.createdAt))
	})
