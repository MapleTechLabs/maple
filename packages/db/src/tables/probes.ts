import { Schema } from "effect"
import * as PG from "@maple-dev/effect-orm/postgres"
import { OrgId, UserId } from "@maple/primitives"
import { ProbeSnapshot, ProbeReport } from "@maple/domain/http/probes"

/** Append-only configuration history. Captured values only travel with the application's spans. */
export const ProbeRevisions = PG.table("probe_revisions", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		service: PG.text,
		environment: PG.text,
		revision: PG.int8,
		snapshot: PG.jsonb(
			Schema.Union([
				ProbeSnapshot.members[0],
				Schema.Struct({
					...ProbeSnapshot.members[1].fields,
					approval_id: Schema.optionalKey(Schema.String),
				}),
			]),
		),
		userId: PG.column(PG.brand(PG.text, UserId), { name: "user_id" }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
	},
	primaryKey: ["orgId", "service", "environment", "revision"],
	tenantColumn: "orgId",
})

/** One replaceable heartbeat per SDK process. The manifest contains names, never values. */
export const ProbeReports = PG.table("probe_reports", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		service: PG.text,
		environment: PG.text,
		instance: PG.text,
		revision: PG.int8,
		targets: PG.jsonb(ProbeReport.fields.targets),
		reportedAt: PG.column(PG.timestamptzMillis, { name: "reported_at" }),
	},
	primaryKey: ["orgId", "service", "environment", "instance"],
	indexes: [PG.index("probe_reports_org_time_idx", ["orgId", "reportedAt"])],
	tenantColumn: "orgId",
})
