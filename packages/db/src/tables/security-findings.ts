import * as PG from "@maple-dev/effect-orm/postgres"
import { SecurityAreaLiteral } from "@maple/domain/security-findings"
import { ActorId, AlertDestinationId, OrgId, UserId } from "@maple/primitives"
import { Schema } from "effect"

// Triage on top of every Security Center source: who owns a finding, when it is due, and its
// ticket. Keyed by the finding's stable (source, key), so a new source needs nothing here.

const DestinationIds = Schema.Array(AlertDestinationId)

/** One row per finding someone triaged or Maple notified about. A finding without a row is unowned. */
export const SecurityFindingTracking = PG.table("security_finding_tracking", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		source: PG.brand(PG.text, SecurityAreaLiteral),
		findingKey: PG.column(PG.text, { name: "finding_key" }),
		ownerActorId: PG.column(PG.nullable(PG.brand(PG.text, ActorId)), { name: "owner_actor_id" }),
		/** Set by hand; null follows the org's due-date policy. */
		dueAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "due_at" }),
		/** The due date the overdue notice went out for; a later due date notifies again. */
		overdueNotifiedDueAt: PG.column(PG.nullable(PG.timestamptzMillis), {
			name: "overdue_notified_due_at",
		}),
		/** The finding's ticket in an issue tracker (`linear`), null without one. */
		ticketProvider: PG.column(PG.nullable(PG.text), { name: "ticket_provider" }),
		ticketExternalId: PG.column(PG.nullable(PG.text), { name: "ticket_external_id" }),
		ticketIdentifier: PG.column(PG.nullable(PG.text), { name: "ticket_identifier" }),
		ticketUrl: PG.column(PG.nullable(PG.text), { name: "ticket_url" }),
		ticketState: PG.column(PG.nullable(PG.text), { name: "ticket_state" }),
		ticketStateCheckedAt: PG.column(PG.nullable(PG.timestamptzMillis), {
			name: "ticket_state_checked_at",
		}),
		/** Bumped on unlink, so the finding's next issue gets a new derived id. */
		ticketGeneration: PG.column(PG.int4, { name: "ticket_generation", default: 0 }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
		updatedAt: PG.column(PG.timestamptzMillis, { name: "updated_at" }),
		updatedBy: PG.column(PG.nullable(PG.brand(PG.text, UserId)), { name: "updated_by" }),
	},
	primaryKey: ["orgId", "source", "findingKey"],
	indexes: [PG.index("security_finding_tracking_org_owner_idx", ["orgId", "ownerActorId"])],
	tenantColumn: "orgId",
})

export type SecurityFindingTrackingRow = PG.SelectRowOf<typeof SecurityFindingTracking>

/** The org's due-date policy and where overdue notices go. A missing row is the defaults. */
export const SecurityFindingPolicies = PG.table("security_finding_policies", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		criticalDays: PG.column(PG.int4, { name: "critical_days" }),
		highDays: PG.column(PG.int4, { name: "high_days" }),
		mediumDays: PG.column(PG.int4, { name: "medium_days" }),
		lowDays: PG.column(PG.int4, { name: "low_days" }),
		overdueDestinationIds: PG.column(PG.jsonb(DestinationIds), {
			name: "overdue_destination_ids",
			default: [],
		}),
		/** The Linear team new finding issues go to, remembered from the last one created. */
		linearTeamId: PG.column(PG.nullable(PG.text), { name: "linear_team_id" }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
		updatedAt: PG.column(PG.timestamptzMillis, { name: "updated_at" }),
		updatedBy: PG.column(PG.nullable(PG.brand(PG.text, UserId)), { name: "updated_by" }),
	},
	primaryKey: ["orgId"],
	tenantColumn: "orgId",
})

export type SecurityFindingPolicyRow = PG.SelectRowOf<typeof SecurityFindingPolicies>
