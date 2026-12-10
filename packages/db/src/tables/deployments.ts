import * as PG from "@maple-dev/effect-orm/postgres"
import { Schema } from "effect"
import { DeploymentOutcome, DeploymentSnapshot } from "@maple/domain/deployments"
import { DeploymentId, OrgId } from "@maple/primitives"

const deploymentsColumns = {
	id: PG.brand(PG.text, DeploymentId),
	orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
	/** The infrastructure stack and stage (Alchemy's), or the service when only a release was recorded. */
	stack: PG.text,
	stage: PG.text,
	/** `deployment.environment.name` the deploy targets, when the caller names one. */
	environment: PG.nullable(PG.text),
	/** The release it shipped: `vcs.ref.head.revision`, as the releases page keys on. */
	release: PG.nullable(PG.text),
	/** Services the caller says this deploy shipped. */
	services: PG.jsonb(Schema.Array(Schema.String)),
	outcome: PG.brand(PG.text, DeploymentOutcome),
	ciUrl: PG.column(PG.nullable(PG.text), { name: "ci_url" }),
	actor: PG.nullable(PG.text),
	/** The caller's retry key (a CI run id and attempt); a repeat with the same key is one record. */
	idempotencyKey: PG.column(PG.nullable(PG.text), { name: "idempotency_key" }),
	/** The sanitized resource graph; null when only the release was recorded. */
	snapshot: PG.nullable(PG.jsonb(DeploymentSnapshot)),
	resourceCount: PG.column(PG.int4, { name: "resource_count" }),
	edgeCount: PG.column(PG.int4, { name: "edge_count" }),
	/** When the deploy started, when the recorder said. */
	startedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "started_at" }),
	/** When the deploy finished: the recorder's time, or when the record arrived. */
	finishedAt: PG.column(PG.timestamptzMillis, { name: "finished_at", defaultExpr: "now()" }),
	/** When Maple received the record. */
	createdAt: PG.column(PG.timestamptzMillis, { name: "created_at", defaultExpr: "now()" }),
}

type DeploymentsColumns = PG.ColumnsOf<typeof deploymentsColumns>

/**
 * One deploy of one stack and stage. The diff against the previous record is computed when read,
 * so retries, late uploads and concurrent stages never freeze a wrong one.
 */
export const Deployments = PG.table("deployments", {
	columns: deploymentsColumns,
	primaryKey: ["id"],
	indexes: [
		PG.index("deployments_org_stack_stage_created_idx", ["orgId", "stack", "stage", "createdAt"]),
		PG.index("deployments_org_created_idx", ["orgId", "createdAt"]),
		PG.uniqueIndex<DeploymentsColumns>(
			"deployments_org_idempotency_key_idx",
			["orgId", "idempotencyKey"],
			{
				where: ($) => $.idempotencyKey.isNotNull(),
			},
		),
	],
	tenantColumn: "orgId",
})

export type DeploymentRow = PG.SelectRowOf<typeof Deployments>
