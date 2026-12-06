import * as PG from "@maple-dev/effect-orm/postgres"
import { OrgId, UserId } from "@maple/primitives"

/**
 * A sub-org whose billing rolls up to another org. The sub-org keeps its own data; its usage,
 * plan and invoice are the billing org's. One level deep: a billing org is never itself linked.
 */
export const OrgBillingLinks = PG.table("org_billing_links", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		billingOrgId: PG.column(PG.brand(PG.text, OrgId), { name: "billing_org_id" }),
		linkedBy: PG.column(PG.brand(PG.text, UserId), { name: "linked_by" }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
	},
	primaryKey: ["orgId"],
	tenantColumn: "orgId",
	indexes: [PG.index("org_billing_links_billing_org_idx", ["billingOrgId"])],
})

export type OrgBillingLinkRow = PG.SelectRowOf<typeof OrgBillingLinks>

/**
 * In-flight organization deletion reservation taken under the `org_billing_links` advisory lock
 * before external SSO/integration teardown so no concurrent `BillingOrgService.link` can attach a
 * new billing member to an org while it is being torn down. Released on SSO failure and purged on
 * completion.
 */
export const OrgDeletionReservations = PG.table("org_deletion_reservations", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
	},
	primaryKey: ["orgId"],
	tenantColumn: "orgId",
})

export type OrgDeletionReservationRow = PG.SelectRowOf<typeof OrgDeletionReservations>
