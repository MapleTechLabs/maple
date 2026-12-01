import * as PG from "@maple-dev/effect-orm/postgres"
import { CostLinkMatch } from "@maple/domain/cost"
import { CostServiceLinkId, OrgId, UserId } from "@maple/primitives"

// Which telemetry service a slice of cloud cost belongs to. Cost reads apply the links when they
// group or filter by service, so a link also moves the history already stored in `cost_daily`.
export const CostServiceLinks = PG.table("cost_service_links", {
	columns: {
		id: PG.brand(PG.text, CostServiceLinkId),
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		// The `cost_daily` field matched: `ResourceId`, `CloudService` or `AccountId`.
		match: PG.brand(PG.text, CostLinkMatch),
		value: PG.text,
		serviceName: PG.column(PG.text, { name: "service_name" }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
		updatedAt: PG.column(PG.timestamptzMillis, { name: "updated_at" }),
		updatedBy: PG.column(PG.brand(PG.text, UserId), { name: "updated_by" }),
	},
	primaryKey: ["id"],
	// One service per matched value: linking it again moves it.
	indexes: [PG.uniqueIndex("cost_service_links_org_match_value_idx", ["orgId", "match", "value"])],
	tenantColumn: "orgId",
})

export type CostServiceLinkRow = PG.SelectRowOf<typeof CostServiceLinks>
