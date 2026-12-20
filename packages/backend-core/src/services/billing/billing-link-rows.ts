import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { OrgBillingLinks, UptimeMonitors } from "@maple/db/tables"
import { OrganizationForbiddenError, type OrgId } from "@maple/domain/http"
import { Effect, Number as Num } from "effect"

/** How long an organization deletion reservation blocks new billing links and overlapping deletes. */
export const DELETION_RESERVATION_TTL_MS = Num.multiply(15, 60_000)

/** Link mutations and deletion reservations must take the same exclusive transaction lock. */
export const lockBillingLinks = (db: MapleDb) =>
	db.execute(Orm.sql`select pg_advisory_xact_lock(hashtext('org_billing_links'))`)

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

/** Recheck after external teardown and return the usage to credit before the purge. */
export const unlinkForOrgDeletion = Effect.fnUntraced(function* (db: MapleDb, orgId: OrgId) {
	yield* lockBillingForOrgDeletion(db, orgId)
	// A member's monitors count against its billing org; purging them must give the count back.
	const [current] = yield* db.run(
		PG.from(OrgBillingLinks)
			.select(($) => ({ billingOrgId: $.billingOrgId }))
			.where(($) => [$.orgId.eq(orgId)])
			.limit(1),
	)
	if (current === undefined) return { link: current, monitorCount: 0 }
	const [counted] = yield* db.run(
		PG.from(UptimeMonitors)
			.select(() => ({ count: PG.count() }))
			.where(($) => [$.orgId.eq(orgId)]),
	)
	yield* db.run(PG.deleteFrom(OrgBillingLinks).where(($) => [$.orgId.eq(orgId)]))
	return { link: current, monitorCount: Number(counted?.count ?? 0) }
})
