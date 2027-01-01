import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { OrgBillingLinks, OrgDeletionReservations } from "@maple/db/tables"
import { OrganizationForbiddenError, type OrgId } from "@maple/domain/http"
import { Array as Arr, Clock, Effect, Number as Num } from "effect"

/** How long an organization deletion reservation blocks new billing links and overlapping deletes. */
export const DELETION_RESERVATION_TTL_MS = Num.multiply(15, 60_000)

/** Link mutations and deletion reservations must take the same exclusive transaction lock. */
export const lockBillingLinks = (db: MapleDb) =>
	db.execute(Orm.sql`select pg_advisory_xact_lock(hashtext('org_billing_links'))`)

/** Whether any of `orgIds` is being deleted. Exact while the link lock is held, shared or not. */
export const isBeingDeleted = Effect.fnUntraced(function* (db: MapleDb, orgIds: ReadonlyArray<OrgId>) {
	const now = yield* Clock.currentTimeMillis
	const active = yield* db.run(
		PG.from(OrgDeletionReservations)
			.select(($) => ({ orgId: $.orgId }))
			.where(($) => [
				PG.inList($.orgId, orgIds),
				$.createdAt.gte(Num.subtract(now, DELETION_RESERVATION_TTL_MS)),
			])
			.limit(1),
	)
	return Arr.isReadonlyArrayNonEmpty(active)
})

export const lockBillingForOrgDeletion = Effect.fnUntraced(function* (db: MapleDb, orgId: OrgId) {
	yield* lockBillingLinks(db)
	const members = yield* db.run(
		PG.from(OrgBillingLinks)
			.select(($) => ({ orgId: $.orgId }))
			.where(($) => [$.billingOrgId.eq(orgId)])
			.limit(1),
	)
	if (members.length > 0) {
		return yield* new OrganizationForbiddenError({
			message:
				"Other organizations are billed through this one. Unlink them in billing settings before deleting it.",
		})
	}
})

/**
 * Rechecks for members, then has `releaseMonitors` delete the org's monitors and credit whoever pays
 * for them. Both go with the link in one transaction: a retry finds nothing left to credit.
 */
export const unlinkForOrgDeletion = Effect.fnUntraced(function* <E, R>(
	db: MapleDb,
	orgId: OrgId,
	releaseMonitors: (payer: OrgId) => Effect.Effect<void, E, R>,
) {
	yield* lockBillingForOrgDeletion(db, orgId)
	const [current] = yield* db.run(
		PG.from(OrgBillingLinks)
			.select(($) => ({ billingOrgId: $.billingOrgId }))
			.where(($) => [$.orgId.eq(orgId)])
			.limit(1),
	)
	yield* releaseMonitors(current?.billingOrgId ?? orgId)
	yield* db.run(PG.deleteFrom(OrgBillingLinks).where(($) => [$.orgId.eq(orgId)]))
})
