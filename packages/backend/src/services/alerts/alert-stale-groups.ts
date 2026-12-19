import type { AlertRuleId, OrgId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { AlertIncidents, AlertRuleStates } from "@maple/db/tables"
import { Array as Arr, Effect } from "effect"
import { closeSignalEpisodes } from "./alert-flow-routing"
import { clearedAcknowledgement } from "./alert-service-shared"

/**
 * Called with the rule locked, in the transaction changing its configuration.
 * A tick on the new configuration cannot commit until these writes finish.
 * Keep the old rows for hold details and announce only after commit.
 */
export const retireAlertGroups = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	ruleId: AlertRuleId,
	keys: "all" | ReadonlyArray<string>,
	timestamp: number,
) {
	if (keys !== "all" && keys.length === 0) return []
	yield* closeSignalEpisodes(db, orgId, ruleId, keys, timestamp)
	const incidents = yield* db.run(
		PG.from(AlertIncidents)
			.select()
			.where(($) => [
				$.orgId.eq(orgId),
				$.ruleId.eq(ruleId),
				$.status.eq("open"),
				$.flowId.isNull(),
				keys === "all" ? undefined : $.groupKey.in_(...keys),
			])
			.forUpdate(),
	)
	if (incidents.length > 0) {
		yield* db.run(
			PG.update(AlertIncidents)
				.set({
					status: "resolved",
					resolvedAt: timestamp,
					holdReason: null,
					heldSince: null,
					silencedAt: null,
					...clearedAcknowledgement,
					updatedAt: timestamp,
				})
				.where(($) => [
					$.orgId.eq(orgId),
					$.ruleId.eq(ruleId),
					$.id.in_(...Arr.map(incidents, (incident) => incident.id)),
				]),
		)
	}
	yield* db.run(
		PG.deleteFrom(AlertRuleStates).where(($) => [
			$.orgId.eq(orgId),
			$.ruleId.eq(ruleId),
			keys === "all" ? undefined : $.groupKey.in_(...keys),
		]),
	)
	return incidents
})
